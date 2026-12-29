/**
 * @module api/drive-thru/kore/reconciliation
 * @description Endpoint administrativo `GET`/`POST` para conciliación forense Kore Drive-Thru ↔ Toast POS,
 *   métricas acústicas y candidatos de auto-aprendizaje con compuertas (`kore_toast_reconciliations`,
 *   `kore_audio_quality_metrics`, `kore_learning_candidates`).
 *
 * @businessRules
 * - **Fail-closed auth**: exige `verifyStaffAuth` (`admin`, `administrador`, `supervisor`, `manager`,
 *   `gerente`; `allowCron: true` solo para `POST action='run_reconciliation'`). Usuarios no globales solo
 *   pueden consultar su propia tienda autorizada vía `authorizeStoreScope`. Aprobar/rechazar/revertir
 *   candidatos `owner_approval` o globales requiere exclusivamente rol `admin`/`administrador`.
 * - **Protección `ci_small` (`server-db-protection.md`)**:
 *   * `dynamic = 'force-dynamic'`, `maxDuration = 60`, singleton `supabaseAdmin`.
 *   * `maxDays` acotado: `<= 7` días en `GET`, `<= 3` días en `POST run_reconciliation`.
 *   * Proyecciones escalares explícitas (CERO `SELECT *`), `LIMIT <= 100`, concurrencia `<= 2`.
 *   * `GET` jamás ejecuta escrituras ni llama a Toast en vivo.
 *   * `POST run_reconciliation` usa `dryRun: true` por defecto; al persistir usa `UPSERT` atómico
 *     (cero `DELETE+INSERT` y cero columnas `GENERATED ALWAYS AS`).
 *   * `AbortSignal.timeout(15_000)` en llamadas Toast `ordersBulk`, usando `getAuthToken` +
 *     `getDiningOptionsMap` + fórmula oficial por `selections` (`computeToastCheckNetCents`).
 * - **Degradación limpia antes de migrar**: si las tablas nuevas aún no existen en Supabase (`42P01`,
 *   `PGRST205`, `PGRST204`), `GET` responde `200` con `migrationRequired: true` y arreglos vacíos, y
 *   `POST` con escritura responde `503` con `code: 'MIGRATION_REQUIRED'`.
 *
 * @dataFlow
 * - `GET ?storeId=6&startDate=YYYY-MM-DD&endDate=YYYY-MM-DD` -> lectura ligera de las 3 tablas nuevas.
 * - `POST { action: 'run_reconciliation', storeId, businessDate, dryRun }` -> lectura por lotes `<= 15`
 *   de `dt_kore_sim_sessions` + Toast `ordersBulk` -> `reconcileKoreSessionsWithToast()` ->
 *   `generateLearningCandidates()` -> UPSERT idempotente (si `!dryRun`).
 * - `POST { action: 'review_candidate', id, decision: 'approve'|'reject'|'rollback', rollbackReason? }`
 *   -> validación de compuerta/rol -> UPDATE atómico en `kore_learning_candidates`.
 *
 * @notes
 * - Día laboral `America/Los_Angeles` (`06:00 AM–05:59 AM PT`).
 * - Marca `Tacos Gavilan`, moneda `USD`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { authorizeStoreScope, getServerUser, verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { getAuthToken, getDiningOptionsMap } from '@/lib/toast-api'
import {
  computeToastCheckNetCents,
  getPacificBusinessDateFromTimestamp,
  ptBusinessDayToUtcRange,
  reconcileKoreSessionsWithToast,
  summarizeReconciliations,
  type KoreContrastLine,
  type KoreContrastSession,
  type ToastContrastOrder,
  type ToastContrastSelection,
} from '@/lib/kore-toast-contrast'
import {
  evaluateCanaryPromotion,
  generateLearningCandidates,
  isProactiveCondimentOfferCandidate,
  detectPromptInjection,
  type LearningCandidateDraft,
  type LearningCandidateStatus,
  type LearningRiskTier,
  type LearningRegressionStatus,
  type LearningCandidateType,
} from '@/lib/kore-self-learning-pipeline'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_ROLES = ['admin', 'administrador', 'supervisor', 'manager', 'gerente']
const MAX_GET_DAYS = 7
const MAX_POST_DAYS = 3
const MAX_ROWS_LIST = 100
const SESSION_CHUNK_SIZE = 15
const MAX_SESSION_CHUNKS = 10

const SELECT_RECON_COLS =
  'id, store_id, business_date, kore_session_id, lane, session_started_at, session_ended_at, audio_path, audio_sha256, primary_transcript, dual_ear_transcript, kore_subtotal_cents, kore_outcome, toast_order_guid, toast_check_number, toast_dining_option, toast_opened_at, toast_closed_at, toast_subtotal_cents, subtotal_delta_cents, diff_json, match_status, match_confidence, time_delta_ms, root_cause, root_cause_reason, engine_version, updated_at'

const SELECT_AUDIO_COLS =
  'id, store_id, business_date, kore_session_id, reconciliation_id, lane, audio_path, sample_rate_hz, duration_ms, peak_dbfs, rms_dbfs, noise_floor_dbfs, clipping_pct, snr_db, hum_60hz_db, hum_120hz_db, hum_180hz_db, tone_666_7hz_db, soft_voice, clipped, noisy, echo_suspect, truncated, flags_json, created_at'

const SELECT_CANDIDATE_COLS =
  'id, store_id, dedupe_key, candidate_type, risk_tier, status, title_es, title_en, proposed_action_es, proposed_action_en, evidence_session_ids, evidence_reconciliation_ids, support_count, audio_confirmed, regression_status, baseline_error_rate, baseline_sample_size, canary_error_rate, canary_sample_size, promoted_version, rollback_reason, safety_notes, reviewed_by_name, reviewed_at, updated_at'

function isMissingRelationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; message?: unknown }
  const code = String(e.code || '')
  const msg = String(e.message || '')
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === 'PGRST204' ||
    /does not exist|could not find the table/i.test(msg)
  )
}

function daysBetweenInclusive(startDate: string, endDate: string): number {
  const s = Date.parse(`${startDate}T00:00:00Z`)
  const e = Date.parse(`${endDate}T00:00:00Z`)
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return -1
  return Math.floor((e - s) / 86_400_000) + 1
}

function addDaysYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10)
}

function jsonErr(error: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json({ ok: false, error, ...(extra || {}) }, { status, headers: NO_STORE_HEADERS })
}

async function authorizeRequest(
  request: NextRequest,
  targetStoreId: number | null,
  options?: { allowCron?: boolean; requireAdmin?: boolean }
): Promise<{
  ok: true
  isCron: boolean
  isAdmin: boolean
  userId: number | null
  userName: string
}> {
  const auth = await verifyStaffAuth(request, {
    allowedRoles: ALLOWED_ROLES,
    allowCron: options?.allowCron ?? false,
  })
  if (!auth.authorized) {
    throw auth.response || jsonErr(auth.error || 'No autorizado.', auth.status || 401)
  }

  if (!auth.user) {
    // Invocación vía CRON_SECRET
    if (!options?.allowCron || options?.requireAdmin) {
      throw jsonErr('Acceso denegado: esta acción requiere un administrador autenticado.', 403)
    }
    return { ok: true, isCron: true, isAdmin: false, userId: null, userName: 'cron' }
  }

  const serverUser = await getServerUser(request)
  if (!serverUser) {
    throw jsonErr('No autenticado: usuario no activo en el sistema.', 401)
  }

  const role = String(serverUser.role || auth.user.role || auth.user.user_role || '').trim().toLowerCase()
  const isAdmin = role === 'admin' || role === 'administrador'
  if (options?.requireAdmin && !isAdmin) {
    throw jsonErr('Acceso denegado: requiere permisos de Administrador.', 403)
  }

  if (targetStoreId !== null) {
    const scope = await authorizeStoreScope(
      serverUser,
      targetStoreId,
      supabaseAdmin,
      { allowedRoles: ALLOWED_ROLES }
    )
    if (!scope.authorized) {
      throw jsonErr(scope.error || 'Sin permiso sobre esta sucursal.', scope.status || 403)
    }
  } else if (!isAdmin && role !== 'supervisor') {
    throw jsonErr('Acceso denegado: debes especificar una sucursal autorizada.', 403)
  }

  const rawId = Number(serverUser.id)
  return {
    ok: true,
    isCron: false,
    isAdmin,
    userId: Number.isFinite(rawId) ? rawId : null,
    userName: String(serverUser.name || serverUser.email || 'staff').slice(0, 120),
  }
}

export async function GET(request: NextRequest) {
  try {
    const sp = request.nextUrl.searchParams
    const rawStore = sp.get('storeId') || '6'
    const storeId = /^\d+$/.test(rawStore) ? Number(rawStore) : NaN
    if (!Number.isInteger(storeId) || storeId <= 0) {
      return jsonErr('storeId inválido.', 400)
    }

    await authorizeRequest(request, storeId, { allowCron: false })

    const todayPt = getPacificBusinessDateFromTimestamp(new Date())
    const startDate = (sp.get('startDate') || sp.get('date') || todayPt).trim()
    const endDate = (sp.get('endDate') || sp.get('date') || startDate).trim()
    if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate)) {
      return jsonErr('startDate y endDate deben usar formato YYYY-MM-DD.', 400)
    }
    const span = daysBetweenInclusive(startDate, endDate)
    if (span <= 0 || span > MAX_GET_DAYS) {
      return jsonErr(`Rango de fechas inválido (máximo ${MAX_GET_DAYS} días).`, 400)
    }

    const rootCauseFilter = (sp.get('rootCause') || '').trim()
    const statusFilter = (sp.get('status') || '').trim()

    // Concurrencia <= 2: primero conciliaciones + métricas audio; luego candidatos
    let reconQuery = supabaseAdmin
      .from('kore_toast_reconciliations')
      .select(SELECT_RECON_COLS)
      .eq('store_id', storeId)
      .gte('business_date', startDate)
      .lte('business_date', endDate)
      .order('business_date', { ascending: false })
      .order('session_started_at', { ascending: false })
      .limit(MAX_ROWS_LIST)

    if (rootCauseFilter && rootCauseFilter !== 'all') {
      reconQuery = reconQuery.eq('root_cause', rootCauseFilter)
    }

    const [reconRes, audioRes] = await Promise.all([
      reconQuery,
      supabaseAdmin
        .from('kore_audio_quality_metrics')
        .select(SELECT_AUDIO_COLS)
        .eq('store_id', storeId)
        .gte('business_date', startDate)
        .lte('business_date', endDate)
        .order('created_at', { ascending: false })
        .limit(MAX_ROWS_LIST),
    ])

    if (isMissingRelationError(reconRes.error) || isMissingRelationError(audioRes.error)) {
      return NextResponse.json(
        {
          ok: true,
          migrationRequired: true,
          storeId,
          startDate,
          endDate,
          reconciliations: [],
          audioQuality: [],
          candidates: [],
          summary: {
            totalRecords: 0,
            exactMatches: 0,
            partialMatches: 0,
            ambiguousRejected: 0,
            unmatchedKore: 0,
            unmatchedToast: 0,
            exactMatchRatePct: 0,
            totalAbsDeltaCents: 0,
            audioFlaggedCount: 0,
            pendingCandidates: 0,
          },
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    if (reconRes.error) {
      return jsonErr(`Error consultando conciliaciones: ${reconRes.error.message}`, 500)
    }
    if (audioRes.error) {
      return jsonErr(`Error consultando métricas de audio: ${audioRes.error.message}`, 500)
    }

    let candQuery = supabaseAdmin
      .from('kore_learning_candidates')
      .select(SELECT_CANDIDATE_COLS)
      .or(`store_id.is.null,store_id.eq.${storeId}`)
      .order('updated_at', { ascending: false })
      .limit(MAX_ROWS_LIST)

    if (statusFilter && statusFilter !== 'all') {
      candQuery = candQuery.eq('status', statusFilter)
    }
    const candRes = await candQuery
    if (isMissingRelationError(candRes.error)) {
      return NextResponse.json(
        {
          ok: true,
          migrationRequired: true,
          storeId,
          startDate,
          endDate,
          reconciliations: reconRes.data || [],
          audioQuality: audioRes.data || [],
          candidates: [],
          summary: {
            totalRecords: (reconRes.data || []).length,
            exactMatches: 0,
            partialMatches: 0,
            ambiguousRejected: 0,
            unmatchedKore: 0,
            unmatchedToast: 0,
            exactMatchRatePct: 0,
            totalAbsDeltaCents: 0,
            audioFlaggedCount: 0,
            pendingCandidates: 0,
          },
        },
        { headers: NO_STORE_HEADERS }
      )
    }
    if (candRes.error) {
      return jsonErr(`Error consultando candidatos de aprendizaje: ${candRes.error.message}`, 500)
    }

    const reconciliations = reconRes.data || []
    const audioQuality = audioRes.data || []
    const candidates = candRes.data || []

    let exactMatches = 0
    let partialMatches = 0
    let ambiguousRejected = 0
    let unmatchedKore = 0
    let unmatchedToast = 0
    let totalAbsDeltaCents = 0

    for (const r of reconciliations) {
      if (r.match_status === 'exact_match') exactMatches += 1
      else if (r.match_status === 'partial_match') partialMatches += 1
      else if (r.match_status === 'ambiguous_rejected') ambiguousRejected += 1
      else if (r.match_status === 'unmatched_kore') unmatchedKore += 1
      else if (r.match_status === 'unmatched_toast') unmatchedToast += 1
      if (typeof r.subtotal_delta_cents === 'number' && Number.isFinite(r.subtotal_delta_cents)) {
        totalAbsDeltaCents += Math.abs(r.subtotal_delta_cents)
      }
    }

    const matchedDenom = exactMatches + partialMatches
    const exactMatchRatePct =
      matchedDenom > 0 ? Math.round((exactMatches / matchedDenom) * 1000) / 10 : 0
    const audioFlaggedCount = audioQuality.filter(
      (a) => a.soft_voice || a.clipped || a.noisy || a.echo_suspect || a.truncated
    ).length
    const pendingCandidates = candidates.filter(
      (c) => c.status === 'draft' || c.status === 'canary'
    ).length

    return NextResponse.json(
      {
        ok: true,
        migrationRequired: false,
        storeId,
        startDate,
        endDate,
        reconciliations,
        audioQuality,
        candidates,
        summary: {
          totalRecords: reconciliations.length,
          exactMatches,
          partialMatches,
          ambiguousRejected,
          unmatchedKore,
          unmatchedToast,
          exactMatchRatePct,
          totalAbsDeltaCents,
          audioFlaggedCount,
          pendingCandidates,
        },
      },
      { headers: NO_STORE_HEADERS }
    )
  } catch (err) {
    if (err instanceof NextResponse) return err
    console.error('[kore/reconciliation GET]', err instanceof Error ? err.message : String(err))
    return jsonErr('Error interno consultando conciliaciones Kore.', 500)
  }
}

async function fetchToastDriveThruOrdersForDay(
  storeId: number,
  externalId: string,
  businessDate: string
): Promise<ToastContrastOrder[]> {
  const token = await getAuthToken()
  if (!token) throw new Error('TOAST_AUTH_FAILED')
  const diningMap = await getDiningOptionsMap(token, externalId)
  const toastYmd = businessDate.replace(/-/g, '')
  const MAX_PAGES = 10
  const out: ToastContrastOrder[] = []

  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetch(
      `https://ws-api.toasttab.com/orders/v2/ordersBulk?businessDate=${toastYmd}&pageSize=100&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Toast-Restaurant-External-ID': externalId,
        },
        signal: AbortSignal.timeout(15_000),
      }
    )
    if (!res.ok) {
      throw new Error(`TOAST_HTTP_${res.status}`)
    }
    const pageOrders = (await res.json()) as Array<{
      guid?: string
      openedDate?: string
      closedDate?: string
      voided?: boolean
      diningOption?: { guid?: string }
      checks?: Array<{
        displayNumber?: string
        closedDate?: string
        voided?: boolean
        appliedDiscounts?: Array<{ amount?: number; discountAmount?: number }>
        payments?: Array<{ refundAmount?: number }>
        selections?: Array<{
          displayName?: string
          quantity?: number
          price?: number
          preDiscountPrice?: number
          tax?: number
          taxInclusion?: string
          deferred?: boolean
          toastGiftCard?: boolean
          voided?: boolean
          appliedDiscounts?: Array<{ amount?: number; discountAmount?: number }>
          refundDetails?: { refundAmount?: number; taxRefundAmount?: number } | null
          refund?: { refundAmount?: number } | null
          modifiers?: Array<{ displayName?: string; name?: string; voided?: boolean }>
        }>
      }>
    }>
    if (!Array.isArray(pageOrders) || pageOrders.length === 0) break

    for (const ord of pageOrders) {
      if (ord.voided) continue
      const doGuid = ord.diningOption?.guid || ''
      const doName = diningMap[doGuid] || 'UNKNOWN'
      if (!/drive\s*thru/i.test(doName)) continue
      for (const chk of ord.checks || []) {
        if (chk.voided) continue
        const checkAppliedDiscounts = chk.appliedDiscounts || []
        const selections: ToastContrastSelection[] = (chk.selections || []).map((sel) => ({
          displayName: String(sel.displayName || ''),
          quantity: Number(sel.quantity || 1),
          price: Number(sel.price || 0),
          preDiscountPrice: sel.preDiscountPrice !== undefined ? Number(sel.preDiscountPrice) : undefined,
          tax: sel.tax !== undefined ? Number(sel.tax) : undefined,
          taxInclusion: sel.taxInclusion,
          deferred: Boolean(sel.deferred),
          toastGiftCard: Boolean(sel.toastGiftCard),
          voided: Boolean(sel.voided),
          appliedDiscounts: sel.appliedDiscounts || [],
          refundDetails: sel.refundDetails || null,
          refund: sel.refund || null,
          modifiers: sel.modifiers || [],
        }))
        // Paridad exacta con lib/toast-api.ts:950-957 (reembolsos de pago no vinculados a ítems).
        // Nota: Cross-date refunds (/orders/v2/payments?refundBusinessDate=...) no aplican al contraste por carro del mismo día.
        let checkItemRefunds = 0
        for (const sel of selections) {
          if (sel.voided) continue
          const refAmt = Number(sel.refundDetails?.refundAmount ?? sel.refund?.refundAmount ?? 0)
          if (Number.isFinite(refAmt)) checkItemRefunds += refAmt
        }
        let paymentRefunds = 0
        for (const pay of chk.payments || []) {
          const pr = Number(pay?.refundAmount || 0)
          if (Number.isFinite(pr)) paymentRefunds += pr
        }
        const unlinkedRefundDollars =
          paymentRefunds > checkItemRefunds + 0.01 ? paymentRefunds - checkItemRefunds : 0

        out.push({
          guid: String(ord.guid || ''),
          storeId,
          businessDate,
          checkNumber: String(chk.displayNumber || '?'),
          diningOptionName: doName,
          openedAt: String(ord.openedDate || ''),
          closedAt: String(chk.closedDate || ord.closedDate || ord.openedDate || ''),
          checkAppliedDiscounts,
          unlinkedRefundDollars,
          selections,
          subtotalCents: computeToastCheckNetCents(
            selections,
            unlinkedRefundDollars,
            checkAppliedDiscounts
          ),
        })
      }
    }
    if (pageOrders.length < 100) break
  }

  return out
}

async function fetchKoreSessionsChunked(
  storeId: number,
  businessDate: string
): Promise<KoreContrastSession[]> {
  const { startIso, endIso } = ptBusinessDayToUtcRange(businessDate)
  const sessions: KoreContrastSession[] = []
  let cursorStartedAt = startIso

  for (let chunk = 0; chunk < MAX_SESSION_CHUNKS; chunk++) {
    const { data, error } = await supabaseAdmin
      .from('dt_kore_sim_sessions')
      .select('id, store_id, started_at, ended_at, lang, outcome, subtotal_cents, model, order_json')
      .eq('store_id', storeId)
      .gte('started_at', cursorStartedAt)
      .lt('started_at', endIso)
      .ilike('model', 'kore-native%')
      .order('started_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(SESSION_CHUNK_SIZE)

    if (error) throw new Error(`SESSION_QUERY_ERR:${error.message}`)
    const rows = (data || []) as Array<{
      id: string
      store_id: number
      started_at: string
      ended_at: string | null
      lang: string | null
      outcome: string | null
      subtotal_cents: number | null
      model: string | null
      order_json: Record<string, any> | null
    }>
    if (rows.length === 0) break

    for (const row of rows) {
      const oj = row.order_json && typeof row.order_json === 'object' ? row.order_json : {}
      const rawLines = Array.isArray(oj.lines) ? oj.lines : []
      const lines: KoreContrastLine[] = rawLines.map((l: any) => ({
        name: String(l?.name || l?.itemName || l?.item_name || ''),
        quantity: Number(l?.quantity || l?.qty || 1),
        unitPriceCents:
          typeof l?.unitPriceCents === 'number'
            ? l.unitPriceCents
            : typeof l?.priceCents === 'number'
              ? l.priceCents
              : 0,
        modifiers: Array.isArray(l?.modifiers)
          ? l.modifiers.map((m: any) => (typeof m === 'string' ? m : String(m?.name || '')))
          : [],
        notes: typeof l?.notes === 'string' ? l.notes : null,
      }))

      const rawLane = oj.lane
      const lane: 1 | 2 | null = rawLane === 1 || rawLane === '1' ? 1 : rawLane === 2 || rawLane === '2' ? 2 : null

      sessions.push({
        id: row.id,
        storeId: Number(row.store_id),
        businessDate,
        lane,
        startedAt: row.started_at,
        endedAt: row.ended_at || row.started_at,
        lang: row.lang === 'en' ? 'en' : 'es',
        outcome: row.outcome,
        model: row.model,
        engineVersion: typeof oj.engineVersion === 'string' ? oj.engineVersion : row.model,
        subtotalCents: Math.max(0, Math.round(Number(row.subtotal_cents || 0))),
        lines,
        audioPath: typeof oj.audioStoragePath === 'string' ? oj.audioStoragePath : null,
        audioSha256: typeof oj.audioSha256 === 'string' ? oj.audioSha256 : null,
        primaryTranscript: typeof oj.primaryTranscript === 'string' ? oj.primaryTranscript : null,
        dualEarTranscript: typeof oj.dualEarTranscript === 'string' ? oj.dualEarTranscript : null,
        checkNumberHint: typeof oj.toastCheckNumber === 'string' ? oj.toastCheckNumber : null,
        cashierIntervention: Boolean((oj.cashierIntervention as { active?: boolean } | undefined)?.active),
      })
    }

    if (rows.length < SESSION_CHUNK_SIZE) break
    const lastTs = rows[rows.length - 1].started_at
    if (lastTs === cursorStartedAt) break
    cursorStartedAt = lastTs
  }

  // Deduplicar por id por si el límite de página repite mismo timestamp
  const dedup = new Map<string, KoreContrastSession>()
  for (const s of sessions) dedup.set(s.id, s)
  return Array.from(dedup.values())
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonErr('Cuerpo JSON inválido.', 400)
    }
    const action = String(body.action || 'run_reconciliation').trim()

    if (action === 'run_reconciliation') {
      const storeId = Number(body.storeId ?? 6)
      if (!Number.isInteger(storeId) || storeId <= 0) {
        return jsonErr('storeId inválido.', 400)
      }
      await authorizeRequest(request, storeId, { allowCron: true })

      const todayPt = getPacificBusinessDateFromTimestamp(new Date())
      const startDate = String(body.startDate || body.businessDate || todayPt).trim()
      const endDate = String(body.endDate || body.businessDate || startDate).trim()
      if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate)) {
        return jsonErr('Fechas inválidas (usa YYYY-MM-DD).', 400)
      }
      const span = daysBetweenInclusive(startDate, endDate)
      if (span <= 0 || span > MAX_POST_DAYS) {
        return jsonErr(`Rango máximo permitido: ${MAX_POST_DAYS} días.`, 400)
      }

      const dryRun = body.dryRun !== false

      const { data: storeRow, error: storeErr } = await supabaseAdmin
        .from('stores')
        .select('id, name, external_id')
        .eq('id', storeId)
        .single()
      if (storeErr || !storeRow?.external_id) {
        return jsonErr('Sucursal no encontrada o sin external_id Toast.', 404)
      }

      const allResults = []
      let currentDate = startDate
      for (let d = 0; d < span; d++) {
        // Secuencial por día (concurrencia <= 2 dentro del día)
        const [sessions, toastOrders] = await Promise.all([
          fetchKoreSessionsChunked(storeId, currentDate),
          fetchToastDriveThruOrdersForDay(storeId, storeRow.external_id, currentDate),
        ])
        const dayResults = reconcileKoreSessionsWithToast(sessions, toastOrders)
        allResults.push(...dayResults)
        currentDate = addDaysYmd(currentDate, 1)
      }

      const summary = summarizeReconciliations(allResults)
      const learningOutput = generateLearningCandidates(allResults, { minSupport: 2 })

      if (!dryRun) {
        // UPSERT atómico secuencial usando clave no parcial `reconciliation_key` (cero DELETE+INSERT, cero 42P10, cero columnas generadas)
        let persistedRecons = 0
        for (const r of allResults) {
          const reconciliationKey = r.koreSessionId
            ? `store:${r.storeId}:${r.businessDate}:sess:${r.koreSessionId}`
            : `store:${r.storeId}:${r.businessDate}:toast:${r.toastOrderGuid || 'unknown'}:${r.toastCheckNumber || '0'}`
          const payload = {
            reconciliation_key: reconciliationKey,
            store_id: r.storeId,
            business_date: r.businessDate,
            kore_session_id: r.koreSessionId,
            lane: r.lane,
            session_started_at: r.sessionStartedAt,
            session_ended_at: r.sessionEndedAt,
            audio_path: r.audioPath,
            audio_sha256: r.audioSha256,
            primary_transcript: r.primaryTranscript,
            dual_ear_transcript: r.dualEarTranscript,
            kore_ticket_snapshot: r.koreTicketSnapshot,
            kore_subtotal_cents: r.koreSubtotalCents,
            kore_outcome: r.koreOutcome,
            toast_order_guid: r.toastOrderGuid,
            toast_check_number: r.toastCheckNumber,
            toast_dining_option: r.toastDiningOption,
            toast_opened_at: r.toastOpenedAt,
            toast_closed_at: r.toastClosedAt,
            toast_ticket_snapshot: r.toastTicketSnapshot ?? {},
            toast_subtotal_cents: r.toastSubtotalCents,
            subtotal_delta_cents: r.subtotalDeltaCents,
            diff_json: r.diff,
            match_status: r.matchStatus,
            match_confidence: r.matchConfidence,
            time_delta_ms: r.timeDeltaMs,
            root_cause: r.rootCause,
            root_cause_reason: r.rootCauseReason,
            engine_version: r.engineVersion,
            updated_at: new Date().toISOString(),
          }

          const { error: upErr } = await supabaseAdmin
            .from('kore_toast_reconciliations')
            .upsert(payload, { onConflict: 'reconciliation_key' })

          if (isMissingRelationError(upErr)) {
            return jsonErr(
              'Migración SQL 20261228_kore_toast_contrast_self_learning.sql aún no aplicada.',
              503,
              { migrationRequired: true, code: 'MIGRATION_REQUIRED' }
            )
          }
          if (upErr) {
            return jsonErr(`Error guardando conciliación: ${upErr.message}`, 500)
          }
          persistedRecons += 1
        }

        // Preservar decisiones previas del dueño: consultar estados existentes en lotes <= 150
        // antes de escribir; jamás resetear approved/rejected/canary/rolled_back a 'draft'.
        const existingByKey = new Map<string, { id: string; status: string }>()
        const allKeys = learningOutput.candidates.map((c) => c.dedupeKey)
        for (let i = 0; i < allKeys.length; i += 150) {
          const slice = allKeys.slice(i, i + 150)
          const { data: existRows, error: existErr } = await supabaseAdmin
            .from('kore_learning_candidates')
            .select('id, dedupe_key, status')
            .in('dedupe_key', slice)
          if (isMissingRelationError(existErr)) {
            return jsonErr(
              'Migración SQL 20261228_kore_toast_contrast_self_learning.sql aún no aplicada.',
              503,
              { migrationRequired: true, code: 'MIGRATION_REQUIRED' }
            )
          }
          if (existErr) {
            return jsonErr(`Error verificando candidatos existentes: ${existErr.message}`, 500)
          }
          for (const row of existRows || []) {
            existingByKey.set(String(row.dedupe_key), {
              id: String(row.id),
              status: String(row.status),
            })
          }
        }

        let persistedCandidates = 0
        let skippedExistingReviewed = 0
        for (const c of learningOutput.candidates) {
          const existingRow = existingByKey.get(c.dedupeKey)
          const nowIso = new Date().toISOString()

          if (existingRow) {
            if (existingRow.status !== 'draft') {
              skippedExistingReviewed += 1
              continue
            }
            // Solo refrescar evidencia/contenido sobre filas aún en 'draft' (nunca pisa `status`).
            const { error: updDraftErr } = await supabaseAdmin
              .from('kore_learning_candidates')
              .update({
                title_es: c.titleEs,
                title_en: c.titleEn,
                proposed_action_es: c.proposedActionEs,
                proposed_action_en: c.proposedActionEn,
                payload_json: c.payloadJson,
                evidence_session_ids: c.evidenceSessionIds,
                evidence_reconciliation_ids: c.evidenceReconciliationIds,
                support_count: c.supportCount,
                audio_confirmed: c.audioConfirmed,
                safety_notes: c.safetyNotes,
                updated_at: nowIso,
              })
              .eq('id', existingRow.id)
              .eq('status', 'draft')
            if (updDraftErr) {
              return jsonErr(`Error actualizando borrador de candidato: ${updDraftErr.message}`, 500)
            }
            persistedCandidates += 1
            continue
          }

          const { error: insCandErr } = await supabaseAdmin
            .from('kore_learning_candidates')
            .insert({
              store_id: c.storeId,
              dedupe_key: c.dedupeKey,
              candidate_type: c.candidateType,
              risk_tier: c.riskTier,
              status: 'draft',
              title_es: c.titleEs,
              title_en: c.titleEn,
              proposed_action_es: c.proposedActionEs,
              proposed_action_en: c.proposedActionEn,
              payload_json: c.payloadJson,
              evidence_session_ids: c.evidenceSessionIds,
              evidence_reconciliation_ids: c.evidenceReconciliationIds,
              support_count: c.supportCount,
              audio_confirmed: c.audioConfirmed,
              regression_status: c.regressionStatus,
              safety_notes: c.safetyNotes,
              updated_at: nowIso,
            })
          if (isMissingRelationError(insCandErr)) {
            return jsonErr(
              'Migración SQL 20261228_kore_toast_contrast_self_learning.sql aún no aplicada.',
              503,
              { migrationRequired: true, code: 'MIGRATION_REQUIRED' }
            )
          }
          if (insCandErr) {
            return jsonErr(`Error insertando candidato de aprendizaje: ${insCandErr.message}`, 500)
          }
          persistedCandidates += 1
        }

        return NextResponse.json(
          {
            ok: true,
            dryRun: false,
            persistedRecons,
            persistedCandidates,
            skippedExistingReviewed,
            summary,
            blockedCandidates: learningOutput.blocked,
          },
          { headers: NO_STORE_HEADERS }
        )
      }

      return NextResponse.json(
        {
          ok: true,
          dryRun: true,
          summary,
          reconciliationsPreview: allResults.slice(0, 50),
          candidatesPreview: learningOutput.candidates,
          blockedCandidates: learningOutput.blocked,
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    if (action === 'review_candidate') {
      const id = String(body.id || '').trim()
      const decision = String(body.decision || '').trim()
      if (!UUID_RE.test(id)) return jsonErr('id inválido.', 400)
      if (decision !== 'approve' && decision !== 'reject' && decision !== 'rollback') {
        return jsonErr("decision inválida ('approve' | 'reject' | 'rollback').", 400)
      }

      const actor = await authorizeRequest(request, null, { allowCron: false, requireAdmin: true })

      const { data: existing, error: fetchErr } = await supabaseAdmin
        .from('kore_learning_candidates')
        .select(SELECT_CANDIDATE_COLS)
        .eq('id', id)
        .maybeSingle()
      if (isMissingRelationError(fetchErr)) {
        return jsonErr(
          'Migración SQL 20261228_kore_toast_contrast_self_learning.sql aún no aplicada.',
          503,
          { migrationRequired: true, code: 'MIGRATION_REQUIRED' }
        )
      }
      if (fetchErr) return jsonErr(`Error leyendo candidato: ${fetchErr.message}`, 500)
      if (!existing) return jsonErr('Candidato no encontrado.', 404)

      const combinedText = `${existing.title_es} ${existing.title_en} ${existing.proposed_action_es} ${existing.proposed_action_en}`
      let auditSafetyNotes: string | undefined
      if (decision === 'approve') {
        if (detectPromptInjection(combinedText).detected) {
          return jsonErr('Bloqueado: patrón de prompt injection detectado.', 422)
        }
        if (isProactiveCondimentOfferCandidate(combinedText)) {
          return jsonErr('Bloqueado: prohibido re-introducir ofertas proactivas de condimentos extras.', 422)
        }
        const draft: LearningCandidateDraft = {
          storeId: existing.store_id,
          dedupeKey: existing.dedupe_key,
          candidateType: existing.candidate_type as LearningCandidateType,
          riskTier: existing.risk_tier as LearningRiskTier,
          status: existing.status as LearningCandidateStatus,
          titleEs: existing.title_es,
          titleEn: existing.title_en,
          proposedActionEs: existing.proposed_action_es,
          proposedActionEn: existing.proposed_action_en,
          payloadJson: {},
          evidenceSessionIds: existing.evidence_session_ids || [],
          evidenceReconciliationIds: existing.evidence_reconciliation_ids || [],
          supportCount: existing.support_count || 0,
          audioConfirmed: Boolean(existing.audio_confirmed),
          regressionStatus: existing.regression_status as LearningRegressionStatus,
          safetyNotes: existing.safety_notes,
        }
        const overrideRegressionGate = body.overrideRegressionGate === true && actor.isAdmin
        const overrideReason = String(body.overrideReason || '').trim().slice(0, 260)
        const promo = evaluateCanaryPromotion(draft, { ownerApproved: actor.isAdmin })
        if (!promo.allowed) {
          // Jamás permitir bypass de `failed` ni bypass silencioso: solo `owner_approval` con `pending` + `overrideReason` auditado
          const canAuditOverride =
            overrideRegressionGate &&
            draft.riskTier === 'owner_approval' &&
            draft.regressionStatus === 'pending' &&
            overrideReason.length >= 10
          if (!canAuditOverride) {
            return jsonErr(
              `Compuerta bloqueó promoción: ${promo.reason}. (Un override de 'pending' requiere rol admin, owner_approval y overrideReason >= 10 chars; 'failed' nunca se salta.)`,
              409
            )
          }
          auditSafetyNotes = [
            existing.safety_notes || '',
            `[OVERRIDE ${new Date().toISOString()} por ${actor.userName}]: ${overrideReason}`,
          ]
            .filter(Boolean)
            .join(' | ')
            .slice(0, 900)
        }
      }

      const nextStatus: LearningCandidateStatus =
        decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'rolled_back'
      const rollbackReason =
        decision === 'rollback'
          ? String(body.rollbackReason || 'Rollback manual por administrador').slice(0, 300)
          : null

      const { data: updated, error: updErr } = await supabaseAdmin
        .from('kore_learning_candidates')
        .update({
          status: nextStatus,
          rollback_reason: rollbackReason,
          ...(auditSafetyNotes ? { safety_notes: auditSafetyNotes } : {}),
          reviewed_by: actor.userId,
          reviewed_by_name: actor.userName,
          reviewed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select(SELECT_CANDIDATE_COLS)
        .single()

      if (updErr) return jsonErr(`Error actualizando candidato: ${updErr.message}`, 500)
      return NextResponse.json({ ok: true, candidate: updated }, { headers: NO_STORE_HEADERS })
    }

    return jsonErr("action inválida ('run_reconciliation' | 'review_candidate').", 400)
  } catch (err) {
    if (err instanceof NextResponse) return err
    console.error('[kore/reconciliation POST]', err instanceof Error ? err.message : String(err))
    return jsonErr('Error interno en conciliación Kore.', 500)
  }
}
