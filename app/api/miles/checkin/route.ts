/**
 * @module api/miles/checkin
 * @description Registra presencia física de supervisores por GPS en sucursales de Tacos Gavilan,
 *              detecta transiciones de ruta y auto-crea o sugiere viajes en MilesIQ usando el motor
 *              unificado `lib/miles-sync-engine.ts` y la RPC atómica `public.insert_mileage_trip_atomic`.
 * @businessRules
 * - Regla de 6:00 AM de California para asignación de fecha contable (`America/Los_Angeles`).
 * - Tarifa oficial de reembolso IRS desde `supervisor_mileage_settings` (`$0.760/mi`).
 * - Consulta `resolveLastKnownLocationToday()` en DB PRIMERO (respetando `is_round_trip`): si el supervisor
 *   ya figura en `currentStore` en DB, ignora cualquier `previous_store_name` obsoleto de `localStorage`
 *   (erradicando el doble/triple cobro tras `quick_drive_modal` >60 min).
 * - Distancia unificada: `store_distances` bidireccional -> OSRM (4s) -> Haversine `1.10x` -> `4.5 mi`.
 * - Inserción atómica vía `insert_mileage_trip_atomic` (`pg_advisory_xact_lock`, ventana 60 min, sin columnas generadas),
 *   erradicando condiciones de carrera de milisegundos entre pestañas.
 * @dataFlow
 * - `SupervisorAutoTracker` / `QuickDriveModal` -> `POST /api/miles/checkin` -> `lib/miles-sync-engine.ts`
 *   -> `public.insert_mileage_trip_atomic` -> JSON response.
 * @notes
 * - [2026-12-03] Blindaje integral con `lib/miles-sync-engine.ts` + `insert_mileage_trip_atomic`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import { normalizeStoreName } from '@/lib/store-coordinates'
import {
  fetchCurrentMileageRate,
  formatLaTime12h,
  insertMileageTripAtomic,
  loadStoreCatalogContext,
  normalizeMilesMailbox,
  parseNumericId,
  resolveCanonicalDistance,
  resolveLastKnownLocationToday,
  resolveStoreIdFromLocation,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: ['admin', 'administrador', 'supervisor'],
    allowCron: true,
  })
  if (!auth.authorized) return auth.response!

  try {
    const body = await req.json().catch(() => ({}))
    const supabase = supabaseAdmin
    const userRole = String(auth.user?.role || auth.user?.user_role || '').toLowerCase()
    const isAdminOrCron = !auth.user || userRole === 'admin' || userRole === 'administrador'

    const {
      supervisor_id: rawSupervisorId,
      supervisor_name: rawSupervisorName,
      supervisor_email: rawSupervisorEmail,
      store_name,
      previous_store_name,
      previous_store_date,
      auto_create_trip = false,
      source = 'gps_auto',
    } = body

    let supervisor_id = !isAdminOrCron && auth.user?.id ? String(auth.user.id) : rawSupervisorId
    let supervisor_name = rawSupervisorName
    let supervisor_email = rawSupervisorEmail

    // Blindaje anti-suplantación: para no-admins, resolver identidad autoritativa desde public.users
    if (!isAdminOrCron && auth.user) {
      const numericAuthId = parseNumericId(auth.user.id)
      if (numericAuthId) {
        const { data: authUserRow } = await supabase
          .from('users')
          .select('full_name, email')
          .eq('id', numericAuthId)
          .maybeSingle()
        supervisor_name =
          authUserRow?.full_name ||
          (auth.user.user_metadata?.full_name ? String(auth.user.user_metadata.full_name) : '') ||
          auth.user.email ||
          rawSupervisorName
        supervisor_email =
          normalizeMilesMailbox(authUserRow?.email || auth.user.email || rawSupervisorEmail) ||
          rawSupervisorEmail
      } else {
        supervisor_name =
          (auth.user.user_metadata?.full_name ? String(auth.user.user_metadata.full_name) : '') ||
          auth.user.email ||
          rawSupervisorName
        supervisor_email =
          normalizeMilesMailbox(auth.user.email || rawSupervisorEmail) || rawSupervisorEmail
      }
    } else if (supervisor_email) {
      supervisor_email = normalizeMilesMailbox(supervisor_email) || supervisor_email
    }

    if (!supervisor_name || !store_name) {
      return NextResponse.json(
        { error: 'supervisor_name and store_name are required' },
        { status: 400 }
      )
    }

    // Resolver supervisor_id numérico si vino vacío
    let finalSupervisorId =
      supervisor_id !== undefined && supervisor_id !== null ? String(supervisor_id).trim() : ''
    if (!finalSupervisorId && supervisor_email) {
      const { data: byEmail } = await supabase
        .from('users')
        .select('id')
        .ilike('email', String(supervisor_email).trim())
        .limit(1)
      if (byEmail?.[0]?.id) finalSupervisorId = String(byEmail[0].id)
    }
    if (!finalSupervisorId && supervisor_name) {
      const { data: byName } = await supabase
        .from('users')
        .select('id, email')
        .ilike('full_name', `%${String(supervisor_name).trim()}%`)
        .limit(1)
      if (byName?.[0]?.id) {
        finalSupervisorId = String(byName[0].id)
        if (!supervisor_email && byName[0].email) {
          supervisor_email = normalizeMilesMailbox(byName[0].email)
        }
      }
    }

    const currentStore = normalizeStoreName(store_name)
    const targetDate = getCaliforniaBusinessDate()
    const isQuickDrive = source === 'quick_drive_modal'

    // 1. Cargar tarifa vigente, catálogo de tiendas y última ubicación real en DB hoy (concurrencia = 3)
    const [ratePerMile, catalog, lastKnown] = await Promise.all([
      fetchCurrentMileageRate(supabase),
      loadStoreCatalogContext(supabase),
      resolveLastKnownLocationToday(supabase, {
        supervisorId: finalSupervisorId || null,
        supervisorName: supervisor_name,
        businessDate: targetDate,
      }),
    ])

    // 2. Autoridad DB PRIMERO: para GPS pasivo / toast de arribo, si DB ya ubica al supervisor
    //    en `currentStore`, ignorar `previous_store_name` obsoleto de otra pestaña (erradica triple cobro!)
    if (
      !isQuickDrive &&
      lastKnown &&
      normalizeStoreName(lastKnown.location).toLowerCase() === currentStore.toLowerCase()
    ) {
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

    // 3. Determinar origen real del tramo
    let originName = ''
    let originStoreId: string | null = null

    if (isQuickDrive) {
      // QuickDrive: respetar el origen seleccionado explícitamente por el supervisor en el modal
      if (previous_store_name && (!previous_store_date || previous_store_date === targetDate)) {
        originName = normalizeStoreName(previous_store_name)
      }
      if ((!originName || originName.toLowerCase() === currentStore.toLowerCase()) && lastKnown) {
        if (lastKnown.location.toLowerCase() !== currentStore.toLowerCase()) {
          originName = lastKnown.location
          originStoreId = lastKnown.storeId
        }
      }
    } else {
      // GPS pasivo / toast: DB `lastKnown` tiene prioridad autoritativa; `previous_store_name`
      // solo aplica si hoy todavía no existe ningún viaje ni inspección en DB (ej. 1ª tienda sin inspección previa)
      if (lastKnown && lastKnown.location.toLowerCase() !== currentStore.toLowerCase()) {
        originName = lastKnown.location
        originStoreId = lastKnown.storeId
      } else if (
        !lastKnown &&
        previous_store_name &&
        (!previous_store_date || previous_store_date === targetDate)
      ) {
        const candidateOrigin = normalizeStoreName(previous_store_name)
        if (candidateOrigin && candidateOrigin.toLowerCase() !== currentStore.toLowerCase()) {
          originName = candidateOrigin
        }
      }
    }

    // Primera parada del día (Casa -> Tienda #1) o misma tienda: confirmar presencia sin crear viaje
    if (!originName || originName.toLowerCase() === currentStore.toLowerCase()) {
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

    // 4. Calcular distancia oficial unificada (store_distances bidireccional -> OSRM -> Haversine 1.10x -> 4.5)
    const distRes = await resolveCanonicalDistance(supabase, originName, currentStore, { catalog })
    const distanceMiles = distRes.distanceMiles
    const mileageValue = parseFloat((distanceMiles * ratePerMile).toFixed(2))
    const totalReimbursement = mileageValue
    const startTime = formatLaTime12h(new Date())

    const resolvedOriginStoreId =
      originStoreId || resolveStoreIdFromLocation(originName, catalog.storeNameToId)
    const resolvedDestStoreId = resolveStoreIdFromLocation(currentStore, catalog.storeNameToId)

    // 5. Si `auto_create_trip` es true, insertar atómicamente vía `insert_mileage_trip_atomic`
    //    (con `pg_advisory_xact_lock` + ventana 60 min + check última ubicación -> 0 carreras de ms!)
    if (auto_create_trip) {
      const atomic = await insertMileageTripAtomic(supabase, {
        supervisorId: finalSupervisorId || supervisor_name || '0',
        supervisorName: supervisor_name || 'Supervisor',
        supervisorEmail: supervisor_email || 'supervisor@tacosgavilan.com',
        tripDate: targetDate,
        startTime,
        originType: 'store',
        originStoreId: resolvedOriginStoreId,
        originName,
        destinationType: 'store',
        destinationStoreId: resolvedDestStoreId,
        destinationName: currentStore,
        isRoundTrip: false,
        purpose: 'Business',
        purposeNotes: `Auto-detectado por presencia GPS (${source})`,
        distanceMiles,
        ratePerMile,
        parkingAmount: 0,
        tollsAmount: 0,
        status: 'pending',
        checkLastLocation: true,
        dedupWindowMinutes: 60,
      })

      if (atomic.reason === 'rpc_error') {
        return NextResponse.json(
          { error: atomic.error || 'Error guardando recorrido en MilesIQ' },
          { status: 500 }
        )
      }

      if (!atomic.inserted) {
        return NextResponse.json({
          success: true,
          presence_confirmed: true,
          current_store: currentStore,
          has_pending_transition: false,
          already_logged: true,
          already_at_destination: atomic.reason === 'already_at_destination',
          reason: atomic.reason,
          trip_id: atomic.existingId,
          message: `El recorrido ${originName} → ${currentStore} ya fue registrado recientemente para ${supervisor_name || 'este supervisor'}.`,
        })
      }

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

    // 6. Modo sugerencia (auto_create_trip = false): verificar duplicado reciente en 60 min antes de mostrar toast
    const sixtyMinsAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    let dupQuery = supabase
      .from('supervisor_mileage_trips')
      .select('id')
      .eq('trip_date', targetDate)
      .eq('origin_name', originName)
      .eq('destination_name', currentStore)
      .gte('created_at', sixtyMinsAgo)
      .limit(1)

    if (finalSupervisorId) {
      dupQuery = dupQuery.eq('supervisor_id', finalSupervisorId)
    } else {
      dupQuery = dupQuery.ilike('supervisor_name', `%${supervisor_name}%`)
    }

    const { data: recentDuplicates } = await dupQuery
    if (recentDuplicates && recentDuplicates.length > 0) {
      return NextResponse.json({
        success: true,
        presence_confirmed: true,
        current_store: currentStore,
        has_pending_transition: false,
        already_logged: true,
        trip_id: recentDuplicates[0].id,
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
    return NextResponse.json(
      { error: err.message || 'Error en checkin de supervisor' },
      { status: 500 }
    )
  }
}
