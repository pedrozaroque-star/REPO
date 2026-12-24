/**
 * @module services/kore-native/engine/tablet-sync
 * @description Sincronización en vivo 24/7 de `TEG-KoreNative v1.4` con la pantalla de cajeras
 *   (`KoreCashierFullscreenBoard`) vía Supabase Realtime Broadcast (0 escrituras en Postgres por turno)
 *   + persistencia única saneada de resumen de sesión al finalizar el auto en `public.dt_kore_sim_sessions`.
 *
 * @businessRules
 * - Usa el canal exacto `buildKoreLiveLaneChannelName(storeId, laneNum)` y payload `KoreLiveBroadcastSnapshot`
 *   de `lib/kore-live-broadcast.ts` para 100% compatibilidad sin tocar la tableta de cajeras.
 * - **Resiliencia Wi-Fi 24/7 v1.2**:
 *   1) Heartbeat con tick cada `5 s` que emite si han pasado `>= 12 s` desde el último broadcast
 *      (garantiza brecha máxima `<= 17 s < 22 s` del watchdog de `KoreCashierFullscreenBoard`).
 *   2) Reconexión exponencial (`computeKoreBroadcastReconnectDelayMs`, `1.5s..15s`) con chequeo `if (this.closed) return`
 *      tras `removeChannel`.
 *   3) Throttle `140 ms` en actualizaciones puras de `interimText`; retorno temprano antes de `computeKoreTotals` si `!enabled`.
 *   4) Comparte 1 solo `SupabaseClient` con `AbortSignal.timeout(15_000)` + `try/catch` en `saveCompletedSession`.
 *   5) Clamps estrictos CHECK en `dt_kore_sim_sessions`: `ended_at >= started_at`, `duration_sec` en `1..86400`,
 *      `avg/p95_latency_ms` en `0..120000`, `tax_rate_pct` en `0..20`, `\u0000` eliminado, `cashierIntervention` saneado.
 *
 * @dataFlow
 * - `KoreLaneRunner` -> `KoreTabletSync.publishSnapshot()` -> Supabase Realtime Broadcast `state_snapshot`
 *   -> `KoreCashierFullscreenBoard` en tableta de caja.
 */

import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import { formatCustomerStoreName } from '../../../lib/customer-store-names'
import {
  buildKoreLiveBroadcastSnapshot,
  buildKoreLiveLaneChannelName,
  computeKoreBroadcastReconnectDelayMs,
  KORE_LIVE_BROADCAST_EVENT_CONTROL,
  KORE_LIVE_BROADCAST_EVENT_DRIVER_ARRIVAL,
  KORE_LIVE_BROADCAST_EVENT_REQUEST,
  KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
  type KoreDriverArrivalBroadcastPayload,
  type KoreLiveBroadcastPhase,
  type KoreLiveBroadcastSnapshot,
  type KoreLiveControlPayload,
} from '../../../lib/kore-live-broadcast'
import {
  computeKoreTotals,
  sanitizeKoreCashierIntervention,
  type KoreCashierInterventionMeta,
  type KoreOrderState,
} from '../../../lib/drive-thru-kore-order'
import { KORE_NATIVE_ENGINE_VERSION, type KoreLaneNum, type KoreLang, type TranscriptEntry } from './types'

const INTERIM_THROTTLE_MS = 140
const HEARTBEAT_TICK_MS = 5_000
const HEARTBEAT_MAX_SILENCE_MS = 12_000 // Garantiza brecha <= 17 s (< 22 s watchdog de la tableta)
const MAX_DURATION_SEC = 86_400
const MAX_LATENCY_MS = 120_000
const MAX_BARGE_IN_COUNT = 1_000
const MAX_TAX_RATE_PCT = 20
const MAX_TRANSCRIPT_TURNS = 400
const MAX_TURN_CHARS = 2_000

const VALID_TRANSCRIPT_ROLES = new Set(['customer', 'kore', 'cashier', 'system', 'tool'])

export interface KoreTabletSyncOptions {
  supabaseUrl: string
  supabaseServiceKey: string
  supabaseClient?: SupabaseClient
  storeId: number
  storeName: string
  customerStoreName?: string | null
  laneNum: KoreLaneNum
  taxRatePct: number
  taxIsEstimate: boolean
  enabled: boolean
  onRemoteControl?: (payload: KoreLiveControlPayload) => void
  onLog?: (msg: string) => void
}

export interface SaveCompletedSessionParams {
  storeId: number
  laneNum: KoreLaneNum
  taxRatePct: number
  taxIsEstimate: boolean
  modelTag: string
  outcome: 'confirmed' | 'abandoned' | 'cancelled'
  lang: KoreLang
  startedAtIso: string
  endedAtIso: string
  order: KoreOrderState
  transcript: readonly TranscriptEntry[]
  avgLatencyMs: number | null
  p95LatencyMs: number | null
  bargeInCount?: number
  cashierIntervention?: KoreCashierInterventionMeta | null
  autoConfirmedOnDeparture?: boolean
  shadowOnly: boolean
}

function clampOptionalInt(val: number | null | undefined, min: number, max: number): number | null {
  if (val === null || val === undefined || !Number.isFinite(val)) return null
  const rounded = Math.round(val)
  if (rounded < min) return null
  return Math.min(max, rounded)
}

export function createTimeoutSupabaseClient(url: string, serviceKey: string, timeoutMs = 15_000): SupabaseClient {
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) => {
        const signal = init?.signal
          ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs)
        return fetch(input, { ...init, signal })
      },
    },
  })
}

/**
 * Construye y sanea el payload exacto para `INSERT INTO public.dt_kore_sim_sessions`,
 * garantizando cumplimiento estricto de todos los CHECK constraints de PostgreSQL.
 */
export function buildSanitizedCompletedSessionPayload(params: SaveCompletedSessionParams): Record<string, unknown> {
  const safeTaxRatePct = Number.isFinite(params.taxRatePct)
    ? Math.max(0, Math.min(MAX_TAX_RATE_PCT, params.taxRatePct))
    : 0
  const rawStartMs = Date.parse(params.startedAtIso)
  const rawEndMs = Date.parse(params.endedAtIso)
  const safeStartMs = Number.isFinite(rawStartMs) ? rawStartMs : Date.now()
  const safeEndMs = Number.isFinite(rawEndMs) ? Math.max(safeStartMs, rawEndMs) : safeStartMs
  const totals = computeKoreTotals(params.order, safeTaxRatePct, {
    applyTacoTuesday: true,
    now: new Date(safeStartMs),
  })

  const rawDurationSec = Math.round((safeEndMs - safeStartMs) / 1000)
  const durationSec = Math.max(1, Math.min(MAX_DURATION_SEC, rawDurationSec))

  const avgLatencyMs = clampOptionalInt(params.avgLatencyMs, 0, MAX_LATENCY_MS)
  const p95LatencyMs = clampOptionalInt(params.p95LatencyMs, 0, MAX_LATENCY_MS)
  const bargeInCount = clampOptionalInt(params.bargeInCount ?? 0, 0, MAX_BARGE_IN_COUNT) ?? 0

  const isDriverPickup = params.order.sessionKind === 'driver_pickup'
  const itemCount = isDriverPickup
    ? params.order.driverPickup?.orders.length || 0
    : params.order.lines.reduce((acc, l) => acc + Math.max(1, l.quantity), 0)

  const sanitizedTranscript = params.transcript
    .slice(-MAX_TRANSCRIPT_TURNS)
    .map((t) => {
      const cleanText = String(t.text ?? '')
        .replace(/\u0000/g, '')
        .trim()
        .slice(0, MAX_TURN_CHARS)
      const role: string = VALID_TRANSCRIPT_ROLES.has(t.role) ? t.role : 'system'
      return cleanText
        ? {
            at: t.at && Number.isFinite(Date.parse(t.at)) ? new Date(t.at).toISOString() : new Date(safeStartMs).toISOString(),
            role,
            text: cleanText,
          }
        : null
    })
    .filter((entry): entry is { at: string; role: string; text: string } => entry !== null)

  const sanitizedCashier = sanitizeKoreCashierIntervention(
    params.cashierIntervention ?? params.order.cashierIntervention
  )

  return {
    store_id: params.storeId,
    lang: params.lang === 'en' ? 'en' : 'es',
    model: String(params.modelTag || 'kore-native-v1.4').replace(/\u0000/g, '').slice(0, 64),
    outcome: params.outcome,
    started_at: new Date(safeStartMs).toISOString(),
    ended_at: new Date(safeEndMs).toISOString(),
    duration_sec: durationSec,
    item_count: Math.max(0, Math.round(itemCount)),
    subtotal_cents: Math.max(0, Math.round(totals.subtotalCents)),
    tax_cents: Math.max(0, Math.round(totals.taxCents)),
    total_cents: Math.max(0, Math.round(totals.subtotalCents) + Math.round(totals.taxCents)),
    tax_rate_pct: safeTaxRatePct,
    tax_is_estimate: Boolean(params.taxIsEstimate),
    avg_latency_ms: avgLatencyMs,
    p95_latency_ms: p95LatencyMs,
    barge_in_count: bargeInCount,
    session_kind: isDriverPickup ? 'driver_pickup' : 'customer_order',
    created_by_name: (params.shadowOnly
      ? `Kore Native Shadow (Carril ${params.laneNum})`
      : `Kore Native Windows (Carril ${params.laneNum})`
    ).slice(0, 120),
    order_json: {
      ...params.order,
      lane: params.laneNum,
      ...(sanitizedCashier ? { cashierIntervention: sanitizedCashier } : {}),
      ...(params.autoConfirmedOnDeparture ? { autoConfirmedOnDeparture: true } : {}),
      nativeEngine: true,
      engineVersion: KORE_NATIVE_ENGINE_VERSION,
      ...(totals.discountCents ? { discountCents: totals.discountCents, promoApplied: 'Taco Tuesday' } : {}),
      shadowMode: params.shadowOnly,
    },
    transcript: sanitizedTranscript,
  }
}

export class KoreTabletSync {
  private readonly supabase: SupabaseClient
  private readonly customerStoreName: string
  private channel: RealtimeChannel | null = null
  private channelSubscribed = false
  private closed = false
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private throttleTimer: ReturnType<typeof setTimeout> | null = null
  private lastBroadcastAtMs = 0
  private lastStateSignature = ''
  private lastDriverArrivalSignature = ''
  private lastSnapshot: KoreLiveBroadcastSnapshot | null = null
  private resetKey: number = Date.now()

  constructor(private readonly opts: KoreTabletSyncOptions) {
    this.supabase =
      opts.supabaseClient ?? createTimeoutSupabaseClient(opts.supabaseUrl, opts.supabaseServiceKey, 15_000)
    this.customerStoreName =
      opts.customerStoreName?.trim() ||
      formatCustomerStoreName({ id: opts.storeId, name: opts.storeName }, 'es') ||
      opts.storeName
  }

  public getResetKey(): number {
    return this.resetKey
  }

  public getCustomerStoreName(): string {
    return this.customerStoreName
  }

  public async connect(): Promise<void> {
    this.closed = false
    if (!this.opts.enabled) return
    await this.subscribeChannel()
    if (!this.closed) this.startHeartbeat()
  }

  private async subscribeChannel(): Promise<void> {
    if (this.closed || !this.opts.enabled) return
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.channel) {
      const prev = this.channel
      this.channel = null
      this.channelSubscribed = false
      try {
        await this.supabase.removeChannel(prev)
      } catch {
        // noop
      }
      // Si se cerró mientras esperaba removeChannel, no crear un canal huérfano
      if (this.closed) return
    }

    const channelName = buildKoreLiveLaneChannelName(this.opts.storeId, this.opts.laneNum)
    const ch = this.supabase.channel(channelName, {
      config: { broadcast: { self: false } },
    })

    ch.on('broadcast', { event: KORE_LIVE_BROADCAST_EVENT_REQUEST }, () => {
      if (this.lastSnapshot && this.channelSubscribed && this.channel === ch) {
        this.sendImmediate(ch, { ...this.lastSnapshot, emittedAtMs: Date.now() })
      }
    })

    ch.on('broadcast', { event: KORE_LIVE_BROADCAST_EVENT_CONTROL }, (envelope: { payload?: unknown }) => {
      const raw = envelope?.payload as Partial<KoreLiveControlPayload> | undefined
      if (!raw || typeof raw.action !== 'string') return
      if (raw.storeId !== undefined && Number(raw.storeId) !== this.opts.storeId) return
      if (raw.laneNum !== undefined && Number(raw.laneNum) !== this.opts.laneNum) return
      const action = raw.action
      if (
        action === 'start' ||
        action === 'stop' ||
        action === 'takeover' ||
        action === 'release_takeover' ||
        action === 'set_live' ||
        action === 'set_shadow'
      ) {
        this.opts.onLog?.(`[TabletSync L${this.opts.laneNum}] Received remote_control action='${action}'`)
        this.opts.onRemoteControl?.({
          action,
          storeId: this.opts.storeId,
          laneNum: this.opts.laneNum,
          requestedAtMs: typeof raw.requestedAtMs === 'number' ? raw.requestedAtMs : Date.now(),
        })
      }
    })

    this.channel = ch

    await new Promise<void>((resolve) => {
      let settled = false
      const settle = () => {
        if (!settled) {
          settled = true
          resolve()
        }
      }
      const initTimeout = setTimeout(() => {
        if (!settled) {
          this.opts.onLog?.(`[TabletSync L${this.opts.laneNum}] Initial subscribe timeout -> background reconnect`)
          this.scheduleReconnect()
          settle()
        }
      }, 5_000)

      ch.subscribe((status, err) => {
        if (this.closed || this.channel !== ch) {
          clearTimeout(initTimeout)
          settle()
          return
        }
        if (status === 'SUBSCRIBED') {
          clearTimeout(initTimeout)
          this.channelSubscribed = true
          this.reconnectAttempt = 0
          this.opts.onLog?.(`[TabletSync L${this.opts.laneNum}] Subscribed to Realtime channel '${channelName}'`)
          if (this.lastSnapshot) {
            this.sendImmediate(ch, { ...this.lastSnapshot, emittedAtMs: Date.now() })
          }
          settle()
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          clearTimeout(initTimeout)
          this.channelSubscribed = false
          const errDetail = err instanceof Error ? err.message : err ? String(err) : ''
          this.opts.onLog?.(
            `[TabletSync L${this.opts.laneNum}] Channel status=${status}${errDetail ? ` (${errDetail})` : ''} on '${channelName}' -> scheduling reconnect`
          )
          this.scheduleReconnect()
          settle()
        }
      })
    })
  }

  private scheduleReconnect(): void {
    if (this.closed || !this.opts.enabled || this.reconnectTimer) return
    const delayMs = computeKoreBroadcastReconnectDelayMs(this.reconnectAttempt++)
    this.opts.onLog?.(`[TabletSync L${this.opts.laneNum}] Reconnecting Realtime in ${delayMs}ms (attempt=${this.reconnectAttempt})`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.closed) void this.subscribeChannel()
    }, delayMs)
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    // Tick cada 5 s: si pasaron >= 12 s sin emitir, envía latido -> brecha máxima garantizada <= 17 s (< 22 s watchdog)
    this.heartbeatTimer = setInterval(() => {
      if (this.closed || !this.opts.enabled || !this.channelSubscribed || !this.channel || !this.lastSnapshot) return
      if (Date.now() - this.lastBroadcastAtMs < HEARTBEAT_MAX_SILENCE_MS) return
      this.sendImmediate(this.channel, { ...this.lastSnapshot, emittedAtMs: Date.now() })
    }, HEARTBEAT_TICK_MS)
  }

  private sendImmediate(ch: RealtimeChannel, payload: KoreLiveBroadcastSnapshot): void {
    this.lastBroadcastAtMs = Date.now()
    void ch
      .send({
        type: 'broadcast',
        event: KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
        payload,
      })
      .catch(() => {
        // El callback de canal gestionará cualquier desconexión
      })
  }

  public bumpResetKey(): number {
    this.resetKey = Math.max(this.resetKey + 1, Date.now())
    return this.resetKey
  }

  public publishSnapshot(params: {
    phase: KoreLiveBroadcastPhase
    order: KoreOrderState
    transcript: readonly TranscriptEntry[]
    interimText: string
    vehiclePresent: boolean | null
    koreSpeaking: boolean
    cashierTakeoverActive: boolean
    nativeMode?: 'live' | 'shadow-only'
    elapsedSec: number
    sessionStartedMs?: number
  }): void {
    // Retorno temprano ANTES de computeKoreTotals cuando Broadcast está deshabilitado
    if (!this.opts.enabled) return

    const totalsNow =
      typeof params.sessionStartedMs === 'number' && Number.isFinite(params.sessionStartedMs) && params.sessionStartedMs > 0
        ? new Date(params.sessionStartedMs)
        : undefined
    const totals = computeKoreTotals(params.order, this.opts.taxRatePct, {
      applyTacoTuesday: true,
      ...(totalsNow ? { now: totalsNow } : {}),
    })
    const snapshot: KoreLiveBroadcastSnapshot = {
      ...buildKoreLiveBroadcastSnapshot({
        storeId: this.opts.storeId,
        storeName: this.opts.storeName,
        customerStoreName: this.customerStoreName,
        laneNum: this.opts.laneNum,
        phase: params.phase,
        order: params.order,
        totals,
        taxRatePct: this.opts.taxRatePct,
        taxIsEstimate: this.opts.taxIsEstimate,
        transcript: params.transcript,
        interimText: params.interimText,
        vehiclePresent: params.vehiclePresent,
        koreSpeaking: params.koreSpeaking,
        cashierTakeoverActive: params.cashierTakeoverActive,
        elapsedSec: params.elapsedSec,
        resetKey: this.resetKey,
      }),
      ...(params.nativeMode ? { nativeMode: params.nativeMode } : {}),
    }
    this.lastSnapshot = snapshot
    if (!this.channel || !this.channelSubscribed) return

    const stateSig = `${params.phase}|${params.order.version ?? 0}|${params.order.status}|${params.order.expectedSubOrders ?? 1}|${params.order.activeSubOrder ?? 1}|${params.order.lines.length}|${params.transcript.length}|${params.vehiclePresent}|${params.koreSpeaking}|${params.cashierTakeoverActive}|${params.nativeMode ?? ''}|${this.resetKey}`
    const isInterimOnlyUpdate = stateSig === this.lastStateSignature
    this.lastStateSignature = stateSig

    // Aviso instantáneo (<150 ms, 0 escrituras en Postgres) hacia la tableta de Delivery Armor cuando un repartidor llega al Drive-Thru
    const dp = params.order.sessionKind === 'driver_pickup' ? params.order.driverPickup : null
    if (dp && Array.isArray(dp.orders) && dp.orders.length > 0 && params.phase !== 'idle') {
      const orderSigPart = dp.orders
        .map((o) => `${String(o.customerName || '').trim().toLowerCase()}#${String(o.orderCode || '').trim().toLowerCase()}`)
        .sort()
        .join('|')
      const confirmedFlag = params.order.status === 'confirmed'
      const driverSig = `${this.resetKey}|${dp.platform}|${confirmedFlag ? 'C' : 'B'}|${orderSigPart}`
      if (driverSig !== this.lastDriverArrivalSignature) {
        this.lastDriverArrivalSignature = driverSig
        const alertPayload: KoreDriverArrivalBroadcastPayload = {
          v: 1,
          alertId: `${this.opts.storeId}:${this.opts.laneNum}:${this.resetKey}:${dp.platform}:${orderSigPart}`,
          storeId: this.opts.storeId,
          laneNum: this.opts.laneNum,
          platform: dp.platform,
          orders: dp.orders.map((o) => ({
            customerName: o.customerName,
            ...(o.orderCode ? { orderCode: o.orderCode } : {}),
            ...(o.lookupStatus ? { lookupStatus: o.lookupStatus } : {}),
            ...(o.matchedDisplayNumber !== undefined ? { matchedDisplayNumber: o.matchedDisplayNumber } : {}),
            ...(o.matchedShortKey !== undefined ? { matchedShortKey: o.matchedShortKey } : {}),
            ...(o.itemsCount !== undefined ? { itemsCount: o.itemsCount } : {}),
            ...(o.packedAndSealed !== undefined ? { packedAndSealed: o.packedAndSealed } : {}),
          })),
          windowNumber: 2,
          confirmed: confirmedFlag,
          emittedAtMs: Date.now(),
        }
        void this.channel
          .send({
            type: 'broadcast',
            event: KORE_LIVE_BROADCAST_EVENT_DRIVER_ARRIVAL,
            payload: alertPayload,
          })
          .catch(() => {
            // El callback de canal gestionará cualquier desconexión
          })
        this.opts.onLog?.(
          `[TabletSync L${this.opts.laneNum}] Sent driver_pickup_arrival -> ${dp.platform} (${dp.orders.map((o) => o.customerName).join(', ')})`
        )
      }
    } else if (params.phase === 'idle' || params.order.sessionKind !== 'driver_pickup') {
      this.lastDriverArrivalSignature = ''
    }

    if (!isInterimOnlyUpdate || Date.now() - this.lastBroadcastAtMs >= INTERIM_THROTTLE_MS) {
      if (this.throttleTimer) {
        clearTimeout(this.throttleTimer)
        this.throttleTimer = null
      }
      this.sendImmediate(this.channel, snapshot)
      return
    }

    if (!this.throttleTimer) {
      this.throttleTimer = setTimeout(() => {
        this.throttleTimer = null
        if (this.channel && this.channelSubscribed && this.lastSnapshot) {
          this.sendImmediate(this.channel, { ...this.lastSnapshot, emittedAtMs: Date.now() })
        }
      }, INTERIM_THROTTLE_MS)
    }
  }

  /** Persiste 1 sola fila resumen saneada en `public.dt_kore_sim_sessions` (protegido con timeout 15 s y try/catch). */
  public async saveCompletedSession(params: {
    modelTag: string
    outcome: 'confirmed' | 'abandoned' | 'cancelled'
    lang: KoreLang
    startedAtIso: string
    endedAtIso: string
    order: KoreOrderState
    transcript: readonly TranscriptEntry[]
    avgLatencyMs: number | null
    p95LatencyMs: number | null
    bargeInCount?: number
    cashierIntervention?: KoreCashierInterventionMeta | null
    autoConfirmedOnDeparture?: boolean
    shadowOnly: boolean
  }): Promise<string | null> {
    const payload = buildSanitizedCompletedSessionPayload({
      storeId: this.opts.storeId,
      laneNum: this.opts.laneNum,
      taxRatePct: this.opts.taxRatePct,
      taxIsEstimate: this.opts.taxIsEstimate,
      ...params,
    })

    try {
      const { data, error } = await this.supabase
        .from('dt_kore_sim_sessions')
        .insert(payload)
        .select('id')
        .single()

      if (error) {
        this.opts.onLog?.(`[TabletSync L${this.opts.laneNum}] Failed saving session: ${error.message}`)
        return null
      }
      return data?.id ? String(data.id) : null
    } catch (e: unknown) {
      this.opts.onLog?.(
        `[TabletSync L${this.opts.laneNum}] Exception saving session (non-fatal): ${e instanceof Error ? e.message : String(e)}`
      )
      return null
    }
  }

  public async close(): Promise<void> {
    this.closed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer)
      this.throttleTimer = null
    }
    if (this.channel) {
      const ch = this.channel
      this.channel = null
      this.channelSubscribed = false
      try {
        await this.supabase.removeChannel(ch)
      } catch {
        // noop
      }
    }
  }
}
