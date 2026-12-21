/**
 * @module services/kore-native/engine/tablet-sync
 * @description Sincronización en vivo 24/7 de `TEG-KoreNative v1.1` con la pantalla de cajeras
 *   (`KoreCashierFullscreenBoard`) vía Supabase Realtime Broadcast (0 escrituras en Postgres por turno)
 *   + persistencia única saneada de resumen de sesión al finalizar el auto en `public.dt_kore_sim_sessions`.
 *
 * @businessRules
 * - Usa el canal exacto `buildKoreLiveLaneChannelName(storeId, laneNum)` y payload `KoreLiveBroadcastSnapshot`
 *   de `lib/kore-live-broadcast.ts` para 100% compatibilidad sin tocar la tableta de cajeras.
 * - **Resiliencia Wi-Fi 24/7**:
 *   1) Reconexión exponencial (`computeKoreBroadcastReconnectDelayMs`, `1.5s..15s`) ante `CHANNEL_ERROR`/`CLOSED`/`TIMED_OUT`.
 *   2) Heartbeat pasivo cada `15 s` para mantener vivo el watchdog de `22 s` en `KoreCashierFullscreenBoard`.
 *   3) Throttle `140 ms` en actualizaciones puras de `interimText` (evita tormentas de 25 msg/s).
 *   4) `resetKey` inicial basado en `Date.now()` (jamás `1`), evitando colisiones de palomitas (`checkedLineIds`) tras reinicios.
 *   5) Suscripción a `remote_control` (`start`/`stop`/`takeover`/`release_takeover`) desde la tableta.
 *   6) Nombre cliente oficial de sucursal (`formatCustomerStoreName`, ej. `Los Ángeles (Central y Washington)`).
 * - **Protección `ci_small` y Constraints CHECK**: jamás escribe en Postgres por cada palabra; únicamente 1 `INSERT`
 *   al terminar el carro con clamps estrictos (`duration_sec` en `1..86400`, `avg/p95_latency_ms` en `0..120000`,
 *   `ended_at >= started_at`, `\u0000` eliminado de `transcript`, `order_json.cashierIntervention` saneado).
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
  KORE_LIVE_BROADCAST_EVENT_REQUEST,
  KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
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
import type { KoreLaneNum, KoreLang, TranscriptEntry } from './types'

const INTERIM_THROTTLE_MS = 140
const HEARTBEAT_INTERVAL_MS = 15_000
const MAX_DURATION_SEC = 86_400
const MAX_LATENCY_MS = 120_000
const MAX_BARGE_IN_COUNT = 1_000
const MAX_TRANSCRIPT_TURNS = 400
const MAX_TURN_CHARS = 2_000

const VALID_TRANSCRIPT_ROLES = new Set(['customer', 'kore', 'cashier', 'system', 'tool'])

export interface KoreTabletSyncOptions {
  supabaseUrl: string
  supabaseServiceKey: string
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
  shadowOnly: boolean
}

function clampOptionalInt(val: number | null | undefined, min: number, max: number): number | null {
  if (val === null || val === undefined || !Number.isFinite(val)) return null
  const rounded = Math.round(val)
  if (rounded < min) return null
  return Math.min(max, rounded)
}

/**
 * Construye y sanea el payload exacto para `INSERT INTO public.dt_kore_sim_sessions`,
 * garantizando cumplimiento estricto de todos los CHECK constraints de PostgreSQL.
 * Exportado como función pura para verificación directa en pruebas automatizadas.
 */
export function buildSanitizedCompletedSessionPayload(params: SaveCompletedSessionParams): Record<string, unknown> {
  const totals = computeKoreTotals(params.order, params.taxRatePct)
  const rawStartMs = Date.parse(params.startedAtIso)
  const rawEndMs = Date.parse(params.endedAtIso)
  const safeStartMs = Number.isFinite(rawStartMs) ? rawStartMs : Date.now()
  // Garantizar ended_at >= started_at (protege contra saltos de reloj NTP)
  const safeEndMs = Number.isFinite(rawEndMs) ? Math.max(safeStartMs, rawEndMs) : safeStartMs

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
    model: String(params.modelTag || 'kore-native-v1.1').replace(/\u0000/g, '').slice(0, 64),
    outcome: params.outcome,
    started_at: new Date(safeStartMs).toISOString(),
    ended_at: new Date(safeEndMs).toISOString(),
    duration_sec: durationSec,
    item_count: Math.max(0, Math.round(itemCount)),
    subtotal_cents: Math.max(0, Math.round(totals.subtotalCents)),
    tax_cents: Math.max(0, Math.round(totals.taxCents)),
    total_cents: Math.max(0, Math.round(totals.subtotalCents) + Math.round(totals.taxCents)),
    tax_rate_pct: Number.isFinite(params.taxRatePct) ? params.taxRatePct : 0,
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
      nativeEngine: true,
      engineVersion: '1.1',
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
  private lastSnapshot: KoreLiveBroadcastSnapshot | null = null
  // Único por arranque para evitar colisión de palomitas (`checkedLineIds`) en la tableta tras reinicios del Mini PC
  private resetKey: number = Date.now()

  constructor(private readonly opts: KoreTabletSyncOptions) {
    this.supabase = createClient(opts.supabaseUrl, opts.supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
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
    this.startHeartbeat()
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
      if (action === 'start' || action === 'stop' || action === 'takeover' || action === 'release_takeover') {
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
      // Nunca bloquear el arranque más de 5 s si no hay Wi-Fi momentáneo
      const initTimeout = setTimeout(() => {
        if (!settled) {
          this.opts.onLog?.(`[TabletSync L${this.opts.laneNum}] Initial subscribe timeout -> background reconnect`)
          this.scheduleReconnect()
          settle()
        }
      }, 5_000)

      ch.subscribe((status) => {
        if (this.channel !== ch) {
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
          this.opts.onLog?.(`[TabletSync L${this.opts.laneNum}] Channel status=${status} on '${channelName}' -> scheduling reconnect`)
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
      void this.subscribeChannel()
    }, delayMs)
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = setInterval(() => {
      if (this.closed || !this.opts.enabled || !this.channelSubscribed || !this.channel || !this.lastSnapshot) return
      if (Date.now() - this.lastBroadcastAtMs < HEARTBEAT_INTERVAL_MS - 1_000) return
      this.sendImmediate(this.channel, { ...this.lastSnapshot, emittedAtMs: Date.now() })
    }, HEARTBEAT_INTERVAL_MS)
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
    elapsedSec: number
  }): void {
    const totals = computeKoreTotals(params.order, this.opts.taxRatePct)
    const snapshot = buildKoreLiveBroadcastSnapshot({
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
    })
    this.lastSnapshot = snapshot
    if (!this.opts.enabled || !this.channel || !this.channelSubscribed) return

    // Firma estructural sin `interimText` ni `elapsedSec`: si cambió algo relevante, enviar en 0 ms;
    // si solo cambió `interimText`, aplicar throttle de 140 ms para evitar tormentas de 25 msg/s.
    const stateSig = `${params.phase}|${params.order.version ?? 0}|${params.order.status}|${params.order.lines.length}|${params.transcript.length}|${params.vehiclePresent}|${params.koreSpeaking}|${params.cashierTakeoverActive}|${this.resetKey}`
    const isInterimOnlyUpdate = stateSig === this.lastStateSignature
    this.lastStateSignature = stateSig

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

  /** Persiste 1 sola fila resumen saneada en `public.dt_kore_sim_sessions` al finalizar un auto. */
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
    shadowOnly: boolean
  }): Promise<string | null> {
    const payload = buildSanitizedCompletedSessionPayload({
      storeId: this.opts.storeId,
      laneNum: this.opts.laneNum,
      taxRatePct: this.opts.taxRatePct,
      taxIsEstimate: this.opts.taxIsEstimate,
      ...params,
    })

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
