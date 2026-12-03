/**
 * @module api/miles/pdf
 * @description Genera y descarga bajo demanda el reporte PDF oficial de recorridos de un supervisor para un periodo determinado.
 * @businessRules
 * - Acceso autorizado: `admin`, `administrador`, `supervisor`, `regional_manager` (`allowCron: false`).
 * - Marca oficial: estrictamente "Tacos Gavilan" (nunca "Tacos El Gavilan").
 * - Incluye estrictamente viajes reembolsables de negocio (`purpose = 'Business'`, excluyendo `status = 'rejected'`).
 * - Admins deben indicar `supervisor_id` o `supervisor_name` para no mezclar supervisores en un solo PDF individual.
 * - Valida estrictamente formato `YYYY-MM-DD` y `maxDays <= 366`; supervisores se filtran en SQL (`buildSupervisorOwnershipOrFilter`).
 * @dataFlow Parámetros query -> `verifyStaffAuth` -> Supabase (`supervisor_mileage_trips`) -> `generateSupervisorMileagePdf` -> Response (`application/pdf`).
 * @notes
 * - [2026-12-03] Fase 2: filtro `Business` + `neq('status', 'rejected')`, selector obligatorio admin,
 *   scoping SQL para no-admins, `regional_manager`, y `mileage_value`/`created_at` para cuadre exacto al centavo.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { generateSupervisorMileagePdf } from '@/lib/miles-pdf'
import {
  MILES_ALLOWED_ROLES,
  buildSupervisorOwnershipOrFilter,
  computeDateDiffDays,
  escapeIlikePattern,
  fetchCurrentMileageRate,
  isMilesAdminRole,
  isValidIsoDate,
  normalizeMilesMailbox,
  resolveAuthorizedSupervisorIdentity,
  tripBelongsToSupervisor,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const MAX_RANGE_DAYS = 366

const PDF_TRIP_COLUMNS = [
  'id',
  'supervisor_id',
  'supervisor_name',
  'supervisor_email',
  'trip_date',
  'start_time',
  'origin_name',
  'destination_name',
  'is_round_trip',
  'distance_miles',
  'rate_per_mile',
  'mileage_value',
  'parking_amount',
  'tolls_amount',
  'total_reimbursement',
  'purpose',
  'purpose_notes',
  'status',
  'created_at',
].join(', ')

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const { searchParams } = new URL(req.url)
    const supervisorId = searchParams.get('supervisor_id')?.trim() || ''
    const supervisorName = searchParams.get('supervisor_name')?.trim() || ''
    const startDate = searchParams.get('start_date')?.trim() || ''
    const endDate = searchParams.get('end_date')?.trim() || ''

    if (!startDate || !endDate) {
      return NextResponse.json(
        { error: 'Parámetros requeridos: start_date y end_date (YYYY-MM-DD).' },
        { status: 400 }
      )
    }

    if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate)) {
      return NextResponse.json(
        { error: 'start_date y end_date deben tener formato YYYY-MM-DD válido.' },
        { status: 400 }
      )
    }

    const spanDays = computeDateDiffDays(startDate, endDate)
    if (spanDays === null || spanDays < 1 || spanDays > MAX_RANGE_DAYS) {
      return NextResponse.json(
        { error: `Rango de fechas inválido (1 a ${MAX_RANGE_DAYS} días máximo).` },
        { status: 400 }
      )
    }

    const supabase = supabaseAdmin
    const isAdmin = isMilesAdminRole(auth.user)

    if (isAdmin && !supervisorId && !supervisorName) {
      return NextResponse.json(
        { error: 'Se requiere supervisor_id o supervisor_name para generar el reporte PDF individual.' },
        { status: 400 }
      )
    }

    const ident = !isAdmin ? await resolveAuthorizedSupervisorIdentity(supabase, auth.user) : null
    const ownerOrFilter = !isAdmin && ident ? buildSupervisorOwnershipOrFilter(ident) : null

    if (!isAdmin && !ownerOrFilter) {
      return NextResponse.json(
        { error: 'No se encontraron viajes para este supervisor en el período seleccionado.' },
        { status: 404 }
      )
    }

    // 1. Obtener tarifa vigente (propagando errores DB)
    const ratePerMile = await fetchCurrentMileageRate(supabase)

    // 2. Consultar viajes elegibles (`Business`, no `rejected`) paginados en SQL hasta 5,000 filas
    const rawTrips: any[] = []
    for (let page = 0; page < 10; page++) {
      const from = page * 500
      const to = from + 499
      let query = supabase
        .from('supervisor_mileage_trips')
        .select(PDF_TRIP_COLUMNS)
        .eq('purpose', 'Business')
        .neq('status', 'rejected')
        .gte('trip_date', startDate)
        .lte('trip_date', endDate)
        .order('trip_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)

      if (isAdmin) {
        if (supervisorId) {
          query = query.eq('supervisor_id', supervisorId)
        } else if (supervisorName) {
          query = query.ilike('supervisor_name', `%${escapeIlikePattern(supervisorName)}%`)
        }
      } else if (ownerOrFilter) {
        query = query.or(ownerOrFilter)
      }

      const { data: batch, error } = await query
      if (error) {
        console.error('Error fetching trips for PDF:', error.message)
        return NextResponse.json({ error: error.message }, { status: 500 })
      }
      if (batch && batch.length > 0) rawTrips.push(...batch)
      if (!batch || batch.length < 500) break
    }

    const trips =
      !isAdmin && ident
        ? rawTrips.filter((t) => tripBelongsToSupervisor(t, ident))
        : rawTrips

    if (!trips || trips.length === 0) {
      return NextResponse.json(
        { error: 'No se encontraron viajes reembolsables para este supervisor en el período seleccionado.' },
        { status: 404 }
      )
    }

    const targetSupervisorName = trips[0].supervisor_name || supervisorName || ident?.fullName || 'Supervisor'
    const targetSupervisorEmail = normalizeMilesMailbox(trips[0].supervisor_email || ident?.email) || ''

    // 3. Generar PDF
    const { filename, buffer } = generateSupervisorMileagePdf({
      supervisorId: trips[0].supervisor_id,
      supervisorName: targetSupervisorName,
      supervisorEmail: targetSupervisorEmail,
      periodStart: startDate,
      periodEnd: endDate,
      trips,
      ratePerMile,
    })

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    })
  } catch (err: any) {
    console.error('Error in GET /api/miles/pdf:', err)
    return NextResponse.json({ error: err.message || 'Error generando PDF' }, { status: 500 })
  }
}
