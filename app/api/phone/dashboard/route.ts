/**
 * @module api/phone/dashboard
 * @description API administrativa y operativa con RBAC por sucursal para la Contestadora IA Multi-Sucursal (`/admin/llamadas`)
 * y para las alertas de recados prioritarios en la terminal del Manager (`/order-ready-board`).
 *
 * @businessRules
 * - **RBAC Estricto (`authorizePhoneModuleRequest`)**:
 *   * `admin` / `administrador` / `supervisor`: Acceso global a las 15 tiendas, reglas de conocimiento, horarios festivos y configuraciones.
 *   * `manager` / `general_manager` / `asistente`: Acceso aislado exclusivamente a su sucursal asignada (`allowedStoreIds`) para ver llamadas,
 *     consultar reglas y resolver recados telefónicos (`callback_request`).
 * - **Aislamiento de Pruebas (`source = 'twilio'` vs `'simulator'`)**:
 *   * `GET ?callbacksOnly=true` filtra por defecto `source = 'twilio'` para que las pruebas del simulador jamás disparen banners rojos
 *     en las PCs operativas de tienda (`/order-ready-board`). Solo usuarios `isGlobalAdmin` (`Admin`/`Supervisor`) pueden pasar
 *     `?includeSimulator=true` para activar la Vista Previa Admin en `/order-ready-board`.
 * - **KPIs Exactos en Base de Datos**: Calcula conteos reales directamente en PostgreSQL (`count: 'exact'`) sin truncarse al límite
 *   de paginación de la tabla visual, y calcula `resolvedByAiPct` únicamente sobre llamadas con `turns_count > 0`.
 * - **Cero Desvío a Celulares de Gerentes (`allow_live_transfer = false`)**: Por política de Tacos Gavilan, jamás se desvían
 *   llamadas a teléfonos personales de gerentes; `PATCH store_config` fuerza `allow_live_transfer = false` y
 *   `manager_transfer_phone = null`, validando únicamente unicidad E.164 de `twilio_phone_number`.
 *
 * @dataFlow
 * - `/admin/llamadas` o `/order-ready-board` -> `GET / POST / PATCH / DELETE /api/phone/dashboard` -> `supabaseAdmin`.
 *
 * @notes
 * - Incluye acción `dismiss_unanswered` en `PATCH` para descartar preguntas irrelevantes sin ensuciar la Base de Conocimiento,
 *   y soporte completo `PATCH` para `special_hours`.
 * - Blindaje 2026-11-12: limpieza de sesiones colgadas con throttle 5 min en RAM, ordenamiento de recados `pending` por urgencia (`critical`>`high`>`normal`),
 *   `resolvedByAiPct` real sobre llamadas Twilio, validación estricta UUID/fecha/tienda/anti-bucle de `stores.phone` y rechazo 400/409 limpio.
 * - Blindaje 2026-11-17: validación de unicidad `twilio_phone_number` también cuando cambia únicamente `routing_mode` a `direct_twilio`;
 *   atribución de `resolved_by` exclusiva desde sesión autenticada (ignora `resolved_by_name` de cliente); paginación keyset acotada O(log N)
 *   sobre `idx_phone_callbacks_pending_critical_scoped` con tope de seguridad (10,000 registros) y detección explícita de truncamiento
 *   (`callbacksPagination.criticalPendingTruncated` / `pendingTruncated`) para nunca presentar una lista truncada como completa;
 *   y propagación explícita HTTP 500 en el panel.
 * - Blindaje 2026-11-18: el barrido en segundo plano jamás borra tombstones >24h a ciegas; primero reconcilia sesiones colgadas
 *   con tombstones pendientes y depura únicamente los tombstones >24h cuyo cierre ya quedó comprobado en `phone_calls`
 *   (`cleanupOrReconcileExpiredTombstones`), mientras el fallback visual de configuración ausente usa `is_enabled: false`.
 * - Blindaje 2026-11-19: autorización RBAC ANTES de consultar `phone_callback_requests` en `PATCH callback_request` (cierra oráculo UUID sin sesión);
 *   bandeja dedicada para recados `urgency='high'` para que notas de empaque `condiments_note` (`normal`) nunca desplacen alertas urgentes de gerente;
 *   desambiguación explícita `stores!phone_callback_requests_store_id_fkey(id, name)` contra futuras FKs en `origin_store_id`; validación horaria 06:00–05:59 exacta en festivos;
 *   y sincronización bidireccional en vivo con Kore Drive-Thru (`invalidateKoreKnowledgeCache` + `syncPhoneKbMutationBackToLearning`).
 * - Optimización 2026-11-19 (Paquete 1B): ruta rápida de 1 sola consulta (`{ count: 'exact' }.limit(51)`) en `callbacksOnly=true&status=pending`
 *   cuando existen `<= 50` recados pendientes en el alcance (ordenando por urgencia en JS con `mergeAndSortCallbacks` y cayendo al esquema
 *   completo de 6 consultas únicamente cuando `count > 50`).
 * - [2026-11-24] Normalización de nombres de sucursal sin prefijos `#` (`formatStoreDisplayName`) y ordenamiento alfabético A–Z (`sortStoresAlphabetically`) en `stores` y referencias anidadas.
 * - [2026-12-14] P0.4 / P2.3 Blindaje `ci_small` 2 GB RAM + Accountability: `maxDuration = 30`, `GET` 100% read-only (sin `runStaleSweep`),
 *   cero `SELECT *` (exclusión de `transcript` en listados de `phone_calls` + endpoint rápido `?callId=<uuid>` con RBAC por tienda),
 *   RPC `get_phone_dashboard_kpis` con concurrencia acotada `<= 3`, validación de PIN de 4 dígitos (RONOS / `toast_employees.passcode`)
 *   en PC compartida de tienda, chips de resultado `resolution_outcome` y cierre bidireccional de `delivery_armor_phone_notes`.
 */

import { NextRequest, NextResponse } from 'next/server'
import {
  formatStoreDisplayName,
  getInternalStoreNameById,
  sortStoresAlphabetically,
  stripStoreNumberTokensInText
} from '@/lib/store-display'
import { supabaseAdmin } from '@/lib/supabase'
import {
  getCallbackStepLockState,
  isLazyCallbackResolutionNote,
  normalizeCallbackPhoneKey,
  normalizeNoteForReuseCheck,
  RAPID_CLOSE_DISTINCT_LIMIT,
  RAPID_CLOSE_OVERRIDE_NOTE_MIN,
  RAPID_CLOSE_WINDOW_MS,
  requiresStrictCallbackFlow,
  validateCallbackResolutionInput,
  VOICEMAIL_RETRY_WAIT_MS
} from '@/lib/phone-callback-validation'
import { resolvePhoneFemaleVoice } from '@/lib/order-ready-tts'
import { invalidateKoreKnowledgeCache } from '@/lib/drive-thru-kore'
import {
  findLearningItemIdsBySyncedKbId,
  syncPhoneKbCreatedFromCallToLearning,
  syncPhoneKbMutationBackToLearning
} from '@/lib/drive-thru-kore-learning'
import {
  findPhoneLearningItemIdsByKbId,
  invalidatePhoneLearnedRulesCache,
  syncPhoneKbCreatedFromCallToPhoneLearning,
  syncPhoneKbMutationToPhoneLearning
} from '@/lib/phone-agent-learning'
import {
  authorizePhoneModuleRequest,
  extractPhoneDigits,
  isFictitiousNanpPhone,
  normalizeUsPhoneE164
} from '@/lib/phone-agent-access'
import {
  CarrierType,
  CRITICAL_CALLBACKS_MAX_ROWS,
  cleanPhoneStoreName,
  evaluateStoreSchedulePure,
  fetchScopedCriticalPendingCallbacksWithCap,
  getCarrierForwardingInstructions,
  invalidatePhoneRoutingDirectoryCache,
  invalidateStorePhoneContextCache
} from '@/lib/phone-agent'
import { getBusinessDateYmdLA, verifyRonosPin } from '@/lib/delivery-armor'
import {
  broadcastDeliveryArmorPhoneNotePing,
  type DeliveryArmorNoteStatus
} from '@/lib/delivery-armor-phone-notes'

export const dynamic = 'force-dynamic'
export const preferredRegion = 'sfo1'
export const maxDuration = 30

const PHONE_CALLS_LIST_SELECT =
  'id, call_sid, store_id, source, caller_number, caller_name, caller_name_source, to_number, forwarded_from, language, caller_category, primary_intent, status, resolved_by_ai, duration_seconds, turns_count, summary, unanswered_question, business_date, shift, started_at, ended_at, analyzed_at, kore_analyzed_at, stores(id, name)'

const PHONE_CALL_DETAIL_SELECT =
  'id, call_sid, store_id, source, caller_number, caller_name, caller_name_source, to_number, forwarded_from, language, caller_category, primary_intent, status, resolved_by_ai, duration_seconds, turns_count, summary, unanswered_question, transcript, business_date, shift, started_at, ended_at, analyzed_at, kore_analyzed_at, stores(id, name)'

const PHONE_CALLBACK_SELECT =
  'id, call_id, store_id, origin_store_id, source, caller_name, caller_phone, caller_type, urgency, reason_category, reason_summary, ticket_or_order_number, status, resolved_by, resolved_by_user_id, resolution_outcome, resolution_notes, resolved_at, notified_at, supervisor_escalated_at, transcript_viewed_at, contact_started_at, contact_started_by, attempt_count, next_followup_at, business_date, created_at, stores!phone_callback_requests_store_id_fkey(id, name)'

const PHONE_AGENT_CONFIG_SELECT =
  'store_id, is_enabled, routing_mode, carrier_type, twilio_phone_number, forwarding_status, forwarding_verified_at, ring_timeout_seconds, voice_id, default_language, custom_greeting_es, custom_greeting_en, manager_transfer_phone, allow_live_transfer, accepts_ebt, parking_notes_es, parking_notes_en, has_physical_delivery_armor_tablet, dining_room_early_close_minutes, updated_at, updated_by'

const PHONE_KB_SELECT =
  'id, store_id, category, title, title_en, question_keywords, answer_es, answer_en, is_active, priority, created_at, updated_at, stores(id, name)'

const PHONE_SPECIAL_HOURS_SELECT =
  'id, store_id, event_date, holiday_name, is_closed, open_time, close_time, notes_es, notes_en, created_at, stores(id, name)'

const ALLOWED_RESOLUTION_OUTCOMES = new Set([
  'called_resolved',
  'replacement_authorized',
  'voicemail_left',
  'already_resolved_in_store',
  'duplicate_or_na'
])

const OUTCOME_NOTE_LABELS_ES: Record<string, string> = {
  called_resolved: 'Llamé al cliente y resolví',
  replacement_authorized: 'Reposición / crédito autorizado',
  voicemail_left: 'No contestó — se dejó buzón de voz',
  already_resolved_in_store: 'Ya resuelto directamente en sucursal',
  duplicate_or_na: 'Duplicado / No aplica'
}

async function runCapped<T>(factories: Array<() => PromiseLike<T>>, concurrency = 3): Promise<T[]> {
  const cap = Math.max(1, Math.min(3, Math.trunc(concurrency) || 3))
  const results = new Array<T>(factories.length)
  let nextIdx = 0

  async function worker() {
    while (true) {
      const idx = nextIdx++
      if (idx >= factories.length) return
      results[idx] = await factories[idx]()
    }
  }

  const workers = Array.from({ length: Math.min(cap, factories.length) }, () => worker())
  await Promise.all(workers)
  return results
}

function getCurrentOperationalWeekStartYmd(todayBusinessDate: string): string {
  const [y, m, d] = todayBusinessDate.split('-').map(Number)
  if (!y || !m || !d) return todayBusinessDate
  const utcDate = new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
  const dow = utcDate.getUTCDay() // 0 = Sun, 1 = Mon .. 6 = Sat
  const diffSinceMonday = dow === 0 ? 6 : dow - 1
  utcDate.setUTCDate(utcDate.getUTCDate() - diffSinceMonday)
  return utcDate.toISOString().slice(0, 10)
}

async function broadcastPhoneCallbackUpdatedPing(storeId: number, callbackId: string, status: string): Promise<void> {
  try {
    const baseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '')
    const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
    if (!baseUrl || !serviceKey || !Number.isInteger(storeId) || storeId <= 0) return
    await fetch(`${baseUrl}/realtime/v1/api/broadcast`, {
      method: 'POST',
      signal: AbortSignal.timeout(1800),
      headers: {
        'Content-Type': 'application/json',
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`
      },
      body: JSON.stringify({
        messages: [
          {
            topic: `phone-callbacks-alert-${storeId}`,
            event: 'callback_updated',
            payload: {
              storeId,
              callbackId,
              status,
              ts: Date.now()
            }
          }
        ]
      })
    })
  } catch {
    // Polling adaptativo actúa como respaldo si Realtime Broadcast presenta latencia transitoria
  }
}

async function verifyStoreCallbackEmployeePin(
  storeId: number,
  rawPin: string
): Promise<{ valid: true; fullName: string; userId: number | null } | { valid: false; error: string }> {
  const cleanPin = String(rawPin || '').trim()
  if (!/^\d{4}$/.test(cleanPin)) {
    return { valid: false, error: 'Ingresa un PIN válido de 4 dígitos.' }
  }

  // 1. Verificar contra toast_employees.passcode de esa sucursal o manager/supervisor activo
  try {
    const { data: toastMatches } = await supabaseAdmin
      .from('toast_employees')
      .select('id, first_name, last_name, chosen_name, email, store_ids')
      .eq('passcode', cleanPin)
      .eq('deleted', false)
      .limit(10)

    if (Array.isArray(toastMatches) && toastMatches.length > 0) {
      for (const emp of toastMatches) {
        const empStores = Array.isArray(emp.store_ids) ? emp.store_ids.map(Number) : []
        const inThisStore = empStores.length === 0 || empStores.includes(storeId)
        const displayName =
          [emp.chosen_name || emp.first_name, emp.last_name]
            .map((p) => String(p || '').trim())
            .filter(Boolean)
            .join(' ') || 'Empleado'

        let matchedUser: { id: number; role: string; store_id: number | null } | null = null
        if (emp.email) {
          const { data: uRow } = await supabaseAdmin
            .from('users')
            .select('id, role, store_id, is_active')
            .eq('email', String(emp.email).trim().toLowerCase())
            .eq('is_active', true)
            .maybeSingle()
          if (uRow) {
            matchedUser = { id: Number(uRow.id), role: String(uRow.role || '').toLowerCase(), store_id: uRow.store_id ? Number(uRow.store_id) : null }
          }
        }

        const isGlobalLeader =
          matchedUser &&
          ['admin', 'administrador', 'supervisor'].includes(matchedUser.role)
        const isStoreLeader =
          matchedUser &&
          matchedUser.store_id === storeId &&
          ['manager', 'general_manager', 'gerente', 'asistente', 'assistant'].includes(matchedUser.role)

        if (inThisStore || isGlobalLeader || isStoreLeader) {
          return {
            valid: true,
            fullName: displayName,
            userId: matchedUser?.id ?? null
          }
        }
      }
    }
  } catch {
    // Continuar con verificación autoritativa de RONOS
  }

  // 2. Verificar contra padrón activo en tiempo real de RONOS para la sucursal (incluye supervisores/flotantes activos)
  const ronosCheck = await verifyRonosPin(storeId, cleanPin)
  if (ronosCheck.valid && ronosCheck.fullName) {
    let matchedUserId: number | null = null
    try {
      const { data: uMatch } = await supabaseAdmin
        .from('users')
        .select('id, full_name, is_active')
        .eq('is_active', true)
        .ilike('full_name', ronosCheck.fullName.trim())
        .limit(1)
        .maybeSingle()
      if (uMatch?.id && Number.isInteger(Number(uMatch.id))) {
        matchedUserId = Number(uMatch.id)
      }
    } catch {
      matchedUserId = null
    }
    return {
      valid: true,
      fullName: ronosCheck.fullName.trim(),
      userId: matchedUserId
    }
  }

  return {
    valid: false,
    error: ronosCheck.error || 'PIN de 4 dígitos inválido o no autorizado para esta sucursal.'
  }
}

function sanitizeNestedStore<T extends Record<string, any>>(row: T): T {
  if (!row || typeof row !== 'object') return row
  const nextRow: Record<string, any> = { ...row }

  if (typeof nextRow.reason_summary === 'string' && nextRow.reason_summary) {
    nextRow.reason_summary = stripStoreNumberTokensInText(nextRow.reason_summary)
  }
  if (typeof nextRow.ai_summary === 'string' && nextRow.ai_summary) {
    nextRow.ai_summary = stripStoreNumberTokensInText(nextRow.ai_summary)
  }

  if (nextRow.stores && typeof nextRow.stores === 'object') {
    const cleanName =
      formatStoreDisplayName(nextRow.stores) ||
      getInternalStoreNameById(nextRow.stores.id ?? nextRow.store_id) ||
      cleanPhoneStoreName(nextRow.stores.name)
    nextRow.stores = {
      ...nextRow.stores,
      name: cleanName
    }
  } else if (nextRow.store_id !== null && nextRow.store_id !== undefined) {
    const fallbackName = getInternalStoreNameById(nextRow.store_id)
    if (fallbackName) {
      nextRow.stores = {
        id: Number(nextRow.store_id),
        name: fallbackName
      }
    }
  }

  return nextRow as T
}

const TIME_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const DATE_YYYYMMDD_RE = /^\d{4}-\d{2}-\d{2}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isRealCalendarDate(dateStr: string): boolean {
  if (!DATE_YYYYMMDD_RE.test(dateStr)) return false
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

function parseOptionalStoreIdParam(raw: string | null): { valid: boolean; value: number | null } {
  if (raw === null || raw === '' || raw === 'all') return { valid: true, value: null }
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0 || Math.trunc(n) !== n) return { valid: false, value: null }
  return { valid: true, value: n }
}

function callbackUrgencyRank(u: string | null | undefined): number {
  const norm = String(u || '').toLowerCase()
  if (norm === 'critical') return 0
  if (norm === 'urgent') return 1
  if (norm === 'high') return 2
  if (norm === 'medium') return 3
  if (norm === 'normal') return 4
  return 5
}

export interface CallbacksPaginationMeta {
  criticalPendingCap: number
  criticalPendingReturned: number
  criticalPendingTotal: number
  criticalPendingTruncated: boolean
  nonCriticalPendingCap: number
  pendingReturned: number
  pendingTotal: number
  pendingTruncated: boolean
  hasMorePending: boolean
}

function buildCallbacksPaginationMeta(params: {
  sortedCallbacks: any[]
  criticalCapLimit: number
  criticalCapTruncated: boolean
  criticalExactTotal: number | null
  pendingExactTotal: number | null
  nonCriticalPendingCap: number
  wantsPendingIncluded: boolean
}): CallbacksPaginationMeta {
  const criticalPendingReturned = params.sortedCallbacks.filter(
    (cb: any) => cb?.status === 'pending' && (cb?.urgency === 'critical' || cb?.urgency === 'urgent')
  ).length
  const pendingReturned = params.sortedCallbacks.filter((cb: any) => cb?.status === 'pending').length

  const criticalPendingTotal = params.wantsPendingIncluded
    ? Math.max(criticalPendingReturned, Number(params.criticalExactTotal ?? 0))
    : criticalPendingReturned
  const pendingTotal = params.wantsPendingIncluded
    ? Math.max(pendingReturned, Number(params.pendingExactTotal ?? 0))
    : pendingReturned

  const criticalPendingTruncated = Boolean(
    params.wantsPendingIncluded &&
      (params.criticalCapTruncated || criticalPendingTotal > criticalPendingReturned)
  )
  const pendingTruncated = Boolean(
    params.wantsPendingIncluded &&
      (criticalPendingTruncated || pendingTotal > pendingReturned)
  )

  return {
    criticalPendingCap: params.criticalCapLimit || CRITICAL_CALLBACKS_MAX_ROWS,
    criticalPendingReturned,
    criticalPendingTotal,
    criticalPendingTruncated,
    nonCriticalPendingCap: params.nonCriticalPendingCap,
    pendingReturned,
    pendingTotal,
    pendingTruncated,
    hasMorePending: pendingTruncated
  }
}

function mergeAndSortCallbacks(lists: Array<any[] | null | undefined>): any[] {
  const byId = new Map<string, any>()
  for (const list of lists) {
    for (const row of list || []) {
      if (row && row.id && !byId.has(String(row.id))) {
        byId.set(String(row.id), sanitizeNestedStore(row))
      }
    }
  }
  return Array.from(byId.values()).sort((a: any, b: any) => {
    const aPend = a.status === 'pending' ? 0 : 1
    const bPend = b.status === 'pending' ? 0 : 1
    if (aPend !== bPend) return aPend - bPend
    if (aPend === 0) {
      const ua = callbackUrgencyRank(a.urgency)
      const ub = callbackUrgencyRank(b.urgency)
      if (ua !== ub) return ua - ub
    }
    return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
  })
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const callIdParam = (searchParams.get('callId') || '').trim()

    if (callIdParam) {
      if (!UUID_RE.test(callIdParam)) {
        return NextResponse.json({ error: 'callId inválido' }, { status: 400 })
      }
      const auth = await authorizePhoneModuleRequest(request, {
        permission: 'read_callbacks',
        allowLongLivedStoreTerminal: true
      })
      if (!auth.authorized || !auth.user) {
        return auth.response || NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status || 401 })
      }

      const { data: callRow, error: callErr } = await supabaseAdmin
        .from('phone_calls')
        .select(PHONE_CALL_DETAIL_SELECT)
        .eq('id', callIdParam)
        .maybeSingle()

      if (callErr) {
        return NextResponse.json({ error: `Error al cargar transcripción: ${callErr.message}` }, { status: 500 })
      }
      if (!callRow) {
        return NextResponse.json({ error: 'Llamada no encontrada' }, { status: 404 })
      }

      if (!auth.user.isGlobalAdmin) {
        const directStoreAllowed =
          callRow.store_id !== null &&
          callRow.store_id !== undefined &&
          auth.user.allowedStoreIds.includes(Number(callRow.store_id))

        let routedStoreAllowed = false
        if (!directStoreAllowed && auth.user.allowedStoreIds.length > 0) {
          // Permitir consultar la transcripción si un recado (`phone_callback_requests`) o nota telefónica
          // (`delivery_armor_phone_notes`) de esta llamada fue enrutado a la sucursal del Manager.
          const [routedCbRes, routedNoteRes] = await Promise.all([
            supabaseAdmin
              .from('phone_callback_requests')
              .select('id')
              .eq('call_id', callIdParam)
              .in('store_id', auth.user.allowedStoreIds)
              .limit(1),
            supabaseAdmin
              .from('delivery_armor_phone_notes')
              .select('id')
              .eq('call_id', callIdParam)
              .in('store_id', auth.user.allowedStoreIds)
              .limit(1)
          ])
          routedStoreAllowed =
            (Array.isArray(routedCbRes.data) && routedCbRes.data.length > 0) ||
            (Array.isArray(routedNoteRes.data) && routedNoteRes.data.length > 0)
        }

        if (!directStoreAllowed && !routedStoreAllowed) {
          return NextResponse.json(
            { error: 'No tienes autorización para consultar llamadas de otra sucursal.' },
            { status: 403 }
          )
        }
      }

      return NextResponse.json({ call: sanitizeNestedStore(callRow) })
    }

    const todayBusinessDate = getBusinessDateYmdLA()
    // v46 Opción A: Tabla Semáforo de Cumplimiento por Manager/Empleado (100% read-only, escalar, acotada <= 31 días)
    if (searchParams.get('entity') === 'compliance') {
      const storeCheckComp = parseOptionalStoreIdParam(searchParams.get('storeId'))
      if (!storeCheckComp.valid) {
        return NextResponse.json({ error: 'storeId inválido' }, { status: 400 })
      }
      const auth = await authorizePhoneModuleRequest(request, {
        permission: 'read_callbacks',
        targetStoreId: storeCheckComp.value,
        allowLongLivedStoreTerminal: true
      })
      if (!auth.authorized || !auth.user) {
        return auth.response || NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status || 401 })
      }

      const rawDays = Number(searchParams.get('days') || 14)
      const days = rawDays === 7 || rawDays === 30 ? rawDays : 14
      const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
      const cutoffIso = new Date(Date.now() - (days + 1) * 24 * 60 * 60 * 1000).toISOString()

      let compQuery = supabaseAdmin
        .from('phone_callback_requests')
        .select('id, store_id, caller_phone, status, urgency, reason_category, resolved_by, resolution_outcome, resolution_notes, created_at, resolved_at, contact_started_at, stores!phone_callback_requests_store_id_fkey(id, name)')
        .gte('business_date', cutoffDate)
        .or('source.is.null,source.neq.simulator')
        .order('resolved_at', { ascending: true, nullsFirst: false })
        .limit(1000)

      if (storeCheckComp.value) {
        compQuery = compQuery.eq('store_id', storeCheckComp.value)
      } else if (!auth.user.isGlobalAdmin) {
        compQuery = compQuery.in('store_id', auth.user.allowedStoreIds)
      }

      const { data: compRows, error: compErr } = await compQuery
      if (compErr) throw compErr

      const allComp = (compRows || []) as Array<any>
      const closedComp = allComp.filter((r) => r.status === 'resolved' || r.status === 'dismissed')
      const pendingByStore = new Map<number, number>()
      for (const r of allComp) {
        if (r.status === 'pending') {
          const sid = Number(r.store_id)
          pendingByStore.set(sid, (pendingByStore.get(sid) || 0) + 1)
        }
      }

      // Buscar llamadas repetidas en < 24h tras el cierre (fragmentado en lotes <= 150)
      const phonesSet = new Set<string>()
      for (const r of closedComp) {
        const p = String(r.caller_phone || '').trim()
        if (/^\+1[0-9]{10}$/.test(p)) phonesSet.add(p)
      }
      const uniquePhones = Array.from(phonesSet)
      const callsByStorePhone = new Map<string, number[]>()
      for (let i = 0; i < uniquePhones.length; i += 150) {
        const chunk = uniquePhones.slice(i, i + 150)
        const { data: callHits } = await supabaseAdmin
          .from('phone_calls')
          .select('store_id, caller_number, started_at')
          .in('caller_number', chunk)
          .gte('started_at', cutoffIso)
          .or('source.is.null,source.neq.simulator')
          .limit(2000)
        for (const c of callHits || []) {
          const key = `${Number(c.store_id)}|${String(c.caller_number || '')}`
          const ms = new Date(String(c.started_at || '')).getTime()
          if (Number.isFinite(ms)) {
            const arr = callsByStorePhone.get(key) || []
            arr.push(ms)
            callsByStorePhone.set(key, arr)
          }
        }
      }

      const byMgr = new Map<string, {
        storeId: number
        storeName: string
        resolver: string
        items: any[]
      }>()
      for (const r of closedComp) {
        const sid = Number(r.store_id)
        const resolver = String(r.resolved_by || '').trim() || '(sin nombre)'
        if (/\(Delivery Armor\)$/i.test(resolver) || /^Kore IA/i.test(resolver) || /^Auditoría/i.test(resolver)) {
          continue
        }
        const key = `${sid}|${resolver}`
        const bucket = byMgr.get(key) || {
          storeId: sid,
          storeName: String(r.stores?.name || `Tienda ${sid}`),
          resolver,
          items: []
        }
        bucket.items.push(r)
        byMgr.set(key, bucket)
      }

      const rows = Array.from(byMgr.values()).map((bucket) => {
        const sorted = bucket.items
          .filter((it) => it.resolved_at)
          .sort((a, b) => new Date(a.resolved_at).getTime() - new Date(b.resolved_at).getTime())
        const closed = bucket.items.length
        let calledCnt = 0
        let dupCnt = 0
        let lazyOrEmptyCnt = 0
        let burst60s = 0
        let repeat24h = 0
        const waitMins: number[] = []
        const handleSecs: number[] = []

        for (let i = 0; i < sorted.length; i++) {
          const it = sorted[i]
          const resMs = new Date(it.resolved_at).getTime()
          const crMs = new Date(it.created_at).getTime()
          if (Number.isFinite(resMs) && Number.isFinite(crMs) && resMs > crMs && resMs - crMs < 7 * 86_400_000) {
            waitMins.push((resMs - crMs) / 60_000)
          }
          if (it.contact_started_at) {
            const csMs = new Date(it.contact_started_at).getTime()
            if (Number.isFinite(csMs) && resMs >= csMs && resMs - csMs < 3_600_000) {
              handleSecs.push((resMs - csMs) / 1000)
            }
          }
          if (i > 0 && String(it.reason_category || '').toLowerCase() !== 'condiments_note') {
            const prev = sorted[i - 1]
            const prevResMs = new Date(prev.resolved_at).getTime()
            const pKey = normalizeCallbackPhoneKey(it.caller_phone)
            const prevKey = normalizeCallbackPhoneKey(prev.caller_phone)
            const sameCaller = Boolean(pKey && prevKey && pKey === prevKey)
            if (
              !sameCaller &&
              String(prev.reason_category || '').toLowerCase() !== 'condiments_note' &&
              Number.isFinite(resMs) &&
              Number.isFinite(prevResMs) &&
              resMs - prevResMs >= 0 &&
              resMs - prevResMs <= RAPID_CLOSE_WINDOW_MS
            ) {
              burst60s++
            }
          }
        }

        for (const it of bucket.items) {
          const outcome = String(it.resolution_outcome || '').toLowerCase()
          const rawNote = String(it.resolution_notes || '').trim()
          if (outcome === 'called_resolved') calledCnt++
          if (outcome === 'duplicate_or_na') dupCnt++
          const isExactChipOnly = Boolean(outcome && OUTCOME_NOTE_LABELS_ES[outcome] === rawNote)
          if ((!rawNote && !outcome) || (!isExactChipOnly && rawNote && isLazyCallbackResolutionNote(rawNote))) {
            lazyOrEmptyCnt++
          }
          const phone = String(it.caller_phone || '').trim()
          const resMs = it.resolved_at ? new Date(it.resolved_at).getTime() : NaN
          if (/^\+1[0-9]{10}$/.test(phone) && Number.isFinite(resMs)) {
            const arr = callsByStorePhone.get(`${bucket.storeId}|${phone}`) || []
            if (arr.some((ts) => ts > resMs && ts <= resMs + 24 * 3_600_000)) {
              repeat24h++
            }
          }
        }

        waitMins.sort((a, b) => a - b)
        const medMinutes =
          waitMins.length === 0
            ? null
            : Math.round(
                (waitMins.length % 2 === 1
                  ? waitMins[(waitMins.length - 1) / 2]
                  : (waitMins[waitMins.length / 2 - 1] + waitMins[waitMins.length / 2]) / 2) * 10
              ) / 10
        const avgHandleSeconds =
          handleSecs.length > 0
            ? Math.round(handleSecs.reduce((s, v) => s + v, 0) / handleSecs.length)
            : null
        const calledResolvedPct = closed > 0 ? Math.round((calledCnt * 100) / closed) : 0
        const duplicatePct = closed > 0 ? Math.round((dupCnt * 100) / closed) : 0
        const lazyOrEmptyPct = closed > 0 ? Math.round((lazyOrEmptyCnt * 100) / closed) : 0
        const repeat24hPct = closed > 0 ? Math.round((repeat24h * 100) / closed) : 0

        const level: 'green' | 'amber' | 'red' =
          burst60s >= 3 || duplicatePct >= 25 || lazyOrEmptyPct >= 40 || ((medMinutes ?? 0) >= 240 && closed >= 3)
            ? 'red'
            : burst60s >= 1 || duplicatePct >= 15 || lazyOrEmptyPct >= 20 || (medMinutes ?? 0) >= 120 || repeat24hPct >= 20
              ? 'amber'
              : 'green'

        return {
          storeId: bucket.storeId,
          storeName: bucket.storeName,
          resolver: bucket.resolver,
          closed,
          pendingNowStore: pendingByStore.get(bucket.storeId) || 0,
          calledResolvedPct,
          duplicatePct,
          lazyOrEmptyPct,
          burst60s,
          repeat24h,
          repeat24hPct,
          medMinutes,
          avgHandleSeconds,
          level
        }
      })

      const rank: Record<string, number> = { red: 0, amber: 1, green: 2 }
      rows.sort((a, b) => rank[a.level] - rank[b.level] || b.closed - a.closed)

      return NextResponse.json({ ok: true, days, rows })
    }

    const callbacksOnly = searchParams.get('callbacksOnly') === 'true'
    const storeIdCheck = parseOptionalStoreIdParam(searchParams.get('storeId'))
    if (!storeIdCheck.valid) {
      return NextResponse.json({ error: 'storeId inválido' }, { status: 400 })
    }
    const parsedStoreParam = storeIdCheck.value

    if (callbacksOnly) {
      const auth = await authorizePhoneModuleRequest(request, {
        permission: 'read_callbacks',
        targetStoreId: parsedStoreParam,
        allowLongLivedStoreTerminal: true
      })
      if (!auth.authorized || !auth.user) {
        return auth.response || NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status || 401 })
      }

      const cbViewer = auth.user
      const includeSim = searchParams.get('includeSimulator') === 'true' && cbViewer.isGlobalAdmin
      const statusFilter = searchParams.get('status')

      const applyCbScope = (q: any) => {
        if (!includeSim) {
          q = q.eq('source', 'twilio')
        }
        if (parsedStoreParam && Number.isFinite(parsedStoreParam)) {
          q = q.eq('store_id', parsedStoreParam)
        } else if (!cbViewer.isGlobalAdmin) {
          q = q.in('store_id', cbViewer.allowedStoreIds)
        }
        return q
      }

      const buildScopedCbQuery = () =>
        applyCbScope(
          supabaseAdmin
            .from('phone_callback_requests')
            .select(PHONE_CALLBACK_SELECT)
        )

      const buildScopedCbCountQuery = () =>
        applyCbScope(supabaseAdmin.from('phone_callback_requests').select('id', { count: 'exact', head: true }))

      const wantsPendingIncluded = !statusFilter || statusFilter === 'pending'

      // Ruta rápida (1 sola consulta) para el polling del banner operativo (`status=pending`):
      // Evita 5 consultas redundantes cuando el total de pendientes del alcance es <= 50;
      // si hay > 50 pendientes cae automáticamente a la partición acotada (concurrencia <= 3).
      if (statusFilter === 'pending') {
        const fastPendingRes = await applyCbScope(
          supabaseAdmin
            .from('phone_callback_requests')
            .select(PHONE_CALLBACK_SELECT, { count: 'exact' })
        )
          .eq('status', 'pending')
          .order('created_at', { ascending: false })
          .limit(51)

        if (fastPendingRes.error) {
          return NextResponse.json(
            { error: `Error al consultar recados telefónicos: ${fastPendingRes.error.message}` },
            { status: 500 }
          )
        }

        const fastRows = fastPendingRes.data || []
        const exactPendingTotal = fastPendingRes.count ?? fastRows.length
        if (exactPendingTotal <= 50 && fastRows.length <= 50) {
          const sortedCallbacks = mergeAndSortCallbacks([fastRows])
          const criticalExactTotal = sortedCallbacks.filter(
            (cb: { status?: string; urgency?: string }) =>
              cb?.status === 'pending' && (cb?.urgency === 'critical' || cb?.urgency === 'urgent')
          ).length
          const callbacksPagination = buildCallbacksPaginationMeta({
            sortedCallbacks,
            criticalCapLimit: CRITICAL_CALLBACKS_MAX_ROWS,
            criticalCapTruncated: false,
            criticalExactTotal,
            pendingExactTotal: exactPendingTotal,
            nonCriticalPendingCap: 100,
            wantsPendingIncluded: true
          })
          return NextResponse.json({ callbacks: sortedCallbacks, callbacksPagination, todayBusinessDate })
        }
      }

      const [
        criticalPendingRes,
        highPendingRes,
        pendingBatchRes,
        recentCbRes,
        scopedCriticalCountRes,
        scopedPendingCountRes
      ] = await runCapped<any>(
        [
          () =>
            wantsPendingIncluded
              ? fetchScopedCriticalPendingCallbacksWithCap(buildScopedCbQuery)
              : Promise.resolve({
                  data: [] as any[],
                  error: null,
                  truncated: false,
                  capLimit: CRITICAL_CALLBACKS_MAX_ROWS,
                  pagesFetched: 0
                }),
          () =>
            wantsPendingIncluded
              ? buildScopedCbQuery()
                  .eq('status', 'pending')
                  .eq('urgency', 'high')
                  .order('created_at', { ascending: false })
                  .limit(200)
              : Promise.resolve({ data: [] as any[], error: null }),
          () =>
            wantsPendingIncluded
              ? buildScopedCbQuery()
                  .eq('status', 'pending')
                  .not('urgency', 'in', '("critical","urgent","high")')
                  .order('created_at', { ascending: false })
                  .limit(100)
              : Promise.resolve({ data: [] as any[], error: null }),
          () => {
            let q = buildScopedCbQuery()
            if (statusFilter) q = q.eq('status', statusFilter)
            return q.order('created_at', { ascending: false }).limit(50)
          },
          () =>
            wantsPendingIncluded
              ? buildScopedCbCountQuery().eq('status', 'pending').in('urgency', ['critical', 'urgent'])
              : Promise.resolve({ count: 0, error: null }),
          () =>
            wantsPendingIncluded
              ? buildScopedCbCountQuery().eq('status', 'pending')
              : Promise.resolve({ count: 0, error: null })
        ],
        3
      )

      const cbQueryErr =
        criticalPendingRes.error ||
        highPendingRes.error ||
        pendingBatchRes.error ||
        recentCbRes.error ||
        scopedCriticalCountRes.error ||
        scopedPendingCountRes.error
      if (cbQueryErr) {
        return NextResponse.json(
          { error: `Error al consultar recados telefónicos: ${cbQueryErr.message}` },
          { status: 500 }
        )
      }

      const sortedCallbacks = mergeAndSortCallbacks([
        criticalPendingRes.data,
        highPendingRes.data,
        pendingBatchRes.data,
        recentCbRes.data
      ])
      const callbacksPagination = buildCallbacksPaginationMeta({
        sortedCallbacks,
        criticalCapLimit: criticalPendingRes.capLimit,
        criticalCapTruncated: criticalPendingRes.truncated,
        criticalExactTotal: scopedCriticalCountRes.count ?? 0,
        pendingExactTotal: scopedPendingCountRes.count ?? 0,
        nonCriticalPendingCap: 100,
        wantsPendingIncluded
      })
      return NextResponse.json({ callbacks: sortedCallbacks, callbacksPagination, todayBusinessDate })
    }

    // Filtros independientes de la pestaña Bitácora (Tab 4): no alteran los KPIs globales ni las preguntas de Tab 2
    const callsStoreCheck = parseOptionalStoreIdParam(searchParams.get('callsStoreId') ?? searchParams.get('storeId'))
    if (!callsStoreCheck.valid) {
      return NextResponse.json({ error: 'callsStoreId inválido' }, { status: 400 })
    }
    const filterCallsStoreId = callsStoreCheck.value
    const callsSourceFilter = searchParams.get('callsSource') || 'all'

    const auth = await authorizePhoneModuleRequest(request, {
      permission: 'read_dashboard',
      targetStoreId: filterCallsStoreId
    })
    if (!auth.authorized || !auth.user) {
      return auth.response || NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status || 401 })
    }

    const viewer = auth.user
    const scopeStoreIds = viewer.isGlobalAdmin ? null : viewer.allowedStoreIds

    const applyStoreScope = <Q extends { eq: any; in: any }>(q: Q, explicitStoreId?: number | null): Q => {
      if (explicitStoreId && Number.isFinite(explicitStoreId)) {
        return q.eq('store_id', explicitStoreId)
      }
      if (scopeStoreIds) {
        return q.in('store_id', scopeStoreIds)
      }
      return q
    }

    const weekStartBusinessDate = getCurrentOperationalWeekStartYmd(todayBusinessDate)
    const needsCustomCallbackScopeCounts =
      Boolean(filterCallsStoreId) || callsSourceFilter === 'twilio' || callsSourceFilter === 'simulator'

    const [
      storesRes,
      configsRes,
      kbRes,
      specialRes,
      callsRes,
      callbacksRes,
      pendingCriticalCbRes,
      pendingHighCbRes,
      pendingAllCbRes,
      unansweredRes,
      kpiRpcRes,
      scopedCriticalCbCountRes,
      scopedPendingCbCountRes
    ] = await runCapped<any>(
      [
        () => {
          let q = supabaseAdmin
            .from('stores')
            .select('id, name, address, phone, has_drive_thru, weekly_hours, opening_time, closing_time, is_active')
            .order('name', { ascending: true })
          if (scopeStoreIds) {
            q = q.in('id', scopeStoreIds)
          }
          return q
        },
        () => {
          let q = supabaseAdmin
            .from('phone_agent_config')
            .select(PHONE_AGENT_CONFIG_SELECT)
            .order('store_id', { ascending: true })
          if (scopeStoreIds) q = q.in('store_id', scopeStoreIds)
          return q
        },
        () =>
          supabaseAdmin
            .from('phone_knowledge_base')
            .select(PHONE_KB_SELECT)
            .order('priority', { ascending: false })
            .order('created_at', { ascending: false }),
        () =>
          supabaseAdmin
            .from('phone_special_hours')
            .select(PHONE_SPECIAL_HOURS_SELECT)
            .order('event_date', { ascending: true }),
        () => {
          let q = supabaseAdmin
            .from('phone_calls')
            .select(PHONE_CALLS_LIST_SELECT)
            .order('started_at', { ascending: false })
            .limit(150)
          q = applyStoreScope(q, filterCallsStoreId)
          if (callsSourceFilter === 'twilio' || callsSourceFilter === 'simulator') {
            q = q.eq('source', callsSourceFilter)
          }
          return q
        },
        () => {
          let q = supabaseAdmin
            .from('phone_callback_requests')
            .select(PHONE_CALLBACK_SELECT)
            .order('created_at', { ascending: false })
            .limit(120)
          q = applyStoreScope(q, filterCallsStoreId)
          if (callsSourceFilter === 'twilio' || callsSourceFilter === 'simulator') {
            q = q.eq('source', callsSourceFilter)
          }
          return q
        },
        () =>
          fetchScopedCriticalPendingCallbacksWithCap(() => {
            let q = supabaseAdmin
              .from('phone_callback_requests')
              .select(PHONE_CALLBACK_SELECT)
            q = applyStoreScope(q, filterCallsStoreId)
            if (callsSourceFilter === 'twilio' || callsSourceFilter === 'simulator') {
              q = q.eq('source', callsSourceFilter)
            }
            return q
          }),
        () => {
          let q = supabaseAdmin
            .from('phone_callback_requests')
            .select(PHONE_CALLBACK_SELECT)
            .eq('status', 'pending')
            .eq('urgency', 'high')
            .order('created_at', { ascending: false })
            .limit(200)
          q = applyStoreScope(q, filterCallsStoreId)
          if (callsSourceFilter === 'twilio' || callsSourceFilter === 'simulator') {
            q = q.eq('source', callsSourceFilter)
          }
          return q
        },
        () => {
          let q = supabaseAdmin
            .from('phone_callback_requests')
            .select(PHONE_CALLBACK_SELECT)
            .eq('status', 'pending')
            .not('urgency', 'in', '("critical","urgent","high")')
            .order('created_at', { ascending: false })
            .limit(120)
          q = applyStoreScope(q, filterCallsStoreId)
          if (callsSourceFilter === 'twilio' || callsSourceFilter === 'simulator') {
            q = q.eq('source', callsSourceFilter)
          }
          return q
        },
        () => {
          let q = supabaseAdmin
            .from('phone_calls')
            .select('id, store_id, unanswered_question, caller_number, caller_name, caller_name_source, started_at, source, stores(id, name)')
            .not('unanswered_question', 'is', null)
            .order('started_at', { ascending: false })
            .limit(50)
          q = applyStoreScope(q, null)
          return q
        },
        () =>
          supabaseAdmin.rpc('get_phone_dashboard_kpis', {
            p_store_ids: scopeStoreIds,
            p_today: todayBusinessDate,
            p_week_start: weekStartBusinessDate
          }),
        () => {
          if (!needsCustomCallbackScopeCounts) return Promise.resolve({ count: null, error: null })
          let q = supabaseAdmin
            .from('phone_callback_requests')
            .select('id', { count: 'exact', head: true })
            .eq('status', 'pending')
            .in('urgency', ['critical', 'urgent'])
          q = applyStoreScope(q, filterCallsStoreId)
          if (callsSourceFilter === 'twilio' || callsSourceFilter === 'simulator') {
            q = q.eq('source', callsSourceFilter)
          }
          return q
        },
        () => {
          if (!needsCustomCallbackScopeCounts) return Promise.resolve({ count: null, error: null })
          let q = supabaseAdmin
            .from('phone_callback_requests')
            .select('id', { count: 'exact', head: true })
            .eq('status', 'pending')
          q = applyStoreScope(q, filterCallsStoreId)
          if (callsSourceFilter === 'twilio' || callsSourceFilter === 'simulator') {
            q = q.eq('source', callsSourceFilter)
          }
          return q
        }
      ],
      3
    )

    let kpiCounts: Record<string, number> | null =
      !kpiRpcRes?.error && kpiRpcRes?.data && typeof kpiRpcRes.data === 'object'
        ? (kpiRpcRes.data as Record<string, number>)
        : null

    let fallbackCriticalScopedCount: number | null = null
    let fallbackPendingScopedCount: number | null = null

    // Respaldo secuencial/acotado <= 3 si el RPC get_phone_dashboard_kpis aún no estuviera disponible
    if (!kpiCounts) {
      const [
        realCallsCountRes,
        realEvaluatedCallsCountRes,
        simCallsCountRes,
        evaluatedCallsCountRes,
        resolvedCallsCountRes,
        realResolvedCallsCountRes,
        pendingRealCbCountRes,
        pendingSimCbCountRes,
        fbCritScopedRes,
        fbPendScopedRes
      ] = await runCapped<any>(
        [
          () => applyStoreScope(supabaseAdmin.from('phone_calls').select('id', { count: 'exact', head: true }).eq('source', 'twilio'), null),
          () => applyStoreScope(supabaseAdmin.from('phone_calls').select('id', { count: 'exact', head: true }).eq('source', 'twilio').gt('turns_count', 0), null),
          () => applyStoreScope(supabaseAdmin.from('phone_calls').select('id', { count: 'exact', head: true }).eq('source', 'simulator'), null),
          () => applyStoreScope(supabaseAdmin.from('phone_calls').select('id', { count: 'exact', head: true }).gt('turns_count', 0), null),
          () => applyStoreScope(supabaseAdmin.from('phone_calls').select('id', { count: 'exact', head: true }).gt('turns_count', 0).eq('resolved_by_ai', true), null),
          () => applyStoreScope(supabaseAdmin.from('phone_calls').select('id', { count: 'exact', head: true }).eq('source', 'twilio').gt('turns_count', 0).eq('resolved_by_ai', true), null),
          () => applyStoreScope(supabaseAdmin.from('phone_callback_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending').eq('source', 'twilio'), null),
          () => applyStoreScope(supabaseAdmin.from('phone_callback_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending').eq('source', 'simulator'), null),
          () =>
            !needsCustomCallbackScopeCounts
              ? applyStoreScope(supabaseAdmin.from('phone_callback_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending').in('urgency', ['critical', 'urgent']), null)
              : Promise.resolve({ count: scopedCriticalCbCountRes.count ?? 0, error: scopedCriticalCbCountRes.error }),
          () =>
            !needsCustomCallbackScopeCounts
              ? applyStoreScope(supabaseAdmin.from('phone_callback_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending'), null)
              : Promise.resolve({ count: scopedPendingCbCountRes.count ?? 0, error: scopedPendingCbCountRes.error })
        ],
        3
      )
      const fbErr =
        realCallsCountRes.error ||
        realEvaluatedCallsCountRes.error ||
        simCallsCountRes.error ||
        evaluatedCallsCountRes.error ||
        resolvedCallsCountRes.error ||
        realResolvedCallsCountRes.error ||
        pendingRealCbCountRes.error ||
        pendingSimCbCountRes.error ||
        fbCritScopedRes.error ||
        fbPendScopedRes.error
      if (fbErr) {
        return NextResponse.json(
          { error: `Error en conteos KPI de respaldo: ${fbErr.message || String(fbErr)}` },
          { status: 500 }
        )
      }
      fallbackCriticalScopedCount = Number(fbCritScopedRes.count || 0)
      fallbackPendingScopedCount = Number(fbPendScopedRes.count || 0)
      kpiCounts = {
        realCallsCount: Number(realCallsCountRes.count || 0),
        realEvaluatedCallsCount: Number(realEvaluatedCallsCountRes.count || 0),
        simulatorCallsCount: Number(simCallsCountRes.count || 0),
        evaluatedCallsCount: Number(evaluatedCallsCountRes.count || 0),
        resolvedByAiCount: Number(resolvedCallsCountRes.count || 0),
        realResolvedByAiCount: Number(realResolvedCallsCountRes.count || 0),
        pendingCallbacksCount: Number(pendingRealCbCountRes.count || 0),
        pendingSimulatorCallbacksCount: Number(pendingSimCbCountRes.count || 0),
        pendingLearningCount: 0
      }
    }

    const dashboardChecks: Array<[string, any]> = [
      ['stores', storesRes.error],
      ['phone_agent_config', configsRes.error],
      ['phone_knowledge_base', kbRes.error],
      ['phone_special_hours', specialRes.error],
      ['phone_calls', callsRes.error],
      ['phone_callback_requests', callbacksRes.error],
      ['pending_critical_callbacks', pendingCriticalCbRes.error],
      ['pending_high_callbacks', pendingHighCbRes.error],
      ['pending_callbacks', pendingAllCbRes.error],
      ['unanswered_questions', unansweredRes.error],
      ['scoped_critical_callbacks_count', scopedCriticalCbCountRes.error],
      ['scoped_pending_callbacks_count', scopedPendingCbCountRes.error]
    ]
    const failedQuery = dashboardChecks.find(([, err]) => Boolean(err))
    if (failedQuery) {
      const [label, qErr] = failedQuery
      console.error(`[api/phone/dashboard] Query failed (${label}):`, qErr)
      return NextResponse.json(
        { error: `Error en consulta del panel (${label}): ${qErr.message || String(qErr)}` },
        { status: 500 }
      )
    }

    const stores = (storesRes.data || []).filter((s: any) => s.is_active !== false)
    const configs = configsRes.data || []
    const specialHours = (specialRes.data || []).map(sanitizeNestedStore)
    const configByStore = new Map<number, any>()
    for (const c of configs) {
      configByStore.set(c.store_id, c)
    }

    const storeRows = sortStoresAlphabetically(
      stores.map((s: any) => {
        const cleanName = formatStoreDisplayName(s) || cleanPhoneStoreName(s.name)
        const cfg = configByStore.get(s.id) || {
          store_id: s.id,
          is_enabled: false,
          routing_mode: 'conditional_forward',
          carrier_type: [1, 8, 14, 16].includes(s.id) ? 'spectrum_landline' : 'att_wireless',
          twilio_phone_number: null,
          forwarding_status: 'pending',
          ring_timeout_seconds: 20,
          voice_id: 'Kore',
          default_language: 'es',
          custom_greeting_es: null,
          custom_greeting_en: null,
          manager_transfer_phone: null,
          allow_live_transfer: false,
          accepts_ebt: ![1, 9].includes(s.id),
          parking_notes_es: null,
          parking_notes_en: null,
          has_physical_delivery_armor_tablet: [5, 6, 7, 8, 14].includes(Number(s.id)),
          dining_room_early_close_minutes: Number(s.id) === 6 ? 60 : 0
        }

        const scheduleEval = evaluateStoreSchedulePure({
          storeId: s.id,
          storeName: cleanName,
          weeklyHours: s.weekly_hours,
          specialHours
        })

        const forwardingGuide = getCarrierForwardingInstructions(
          (cfg.carrier_type || 'att_wireless') as CarrierType,
          cfg.twilio_phone_number,
          Number(cfg.ring_timeout_seconds || 20),
          { storePhones: stores.map((st: any) => st.phone).filter(Boolean) }
        )

        return {
          ...s,
          name: cleanName,
          config: {
            ...cfg,
            voice_id: resolvePhoneFemaleVoice(cfg.voice_id)
          },
          scheduleEval,
          forwardingGuide
        }
      }),
      (s: any) => s.name
    )

    const calls = (callsRes.data || []).map(sanitizeNestedStore)
    const callbacks = mergeAndSortCallbacks([
      pendingCriticalCbRes.data,
      pendingHighCbRes.data,
      pendingAllCbRes.data,
      callbacksRes.data
    ])
    const resolvedCriticalScopedTotal = needsCustomCallbackScopeCounts
      ? Number(scopedCriticalCbCountRes.count ?? 0)
      : Number(kpiCounts.scopedCriticalCallbacksCount ?? fallbackCriticalScopedCount ?? 0)
    const resolvedPendingScopedTotal = needsCustomCallbackScopeCounts
      ? Number(scopedPendingCbCountRes.count ?? 0)
      : Number(kpiCounts.scopedPendingCallbacksCount ?? fallbackPendingScopedCount ?? 0)

    const callbacksPagination = buildCallbacksPaginationMeta({
      sortedCallbacks: callbacks,
      criticalCapLimit: pendingCriticalCbRes.capLimit,
      criticalCapTruncated: pendingCriticalCbRes.truncated,
      criticalExactTotal: resolvedCriticalScopedTotal,
      pendingExactTotal: resolvedPendingScopedTotal,
      nonCriticalPendingCap: 120,
      wantsPendingIncluded: true
    })

    const realCallsCount = Number(kpiCounts.realCallsCount ?? kpiCounts.allTimeTotal ?? 0)
    const realEvaluatedCallsCount = Number(kpiCounts.realEvaluatedCallsCount ?? kpiCounts.allTimeEvaluated ?? 0)
    const simulatorCallsCount = Number(kpiCounts.simulatorCallsCount ?? 0)
    const totalCalls = Number(kpiCounts.totalCalls ?? realCallsCount + simulatorCallsCount)
    const evaluatedCallsCount = Number(kpiCounts.evaluatedCallsCount ?? realEvaluatedCallsCount)
    const resolvedByAiCount = Number(kpiCounts.resolvedByAiCount ?? kpiCounts.allTimeAiResolved ?? 0)
    const realResolvedByAiCount = Number(kpiCounts.realResolvedByAiCount ?? kpiCounts.allTimeAiResolved ?? 0)
    const resolvedByAiPct =
      realEvaluatedCallsCount > 0
        ? Math.round((realResolvedByAiCount / realEvaluatedCallsCount) * 1000) / 10
        : realCallsCount > 0
          ? 0
          : evaluatedCallsCount > 0
            ? Math.round((resolvedByAiCount / evaluatedCallsCount) * 1000) / 10
            : 0
    const pendingCallbacksCount = Number(kpiCounts.pendingCallbacksCount ?? 0)
    const pendingSimulatorCallbacksCount = Number(kpiCounts.pendingSimulatorCallbacksCount ?? 0)
    const pendingLearningCount = Number(kpiCounts.pendingLearningCount ?? 0)
    const estimatedCashierMinutesSaved = Math.round(
      (realCallsCount > 0 ? realResolvedByAiCount : resolvedByAiCount) * 1.5
    )

    const unansweredQuestions = (unansweredRes.data || [])
      .filter((c: any) => c.unanswered_question && String(c.unanswered_question).trim().length > 0)
      .map((c: any) => ({
        callId: c.id,
        storeId: c.store_id,
        storeName:
          formatStoreDisplayName((c.stores as { id?: number; name?: string } | null) || c.store_id) ||
          getInternalStoreNameById(c.store_id) ||
          'Sucursal',
        question: c.unanswered_question,
        callerNumber: c.caller_number,
        callerName: c.caller_name || null,
        callerNameSource: c.caller_name_source || null,
        source: c.source || 'twilio',
        startedAt: c.started_at
      }))

    const visibleKnowledgeBase = (kbRes.data || [])
      .filter((kb: any) => !scopeStoreIds || kb.store_id === null || scopeStoreIds.includes(Number(kb.store_id)))
      .map(sanitizeNestedStore)

    const visibleSpecialHours = specialHours.filter(
      (sh: any) => !scopeStoreIds || sh.store_id === null || scopeStoreIds.includes(Number(sh.store_id))
    )

    return NextResponse.json({
      todayBusinessDate,
      viewer: {
        id: viewer.id,
        name: viewer.name,
        email: viewer.email,
        role: viewer.role,
        isGlobalAdmin: viewer.isGlobalAdmin,
        assignedStoreId: viewer.assignedStoreId,
        allowedStoreIds: viewer.allowedStoreIds
      },
      stores: storeRows,
      knowledgeBase: visibleKnowledgeBase,
      specialHours: visibleSpecialHours,
      calls,
      callbacks,
      callbacksPagination,
      unansweredQuestions,
      twilioIntegration: {
        authTokenConfigured: Boolean(process.env.TWILIO_AUTH_TOKEN?.trim()),
        accountSidConfigured: Boolean(process.env.TWILIO_ACCOUNT_SID?.trim()),
        defaultPilotStoreId: process.env.TWILIO_DEFAULT_STORE_ID ? Number(process.env.TWILIO_DEFAULT_STORE_ID) : null,
        sharedPilotAllowed: true
      },
      kpis: {
        totalCalls,
        realCallsCount,
        realEvaluatedCallsCount,
        simulatorCallsCount,
        evaluatedCallsCount,
        resolvedByAiCount,
        realResolvedByAiCount,
        resolvedByAiPct,
        pendingCallbacksCount,
        pendingSimulatorCallbacksCount,
        pendingLearningCount,
        todayTotal: Number(kpiCounts.todayTotal ?? 0),
        todayAiResolved: Number(kpiCounts.todayAiResolved ?? 0),
        todayCallbacks: Number(kpiCounts.todayCallbacks ?? 0),
        todayUnanswered: Number(kpiCounts.todayUnanswered ?? 0),
        weekTotal: Number(kpiCounts.weekTotal ?? 0),
        weekAiResolved: Number(kpiCounts.weekAiResolved ?? 0),
        estimatedCashierMinutesSaved,
        activeStoresCount: storeRows.filter((s: any) => s.config.is_enabled).length,
        verifiedForwardingCount: storeRows.filter((s: any) => s.config.forwarding_status === 'verified').length
      }
    })
  } catch (err: any) {
    console.error('[api/phone/dashboard] GET Error:', err)
    return NextResponse.json({ error: err?.message || 'Error al cargar dashboard telefónico' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authorizePhoneModuleRequest(request, { permission: 'manage_global' })
    if (!auth.authorized || !auth.user) {
      return auth.response || NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status || 403 })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Cuerpo JSON inválido' }, { status: 400 })
    }
    const entity = String(body?.entity || '')

    const parseStoreFk = async (raw: any): Promise<{ ok: true; storeId: number | null } | { ok: false; res: NextResponse }> => {
      if (raw === null || raw === undefined || raw === '') return { ok: true, storeId: null }
      const n = Number(raw)
      if (!Number.isFinite(n) || n <= 0 || Math.trunc(n) !== n) {
        return { ok: false, res: NextResponse.json({ error: 'store_id inválido' }, { status: 400 }) }
      }
      const { data: st, error: stErr } = await supabaseAdmin.from('stores').select('id').eq('id', n).maybeSingle()
      if (stErr) {
        return { ok: false, res: NextResponse.json({ error: `Error validando sucursal: ${stErr.message}` }, { status: 500 }) }
      }
      if (!st) {
        return { ok: false, res: NextResponse.json({ error: 'La sucursal seleccionada no existe' }, { status: 404 }) }
      }
      return { ok: true, storeId: n }
    }

    if (entity === 'knowledge_base') {
      const fk = await parseStoreFk(body?.store_id)
      if (!fk.ok) return fk.res
      const storeId = fk.storeId
      const category = String(body?.category || 'general').trim().slice(0, 80) || 'general'
      const title = String(body?.title || '').trim().slice(0, 180)
      const titleEn = body?.title_en !== undefined && body?.title_en !== null
        ? String(body.title_en).trim().slice(0, 180) || null
        : null
      const questionKeywords = body?.question_keywords ? String(body.question_keywords).trim().slice(0, 500) : null
      const answerEs = String(body?.answer_es || '').trim().slice(0, 1500)
      // Si no se captura traducción al inglés, se guarda cadena vacía (Gemini traduce en vivo desde answer_es)
      const answerEn = body?.answer_en ? String(body.answer_en).trim().slice(0, 1500) : ''
      const priority = Number.isFinite(Number(body?.priority))
        ? Math.max(0, Math.min(1000, Math.round(Number(body.priority))))
        : 50

      if (!title || !answerEs) {
        return NextResponse.json({ error: 'Título y respuesta en español son obligatorios' }, { status: 400 })
      }

      const { data: created, error } = await supabaseAdmin
        .from('phone_knowledge_base')
        .insert({
          store_id: storeId,
          category,
          title,
          title_en: titleEn || title,
          question_keywords: questionKeywords,
          answer_es: answerEs,
          answer_en: answerEn,
          is_active: true,
          priority
        })
        .select(PHONE_KB_SELECT)
        .single()

      if (error) throw error
      invalidateStorePhoneContextCache()
      invalidatePhoneLearnedRulesCache()
      invalidateKoreKnowledgeCache(storeId ?? undefined)

      if (body?.resolveCallId && UUID_RE.test(String(body.resolveCallId))) {
        const resolvedCallUuid = String(body.resolveCallId)
        await Promise.all([
          syncPhoneKbCreatedFromCallToLearning({ kbRow: created, resolveCallId: resolvedCallUuid }),
          syncPhoneKbCreatedFromCallToPhoneLearning({ kbRow: created, resolveCallId: resolvedCallUuid })
        ])
        await supabaseAdmin
          .from('phone_calls')
          .update({ unanswered_question: null })
          .eq('id', resolvedCallUuid)
      }

      return NextResponse.json({ ok: true, item: sanitizeNestedStore(created) })
    }

    if (entity === 'special_hours') {
      const fk = await parseStoreFk(body?.store_id)
      if (!fk.ok) return fk.res
      const storeId = fk.storeId
      const eventDate = String(body?.event_date || '').trim()
      const holidayName = String(body?.holiday_name || '').trim().slice(0, 140)
      const isClosed = Boolean(body?.is_closed)
      const RAW_TIME_INPUT_RE = /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/
      const rawOpenStr = body?.open_time ? String(body.open_time).trim() : ''
      const rawCloseStr = body?.close_time ? String(body.close_time).trim() : ''
      if (
        (!isClosed && rawOpenStr && !RAW_TIME_INPUT_RE.test(rawOpenStr)) ||
        (!isClosed && rawCloseStr && !RAW_TIME_INPUT_RE.test(rawCloseStr))
      ) {
        return NextResponse.json({ error: 'Formato de hora inválido (usa HH:MM en 24h)' }, { status: 400 })
      }
      const openTime = isClosed ? null : rawOpenStr ? rawOpenStr.slice(0, 5) : null
      const closeTime = isClosed ? null : rawCloseStr ? rawCloseStr.slice(0, 5) : null

      if (!isRealCalendarDate(eventDate) || !holidayName) {
        return NextResponse.json({ error: 'Fecha calendario válida (YYYY-MM-DD) y nombre del día festivo son requeridos' }, { status: 400 })
      }
      if (!isClosed && !openTime && !closeTime) {
        return NextResponse.json(
          { error: 'Indica al menos la hora de apertura especial o la hora de cierre especial' },
          { status: 400 }
        )
      }
      if ((openTime && !TIME_HHMM_RE.test(openTime)) || (closeTime && !TIME_HHMM_RE.test(closeTime))) {
        return NextResponse.json({ error: 'Formato de hora inválido (usa HH:MM en 24h)' }, { status: 400 })
      }
      if (!isClosed && openTime && closeTime) {
        const [oh, om] = openTime.split(':').map(Number)
        const [ch, cm] = closeTime.split(':').map(Number)
        const bOpen = (oh * 60 + om + 1440 - 360) % 1440
        const bClose = (ch * 60 + cm + 1440 - 360) % 1440
        if (bClose <= bOpen) {
          return NextResponse.json(
            { error: 'La hora de cierre debe ser posterior a la hora de apertura dentro del día laboral (06:00–05:59)' },
            { status: 400 }
          )
        }
      }

      const payload = {
        store_id: storeId,
        event_date: eventDate,
        holiday_name: holidayName,
        is_closed: isClosed,
        open_time: openTime,
        close_time: closeTime,
        notes_es: body?.notes_es ? String(body.notes_es).trim().slice(0, 500) || null : null,
        notes_en: body?.notes_en ? String(body.notes_en).trim().slice(0, 500) || null : null
      }

      const findExisting = async () => {
        let q = supabaseAdmin.from('phone_special_hours').select('id').eq('event_date', eventDate)
        q = storeId === null ? q.is('store_id', null) : q.eq('store_id', storeId)
        const { data, error: findErr } = await q.limit(1).maybeSingle()
        if (findErr) throw findErr
        return data
      }

      const existingMatch = await findExisting()
      let saved: any = null
      let saveErr: any = null

      if (existingMatch?.id) {
        const res = await supabaseAdmin
          .from('phone_special_hours')
          .update(payload)
          .eq('id', existingMatch.id)
          .select(PHONE_SPECIAL_HOURS_SELECT)
          .single()
        saved = res.data
        saveErr = res.error
      } else {
        const res = await supabaseAdmin
          .from('phone_special_hours')
          .insert(payload)
          .select(PHONE_SPECIAL_HOURS_SELECT)
          .single()
        if (res.error?.code === '23505') {
          const raceMatch = await findExisting()
          if (raceMatch?.id) {
            const retry = await supabaseAdmin
              .from('phone_special_hours')
              .update(payload)
              .eq('id', raceMatch.id)
              .select(PHONE_SPECIAL_HOURS_SELECT)
              .single()
            saved = retry.data
            saveErr = retry.error
          } else {
            saveErr = res.error
          }
        } else {
          saved = res.data
          saveErr = res.error
        }
      }

      if (saveErr) throw saveErr
      invalidateStorePhoneContextCache()
      return NextResponse.json({ ok: true, item: sanitizeNestedStore(saved) })
    }

    return NextResponse.json({ error: 'Entidad POST no soportada' }, { status: 400 })
  } catch (err: any) {
    console.error('[api/phone/dashboard] POST Error:', err)
    return NextResponse.json({ error: err?.message || 'Error al guardar registro' }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Cuerpo JSON inválido' }, { status: 400 })
    }
    const entity = String(body?.entity || '')

    if (entity === 'callback_request') {
      const id = String(body?.id || '').trim()
      if (!UUID_RE.test(id)) {
        return NextResponse.json({ error: 'ID de recado inválido' }, { status: 400 })
      }

      // Seguridad RBAC: autenticar ANTES de consultar la base de datos para eliminar oráculo de existencia UUID sin sesión
      const auth = await authorizePhoneModuleRequest(request, {
        permission: 'resolve_callback',
        allowLongLivedStoreTerminal: true
      })
      if (!auth.authorized || !auth.user) {
        return auth.response || NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status || 401 })
      }

      const { data: existingCb, error: fetchErr } = await supabaseAdmin
        .from('phone_callback_requests')
        .select('id, call_id, store_id, status, urgency, reason_category, caller_phone, resolution_notes, resolution_outcome, transcript_viewed_at, contact_started_at, contact_started_by, attempt_count, next_followup_at')
        .eq('id', id)
        .maybeSingle()

      if (fetchErr) throw fetchErr
      if (!existingCb) {
        return NextResponse.json({ error: 'Recado telefónico no encontrado' }, { status: 404 })
      }

      const targetStoreId = Number(existingCb.store_id)
      if (!auth.user.isGlobalAdmin && !auth.user.allowedStoreIds.includes(targetStoreId)) {
        const assignedStoreLabel = getInternalStoreNameById(auth.user.assignedStoreId) || 'asignada'
        return NextResponse.json(
          { error: `Acceso denegado: Tu cuenta solo tiene autorización sobre la sucursal ${assignedStoreLabel}.` },
          { status: 403 }
        )
      }

      // v46 Opción A: Acciones ligeras sin PIN para registrar lectura de transcripción e inicio de seguimiento
      const action = String(body?.action || '').trim().toLowerCase()
      if (action === 'mark_transcript_viewed' || action === 'start_contact') {
        const tsIso = new Date().toISOString()
        const actor = String(auth.user.name || auth.user.email || 'Manager').trim().slice(0, 120)
        const actionPatch: Record<string, any> = {}
        if (action === 'mark_transcript_viewed' && !existingCb.transcript_viewed_at) {
          actionPatch.transcript_viewed_at = tsIso
        } else if (action === 'start_contact' && !existingCb.contact_started_at) {
          actionPatch.contact_started_at = tsIso
          actionPatch.contact_started_by = actor
        }
        if (Object.keys(actionPatch).length > 0) {
          const { data: actUpd, error: actErr } = await supabaseAdmin
            .from('phone_callback_requests')
            .update(actionPatch)
            .eq('id', id)
            .select(PHONE_CALLBACK_SELECT)
            .single()
          if (actErr) throw actErr
          return NextResponse.json({ ok: true, callback: sanitizeNestedStore(actUpd) })
        }
        const { data: curCb } = await supabaseAdmin
          .from('phone_callback_requests')
          .select(PHONE_CALLBACK_SELECT)
          .eq('id', id)
          .maybeSingle()
        return NextResponse.json({ ok: true, callback: curCb ? sanitizeNestedStore(curCb) : existingCb })
      }

      const allowedStatuses = new Set(['pending', 'resolved', 'dismissed'])
      const rawStatus = String(body?.status || 'resolved').trim().toLowerCase()
      const status = allowedStatuses.has(rawStatus) ? rawStatus : 'resolved'

      const rawOutcome = String(body?.resolution_outcome || '').trim().toLowerCase()
      const validOutcome = ALLOWED_RESOLUTION_OUTCOMES.has(rawOutcome) ? rawOutcome : null
      const rawNote =
        body?.resolution_notes !== undefined && body?.resolution_notes !== null
          ? String(body.resolution_notes).trim().slice(0, 1000)
          : ''

      const categoryNorm = String(existingCb.reason_category || '').toLowerCase()
      const isCondimentNote = categoryNorm === 'condiments_note'
      const isStrictFlow = requiresStrictCallbackFlow({
        urgency: existingCb.urgency,
        reasonCategory: existingCb.reason_category
      })

      // v46 Opción A: Verificar lectura de transcripción + inicio de seguimiento y espera de 25 s en high/urgent/critical
      if ((status === 'resolved' || status === 'dismissed') && isStrictFlow) {
        const lockState = getCallbackStepLockState({
          callId: existingCb.call_id,
          urgency: existingCb.urgency,
          reasonCategory: existingCb.reason_category,
          transcriptViewedAt: existingCb.transcript_viewed_at,
          contactStartedAt: existingCb.contact_started_at,
          attemptCount: existingCb.attempt_count,
          nextFollowupAt: existingCb.next_followup_at
        })
        if (lockState.needsTranscriptView) {
          return NextResponse.json(
            {
              error: 'Primero abre «Ver llamada» para leer la transcripción antes de cerrar este recado prioritario.',
              code: 'TRANSCRIPT_VIEW_REQUIRED'
            },
            { status: 400 }
          )
        }
        if (lockState.needsStartContact || lockState.waitSecondsRemaining > 0) {
          const waitSec = lockState.needsStartContact ? 25 : lockState.waitSecondsRemaining
          return NextResponse.json(
            {
              error: lockState.needsStartContact
                ? 'Primero pulsa «Iniciar seguimiento / Copiar» y espera 25 segundos antes de cerrar este recado.'
                : `Espera ${waitSec} s antes de cerrar este recado para confirmar que se atendió.`,
              code: 'CONTACT_WAIT_REQUIRED',
              waitSeconds: waitSec
            },
            { status: 400 }
          )
        }
      }

      // v45 + v46: Validación unificada (anti-notas flojas, Duplicado solo al descartar, campos estructurados por chip y buzón 2.º intento)
      const inputCheck = validateCallbackResolutionInput({
        status,
        urgency: existingCb.urgency,
        reasonCategory: existingCb.reason_category,
        outcome: validOutcome,
        note: rawNote,
        attemptCount: existingCb.attempt_count,
        nextFollowupAt: existingCb.next_followup_at
      })
      if (!inputCheck.ok) {
        return NextResponse.json(
          {
            error: inputCheck.errorEs || 'Nota o resultado inválido.',
            code: inputCheck.code,
            ...(inputCheck.retryMinutes ? { retryMinutes: inputCheck.retryMinutes } : {})
          },
          { status: 400 }
        )
      }

      const clientSource = String(body?.client_source || body?.clientSource || '').trim().toLowerCase()
      const rawEmployeePin =
        body?.employee_pin !== undefined
          ? String(body.employee_pin || '').trim()
          : body?.pin !== undefined
            ? String(body.pin || '').trim()
            : ''
      const requiresSharedPcPin =
        (status === 'resolved' || status === 'dismissed') &&
        (clientSource === 'store_banner' ||
          clientSource === 'order_ready_board' ||
          Boolean(body?.require_pin) ||
          rawEmployeePin.length > 0)

      let resolverIdentity = String(auth.user.name || auth.user.email || 'Manager').trim().slice(0, 120)
      let resolvedByUserId: number | null =
        Number.isInteger(Number(auth.user.id)) && Number(auth.user.id) > 0 ? Number(auth.user.id) : null

      if (requiresSharedPcPin) {
        if (!/^\d{4}$/.test(rawEmployeePin)) {
          return NextResponse.json(
            {
              error: 'Ingresa tu PIN de empleado de 4 dígitos para registrar quién atendió este recado en la PC de tienda.',
              code: 'PIN_REQUIRED'
            },
            { status: 400 }
          )
        }
        const pinCheck = await verifyStoreCallbackEmployeePin(targetStoreId, rawEmployeePin)
        if (!pinCheck.valid) {
          return NextResponse.json(
            {
              error: pinCheck.error,
              code: 'INVALID_PIN'
            },
            { status: 403 }
          )
        }
        resolverIdentity = pinCheck.fullName.slice(0, 120)
        resolvedByUserId = pinCheck.userId
      }

      // v45: Protección anti-ráfaga por persona (tras validar PIN en PC compartida):
      // bloquea el 3.er cierre de clientes distintos en < 60 s salvo que escriba una nota detallada (>= 15 car., no floja).
      if ((status === 'resolved' || status === 'dismissed') && !isCondimentNote) {
        const currentPhoneKey = normalizeCallbackPhoneKey(existingCb.caller_phone)
        const hasDetailedOverride =
          rawNote.length >= RAPID_CLOSE_OVERRIDE_NOTE_MIN && !isLazyCallbackResolutionNote(rawNote)
        if (!hasDetailedOverride) {
          const windowStartIso = new Date(Date.now() - RAPID_CLOSE_WINDOW_MS).toISOString()
          const { data: recentClosedRows, error: recentErr } = await supabaseAdmin
            .from('phone_callback_requests')
            .select('id, caller_phone, resolved_at')
            .eq('store_id', targetStoreId)
            .eq('resolved_by', resolverIdentity)
            .in('status', ['resolved', 'dismissed'])
            .neq('reason_category', 'condiments_note')
            .gte('resolved_at', windowStartIso)
            .neq('id', id)
            .order('resolved_at', { ascending: false })
            .limit(10)

          if (recentErr) {
            console.warn('[phone/dashboard] anti-burst check warning:', recentErr.message)
          } else {
            const distinctOtherRows = (recentClosedRows || []).filter((r: any) => {
              const otherKey = normalizeCallbackPhoneKey(r?.caller_phone)
              if (currentPhoneKey && otherKey && currentPhoneKey === otherKey) return false
              return true
            })
            if (distinctOtherRows.length >= RAPID_CLOSE_DISTINCT_LIMIT) {
              const oldestTriggerMs = new Date(
                String(distinctOtherRows[RAPID_CLOSE_DISTINCT_LIMIT - 1]?.resolved_at || '')
              ).getTime()
              const retryAfterSec = Number.isFinite(oldestTriggerMs)
                ? Math.max(1, Math.ceil((oldestTriggerMs + RAPID_CLOSE_WINDOW_MS - Date.now()) / 1000))
                : 30
              return NextResponse.json(
                {
                  error: `Vas demasiado rápido: ya cerraste ${RAPID_CLOSE_DISTINCT_LIMIT} recados de clientes distintos en menos de 1 minuto. Espera ${retryAfterSec} s o escribe una nota detallada (mín. ${RAPID_CLOSE_OVERRIDE_NOTE_MIN} caracteres) explicando cómo se atendió.`,
                  code: 'RAPID_CLOSE_BLOCKED',
                  retryAfterSec
                },
                { status: 429 }
              )
            }
          }
        }
      }

      // v46 Opción A: Anti-copiar y pegar (bloquea reusar exactamente la misma nota escrita en los últimos 5 cierres de otros clientes)
      if ((status === 'resolved' || status === 'dismissed') && !isCondimentNote && rawNote.length >= 6) {
        const currentNoteNorm = normalizeNoteForReuseCheck(rawNote)
        const currentPhoneKey = normalizeCallbackPhoneKey(existingCb.caller_phone)
        if (currentNoteNorm.length >= 6) {
          const { data: prevNotesRows } = await supabaseAdmin
            .from('phone_callback_requests')
            .select('id, caller_phone, resolution_notes')
            .eq('store_id', targetStoreId)
            .eq('resolved_by', resolverIdentity)
            .in('status', ['resolved', 'dismissed'])
            .neq('reason_category', 'condiments_note')
            .neq('id', id)
            .order('resolved_at', { ascending: false })
            .limit(5)

          const reusedMatch = (prevNotesRows || []).some((r: any) => {
            const otherPhoneKey = normalizeCallbackPhoneKey(r?.caller_phone)
            if (currentPhoneKey && otherPhoneKey && currentPhoneKey === otherPhoneKey) return false
            return normalizeNoteForReuseCheck(r?.resolution_notes) === currentNoteNorm
          })
          if (reusedMatch) {
            return NextResponse.json(
              {
                error: 'Esa misma nota ya se usó en otro cliente reciente. Escribe un detalle específico de este caso.',
                code: 'DUPLICATE_NOTE_REUSED'
              },
              { status: 400 }
            )
          }
        }
      }

      const nowIso = new Date().toISOString()

      // v46 Opción A: En buzón (voicemail_left) sobre recados high/urgent/critical, el 1.er intento NO cierra el recado;
      // lo mantiene pending y agenda el 2.º intento en 30 minutos.
      const prevAttemptCount = Math.max(0, Math.floor(Number(existingCb.attempt_count || 0) || 0))
      if (status === 'resolved' && validOutcome === 'voicemail_left' && isStrictFlow && prevAttemptCount < 1) {
        const nextFollowupIso = new Date(Date.now() + VOICEMAIL_RETRY_WAIT_MS).toISOString()
        const timePt = new Intl.DateTimeFormat('es-MX', {
          timeZone: 'America/Los_Angeles',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true
        }).format(new Date())
        const attemptLine = rawNote
          ? `[Intento #1 — Buzón ${timePt} por ${resolverIdentity}] ${rawNote}`
          : `[Intento #1 — Buzón ${timePt} por ${resolverIdentity}] No contestó — se dejó buzón.`
        const prevNotesTxt = String(existingCb.resolution_notes || '').trim()
        const combinedAttemptNote = (prevNotesTxt ? `${prevNotesTxt} | ${attemptLine}` : attemptLine).slice(0, 1000)

        const { data: followupRow, error: followupErr } = await supabaseAdmin
          .from('phone_callback_requests')
          .update({
            status: 'pending',
            attempt_count: 1,
            next_followup_at: nextFollowupIso,
            contact_started_at: null,
            resolution_outcome: 'voicemail_left',
            resolution_notes: combinedAttemptNote
          })
          .eq('id', id)
          .select(PHONE_CALLBACK_SELECT)
          .single()
        if (followupErr) throw followupErr
        return NextResponse.json({
          ok: true,
          followupScheduled: true,
          attemptCount: 1,
          nextFollowupAt: nextFollowupIso,
          callback: sanitizeNestedStore(followupRow)
        })
      }

      const updates: Record<string, any> = {
        status,
        resolved_by: status === 'pending' ? null : resolverIdentity,
        resolved_by_user_id: status === 'pending' ? null : resolvedByUserId,
        resolution_outcome: status === 'pending' ? null : validOutcome,
        resolved_at: status === 'pending' ? null : nowIso
      }

      if (status === 'pending') {
        updates.contact_started_at = null
        updates.attempt_count = 0
        updates.next_followup_at = null
        if (body?.resolution_notes !== undefined) {
          updates.resolution_notes = rawNote || null
        }
      } else {
        if (validOutcome === 'voicemail_left' && isStrictFlow) {
          updates.attempt_count = prevAttemptCount + 1
          updates.next_followup_at = null
        }
        const outcomeLabel = validOutcome ? OUTCOME_NOTE_LABELS_ES[validOutcome] : ''
        const composedNote =
          rawNote && outcomeLabel
            ? `[${outcomeLabel}] ${rawNote}`.slice(0, 1000)
            : rawNote || (outcomeLabel ? outcomeLabel : null)
        if (composedNote !== null || body?.resolution_notes !== undefined) {
          updates.resolution_notes = composedNote
        }
      }

      const { data: updated, error } = await supabaseAdmin
        .from('phone_callback_requests')
        .update(updates)
        .eq('id', id)
        .select(PHONE_CALLBACK_SELECT)
        .single()

      if (error) throw error

      // Sincronización Bidireccional: al resolver o descartar un recado, cerrar cualquier fila abierta en delivery_armor_phone_notes con callback_id = id
      if (status === 'resolved' || status === 'dismissed') {
        try {
          const { data: openArmorNotes } = await supabaseAdmin
            .from('delivery_armor_phone_notes')
            .select('id, store_id, toast_order_guid, status')
            .eq('callback_id', id)
            .in('status', ['pending', 'acknowledged'])
            .limit(20)

          if (Array.isArray(openArmorNotes) && openArmorNotes.length > 0) {
            const targetArmorStatus: DeliveryArmorNoteStatus = status === 'dismissed' ? 'dismissed' : 'applied'
            const openIds = openArmorNotes.map((r: any) => String(r.id)).filter(Boolean)
            await supabaseAdmin
              .from('delivery_armor_phone_notes')
              .update({
                status: targetArmorStatus,
                applied_at: nowIso,
                applied_by_name: `${resolverIdentity} (Recados)`,
                updated_at: nowIso
              })
              .in('id', openIds)
              .in('status', ['pending', 'acknowledged'])

            await runCapped(
              openArmorNotes.map((r: any) => () =>
                broadcastDeliveryArmorPhoneNotePing({
                  storeId: Number(r.store_id) || targetStoreId,
                  noteId: String(r.id),
                  toastOrderGuid: r.toast_order_guid ? String(r.toast_order_guid) : null,
                  status: targetArmorStatus
                })
              ),
              3
            )
          }
        } catch (syncErr) {
          console.error('[api/phone/dashboard] Error sincronizando delivery_armor_phone_notes:', syncErr)
        }
      }

      void broadcastPhoneCallbackUpdatedPing(targetStoreId, id, status)

      return NextResponse.json({ ok: true, callback: sanitizeNestedStore(updated) })
    }

    // Todas las demás mutaciones administrativas exigen rol global (`admin` / `administrador` / `supervisor`)
    const auth = await authorizePhoneModuleRequest(request, { permission: 'manage_global' })
    if (!auth.authorized || !auth.user) {
      return auth.response || NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status || 403 })
    }

    if (entity === 'dismiss_unanswered') {
      const callId = String(body?.callId || body?.id || '').trim()
      if (!UUID_RE.test(callId)) {
        return NextResponse.json({ error: 'callId inválido' }, { status: 400 })
      }
      const { error } = await supabaseAdmin
        .from('phone_calls')
        .update({ unanswered_question: null })
        .eq('id', callId)
      if (error) throw error
      return NextResponse.json({ ok: true })
    }

    if (entity === 'store_config') {
      const storeId = Number(body?.store_id)
      if (!Number.isFinite(storeId) || storeId <= 0 || Math.trunc(storeId) !== storeId) {
        return NextResponse.json({ error: 'store_id inválido' }, { status: 400 })
      }

      const [allStoresRes, allConfigsRes] = await Promise.all([
        supabaseAdmin.from('stores').select('id, name, phone'),
        supabaseAdmin.from('phone_agent_config').select(PHONE_AGENT_CONFIG_SELECT)
      ])
      if (allStoresRes.error) throw allStoresRes.error
      if (allConfigsRes.error) throw allConfigsRes.error
      const allStores = allStoresRes.data || []
      const allConfigs = allConfigsRes.data || []

      const storeExists = (allStores || []).some((s: any) => Number(s.id) === storeId)
      if (!storeExists) {
        return NextResponse.json({ error: 'La sucursal seleccionada no existe' }, { status: 404 })
      }

      const prevCfg = (allConfigs || []).find((c: any) => Number(c.store_id) === storeId) || null

      const updates: Record<string, any> = {
        ...(!prevCfg
          ? {
              is_enabled: false,
              routing_mode: 'conditional_forward',
              carrier_type: [1, 8, 14, 16].includes(storeId) ? 'spectrum_landline' : 'att_wireless',
              forwarding_status: 'pending',
              ring_timeout_seconds: 20,
              voice_id: 'Kore',
              default_language: 'es',
              accepts_ebt: ![1, 9].includes(storeId)
            }
          : {}),
        updated_at: new Date().toISOString(),
        updated_by: auth.user.email || String(auth.user.id || 'admin')
      }

      if (body.is_enabled !== undefined) updates.is_enabled = Boolean(body.is_enabled)
      if (body.routing_mode !== undefined) {
        updates.routing_mode = body.routing_mode === 'direct_twilio' ? 'direct_twilio' : 'conditional_forward'
      }
      if (body.carrier_type !== undefined) {
        updates.carrier_type = body.carrier_type === 'spectrum_landline' ? 'spectrum_landline' : 'att_wireless'
      }
      if (body.ring_timeout_seconds !== undefined) {
        const r = Number(body.ring_timeout_seconds)
        updates.ring_timeout_seconds = Number.isFinite(r) ? Math.min(30, Math.max(5, Math.round(r / 5) * 5)) : 20
      }
      if (body.voice_id !== undefined) {
        updates.voice_id = resolvePhoneFemaleVoice(body.voice_id)
      }
      if (body.default_language !== undefined) {
        updates.default_language = body.default_language === 'en' ? 'en' : 'es'
      }
      if (body.accepts_ebt !== undefined) updates.accepts_ebt = Boolean(body.accepts_ebt)
      // Política estricta de Tacos Gavilan: nunca desviar llamadas a teléfonos personales de gerentes
      updates.allow_live_transfer = false
      updates.manager_transfer_phone = null

      for (const textField of ['custom_greeting_es', 'custom_greeting_en', 'parking_notes_es', 'parking_notes_en'] as const) {
        if (body[textField] !== undefined) {
          const v = String(body[textField] ?? '').trim()
          updates[textField] = v ? v.slice(0, 700) : null
        }
      }

      // Validar y normalizar `twilio_phone_number` + unicidad entre las 15 tiendas (incluyendo cuando cambia solo `routing_mode` a `direct_twilio`)
      const effectiveRoutingMode = updates.routing_mode || prevCfg?.routing_mode || 'conditional_forward'
      const candidateTwilioRaw =
        body.twilio_phone_number !== undefined ? body.twilio_phone_number : prevCfg?.twilio_phone_number ?? null
      let effectiveTwilioPhone: string | null = prevCfg?.twilio_phone_number || null

      const shouldValidateTwilio =
        body.twilio_phone_number !== undefined ||
        (body.routing_mode !== undefined && candidateTwilioRaw !== null && String(candidateTwilioRaw).trim() !== '')

      if (shouldValidateTwilio) {
        const parsedTw = normalizeUsPhoneE164(candidateTwilioRaw)
        if (!parsedTw.valid) {
          return NextResponse.json({ error: `Número Twilio inválido: ${parsedTw.error}` }, { status: 400 })
        }
        if (parsedTw.tenDigits && isFictitiousNanpPhone(parsedTw.tenDigits, false)) {
          return NextResponse.json(
            { error: 'El número Twilio no puede ser ficticio (ej. 555-xxxx o dígitos repetidos).' },
            { status: 400 }
          )
        }
        if (parsedTw.tenDigits) {
          const storeConflict = allStores.find(
            (s: any) => s.phone && extractPhoneDigits(s.phone).slice(-10) === parsedTw.tenDigits
          )
          if (storeConflict) {
            const conflictStoreLabel =
              formatStoreDisplayName(storeConflict) || getInternalStoreNameById(storeConflict.id) || 'seleccionada'
            return NextResponse.json(
              {
                error: `El número Twilio no puede coincidir con la línea pública de la sucursal ${conflictStoreLabel}.`
              },
              { status: 400 }
            )
          }
          const duplicateDirectCfg = allConfigs.find(
            (c: any) =>
              Number(c.store_id) !== storeId &&
              c.twilio_phone_number &&
              extractPhoneDigits(c.twilio_phone_number).slice(-10) === parsedTw.tenDigits &&
              (effectiveRoutingMode === 'direct_twilio' || c.routing_mode === 'direct_twilio')
          )
          if (duplicateDirectCfg) {
            const dupStoreRow = allStores.find((s: any) => Number(s.id) === Number(duplicateDirectCfg.store_id))
            const dupStoreLabel =
              formatStoreDisplayName(dupStoreRow) ||
              getInternalStoreNameById(duplicateDirectCfg.store_id) ||
              'otra sucursal'
            return NextResponse.json(
              {
                error: `Ese número Twilio ya está asignado a la sucursal ${dupStoreLabel} y el modo directo (direct_twilio) exige un número exclusivo por tienda. Para compartir un número piloto usa Desvío Condicional (ForwardedFrom).`
              },
              { status: 409 }
            )
          }
        }
        effectiveTwilioPhone = parsedTw.normalized

        if (body.twilio_phone_number !== undefined) {
          updates.twilio_phone_number = parsedTw.normalized
          const prevDigits = extractPhoneDigits(prevCfg?.twilio_phone_number).slice(-10)
          const nextDigits = parsedTw.tenDigits || ''
          if (!effectiveTwilioPhone || nextDigits !== prevDigits) {
            updates.forwarding_status = 'pending'
            updates.forwarding_verified_at = null
          }
        }
      }

      if (body.forwarding_status !== undefined && updates.forwarding_status !== 'pending') {
        if (body.forwarding_status === 'verified') {
          const twCheck = normalizeUsPhoneE164(effectiveTwilioPhone)
          const storeSelfConflict =
            twCheck.tenDigits &&
            allStores.some((s: any) => s.phone && extractPhoneDigits(s.phone).slice(-10) === twCheck.tenDigits)
          if (
            !twCheck.valid ||
            !twCheck.normalized ||
            !twCheck.tenDigits ||
            isFictitiousNanpPhone(twCheck.tenDigits, false) ||
            storeSelfConflict
          ) {
            return NextResponse.json(
              { error: 'Primero guarda un número Twilio real válido de 10 dígitos de EE. UU. antes de marcar el desvío como verificado.' },
              { status: 400 }
            )
          }
          updates.forwarding_status = 'verified'
          updates.forwarding_verified_at = new Date().toISOString()
        } else {
          updates.forwarding_status = 'pending'
          updates.forwarding_verified_at = null
        }
      }

      const { data: updated, error } = await supabaseAdmin
        .from('phone_agent_config')
        .upsert({ store_id: storeId, ...updates }, { onConflict: 'store_id' })
        .select(PHONE_AGENT_CONFIG_SELECT)
        .single()

      if (error) throw error
      invalidateStorePhoneContextCache(storeId)
      invalidatePhoneRoutingDirectoryCache()
      return NextResponse.json({ ok: true, config: updated })
    }

    if (entity === 'knowledge_base') {
      const id = String(body?.id || '').trim()
      if (!UUID_RE.test(id)) {
        return NextResponse.json({ error: 'ID de regla inválido' }, { status: 400 })
      }

      const updates: Record<string, any> = { updated_at: new Date().toISOString() }
      if (body.store_id !== undefined) {
        if (body.store_id === null || body.store_id === '') {
          updates.store_id = null
        } else {
          const n = Number(body.store_id)
          if (!Number.isFinite(n) || n <= 0 || Math.trunc(n) !== n) {
            return NextResponse.json({ error: 'store_id inválido' }, { status: 400 })
          }
          const { data: stExists, error: stLookupErr } = await supabaseAdmin.from('stores').select('id').eq('id', n).maybeSingle()
          if (stLookupErr) throw stLookupErr
          if (!stExists) {
            return NextResponse.json({ error: 'La sucursal seleccionada no existe' }, { status: 404 })
          }
          updates.store_id = n
        }
      }
      if (body.category !== undefined) updates.category = String(body.category || 'general').trim().slice(0, 80) || 'general'
      if (body.title !== undefined) {
        const t = String(body.title || '').trim().slice(0, 180)
        if (!t) return NextResponse.json({ error: 'El título de la regla no puede quedar vacío' }, { status: 400 })
        updates.title = t
      }
      if (body.title_en !== undefined) {
        updates.title_en = body.title_en ? String(body.title_en).trim().slice(0, 180) : null
      }
      if (body.question_keywords !== undefined) {
        updates.question_keywords = body.question_keywords ? String(body.question_keywords).trim().slice(0, 500) : null
      }
      if (body.answer_es !== undefined) {
        const aes = String(body.answer_es || '').trim().slice(0, 1500)
        if (!aes) return NextResponse.json({ error: 'La respuesta en español no puede quedar vacía' }, { status: 400 })
        updates.answer_es = aes
      }
      if (body.answer_en !== undefined) updates.answer_en = body.answer_en ? String(body.answer_en).trim().slice(0, 1500) : ''
      if (body.is_active !== undefined) updates.is_active = Boolean(body.is_active)
      if (body.priority !== undefined && Number.isFinite(Number(body.priority))) {
        updates.priority = Math.max(0, Math.min(1000, Math.round(Number(body.priority))))
      }

      const { data: updated, error } = await supabaseAdmin
        .from('phone_knowledge_base')
        .update(updates)
        .eq('id', id)
        .select(PHONE_KB_SELECT)
        .single()

      if (error) {
        if (error.code === 'PGRST116') return NextResponse.json({ error: 'Regla no encontrada' }, { status: 404 })
        throw error
      }
      invalidateStorePhoneContextCache()
      await Promise.all([
        syncPhoneKbMutationBackToLearning({ kbId: id, action: 'updated', row: updated }),
        syncPhoneKbMutationToPhoneLearning({ kbId: id, action: 'updated', row: updated })
      ])

      if (body?.resolveCallId && UUID_RE.test(String(body.resolveCallId))) {
        await supabaseAdmin
          .from('phone_calls')
          .update({ unanswered_question: null })
          .eq('id', String(body.resolveCallId))
      }

      return NextResponse.json({ ok: true, item: sanitizeNestedStore(updated) })
    }

    if (entity === 'special_hours') {
      const id = String(body?.id || '').trim()
      if (!UUID_RE.test(id)) {
        return NextResponse.json({ error: 'ID de horario festivo inválido' }, { status: 400 })
      }

      const { data: currentSh, error: shFetchErr } = await supabaseAdmin
        .from('phone_special_hours')
        .select('id, is_closed, open_time, close_time, holiday_name')
        .eq('id', id)
        .maybeSingle()
      if (shFetchErr) throw shFetchErr
      if (!currentSh) return NextResponse.json({ error: 'Horario festivo no encontrado' }, { status: 404 })

      const updates: Record<string, any> = {}
      if (body.store_id !== undefined) {
        if (body.store_id === null || body.store_id === '') {
          updates.store_id = null
        } else {
          const n = Number(body.store_id)
          if (!Number.isFinite(n) || n <= 0 || Math.trunc(n) !== n) {
            return NextResponse.json({ error: 'store_id inválido' }, { status: 400 })
          }
          const { data: stExists, error: stLookupErr } = await supabaseAdmin.from('stores').select('id').eq('id', n).maybeSingle()
          if (stLookupErr) throw stLookupErr
          if (!stExists) {
            return NextResponse.json({ error: 'La sucursal seleccionada no existe' }, { status: 404 })
          }
          updates.store_id = n
        }
      }
      if (body.event_date !== undefined) {
        const d = String(body.event_date).trim()
        if (!isRealCalendarDate(d)) {
          return NextResponse.json({ error: 'Fecha calendario inválida (YYYY-MM-DD)' }, { status: 400 })
        }
        updates.event_date = d
      }
      if (body.holiday_name !== undefined) {
        const hn = String(body.holiday_name || '').trim().slice(0, 140)
        if (!hn) return NextResponse.json({ error: 'El nombre del día festivo no puede quedar vacío' }, { status: 400 })
        updates.holiday_name = hn
      }
      const nextClosed = body.is_closed !== undefined ? Boolean(body.is_closed) : Boolean(currentSh.is_closed)
      if (body.is_closed !== undefined) updates.is_closed = nextClosed

      const RAW_TIME_INPUT_RE = /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/
      let nextOpen = currentSh.open_time ? String(currentSh.open_time).slice(0, 5) : null
      let nextClose = currentSh.close_time ? String(currentSh.close_time).slice(0, 5) : null
      if (body.open_time !== undefined) {
        const rawO = body.open_time ? String(body.open_time).trim() : ''
        if (rawO && !RAW_TIME_INPUT_RE.test(rawO)) {
          return NextResponse.json({ error: 'Hora de apertura inválida (HH:MM)' }, { status: 400 })
        }
        const o = rawO ? rawO.slice(0, 5) : null
        if (o && !TIME_HHMM_RE.test(o)) {
          return NextResponse.json({ error: 'Hora de apertura inválida (HH:MM)' }, { status: 400 })
        }
        nextOpen = o
        updates.open_time = o
      }
      if (body.close_time !== undefined) {
        const rawC = body.close_time ? String(body.close_time).trim() : ''
        if (rawC && !RAW_TIME_INPUT_RE.test(rawC)) {
          return NextResponse.json({ error: 'Hora de cierre inválida (HH:MM)' }, { status: 400 })
        }
        const c = rawC ? rawC.slice(0, 5) : null
        if (c && !TIME_HHMM_RE.test(c)) {
          return NextResponse.json({ error: 'Hora de cierre inválida (HH:MM)' }, { status: 400 })
        }
        nextClose = c
        updates.close_time = c
      }
      if (nextClosed) {
        updates.open_time = null
        updates.close_time = null
      } else if (!nextOpen && !nextClose) {
        return NextResponse.json({ error: 'Si no está cerrado todo el día, indica hora de apertura o cierre especial' }, { status: 400 })
      } else if (nextOpen && nextClose) {
        const [oh, om] = nextOpen.split(':').map(Number)
        const [ch, cm] = nextClose.split(':').map(Number)
        const bOpen = (oh * 60 + om + 1440 - 360) % 1440
        const bClose = (ch * 60 + cm + 1440 - 360) % 1440
        if (bClose <= bOpen) {
          return NextResponse.json(
            { error: 'La hora de cierre debe ser posterior a la hora de apertura dentro del día laboral (06:00–05:59)' },
            { status: 400 }
          )
        }
      }

      if (body.notes_es !== undefined) {
        updates.notes_es = body.notes_es ? String(body.notes_es).trim().slice(0, 500) || null : null
      }
      if (body.notes_en !== undefined) {
        updates.notes_en = body.notes_en ? String(body.notes_en).trim().slice(0, 500) || null : null
      }

      const { data: updated, error } = await supabaseAdmin
        .from('phone_special_hours')
        .update(updates)
        .eq('id', id)
        .select(PHONE_SPECIAL_HOURS_SELECT)
        .single()

      if (error) {
        if (error.code === '23505') {
          return NextResponse.json({ error: 'Ya existe un horario festivo registrado para esa fecha y sucursal' }, { status: 409 })
        }
        throw error
      }
      invalidateStorePhoneContextCache()
      return NextResponse.json({ ok: true, item: sanitizeNestedStore(updated) })
    }

    return NextResponse.json({ error: 'Entidad PATCH no soportada' }, { status: 400 })
  } catch (err: any) {
    console.error('[api/phone/dashboard] PATCH Error:', err)
    return NextResponse.json({ error: err?.message || 'Error al actualizar registro' }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const auth = await authorizePhoneModuleRequest(request, { permission: 'manage_global' })
    if (!auth.authorized || !auth.user) {
      return auth.response || NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status || 403 })
    }

    const { searchParams } = new URL(request.url)
    const entity = searchParams.get('entity')
    const id = searchParams.get('id')

    if (!entity || !id || !UUID_RE.test(id)) {
      return NextResponse.json({ error: 'entity e id UUID válido requeridos' }, { status: 400 })
    }

    if (entity === 'knowledge_base') {
      const [linkedLearningIds, linkedPhoneLearningIds] = await Promise.all([
        findLearningItemIdsBySyncedKbId(id),
        findPhoneLearningItemIdsByKbId(id)
      ])
      const { error } = await supabaseAdmin.from('phone_knowledge_base').delete().eq('id', id)
      if (error) throw error
      invalidateStorePhoneContextCache()
      await Promise.all([
        syncPhoneKbMutationBackToLearning({
          kbId: id,
          action: 'deleted',
          preFetchedLearningIds: linkedLearningIds
        }),
        syncPhoneKbMutationToPhoneLearning({
          kbId: id,
          action: 'deleted',
          preFetchedPhoneLearningIds: linkedPhoneLearningIds
        })
      ])
      return NextResponse.json({ ok: true })
    }

    if (entity === 'special_hours') {
      const { error } = await supabaseAdmin.from('phone_special_hours').delete().eq('id', id)
      if (error) throw error
      invalidateStorePhoneContextCache()
      return NextResponse.json({ ok: true })
    }

    return NextResponse.json({ error: 'Entidad DELETE no soportada' }, { status: 400 })
  } catch (err: any) {
    console.error('[api/phone/dashboard] DELETE Error:', err)
    return NextResponse.json({ error: err?.message || 'Error al eliminar registro' }, { status: 500 })
  }
}
