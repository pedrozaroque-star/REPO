/**
 * @module app/api/inspections/last-findings/route
 * @description Endpoint ultraligero (`GET /api/inspections/last-findings?storeId=X`) que extrae
 *              únicamente los hallazgos (ítems fallados, parciales, comentarios inline y observaciones)
 *              de la última inspección registrada en esa sucursal para mostrar la tarjeta
 *              "Hallazgos de la última visita" al iniciar una nueva inspección en campo.
 *
 * @businessRules
 * - Protegido con `verifyStaffAuth` y política *fail-closed* para managers (solo su propia sucursal).
 * - Consulta únicamente 1 fila (`LIMIT 1`), extrae los hallazgos en servidor y jamás devuelve el
 *   blob JSONB `answers` completo al cliente.
 * - Calcula `daysSinceLastVisit` usando el día laboral California (`6:00 AM–5:59 AM LA`).
 *
 * @dataFlow
 * - `InspectionForm` (al elegir sucursal) -> `GET /api/inspections/last-findings?storeId=X`
 *   -> `supervisor_inspections` (1 fila) -> `analyzeInspectionAnswers` -> JSON compacto.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  INSPECTION_ALLOWED_VIEW_ROLES,
  analyzeInspectionAnswers,
  daysBetweenIso,
  getLaBusinessContext,
  isValidIsoDate,
  loadActiveStoresAndSupervisors,
  resolveUserInspectionScope,
} from '../_shared'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: INSPECTION_ALLOWED_VIEW_ROLES,
    allowCron: false,
  })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  try {
    const { searchParams } = new URL(req.url)
    const rawStoreId = searchParams.get('storeId')
    const storeId = Number(rawStoreId)
    if (!rawStoreId || !Number.isSafeInteger(storeId) || storeId <= 0) {
      return NextResponse.json({ error: 'Parámetro storeId requerido y numérico.' }, { status: 400 })
    }

    const { stores, storeById, supervisorById } = await loadActiveStoresAndSupervisors()
    const userScope = await resolveUserInspectionScope(auth.user, stores)

    const store = storeById.get(storeId)
    if (!store) {
      return NextResponse.json({ error: 'Sucursal no encontrada o inactiva.' }, { status: 404 })
    }

    if (userScope.isManager && !userScope.allowedStoreIdsForAll.includes(storeId)) {
      return NextResponse.json(
        { error: 'Acceso denegado: solo puedes consultar hallazgos de tu propia sucursal.' },
        { status: 403 }
      )
    }

    const { data: rows, error } = await supabaseAdmin
      .from('supervisor_inspections')
      .select(
        'id, store_id, inspector_id, supervisor_name, inspection_date, shift, overall_score, observaciones, findings_count, failed_items_count, partial_items_count, correction_status, correction_notes, correction_photos, answers, created_at'
      )
      .eq('store_id', storeId)
      .order('inspection_date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(1)

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    const latest = rows?.[0]
    if (!latest) {
      return NextResponse.json({
        hasPrevious: false,
        storeId,
        storeName: store.displayName,
        lastInspection: null,
        findings: [],
      })
    }

    const analyzed = analyzeInspectionAnswers(latest.answers)
    const { businessDate: todayBusinessDate } = getLaBusinessContext()
    const daysSinceLastVisit = isValidIsoDate(latest.inspection_date)
      ? Math.max(0, daysBetweenIso(latest.inspection_date, todayBusinessDate))
      : null
    const sup = supervisorById.get(Number(latest.inspector_id))

    return NextResponse.json({
      hasPrevious: true,
      storeId,
      storeName: store.displayName,
      lastInspection: {
        id: Number(latest.id),
        inspectionDate: latest.inspection_date,
        daysSinceLastVisit,
        shift: latest.shift || null,
        overallScore:
          latest.overall_score !== null && latest.overall_score !== undefined
            ? Number(latest.overall_score)
            : analyzed.overall_score,
        supervisorId: Number(latest.inspector_id),
        supervisorName: sup?.full_name || latest.supervisor_name || 'Supervisor',
        observaciones: latest.observaciones || null,
        correctionStatus: String(latest.correction_status || 'none'),
        correctionNotes: latest.correction_notes || null,
        correctionPhotosCount: Array.isArray(latest.correction_photos) ? latest.correction_photos.length : 0,
        findingsCount: Math.max(Number(latest.findings_count) || 0, analyzed.findings_count),
        failedItemsCount: Math.max(Number(latest.failed_items_count) || 0, analyzed.failed_items_count),
        partialItemsCount: Math.max(Number(latest.partial_items_count) || 0, analyzed.partial_items_count),
      },
      findings: analyzed.findings,
    })
  } catch (err: any) {
    console.error('❌ [GET /api/inspections/last-findings] Error:', err?.message || err)
    return NextResponse.json({ error: err?.message || 'Error al obtener últimos hallazgos.' }, { status: 500 })
  }
}
