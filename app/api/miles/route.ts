/**
 * @module api/miles/route
 * @description API endpoint handler for querying and creating supervisor mileage trips (MilesIQ).
 * @businessRules
 * - Supervisors can read their own trip logs. Admins can read trips across all supervisors.
 * - Rate per mile defaults to $0.760/mi (IRS standard rate observed in supervisor reports).
 * - Total reimbursement is calculated by PostgreSQL generated columns (`mileage_value`, `total_reimbursement`).
 * - Paginación determinista en lotes de 500 hasta tope seguro de 5,000 filas (elimina el truncamiento silencioso de 1,000 filas de PostgREST) y candado `maxDays <= 366`.
 * @dataFlow
 * - Client request -> `verifyStaffAuth` -> Supabase (`supervisor_mileage_trips` proyección escalar explícita) -> Response JSON.
 * @notes
 * - [2026-12-03] Blindaje `server-db-protection.md`: `dynamic = 'force-dynamic'`, `maxDuration = 30`, singleton `supabaseAdmin`, proyección escalar explícita (cero `SELECT *`) y paginación determinista.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth, type DecodedToken } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { getCaliforniaBusinessDate, getCaliforniaTime } from '@/lib/business-date'
import { DEFAULT_RATE_PER_MILE, normalizeMilesMailbox } from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const TRIP_SCALAR_COLUMNS = [
  'id',
  'supervisor_id',
  'supervisor_name',
  'supervisor_email',
  'trip_date',
  'start_time',
  'end_time',
  'origin_type',
  'origin_store_id',
  'origin_name',
  'destination_type',
  'destination_store_id',
  'destination_name',
  'is_round_trip',
  'purpose',
  'purpose_notes',
  'odometer_start',
  'odometer_end',
  'distance_miles',
  'rate_per_mile',
  'mileage_value',
  'parking_amount',
  'tolls_amount',
  'total_reimbursement',
  'status',
  'hr_submission_id',
  'hr_submitted_at',
  'approved_by',
  'approved_at',
  'rejection_reason',
  'created_at',
  'updated_at',
].join(', ')

const PAGE_SIZE = 500
const MAX_PAGES = 10 // Tope seguro: 5,000 viajes
const MAX_RANGE_DAYS = 366

function computeDateDiffDays(start: string, end: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return null
  const s = Date.parse(`${start}T00:00:00Z`)
  const e = Date.parse(`${end}T00:00:00Z`)
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null
  return Math.round((e - s) / 86_400_000) + 1
}

async function resolveSupervisorIdentity(user?: DecodedToken) {
  if (!user) return { uid: '', email: '', name: '' }
  const uid = String(user.id || '').trim()
  let email = normalizeMilesMailbox(user.email)
  let name = String(user.user_metadata?.full_name || '').trim().toLowerCase()

  const numericUid = Number(uid)
  if (!name && Number.isFinite(numericUid) && numericUid > 0) {
    const { data: uRow } = await supabaseAdmin
      .from('users')
      .select('full_name, email')
      .eq('id', numericUid)
      .maybeSingle()
    if (uRow) {
      if (uRow.full_name) name = String(uRow.full_name).trim().toLowerCase()
      if (!email && uRow.email) email = normalizeMilesMailbox(uRow.email)
    }
  }
  return { uid, email, name }
}

function tripBelongsToSupervisor(
  t: any,
  ident: { uid: string; email: string; name: string }
): boolean {
  const supId = String(t?.supervisor_id || '').trim()
  const supEmail = normalizeMilesMailbox(t?.supervisor_email)
  const supName = String(t?.supervisor_name || '').trim().toLowerCase()
  if (ident.uid && supId === ident.uid) return true
  if (ident.email && supEmail === ident.email) return true
  if (ident.name && (supName === ident.name || supId.toLowerCase() === ident.name)) return true
  return false
}

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) return auth.response!

  try {
    const { searchParams } = new URL(req.url)

    const supervisorId = searchParams.get('supervisor_id')
    const startDate = searchParams.get('start_date')
    const endDate = searchParams.get('end_date')
    const status = searchParams.get('status')

    if (startDate && endDate) {
      const spanDays = computeDateDiffDays(startDate, endDate)
      if (spanDays === null || spanDays < 1 || spanDays > MAX_RANGE_DAYS) {
        return NextResponse.json(
          { error: `Rango de fechas inválido (máximo ${MAX_RANGE_DAYS} días).` },
          { status: 400 }
        )
      }
    }

    const userRole = String(auth.user?.role || auth.user?.user_role || '').toLowerCase()
    const isAdminOrCron = !auth.user || userRole === 'admin' || userRole === 'administrador'
    const ident = !isAdminOrCron ? await resolveSupervisorIdentity(auth.user) : null

    const allTrips: any[] = []
    let truncated = false

    for (let page = 0; page < MAX_PAGES; page++) {
      const from = page * PAGE_SIZE
      const to = from + PAGE_SIZE - 1

      let query = supabaseAdmin
        .from('supervisor_mileage_trips')
        .select(TRIP_SCALAR_COLUMNS)
        .order('trip_date', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to)

      if (isAdminOrCron && supervisorId) {
        query = query.eq('supervisor_id', supervisorId)
      }
      if (startDate) {
        query = query.gte('trip_date', startDate)
      }
      if (endDate) {
        query = query.lte('trip_date', endDate)
      }
      if (status && status !== 'all') {
        query = query.eq('status', status)
      }

      const { data: batch, error } = await query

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
      !isAdminOrCron && ident
        ? allTrips.filter((t) => tripBelongsToSupervisor(t, ident))
        : allTrips

    return NextResponse.json({
      success: true,
      trips: scopedTrips,
      total: scopedTrips.length,
      truncated,
    })
  } catch (err: any) {
    console.error('Error in GET /api/miles:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) return auth.response!

  try {
    const body = await req.json()
    const {
      supervisor_id,
      supervisor_name,
      supervisor_email,
      trip_date,
      start_time,
      end_time,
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

    const userRole = String(auth.user?.role || auth.user?.user_role || '').toLowerCase()
    const isAdminOrCron = !auth.user || userRole === 'admin' || userRole === 'administrador'
    const ident = !isAdminOrCron ? await resolveSupervisorIdentity(auth.user) : null

    const effectiveSupervisorId = !isAdminOrCron ? ident!.uid : supervisor_id
    if (!effectiveSupervisorId || !origin_name || !destination_name || distance_miles === undefined) {
      return NextResponse.json(
        { error: 'Campos requeridos faltantes: supervisor_id, origin_name, destination_name, distance_miles' },
        { status: 400 }
      )
    }

    const baseMiles = Number(distance_miles)
    if (!Number.isFinite(baseMiles) || baseMiles < 0) {
      return NextResponse.json({ error: 'distance_miles inválido' }, { status: 400 })
    }

    let rate = Number(rate_per_mile) || DEFAULT_RATE_PER_MILE
    if (!isAdminOrCron) {
      const { data: settings } = await supabaseAdmin
        .from('supervisor_mileage_settings')
        .select('current_rate_per_mile')
        .limit(1)
      rate = Number(settings?.[0]?.current_rate_per_mile) || DEFAULT_RATE_PER_MILE
    }

    const effectiveMiles = parseFloat((is_round_trip ? baseMiles * 2 : baseMiles).toFixed(2))
    const parking = Math.max(0, Number(parking_amount) || 0)
    const tolls = Math.max(0, Number(tolls_amount) || 0)
    const cleanEmail =
      normalizeMilesMailbox(supervisor_email) ||
      (ident?.email || 'supervisor@tacosgavilan.com')

    // REGLA COLUMNAS GENERADAS POSTGRESQL: jamás enviar mileage_value ni total_reimbursement
    const { data: inserted, error } = await supabaseAdmin
      .from('supervisor_mileage_trips')
      .insert({
        supervisor_id: String(effectiveSupervisorId),
        supervisor_name: supervisor_name || 'Supervisor',
        supervisor_email: cleanEmail,
        trip_date: trip_date || getCaliforniaBusinessDate(),
        start_time: start_time && String(start_time).trim() !== '' ? String(start_time).trim() : getCaliforniaTime(),
        end_time,
        origin_type,
        origin_store_id,
        origin_name,
        destination_type,
        destination_store_id,
        destination_name,
        is_round_trip: Boolean(is_round_trip),
        purpose,
        purpose_notes,
        odometer_start,
        odometer_end,
        distance_miles: effectiveMiles,
        rate_per_mile: rate,
        parking_amount: parking,
        tolls_amount: tolls,
        status: 'pending',
      })
      .select(TRIP_SCALAR_COLUMNS)
      .single()

    if (error) {
      console.error('Error inserting trip:', error.message)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({ success: true, trip: inserted })
  } catch (err: any) {
    console.error('Error in POST /api/miles:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
