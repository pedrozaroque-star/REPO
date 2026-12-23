/**
 * @module api/drive-thru/kore/sessions
 * @description Bitácora del simulador "Kore Drive-Thru": guarda cada simulación terminada (transcripción, orden
 * re-cotizada y totales) en `dt_kore_sim_sessions` y lista las más recientes por sucursal.
 *
 * @businessRules
 * - **Mismo control de acceso que `/api/drive-thru/kore/session`**: `authorizePhoneModuleRequest` + roles de liderazgo
 *   (`KORE_SIM_ALLOWED_ROLES`); manager/general_manager/gerente solo ven y guardan su propia sucursal.
 * - **No se confía en el cliente**: la orden se reconstruye con `rebuildKoreOrderFromMenu` contra el menú vigente de
 *   `app_menu_cache` (precios del servidor), los totales salen de `computeKoreTotals` con la tasa estimada del servidor
 *   (`getKoreStoreTaxRate`) y la duración se calcula con `startedAt`/`endedAt`.
 * - **Sin columnas generadas en el INSERT**: solo valores atómicos (los CHECK de la tabla validan `total = subtotal + tax`).
 * - `outcome`: `confirmed` | `cancelled` | `abandoned`. Simulación pura: nada llega a Toast ni a cocina.
 * - Límites: transcripción ≤ 400 turnos y ≤ 2,000 caracteres por turno; sesiones de hasta 2 horas; fechas no futuras.
 *
 * @dataFlow
 * - `POST { storeId, startedAt, endedAt, lang, outcome, transcript[], order }` -> validación -> re-cotización ->
 *   `INSERT dt_kore_sim_sessions` -> `after(() => analyzeUnprocessedKoreSessions(...))` en segundo plano -> `201 { session }`.
 * - `GET ?storeId=14&limit=20` -> `SELECT ... ORDER BY created_at DESC` -> `{ sessions: [...] }` (camelCase).
 *
 * @notes
 * - La orden se guarda en la columna `order_json` (ORDER es palabra reservada en SQL/PostgREST).
 * - `taxRatePct` enviado por el cliente se ignora: se usa siempre la tasa del servidor (marcada como estimada).
 * - Blindaje de Seguridad (2026-11-21): `authorizePhoneModuleRequest(request, { permission: 'simulate', targetStoreId })` más límite de tasa acotado por usuario.
 * - Blindaje `server-db-protection.md` (2026-12-15): `GET` valida `storeId` antes de `authorize()`, ordena determinísticamente
 *   `(created_at DESC, id DESC)`, excluye `transcript` y líneas pesadas de `order_json` por defecto (`SELECT_SUMMARY_COLUMNS`,
 *   extrayendo solo `lane` y `cashierIntervention` para paridad 100% con la tabla de historial; `?include_details=1` o `session_id`
 *   devuelven `transcript` acotado), y `after()` en `POST` pasa `deadlineMs: Date.now() + 20_000`.
 * - TEG-KoreNative v1.5.9 (2026-12-23): `computeKoreTotals` aplica `Taco Tuesday` (`applyTacoTuesday: true`, anclado a
 *   `startedAt`) y guarda `discountCents` + `promoApplied: 'Taco Tuesday'` en `order_json` cuando `discountCents > 0`.
 */

import { NextRequest, NextResponse, after } from 'next/server'
import { authorizePhoneModuleRequest, type PhoneAuthorizedUser } from '@/lib/phone-agent-access'
import { supabaseAdmin } from '@/lib/supabase'
import { KORE_LIVE_MODEL, KORE_SIM_ALLOWED_ROLES, getKoreStoreTaxRate, loadKoreMenu, loadKoreStore } from '@/lib/drive-thru-kore'
import {
  computeKoreTotals,
  rebuildKoreOrderFromMenu,
  sanitizeKoreCashierIntervention
} from '@/lib/drive-thru-kore-order'
import { analyzeUnprocessedKoreSessions } from '@/lib/drive-thru-kore-learning'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const MAX_SESSION_RATE_BUCKETS = 1000
const sessionRateBuckets = new Map<string, number[]>()

function checkSessionRateLimit(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now()
  if (sessionRateBuckets.size >= MAX_SESSION_RATE_BUCKETS && !sessionRateBuckets.has(key)) {
    const oldest = sessionRateBuckets.keys().next().value
    if (oldest) sessionRateBuckets.delete(oldest)
  }
  const hits = (sessionRateBuckets.get(key) || []).filter((t) => now - t < windowMs)
  if (hits.length >= limit) {
    sessionRateBuckets.set(key, hits)
    return false
  }
  hits.push(now)
  sessionRateBuckets.set(key, hits)
  return true
}
const OUTCOMES = new Set(['confirmed', 'cancelled', 'abandoned'])
const TRANSCRIPT_ROLE_MAP: Readonly<Record<string, string>> = {
  customer: 'customer',
  user: 'customer',
  kore: 'kore',
  assistant: 'kore',
  model: 'kore',
  cashier: 'cashier',
  cajera: 'cashier',
  cajero: 'cashier',
  system: 'system',
  tool: 'tool'
}
const MAX_TRANSCRIPT_TURNS = 400
const MAX_TURN_CHARS = 2000
const MAX_DETAIL_TRANSCRIPT_TURNS = 120
const MAX_DETAIL_TURN_CHARS = 800
const MAX_SESSION_MS = 2 * 60 * 60 * 1000
const CLOCK_SKEW_MS = 5 * 60 * 1000
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SELECT_DETAIL_COLUMNS =
  'id, store_id, started_at, ended_at, duration_sec, lang, transcript, order_json, subtotal_cents, tax_cents, total_cents, tax_rate_pct, tax_is_estimate, item_count, outcome, model, avg_latency_ms, p95_latency_ms, barge_in_count, session_kind, analyzed_at, created_by, created_by_name, created_at'
const SELECT_SUMMARY_COLUMNS =
  'id, store_id, started_at, ended_at, duration_sec, lang, subtotal_cents, tax_cents, total_cents, tax_rate_pct, tax_is_estimate, item_count, outcome, model, avg_latency_ms, p95_latency_ms, barge_in_count, session_kind, analyzed_at, created_by, created_by_name, created_at, order_lane:order_json->lane, order_cashier_intervention:order_json->cashierIntervention'

function jsonError(error: string, status: number, details?: string[]) {
  if (status >= 400 && status < 500 && status !== 401 && status !== 403) {
    console.warn(`[Kore DT sessions] HTTP ${status}:`, error, details?.length ? details.join(' | ') : '')
  }
  return NextResponse.json(details?.length ? { error, details } : { error }, { status, headers: NO_STORE_HEADERS })
}

function normalizeKoreLane(raw: unknown): 1 | 2 | null {
  if (raw === 1 || raw === '1') return 1
  if (raw === 2 || raw === '2') return 2
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase()
    if (norm === 'left' || norm === 'l' || norm === 'lane1' || norm === 'lane_1' || norm === 'j7') return 1
    if (norm === 'right' || norm === 'r' || norm === 'lane2' || norm === 'lane_2' || norm === 'j16') return 2
  }
  return null
}

function sanitizeKoreModelName(raw: unknown): string {
  if (typeof raw === 'string') {
    const clean = raw.trim().replace(/^models\//i, '')
    if (/^(?:gemini|kore-native)-[a-z0-9._-]{2,48}$/i.test(clean)) return clean
  }
  return KORE_LIVE_MODEL
}

async function authorize(request: NextRequest, targetStoreId?: number | null): Promise<{ user?: PhoneAuthorizedUser; response?: NextResponse }> {
  const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate', targetStoreId })
  if (!auth.authorized || !auth.user) {
    return { response: auth.response || jsonError(auth.error || 'No autenticado.', auth.status || 401) }
  }
  if (!KORE_SIM_ALLOWED_ROLES.has(auth.user.role)) {
    return { response: jsonError(`Acceso denegado: el rol '${auth.user.role}' no puede usar el simulador Kore Drive-Thru.`, 403) }
  }
  return { user: auth.user }
}

function parseStoreId(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw ?? '').trim()) ? Number(raw) : NaN
  return Number.isInteger(n) && n > 0 ? n : null
}

function canAccessStore(user: PhoneAuthorizedUser, storeId: number): boolean {
  return user.isGlobalAdmin || user.allowedStoreIds.includes(storeId)
}

function parseIso(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const d = new Date(raw)
  return Number.isFinite(d.getTime()) ? d : null
}

function sanitizeTranscript(raw: unknown): { turns: any[] | null; error?: string } {
  if (raw === undefined || raw === null) return { turns: [] }
  if (!Array.isArray(raw)) return { turns: null, error: 'transcript debe ser un arreglo.' }
  // Si excede MAX_TRANSCRIPT_TURNS, conservar los últimos 400 turnos en vez de descartar la sesión entera
  const slice = raw.length > MAX_TRANSCRIPT_TURNS ? raw.slice(-MAX_TRANSCRIPT_TURNS) : raw
  const turns: any[] = []
  for (const t of slice) {
    if (!t || typeof t !== 'object') continue
    const rawRole = String((t as any).role ?? '').trim().toLowerCase()
    const role = TRANSCRIPT_ROLE_MAP[rawRole] || 'system'
    const text = String((t as any).text ?? '').replace(/\u0000/g, '').trim().slice(0, MAX_TURN_CHARS)
    if (!text) continue
    const at = parseIso((t as any).at ?? (t as any).timestamp)
    turns.push(at ? { role, text, at: at.toISOString() } : { role, text })
  }
  return { turns }
}

function parseOptionalMetric(raw: unknown, max: number): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const n = Math.round(Number(raw))
  if (!Number.isFinite(n) || n < 0) return null
  return Math.min(max, n)
}

function boundTranscriptForResponse(raw: unknown): any[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const slice = raw.length > MAX_DETAIL_TRANSCRIPT_TURNS ? raw.slice(-MAX_DETAIL_TRANSCRIPT_TURNS) : raw
  const out: any[] = []
  for (const turn of slice) {
    if (!turn || typeof turn !== 'object') continue
    const entry: Record<string, unknown> = {
      role: typeof (turn as any).role === 'string' ? (turn as any).role : 'system',
      text: String((turn as any).text ?? '').slice(0, MAX_DETAIL_TURN_CHARS)
    }
    if (typeof (turn as any).speaker === 'string') entry.speaker = (turn as any).speaker
    if (typeof (turn as any).at === 'string') entry.at = (turn as any).at
    if (typeof (turn as any).ts === 'string') entry.ts = (turn as any).ts
    out.push(entry)
  }
  return out
}

function mapRow(r: any, opts?: { includeDetails?: boolean }) {
  const includeDetails = opts?.includeDetails === true
  const lane = normalizeKoreLane(r.order_lane ?? r.order_json?.lane)
  const cashierIntervention =
    sanitizeKoreCashierIntervention(r.order_cashier_intervention ?? r.order_json?.cashierIntervention) || null
  const summaryOrder =
    lane !== null || cashierIntervention
      ? {
          ...(lane !== null ? { lane } : {}),
          ...(cashierIntervention ? { cashierIntervention } : {})
        }
      : null

  return {
    id: r.id,
    storeId: Number(r.store_id),
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationSec: Number(r.duration_sec) || 0,
    lang: r.lang,
    outcome: r.outcome,
    sessionKind: r.session_kind === 'driver_pickup' ? 'driver_pickup' : 'customer_order',
    avgLatencyMs: r.avg_latency_ms === null || r.avg_latency_ms === undefined ? null : Number(r.avg_latency_ms),
    p95LatencyMs: r.p95_latency_ms === null || r.p95_latency_ms === undefined ? null : Number(r.p95_latency_ms),
    bargeInCount: Number(r.barge_in_count) || 0,
    analyzedAt: r.analyzed_at || null,
    subtotalCents: Number(r.subtotal_cents) || 0,
    taxCents: Number(r.tax_cents) || 0,
    totalCents: Number(r.total_cents) || 0,
    taxRatePct: r.tax_rate_pct === null ? null : Number(r.tax_rate_pct),
    taxIsEstimate: r.tax_is_estimate !== false,
    itemCount: Number(r.item_count) || 0,
    model: r.model || null,
    createdBy: r.created_by === null ? null : Number(r.created_by),
    createdByName: r.created_by_name || null,
    createdAt: r.created_at,
    lane,
    cashierIntervention,
    order: includeDetails ? r.order_json || summaryOrder : summaryOrder,
    transcript: includeDetails ? boundTranscriptForResponse(r.transcript) : []
  }
}

export async function POST(request: NextRequest) {
  try {
    const { user, response } = await authorize(request)
    if (!user) return response!
    if (!checkSessionRateLimit(`post:${user.id}`, 30, 60_000)) {
      return jsonError('Demasiadas simulaciones guardadas por minuto. Intenta en unos segundos.', 429)
    }
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonError('Cuerpo JSON inválido.', 400)
    const b = body as Record<string, any>

    const storeId = parseStoreId(b.storeId ?? b.store_id)
    if (!storeId) return jsonError('storeId inválido (usa stores.id numérico).', 400)
    if (!canAccessStore(user, storeId)) return jsonError('Acceso denegado: no tienes autorización sobre esa sucursal.', 403)

    const rawStartedAt = parseIso(b.startedAt ?? b.started_at)
    const rawEndedAtInput = parseIso(b.endedAt ?? b.ended_at)
    if (!rawStartedAt || !rawEndedAtInput) return jsonError('startedAt y endedAt deben ser fechas ISO válidas.', 400)
    const nowMs = Date.now()
    // Tolerar retroceso leve de reloj local/NTP (<= 60 s) fijando endedAt = startedAt en vez de descartar la sesión
    const negDiffMs = rawStartedAt.getTime() - rawEndedAtInput.getTime()
    if (negDiffMs > 60_000) return jsonError('endedAt no puede ser anterior a startedAt.', 400)
    const rawEndedAt = negDiffMs > 0 ? rawStartedAt : rawEndedAtInput
    if (rawEndedAt.getTime() > nowMs + 24 * 60 * 60 * 1000) return jsonError('endedAt no puede estar en el futuro.', 400)
    // Tolerar desfase leve de reloj local en tablet/PC acotando al reloj del servidor en lugar de descartar la sesión
    const rawDurationMs = Math.max(0, rawEndedAt.getTime() - rawStartedAt.getTime())
    if (rawDurationMs > MAX_SESSION_MS) return jsonError('La simulación excede 2 horas.', 400)
    const endedAt = rawEndedAt.getTime() > nowMs + CLOCK_SKEW_MS ? new Date(nowMs) : rawEndedAt
    const startedAt = endedAt.getTime() < rawStartedAt.getTime() ? new Date(endedAt.getTime() - rawDurationMs) : rawStartedAt
    const rawLangStr = b.lang === undefined || b.lang === null ? 'es' : String(b.lang).trim().toLowerCase()
    const lang = rawLangStr === 'en' || rawLangStr.startsWith('en-') ? 'en' : rawLangStr === 'es' || rawLangStr.startsWith('es-') ? 'es' : null
    if (!lang) return jsonError("lang inválido (usa 'es' o 'en').", 400)
    const outcome = String(b.outcome ?? '')
    if (!OUTCOMES.has(outcome)) return jsonError('outcome inválido (confirmed | cancelled | abandoned).', 400)
    const tr = sanitizeTranscript(b.transcript)
    if (!tr.turns) return jsonError(tr.error || 'transcript inválido.', 400)

    const store = await loadKoreStore(storeId)
    if (!store || !store.isActive) return jsonError('Sucursal no encontrada o inactiva.', 404)
    if (!store.hasDriveThru) return jsonError('Esta sucursal no tiene Drive-Thru.', 422)

    const [menu, tax] = await Promise.all([loadKoreMenu(store.id), getKoreStoreTaxRate(store)])
    const rawOrderInput = b.order ?? b.order_json
    const rebuiltStrict = rebuildKoreOrderFromMenu(rawOrderInput, menu, { repriceStaleMenu: true })
    let rebuiltState = rebuiltStrict.state
    if (!rebuiltState) {
      if (outcome !== 'confirmed') {
        console.warn('[Kore DT sessions] Fallback orden vacía en sesión no confirmada:', rebuiltStrict.errors.slice(0, 5))
        rebuiltState = {
          lines: [],
          status: outcome === 'cancelled' ? 'cancelled' : 'building',
          sessionKind: 'customer_order',
          driverPickup: null,
          nextLineNumber: 1,
          version: 0
        }
      } else {
        return jsonError('La orden no coincide con el menú vigente de la sucursal.', 400, rebuiltStrict.errors.slice(0, 10))
      }
    }
    const rawSessionKind = b.sessionKind ?? b.session_kind
    if (rawSessionKind !== undefined && rawSessionKind !== null && rawSessionKind !== 'customer_order' && rawSessionKind !== 'driver_pickup') {
      return jsonError("sessionKind inválido (usa 'customer_order' o 'driver_pickup').", 400)
    }
    const isDriverPickup = rebuiltState.sessionKind === 'driver_pickup'
    const hasConfirmedContent = isDriverPickup
      ? (rebuiltState.driverPickup?.orders.length || 0) > 0
      : rebuiltState.lines.length > 0
    if (outcome === 'confirmed' && (rebuiltState.status !== 'confirmed' || !hasConfirmedContent)) {
      return jsonError(
        "outcome 'confirmed' requiere status 'confirmed' con al menos una línea de menú o una recolección de repartidor registrada.",
        400
      )
    }
    if (outcome === 'cancelled' && rebuiltState.status === 'confirmed') {
      return jsonError("outcome 'cancelled' contradice una orden ya 'confirmed'.", 400)
    }
    const baseFinalState =
      outcome === 'cancelled' && rebuiltState.status === 'building'
        ? { ...rebuiltState, status: 'cancelled' as const }
        : rebuiltState

    const rawOrderObj = b.order && typeof b.order === 'object' ? b.order : b.order_json && typeof b.order_json === 'object' ? b.order_json : null
    const lane = normalizeKoreLane(b.lane ?? rawOrderObj?.lane ?? baseFinalState.lane)
    const rawCashierMeta =
      b.cashierIntervention ??
      b.cashier_intervention ??
      rawOrderObj?.cashierIntervention ??
      rawOrderObj?.cashier_intervention ??
      baseFinalState.cashierIntervention
    let cashierMeta = sanitizeKoreCashierIntervention(rawCashierMeta)
    const cashierTurnsInTranscript = tr.turns.filter((t) => t.role === 'cashier')
    if (cashierMeta) {
      const mergedTurnCount = Math.max(cashierMeta.cashierTurnCount, cashierTurnsInTranscript.length)
      const mergedTriggered = cashierMeta.triggered || mergedTurnCount > 0
      cashierMeta = {
        ...cashierMeta,
        triggered: mergedTriggered,
        triggerSource: mergedTriggered ? cashierMeta.triggerSource ?? (mergedTurnCount > 0 ? 'verbal_cue' : null) : null,
        triggeredAt: mergedTriggered
          ? cashierMeta.triggeredAt ?? cashierTurnsInTranscript[0]?.at ?? startedAt.toISOString()
          : null,
        cashierTurnCount: mergedTurnCount
      }
    } else if (cashierTurnsInTranscript.length > 0) {
      cashierMeta = {
        triggered: true,
        triggerSource: 'verbal_cue',
        triggeredAt: cashierTurnsInTranscript[0]?.at ?? startedAt.toISOString(),
        resumedToKoreCount: 0,
        cashierTurnCount: cashierTurnsInTranscript.length
      }
    }

    const finalState = {
      ...baseFinalState,
      ...(cashierMeta ? { cashierIntervention: cashierMeta } : {}),
      ...(lane !== null ? { lane } : {})
    }
    const totals = computeKoreTotals(finalState, tax.taxRatePct, {
      applyTacoTuesday: true,
      now: startedAt
    })
    const orderJsonToSave =
      totals.discountCents && totals.discountCents > 0
        ? { ...finalState, discountCents: totals.discountCents, promoApplied: 'Taco Tuesday' }
        : finalState
    const avgLatencyMs = parseOptionalMetric(b.avgLatencyMs ?? b.avg_latency_ms, 120000)
    const p95LatencyMs = parseOptionalMetric(b.p95LatencyMs ?? b.p95_latency_ms, 120000)
    const bargeInCount = parseOptionalMetric(b.bargeInCount ?? b.barge_in_count, 1000) ?? 0
    const createdByNum = Number(user.id)
    const createdBy = Number.isInteger(createdByNum) && createdByNum > 0 ? createdByNum : null

    const insertPayload = {
      store_id: store.id,
      started_at: startedAt.toISOString(),
      ended_at: endedAt.toISOString(),
      duration_sec: Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000)),
      lang,
      transcript: tr.turns,
      order_json: orderJsonToSave,
      subtotal_cents: totals.subtotalCents,
      tax_cents: totals.taxCents,
      total_cents: totals.totalCents,
      tax_rate_pct: totals.taxRatePct,
      tax_is_estimate: tax.taxIsEstimate,
      item_count: isDriverPickup ? finalState.driverPickup?.orders.length || 0 : totals.itemCount,
      outcome,
      model: sanitizeKoreModelName(b.model),
      avg_latency_ms: avgLatencyMs,
      p95_latency_ms: p95LatencyMs,
      barge_in_count: bargeInCount,
      session_kind: isDriverPickup ? 'driver_pickup' : 'customer_order',
      created_by: createdBy,
      created_by_name: String(user.name || '').slice(0, 120)
    }
    const { data, error } = await supabaseAdmin.from('dt_kore_sim_sessions').insert(insertPayload).select(SELECT_DETAIL_COLUMNS).single()
    if (error || !data) {
      console.error('[Kore DT sessions] insert error:', error?.message)
      return jsonError('No se pudo guardar la simulación.', 500)
    }

    const isSmokeOrTest =
      /\b(?:smoke|test)\b/i.test(insertPayload.created_by_name) ||
      tr.turns.some((t) => /\bTEST_SMOKE\b/i.test(t.text))
    if (!isSmokeOrTest) {
      after(async () => {
        try {
          await analyzeUnprocessedKoreSessions({
            storeId: store.id,
            limit: 6,
            includePhoneCalls: false,
            triggerSource: 'auto_analysis',
            deadlineMs: Date.now() + 20_000
          })
        } catch (e) {
          console.warn('[Kore DT auto-learn]', e)
        }
      })
    }

    return NextResponse.json({ session: mapRow(data, { includeDetails: true }) }, { status: 201, headers: NO_STORE_HEADERS })
  } catch (err: any) {
    console.error('[Kore DT sessions] POST error:', String(err?.message || err).slice(0, 300))
    return jsonError('Error interno guardando la simulación.', 500)
  }
}

export async function GET(request: NextRequest) {
  try {
    const params = request.nextUrl.searchParams
    const storeId = parseStoreId(params.get('storeId') ?? params.get('store_id'))
    if (!storeId) return jsonError('storeId inválido (usa stores.id numérico).', 400)

    const rawSessionId = (params.get('session_id') ?? params.get('sessionId') ?? '').trim()
    if (rawSessionId && !SESSION_UUID_RE.test(rawSessionId)) {
      return jsonError('session_id inválido (debe ser un UUID válido).', 400)
    }

    const { user, response } = await authorize(request, storeId)
    if (!user) return response!
    if (!checkSessionRateLimit(`get:${user.id}`, 60, 60_000)) {
      return jsonError('Demasiadas consultas por minuto. Intenta en unos segundos.', 429)
    }
    if (!canAccessStore(user, storeId)) return jsonError('Acceso denegado: no tienes autorización sobre esa sucursal.', 403)

    const includeDetails =
      params.get('include_details') === '1' ||
      params.get('includeDetails') === '1' ||
      Boolean(rawSessionId)
    const maxLimit = includeDetails ? 20 : 50
    const rawLimit = Number(params.get('limit') ?? 20)
    const limit = rawSessionId
      ? 1
      : Number.isInteger(rawLimit)
        ? Math.min(maxLimit, Math.max(1, rawLimit))
        : Math.min(maxLimit, 20)

    const selectColumns: string = includeDetails ? SELECT_DETAIL_COLUMNS : SELECT_SUMMARY_COLUMNS
    let query = supabaseAdmin
      .from('dt_kore_sim_sessions')
      .select(selectColumns)
      .eq('store_id', storeId)

    if (rawSessionId) {
      query = query.eq('id', rawSessionId)
    }

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit)

    if (error) {
      console.error('[Kore DT sessions] select error:', error.message)
      return jsonError('No se pudo cargar el historial de simulaciones.', 500)
    }
    return NextResponse.json(
      { sessions: (data || []).map((row) => mapRow(row, { includeDetails })) },
      { headers: NO_STORE_HEADERS }
    )
  } catch (err: any) {
    console.error('[Kore DT sessions] GET error:', String(err?.message || err).slice(0, 300))
    return jsonError('Error interno cargando el historial.', 500)
  }
}
