/**
 * @module app/api/notifications/inspection-comments/route
 * @description Endpoint autenticado para enviar por correo (vía Gmail OAuth del supervisor con respaldo
 *              `noreply@tacosgavilan.com` + `replyTo`) y campana interna las observaciones y hallazgos
 *              detallados de una inspección de supervisor a los gerentes activos de la sucursal.
 * @businessRules
 * - Acceso exclusivo para `admin`, `supervisor` y `regional_manager` (`verifyStaffAuth`).
 * - Regla #1 de correo: usa `preferredUserId: inspection.inspector_id` y `replyTo` del supervisor,
 *   con respaldo automático a `noreply@tacosgavilan.com` y bloqueo de remitentes ejecutivos (`carlos@`/`roque@`).
 * - Destinatarios estrictamente activos (`users.is_active = true`) con match exacto por `store_id`,
 *   código o nombre normalizado (jamás `.includes(String(storeId))`).
 * - Fechas formateadas en `America/Los_Angeles` sin desfase UTC `-1 día`.
 * - Escapa estrictamente HTML y utiliza únicamente la marca oficial `Tacos Gavilan`.
 * - Marca `supervisor_inspections.notificaciones_enviadas = true` tras entrega confirmada.
 * @dataFlow
 * - Client/Submit POST `{ inspection_id }` -> `verifyStaffAuth` -> `supabaseAdmin`
 *   (`supervisor_inspections`, `stores`, `users`) -> `dispatchInspectionCommentsNotification`.
 * @notes
 * - [2026-12-03] Restaurado `preferredUserId: inspection.inspector_id`, añadido filtro `is_active = true`,
 *   corregido bug `store_scope` y `timeZone: 'America/Los_Angeles'`, migrado a singleton `supabaseAdmin`,
 *   eliminado `SELECT *` y añadidos `dynamic = 'force-dynamic'` + `maxDuration = 30`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import {
  INSPECTION_ALLOWED_SUBMIT_ROLES,
  analyzeInspectionAnswers,
  dispatchInspectionCommentsNotification,
} from '@/app/api/inspections/_shared'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function POST(req: Request) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: INSPECTION_ALLOWED_SUBMIT_ROLES,
    allowCron: false,
  })
  if (!auth.authorized) {
    return auth.response!
  }

  try {
    const body = await req.json().catch(() => ({}))
    const inspectionId = Number(body?.inspection_id)

    if (!Number.isSafeInteger(inspectionId) || inspectionId <= 0) {
      return NextResponse.json({ error: 'Missing or invalid inspection_id' }, { status: 400 })
    }

    // 1. Fetch explicit scalar + answers columns (zero SELECT *)
    const { data: inspection, error: inspError } = await supabaseAdmin
      .from('supervisor_inspections')
      .select(
        'id, store_id, inspector_id, supervisor_name, inspection_date, overall_score, observaciones, answers, created_at, store:stores(code, name), inspector:users(full_name, email)'
      )
      .eq('id', inspectionId)
      .single()

    if (inspError || !inspection) {
      console.error('❌ [API] Error fetching inspection:', inspError)
      return NextResponse.json({ error: 'Inspection not found' }, { status: 404 })
    }

    const insp = inspection as any
    const analysis = analyzeInspectionAnswers(insp.answers)

    if (
      analysis.comments.length === 0 &&
      analysis.findings.length === 0 &&
      !(insp.observaciones && String(insp.observaciones).trim())
    ) {
      return NextResponse.json({ message: 'No comments or findings to notify', sent_to: 0, delivered: 0 })
    }

    const storeRel = Array.isArray(insp.store) ? insp.store[0] : insp.store
    const inspectorRel = Array.isArray(insp.inspector) ? insp.inspector[0] : insp.inspector

    const result = await dispatchInspectionCommentsNotification({
      inspectionId,
      storeId: Number(insp.store_id),
      storeCode: storeRel?.code || null,
      storeName: storeRel?.name || null,
      inspectorId: Number(insp.inspector_id),
      inspectorName: inspectorRel?.full_name || insp.supervisor_name || 'Supervisor',
      inspectorEmail: inspectorRel?.email || null,
      inspectionDate: insp.inspection_date || insp.created_at,
      overallScore:
        insp.overall_score !== null && insp.overall_score !== undefined
          ? Number(insp.overall_score)
          : analysis.overall_score,
      comments: analysis.comments,
      findings: analysis.findings,
      observaciones: insp.observaciones || null,
    })

    return NextResponse.json({
      success: true,
      sent_to: result.sentTo,
      delivered: result.delivered,
      bell_notifications: result.bellNotifications,
      provider_used: result.providerUsed,
      errors: result.errors.length > 0 ? result.errors : undefined,
    })
  } catch (error: any) {
    console.error('❌ [API] Critical error in inspection-comments route:', error)
    return NextResponse.json({ error: error?.message || 'Error interno' }, { status: 500 })
  }
}
