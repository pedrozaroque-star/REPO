/**
 * @module api/miles/sync-inspections
 * @description Sincroniza automáticamente los viajes de un supervisor a partir de sus inspecciones de calidad
 *              realizadas en el día de negocio, delegando al motor autoritativo unificado `lib/miles-sync-engine.ts`.
 * @businessRules
 * - Acceso exclusivo para `admin`, `supervisor` y cron autorizado (`CRON_SECRET`); managers bloqueados.
 * - Case A (`target_store_id`): sincronización en tiempo real vía `syncInspectionToMileageRealtime`
 *   (cero duplicados 3h+, cero viaje fantasma en multi-tramo `A→X→B`, soporte de re-visitas `A→B→A`, IRS Commute).
 * - Case B (sin `target_store_id`): reconciliación masiva diaria vía `reconcileInspectionsForDate`
 *   (protección multi-tramo, cruce de medianoche LA 6:00 AM, inserción atómica vía `insert_mileage_trip_atomic`).
 * - Distancia calibrada unificada: `store_distances` bidireccional -> OSRM (4s) -> Haversine `1.10x` -> `4.5 mi`.
 * - Tarifa oficial IRS (`$0.760/mi` desde `supervisor_mileage_settings`), sin columnas generadas (`mileage_value`/`total_reimbursement`).
 * @dataFlow
 * - Client/Cron POST -> `verifyStaffAuth` -> `lib/miles-sync-engine.ts` -> `public.insert_mileage_trip_atomic` -> JSON.
 * @notes
 * - [2026-12-03] Migrado 100% a `lib/miles-sync-engine.ts` + RPC atómica `insert_mileage_trip_atomic`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import {
  normalizeMilesMailbox,
  parseNumericId,
  reconcileInspectionsForDate,
  syncInspectionToMileageRealtime,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: ['admin', 'administrador', 'supervisor'],
    allowCron: true,
  })
  if (!auth.authorized) return auth.response!

  try {
    const body = await req.json().catch(() => ({}))
    const userRole = String(auth.user?.role || auth.user?.user_role || '').toLowerCase()
    const isAdminOrCron = !auth.user || userRole === 'admin' || userRole === 'administrador'

    const targetDate =
      typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
        ? body.date
        : getCaliforniaBusinessDate()

    let supervisorId: string | number | undefined = body.supervisor_id
    let supervisorName: string | undefined = body.supervisor_name
    let supervisorEmail: string | undefined = body.supervisor_email

    // Blindaje anti-suplantación para no-admins: identidad autoritativa desde public.users
    if (!isAdminOrCron && auth.user) {
      supervisorId = String(auth.user.id)
      const numericAuthId = parseNumericId(auth.user.id)
      if (numericAuthId) {
        const { data: authUserRow } = await supabaseAdmin
          .from('users')
          .select('full_name, email')
          .eq('id', numericAuthId)
          .maybeSingle()
        supervisorName = authUserRow?.full_name || String(auth.user.user_metadata?.full_name || '')
        supervisorEmail = normalizeMilesMailbox(authUserRow?.email || auth.user.email) || undefined
      } else {
        supervisorName = String(auth.user.user_metadata?.full_name || '')
        supervisorEmail = normalizeMilesMailbox(auth.user.email) || undefined
      }
    } else if (supervisorEmail) {
      supervisorEmail = normalizeMilesMailbox(supervisorEmail) || undefined
    }

    const targetStoreId = body.target_store_id

    // --- CASE A: SINGLE REAL-TIME INSPECTION AUTO-SYNC ---
    if (targetStoreId) {
      const result = await syncInspectionToMileageRealtime(supabaseAdmin, {
        supervisorId,
        supervisorName,
        supervisorEmail,
        targetStoreId,
        businessDate: targetDate,
        currentInspectionId: parseNumericId(body.inspection_id ?? body.current_inspection_id),
      })

      if (result.reason === 'error') {
        return NextResponse.json({ error: result.message }, { status: 500 })
      }

      return NextResponse.json({
        success: true,
        created: result.created ? 1 : 0,
        reason: result.reason,
        is_first_stop: result.reason === 'first_visit_commute',
        already_at_destination: result.reason === 'already_at_destination',
        already_logged:
          result.reason === 'already_at_destination' || result.reason === 'recent_duplicate',
        trip_id: result.tripId,
        origin_name: result.originName,
        destination_name: result.destinationName,
        distance_miles: result.distanceMiles,
        rate_per_mile: result.ratePerMile,
        total_reimbursement: result.totalReimbursement,
        message: result.message,
      })
    }

    // --- CASE B: BULK DAY RECONCILIATION ---
    const bulkResult = await reconcileInspectionsForDate(supabaseAdmin, {
      businessDate: targetDate,
      supervisorId,
      supervisorName,
    })

    return NextResponse.json({
      success: true,
      created: bulkResult.created,
      skipped: bulkResult.skipped,
      inspections_count: bulkResult.inspectionsCount,
      trips: bulkResult.trips,
      message: bulkResult.message,
    })
  } catch (error: any) {
    console.error('Error in sync-inspections:', error)
    return NextResponse.json({ error: error?.message || 'Error interno' }, { status: 500 })
  }
}
