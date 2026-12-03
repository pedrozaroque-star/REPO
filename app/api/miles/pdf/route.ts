/**
 * @module api/miles/pdf
 * @description Genera y descarga bajo demanda el reporte PDF oficial de recorridos de un supervisor para un periodo determinado.
 * @businessRules
 * - Marca oficial: estrictamente "Tacos Gavilan" (nunca "Tacos El Gavilan").
 * - Tarifa IRS: $0.760/milla.
 * - Formato: Horizontal (Landscape, Letter) con métricas KPI, desglose detallado de viajes y bloque de firmas.
 * - Filtra por supervisor_id o supervisor_name y rango de fechas (start_date, end_date).
 * @dataFlow Parámetros query -> Supabase ('supervisor_mileage_trips') -> generateSupervisorMileagePdf -> Response (application/pdf).
 * @notes Retorna el binario directamente como Uint8Array con cabecera application/pdf para descarga instantánea o previsualización.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { generateSupervisorMileagePdf } from '@/lib/miles-pdf'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const PDF_TRIP_COLUMNS =
  'id, supervisor_id, supervisor_name, supervisor_email, trip_date, start_time, origin_name, destination_name, is_round_trip, distance_miles, rate_per_mile, parking_amount, tolls_amount, total_reimbursement, purpose, purpose_notes, status'

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) return auth.response!

  try {
    const { searchParams } = new URL(req.url)
    const supervisorId = searchParams.get('supervisor_id')
    const supervisorName = searchParams.get('supervisor_name')
    const startDate = searchParams.get('start_date')
    const endDate = searchParams.get('end_date')

    if (!startDate || !endDate) {
      return NextResponse.json(
        { error: 'Parámetros requeridos: start_date y end_date' },
        { status: 400 }
      )
    }

    if (/^\d{4}-\d{2}-\d{2}$/.test(startDate) && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      const spanDays = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000) + 1
      if (spanDays < 1 || spanDays > 366) {
        return NextResponse.json({ error: 'Rango de fechas inválido (máximo 366 días).' }, { status: 400 })
      }
    }

    const supabase = supabaseAdmin
    const userRole = String(auth.user?.role || auth.user?.user_role || '').toLowerCase()
    const isAdminOrCron = !auth.user || userRole === 'admin' || userRole === 'administrador'

    // 1. Obtener tarifa vigente
    const { data: settings } = await supabase
      .from('supervisor_mileage_settings')
      .select('current_rate_per_mile')
      .limit(1)
    const ratePerMile = Number(settings?.[0]?.current_rate_per_mile) || 0.76

    // 2. Consultar viajes del supervisor en el rango (paginado hasta 5,000)
    const rawTrips: any[] = []
    for (let page = 0; page < 10; page++) {
      const from = page * 500
      const to = from + 499
      let query = supabase
        .from('supervisor_mileage_trips')
        .select(PDF_TRIP_COLUMNS)
        .gte('trip_date', startDate)
        .lte('trip_date', endDate)
        .order('trip_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)

      if (isAdminOrCron) {
        if (supervisorId) {
          query = query.eq('supervisor_id', supervisorId)
        } else if (supervisorName) {
          query = query.ilike('supervisor_name', `%${supervisorName}%`)
        }
      }

      const { data: batch, error } = await query
      if (error) {
        console.error('Error fetching trips for PDF:', error.message)
        return NextResponse.json({ error: error.message }, { status: 500 })
      }
      if (batch && batch.length > 0) rawTrips.push(...batch)
      if (!batch || batch.length < 500) break
    }

    let trips = rawTrips
    if (!isAdminOrCron && auth.user) {
      const uid = String(auth.user.id || '').trim()
      let uEmail = String(auth.user.email || '').trim().toLowerCase()
      let uName = String(auth.user.user_metadata?.full_name || '').trim().toLowerCase()
      const numericUid = Number(uid)
      if (!uName && Number.isFinite(numericUid) && numericUid > 0) {
        const { data: uRow } = await supabase.from('users').select('full_name, email').eq('id', numericUid).maybeSingle()
        if (uRow?.full_name) uName = String(uRow.full_name).trim().toLowerCase()
        if (!uEmail && uRow?.email) uEmail = String(uRow.email).trim().toLowerCase()
      }
      trips = trips.filter((t: any) => {
        const sId = String(t.supervisor_id || '').trim()
        const sEmail = String(t.supervisor_email || '').trim().toLowerCase()
        const sName = String(t.supervisor_name || '').trim().toLowerCase()
        return (uid && sId === uid) || (uEmail && sEmail === uEmail) || (uName && (sName === uName || sId.toLowerCase() === uName))
      })
    }

    if (!trips || trips.length === 0) {
      return NextResponse.json(
        { error: 'No se encontraron viajes para este supervisor en el período seleccionado.' },
        { status: 404 }
      )
    }

    const targetSupervisorName = trips[0].supervisor_name || supervisorName || 'Supervisor'
    const targetSupervisorEmail = trips[0].supervisor_email || ''

    // 3. Generar PDF
    const { filename, buffer } = generateSupervisorMileagePdf({
      supervisorId: trips[0].supervisor_id,
      supervisorName: targetSupervisorName,
      supervisorEmail: targetSupervisorEmail,
      periodStart: startDate,
      periodEnd: endDate,
      trips,
      ratePerMile
    })

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store'
      }
    })
  } catch (err: any) {
    console.error('Error in GET /api/miles/pdf:', err)
    return NextResponse.json({ error: err.message || 'Error generando PDF' }, { status: 500 })
  }
}
