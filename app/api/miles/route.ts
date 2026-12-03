/**
 * @module api/miles/route
 * @description API endpoint handler for querying and creating supervisor mileage trips (MilesIQ).
 * @businessRules
 * - Acceso autorizado: `admin`, `administrador`, `supervisor`, `regional_manager`.
 * - Supervisors / Regional Managers solo leen y crean sus propios viajes (identidad bloqueada en servidor desde `public.users`).
 * - Paginación determinista en lotes de 500 (máx. 5,000 filas), rango estricto `YYYY-MM-DD` (`MAX_RANGE_DAYS = 366`, default 60 días),
 *   y filtrado de propiedad ejecutado en SQL para no-admins.
 * - Creación atómica vía `insertMileageTripAtomic` (`pg_advisory_xact_lock`, dedup anti doble-clic 2 min, cero columnas generadas).
 * - Rechaza estrictamente ubicaciones prohibidas ("Oficina Corporativa").
 * @dataFlow
 * - Client request -> `verifyStaffAuth` -> `lib/miles-sync-engine.ts` -> Supabase (`supervisor_mileage_trips`) -> Response JSON.
 * @notes
 * - [2026-12-03] Fase 2: `regional_manager`, scoping SQL no-admin, default 60 días, identidad bloqueada en `POST`,
 *   validación estricta de rangos/propósito/odómetro y guardado atómico sin columnas generadas.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { getCaliforniaBusinessDate, getCaliforniaTime } from '@/lib/business-date'
import { normalizeStoreName } from '@/lib/store-coordinates'
import {
  DEFAULT_RATE_PER_MILE,
  MILES_ALLOWED_ROLES,
  MILES_TRIP_PURPOSES,
  MILES_TRIP_SCALAR_COLUMNS,
  MILES_TRIP_STATUSES,
  addDaysIso,
  buildSupervisorOwnershipOrFilter,
  computeDateDiffDays,
  fetchCurrentMileageRate,
  insertMileageTripAtomic,
  isMilesAdminRole,
  isMissingRelationOrColumnError,
  isOfficialCatalogLocationName,
  isValidIsoDate,
  normalizeMilesMailbox,
  resolveAuthorizedSupervisorIdentity,
  resolveStoreIdFromLocation,
  tripBelongsToSupervisor,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const PAGE_SIZE = 500
const MAX_PAGES = 10 // Tope seguro: 5,000 viajes
const MAX_RANGE_DAYS = 366
const DEFAULT_LOOKBACK_DAYS = 60
const ALLOWED_LOCATION_TYPES = new Set(['store', 'warehouse', 'custom', 'address', 'home', 'other'])

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const { searchParams } = new URL(req.url)

    const supervisorId = searchParams.get('supervisor_id')?.trim() || ''
    const rawStartDate = searchParams.get('start_date')?.trim() || ''
    const rawEndDate = searchParams.get('end_date')?.trim() || ''
    const status = searchParams.get('status')?.trim() || ''

    if (rawStartDate && !isValidIsoDate(rawStartDate)) {
      return NextResponse.json({ error: 'Parámetro start_date inválido (use YYYY-MM-DD).' }, { status: 400 })
    }
    if (rawEndDate && !isValidIsoDate(rawEndDate)) {
      return NextResponse.json({ error: 'Parámetro end_date inválido (use YYYY-MM-DD).' }, { status: 400 })
    }
    if (status && status !== 'all' && !(MILES_TRIP_STATUSES as readonly string[]).includes(status)) {
      return NextResponse.json({ error: 'Parámetro status inválido.' }, { status: 400 })
    }

    const today = getCaliforniaBusinessDate()
    const effectiveEnd = rawEndDate || (rawStartDate ? addDaysIso(rawStartDate, DEFAULT_LOOKBACK_DAYS - 1) : today)
    const effectiveStart = rawStartDate || addDaysIso(effectiveEnd, -(DEFAULT_LOOKBACK_DAYS - 1))

    const spanDays = computeDateDiffDays(effectiveStart, effectiveEnd)
    if (spanDays === null || spanDays < 1 || spanDays > MAX_RANGE_DAYS) {
      return NextResponse.json(
        { error: `Rango de fechas inválido (1 a ${MAX_RANGE_DAYS} días máximo).` },
        { status: 400 }
      )
    }

    const isAdmin = isMilesAdminRole(auth.user)
    const ident = !isAdmin ? await resolveAuthorizedSupervisorIdentity(supabaseAdmin, auth.user) : null
    const ownerOrFilter = !isAdmin && ident ? buildSupervisorOwnershipOrFilter(ident) : null

    if (!isAdmin && !ownerOrFilter) {
      return NextResponse.json({
        success: true,
        trips: [],
        total: 0,
        truncated: false,
        range: { start_date: effectiveStart, end_date: effectiveEnd },
      })
    }

    const allTrips: any[] = []
    let truncated = false
    let selectCols = `${MILES_TRIP_SCALAR_COLUMNS}, inspection_id`

    for (let page = 0; page < MAX_PAGES; page++) {
      const from = page * PAGE_SIZE
      const to = from + PAGE_SIZE - 1

      const buildBatchQuery = (cols: string) => {
        let query = supabaseAdmin
          .from('supervisor_mileage_trips')
          .select(cols)
          .gte('trip_date', effectiveStart)
          .lte('trip_date', effectiveEnd)
          .order('trip_date', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to)

        if (isAdmin && supervisorId) {
          query = query.eq('supervisor_id', supervisorId)
        } else if (!isAdmin && ownerOrFilter) {
          query = query.or(ownerOrFilter)
        }

        if (status && status !== 'all') {
          query = query.eq('status', status)
        }
        return query
      }

      let { data: batch, error } = await buildBatchQuery(selectCols)

      // Graceful rollout: si `inspection_id` aún no se ha migrado en DB, degradar limpiamente a columnas base
      if (error && selectCols.includes('inspection_id') && isMissingRelationOrColumnError(error)) {
        selectCols = MILES_TRIP_SCALAR_COLUMNS
        const retry = await buildBatchQuery(selectCols)
        batch = retry.data
        error = retry.error
      }

      if (error) {
        console.error('Error querying supervisor_mileage_trips:', error.message)
        return NextResponse.json(
          { success: false, error: error.message, trips: [] },
          { status: 500 }
        )
      }

      const rows = batch || []
      allTrips.push(...rows)

      if (rows.length < PAGE_SIZE) {
        break
      }
      if (page === MAX_PAGES - 1) {
        truncated = true
      }
    }

    const scopedTrips =
      !isAdmin && ident
        ? allTrips.filter((t) => tripBelongsToSupervisor(t, ident))
        : allTrips

    return NextResponse.json({
      success: true,
      trips: scopedTrips,
      total: scopedTrips.length,
      truncated,
      range: { start_date: effectiveStart, end_date: effectiveEnd },
    })
  } catch (err: any) {
    console.error('Error in GET /api/miles:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON inválido.' }, { status: 400 })
    }

    const {
      supervisor_id,
      supervisor_name,
      supervisor_email,
      trip_date,
      start_time,
      end_time = null,
      origin_type = 'store',
      origin_store_id = null,
      origin_name,
      destination_type = 'store',
      destination_store_id = null,
      destination_name,
      is_round_trip = false,
      purpose = 'Business',
      purpose_notes = '',
      odometer_start = null,
      odometer_end = null,
      distance_miles,
      rate_per_mile = DEFAULT_RATE_PER_MILE,
      parking_amount = 0,
      tolls_amount = 0,
    } = body

    const isAdmin = isMilesAdminRole(auth.user)
    const ident = await resolveAuthorizedSupervisorIdentity(supabaseAdmin, auth.user)

    // Blindaje anti-suplantación: para no-admins, bloquear id, nombre y correo estrictamente desde public.users
    const effectiveSupervisorId = isAdmin ? String(supervisor_id || '').trim() : ident.uid
    const effectiveSupervisorName = isAdmin
      ? String(supervisor_name || 'Supervisor').trim()
      : ident.fullName || ident.email || 'Supervisor'
    const effectiveSupervisorEmail = isAdmin
      ? normalizeMilesMailbox(supervisor_email) || 'supervisor@tacosgavilan.com'
      : ident.email || 'supervisor@tacosgavilan.com'

    const rawOrigin = String(origin_name || '').trim()
    const rawDest = String(destination_name || '').trim()

    if (!effectiveSupervisorId || !rawOrigin || !rawDest || distance_miles === undefined || distance_miles === null) {
      return NextResponse.json(
        { error: 'Campos requeridos faltantes: supervisor_id, origin_name, destination_name, distance_miles' },
        { status: 400 }
      )
    }

    if (!isOfficialCatalogLocationName(rawOrigin) || !isOfficialCatalogLocationName(rawDest)) {
      return NextResponse.json(
        { error: 'Ubicación no autorizada. Use únicamente las 15 sucursales oficiales, Bodega Central o una dirección de negocio válida.' },
        { status: 400 }
      )
    }

    const safeOriginType = ALLOWED_LOCATION_TYPES.has(String(origin_type)) ? String(origin_type) : 'store'
    const safeDestType = ALLOWED_LOCATION_TYPES.has(String(destination_type)) ? String(destination_type) : 'store'
    const cleanOriginName = safeOriginType === 'store' ? normalizeStoreName(rawOrigin) : rawOrigin
    const cleanDestName = safeDestType === 'store' ? normalizeStoreName(rawDest) : rawDest

    const isRoundTripBool = Boolean(is_round_trip)
    if (!isRoundTripBool && cleanOriginName.toLowerCase() === cleanDestName.toLowerCase()) {
      return NextResponse.json(
        { error: 'El origen y el destino no pueden ser iguales para un viaje sencillo.' },
        { status: 400 }
      )
    }

    const effectiveTripDate =
      trip_date !== undefined && trip_date !== null && String(trip_date).trim() !== ''
        ? String(trip_date).trim()
        : getCaliforniaBusinessDate()
    if (!isValidIsoDate(effectiveTripDate)) {
      return NextResponse.json({ error: 'trip_date inválido (use YYYY-MM-DD).' }, { status: 400 })
    }

    const cleanPurpose = String(purpose || 'Business').trim()
    if (!(MILES_TRIP_PURPOSES as readonly string[]).includes(cleanPurpose)) {
      return NextResponse.json(
        { error: "purpose inválido (use 'Business', 'Personal' o 'Commute')." },
        { status: 400 }
      )
    }

    const baseMiles = Number(distance_miles)
    if (!Number.isFinite(baseMiles) || baseMiles < 0 || baseMiles > 500) {
      return NextResponse.json({ error: 'distance_miles inválido (0 a 500 mi por tramo).' }, { status: 400 })
    }

    const parking = Number(parking_amount ?? 0)
    const tolls = Number(tolls_amount ?? 0)
    if (!Number.isFinite(parking) || parking < 0 || parking > 500) {
      return NextResponse.json({ error: 'parking_amount inválido (0 a $500 USD).' }, { status: 400 })
    }
    if (!Number.isFinite(tolls) || tolls < 0 || tolls > 500) {
      return NextResponse.json({ error: 'tolls_amount inválido (0 a $500 USD).' }, { status: 400 })
    }

    const parseOptionalOdometer = (val: unknown): number | null | 'invalid' => {
      if (val === null || val === undefined || String(val).trim() === '') return null
      const num = Number(val)
      if (!Number.isFinite(num) || num < 0) return 'invalid'
      return parseFloat(num.toFixed(2))
    }
    const cleanOdoStart = parseOptionalOdometer(odometer_start)
    const cleanOdoEnd = parseOptionalOdometer(odometer_end)
    if (cleanOdoStart === 'invalid' || cleanOdoEnd === 'invalid') {
      return NextResponse.json({ error: 'Lecturas de odómetro inválidas.' }, { status: 400 })
    }

    let rate: number
    if (!isAdmin) {
      rate = await fetchCurrentMileageRate(supabaseAdmin)
    } else {
      const parsedRate = Number(rate_per_mile)
      if (!Number.isFinite(parsedRate) || parsedRate <= 0 || parsedRate > 5) {
        return NextResponse.json({ error: 'rate_per_mile inválido (debe ser > 0 y <= 5).' }, { status: 400 })
      }
      rate = parsedRate
    }

    const effectiveMiles = parseFloat((isRoundTripBool ? baseMiles * 2 : baseMiles).toFixed(2))
    const effectiveStartTime =
      start_time && String(start_time).trim() !== '' ? String(start_time).trim() : getCaliforniaTime()
    const resolvedOriginStoreId =
      origin_store_id != null && String(origin_store_id).trim() !== ''
        ? String(origin_store_id).trim()
        : safeOriginType === 'store'
          ? resolveStoreIdFromLocation(cleanOriginName)
          : null
    const resolvedDestStoreId =
      destination_store_id != null && String(destination_store_id).trim() !== ''
        ? String(destination_store_id).trim()
        : safeDestType === 'store'
          ? resolveStoreIdFromLocation(cleanDestName)
          : null

    // Inserción atómica vía `insert_mileage_trip_atomic` (anti doble-clic 2 min, cero columnas generadas)
    const atomic = await insertMileageTripAtomic(supabaseAdmin, {
      supervisorId: effectiveSupervisorId,
      supervisorName: effectiveSupervisorName,
      supervisorEmail: effectiveSupervisorEmail,
      tripDate: effectiveTripDate,
      startTime: effectiveStartTime,
      endTime: end_time ? String(end_time).trim() : null,
      originType: safeOriginType,
      originStoreId: resolvedOriginStoreId,
      originName: cleanOriginName,
      destinationType: safeDestType,
      destinationStoreId: resolvedDestStoreId,
      destinationName: cleanDestName,
      isRoundTrip: isRoundTripBool,
      purpose: cleanPurpose as 'Business' | 'Personal' | 'Commute',
      purposeNotes: String(purpose_notes || '').slice(0, 1000),
      distanceMiles: effectiveMiles,
      ratePerMile: rate,
      parkingAmount: parseFloat(parking.toFixed(2)),
      tollsAmount: parseFloat(tolls.toFixed(2)),
      status: 'pending',
      checkLastLocation: false,
      dedupWindowMinutes: 2,
    })

    if (atomic.reason === 'rpc_error') {
      return NextResponse.json({ error: atomic.error || 'Error guardando viaje' }, { status: 500 })
    }

    const targetTripId = atomic.inserted ? atomic.tripId : atomic.existingId
    if (!targetTripId) {
      return NextResponse.json(
        { error: 'No se pudo guardar el viaje (origen y destino inválidos o duplicados).' },
        { status: 400 }
      )
    }

    if (atomic.inserted && (cleanOdoStart !== null || cleanOdoEnd !== null)) {
      const { error: odoErr } = await supabaseAdmin
        .from('supervisor_mileage_trips')
        .update({
          odometer_start: cleanOdoStart,
          odometer_end: cleanOdoEnd,
          updated_at: new Date().toISOString(),
        })
        .eq('id', targetTripId)
      if (odoErr) {
        console.error('Error saving odometer readings:', odoErr.message)
      }
    }

    const { data: savedTrip, error: readErr } = await supabaseAdmin
      .from('supervisor_mileage_trips')
      .select(MILES_TRIP_SCALAR_COLUMNS)
      .eq('id', targetTripId)
      .single()

    if (readErr) {
      return NextResponse.json({ error: readErr.message }, { status: 500 })
    }

    return NextResponse.json({
      success: true,
      deduplicated: !atomic.inserted,
      trip: savedTrip,
    })
  } catch (err: any) {
    console.error('Error in POST /api/miles:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
