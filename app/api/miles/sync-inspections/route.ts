/**
 * @module api/miles/sync-inspections
 * @description Sincroniza automáticamente los viajes de un supervisor a partir de sus inspecciones de calidad
 *              realizadas en el día de negocio, delegando al motor autoritativo unificado `lib/miles-sync-engine.ts`.
 * @businessRules
 * - Acceso exclusivo para `admin`, `administrador`, `supervisor`, `regional_manager` y cron autorizado (`CRON_SECRET`).
 * - Case A (`target_store_id`): verifica estrictamente que exista una inspección válida (no `rechazado`) en
 *   `supervisor_inspections` para esa sucursal, fecha y supervisor antes de invocar `syncInspectionToMileageRealtime`.
 * - Case B (sin `target_store_id`): reconciliación masiva diaria vía `reconcileInspectionsForDate`
 *   (soporta 1+ inspecciones si existe check-in o viaje previo en el día, excluye `rechazado`, escala unificada LA).
 * - Fail-closed para no-admins si no se puede resolver identidad numérica ni nombre.
 * @dataFlow
 * - Client/Cron POST -> `verifyStaffAuth` -> verificación `supervisor_inspections` -> `lib/miles-sync-engine.ts` -> JSON.
 * @notes
 * - [2026-12-03] Fase 2: soporte `regional_manager`, validación de inspección existente en Case A,
 *   validación de rango de fecha y política fail-closed.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import {
  MILES_ALLOWED_ROLES,
  addDaysIso,
  escapeIlikePattern,
  isMilesAdminRole,
  isValidIsoDate,
  normalizeMilesMailbox,
  parseNumericId,
  reconcileInspectionsForDate,
  resolveAuthorizedSupervisorIdentity,
  syncInspectionToMileageRealtime,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: MILES_ALLOWED_ROLES,
    allowCron: true,
  })
  if (!auth.authorized) return auth.response!

  try {
    const body = await req.json().catch(() => ({}))
    const isAdminOrCron = !auth.user || isMilesAdminRole(auth.user)

    const today = getCaliforniaBusinessDate()
    const rawDate = body.date !== undefined && body.date !== null ? String(body.date).trim() : ''
    if (rawDate && !isValidIsoDate(rawDate)) {
      return NextResponse.json({ error: 'Fecha inválida (use YYYY-MM-DD).' }, { status: 400 })
    }
    const targetDate = rawDate || today
    const maxFutureDate = addDaysIso(today, 1)
    if (targetDate < '2026-08-01' || targetDate > maxFutureDate) {
      return NextResponse.json(
        { error: `Fecha fuera de rango permitido (2026-08-01 a ${maxFutureDate}).` },
        { status: 400 }
      )
    }

    let supervisorId: string | number | undefined = body.supervisor_id
    let supervisorName: string | undefined = body.supervisor_name
    let supervisorEmail: string | undefined = body.supervisor_email

    // Blindaje anti-suplantación y fail-closed para no-admins
    if (!isAdminOrCron && auth.user) {
      const ident = await resolveAuthorizedSupervisorIdentity(supabaseAdmin, auth.user)
      if (!ident.numericId && !ident.fullName) {
        return NextResponse.json(
          { error: 'No se pudo verificar la identidad del supervisor autenticado.' },
          { status: 403 }
        )
      }
      supervisorId = ident.uid || undefined
      supervisorName = ident.fullName || undefined
      supervisorEmail = ident.email || undefined
    } else if (supervisorEmail) {
      supervisorEmail = normalizeMilesMailbox(supervisorEmail) || undefined
    }

    const targetStoreId = body.target_store_id

    // --- CASE A: SINGLE REAL-TIME INSPECTION AUTO-SYNC ---
    if (targetStoreId !== undefined && targetStoreId !== null && String(targetStoreId).trim() !== '') {
      const numericStoreId = parseNumericId(targetStoreId)
      if (!numericStoreId) {
        return NextResponse.json({ error: 'target_store_id inválido.' }, { status: 400 })
      }

      const providedInspId = parseNumericId(body.inspection_id ?? body.current_inspection_id)
      const numericSupId = parseNumericId(supervisorId)
      const prevDay = addDaysIso(targetDate, -1)
      const nextDay = addDaysIso(targetDate, 2)

      // VERIFICACIÓN OBLIGATORIA: debe existir una inspección real (no rechazada) en `supervisor_inspections`
      let verifyQuery = supabaseAdmin
        .from('supervisor_inspections')
        .select('id, store_id, inspector_id, inspection_date, estatus_admin, created_at')
        .eq('store_id', numericStoreId)
        .gte('created_at', `${prevDay}T00:00:00.000Z`)
        .lt('created_at', `${nextDay}T00:00:00.000Z`)
        .order('created_at', { ascending: false })
        .limit(20)

      if (providedInspId) {
        verifyQuery = verifyQuery.eq('id', providedInspId)
      }
      if (numericSupId) {
        verifyQuery = verifyQuery.eq('inspector_id', numericSupId)
      } else if (supervisorName) {
        verifyQuery = verifyQuery.ilike('supervisor_name', `%${escapeIlikePattern(supervisorName)}%`)
      }

      const { data: matchingInsps, error: verifyErr } = await verifyQuery
      if (verifyErr) {
        return NextResponse.json({ error: verifyErr.message }, { status: 500 })
      }

      const verifiedInspection = (matchingInsps || []).find((insp: any) => {
        if (String(insp.estatus_admin || '').trim().toLowerCase() === 'rechazado') return false
        const bDate = insp.created_at
          ? getCaliforniaBusinessDate(insp.created_at)
          : String(insp.inspection_date || '').trim()
        return bDate === targetDate
      })

      if (!verifiedInspection) {
        return NextResponse.json(
          {
            error:
              'No existe una inspección válida registrada en el sistema para esa sucursal, fecha y supervisor.',
          },
          { status: 400 }
        )
      }

      const result = await syncInspectionToMileageRealtime(supabaseAdmin, {
        supervisorId: supervisorId ?? verifiedInspection.inspector_id,
        supervisorName,
        supervisorEmail,
        targetStoreId: numericStoreId,
        businessDate: targetDate,
        currentInspectionId: Number(verifiedInspection.id),
        referenceCreatedAt: verifiedInspection.created_at || null,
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
