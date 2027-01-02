/**
 * @module services/kore-native/engine/types
 * @description Tipos compartidos y contratos del servicio nativo Windows `TEG-KoreNative v1.8.6`
 *   (cero navegador Edge: capa C# WASAPI/COM3 + cerebro TypeScript/Node.js).
 *
 * @businessRules
 * - Soporta operación Single-Lane (Torre 1 = canal L / J7) y Dual-Lane (Torre 2 = canal R / J16).
 * - Soporta 3 modos explícitos: `shadow-only` (solo escucha, 0 audio a bocina), `live` (atención real),
 *   y `replay` (banco de pruebas offline sobre audios `.wav` reales).
 * - Incluye evento explícito `PlaybackAbortedEvent` (`0x05`), magic bytes `0x54 0x47` en IPC binario,
 *   y flags de polaridad COM3 (`--invert-*`) para cero deadlocks de micrófono y fail-safe `<15 ms`.
 *
 * @dataFlow
 * - `TegKoreAudioIO.exe` <-> `AudioIoClient` <-> `KoreNativeTranscriber` <-> `KoreOrderBrain`
 *   <-> `KoreVoiceSynth` (por carril) + `KoreTabletSync`.
 */

import type { KoreOrderState, KoreOrderTotals } from '../../../lib/drive-thru-kore-order'

export const KORE_NATIVE_ENGINE_VERSION = '1.8.6'

export type PlacementIngredient =
  | 'sour_cream'
  | 'guacamole'
  | 'cheese'
  | 'rice'
  | 'beans'
  | 'meat'
  | 'chips'
  | 'onions'
  | 'cilantro'
  | 'jalapenos'
  | 'salsa_verde'
  | 'salsa_roja'
  | 'salsa'
  | 'limes'

export type NachosTopping = Exclude<PlacementIngredient, 'rice'>

export interface SessionNachosPlacement {
  allOnSide: boolean
  onSide: NachosTopping[]
}

export interface KoreOrderBrainSnapshot {
  order: KoreOrderState
  lang: KoreLang
  langLocked: boolean
  pending: PendingClarification | null
  history: TranscriptEntry[]
  ackCounter: number
  recentAcks?: string[]
  recentTails?: string[]
  lastSilentFillerHoldAtMs?: number
  sessionMeatTierByFamily: Array<['burrito' | 'quesadilla' | 'mulita', 'regular' | 'super']>
  askedDrinkPrompt: boolean
  askedDessertPrompt?: boolean
  askedCondimentsPrompt?: boolean
  offeredClosingUpsell?: boolean
  awaitingClosingUpsellReply?: boolean
  consecutiveFailureTurns: number
  lastAddedLineId: string | null
  lastAddedAtMs: number
  lastTurnAddedLineIds: string[]
  lastTurnAddedAtMs: number
  turnStartLineIds: string[]
  expectedSubOrders: 1 | 2 | 3 | 4
  activeSubOrder: 1 | 2 | 3 | 4
  activeSplitOrderIndex: 1 | 2 | 3 | 4 | null
  splitOrdersRequested: boolean
  hadCorrectionOrEditInSession: boolean
  hadConfusionOrRepeatInSession: boolean
  explicitLangLock?: boolean
  sessionErrorOrCorrectionCount?: number
  lastFailedTurnAtMs?: number
  recentPresenceReassuranceAtMs?: number
  queuedDrink?: { rawName: string; quantity: number } | null
  queuedCoffeeLineId?: string | null
  sessionNachosPlacement?: SessionNachosPlacement | null
  consecutiveNonLockedLangTurns?: number
  sessionStartedAt: string | null
}

export type KoreNativeMode = 'shadow-only' | 'live' | 'replay'
export type KoreLaneNum = 1 | 2
export type KoreLang = 'es' | 'en'

export interface KoreNativeConfig {
  mode: KoreNativeMode
  storeId: number
  storeCode: string
  lanes: KoreLaneNum[]
  ctsLanes: KoreLaneNum[]
  deviceFilter: string
  comPort: string | null
  invertCts: boolean
  invertDsr: boolean
  invertDcd: boolean
  fallbackDefaultAudio: boolean
  supabaseUrl: string
  supabaseServiceKey: string
  geminiApiKey: string
  geminiApiKeys?: string[]
  audioIoExePath: string
  clipsCacheDir: string
  officialGreetingWavPath?: string
  broadcastToTabletInShadow: boolean
  replayWavPath?: string
}

export interface SerialSignalEvent {
  comPort: string
  cts: boolean
  dsr: boolean
  dcd: boolean
  headsetTalkActive: boolean
  car1Present: boolean | null
  car2Present: boolean | null
  tsMs: number
}

export interface AudioIoStatus {
  ok: boolean
  captureOk?: boolean
  renderOk?: boolean
  stereoVerified?: boolean
  captureChannels?: number
  renderChannels?: number
  captureDevice: string
  renderDevice: string
  comPort: string
  comOpen: boolean
  lane1Rms: number
  lane2Rms: number
  playingLane1: boolean
  playingLane2: boolean
  headsetTalkActive: boolean
  car1Present: boolean | null
  car2Present: boolean | null
  uptimeSec: number
}

export interface PlaybackDoneEvent {
  lane: KoreLaneNum
  utteranceId: string
  playedMs: number
  tsMs: number
}

export interface PlaybackAbortedEvent {
  lane: KoreLaneNum
  utteranceId: string
  reason: 'cts_headset' | 'flush' | 'device_reset'
  playedMs: number
  tsMs: number
}

export interface OutOfStockItem {
  itemKey: string
  labelEs: string
  labelEn: string
}

export interface TranscriptEntry {
  id: string
  role: 'customer' | 'kore' | 'cashier' | 'system'
  text: string
  final: boolean
  at: string
  lang?: KoreLang
}

export interface PendingClarification {
  kind:
    | 'tier'
    | 'meat'
    | 'meat_and_tier'
    | 'drink_size'
    | 'drink_flavor'
    | 'tortilla'
    | 'egg_style'
    | 'salsa_color'
    | 'nachos_placement'
    | 'condiment_placement'
    | 'coffee_type_and_condiments'
    | 'coffee_type'
    | 'coffee_condiments'
    | 'high_qty'
    | 'sopes_confirm'
    | 'burrito_confirm'
    | 'breakfast_burrito'
    | 'dish_for_meat'
    | 'dish'
  rawDishName: string
  quantity: number
  lineId?: string
  replaceLineId?: string
  meat?: string
  partialSelectedMeats?: Array<{ meat: string; qty: number; explicitSku?: string }>
  drinkSize?: 'medium' | 'large'
  tier?: 'regular' | 'super'
  modifiers?: string[]
  notes?: string
  tierAskCount?: number
  confirmAfterResolve?: boolean
  askedAtMs: number
}

export interface ActiveEarExpectation {
  kind: PendingClarification['kind'] | 'close_condiments' | 'drink_or_dessert' | 'open_menu'
  rawDishName?: string
  lastKoreText?: string
  lang?: KoreLang
  afterClosingPrompt?: boolean
}

export interface TurnAcousticMetrics {
  speechPeakDbFs: number
  speechP90DbFs: number
  noiseFloorHp85DbFs: number
  snrHp85Db: number
  lane2BeepNotchedFrames: number
  /** Relación en dB entre energía pre-HPF85 y energía vocal post-HPF85 (<= 14 dB con SNR >= 22 dB indica headset interior HME). */
  lowRumbleRatioDb?: number
}

export interface SpeechUnheardEvent {
  durationMs: number
  receivedAtMs: number
  peakVoiceRms?: number
  closingState?: boolean
  expectationKind?: ActiveEarExpectation['kind'] | null
  suggestedReplyText?: string
  acoustics?: TurnAcousticMetrics
}

export interface BrainTurnResult {
  replyText: string
  clipKey?: string
  lang: KoreLang
  order: KoreOrderState
  totals: KoreOrderTotals
  toolsExecuted: string[]
  shouldCloseSession: boolean
  closeReason?: 'order_confirmed' | 'customer_cancelled'
  shouldHandoffToCashier?: boolean
  handoffReason?: string
  usedFastPath: boolean
  brainMs: number
}
