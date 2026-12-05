/**
 * @module app/api/inspections/submit/route
 * @description Endpoint autoritativo autenticado para crear (`POST`) y editar (`PUT`)
 *              inspecciones de supervisores de Tacos Gavilan con validación GPS en servidor,
 *              deduplicación por `idempotency_key`, recálculo de 8 secciones con soporte `N/A`,
 *              cierre automático sin hallazgos y despacho garantizado (`await`) de correos y MilesIQ.
 *
 * @businessRules
 * - Acceso exclusivo: `admin`, `supervisor`, `regional_manager`.
 * - **Creación (`POST`)**:
 *   * Deduplicación real con `idempotency_key` (si ya existe, retorna HTTP 200 sin duplicar).
 *   * Selfie obligatoria (`inspector_photo_url`) y GPS obligatorio validado en servidor `<= 100 m`
 *     contra `lib/store-coordinates.ts` y `stores.latitude/longitude` (cero bypass).
 *   * `inspection_date` y `shift` calculados estrictamente en `America/Los_Angeles`
 *     (día laboral `6:00 AM–5:59 AM`, turno `PM` desde `5:00 PM`).
 *   * Cierre automático: si `failed_items_count === 0 && partial_items_count === 0 && inline_comments_count === 0`,
 *     se guarda `estatus_admin = 'aprobado'`, `correction_status = 'none'`,
 *     `reviso_admin = 'Auto-aprobado (Sin hallazgos)'`; de lo contrario `'pendiente'` + `'action_required'`.
 *   * Side-effects ejecutados con `await` antes de responder: campanas internas a managers activos,
 *     correo vía Gmail del supervisor (`preferredUserId: inspector_id` + `replyTo` con respaldo
 *     `noreply@tacosgavilan.com`) y sincronización automática MilesIQ (exclusivamente para roles
 *     `supervisor` y `regional_manager`, enviando `referenceCreatedAt` y GPS verificado).
 * - **Edición (`PUT`)**:
 *   * `admin` NO requiere GPS al editar; `supervisor` solo puede editar sus propias inspecciones.
 *   * Preserva `inspector_id`, `supervisor_name`, `inspection_date`, `start_time`, `end_time`, `duration` y `shift`
 *     originales; jamás resucita fotos eliminadas; no re-dispara spam de "Nueva Inspección".
 *   * Si cambia `store_id`, concilia de forma segura (no bloqueante) los viajes `pending` vinculados en MilesIQ.
 *
 * @dataFlow
 * - `InspectionForm` -> `POST/PUT /api/inspections/submit` -> `verifyStaffAuth` -> validación GPS +
 *   recálculo en servidor -> `supervisor_inspections` -> `notifications` + `sendSystemEmail` + MilesIQ.
 * @notes
 * - [2026-12-04] Fix incidente Estefani Duran (Azusa): `idempotency_key` ahora verifica identidad real
 *   (`isGenuineIdempotentInspectionMatch`: misma tienda, mismo supervisor, mismo día laboral y mismo selfie o <=10 min).
 *   Si un borrador/caché móvil reenvía una llave vieja o de otra tienda, el servidor reemite una llave nueva
 *   (`insp_reissued_*`) y guarda la inspección en lugar de devolver un falso HTTP 200 deduplicado.
 */

import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { formatStoreDisplayName } from '@/lib/store-display'
import { reconcileInspectionMutationInMilesIQ } from '@/lib/miles-sync-engine'
import {
  INSPECTION_ALLOWED_SUBMIT_ROLES,
  INSPECTION_MAX_GPS_METERS,
  analyzeInspectionAnswers,
  autoSyncInspectionMileage,
  calculateDurationFromHHMM,
  dispatchInspectionCommentsNotification,
  findActiveAdminUserIds,
  findActiveStoreManagers,
  getLaBusinessContext,
  isGenuineIdempotentInspectionMatch,
  loadActiveStoresAndSupervisors,
  resolveUserInspectionScope,
  validateInspectionPhotoPolicy,
  validateStoreGpsProximity,
} from '../_shared'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const RETURN_COLUMNS = [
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
  'estatus_admin',
  'reviso_admin',
  'fecha_revision_admin',
  'observaciones',
  'photos',
  'photos_count',
  'inspector_photo_url',
  'notificaciones_enviadas',
  'idempotency_key',
  'created_at',
  'updated_at',
].join(', ')

function collectCleanPhotos(bodyPhotos: unknown, rawAnswers: unknown): string[] {
  const set = new Set<string>()
  const pushUrl = (u: unknown) => {
    if (typeof u === 'string' && u.trim().length > 0) {
      set.add(u.trim())
    }
  }
  if (Array.isArray(bodyPhotos)) {
    for (const u of bodyPhotos) pushUrl(u)
  }
  if (rawAnswers && typeof rawAnswers === 'object' && !Array.isArray(rawAnswers)) {
    const obj = rawAnswers as Record<string, any>
    if (obj.__question_photos && typeof obj.__question_photos === 'object') {
      for (const arr of Object.values(obj.__question_photos)) {
        if (Array.isArray(arr)) arr.forEach(pushUrl)
      }
    }
    if (obj.__text_photos && typeof obj.__text_photos === 'object') {
      for (const arr of Object.values(obj.__text_photos)) {
        if (Array.isArray(arr)) arr.forEach(pushUrl)
      }
    }
  }
  return Array.from(set)
}

function sanitizeTimeHHMM(raw: unknown, fallback: string): string {
  const s = String(raw || '').trim()
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(s)) return s.slice(0, 5)
  return fallback
}

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: INSPECTION_ALLOWED_SUBMIT_ROLES,
    allowCron: false,
  })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON inválido.' }, { status: 400 })
    }

    const { stores, storeById } = await loadActiveStoresAndSupervisors()
    const userScope = await resolveUserInspectionScope(auth.user, stores)
    if (!userScope.userId) {
      return NextResponse.json({ error: 'No se pudo identificar el usuario autenticado.' }, { status: 401 })
    }

    // 1. Validar sucursal activa, selfie y fecha laboral LA antes de evaluar idempotency_key
    const storeId = Number(body.store_id)
    const store = Number.isFinite(storeId) ? storeById.get(storeId) : undefined
    if (!store) {
      return NextResponse.json({ error: 'Sucursal inválida o inactiva.' }, { status: 400 })
    }

    const inspectorPhotoUrl = typeof body.inspector_photo_url === 'string' ? body.inspector_photo_url.trim() : ''
    if (!inspectorPhotoUrl) {
      return NextResponse.json(
        { error: 'La foto de evidencia del supervisor (selfie en tienda) es obligatoria.', code: 'SELFIE_REQUIRED' },
        { status: 400 }
      )
    }

    // Fecha de negocio California (6:00 AM–5:59 AM) y turno automático LA (PM >= 17:00)
    const laCtx = getLaBusinessContext(new Date())

    // 2. Deduplicación segura por idempotency_key: SOLO deduplicar reintentos genuinos de la MISMA tienda/visita.
    // Si un teléfono reenvía una llave vieja o de otra sucursal (ej. borrador huérfano), reemitir llave fresca y guardar.
    const rawIdemKey = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : ''
    let idempotencyKey: string | null = rawIdemKey ? rawIdemKey.slice(0, 128) : null
    let idempotencyKeyReissued = false
    if (idempotencyKey) {
      const { data: existingByKey } = await supabaseAdmin
        .from('supervisor_inspections')
        .select(RETURN_COLUMNS)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle()

      if (existingByKey) {
        const existingRec = existingByKey as any
        const matchCheck = isGenuineIdempotentInspectionMatch(existingRec, {
          storeId: store.id,
          inspectorId: userScope.userId,
          businessDate: laCtx.businessDate,
          inspectorPhotoUrl,
        })

        if (matchCheck.isMatch) {
          return NextResponse.json({
            success: true,
            deduplicated: true,
            inspection: existingByKey,
          })
        }

        const freshKey = `insp_reissued_${randomUUID()}`
        console.warn('⚠️ [POST /api/inspections/submit] Stale/mismatched idempotency_key reissued:', {
          reason: matchCheck.reason,
          oldKey: idempotencyKey,
          freshKey,
          existingId: existingRec.id,
          existingStoreId: existingRec.store_id,
          incomingStoreId: store.id,
          inspectorId: userScope.userId,
        })
        idempotencyKey = freshKey
        idempotencyKeyReissued = true
      }
    }

    // 4. Validar GPS obligatorio <= 100m en servidor (cero bypass en CREATE)
    const gpsLat = body.latitude ?? body.gps?.latitude
    const gpsLng = body.longitude ?? body.gps?.longitude
    const gpsCheck = validateStoreGpsProximity(store, gpsLat, gpsLng, INSPECTION_MAX_GPS_METERS)
    if (!gpsCheck.ok) {
      return NextResponse.json(
        {
          error: gpsCheck.error,
          code: gpsCheck.distanceMeters === null ? 'GPS_REQUIRED' : 'GPS_OUT_OF_RANGE',
          distanceMeters: gpsCheck.distanceMeters,
          maxMeters: gpsCheck.maxMeters,
        },
        { status: 400 }
      )
    }

    // 5. Validar answers JSONB, política híbrida de fotos 3 capas y recalcular scores autoritativamente
    const rawAnswers = body.answers
    if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
      return NextResponse.json({ error: 'El bloque de respuestas (answers) es obligatorio.' }, { status: 400 })
    }

    // 6b. Validación servidor de Política Híbrida de Fotos (4 fijas + 4 sorpresa del día + obligatoria en hallazgo + comentario en hallazgo)
    const photoValidation = await validateInspectionPhotoPolicy(supabaseAdmin, {
      storeId: store.id,
      hasDriveThru: store.has_drive_thru,
      businessDateLA: laCtx.businessDate,
      answers: rawAnswers,
    })

    if (photoValidation.missingPhotoQuestions.length > 0) {
      return NextResponse.json(
        {
          error: `Faltan ${photoValidation.missingPhotoQuestions.length} foto(s) obligatoria(s) para completar la inspección.`,
          code: 'REQUIRED_PHOTOS_MISSING',
          missingPhotoQuestions: photoValidation.missingPhotoQuestions,
          photoPolicySummary: photoValidation.photoPolicySummary,
        },
        { status: 400 }
      )
    }

    if (photoValidation.missingFindingComments.length > 0) {
      return NextResponse.json(
        {
          error: `Falta comentario explicativo en ${photoValidation.missingFindingComments.length} hallazgo(s) marcado(s).`,
          code: 'FINDING_COMMENT_REQUIRED',
          missingFindingComments: photoValidation.missingFindingComments,
          photoPolicySummary: photoValidation.photoPolicySummary,
        },
        { status: 400 }
      )
    }

    const analysis = analyzeInspectionAnswers(rawAnswers)
    const cleanPhotos = collectCleanPhotos(body.photos, rawAnswers)
    const observaciones = typeof body.observaciones === 'string' ? body.observaciones.trim() : ''

    const startTime = sanitizeTimeHHMM(body.start_time, laCtx.hhmm)
    const endTime = laCtx.hhmm
    const duration = calculateDurationFromHHMM(startTime, endTime)

    // 7. Resolver nombre y correo real del supervisor desde DB
    const { data: inspectorUser } = await supabaseAdmin
      .from('users')
      .select('id, full_name, email')
      .eq('id', userScope.userId)
      .maybeSingle()

    const inspectorName = String(
      inspectorUser?.full_name || auth.user.user_metadata?.full_name || auth.user.email || 'Supervisor'
    ).trim()
    const inspectorEmail = inspectorUser?.email || auth.user.email || null

    // 8. Regla #3 de Carlos: Cierre automático cuando no hay hallazgos ni comentarios
    const isAutoApproved =
      analysis.failed_items_count === 0 &&
      analysis.partial_items_count === 0 &&
      analysis.inline_comments_count === 0

    const insertPayload = {
      store_id: store.id,
      inspector_id: userScope.userId,
      supervisor_name: inspectorName,
      inspector_photo_url: inspectorPhotoUrl,
      inspection_date: laCtx.businessDate,
      inspection_time: endTime,
      start_time: startTime,
      end_time: endTime,
      duration,
      shift: laCtx.shift,
      overall_score: analysis.overall_score,
      service_score: analysis.sectionScoresByColumn.service_score,
      meat_score: analysis.sectionScoresByColumn.meat_score,
      food_score: analysis.sectionScoresByColumn.food_score,
      tortilla_score: analysis.sectionScoresByColumn.tortilla_score,
      cleaning_score: analysis.sectionScoresByColumn.cleaning_score,
      log_score: analysis.sectionScoresByColumn.log_score,
      grooming_score: analysis.sectionScoresByColumn.grooming_score,
      equipment_score: analysis.sectionScoresByColumn.equipment_score,
      findings_count: analysis.findings_count,
      failed_items_count: analysis.failed_items_count,
      partial_items_count: analysis.partial_items_count,
      correction_status: isAutoApproved ? 'none' : 'action_required',
      estatus_admin: isAutoApproved ? 'aprobado' : 'pendiente',
      reviso_admin: isAutoApproved ? 'Auto-aprobado (Sin hallazgos)' : null,
      fecha_revision_admin: isAutoApproved ? new Date().toISOString() : null,
      observaciones,
      tiene_observaciones: Boolean(observaciones) || analysis.inline_comments_count > 0,
      answers: rawAnswers,
      photos: cleanPhotos,
      photos_count: cleanPhotos.length,
      idempotency_key: idempotencyKey,
    }

    let { data: savedRow, error: insertErr } = await supabaseAdmin
      .from('supervisor_inspections')
      .insert([insertPayload])
      .select(RETURN_COLUMNS)
      .single()

    if (insertErr) {
      // Handle race condition on unique idempotency_key safely (never swallow cross-store collisions)
      if (idempotencyKey && (insertErr.code === '23505' || /idempotency/i.test(insertErr.message))) {
        const { data: raced } = await supabaseAdmin
          .from('supervisor_inspections')
          .select(RETURN_COLUMNS)
          .eq('idempotency_key', idempotencyKey)
          .maybeSingle()
        if (raced) {
          const racedMatch = isGenuineIdempotentInspectionMatch(raced as any, {
            storeId: store.id,
            inspectorId: userScope.userId,
            businessDate: laCtx.businessDate,
            inspectorPhotoUrl,
          })
          if (racedMatch.isMatch) {
            return NextResponse.json({ success: true, deduplicated: true, inspection: raced })
          }
          // Cross-store or stale collision during concurrent race -> reissue fresh key and insert once
          const retryKey = `insp_reissued_${randomUUID()}`
          const retryRes = await supabaseAdmin
            .from('supervisor_inspections')
            .insert([{ ...insertPayload, idempotency_key: retryKey }])
            .select(RETURN_COLUMNS)
            .single()
          if (!retryRes.error && retryRes.data) {
            savedRow = retryRes.data
            insertErr = null
            idempotencyKey = retryKey
            idempotencyKeyReissued = true
          } else {
            insertErr = retryRes.error
          }
        }
      }
      if (insertErr) {
        console.error('❌ [POST /api/inspections/submit] Insert error:', insertErr)
        return NextResponse.json({ error: insertErr.message }, { status: 500 })
      }
    }

    const saved = savedRow as any
    const savedId = Number(saved.id)
    const cleanStoreName = formatStoreDisplayName({ id: store.id, name: store.displayName }) || store.displayName
    const deepLink = `/inspecciones?openId=${savedId}`

    // 9. Side-effects ejecutados con AWAIT (cero peticiones abortadas por redirección!)
    const sideEffects: {
      adminBellCount: number
      emailSentTo: number
      emailDelivered: number
      managerBellCount: number
      emailProvider?: string
      emailErrors?: string[]
      mileage?: Awaited<ReturnType<typeof autoSyncInspectionMileage>>
    } = {
      adminBellCount: 0,
      emailSentTo: 0,
      emailDelivered: 0,
      managerBellCount: 0,
    }

    const isLowScore = analysis.overall_score !== null && analysis.overall_score < 87
    const hasManagerActionableContent =
      analysis.inline_comments_count > 0 || analysis.findings_count > 0 || Boolean(observaciones)

    // 9a. Campana interna a admins (y a managers activos si score < 87 y no se dispara el flujo de hallazgos)
    try {
      const adminIds = await findActiveAdminUserIds()
      const bellRecipients = new Set<number>(adminIds)
      if (isLowScore && !hasManagerActionableContent) {
        const activeMgrs = await findActiveStoreManagers(store.id, store.code, store.name)
        activeMgrs.forEach((m) => bellRecipients.add(m.id))
      }
      bellRecipients.delete(userScope.userId)

      if (bellRecipients.size > 0) {
        const scoreLabel = analysis.overall_score !== null ? `${analysis.overall_score}%` : 'N/A'
        const notifs = Array.from(bellRecipients).map((uid) => ({
          user_id: String(uid),
          title: isLowScore ? `Alerta Inspección (${scoreLabel}): ${cleanStoreName}` : `Nueva Inspección: ${cleanStoreName}`,
          message: `${inspectorName} completó la inspección de ${cleanStoreName} con ${scoreLabel}${
            analysis.findings_count > 0 ? ` (${analysis.findings_count} hallazgo(s))` : ' (Sin hallazgos)'
          }.`,
          type: isLowScore ? 'alert' : 'info',
          link: deepLink,
          reference_id: String(savedId),
          reference_type: 'supervisor_inspection',
        }))
        const { error: nErr } = await supabaseAdmin.from('notifications').insert(notifs)
        if (!nErr) sideEffects.adminBellCount = notifs.length
      }
    } catch (e: any) {
      console.warn('⚠️ [POST /api/inspections/submit] Admin bell notif error:', e?.message || e)
    }

    // 9b. Correo por Gmail del supervisor (`preferredUserId`) + campana warning a managers activos si hay comentarios/hallazgos
    if (hasManagerActionableContent) {
      try {
        const mailRes = await dispatchInspectionCommentsNotification({
          inspectionId: savedId,
          storeId: store.id,
          storeCode: store.code,
          storeName: store.displayName,
          inspectorId: userScope.userId,
          inspectorName,
          inspectorEmail,
          inspectionDate: laCtx.businessDate,
          overallScore: analysis.overall_score,
          comments: analysis.comments,
          findings: analysis.findings,
          observaciones,
        })
        sideEffects.emailSentTo = mailRes.sentTo
        sideEffects.emailDelivered = mailRes.delivered
        sideEffects.managerBellCount = mailRes.bellNotifications
        sideEffects.emailProvider = mailRes.providerUsed
        if (mailRes.errors.length > 0) sideEffects.emailErrors = mailRes.errors
      } catch (e: any) {
        console.warn('⚠️ [POST /api/inspections/submit] Comment email error:', e?.message || e)
        sideEffects.emailErrors = [e?.message || 'Error enviando correo']
      }
    }

    // 9c. Sincronización MilesIQ en servidor (solo supervisor / regional_manager; admin excluido para no generar millas accidentales)
    if (userScope.isSupervisor || userScope.isRegionalManager) {
      const parsedGpsLat = typeof gpsLat === 'number' ? gpsLat : Number(gpsLat)
      const parsedGpsLng = typeof gpsLng === 'number' ? gpsLng : Number(gpsLng)
      const verifiedLat = Number.isFinite(parsedGpsLat) ? parsedGpsLat : null
      const verifiedLng = Number.isFinite(parsedGpsLng) ? parsedGpsLng : null

      try {
        sideEffects.mileage = await autoSyncInspectionMileage({
          supervisorId: userScope.userId,
          supervisorName: inspectorName,
          supervisorEmail: inspectorEmail,
          targetStoreId: store.id,
          businessDate: laCtx.businessDate,
          currentInspectionId: savedId,
          referenceCreatedAt: saved.created_at || null,
          latitude: verifiedLat,
          longitude: verifiedLng,
        })
      } catch (e: any) {
        console.warn('⚠️ [POST /api/inspections/submit] MilesIQ auto-sync error:', e?.message || e)
        sideEffects.mileage = {
          created: false,
          reason: 'error',
          message: e?.message || 'Error sincronizando MilesIQ',
        }
      }
    }

    return NextResponse.json(
      {
        success: true,
        deduplicated: false,
        idempotencyKeyReissued,
        autoApproved: isAutoApproved,
        gpsDistanceMeters: gpsCheck.distanceMeters,
        inspection: saved,
        analysis: {
          overall_score: analysis.overall_score,
          section_scores: analysis.sectionScoresByColumn,
          findings_count: analysis.findings_count,
          failed_items_count: analysis.failed_items_count,
          partial_items_count: analysis.partial_items_count,
          inline_comments_count: analysis.inline_comments_count,
          na_items_count: analysis.na_items_count,
        },
        sideEffects,
        photoPolicySummary: photoValidation.photoPolicySummary,
      },
      { status: 201 }
    )
  } catch (err: any) {
    console.error('❌ [POST /api/inspections/submit] Critical error:', err?.message || err)
    return NextResponse.json({ error: err?.message || 'Error al guardar la inspección.' }, { status: 500 })
  }
}

export async function PUT(req: NextRequest) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: INSPECTION_ALLOWED_SUBMIT_ROLES,
    allowCron: false,
  })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON inválido.' }, { status: 400 })
    }

    const inspectionId = Number(body.id)
    if (!Number.isSafeInteger(inspectionId) || inspectionId <= 0) {
      return NextResponse.json({ error: 'Se requiere un ID de inspección válido para editar.' }, { status: 400 })
    }

    const { stores, storeById } = await loadActiveStoresAndSupervisors()
    const userScope = await resolveUserInspectionScope(auth.user, stores)

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from('supervisor_inspections')
      .select(
        'id, store_id, inspector_id, supervisor_name, inspection_date, inspection_time, start_time, end_time, duration, shift, estatus_admin, reviso_admin, fecha_revision_admin, correction_status, inspector_photo_url'
      )
      .eq('id', inspectionId)
      .maybeSingle()

    if (fetchErr) return NextResponse.json({ error: fetchErr.message }, { status: 500 })
    if (!existing) return NextResponse.json({ error: 'Inspección no encontrada.' }, { status: 404 })

    // Ownership check: supervisor solo edita sus propias inspecciones; admin/regional_manager cualquiera
    if (
      userScope.isSupervisor &&
      (userScope.userId === null || Number(existing.inspector_id) !== userScope.userId)
    ) {
      return NextResponse.json(
        { error: 'Acceso denegado: solo puedes editar tus propias inspecciones.' },
        { status: 403 }
      )
    }

    const targetStoreId = body.store_id ? Number(body.store_id) : Number(existing.store_id)
    const store = storeById.get(targetStoreId)
    if (!store) {
      return NextResponse.json({ error: 'Sucursal inválida o inactiva.' }, { status: 400 })
    }

    // Regla 2b de Carlos: Admin editando NO requiere GPS; no-admin sí valida GPS <= 100m
    if (!userScope.isAdmin) {
      const gpsLat = body.latitude ?? body.gps?.latitude
      const gpsLng = body.longitude ?? body.gps?.longitude
      const gpsCheck = validateStoreGpsProximity(store, gpsLat, gpsLng, INSPECTION_MAX_GPS_METERS)
      if (!gpsCheck.ok) {
        return NextResponse.json(
          {
            error: gpsCheck.error,
            code: gpsCheck.distanceMeters === null ? 'GPS_REQUIRED' : 'GPS_OUT_OF_RANGE',
            distanceMeters: gpsCheck.distanceMeters,
            maxMeters: gpsCheck.maxMeters,
          },
          { status: 400 }
        )
      }
    }

    const rawAnswers = body.answers
    if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
      return NextResponse.json({ error: 'El bloque de respuestas (answers) es obligatorio.' }, { status: 400 })
    }

    const analysis = analyzeInspectionAnswers(rawAnswers)

    // NO resucitar fotos eliminadas: usar estrictamente las fotos del payload editado + answers
    const cleanPhotos = collectCleanPhotos(body.photos, rawAnswers)
    const observaciones = typeof body.observaciones === 'string' ? body.observaciones.trim() : ''
    const inspectorPhotoUrl =
      typeof body.inspector_photo_url === 'string' && body.inspector_photo_url.trim()
        ? body.inspector_photo_url.trim()
        : existing.inspector_photo_url

    const hasFindingsOrComments =
      analysis.failed_items_count > 0 ||
      analysis.partial_items_count > 0 ||
      analysis.inline_comments_count > 0

    const curCorr = String(existing.correction_status || 'none')
    let nextCorr = curCorr
    let nextStatus = existing.estatus_admin || 'pendiente'
    let nextReviso = existing.reviso_admin
    let nextFechaRev = existing.fecha_revision_admin

    if (curCorr === 'none' && hasFindingsOrComments) {
      nextCorr = 'action_required'
      if (nextStatus === 'aprobado' && existing.reviso_admin === 'Auto-aprobado (Sin hallazgos)') {
        nextStatus = 'pendiente'
        nextReviso = null
        nextFechaRev = null
      }
    } else if (curCorr === 'action_required' && !hasFindingsOrComments) {
      nextCorr = 'none'
      if (nextStatus === 'pendiente') {
        nextStatus = 'aprobado'
        nextReviso = 'Auto-aprobado (Sin hallazgos)'
        nextFechaRev = new Date().toISOString()
      }
    }

    // Preservar estrictamente inspector_id, supervisor_name, inspection_date, start_time, end_time, duration, shift
    const updatePayload = {
      store_id: store.id,
      inspector_photo_url: inspectorPhotoUrl,
      overall_score: analysis.overall_score,
      service_score: analysis.sectionScoresByColumn.service_score,
      meat_score: analysis.sectionScoresByColumn.meat_score,
      food_score: analysis.sectionScoresByColumn.food_score,
      tortilla_score: analysis.sectionScoresByColumn.tortilla_score,
      cleaning_score: analysis.sectionScoresByColumn.cleaning_score,
      log_score: analysis.sectionScoresByColumn.log_score,
      grooming_score: analysis.sectionScoresByColumn.grooming_score,
      equipment_score: analysis.sectionScoresByColumn.equipment_score,
      findings_count: analysis.findings_count,
      failed_items_count: analysis.failed_items_count,
      partial_items_count: analysis.partial_items_count,
      correction_status: nextCorr,
      estatus_admin: nextStatus,
      reviso_admin: nextReviso,
      fecha_revision_admin: nextFechaRev,
      observaciones,
      tiene_observaciones: Boolean(observaciones) || analysis.inline_comments_count > 0,
      answers: rawAnswers,
      photos: cleanPhotos,
      photos_count: cleanPhotos.length,
    }

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('supervisor_inspections')
      .update(updatePayload)
      .eq('id', inspectionId)
      .select(RETURN_COLUMNS)
      .single()

    if (updErr) {
      return NextResponse.json({ error: updErr.message }, { status: 500 })
    }

    const updatedRow = updated as any
    const previousStoreId = Number(existing.store_id)
    const storeChanged = Number.isFinite(previousStoreId) && previousStoreId !== store.id
    let mileageReconcile: { updated: number; deleted: number; warning?: string } | undefined

    if (storeChanged) {
      const previousStore = storeById.get(previousStoreId)
      const previousStoreName =
        previousStore?.displayName ||
        previousStore?.name ||
        formatStoreDisplayName(previousStoreId) ||
        undefined
      try {
        mileageReconcile = await reconcileInspectionMutationInMilesIQ(supabaseAdmin, {
          inspectionId: Number(updatedRow.id),
          action: 'store_changed',
          supervisorId: existing.inspector_id != null ? Number(existing.inspector_id) : undefined,
          businessDate: updatedRow.inspection_date || existing.inspection_date || undefined,
          previousStoreName,
          newStoreId: store.id,
        })
      } catch (reconcileErr: any) {
        console.warn('⚠️ [PUT /api/inspections/submit] MilesIQ reconcile error:', reconcileErr?.message || reconcileErr)
      }
    }

    return NextResponse.json({
      success: true,
      edited: true,
      inspection: updated,
      ...(mileageReconcile ? { mileageReconcile } : {}),
      analysis: {
        overall_score: analysis.overall_score,
        section_scores: analysis.sectionScoresByColumn,
        findings_count: analysis.findings_count,
        failed_items_count: analysis.failed_items_count,
        partial_items_count: analysis.partial_items_count,
        inline_comments_count: analysis.inline_comments_count,
        na_items_count: analysis.na_items_count,
      },
    })
  } catch (err: any) {
    console.error('❌ [PUT /api/inspections/submit] Critical error:', err?.message || err)
    return NextResponse.json({ error: err?.message || 'Error al actualizar la inspección.' }, { status: 500 })
  }
}
