/**
 * @module api/miles/checkin
 * @description Registra presencia física de supervisores por GPS en sucursales de Tacos Gavilan
 *              (`supervisor_store_checkins`), detecta transiciones de ruta y auto-crea o sugiere viajes
 *              en MilesIQ usando `lib/miles-sync-engine.ts` y `public.insert_mileage_trip_atomic`.
 * @businessRules
 * - Acceso autorizado: `admin`, `administrador`, `supervisor`, `regional_manager`.
 * - Catálogo estricto de 16 ubicaciones oficiales (15 sucursales + Bodega Central Vernon); rechaza "Oficina Corporativa".
 * - Regla IRS Commute: la 1ª parada del día laboral (`America/Los_Angeles` 6:00 AM–5:59 AM) se persiste en
 *   `supervisor_store_checkins` y NO crea viaje (`first_visit_commute: true`). Para GPS pasivo JAMÁS confía
 *   en `previous_store_name` del cliente para saltar el commute IRS.
 * - Guardia anti-rebote GPS (*anti-bounce-back*): si un `quick_drive_modal` partió de `X -> Y` en los últimos 20 min,
 *   ignora cualquier ping residual pasivo en `X`.
 * - `quick_drive_modal` con origen explícito pasa `checkLastLocation: false` al RPC atómico para permitir retornos
 *   legítimos `C -> B` después de `A -> B`.
 * - Distancia unificada: `store_distances` bidireccional -> OSRM (4s) -> Haversine `1.10x` -> `4.5 mi`.
 * @dataFlow
 * - `SupervisorAutoTracker` / `QuickDriveModal` -> `POST /api/miles/checkin` -> `supervisor_store_checkins`
 *   + `public.insert_mileage_trip_atomic` -> JSON response.
 * @notes
 * - [2026-12-04] Fix crítico (caso Estefani Duran): JAMÁS insertar en `supervisor_store_checkins` cuando
 *   `auto_create_trip = false` y se retorna `trip_suggested: true` (evita envenenar `lastKnown` antes de
 *   `arrival_toast_confirm` o de enviar inspección en la tienda destino). Persistir check-in únicamente en
 *   1ª parada del día (commute IRS), presencia ya confirmada, o tras crear/confirmar viaje. Defensa en
 *   profundidad para `arrival_toast_confirm` ante check-ins huérfanos verificando origen en BD (`verifyServerRecordedStopToday`).
 * - [2026-12-03] Fase 2: persistencia en `supervisor_store_checkins`, anti-bounce-back 20m, `regional_manager`,
 *   `distance_miles`/`total_reimbursement` en `already_logged: true` y eliminación de doble consulta a `stores`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import { isCanonicalStoreLocation, normalizeStoreName } from '@/lib/store-coordinates'
import {
  MILES_ALLOWED_ROLES,
  escapeIlikePattern,
  fetchCurrentMileageRate,
  formatLaTime12h,
  insertMileageTripAtomic,
  isMilesAdminRole,
  isOfficialCatalogLocationName,
  loadDistanceMatrixCache,
  loadStoreCatalogContext,
  normalizeMilesMailbox,
  recordSupervisorStoreCheckin,
  resolveAuthorizedSupervisorIdentity,
  resolveCanonicalDistance,
  resolveLastKnownLocationToday,
  resolveStoreIdFromLocation,
  verifyServerRecordedStopToday,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const BOUNCE_BACK_WINDOW_MS = 20 * 60_000

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: MILES_ALLOWED_ROLES,
    allowCron: false,
  })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const body = await req.json().catch(() => ({}))
    const supabase = supabaseAdmin
    const isAdmin = isMilesAdminRole(auth.user)

    const {
      supervisor_id: rawSupervisorId,
      supervisor_name: rawSupervisorName,
      supervisor_email: rawSupervisorEmail,
      store_name,
      previous_store_name,
      previous_store_date,
      auto_create_trip = false,
      source = 'gps_auto',
      latitude = null,
      longitude = null,
    } = body

    let supervisor_id = rawSupervisorId ? String(rawSupervisorId).trim() : ''
    let supervisor_name = rawSupervisorName ? String(rawSupervisorName).trim() : ''
    let supervisor_email = rawSupervisorEmail ? normalizeMilesMailbox(rawSupervisorEmail) : ''

    // Blindaje anti-suplantación: para no-admins, identidad autoritativa estrictamente desde public.users
    if (!isAdmin) {
      const ident = await resolveAuthorizedSupervisorIdentity(supabase, auth.user)
      supervisor_id = ident.uid
      supervisor_name = ident.fullName || ident.email || supervisor_name
      supervisor_email = ident.email || supervisor_email
    }

    const rawStoreName = String(store_name || '').trim()
    if (!supervisor_name || !rawStoreName) {
      return NextResponse.json(
        { error: 'supervisor_name and store_name are required' },
        { status: 400 }
      )
    }

    if (!isOfficialCatalogLocationName(rawStoreName) || !isCanonicalStoreLocation(rawStoreName)) {
      return NextResponse.json(
        {
          error:
            'Sucursal no autorizada para check-in GPS. Solo se permiten las 15 sucursales oficiales y Bodega Central.',
        },
        { status: 400 }
      )
    }

    // Resolver supervisor_id numérico si vino vacío (solo posible en llamadas admin)
    let finalSupervisorId = supervisor_id
    if (!finalSupervisorId && supervisor_email) {
      const { data: byEmail, error: emailErr } = await supabase
        .from('users')
        .select('id')
        .ilike('email', escapeIlikePattern(supervisor_email))
        .limit(1)
      if (emailErr) throw new Error(emailErr.message)
      if (byEmail?.[0]?.id) finalSupervisorId = String(byEmail[0].id)
    }
    if (!finalSupervisorId && supervisor_name) {
      const { data: byName, error: nameErr } = await supabase
        .from('users')
        .select('id, email, google_email_connected')
        .ilike('full_name', `%${escapeIlikePattern(supervisor_name)}%`)
        .limit(1)
      if (nameErr) throw new Error(nameErr.message)
      if (byName?.[0]?.id) {
        finalSupervisorId = String(byName[0].id)
        if (!supervisor_email) {
          supervisor_email = normalizeMilesMailbox(
            byName[0].google_email_connected || byName[0].email
          )
        }
      }
    }

    const currentStore = normalizeStoreName(rawStoreName)
    const targetDate = getCaliforniaBusinessDate()
    const cleanSource = String(source || 'gps_auto').trim() || 'gps_auto'
    const isQuickDrive = cleanSource === 'quick_drive_modal'
    const isArrivalConfirm = cleanSource === 'arrival_toast_confirm' && Boolean(auto_create_trip)

    // 1. Cargar tarifa, catálogo y matriz una sola vez (concurrencia = 3), luego `lastKnown` reusando `catalog`
    const [ratePerMile, catalog, matrixCache] = await Promise.all([
      fetchCurrentMileageRate(supabase),
      loadStoreCatalogContext(supabase),
      loadDistanceMatrixCache(supabase),
    ])

    const lastKnown = await resolveLastKnownLocationToday(supabase, {
      supervisorId: finalSupervisorId || null,
      supervisorName: supervisor_name,
      businessDate: targetDate,
      catalog,
    })

    const resolvedDestStoreId = resolveStoreIdFromLocation(currentStore, catalog.storeNameToId)

    // 2. Guardia Anti-Rebote GPS (*anti-bounce-back*): si el supervisor acaba de iniciar un `quick_drive_modal`
    //    saliendo de `currentStore` en los últimos 20 min, ignorar pings pasivos residuales en el origen!
    if (
      !isQuickDrive &&
      lastKnown &&
      lastKnown.source === 'trip' &&
      lastKnown.purposeNotes?.includes('quick_drive_modal') &&
      lastKnown.originName &&
      normalizeStoreName(lastKnown.originName).toLowerCase() === currentStore.toLowerCase()
    ) {
      const lastTripTs = Date.parse(lastKnown.createdAt)
      if (Number.isFinite(lastTripTs) && Date.now() - lastTripTs <= BOUNCE_BACK_WINDOW_MS) {
        return NextResponse.json({
          success: true,
          presence_confirmed: true,
          bounce_back_ignored: true,
          current_store: currentStore,
          has_pending_transition: false,
          trip_id: lastKnown.tripId ?? null,
          message: `Ping residual en origen ${currentStore} ignorado tras QuickDrive reciente.`,
        })
      }
    }

    // 3. Helper de persistencia de check-in: se invoca ÚNICAMENTE cuando la parada queda asentada/confirmada
    //    (1ª visita commute IRS, llegada ya registrada, o viaje creado/deduplicado).
    //    NUNCA se escribe al devolver `trip_suggested: true` ni ante `rpc_error`, para que confirmar
    //    `arrival_toast_confirm` o enviar inspección en destino NO choque con un check-in pasivo sin viaje.
    const persistConfirmedCheckin = async () => {
      if (!finalSupervisorId) return
      await recordSupervisorStoreCheckin(supabase, {
        supervisorId: finalSupervisorId,
        supervisorName: supervisor_name,
        supervisorEmail: supervisor_email || null,
        businessDate: targetDate,
        storeId: resolvedDestStoreId,
        storeName: currentStore,
        source: cleanSource,
        latitude,
        longitude,
      })
    }

    // 4. Autoridad DB PRIMERO: para GPS pasivo, si DB ya ubica al supervisor en `currentStore`, confirmar sin duplicar.
    //    Defensa en profundidad: si `arrival_toast_confirm` choca solo con un check-in huérfano (`source === 'checkin'`)
    //    en `currentStore` pero `previous_store_name` está verificado en BD hoy, permitir crear el viaje faltante.
    const lastKnownComparable =
      lastKnown && (!lastKnown.locationType || lastKnown.locationType === 'store')
        ? normalizeStoreName(lastKnown.location).toLowerCase()
        : String(lastKnown?.location || '').trim().toLowerCase()

    let recoveredArrivalOrigin = ''
    if (
      isArrivalConfirm &&
      lastKnown &&
      lastKnown.source === 'checkin' &&
      lastKnownComparable === currentStore.toLowerCase() &&
      previous_store_name &&
      (!previous_store_date || previous_store_date === targetDate) &&
      isOfficialCatalogLocationName(String(previous_store_name)) &&
      isCanonicalStoreLocation(String(previous_store_name))
    ) {
      const candidateOrigin = normalizeStoreName(String(previous_store_name))
      if (candidateOrigin.toLowerCase() !== currentStore.toLowerCase()) {
        const stopVerifiedInDb = await verifyServerRecordedStopToday(supabase, {
          supervisorId: finalSupervisorId || null,
          supervisorName: supervisor_name,
          businessDate: targetDate,
          storeName: candidateOrigin,
          catalog,
        })
        if (stopVerifiedInDb) {
          recoveredArrivalOrigin = candidateOrigin
        }
      }
    }

    if (
      !isQuickDrive &&
      !recoveredArrivalOrigin &&
      lastKnown &&
      lastKnownComparable === currentStore.toLowerCase()
    ) {
      await persistConfirmedCheckin()
      return NextResponse.json({
        success: true,
        presence_confirmed: true,
        already_at_destination: true,
        current_store: currentStore,
        has_pending_transition: false,
        trip_id: lastKnown.tripId ?? null,
        message: `Presencia confirmada en ${currentStore} (el supervisor ya figuraba en esta sucursal).`,
      })
    }

    // 5. Determinar origen real del tramo
    let originName = ''
    let originType = 'store'
    let originStoreId: string | null = null
    let hasExplicitQuickDriveOrigin = false

    if (isQuickDrive) {
      if (
        previous_store_name &&
        (!previous_store_date || previous_store_date === targetDate) &&
        isOfficialCatalogLocationName(String(previous_store_name)) &&
        isCanonicalStoreLocation(String(previous_store_name))
      ) {
        originName = normalizeStoreName(String(previous_store_name))
        originType = 'store'
        hasExplicitQuickDriveOrigin = true
      }
      if ((!originName || originName.toLowerCase() === currentStore.toLowerCase()) && lastKnown) {
        if (lastKnownComparable !== currentStore.toLowerCase()) {
          originName = lastKnown.location
          originType = lastKnown.locationType || 'store'
          originStoreId = lastKnown.storeId
          hasExplicitQuickDriveOrigin = false
        }
      }
    } else if (recoveredArrivalOrigin) {
      originName = recoveredArrivalOrigin
      originType = 'store'
      originStoreId = resolveStoreIdFromLocation(recoveredArrivalOrigin, catalog.storeNameToId)
    } else {
      // GPS pasivo: DB `lastKnown` (trips + inspections + supervisor_store_checkins) es la ÚNICA autoridad.
      // JAMÁS confiar en `previous_store_name` del cliente para evitar falsificación del commute IRS!
      if (lastKnown && lastKnownComparable !== currentStore.toLowerCase()) {
        originName = lastKnown.location
        originType = lastKnown.locationType || 'store'
        originStoreId = lastKnown.storeId
      }
    }

    // Primera parada del día (Casa -> Tienda #1 / Bodega) o misma tienda: persistir check-in sin crear viaje
    if (!originName || originName.toLowerCase() === currentStore.toLowerCase()) {
      await persistConfirmedCheckin()
      return NextResponse.json({
        success: true,
        presence_confirmed: true,
        first_visit: !lastKnown,
        first_visit_commute: !lastKnown,
        reason: !lastKnown ? 'first_visit_commute' : 'already_at_destination',
        current_store: currentStore,
        has_pending_transition: false,
        message: `Presencia confirmada en ${currentStore}.`,
      })
    }

    // 6. Calcular distancia oficial unificada (store_distances bidireccional -> OSRM -> Haversine 1.10x -> 4.5)
    const distRes = await resolveCanonicalDistance(supabase, originName, currentStore, {
      catalog,
      matrixCache,
    })
    const distanceMiles = distRes.distanceMiles
    const mileageValue = parseFloat((distanceMiles * ratePerMile).toFixed(2))
    const totalReimbursement = mileageValue
    const startTime = formatLaTime12h(new Date())

    const resolvedOriginStoreId =
      originType === 'store'
        ? originStoreId || resolveStoreIdFromLocation(originName, catalog.storeNameToId)
        : null

    // 7. Si `auto_create_trip` es true, insertar atómicamente vía `insert_mileage_trip_atomic`
    if (auto_create_trip) {
      const atomic = await insertMileageTripAtomic(supabase, {
        supervisorId: finalSupervisorId || supervisor_name || '0',
        supervisorName: supervisor_name || 'Supervisor',
        supervisorEmail: supervisor_email || 'supervisor@tacosgavilan.com',
        tripDate: targetDate,
        startTime,
        originType,
        originStoreId: resolvedOriginStoreId,
        originName,
        destinationType: 'store',
        destinationStoreId: resolvedDestStoreId,
        destinationName: currentStore,
        isRoundTrip: false,
        purpose: 'Business',
        purposeNotes: `Auto-detectado por presencia GPS (${cleanSource})`,
        distanceMiles,
        ratePerMile,
        parkingAmount: 0,
        tollsAmount: 0,
        status: 'pending',
        // QuickDrive con origen explícito (o arribo tras check-in/inspección intermedia) pasa checkLastLocation=false;
        // al recuperar desde un check-in huérfano, activar checkLastLocation=true para que el RPC impida duplicados si ya hubo viaje.
        checkLastLocation:
          Boolean(recoveredArrivalOrigin) ||
          (!(isQuickDrive && hasExplicitQuickDriveOrigin) && lastKnown?.source === 'trip'),
        dedupWindowMinutes: 60,
      })

      if (atomic.reason === 'rpc_error') {
        return NextResponse.json(
          { error: atomic.error || 'Error guardando recorrido en MilesIQ' },
          { status: 500 }
        )
      }

      if (!atomic.inserted) {
        await persistConfirmedCheckin()
        return NextResponse.json({
          success: true,
          presence_confirmed: true,
          current_store: currentStore,
          origin_name: originName,
          destination_name: currentStore,
          distance_miles: distanceMiles,
          rate_per_mile: ratePerMile,
          total_reimbursement: totalReimbursement,
          has_pending_transition: false,
          already_logged: true,
          already_at_destination: atomic.reason === 'already_at_destination',
          reason: atomic.reason,
          trip_id: atomic.existingId,
          message: `El recorrido ${originName} → ${currentStore} ya fue registrado recientemente para ${supervisor_name || 'este supervisor'}.`,
        })
      }

      await persistConfirmedCheckin()
      const finalTotal = atomic.totalReimbursement ?? totalReimbursement
      return NextResponse.json({
        success: true,
        trip_created: true,
        trip: {
          id: atomic.tripId,
          supervisor_id: finalSupervisorId || supervisor_name || '0',
          supervisor_name: supervisor_name || 'Supervisor',
          trip_date: targetDate,
          start_time: startTime,
          origin_name: originName,
          destination_name: currentStore,
          distance_miles: distanceMiles,
          rate_per_mile: ratePerMile,
          mileage_value: atomic.mileageValue ?? mileageValue,
          total_reimbursement: finalTotal,
          status: 'pending',
        },
        origin_name: originName,
        destination_name: currentStore,
        distance_miles: distanceMiles,
        rate_per_mile: ratePerMile,
        total_reimbursement: finalTotal,
        message: `Recorrido auto-guardado: ${originName} → ${currentStore} (${distanceMiles} mi • $${finalTotal.toFixed(2)} USD)`,
      })
    }

    // 8. Modo sugerencia (auto_create_trip = false): verificar duplicado reciente en 60 min (excluyendo rechazados)
    const sixtyMinsAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    let dupQuery = supabase
      .from('supervisor_mileage_trips')
      .select('id, distance_miles, total_reimbursement')
      .eq('trip_date', targetDate)
      .neq('status', 'rejected')
      .ilike('origin_name', escapeIlikePattern(originName))
      .ilike('destination_name', escapeIlikePattern(currentStore))
      .gte('created_at', sixtyMinsAgo)
      .limit(1)

    if (finalSupervisorId) {
      dupQuery = dupQuery.eq('supervisor_id', finalSupervisorId)
    } else {
      dupQuery = dupQuery.ilike('supervisor_name', `%${escapeIlikePattern(supervisor_name)}%`)
    }

    const { data: recentDuplicates, error: dupErr } = await dupQuery
    if (dupErr) {
      throw new Error(`Error verificando duplicados recientes: ${dupErr.message}`)
    }

    if (recentDuplicates && recentDuplicates.length > 0) {
      await persistConfirmedCheckin()
      const existing = recentDuplicates[0]
      const existingMiles = Number(existing.distance_miles) || distanceMiles
      const existingTotal = Number(existing.total_reimbursement) || totalReimbursement
      return NextResponse.json({
        success: true,
        presence_confirmed: true,
        current_store: currentStore,
        origin_name: originName,
        destination_name: currentStore,
        distance_miles: existingMiles,
        rate_per_mile: ratePerMile,
        total_reimbursement: existingTotal,
        has_pending_transition: false,
        already_logged: true,
        trip_id: existing.id,
        message: `El recorrido ${originName} → ${currentStore} ya fue registrado recientemente para ${supervisor_name || 'este supervisor'}.`,
      })
    }

    return NextResponse.json({
      success: true,
      trip_suggested: true,
      origin_name: originName,
      destination_name: currentStore,
      distance_miles: distanceMiles,
      rate_per_mile: ratePerMile,
      total_reimbursement: totalReimbursement,
      start_time: startTime,
      message: `Traslado detectado: ${originName} → ${currentStore} (${distanceMiles} mi • $${totalReimbursement.toFixed(2)} USD)`,
    })
  } catch (err: any) {
    console.error('Error in POST /api/miles/checkin:', err)
    return NextResponse.json(
      { error: err.message || 'Error en checkin de supervisor' },
      { status: 500 }
    )
  }
}
