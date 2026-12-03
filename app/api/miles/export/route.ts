/**
 * @module api/miles/export/route
 * @description API endpoint to generate CSV report downloads of supervisor mileage logs (MilesIQ).
 * @businessRules
 * - Acceso autorizado: `admin`, `administrador`, `supervisor`, `regional_manager` (`allowCron: false`).
 * - Valida estrictamente `YYYY-MM-DD` y `maxDays <= 366` (default últimos 60 días si no se envía rango).
 * - Supervisores filtrados en SQL (`buildSupervisorOwnershipOrFilter`) para evitar escaneos de toda la tabla.
 * - Neutraliza inyección de fórmulas CSV (`=`, `+`, `-`, `@`, `\t`, `\r`) en todas las columnas de texto.
 * - Ordena cronológicamente por día laboral California (`trip_date DESC, businessMinutes DESC`).
 * @dataFlow Client GET request -> `verifyStaffAuth` -> Supabase (`supervisor_mileage_trips`) -> CSV Response.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { getCaliforniaBusinessDate, getCaliforniaDate } from '@/lib/business-date'
import {
  DEFAULT_RATE_PER_MILE,
  MILES_ALLOWED_ROLES,
  MILES_TRIP_STATUSES,
  addDaysIso,
  buildSupervisorOwnershipOrFilter,
  computeDateDiffDays,
  isMilesAdminRole,
  isValidIsoDate,
  normalizeBusinessMinutes,
  resolveAuthorizedSupervisorIdentity,
  tripBelongsToSupervisor,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const MAX_RANGE_DAYS = 366
const DEFAULT_LOOKBACK_DAYS = 60

const EXPORT_TRIP_COLUMNS = [
  'id',
  'supervisor_id',
  'supervisor_name',
  'supervisor_email',
  'trip_date',
  'start_time',
  'origin_name',
  'destination_name',
  'is_round_trip',
  'purpose',
  'purpose_notes',
  'distance_miles',
  'rate_per_mile',
  'mileage_value',
  'parking_amount',
  'tolls_amount',
  'total_reimbursement',
  'status',
  'created_at',
].join(', ')

function escapeCsvCell(raw: unknown): string {
  let str = String(raw ?? '').replace(/\r?\n/g, ' ')
  // Prevenir CSV / Excel Formula Injection (OWASP)
  if (/^[=+\-@\t\r]/.test(str.trimStart())) {
    str = `'${str}`
  }
  return `"${str.replace(/"/g, '""')}"`
}

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const supabase = supabaseAdmin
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
    const ident = !isAdmin ? await resolveAuthorizedSupervisorIdentity(supabase, auth.user) : null
    const ownerOrFilter = !isAdmin && ident ? buildSupervisorOwnershipOrFilter(ident) : null

    const rawTrips: any[] = []
    if (isAdmin || ownerOrFilter) {
      for (let page = 0; page < 10; page++) {
        const from = page * 500
        const to = from + 499
        let query = supabase
          .from('supervisor_mileage_trips')
          .select(EXPORT_TRIP_COLUMNS)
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

        const { data: batch, error: batchErr } = await query
        if (batchErr) {
          return NextResponse.json({ error: batchErr.message }, { status: 500 })
        }
        if (batch && batch.length > 0) rawTrips.push(...batch)
        if (!batch || batch.length < 500) break
      }
    }

    const trips = (
      !isAdmin && ident ? rawTrips.filter((t) => tripBelongsToSupervisor(t, ident)) : rawTrips
    ).sort((a, b) => {
      const dateCmp = String(b.trip_date || '').localeCompare(String(a.trip_date || ''))
      if (dateCmp !== 0) return dateCmp
      const minA = normalizeBusinessMinutes(a.start_time, a.created_at) ?? 0
      const minB = normalizeBusinessMinutes(b.start_time, b.created_at) ?? 0
      if (minB !== minA) return minB - minA
      return String(b.created_at || '').localeCompare(String(a.created_at || ''))
    })

    const rows = trips.map((t) => {
      const miles = Number(t.distance_miles) || 0
      const rate = Number(t.rate_per_mile) || DEFAULT_RATE_PER_MILE
      const val =
        t.mileage_value !== undefined && t.mileage_value !== null && Number.isFinite(Number(t.mileage_value))
          ? Number(t.mileage_value)
          : parseFloat((miles * rate).toFixed(2))
      const parking = Number(t.parking_amount) || 0
      const tolls = Number(t.tolls_amount) || 0
      const total =
        t.total_reimbursement !== undefined &&
        t.total_reimbursement !== null &&
        Number.isFinite(Number(t.total_reimbursement))
          ? Number(t.total_reimbursement)
          : parseFloat((val + parking + tolls).toFixed(2))

      return [
        escapeCsvCell(t.trip_date || ''),
        escapeCsvCell(t.start_time || ''),
        escapeCsvCell(t.supervisor_name || ''),
        escapeCsvCell(t.purpose || 'Business'),
        escapeCsvCell(t.origin_name || ''),
        escapeCsvCell(t.destination_name || ''),
        t.is_round_trip ? '"Sí"' : '"No"',
        miles.toFixed(2),
        rate.toFixed(3),
        val.toFixed(2),
        parking.toFixed(2),
        tolls.toFixed(2),
        total.toFixed(2),
        escapeCsvCell(t.status || 'pending'),
        escapeCsvCell(t.purpose_notes || ''),
      ].join(',')
    })

    const header = [
      'Fecha',
      'Hora',
      'Supervisor',
      'Motivo',
      'Origen',
      'Destino',
      'Ida y Vuelta',
      'Millas',
      'Tarifa ($/mi)',
      'Valor Millas ($)',
      'Parking ($)',
      'Tolls ($)',
      'Total ($)',
      'Estado',
      'Notas',
    ].join(',')

    const csvContent = '\uFEFF' + [header, ...rows].join('\n')

    return new NextResponse(csvContent, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="MilesIQ_Reporte_Millas_${getCaliforniaDate()}.csv"`,
        'Cache-Control': 'no-store',
      },
    })
  } catch (err: any) {
    console.error('Error in GET /api/miles/export:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
