/**
 * @module app/api/inspections/[id]/route
 * @description Endpoint autenticado para detalle (`GET`), acciones de revisión/corrección/comentario (`PATCH`)
 *              y eliminación administrativa (`DELETE`) de una inspección de supervisor individual.
 *
 * @businessRules
 * - `GET`: Devuelve detalle completo (incluyendo `answers`, `photos`, `correction_photos`, `findings`
 *   extraídos bilingüemente e `inspection_comments` en orden cronológico). Managers solo pueden leer
 *   inspecciones de su propia sucursal (política *fail-closed*).
 * - `PATCH`: Tres acciones explícitas con RBAC estricto:
 *   1. `update_status`: solo `admin`, `regional_manager`, o un `supervisor` distinto al autor
 *      (`inspector_id !== auth.user.id` — prohíbe auto-aprobación y prohíbe que un manager apruebe
 *      la inspección de su supervisor). Al aprobar/cerrar una corrección, marca `correction_status = 'verified'`.
 *   2. `submit_correction`: solo `manager`/`gerente`/`general_manager` de esa sucursal, `admin` o
 *      `regional_manager`. Actualiza `correction_status = 'corrected'`, `correction_notes`,
 *      `correction_photos`, `corrected_by`, `corrected_at` y notifica al supervisor y admins.
 *   3. `add_comment`: staff autorizado con alcance válido; inserta usando `user_id`/`user_name`/`user_role`
 *      autoritativos de sesión/BD (jamás del payload cliente) y notifica a la contraparte.
 * - Todas las notificaciones enlazan a `/inspecciones?openId=<id>`.
 * - `DELETE`: estrictamente exclusivo para `admin`. Purga primero `inspection_comments` asociados
 *   para evitar registros huérfanos y concilia de forma segura (no bloqueante) viajes `pending` en MilesIQ.
 *
 * @dataFlow
 * - `GET/PATCH/DELETE /api/inspections/[id]` -> `verifyStaffAuth` -> `supabaseAdmin` -> JSON.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { formatStoreDisplayName } from '@/lib/store-display'
import { reconcileInspectionMutationInMilesIQ } from '@/lib/miles-sync-engine'
import {
  INSPECTION_ALLOWED_VIEW_ROLES,
  analyzeInspectionAnswers,
  findActiveAdminUserIds,
  findActiveStoreManagers,
  loadActiveStoresAndSupervisors,
  resolveUserInspectionScope,
} from '../_shared'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const DETAIL_COLUMNS = [
  'id',
  'store_id',
  'inspector_id',
  'supervisor_name',
  'inspection_date',
  'inspection_time',
  'start_time',
  'end_time',
  'duration',
  'shift',
  'overall_score',
  'service_score',
  'meat_score',
  'food_score',
  'tortilla_score',
  'cleaning_score',
  'log_score',
  'grooming_score',
  'equipment_score',
  'findings_count',
  'failed_items_count',
  'partial_items_count',
  'correction_status',
  'correction_notes',
  'correction_photos',
  'corrected_by',
  'corrected_at',
  'estatus_admin',
  'reviso_admin',
  'comentarios_admin',
  'fecha_revision_admin',
  'observaciones',
  'answers',
  'photos',
  'photos_count',
  'inspector_photo_url',
  'notificaciones_enviadas',
  'idempotency_key',
  'created_at',
  'updated_at',
].join(', ')

type RouteContext = {
  params: Promise<{ id: string }> | { id: string }
}

async function resolveNumericId(context: RouteContext): Promise<number | null> {
  const params = await Promise.resolve(context.params)
  const raw = String(params?.id || '').trim()
  if (!/^\d+$/.test(raw)) return null
  const num = Number(raw)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

async function resolveActorProfile(userId: number | null, fallbackName?: string | null): Promise<{
  id: number | null
  fullName: string
}> {
  if (userId) {
    const { data } = await supabaseAdmin
      .from('users')
      .select('id, full_name, email')
      .eq('id', userId)
      .maybeSingle()
    if (data) {
      return {
        id: Number(data.id),
        fullName: String(data.full_name || data.email || fallbackName || 'Usuario').trim(),
      }
    }
  }
  return { id: userId, fullName: String(fallbackName || 'Usuario').trim() }
}

export async function GET(req: NextRequest, context: RouteContext) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: INSPECTION_ALLOWED_VIEW_ROLES,
    allowCron: false,
  })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  try {
    const inspectionId = await resolveNumericId(context)
    if (!inspectionId) {
      return NextResponse.json({ error: 'ID de inspección inválido.' }, { status: 400 })
    }

    const { stores, storeById, supervisorById } = await loadActiveStoresAndSupervisors()
    const userScope = await resolveUserInspectionScope(auth.user, stores)

    const { data: inspection, error } = await supabaseAdmin
      .from('supervisor_inspections')
      .select(DETAIL_COLUMNS)
      .eq('id', inspectionId)
      .maybeSingle()

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    if (!inspection) {
      return NextResponse.json({ error: 'Inspección no encontrada.' }, { status: 404 })
    }

    const insp = inspection as any
    const storeId = Number(insp.store_id)
    if (userScope.isManager && !userScope.allowedStoreIdsForAll.includes(storeId)) {
      return NextResponse.json(
        { error: 'Acceso denegado: no tienes permisos para ver inspecciones de otra sucursal.' },
        { status: 403 }
      )
    }

    const [commentsRes, correctorRes] = await Promise.all([
      supabaseAdmin
        .from('inspection_comments')
        .select('id, inspection_id, user_id, user_name, user_role, content, created_at')
        .eq('inspection_id', inspectionId)
        .order('created_at', { ascending: true }),
      insp.corrected_by
        ? supabaseAdmin
            .from('users')
            .select('id, full_name, role')
            .eq('id', Number(insp.corrected_by))
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ])

    const st = storeById.get(storeId)
    const sup = supervisorById.get(Number(insp.inspector_id))
    const analyzed = analyzeInspectionAnswers(insp.answers)
    const photosArr = Array.isArray(insp.photos)
      ? insp.photos.filter((u: unknown): u is string => typeof u === 'string' && u.trim().length > 0)
      : []

    const canApproveThis =
      userScope.isAdmin ||
      userScope.isRegionalManager ||
      (userScope.isSupervisor && userScope.userId !== null && Number(insp.inspector_id) !== userScope.userId)

    const canSubmitCorrection =
      userScope.isAdmin ||
      userScope.isRegionalManager ||
      (userScope.isManager && userScope.allowedStoreIdsForAll.includes(storeId))

    return NextResponse.json({
      inspection: {
        ...insp,
        id: Number(insp.id),
        store_id: storeId,
        store_name: st?.displayName || formatStoreDisplayName(storeId) || 'Sucursal',
        store_code: st?.code || null,
        inspector_id: Number(insp.inspector_id),
        supervisor_display_name: sup?.full_name || insp.supervisor_name || 'Supervisor',
        estatus_admin: String(insp.estatus_admin || 'pendiente').trim().toLowerCase() || 'pendiente',
        correction_status: String(insp.correction_status || 'none'),
        correction_photos: Array.isArray(insp.correction_photos) ? insp.correction_photos : [],
        corrected_by_name: (correctorRes as any)?.data?.full_name || null,
        photos: photosArr,
        photos_count: Math.max(Number(insp.photos_count) || 0, photosArr.length),
        findings_count: Math.max(Number(insp.findings_count) || 0, analyzed.findings_count),
        failed_items_count: Math.max(Number(insp.failed_items_count) || 0, analyzed.failed_items_count),
        partial_items_count: Math.max(Number(insp.partial_items_count) || 0, analyzed.partial_items_count),
      },
      findings: analyzed.findings,
      inlineComments: analyzed.comments,
      comments: commentsRes.data || [],
      permissions: {
        canApproveStatus: canApproveThis,
        canSubmitCorrection,
        canDelete: userScope.canDelete,
        canEdit:
          userScope.isAdmin ||
          userScope.isRegionalManager ||
          (userScope.isSupervisor && userScope.userId !== null && Number(insp.inspector_id) === userScope.userId),
      },
    })
  } catch (err: any) {
    console.error('❌ [GET /api/inspections/[id]] Error:', err?.message || err)
    return NextResponse.json({ error: err?.message || 'Error al cargar detalle de inspección.' }, { status: 500 })
  }
}

export async function PATCH(req: NextRequest, context: RouteContext) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: INSPECTION_ALLOWED_VIEW_ROLES,
    allowCron: false,
  })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  try {
    const inspectionId = await resolveNumericId(context)
    if (!inspectionId) {
      return NextResponse.json({ error: 'ID de inspección inválido.' }, { status: 400 })
    }

    const body = await req.json().catch(() => ({}))
    const action = String(body?.action || '').trim().toLowerCase()
    if (!['update_status', 'submit_correction', 'add_comment'].includes(action)) {
      return NextResponse.json(
        { error: "Acción inválida. Use 'update_status', 'submit_correction' o 'add_comment'." },
        { status: 400 }
      )
    }

    const { stores, storeById } = await loadActiveStoresAndSupervisors()
    const userScope = await resolveUserInspectionScope(auth.user, stores)

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from('supervisor_inspections')
      .select('id, store_id, inspector_id, supervisor_name, inspection_date, estatus_admin, correction_status')
      .eq('id', inspectionId)
      .maybeSingle()

    if (fetchErr) return NextResponse.json({ error: fetchErr.message }, { status: 500 })
    if (!existing) return NextResponse.json({ error: 'Inspección no encontrada.' }, { status: 404 })

    const storeId = Number(existing.store_id)
    const st = storeById.get(storeId)
    const storeName = st?.displayName || formatStoreDisplayName(storeId) || 'Sucursal'
    const actor = await resolveActorProfile(userScope.userId, auth.user.user_metadata?.full_name || auth.user.email)
    const deepLink = `/inspecciones?openId=${inspectionId}`

    // ── ACTION 1: update_status (Admin, Regional Manager, or DIFFERENT Supervisor — NEVER self-approval or Manager!) ──
    if (action === 'update_status') {
      const isDifferentSupervisor =
        userScope.isSupervisor && userScope.userId !== null && Number(existing.inspector_id) !== userScope.userId
      const allowed = userScope.isAdmin || userScope.isRegionalManager || isDifferentSupervisor

      if (!allowed) {
        return NextResponse.json(
          {
            error:
              'Acceso denegado: no puedes aprobar/cambiar estatus de tu propia inspección ni como gerente de sucursal.',
          },
          { status: 403 }
        )
      }

      const nextStatus = String(body.estatus_admin || '').trim().toLowerCase()
      if (!['pendiente', 'aprobado', 'rechazado', 'cerrado'].includes(nextStatus)) {
        return NextResponse.json(
          { error: "estatus_admin inválido. Use 'pendiente', 'aprobado', 'rechazado' o 'cerrado'." },
          { status: 400 }
        )
      }

      const reviewNote = typeof body.review_note === 'string'
        ? body.review_note.trim()
        : typeof body.comentarios_admin === 'string'
          ? body.comentarios_admin.trim()
          : undefined

      const currentCorr = String(existing.correction_status || 'none').toLowerCase()
      let nextCorrectionStatus = currentCorr
      if ((nextStatus === 'aprobado' || nextStatus === 'cerrado') && (currentCorr === 'corrected' || currentCorr === 'action_required')) {
        nextCorrectionStatus = 'verified'
      } else if (nextStatus === 'rechazado' && currentCorr === 'corrected') {
        nextCorrectionStatus = 'action_required'
      }

      const updatePayload: Record<string, unknown> = {
        estatus_admin: nextStatus,
        reviso_admin: actor.fullName,
        fecha_revision_admin: new Date().toISOString(),
        correction_status: nextCorrectionStatus,
      }
      if (reviewNote !== undefined) {
        updatePayload.comentarios_admin = reviewNote
      }

      const { data: updated, error: updErr } = await supabaseAdmin
        .from('supervisor_inspections')
        .update(updatePayload)
        .eq('id', inspectionId)
        .select('id, estatus_admin, reviso_admin, comentarios_admin, fecha_revision_admin, correction_status, updated_at')
        .single()

      if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 })

      // Notify supervisor (if different from actor) & store managers on rejection/verification
      const notifRows: any[] = []
      const notifiedIds = new Set<number>()
      if (existing.inspector_id && Number(existing.inspector_id) !== actor.id) {
        notifiedIds.add(Number(existing.inspector_id))
        notifRows.push({
          user_id: String(existing.inspector_id),
          title: `Inspección ${nextStatus.toUpperCase()}: ${storeName}`,
          message: `${actor.fullName} actualizó tu inspección de ${storeName} a "${nextStatus}"${reviewNote ? `: ${reviewNote.slice(0, 120)}` : '.'}`,
          type: nextStatus === 'rechazado' ? 'warning' : 'info',
          link: deepLink,
          reference_id: String(inspectionId),
          reference_type: 'supervisor_inspection',
        })
      }

      if (nextStatus === 'rechazado' || nextCorrectionStatus === 'verified') {
        const managers = await findActiveStoreManagers(storeId, st?.code, st?.name)
        for (const m of managers) {
          if (m.id === actor.id || notifiedIds.has(m.id)) continue
          notifiedIds.add(m.id)
          notifRows.push({
            user_id: String(m.id),
            title:
              nextCorrectionStatus === 'verified'
                ? `Corrección verificada: ${storeName}`
                : `Corrección rechazada: ${storeName}`,
            message:
              nextCorrectionStatus === 'verified'
                ? `${actor.fullName} verificó y cerró la inspección de ${storeName}.`
                : `${actor.fullName} solicitó nueva evidencia de corrección en ${storeName}${reviewNote ? `: ${reviewNote.slice(0, 120)}` : '.'}`,
            type: nextStatus === 'rechazado' ? 'warning' : 'info',
            link: deepLink,
            reference_id: String(inspectionId),
            reference_type: 'supervisor_inspection',
          })
        }
      }

      if (notifRows.length > 0) {
        await supabaseAdmin.from('notifications').insert(notifRows)
      }

      return NextResponse.json({ success: true, inspection: updated })
    }

    // ── ACTION 2: submit_correction (Store Manager of THIS store, Admin, Regional Manager) ──
    if (action === 'submit_correction') {
      const canSubmit =
        userScope.isAdmin ||
        userScope.isRegionalManager ||
        (userScope.isManager && userScope.allowedStoreIdsForAll.includes(storeId))

      if (!canSubmit) {
        return NextResponse.json(
          { error: 'Acceso denegado: solo el gerente de esta sucursal o un administrador puede enviar correcciones.' },
          { status: 403 }
        )
      }

      const correctionNotes = typeof body.correction_notes === 'string' ? body.correction_notes.trim() : ''
      const correctionPhotos = Array.isArray(body.correction_photos)
        ? Array.from(
            new Set(
              body.correction_photos
                .filter((u: unknown): u is string => typeof u === 'string' && /^https?:\/\//i.test(u.trim()))
                .map((u: string) => u.trim())
            )
          ).slice(0, 20)
        : []

      if (!correctionNotes && correctionPhotos.length === 0) {
        return NextResponse.json(
          { error: 'Debes agregar notas de corrección o al menos una foto de evidencia.' },
          { status: 400 }
        )
      }

      const nextAdminStatus =
        String(existing.estatus_admin || '').toLowerCase() === 'rechazado'
          ? 'pendiente'
          : existing.estatus_admin || 'pendiente'

      const { data: updated, error: updErr } = await supabaseAdmin
        .from('supervisor_inspections')
        .update({
          correction_status: 'corrected',
          correction_notes: correctionNotes || null,
          correction_photos: correctionPhotos,
          corrected_by: actor.id,
          corrected_at: new Date().toISOString(),
          estatus_admin: nextAdminStatus,
        })
        .eq('id', inspectionId)
        .select('id, correction_status, correction_notes, correction_photos, corrected_by, corrected_at, estatus_admin, updated_at')
        .single()

      if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 })

      // Notify supervisor + active admins
      const adminIds = await findActiveAdminUserIds()
      const recipients = new Set<number>(adminIds)
      if (existing.inspector_id) recipients.add(Number(existing.inspector_id))
      if (actor.id) recipients.delete(actor.id)

      if (recipients.size > 0) {
        const notifRows = Array.from(recipients).map((uid) => ({
          user_id: String(uid),
          title: `Corrección enviada: ${storeName}`,
          message: `${actor.fullName} subió evidencia de corrección (${correctionPhotos.length} foto(s)) para la inspección de ${storeName}.`,
          type: 'info',
          link: deepLink,
          reference_id: String(inspectionId),
          reference_type: 'supervisor_inspection',
        }))
        await supabaseAdmin.from('notifications').insert(notifRows)
      }

      return NextResponse.json({
        success: true,
        inspection: {
          ...updated,
          corrected_by_name: actor.fullName,
        },
      })
    }

    // ── ACTION 3: add_comment ──
    if (userScope.isManager && !userScope.allowedStoreIdsForAll.includes(storeId)) {
      return NextResponse.json(
        { error: 'Acceso denegado: no puedes comentar en inspecciones de otra sucursal.' },
        { status: 403 }
      )
    }

    const commentText = typeof body.comment === 'string'
      ? body.comment.trim()
      : typeof body.content === 'string'
        ? body.content.trim()
        : ''

    if (!commentText) {
      return NextResponse.json({ error: 'El comentario no puede estar vacío.' }, { status: 400 })
    }
    if (commentText.length > 2000) {
      return NextResponse.json({ error: 'El comentario excede el máximo de 2,000 caracteres.' }, { status: 400 })
    }

    const { data: insertedComment, error: commErr } = await supabaseAdmin
      .from('inspection_comments')
      .insert([
        {
          inspection_id: inspectionId,
          user_id: actor.id !== null ? String(actor.id) : null,
          user_name: actor.fullName,
          user_role: userScope.normalizedRole,
          content: commentText,
        },
      ])
      .select('id, inspection_id, user_id, user_name, user_role, content, created_at')
      .single()

    if (commErr) return NextResponse.json({ error: commErr.message }, { status: 500 })

    // Notify counterpart
    const recipients = new Set<number>()
    if (userScope.isManager) {
      if (existing.inspector_id) recipients.add(Number(existing.inspector_id))
      const admins = await findActiveAdminUserIds()
      admins.forEach((id) => recipients.add(id))
    } else {
      const managers = await findActiveStoreManagers(storeId, st?.code, st?.name)
      managers.forEach((m) => recipients.add(m.id))
      if (existing.inspector_id) recipients.add(Number(existing.inspector_id))
    }
    if (actor.id) recipients.delete(actor.id)

    if (recipients.size > 0) {
      const notifRows = Array.from(recipients).map((uid) => ({
        user_id: String(uid),
        title: `Nuevo comentario en Inspección: ${storeName}`,
        message: `${actor.fullName}: "${commentText.slice(0, 140)}"`,
        type: 'info',
        link: deepLink,
        reference_id: String(inspectionId),
        reference_type: 'supervisor_inspection',
      }))
      await supabaseAdmin.from('notifications').insert(notifRows)
    }

    return NextResponse.json({ success: true, comment: insertedComment })
  } catch (err: any) {
    console.error('❌ [PATCH /api/inspections/[id]] Error:', err?.message || err)
    return NextResponse.json({ error: err?.message || 'Error al actualizar inspección.' }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: ['admin', 'administrador'],
    allowCron: false,
  })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'Acceso restringido a administradores.' }, { status: 403 })
  }

  try {
    const inspectionId = await resolveNumericId(context)
    if (!inspectionId) {
      return NextResponse.json({ error: 'ID de inspección inválido.' }, { status: 400 })
    }

    const { data: existing } = await supabaseAdmin
      .from('supervisor_inspections')
      .select('id, store_id, inspector_id, inspection_date')
      .eq('id', inspectionId)
      .maybeSingle()

    if (!existing) {
      return NextResponse.json({ error: 'Inspección no encontrada.' }, { status: 404 })
    }

    let previousStoreName: string | undefined
    if (existing.store_id != null) {
      const { data: stRow } = await supabaseAdmin
        .from('stores')
        .select('id, name, code')
        .eq('id', Number(existing.store_id))
        .maybeSingle()
      previousStoreName =
        formatStoreDisplayName({ id: existing.store_id, name: stRow?.name, code: stRow?.code }) ||
        (stRow?.name ? String(stRow.name) : undefined)
    }

    // Delete child comments first (prevents orphans)
    await supabaseAdmin.from('inspection_comments').delete().eq('inspection_id', inspectionId)

    // Reconcile MilesIQ BEFORE deleting supervisor_inspections:
    // supervisor_mileage_trips.inspection_id has ON DELETE SET NULL, so reconciling first preserves
    // exact FK matching on pending linked trips and protectedTrips warnings on approved/HR/paid trips.
    let mileageReconcile: { updated: number; deleted: number; warning?: string } | undefined
    try {
      mileageReconcile = await reconcileInspectionMutationInMilesIQ(supabaseAdmin, {
        inspectionId: Number(existing.id),
        action: 'deleted',
        supervisorId: existing.inspector_id != null ? Number(existing.inspector_id) : undefined,
        businessDate: existing.inspection_date ? String(existing.inspection_date) : undefined,
        previousStoreName,
      })
    } catch (reconcileErr: any) {
      console.warn('⚠️ [DELETE /api/inspections/[id]] MilesIQ reconcile error:', reconcileErr?.message || reconcileErr)
    }

    const { error: delErr } = await supabaseAdmin
      .from('supervisor_inspections')
      .delete()
      .eq('id', inspectionId)

    if (delErr) {
      return NextResponse.json({ error: delErr.message }, { status: 500 })
    }

    return NextResponse.json({
      success: true,
      deletedId: inspectionId,
      ...(mileageReconcile ? { mileageReconcile } : {}),
    })
  } catch (err: any) {
    console.error('❌ [DELETE /api/inspections/[id]] Error:', err?.message || err)
    return NextResponse.json({ error: err?.message || 'Error al eliminar inspección.' }, { status: 500 })
  }
}
