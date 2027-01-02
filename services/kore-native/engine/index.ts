/**
 * @module services/kore-native/engine/index
 * @description Orquestador principal 24/7 de **TEG-KoreNative v1.7.0** (Servicio Nativo de Windows sin navegador Edge).
 *   Integra:
 *   - `TegKoreAudioIO.exe` (C# `.NET 8` WASAPI `WaveFormatExtensible` + `NAudio.Dsp.WdlResampler` FeedMode + COM3 HME J1)
 *   - `KoreNativeTranscriber` (`gemini-transcribe-live-1` + vocabulario cerrado `100/100` + VAD piso adaptativo + `isSpeechActiveRecently`)
 *   - `KoreOrderBrain` (Fast-Path determinista 0 ms + Opción 2 Regular/Super híbrido + `recipeMeta` + `dt_kore_learning_items` + `gemini-3.5-flash-lite` + `lib/drive-thru-kore-order.ts`)
 *   - `KoreVoiceSynth` **por carril** (`0 ms` clips `kore38b_*.pcm24k` + caché persistente NVMe `kore38b_dyn_` + streaming SSE verbatim `gemini-3.8-flash-tts` con compuerta femenina YIN)
 *   - `KoreTabletSync` (Espejo en vivo con reconexión exponencial, heartbeat 5s/12s, throttle 140ms, remote_control y clamps DB)
 *
 * @businessRules
 * - Enclavamiento `carTakeoverLatchedUntilDeparture`: al primer `CTS=true` (con `sessionActive=true`), `takeover` remoto o `shouldHandoffToCashier`, silencia a Kore **por todo el resto del carro** hasta `onCarDeparted()`/`onCarArrived()` o `release_takeover` explícito (soltar `A1 Talk` para escuchar al cliente JAMÁS deja hablar encima a Kore).
 * - Anti-colisión 2 TTS (#727) + guardia VAD `isSpeechActiveRecently(2_500)` en nudge de silencio `28 s` (#728) + watchdog dinámico de habla `18–35 s`.
 * - Blindaje defensa-con-defensa en `orderConfirmedAwaitingDeparture` (`v1.6.0`): `NEXT_SUBORDER_RE` `<= 35 s` reabre para avanzar sub-orden;
 *   intención explícita de agregar/editar `<= 20 s` reabre Auto 1; `> 18 s` + saludo de Auto 2 sin conector de edición sella Auto 1
 *   (`confirmed`), limpia sesión y abre Auto 2 con ese turno; cortesías/plática de pasajeros se ignoran en silencio.
 * - Nota de despliegue Windows: el rótulo heredado `"Starting TEG-KoreNative v1.2"` del launcher vive en
 *   `services/kore-native/install-windows-service.ps1:187` (fuera del bundle JS).
 * - `StoreHoursHolidayGate`: consulta `stores` y `phone_special_hours` (más festivos perpetuos `lib/holidays.ts`)
 *   cada 30 min y bloquea saludo/toma de órdenes si la sucursal está cerrada (salvo `--ignore-store-hours` o `KORE_IGNORE_STORE_HOURS=1`).
 * - Tope `MAX_CART_IDLE_DEFERRALS = 3` en `armCartIdleNudge` (evita bucle infinito por ruido de fondo).
 * - Carga `.env` vía `./env` ANTES de evaluar cualquier import de `lib/drive-thru-kore` o `lib/supabase`.
 * - Comparte **1 solo `SupabaseClient`** (con `AbortSignal.timeout(15s)`) entre cerebro, voz y tableta.
 * - Pre-genera `utteranceId` ANTES de `markSpeakingStarted(utteranceId)` (elimina ventana `activeUtteranceId === null`
 *   y auto-eco en el saludo cuando llega un `PLAYBACK_ABORTED` rezagado del `flushOut` inicial).
 * - Serializa saludo y turnos en `processingQueue`, valida `!isCashierTakeoverActive()` antes de `finalizeSession()`,
 *   cancela `pendingClose` en `CTS`/nuevo turno, filtra drive-bys vacíos (sin habla cliente/cajera ni orden), protege
 *   `remote_control 'start'` frente a `car1Present=false` de COM3 y garantiza `shutdown()` idempotente con timeout 5 s.
 *
 * @dataFlow
 * - Arranque: `node --env-file=.env --dns-result-order=ipv4first kore-native.bundle.cjs [--shadow-only | --live | --replay path.wav]`
 *
 * @notes
 * - `v1.7.0` (`§B.1–§B.6`):
 *   * Cero ventana sorda Pre-TTFA (`onBeforeFirstAudioChunk` en los 9 sitios `voice.speak`) y commit de `{ role: 'kore' }` en historial **SOLO** cuando `emittedAudio === true` (o `shadow-only`), con rollback `hydrateSnapshot(preTurnSnap)` + `pendingCoalescePrefix` si el carrito no mutó o eliminación del turno `kore` mudo si el carrito sí mutó.
 *   * `shouldAskCustomerToPullCloserToScreen` estricto (`speechP90DbFs < -36 && snrHp85Db < 11 && speechPeakDbFs < -22`, máx. `1×` por auto; auto-handoff al 2.º `<11 dB`), diferimiento de saludo `+1,200 ms` hasta `2×` ante `interimText` transitorio, y guardia `< 3.5 s` contra rebote de lazo inductivo `DSR` a media orden activa.
 *   * Contestador cortés de tienda cerrada / festivos (`evaluateDriveThruClosedHoursResponder`: `> 15 min` post-cierre y `> 5 min` pre-apertura en `America/Los_Angeles`, incluyendo 31 dic `4:00 PM`, 1 ene `11:00 AM` y 25 dic cerrado).
 *   - `v1.7.2` (`2026-12-31`, incidentes en vivo `b3ce4664` / `a890d95d` / `6ff09450`): agrega `manualStartIdleTimer`
 *     (`MANUAL_START_MAX_SILENCE_MS = 65_000` / `MANUAL_START_EMPTY_IDLE_MS = 25_000`) para auto-cerrar cualquier
 *     sesión disparada por `remote_control action='start'` con carril vacío si nadie habla, evitando mezclar autos.
 *   * Rotación automática a Auto 2 en `DSR` continuo (`>= 8.5 s` saludo+orden nueva, `> 15 s` cualquier apertura de orden o `> 22 s` silencio post-takeover), reapertura inmediata en `"¡Disculpe!"` / `"No! The order is wrong!"` / `"Can you NOT put..."`, y *hard-latch* inmediato de intervención verbal de cajera antes de `stripRecentKoreSelfEchoFromTranscript` sin bloqueo de `1.8 s` y sin `autoConfirmedOnDeparture` en carritos parciales.
 *   - `v1.7.5` (`2026-12-31`, Auditoría Forense 26 WAVs Tarde `#6 LA Central` `13:59–16:00 PT`): (1) `stripRecentKoreSelfEchoFromTranscript` protege elecciones multi-palabra válidas del cliente (`"On the side"`, `"Con crema y azúcar"`, opción B disyuntiva no-meta tras `"o"`/`"or"`); (2) `shouldReopenConfirmedOrder` ignora verificaciones sin saludo/verbo sobre el propio carrito confirmado de Auto 1 (`154132` `"Two Super Nachos two of them."`, cero Auto 2 fantasma); (3) re-contacto suave a `3.8 s` tras `hold:open_filler_breath` en carrito vacío (`150140`, cero `22 s` de aire muerto); (4) `recordDeferredUnspokenTurnState` preserva verbalización de ítems diferidos (`141602`).
 */

import './env'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { formatCustomerStoreName } from '../../../lib/customer-store-names'
import { detectKoreCashierVerbalTakeoverCue, type KoreCashierInterventionMeta } from '../../../lib/drive-thru-kore-order'
import type { KoreLiveControlPayload } from '../../../lib/kore-live-broadcast'
import {
  evaluateStoreSleepWakeStatus,
  parseHhMmToMinutes,
  type SpecialHourOverrideRow,
  type StoreSleepWakeEvaluation,
} from '../../../lib/store-hours-schedule'
import {
  matchUnavailableNonMenuFast,
  PULL_CLOSER_SCREEN_EN,
  PULL_CLOSER_SCREEN_ES,
  REPEAT_NOISE_REPLY_EN,
  REPEAT_NOISE_REPLY_ES,
} from './asr-normalizer'
import { AudioIoClient } from './audio-io-client'
import { BargeInDetector, type KoreBargeInMode } from './barge-in-detector'
import { ensureKoreNativeEnvLoaded } from './env'
import { stripDrinkSizeWords } from './modifier-extractor'
import { KoreOrderBrain } from './order-brain'
import { NEXT_SUBORDER_RE } from './sub-order-state'
import { createTimeoutSupabaseClient, KoreTabletSync } from './tablet-sync'
import { resolveDefaultMenuCachePath } from './menu-disk-cache'
import { CLOSING_FOLLOWUP_PROMPT_RE, detectCustomerTurnLang, isClosingTurnExpectation } from './contextual-ear'
import { isSpanishFeminineDish, isSpanishFeminineDrink } from './spoken-formatter'
import { KoreNativeTranscriber } from './transcriber'
import {
  KORE_NATIVE_ENGINE_VERSION,
  type KoreLaneNum,
  type KoreNativeConfig,
  type KoreNativeMode,
  type PlaybackAbortedEvent,
  type PlaybackDoneEvent,
  type SerialSignalEvent,
  type SpeechUnheardEvent,
} from './types'
import { buildTacosGavilanCustomVocabulary } from './vocab'
import {
  DEFAULT_KORE_SPEECH_RATE,
  KoreVoiceSynth,
  MAX_KORE_SPEECH_RATE,
  MIN_KORE_SPEECH_RATE,
} from './voice-synth'

const SPEAKING_WATCHDOG_MS = 18_000
const POST_CONFIRM_GRACE_MS = 2_200
const GREETING_DELAY_MS = 1_000
const GREETING_DEFER_RETRY_MS = 900
const MAX_GREETING_DEFERRALS = 1
const MICRO_ACK_DELAY_MS = 2_800
const MICRO_ACK_COOLDOWN_MS = 18_000
const SILENCE_NUDGE_MS = 15_000
const SILENCE_NUDGE_FINAL_MS = 16_000
const MANUAL_START_EMPTY_IDLE_MS = 25_000
const MANUAL_START_MAX_SILENCE_MS = 65_000
const PENDING_NUDGE_MS = 10_000
const PENDING_NUDGE_FINAL_MS = 14_000
const PENDING_NUDGE_RETRY_MS = 4_000
const CART_IDLE_NUDGE_MS = 7_500
const CART_IDLE_NUDGE_SECOND_MS = 14_000
const CART_IDLE_WAIT_MOMENT_MS = 20_000
const CART_IDLE_RETRY_MS = 4_000
const POST_CONFIRM_SUBORDER_WINDOW_MS = 35_000
const POST_CONFIRM_ADDON_WINDOW_MS = 15_000
const POST_CONFIRM_EDIT_WINDOW_MS = 18_000
const POST_CONFIRM_EARLY_CAR2_SILENCE_MS = 8_500
const POST_CONFIRM_CAR2_ROLLOVER_MS = 15_000
const POST_TAKEOVER_CAR2_SILENCE_ROLLOVER_MS = 22_000
export const MID_ORDER_LOOP_BOUNCE_GUARD_MS = 3_500
export const CLOSED_POST_CLOSE_GRACE_MINUTES = 15
export const CLOSED_PRE_OPEN_GRACE_MINUTES = 5
const MAX_CART_IDLE_DEFERRALS = 2
export const MAX_EMPTY_CART_VAD_DEFERRALS = 2
const EMPTY_CART_VAD_RETRY_MS = 4_000
const MAX_PENDING_NUDGE_DEFERRALS = 1
const MAX_IDLE_NUDGES_PER_CAR = 6
const STORE_HOURS_REFRESH_MS = 30 * 60_000

export function resolveClosingUnheardPrompt(lang: 'es' | 'en'): { text: string; clipKey: string } {
  return lang === 'en'
    ? { text: 'Will that complete your order?', clipKey: 'ask_complete_today_en' }
    : { text: '¿Sería todo por hoy?', clipKey: 'ask_complete_today_es' }
}

export interface PullCloserAcousticsInput {
  speechPeakDbFs: number
  speechP90DbFs: number
  snrHp85Db: number
  lowRumbleRatioDb?: number
}

/**
 * v1.7.0 (§B.4.2 + Contract DB-1): Compuerta acústica pura y estricta para `repeat_pull_screen_es/en`:
 * - Requiere simultáneamente `speechP90DbFs < -36 && snrHp85Db < 11 && speechPeakDbFs < -22` Y `askedPullCloserInCar !== true` (máx. 1× por auto).
 * - Cuando `acoustics == null` o `snrHp85Db >= 11`, retorna SIEMPRE `false` para usar `REPEAT_NOISE_REPLY_ES/EN` neutro.
 */
export function shouldAskCustomerToPullCloserToScreen(params: {
  turnIndex?: number
  cartLineCount?: number
  acoustics?: { speechPeakDbFs: number; speechP90DbFs: number; snrHp85Db: number } | null
  hadNoActionOrUnheard: boolean
  isLiveMode?: boolean
  askedPullCloserInCar?: boolean
}): boolean {
  if (!params.hadNoActionOrUnheard) return false
  if (params.askedPullCloserInCar) return false
  const ac = params.acoustics
  if (!ac) return false
  if (
    !Number.isFinite(ac.speechP90DbFs) ||
    !Number.isFinite(ac.snrHp85Db) ||
    !Number.isFinite(ac.speechPeakDbFs)
  ) {
    return false
  }
  return ac.speechP90DbFs < -36 && ac.snrHp85Db < 11 && ac.speechPeakDbFs < -22
}

export const KORE_SELF_ECHO_PREFIX_WINDOW_MS = 5_000
export const KORE_SELF_ECHO_SHORT_TAIL_WINDOW_MS = 3_200
const KORE_SELF_ECHO_MIN_PREFIX_WORDS = 3
const KORE_SELF_ECHO_MAX_PREFIX_WORDS = 8

const KORE_PROMPT_META_TAIL_WORDS = new Set([
  'dessert', 'postre', 'orden', 'order', 'pongo', 'gustaria', 'ayudo', 'ayudarle',
  'else', 'today', 'hoy', 'ordenar', 'agregar', 'complete', 'algo', 'pantalla', 'screen',
])
const KORE_PROMPT_META_TAIL_PAIR_CONNECTORS = new Set([
  'que', 'mas', 'le', 'algun', 'alguna', 'anything', 'any', 'su', 'your', 'por', 'for', 'or', 'o',
])
const CUSTOMER_STANDALONE_CHOICE_GUARD_WORDS = new Set([
  'maiz', 'harina', 'corn', 'flour', 'roja', 'verde', 'red', 'green', 'super', 'regular',
  'grande', 'mediana', 'mediano', 'large', 'medium', 'aparte', 'encima', 'todo', 'asada',
  'pollo', 'pastor', 'carnitas', 'cabeza', 'lengua', 'buche', 'chorizo', 'milanesa', 'cubana',
  'jamon', 'salchicha', 'si', 'yes', 'yeah', 'yep', 'no', 'nope', 'nada', 'agua', 'water',
  'horchata', 'jamaica', 'tamarindo', 'pina', 'champurrado', 'cafe', 'coca', 'coke', 'sprite',
  'fanta', 'flan', 'cheesecake', 'ambas', 'both',
])

/**
 * v1.7.5 (Fix #1 — 154132 "On the side" x2 & 141602 "Con crema y azúcar"):
 * Frases multi-palabra de elección válida del cliente que coinciden literalmente con la cola de una pregunta A/B de Kora
 * (`"...on top or on the side?"`, `"...negro o con crema y azúcar?"`, `"...maíz o de harina?"`, etc.) y JAMÁS deben
 * descartarse como `isPureSelfEcho` cuando constituyen el turno completo (`k >= txSpans.length`).
 */
const VALID_CUSTOMER_MULTIWORD_CHOICE_REPLY_RE =
  /^(?:(?:everything|all)\s+)?(?:on\s+the\s+side|on\s+top|on\s+the\s+chips|in\s+your\s+dish|on\s+a\s+separate\s+plate|en\s+su\s+platillo|en\s+(?:otro|un)\s+plato|por\s+separado|al\s+lado|a\s+un\s+lado|(?:con|with)\s+(?:crema|creamer)(?:\s+(?:y|and)\s+(?:az[uú]car|sugar))?|(?:crema|creamer)\s+(?:y|and)\s+(?:az[uú]car|sugar)|as[ií]\s+sol[oa]s?|as\s+is|(?:caf[eé]\s+)?de\s+(?:la\s+)?olla|caf[eé]\s+regular|regular\s+coffee|salsa\s+(?:verde|roja)|(?:green|red)\s+salsa|(?:with\s+)?(?:corn|flour)\s+tortillas?|(?:con\s+)?(?:tortillas?\s+)?de\s+(?:ma[ií]z|harina)|(?:no|sin|poco|extra|light)\s+(?:tortillas?|hielo|ice|crema|az[uú]car)|mitad\s+y\s+mitad|half\s+and\s+half|las\s+dos|los\s+dos|de\s+las\s+dos|de\s+los\s+dos|con\s+todo)[.!?,\s]*$/i

/** Colas disyuntivas META de cierre de Kora (después de "o"/"or") que SÍ son auto-eco de bocina y NO elección de menú. */
const KORE_META_DISJUNCTIVE_TAIL_RE =
  /\b(?:is\s+that\s+(?:it|all|everything)|(?:eso\s+)?ser[ií]a\s+todo(?:\s+por\s+hoy)?|es\s+todo(?:\s+por\s+hoy)?|agregamos\s+algo\s+m[aá]s|(?:would\s+you\s+like\s+to\s+)?add\s+anything(?:\s+else)?|anything\s+else(?:\s+for\s+(?:you|your\s+order))?|algo\s+m[aá]s(?:\s+para\s+su\s+orden)?|complete\s+your\s+order)\b/i

function extractEchoWordSpans(raw: string): Array<{ norm: string; start: number; end: number }> {
  const spans: Array<{ norm: string; start: number; end: number }> = []
  const re = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    const norm = m[0].toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]+/g, '')
    if (norm) spans.push({ norm, start: m.index, end: m.index + m[0].length })
  }
  return spans
}

/**
 * v1.6.39 (P0-1 #570 / #667 / #632): Escudo determinista contra auto-eco acústico reciente de Kora
 * (`<= 5,000 ms` para prefijos `>= 3` palabras; `<= 3,200 ms` para colas meta de `1..2` palabras).
 */
export function stripRecentKoreSelfEchoFromTranscript(
  transcript: string,
  lastKoreReplyText: string,
  msSinceKoreEnded: number
): { cleanedText: string; strippedEcho: boolean; isPureSelfEcho: boolean } {
  const rawTx = String(transcript ?? '')
  const rawKore = String(lastKoreReplyText ?? '').trim()
  if (
    !rawTx.trim() ||
    !rawKore ||
    typeof msSinceKoreEnded !== 'number' ||
    !Number.isFinite(msSinceKoreEnded) ||
    msSinceKoreEnded < 0 ||
    msSinceKoreEnded > KORE_SELF_ECHO_PREFIX_WINDOW_MS
  ) {
    return { cleanedText: rawTx, strippedEcho: false, isPureSelfEcho: false }
  }
  const koreSpans = extractEchoWordSpans(rawKore)
  const txSpans = extractEchoWordSpans(rawTx)
  if (koreSpans.length === 0 || txSpans.length === 0) {
    return { cleanedText: rawTx, strippedEcho: false, isPureSelfEcho: false }
  }
  const maxPrefixK = Math.min(KORE_SELF_ECHO_MAX_PREFIX_WORDS, koreSpans.length, txSpans.length)
  for (let k = maxPrefixK; k >= 2; k--) {
    if (k === 2 && (msSinceKoreEnded > 2_500 || txSpans.length <= 2)) continue
    let matches = true
    const koreOffset = koreSpans.length - k
    for (let i = 0; i < k; i++) {
      if (koreSpans[koreOffset + i].norm !== txSpans[i].norm) {
        matches = false
        break
      }
    }
    if (matches) {
      if (k === 2) {
        const boundaryBetween = rawTx.slice(txSpans[1].end, txSpans[2].start)
        if (!/[?.!,;:]/.test(boundaryBetween)) continue
      }
      if (k >= txSpans.length) {
        const prevKoreConnector = koreOffset >= 1 ? koreSpans[koreOffset - 1].norm : ''
        const isDisjunctiveOptionBTail =
          txSpans.length <= 6 &&
          /\?\s*$/.test(rawKore) &&
          (prevKoreConnector === 'or' || prevKoreConnector === 'o') &&
          !KORE_META_DISJUNCTIVE_TAIL_RE.test(rawTx)
        if (VALID_CUSTOMER_MULTIWORD_CHOICE_REPLY_RE.test(rawTx.trim()) || isDisjunctiveOptionBTail) {
          return { cleanedText: rawTx, strippedEcho: false, isPureSelfEcho: false }
        }
        return { cleanedText: '', strippedEcho: true, isPureSelfEcho: true }
      }
      const remaining = rawTx.slice(txSpans[k - 1].end).replace(/^[\s.,!?;:…\-—~*"'”»)]+/, '').trim()
      return remaining
        ? { cleanedText: remaining, strippedEcho: true, isPureSelfEcho: false }
        : { cleanedText: '', strippedEcho: true, isPureSelfEcho: true }
    }
  }
  if (
    msSinceKoreEnded >= 0 &&
    msSinceKoreEnded <= 360 &&
    txSpans.length === 1 &&
    koreSpans.length >= 2 &&
    /\?\s*$/.test(rawKore) &&
    koreSpans[koreSpans.length - 1].norm === txSpans[0].norm
  ) {
    return { cleanedText: '', strippedEcho: true, isPureSelfEcho: true }
  }
  if (
    msSinceKoreEnded <= KORE_SELF_ECHO_SHORT_TAIL_WINDOW_MS &&
    txSpans.length >= 1 &&
    txSpans.length <= 2 &&
    koreSpans.length >= txSpans.length
  ) {
    const k = txSpans.length
    const koreOffset = koreSpans.length - k
    let matchesTail = true
    for (let i = 0; i < k; i++) {
      if (koreSpans[koreOffset + i].norm !== txSpans[i].norm) {
        matchesTail = false
        break
      }
    }
    if (matchesTail && !txSpans.some((w) => CUSTOMER_STANDALONE_CHOICE_GUARD_WORDS.has(w.norm))) {
      const isPromptMetaTail =
        k === 1
          ? KORE_PROMPT_META_TAIL_WORDS.has(txSpans[0].norm)
          : txSpans.some((w) => KORE_PROMPT_META_TAIL_WORDS.has(w.norm)) &&
            txSpans.every((w) => KORE_PROMPT_META_TAIL_WORDS.has(w.norm) || KORE_PROMPT_META_TAIL_PAIR_CONNECTORS.has(w.norm))
      if (isPromptMetaTail) return { cleanedText: '', strippedEcho: true, isPureSelfEcho: true }
    }
  }
  return { cleanedText: rawTx, strippedEcho: false, isPureSelfEcho: false }
}

const CUSTOMER_WAIT_MOMENT_RE =
  /\b(?:un\s+momento|un\s+momentito|un\s+minuto|un\s+minutito|un\s+segundo|un\s+segundito|esp[eé]r[ae]me|perm[ií]t[ae]me|d[eé]jame\s+ver|d[eé]jeme\s+ver|aguanta|hold\s+on|wait\s+a\s+(?:sec|second|moment|minute)|one\s+(?:moment|second|sec|minute)|give\s+me\s+a\s+(?:sec|second|moment|minute)|let\s+me\s+(?:check|see|ask)|just\s+a\s+(?:sec|second|moment))\b/i
const KORE_DRINK_PROMPT_RE =
  /\b(?:algo\s+(?:de|para)\s+tomar|alguna\s+bebida|anything\s+to\s+drink|something\s+to\s+drink|any\s+drinks)\b/i

export interface SilenceIceBreakerContext {
  lang: 'es' | 'en'
  orderLinesCount: number
  hasAnyDrinkLine: boolean
  hasCustomerTurn: boolean
  lastKoreText: string
  lastCustomerText: string
  pending: import('./types').PendingClarification | null
  activeSubOrder?: number
  nudgeStep: 1 | 2
}

export interface SilenceIceBreakerResult {
  stage: 'pre_order' | 'empty_after_greeting' | 'wait_moment' | 'pending' | 'drink_prompt' | 'split_order' | 'cart_idle'
  text: string
  clipKey?: string
  delayMs: number
}

function cleanDishHintForNudge(raw: string | undefined, isEn: boolean): string {
  const s = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!s || s.length > 36 || /^platillo$/i.test(s)) return isEn ? 'order' : 'orden'
  const lower = s.toLowerCase()
  if (isEn) return lower
  return lower.replace(
    /\b(burrito|taco|torta|quesadilla|mulita|sope|plato)\s+(asada|pastor|al pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|chicharr[oó]n|jam[oó]n)\b/i,
    '$1 de $2'
  )
}

/**
 * Rompe-hielos contextual (v1.6.3): elige la frase y el tiempo exactos según la parte de la orden
 * en la que se quedaron callados el cliente y Kora (saludo, "un momento", aclaración pendiente,
 * pregunta de bebida, segunda orden o cierre).
 */
export function resolveContextualSilenceIceBreaker(ctx: SilenceIceBreakerContext): SilenceIceBreakerResult {
  const isEn = ctx.lang === 'en'
  const step = ctx.nudgeStep

  // v1.6.31 (#945): si el cliente acaba de pedir tiempo ("Pero dame un segundo", "Hold on"),
  // SIEMPRE dar 20 s de respiro aunque exista un `pending` — jamás interrumpirlo ni mutear el mic a los 10 s!
  if (ctx.lastCustomerText && CUSTOMER_WAIT_MOMENT_RE.test(ctx.lastCustomerText)) {
    return {
      stage: 'wait_moment',
      text:
        step === 1
          ? isEn
            ? "No rush at all, I'm right here whenever you're ready."
            : 'Sin prisa, cuando esté listo aquí le escucho.'
          : isEn
            ? "Whenever you're ready, I'm still here to take your order."
            : 'Cuando guste, aquí sigo pendiente para tomarle su orden.',
      delayMs: step === 1 ? CART_IDLE_WAIT_MOMENT_MS : 18_000,
    }
  }

  if (ctx.pending) {
    if (step === 2) {
      return {
        stage: 'pending',
        text: isEn
          ? "Can you still hear me? Whenever you're ready, just let me know so we can continue."
          : '¿Me alcanza a escuchar? Cuando guste dígame para continuar con su orden.',
        delayMs: PENDING_NUDGE_FINAL_MS,
      }
    }
    const hint = cleanDishHintForNudge(ctx.pending.rawDishName, isEn)
    const hasSpecificHint = hint !== 'orden' && hint !== 'order'
    let text: string
    switch (ctx.pending.kind) {
      case 'tier': {
        const isPluralTier = (ctx.pending.quantity || 1) > 1
        const isFemTier = isSpanishFeminineDish(hint)
        const tierPron = isPluralTier ? (isFemTier ? 'las' : 'los') : isFemTier ? 'la' : 'lo'
        text = isEn
          ? hasSpecificHint
            ? `Sorry, would you like your ${hint} Regular or Super?`
            : isPluralTier
              ? 'Sorry, would you like those Regular or Super?'
              : 'Sorry, would you like that Regular or Super?'
          : hasSpecificHint
            ? `Disculpe, ¿entonces ${isPluralTier ? 'sus' : 'su'} ${hint} ${tierPron} prefiere Regular o Super?`
            : `Disculpe, ¿entonces ${tierPron} prefiere Regular o Super?`
        break
      }
      case 'meat':
        text = isEn
          ? hasSpecificHint
            ? `Sorry, which meat would you like for your ${hint}?`
            : 'Sorry, which meat would you like?'
          : hasSpecificHint
            ? `Disculpe, ¿de qué carne le gustaría su ${hint}?`
            : 'Disculpe, ¿de qué carne le gustaría?'
        break
      case 'meat_and_tier':
        text = isEn
          ? 'Sorry, which meat would you like, and Regular or Super?'
          : 'Disculpe, ¿de qué carne le gustaría, y Regular o Super?'
        break
      case 'drink_size': {
        const cleanHint = stripDrinkSizeWords(ctx.pending.rawDishName).toLowerCase()
        const usableHint = cleanHint && cleanHint.length <= 36 ? cleanHint : ''
        const isPluralDrink = (ctx.pending.quantity || 1) > 1
        const isFemDrink = usableHint ? isSpanishFeminineDrink(usableHint) : true
        const drinkPron = isPluralDrink ? (isFemDrink ? 'las' : 'los') : isFemDrink ? 'la' : 'lo'
        const medAdj = isPluralDrink ? (isFemDrink ? 'medianas' : 'medianos') : isFemDrink ? 'mediana' : 'mediano'
        text = isEn
          ? usableHint
            ? `Sorry, would you like your ${usableHint} medium or large?`
            : isPluralDrink
              ? 'Sorry, would you like those drinks medium or large?'
              : 'Sorry, would you like that drink medium or large?'
          : usableHint
            ? `Disculpe, ¿${isPluralDrink ? 'sus' : 'su'} ${usableHint} ${drinkPron} prefiere ${medAdj} o ${isPluralDrink ? 'grandes' : 'grande'}?`
            : `Disculpe, ¿${isPluralDrink ? 'las bebidas las' : 'la bebida la'} prefiere ${isPluralDrink ? 'medianas o grandes' : 'mediana o grande'}?`
        break
      }
      case 'drink_flavor':
        text = isEn
          ? 'Sorry, which flavor agua fresca would you like?'
          : 'Disculpe, ¿de qué sabor le gustaría su agua fresca?'
        break
      case 'tortilla':
        text = isEn
          ? 'Sorry, corn or flour tortillas?'
          : 'Disculpe, ¿con tortillas de maíz o de harina?'
        break
      case 'salsa_color':
        text = isEn ? 'Sorry, green or red salsa?' : 'Disculpe, ¿salsa verde o salsa roja?'
        break
      case 'condiment_placement':
        text = isEn
          ? 'Sorry, would you like that inside or on the side?'
          : 'Disculpe, ¿lo prefiere adentro o aparte?'
        break
      case 'coffee_condiments':
      case 'coffee_type_and_condiments':
        text = isEn
          ? 'Sorry, how many creamers and sugars would you like?'
          : 'Disculpe, ¿cuántas cremas y sobres de azúcar va a querer?'
        break
      case 'coffee_type':
        text = isEn
          ? 'Sorry, regular coffee or café de olla?'
          : 'Disculpe, ¿café regular o café de olla?'
        break
      case 'breakfast_burrito':
        text = isEn
          ? 'Sorry, which breakfast burrito would you like?'
          : 'Disculpe, ¿de qué le gustaría su burrito de desayuno?'
        break
      case 'dish_for_meat':
        text = isEn
          ? 'Sorry, would you like that meat in tacos, a burrito, a torta, or a quesadilla?'
          : 'Disculpe, ¿en qué platillo le gustaría esa carne: tacos, burrito, torta o quesadilla?'
        break
      default:
        text = isEn
          ? 'Sorry, I missed that — could you repeat your choice please?'
          : 'Disculpe, no le escuché bien — ¿me lo podría repetir por favor?'
        break
    }
    return { stage: 'pending', text, delayMs: PENDING_NUDGE_MS }
  }

  if (ctx.lastCustomerText && CUSTOMER_WAIT_MOMENT_RE.test(ctx.lastCustomerText)) {
    return {
      stage: 'wait_moment',
      text:
        step === 1
          ? isEn
            ? "No rush at all, I'm right here whenever you're ready."
            : 'Sin prisa, cuando esté listo aquí le escucho.'
          : isEn
            ? "Whenever you're ready, I'm still here to take your order."
            : 'Cuando guste, aquí sigo pendiente para tomarle su orden.',
      delayMs: step === 1 ? CART_IDLE_WAIT_MOMENT_MS : 18_000,
    }
  }

  if (ctx.orderLinesCount === 0) {
    if (!ctx.hasCustomerTurn) {
      return step === 1
        ? {
            stage: 'pre_order',
            text: 'Tómese su tiempo. Take your time, whenever you are ready.',
            clipKey: 'silence_nudge_bilingual',
            delayMs: SILENCE_NUDGE_MS,
          }
        : {
            stage: 'pre_order',
            text: '¿Todavía está ahí? Are you still there? Go ahead when ready.',
            clipKey: 'silence_nudge_bilingual_final',
            delayMs: SILENCE_NUDGE_FINAL_MS,
          }
    }
    return {
      stage: 'empty_after_greeting',
      text:
        step === 1
          ? isEn
            ? "Whenever you're ready, just let me know what you'd like to order."
            : 'Cuando guste, dígame qué le gustaría ordenar.'
          : isEn
            ? "Are you still there? Whenever you're ready, go ahead with your order."
            : '¿Todavía está ahí? Cuando esté listo, dígame su orden por favor.',
      clipKey: step === 2 && !isEn ? 'silence_nudge_final_es' : undefined,
      delayMs: step === 1 ? 16_000 : SILENCE_NUDGE_FINAL_MS,
    }
  }

  if (!ctx.hasAnyDrinkLine && KORE_DRINK_PROMPT_RE.test(ctx.lastKoreText || '')) {
    return {
      stage: 'drink_prompt',
      text:
        step === 1
          ? isEn
            ? 'Would you like to add a drink or dessert, or is that everything for the window?'
            : '¿Le gustaría agregar alguna bebida o postre, o sería todo para mandarla a la ventanilla?'
          : isEn
            ? "Whenever you're ready, let me know if you'd like a drink or dessert, or if that's everything for the window."
            : 'Cuando guste dígame si agregamos bebida o postre, o si ya sería todo para mandarla a la ventanilla.',
      delayMs: step === 1 ? CART_IDLE_NUDGE_MS : CART_IDLE_NUDGE_SECOND_MS,
    }
  }

  if ((ctx.activeSubOrder ?? 1) > 1) {
    return {
      stage: 'split_order',
      text:
        step === 1
          ? isEn
            ? 'Still adding to your next order, or is that everything?'
            : '¿Seguimos agregando a su siguiente orden, o ya sería todo?'
          : isEn
            ? "Whenever you're ready, let me know if you'd like anything else or if we can wrap up your orders."
            : 'Cuando guste dígame si agregamos algo más o si ya cerramos sus órdenes.',
      delayMs: step === 1 ? CART_IDLE_NUDGE_MS : CART_IDLE_NUDGE_SECOND_MS,
    }
  }

  return step === 1
    ? {
        stage: 'cart_idle',
        text: isEn
          ? 'Would you like to add anything else, or is that everything?'
          : '¿Le gustaría agregar algo más o sería todo?',
        clipKey: isEn ? 'cart_idle_nudge_en' : 'cart_idle_nudge_es',
        delayMs: CART_IDLE_NUDGE_MS,
      }
    : {
        stage: 'cart_idle',
        text: isEn
          ? "Still there? Whenever you're ready, let me know if I can send your order to the window."
          : '¿Todo bien con su orden? Cuando guste dígame si es todo para pasarle a la ventanilla.',
        delayMs: CART_IDLE_NUDGE_SECOND_MS,
      }
}

/**
 * Compuerta de horarios y festivos para Drive-Thru (v1.5.9).
 * Reutiliza `evaluateStoreSleepWakeStatus` (precedencia: `phone_special_hours` sucursal -> global -> 7 festivos oficiales -> `weekly_hours`).
 * Fail-open si aún no se cargó horario de la sucursal para no bloquear autos reales ante fallos transitorios de red.
 */
/** Horario semanal oficial de Drive-Thru de #6 Los Ángeles (Central y Washington) como respaldo local sin red. */
export const DEFAULT_LA_CENTRAL_WEEKLY_HOURS = [
  { day: 0, open: '08:00', close: '02:00' },
  { day: 1, open: '08:00', close: '02:00' },
  { day: 2, open: '08:00', close: '02:00' },
  { day: 3, open: '08:00', close: '02:00' },
  { day: 4, open: '08:00', close: '03:00' },
  { day: 5, open: '08:00', close: '04:00' },
  { day: 6, open: '08:00', close: '04:00' },
] as const

export interface DriveThruClosedResponderEval {
  isClosedForDriveThru: boolean
  phase: 'open' | 'post_close_grace' | 'pre_open_grace' | 'closed_all_day' | 'after_close' | 'before_open'
  snap: StoreSleepWakeEvaluation
  announcementEs: string
  announcementEn: string
  bilingualAnnouncement: string
}

function getPacificClockMinutes(now: Date): { dateStr: string; yesterdayDateStr: string; currentMinutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const year = parts.find((p) => p.type === 'year')?.value || '2026'
  const month = parts.find((p) => p.type === 'month')?.value || '01'
  const day = parts.find((p) => p.type === 'day')?.value || '01'
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || '0') % 24
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || '0')
  const dateStr = `${year}-${month}-${day}`
  const yUtc = new Date(`${dateStr}T12:00:00Z`)
  yUtc.setUTCDate(yUtc.getUTCDate() - 1)
  const yesterdayDateStr = yUtc.toISOString().slice(0, 10)
  return { dateStr, yesterdayDateStr, currentMinutes: hour * 60 + minute }
}

function formatAtHourEs(fmt12: string): string {
  const clean = String(fmt12 || '').trim()
  return /^1:/i.test(clean) ? `a la ${clean}` : `a las ${clean}`
}

/**
 * v1.7.0 (§B.4 / wave2_shard_53 & NYE Dec 31 4:00 PM / Jan 1 11:00 AM):
 * Evalúa en `America/Los_Angeles` si el Drive-Thru está estrictamente cerrado
 * (`> 15 min` después de la hora de cierre Y `> 5 min` antes de la hora de apertura, o cerrado todo el día como 25 dic / Viernes Santo),
 * construyendo el anuncio cortés de voz con la hora de cierre de hoy y la próxima hora de apertura.
 */
export function evaluateDriveThruClosedHoursResponder(params: {
  storeId: number
  weeklyHours?: unknown
  openingTime?: string | null
  closingTime?: string | null
  specialHours?: SpecialHourOverrideRow[]
  now?: Date
}): DriveThruClosedResponderEval {
  const now = params.now ?? new Date()
  const effectiveWeeklyHours =
    params.weeklyHours ?? (Number(params.storeId) === 6 ? DEFAULT_LA_CENTRAL_WEEKLY_HOURS : null)
  const snap = evaluateStoreSleepWakeStatus({
    storeId: params.storeId,
    weeklyHours: effectiveWeeklyHours,
    openingTime: params.openingTime ?? '08:00',
    closingTime: params.closingTime ?? '02:00',
    specialHours: params.specialHours ?? [],
    now,
  })

  if (snap.isOpenNow) {
    return {
      isClosedForDriveThru: false,
      phase: 'open',
      snap,
      announcementEs: '',
      announcementEn: '',
      bilingualAnnouncement: '',
    }
  }

  const pt = getPacificClockMinutes(now)

  // 1) Guardia de gracia pre-apertura (<= 5 min antes de abrir hoy, ej. Jan 1 10:55..10:59 PT o regular 07:55..07:59 PT)
  if (snap.todayOpen !== 'CLOSED') {
    const todayOpenMin = parseHhMmToMinutes(snap.todayOpen)
    if (pt.currentMinutes < todayOpenMin && todayOpenMin - pt.currentMinutes <= CLOSED_PRE_OPEN_GRACE_MINUTES) {
      return {
        isClosedForDriveThru: false,
        phase: 'pre_open_grace',
        snap,
        announcementEs: '',
        announcementEn: '',
        bilingualAnnouncement: '',
      }
    }
  }

  // 2) Guardia de gracia post-cierre mismo día (<= 15 min tras cierre diurno/vespertino, ej. Dec 31 16:00..16:15 PT)
  let sameDayAfterClose = false
  if (snap.todayOpen !== 'CLOSED' && snap.todayClose !== 'CLOSED') {
    const todayOpenMin = parseHhMmToMinutes(snap.todayOpen)
    const todayCloseMin = parseHhMmToMinutes(snap.todayClose)
    if (todayCloseMin > todayOpenMin && pt.currentMinutes >= todayCloseMin) {
      sameDayAfterClose = true
      if (pt.currentMinutes - todayCloseMin <= CLOSED_POST_CLOSE_GRACE_MINUTES) {
        return {
          isClosedForDriveThru: false,
          phase: 'post_close_grace',
          snap,
          announcementEs: '',
          announcementEn: '',
          bilingualAnnouncement: '',
        }
      }
    }
  }

  // 3) Guardia de gracia post-cierre nocturno de ayer en madrugada (<= 15 min tras cierre 00:00..04:00 AM PT)
  let overnightCloseEs: string | null = null
  let overnightCloseEn: string | null = null
  if (pt.currentMinutes < 360) {
    const yesterdayNoonSnap = evaluateStoreSleepWakeStatus({
      storeId: params.storeId,
      weeklyHours: effectiveWeeklyHours,
      openingTime: params.openingTime ?? '08:00',
      closingTime: params.closingTime ?? '02:00',
      specialHours: params.specialHours ?? [],
      now: new Date(`${pt.yesterdayDateStr}T20:00:00Z`),
    })
    if (yesterdayNoonSnap.todayOpen !== 'CLOSED' && yesterdayNoonSnap.todayClose !== 'CLOSED') {
      const yOpenMin = parseHhMmToMinutes(yesterdayNoonSnap.todayOpen)
      const yCloseMin = parseHhMmToMinutes(yesterdayNoonSnap.todayClose)
      if (yCloseMin === 0) {
        overnightCloseEs = yesterdayNoonSnap.todayCloseFormattedEs
        overnightCloseEn = yesterdayNoonSnap.todayCloseFormattedEn
        if (pt.currentMinutes <= CLOSED_POST_CLOSE_GRACE_MINUTES) {
          return {
            isClosedForDriveThru: false,
            phase: 'post_close_grace',
            snap,
            announcementEs: '',
            announcementEn: '',
            bilingualAnnouncement: '',
          }
        }
      } else if (yCloseMin > 0 && yCloseMin <= 359 && yCloseMin <= yOpenMin && pt.currentMinutes >= yCloseMin) {
        overnightCloseEs = yesterdayNoonSnap.todayCloseFormattedEs
        overnightCloseEn = yesterdayNoonSnap.todayCloseFormattedEn
        if (pt.currentMinutes - yCloseMin <= CLOSED_POST_CLOSE_GRACE_MINUTES) {
          return {
            isClosedForDriveThru: false,
            phase: 'post_close_grace',
            snap,
            announcementEs: '',
            announcementEn: '',
            bilingualAnnouncement: '',
          }
        }
      }
    }
  }

  const nextDayEs = snap.nextOpenDayEs || 'mañana'
  const nextDayEn = snap.nextOpenDayEn || 'tomorrow'
  const nextOpenEs = snap.nextOpenFormattedEs || '8:00 AM'
  const nextOpenEn = snap.nextOpenFormattedEn || '8:00 AM'

  if (snap.isClosedAllDayHoliday || snap.todayOpen === 'CLOSED') {
    const hEs = snap.holidayNameEs ? ` por ${snap.holidayNameEs.replace(/\s*\([^)]*\)/g, '')}` : ''
    const hEn = snap.holidayNameEn ? ` for ${snap.holidayNameEn.replace(/\s*\([^)]*\)/g, '')}` : ''
    const announcementEs = `Gracias por visitar Tacos Gavilan. Hoy cerramos${hEs}; abrimos ${nextDayEs} ${formatAtHourEs(nextOpenEs)}.`
    const announcementEn = `Thanks for visiting Tacos Gavilan — closed today${hEn}, reopening ${nextDayEn} at ${nextOpenEn}.`
    return {
      isClosedForDriveThru: true,
      phase: 'closed_all_day',
      snap,
      announcementEs,
      announcementEn,
      bilingualAnnouncement: `${announcementEs} ${announcementEn}`,
    }
  }

  if (sameDayAfterClose) {
    const closeEs = snap.todayCloseFormattedEs
    const closeEn = snap.todayCloseFormattedEn
    const earlyEs = snap.isHoliday ? ' temprano' : ''
    const earlyEn = snap.isHoliday ? ' early' : ''
    const announcementEs = `Gracias por visitar Tacos Gavilan. Hoy cerramos${earlyEs} ${formatAtHourEs(closeEs)}; abrimos ${nextDayEs} ${formatAtHourEs(nextOpenEs)}.`
    const announcementEn = `Thanks for visiting Tacos Gavilan — we closed${earlyEn} at ${closeEn} and reopen ${nextDayEn} at ${nextOpenEn}.`
    return {
      isClosedForDriveThru: true,
      phase: 'after_close',
      snap,
      announcementEs,
      announcementEn,
      bilingualAnnouncement: `${announcementEs} ${announcementEn}`,
    }
  }

  const todayOpenEs = snap.todayOpenFormattedEs
  const todayOpenEn = snap.todayOpenFormattedEn
  const closedClauseEs = overnightCloseEs ? `cerramos ${formatAtHourEs(overnightCloseEs)} y ` : ''
  const closedClauseEn = overnightCloseEn ? `closed at ${overnightCloseEn}, ` : ''
  const announcementEs = `Gracias por visitar Tacos Gavilan. Aún estamos cerrados; ${closedClauseEs}abrimos ${formatAtHourEs(todayOpenEs)}.`
  const announcementEn = `Thanks for visiting Tacos Gavilan — ${closedClauseEn}we open today at ${todayOpenEn}.`
  return {
    isClosedForDriveThru: true,
    phase: 'before_open',
    snap,
    announcementEs,
    announcementEn,
    bilingualAnnouncement: `${announcementEs} ${announcementEn}`,
  }
}

export class StoreHoursHolidayGate {
  private loaded = false
  private weeklyHours: unknown = null
  private openingTime: string | null = null
  private closingTime: string | null = null
  private specialHours: SpecialHourOverrideRow[] = []

  constructor(
    private readonly supabase: SupabaseClient,
    private readonly storeId: number,
    private readonly ignoreStoreHours: boolean,
    private readonly onLog: (msg: string) => void,
    fallbackWeeklyHours?: unknown
  ) {
    this.weeklyHours =
      fallbackWeeklyHours ?? (Number(storeId) === 6 ? DEFAULT_LA_CENTRAL_WEEKLY_HOURS : null)
  }

  public async refresh(forceLog = false): Promise<boolean> {
    if (this.ignoreStoreHours) {
      if (forceLog) {
        this.onLog(`[HolidayGate] DISABLED via --ignore-store-hours / KORE_IGNORE_STORE_HOURS=1 (store=#${this.storeId})`)
      }
      return true
    }

    let ok = true
    try {
      const { data: storeRow, error: storeErr } = await this.supabase
        .from('stores')
        .select('id, weekly_hours, opening_time, closing_time')
        .eq('id', this.storeId)
        .limit(1)
        .maybeSingle()

      if (storeErr) {
        ok = false
        this.onLog(`[HolidayGate] WARN loading stores row (#${this.storeId}): ${storeErr.message}`)
      } else if (storeRow) {
        this.weeklyHours = storeRow.weekly_hours ?? null
        this.openingTime = typeof storeRow.opening_time === 'string' ? storeRow.opening_time : null
        this.closingTime = typeof storeRow.closing_time === 'string' ? storeRow.closing_time : null
        this.loaded = true
      } else {
        ok = false
        this.onLog(`[HolidayGate] WARN store #${this.storeId} not found in public.stores`)
      }
    } catch (err: unknown) {
      ok = false
      this.onLog(`[HolidayGate] WARN unexpected error loading stores: ${err instanceof Error ? err.message : String(err)}`)
    }

    try {
      const cutoffIso = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10)
      const { data: spRows, error: spErr } = await this.supabase
        .from('phone_special_hours')
        .select('store_id, event_date, holiday_name, is_closed, open_time, close_time')
        .or(`store_id.eq.${this.storeId},store_id.is.null`)
        .gte('event_date', cutoffIso)
        .order('event_date', { ascending: true })
        .limit(40)

      if (spErr) {
        ok = false
        this.onLog(`[HolidayGate] WARN loading phone_special_hours (#${this.storeId}): ${spErr.message}`)
      } else if (Array.isArray(spRows)) {
        this.specialHours = spRows as SpecialHourOverrideRow[]
      }
    } catch (err: unknown) {
      ok = false
      this.onLog(
        `[HolidayGate] WARN unexpected error loading phone_special_hours: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    if (forceLog && this.loaded) {
      const snap = this.evaluate(new Date())
      this.onLog(
        `[HolidayGate] Loaded store=#${this.storeId} specialRows=${this.specialHours.length} isOpenNow=${snap?.isOpenNow ?? 'unknown'}${snap?.isHoliday ? ` holiday="${snap.holidayNameEs}"` : ''}`
      )
    }
    return ok
  }

  public evaluate(now: Date = new Date()): StoreSleepWakeEvaluation | null {
    if (this.ignoreStoreHours) return null
    if (!this.loaded && !this.weeklyHours) return null
    return evaluateStoreSleepWakeStatus({
      storeId: this.storeId,
      weeklyHours: this.weeklyHours,
      openingTime: this.openingTime,
      closingTime: this.closingTime,
      specialHours: this.specialHours,
      now,
    })
  }

  public evaluateDriveThruClosed(now: Date = new Date(), fallbackWeeklyHours?: unknown): DriveThruClosedResponderEval | null {
    if (this.ignoreStoreHours) return null
    const effWeekly =
      this.weeklyHours ?? fallbackWeeklyHours ?? (Number(this.storeId) === 6 ? DEFAULT_LA_CENTRAL_WEEKLY_HOURS : null)
    if (!this.loaded && !effWeekly) return null
    return evaluateDriveThruClosedHoursResponder({
      storeId: this.storeId,
      weeklyHours: effWeekly,
      openingTime: this.openingTime,
      closingTime: this.closingTime,
      specialHours: this.specialHours,
      now,
    })
  }
}

function computeSpeakingWatchdogMs(replyText?: string): number {
  const len = typeof replyText === 'string' ? replyText.length : 0
  return Math.max(SPEAKING_WATCHDOG_MS, Math.min(35_000, len * 115 + 4_000))
}

/** Frases cortas de cortesía/despedida o ruido que JAMÁS deben reabrir la sesión tras confirmar si el auto quedó en cola. */
const POST_CONFIRM_COURTESY_RE =
  /^(?:(?:ok|okay|okey|si|sí|yes|yeah|yep|alright|all\s+right|perfect|perfecto|gracias|muchas\s+gracias|thank\s+you|thanks|have\s+a\s+(?:good|great|nice)\s+(?:one|day|night)|you\s+too|igualmente|bye|adi[oó]s|hasta\s+luego|bueno|sale|órale|orale|cool|awesome|great|mami|miss|ma'?am|bro|amigo|señorita|se[ñn]or)\s*[,!.?]*\s*)+$/i

/** v1.6.25 / v1.7.0 (§B.5): comentarios sobre haber hablado con IA/robot tras confirmar JAMÁS deben revertir a abandoned. */
const POST_CONFIRM_AI_COMMENT_RE =
  /\b(?:i\s+just\s+(?:talked|spoke|ordered)\s+(?:to|with|from)\s+(?:an?\s+|the\s+)?(?:ai|a\.i\.|robot|machine|bot|computer)|that\s+was\s+(?:an?\s+|the\s+)?(?:ai|a\.i\.|robot|machine|bot)|(?:estaba|acabo\s+de)\s+habla(?:r|ndo)\s+con\s+(?:un[ao]?\s+)?(?:m[aá]quina|robot|ia|bot|computadora)|habl[eé]\s+con\s+(?:un[ao]?\s+)?(?:m[aá]quina|robot|ia|bot|computadora)|era\s+(?:un[ao]?\s+)?(?:m[aá]quina|robot|ia|bot))\b/i

/** Plática corta de pasajeros/salida tras confirmar (sin edición ni sub-orden). */
const PASSENGER_CHITCHAT_IGNORE_RE =
  /^(?:(?:ya\s+)?(?:v[aá]monos|vamos|avanza|maneja|p[aá]sele|listo|todo\s+bien|ya\s+es\s+todo|es\s+todo|ser[ií]a\s+todo|nada\s+m[aá]s|ya\s+no|pull\s+forward|drive\s+up|let'?s\s+go|go\s+ahead|all\s+set|you'?re\s+good|that'?s\s+(?:it|all)|nothing\s+else)\s*[,!.?]*\s*)+$/i

/** Intención explícita de agregar, corregir o reclamar error en el ticket recién confirmado (Auto 1, §B.5). */
const POST_CONFIRM_EDIT_INTENT_RE =
  /\b(?:agreg(?:a|ar|ue|uen|ame|arme)|agr[eé]g(?:ame|ale|uele|arme)|a[ñn]ad(?:e|ir|eme)|se\s+me\s+olvid[oó]|(?:me\s+)?falt[oó]|faltaron|cambi(?:a|ar|ame|e)|quit(?:a|ar|ame|e)|qu[ií]t(?:ame|ale)|elimina(?:r)?|cancel(?:a|ar)|quiero\s+(?:ordenar|pedir|agarrar|agregar)\s+(?:otra\s+cosa|algo\s+m[aá]s|m[aá]s)|(?:ordenar|pedir)\s+otra\s+cosa|(?:want|need)\s+to\s+(?:order|add)\s+(?:something\s+else|one\s+more|more)|something\s+else\s+too|add|forgot|change|remove|make\s+(?:it|that|them)|switch\s+(?:it|that)|instead\s+of|en\s+vez\s+de|can\s+i\s+(?:also|get\s+another|have\s+another|add)|could\s+i\s+(?:also|get\s+another|have\s+another|add)|let\s+me\s+(?:also|add)|one\s+more|un[ao]\s+m[aá]s|otr[ao]\s+m[aá]s|(?:the\s+|my\s+|that\s+)?order\s+is\s+wrong|that'?s\s+(?:wrong|not\s+right|not\s+what\s+i\s+ordered)|you\s+got\s+(?:it|that|my\s+order)\s+wrong|(?:la\s+orden\s+)?est[aá]\s+mal|se\s+equivoc\w*|eso\s+no\s+(?:fue|es|ped[ií])|(?:no\s*[,!.]*\s+)(?:la\s+|el\s+)?(?:torta|burrito|quesadilla|mulita|sope|taco|orden|bebida)\s+era\s+de\b|can\s+you\s+not\s+(?:put|add)|(?:please\s+)?(?:do\s+not|don'?t)\s+(?:put|add)|no\s+le\s+(?:ponga[sn]?|eche[sn]?))\b/i

/** Llamado urgente de atención de Auto 1 dentro de <= 15 s post-confirmación ("¡Disculpe!", "Excuse me", "Wait", "Hello?"). */
const POST_CONFIRM_CAR1_ATTENTION_CUE_RE =
  /^[¿¡\s]*(?:disculp[ae]|perd[oó]n|excuse\s+me|sorry|wait(?:\s+a\s+(?:sec|second|moment|minute))?|hold\s+on|esp[eé]r(?:e|eme|ame|ate)|hello\s*\?|hola\s*\?|bueno\s*\?)(?:[\s,!?.]+.*)?$/i

/** Saludo inequívoco de llegada de Auto 2 (simple o compuesto: "Hola, buenas noches, ...") + pedido completo o recolección tras >= 8.5 s de silencio (§B.5.1). */
const UNMISTAKABLE_CAR2_GREETING_WITH_ORDER_RE =
  /^[¿¡\s]*(?:(?:hola|buen(?:os|as)?\s+(?:d[ií]as|tardes|noches)|hi\b|hello|hey(?:\s+there)?|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|c[oó]mo\s+est[aá][sn]?)[,!.\s¿¡?]+)+(?:(?:me\s+(?:da|das|puede\s+dar|puedes\s+dar|regala|pone)|dame|deme|quiero|quisiera|puedo\s+(?:ordenar|pedir|agarrar)|can\s+(?:i|we)\s+(?:get|have|order|do)|could\s+(?:i|we)\s+(?:get|have|order)|let\s+me\s+(?:get|have|do)|i(?:'ll|'d)\s+(?:take|get|have|like))\b.*|(?:un|una|unos|unas|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six|\d+)\s+(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|horchatas?|jamaicas?|champurrados?)\b.*|(?:i'?m\s+(?:here\s+)?(?:to\s+)?pick(?:ing)?\s+up|picking\s+up|vengo\s+(?:por|a\s+recoger)|tengo\s+un[ao]?\s+(?:orden|pedido))\b.*|.*\b(?:doordash|door\s*dash|uber\s*eats?|grubhub)\b.*)/i

const POST_CONFIRM_CONNECTOR_OR_REQUEST_RE =
  /\b(?:actually|wait|esp[eé]r(?:e|ame|ate)|perd[oó]n|disculpe|excuse\s+me|also|tambi[eé]n|plus|otra\s+cosa|algo\s+m[aá]s|can\s+i\s+(?:get|have)|could\s+i\s+(?:get|have)|may\s+i\s+(?:get|have)|let\s+me\s+(?:get|have)|i(?:'d\s+like|\s+want|\s+need)|me\s+(?:da|das|puede\s+dar|puedes\s+dar|regala|pone|pones)|dame|reg[aá]lame|ponme|quiero|quer[ií]a|quisiera|sin\s+\w+|no\s+(?:onions?|cilantro|crema|sour\s+cream|cheese|queso|guac(?:amole)?|salsa|beans?|frijol(?:es)?|rice|arroz|ice|hielo)|con\s+(?:extra|queso|salsa|crema|guac|cebolla)|extra\s+\w+)\b|^(?:(?:oh|ah|uh|um|este|hey)\s*,?\s*)*(?:and\s+(?:a|an|one|two|three|four|five|\d+)|y\s+(?:un|una|unos|unas|dos|tres|cuatro|cinco|\d+))\b/i

function isLikelyPostConfirmCartReadback(cleanText: string, existingLineNames?: string[]): boolean {
  if (!existingLineNames || existingLineNames.length === 0) return false
  if (
    /\b(?:otr[ao]s?|another|second|segund[ao]|m[aá]s|more|extra|also|tambi[eé]n|actually|forgot|olvid[oó]|sin|without|no\s+(?:onions?|cheese|crema|cilantro))\b/i.test(
      cleanText
    )
  ) {
    return false
  }
  const normTurn = cleanText
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
  const dishTokens = ['taco', 'burrito', 'quesadilla', 'mulita', 'torta', 'sope', 'nacho', 'plato', 'horchata', 'jamaica', 'tamarindo', 'pina', 'champurrado', 'coke', 'coca', 'sprite', 'fanta', 'flan', 'cheesecake', 'water', 'agua']
  const meatTokens = ['asada', 'pastor', 'pollo', 'carnitas', 'cabeza', 'lengua', 'buche', 'chorizo', 'milanesa', 'cubana']
  const existingNorm = existingLineNames.map((n) =>
    String(n || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
  )
  const mentionedDishes = dishTokens.filter((d) => normTurn.includes(d))
  if (mentionedDishes.length === 0) return false
  const mentionedMeats = meatTokens.filter((m) => normTurn.includes(m))
  return mentionedDishes.every((d) =>
    existingNorm.some(
      (line) =>
        line.includes(d) &&
        (mentionedMeats.length === 0 || mentionedMeats.some((m) => line.includes(m)))
    )
  )
}

const POST_CONFIRM_REAL_TG_TARGET_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|vampiros?|huevos?|horchata|jamaica|hibiscus|har[\s-]*my[\s-]*ka|harmyka|tamarindo|pi[ñn]a|pineapple|champurrado|caf[eé]|coffee|coca|coke|diet\s+coke|sprite|fanta|jarritos?|sidral|sangria|lemonade|limonada|iced\s+tea|flan|cheesecake|cup\s+of\s+water|vaso\s+de\s+agua|bottled?\s+water|botella\s+de\s+agua|agua\s+fresca|agua\s+de\s+(?:horchata|jamaica|tamarindo|pi[ñn]a)|salsa\s+(?:verde|roja)|(?:green|red)\s+(?:salsa|sauce)|cebolla\s+asada|grilled\s+onions?|chiles?|jalape[ñn]os?|limon(?:es)?|limes?|lemons?|arroz|frijol(?:es)?|rice|beans|guacamole|crema|sour\s+cream|queso|cheese|cebolla|onions?|cilantro|regular|super|mediana|mediano|medium|grande|large|sin\s+hielo|poco\s+hielo|no\s+ice|light\s+ice)\b/i

const POST_CONFIRM_DIRECT_QUESTION_RE =
  /\b(?:how\s+much|what(?:'s|\s+is|\s+was)\s+(?:my|the)\s+total|cu[aá]nto\s+(?:es|va\s+a\s+ser|ser[ií]a|fue|cuesta)|qu[eé]\s+(?:lleva|tiene)\s+mi\s+orden|did\s+you\s+(?:get|add|put|include)\s+my|¿?\s*s[ií]\s+(?:anot[oó]|puso|agreg[oó]))\b/i

const POST_CONFIRM_OFF_MENU_OVERHEAR_RE =
  /\b(?:coconut\s+water|agua\s+de\s+coco|french\s+fries|papas\s+fritas|hamburger|cheeseburger)\b/i

/** v1.6.42 (#966): Ingrediente/modificador real suelto dentro de <= 10 s tras confirmar (ej. "guacamole" truncado por TTS sin barge-in). */
const POST_CONFIRM_EARLY_INGREDIENT_RE =
  /^(?:(?:ah|oh|uh|um|y|and|con|with|sin|no|light|poc[oa]|extra)\s+)?(?:guac(?:amole)?|aguacate|avocado|crema|sour\s+cream|cheese|queso|salsa(?:\s+(?:verde|roja))?|green\s+salsa|red\s+salsa|cebolla(?:\s+asada)?|onions?|grilled\s+onions?|cilantro|jalape[ñn]os?|limon(?:es)?|limes?|lemons?|lechuga|lettuce|tomate|tomato|frijol(?:es)?|beans|arroz|rice)[.!?]*$/i

export interface PostConfirmReopenEvalInput {
  text: string
  elapsedMs: number
  silenceMs?: number
  existingLineNames?: string[]
  menu?: import('../../../lib/drive-thru-kore-order').KoreMenuItem[]
}

export type PostConfirmReopenDecision = 'ignore' | 'reopen_suborder' | 'reopen_edit' | 'rollover_car2'

/**
 * v1.7.0 (§B.5): Saludo o arranque de nueva orden de Auto 2 tras >15 s post-confirmación (o >22 s post-takeover en DSR continuo).
 * Cubre saludos, verbos de apertura ES/EN, recolección DoorDash/Uber Eats y arranque directo "<cantidad> <platillo>".
 */
export const CAR2_NEW_ORDER_OPENER_RE =
  /(?:\b(?:hola|hello|hi\b|buen(?:os|as)?\s+(?:d[ií]as|tardes|noches)|good\s+(?:morning|afternoon|evening)|hey\b|hi\s+there|can\s+(?:i|we)\s+(?:get|have|order|do)|could\s+(?:i|we)\s+(?:get|have|order)|may\s+i\s+(?:get|have)|let\s+me\s+(?:get|have|do)|i(?:'ll|\s+will|'d)\s+(?:take|get|have|like(?:\s+to\s+order)?)|i\s+(?:want|need)\s+(?:to\s+order|a|an|one|two|three|four|some|\d+)|give\s+me|dame|deme|me\s+(?:da|das|puede\s+dar|puedes\s+dar|regala|pone)|puedo\s+(?:agarrar|ordenar|llevar|tener|tomar|pedir)|quiero\s+(?:ordenar|pedir|un|una|unos|unas|dos|tres|cuatro|\d+)|quisiera|doordash|door\s*dash|uber\s*eats?|grubhub|postmates|pick(?:ing)?\s*up(?:\s+(?:for|an?\s+order))?|vengo\s+(?:por|a\s+recoger)|recoger\s+(?:un[ao]?\s+)?(?:orden|pedido))\b|^[¿¡\s]*(?:(?:um|uh|eh|ah|yes|yeah|s[ií])\s*,?\s*)*(?:un|una|unos|unas|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve|\d+)\s+(?:(?:super|regular|large|medium|small|grandes?|median[ao]s?|carne\s+asada|asada|steak|beef|al\s+pastor|pastor|pollo|chicken|carnitas|pork|cabeza|lengua|buche|chorizo|milanesa|cubana|jam[oó]n|ham|salchicha|sausage|veggie|vegetarian|diet|iced|bottled?)\s+){0,2}(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|champurrados?|caf[eé]s?|coffees?|cocas?|cokes?|sprites?|fantas?|lemonades?|limonadas?|teas?|waters?|aguas?|flan(?:es)?|cheesecakes?)\b)/i

const CAR1_CONTINUATION_LOCK_RE =
  /\b(?:actually|also|tambi[eé]n|forgot|se\s+me\s+olvid[oó]|(?:me\s+)?falt[oó]|wrong|est[aá]\s+mal|equivoc\w*|instead\s+of|en\s+vez\s+de|change|cambi(?:a|ar|ame)|remove|quit(?:a|ar|ame)|cancel(?:a|ar)?)\b/i

/**
 * v1.7.0 (§B.5): Clasificador post-confirmación con rotación automática a Auto 2 y reapertura inmediata de Auto 1:
 * - `0..18 s`: JAMÁS reabre en meta-comentarios ("I just talked to AI", "Gracias", "Thank you", "Bye");
 *   SÍ reabre de inmediato en "¡Disculpe!", "Excuse me", "Wait", "No! The order is wrong!", "Can you NOT put...", "Agregame...", "Faltó...", o ítems añadidos.
 * - `>= 8.5 s` de silencio con saludo inequívoco + nueva orden completa -> `rollover_car2`.
 * - `> 15 s` post-confirmación con cualquier apertura de orden de Auto 2 (sin tope de 35 s que deje mudo a Auto 2!) -> `rollover_car2`.
 */
export function shouldReopenConfirmedOrder(input: PostConfirmReopenEvalInput): PostConfirmReopenDecision {
  const cleanText = String(input.text || '').trim()
  if (!cleanText || cleanText.length < 2) return 'ignore'
  const deaccented = cleanText.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  const elapsedMs = Math.max(0, Number(input.elapsedMs) || 0)
  const silenceMs = Math.max(0, Number(input.silenceMs ?? elapsedMs) || 0)

  const isNextSubOrder = NEXT_SUBORDER_RE.test(cleanText) || NEXT_SUBORDER_RE.test(deaccented)
  if (isNextSubOrder && elapsedMs <= POST_CONFIRM_SUBORDER_WINDOW_MS) {
    return 'reopen_suborder'
  }

  const hasStrongEditVerb = POST_CONFIRM_EDIT_INTENT_RE.test(deaccented) || POST_CONFIRM_EDIT_INTENT_RE.test(cleanText)
  const isCourtesyOrChatter =
    POST_CONFIRM_COURTESY_RE.test(deaccented) ||
    PASSENGER_CHITCHAT_IGNORE_RE.test(deaccented) ||
    POST_CONFIRM_AI_COMMENT_RE.test(deaccented)
  if (!hasStrongEditVerb && isCourtesyOrChatter) {
    return 'ignore'
  }

  // Bloquear sobre-escuchas fuera de menú (#1553 "And the coconut water") salvo reclamo explícito de orden equivocada
  if (
    !hasStrongEditVerb &&
    (POST_CONFIRM_OFF_MENU_OVERHEAR_RE.test(deaccented) ||
      matchUnavailableNonMenuFast(cleanText, 'en', input.menu) !== null ||
      matchUnavailableNonMenuFast(cleanText, 'es', input.menu) !== null)
  ) {
    return 'ignore'
  }

  // 1) >= 8.5 s de silencio + saludo inequívoco de llegada de Auto 2 + pedido completo o DoorDash -> rotar a Auto 2
  if (
    silenceMs >= POST_CONFIRM_EARLY_CAR2_SILENCE_MS &&
    UNMISTAKABLE_CAR2_GREETING_WITH_ORDER_RE.test(deaccented) &&
    !CAR1_CONTINUATION_LOCK_RE.test(deaccented)
  ) {
    return 'rollover_car2'
  }

  // 2) > 15 s post-confirmación: cualquier apertura de nueva orden rota a Auto 2 (salvo edición explícita de Auto 1 <= 18 s)
  if (elapsedMs > POST_CONFIRM_CAR2_ROLLOVER_MS) {
    if (elapsedMs <= POST_CONFIRM_EDIT_WINDOW_MS && CAR1_CONTINUATION_LOCK_RE.test(deaccented)) {
      return 'reopen_edit'
    }
    const hasExplicitCar2GreetingOrVerb =
      /\b(?:hola|hello|hi\b|buen(?:os|as)?\s+(?:dias|tardes|noches)|good\s+(?:morning|afternoon|evening)|hey\b|hi\s+there|can\s+(?:i|we)\s+(?:get|have|order|do)|could\s+(?:i|we)\s+(?:get|have|order)|may\s+i\s+(?:get|have)|let\s+me\s+(?:get|have|do)|i(?:'ll|\s+will|'d)\s+(?:take|get|have|like)|i\s+(?:want|need)\b|give\s+me|dame|deme|me\s+(?:da|das|puede\s+dar|puedes\s+dar|regala|pone)|puedo\s+(?:agarrar|ordenar|llevar|tener|tomar|pedir)|quiero|quisiera|doordash|door\s*dash|uber\s*eats?|grubhub|postmates|pick(?:ing)?\s*up|vengo\s+(?:por|a\s+recoger)|recoger\s+(?:un[ao]?\s+)?(?:orden|pedido))\b/i.test(
        deaccented
      )
    // v1.7.5 (154132 -> e61af1df): Si NO hay saludo ni verbo de pedido (ej. "Two Super Nachos two of them.") y los platillos coinciden
    // con el carrito recién confirmado de Auto 1 (<= 60 s con DSR continuo), es Auto 1 verificando su propia orden con cajera — NO abrir Auto 2 fantasma!
    if (
      !hasExplicitCar2GreetingOrVerb &&
      elapsedMs <= 60_000 &&
      isLikelyPostConfirmCartReadback(cleanText, input.existingLineNames)
    ) {
      return 'ignore'
    }
    if (
      CAR2_NEW_ORDER_OPENER_RE.test(deaccented) ||
      (elapsedMs > POST_CONFIRM_EDIT_WINDOW_MS && /^[¿¡\s]*(?:excuse\s+me|disculp[ae]|perdon)\b/i.test(deaccented))
    ) {
      return 'rollover_car2'
    }
  }

  if (elapsedMs > POST_CONFIRM_EDIT_WINDOW_MS) {
    return 'ignore'
  }

  if (POST_CONFIRM_DIRECT_QUESTION_RE.test(deaccented)) {
    return 'reopen_edit'
  }

  if (hasStrongEditVerb) {
    return 'reopen_edit'
  }

  // v1.7.0 (§B.5.1): "¡Disculpe!", "Excuse me", "Wait", "Hold on", "Hello?" dentro de <= 15 s reabre Auto 1
  if (elapsedMs <= POST_CONFIRM_ADDON_WINDOW_MS && POST_CONFIRM_CAR1_ATTENTION_CUE_RE.test(deaccented)) {
    return 'reopen_edit'
  }

  if (
    POST_CONFIRM_CONNECTOR_OR_REQUEST_RE.test(deaccented) &&
    POST_CONFIRM_REAL_TG_TARGET_RE.test(deaccented) &&
    !isLikelyPostConfirmCartReadback(cleanText, input.existingLineNames)
  ) {
    return 'reopen_edit'
  }

  // v1.6.42 (#966): ingrediente/modificador real suelto dentro de <= 10 s post-confirmación
  if (elapsedMs <= 10_000 && POST_CONFIRM_EARLY_INGREDIENT_RE.test(deaccented)) {
    return 'reopen_edit'
  }

  return 'ignore'
}

function resolveLaneGeminiKey(cfg: KoreNativeConfig, lane: KoreLaneNum): string {
  const pool = (cfg.geminiApiKeys || []).filter((k) => Boolean(k && k.trim()))
  if (pool.length > 0) {
    return pool[(lane - 1) % pool.length]
  }
  return cfg.geminiApiKey
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] [KoreNative] ${msg}`)
}

function parseLaneList(raw: string): KoreLaneNum[] {
  const set = new Set<KoreLaneNum>()
  for (const token of String(raw || '1').split(',')) {
    const n = Number(token.trim())
    if (n === 2) set.add(2)
    else if (n === 1) set.add(1)
  }
  return set.size > 0 ? Array.from(set) : [1]
}

export function parseCliConfig(argv: string[]): KoreNativeConfig {
  const repoRoot = process.cwd()
  ensureKoreNativeEnvLoaded(repoRoot)

  let mode: KoreNativeMode = 'shadow-only'
  let storeId = Number(process.env.KORE_STORE_ID || '6')
  let storeCode = process.env.KORE_STORE_CODE || 'LACENTRAL'
  let lanes: KoreLaneNum[] = [1]
  let ctsLanes: KoreLaneNum[] | null = null
  let deviceFilter = process.env.KORE_AUDIO_DEVICE || 'USB Audio CODEC'
  let comPort: string | null = process.env.KORE_COM_PORT || 'COM3'
  let invertCts = process.env.KORE_INVERT_CTS === '1'
  let invertDsr = process.env.KORE_INVERT_DSR === '1'
  let invertDcd = process.env.KORE_INVERT_DCD === '1'
  let fallbackDefaultAudio = false
  let broadcastToTabletInShadow = false
  let officialGreetingWavPath: string | undefined = process.env.KORE_OFFICIAL_GREETING_WAV || undefined
  let replayWavPath: string | undefined

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--live':
        mode = 'live'
        break
      case '--shadow-only':
        mode = 'shadow-only'
        break
      case '--replay':
        mode = 'replay'
        replayWavPath = argv[++i]
        break
      case '--store':
        storeId = Number(argv[++i] || '6')
        break
      case '--store-code':
        storeCode = String(argv[++i] || 'LACENTRAL')
        break
      case '--lanes':
        lanes = parseLaneList(argv[++i] || '1')
        break
      case '--cts-lanes':
        ctsLanes = parseLaneList(argv[++i] || '1,2')
        break
      case '--device':
        deviceFilter = String(argv[++i] || 'USB Audio CODEC')
        break
      case '--com':
        comPort = String(argv[++i] || 'COM3')
        break
      case '--no-com':
        comPort = null
        break
      case '--invert-cts':
        invertCts = true
        break
      case '--invert-dsr':
        invertDsr = true
        break
      case '--invert-dcd':
        invertDcd = true
        break
      case '--fallback-default':
        fallbackDefaultAudio = true
        break
      case '--broadcast-shadow':
        broadcastToTabletInShadow = true
        break
      case '--greeting-wav':
        officialGreetingWavPath = String(argv[++i] || '').trim() || undefined
        break
    }
  }

  const standaloneExe = path.join(repoRoot, 'TegKoreAudioIO.exe')
  const publishExe = path.join(
    repoRoot,
    'services',
    'kore-native',
    'audio-io',
    'bin',
    'Release',
    'net8.0-windows',
    'win-x64',
    'publish',
    'TegKoreAudioIO.exe'
  )
  const devExe = path.join(
    repoRoot,
    'services',
    'kore-native',
    'audio-io',
    'bin',
    'Release',
    'net8.0-windows',
    'win-x64',
    'TegKoreAudioIO.exe'
  )
  const pickFreshestExe = (a: string, b: string): string => {
    const aOk = fs.existsSync(a)
    const bOk = fs.existsSync(b)
    if (aOk && bOk) {
      try {
        return fs.statSync(a).mtimeMs >= fs.statSync(b).mtimeMs ? a : b
      } catch {
        return a
      }
    }
    return aOk ? a : b
  }
  const defaultExe = fs.existsSync(standaloneExe)
    ? standaloneExe
    : pickFreshestExe(publishExe, devExe)
  const defaultClipsDir = fs.existsSync(standaloneExe)
    ? path.join(repoRoot, 'cache', 'clips')
    : path.join(repoRoot, 'services', 'kore-native', 'cache', 'clips')

  const rawKeyPool = [
    ...(process.env.GEMINI_API_KEYS || '').split(',').map((k) => k.trim()).filter(Boolean),
    ...(process.env.GEMINI_API_KEY ? [process.env.GEMINI_API_KEY.trim()] : []),
  ]
  const uniqueKeyPool = Array.from(new Set(rawKeyPool))

  return {
    mode,
    storeId,
    storeCode,
    lanes,
    ctsLanes: ctsLanes ?? [...lanes],
    deviceFilter,
    comPort,
    invertCts,
    invertDsr,
    invertDcd,
    fallbackDefaultAudio,
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    geminiApiKey: uniqueKeyPool[0] || '',
    geminiApiKeys: uniqueKeyPool,
    audioIoExePath: process.env.KORE_AUDIO_IO_EXE || defaultExe,
    clipsCacheDir: process.env.KORE_CLIPS_DIR || defaultClipsDir,
    officialGreetingWavPath,
    broadcastToTabletInShadow,
    replayWavPath,
  }
}

export class KoreLaneRunner {
  public readonly transcriber: KoreNativeTranscriber
  public readonly tabletSync: KoreTabletSync
  private carPresent = false
  private manualSessionActive = false
  private sessionActive = false
  private sessionEpoch = 0
  private sessionStartedAtIso = ''
  private sessionStartedMs = 0
  private koreSpeaking = false
  private synthesizingUtteranceId: string | null = null
  private playingUtteranceId: string | null = null
  private activeUtteranceId: string | null = null
  private speakingWatchdog: ReturnType<typeof setTimeout> | null = null
  private midOrderLoopBounceTimer: ReturnType<typeof setTimeout> | null = null
  private pendingClosedAnnouncementTimer: ReturnType<typeof setTimeout> | null = null
  private manualStartIdleTimer: ReturnType<typeof setTimeout> | null = null
  private pendingCoalescePrefix = ''
  private pendingCoalesceAtMs = 0
  private askedPullCloserInCar = false
  private lastPostConfirmSilenceAnchorMs = 0
  private lastTakeoverActivityAtMs = 0
  private speakingDrainResolvers: Array<() => void> = []
  private pendingClose: { epoch: number; utteranceId: string | null; outcome: 'confirmed' | 'cancelled' } | null = null
  private postConfirmGraceTimer: ReturnType<typeof setTimeout> | null = null
  /** v1.5.6/v1.6.0: tras confirmar y mandar a ventanilla, si el auto sigue en el loop (DSR=true), aplica defensa-con-defensa antes de reabrir o rodar a Auto 2. */
  private orderConfirmedAwaitingDeparture = false
  private orderConfirmedAtMs = 0
  private hadConfirmedOrderInSession = false
  private closingUnheardReaskSent = false
  private awaitingClosingUnheardConfirm = false
  private silenceNudgeTimer: ReturnType<typeof setTimeout> | null = null
  private silenceNudgeCount = 0
  private silenceNudgeSkipRetries = 0
  private cartIdleNudgeSent = false
  private cartIdleTurnCount = 0
  private totalIdleNudgesThisCar = 0
  private cartIdleDeferrals = 0
  private pendingSilenceNudgeTimer: ReturnType<typeof setTimeout> | null = null
  private pendingGreetingTimer: ReturnType<typeof setTimeout> | null = null
  private greetingDeferrals = 0
  private pendingNudgeCount = 0
  private pendingNudgeDeferrals = 0
  private lastPendingNudgedAskedAtMs = 0
  private hardwareTakeover = false
  private carTakeoverLatchedUntilDeparture = false
  private remoteTakeover = false
  private autoFallbackTakeover = false
  private consecutiveUnheardCount = 0
  private bargeInCount = 0
  private lastUnheardReplyAtMs = 0
  private lastMicroAckAtMs = 0
  private lastKoreSpeakEndedMs = 0
  private lastKoreSpokenText = ''
  private readonly bargeIn = new BargeInDetector()
  private bargeInMode: KoreBargeInMode = (() => {
    const raw = String(process.env.KORE_BARGE_IN_MODE || 'shadow').trim().toLowerCase()
    return raw === 'live' || raw === 'off' ? raw : 'shadow'
  })()
  private bargeInSorryTimer: ReturnType<typeof setTimeout> | null = null
  private awaitingSpeechAfterBargeIn = false
  private cashierIntervention: KoreCashierInterventionMeta | null = null
  private interimText = ''
  private latenciesMs: number[] = []
  private processingQueue: Promise<void> = Promise.resolve()
  private queuedCustomerTurns = 0

  constructor(
    private readonly lane: KoreLaneNum,
    private readonly cfg: KoreNativeConfig,
    private readonly brain: KoreOrderBrain,
    private readonly voice: KoreVoiceSynth | null,
    private readonly audioIo: AudioIoClient | null,
    sharedSupabase?: SupabaseClient,
    private readonly holidayGate?: StoreHoursHolidayGate
  ) {
    const vocab = buildTacosGavilanCustomVocabulary(brain.menu)
    this.transcriber = new KoreNativeTranscriber({
      apiKey: resolveLaneGeminiKey(cfg, lane),
      customVocabulary: vocab,
      onLog: log,
    })

    const customerStoreName = formatCustomerStoreName(
      { id: cfg.storeId, code: cfg.storeCode, name: brain.store?.name || cfg.storeCode },
      'es'
    )

    this.tabletSync = new KoreTabletSync({
      supabaseUrl: cfg.supabaseUrl,
      supabaseServiceKey: cfg.supabaseServiceKey,
      supabaseClient: sharedSupabase,
      storeId: cfg.storeId,
      storeName: brain.store?.name || `Store #${cfg.storeId}`,
      customerStoreName,
      laneNum: lane,
      taxRatePct: brain.taxRatePct,
      taxIsEstimate: brain.taxIsEstimate,
      enabled: cfg.mode === 'live' || cfg.broadcastToTabletInShadow,
      onRemoteControl: (payload) => this.handleRemoteControl(payload),
      onLog: log,
    })

    this.transcriber.on('error', (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      log(`[Lane ${this.lane}] Transcriber error (handled safely): ${msg}`)
    })

    this.transcriber.on('interim', (text: string) => {
      if (text.trim().length > 0) this.clearBargeInSorryTimer()
      this.interimText = text
      this.clearSilenceNudge()
      this.emitSnapshot()
    })

    this.transcriber.on(
      'final',
      ({
        text,
        lang,
        receivedAtMs,
        pcm16,
        verifiedByHelium,
      }: {
        text: string
        lang: 'es' | 'en' | null
        receivedAtMs: number
        pcm16?: Buffer | null
        verifiedByHelium?: boolean
      }) => {
      this.clearBargeInSorryTimer()
      this.interimText = ''
      this.consecutiveUnheardCount = 0
      this.cartIdleDeferrals = 0
      this.clearSilenceNudge()
      if (!this.sessionActive) return
      const nowFinalMs = Date.now()
      const finalAcoustics = this.transcriber.getLastTurnAcoustics()
      if (this.isCashierTakeoverActive()) {
        const silenceSinceTakeoverMs =
          this.lastTakeoverActivityAtMs > 0 ? Math.max(0, nowFinalMs - this.lastTakeoverActivityAtMs) : 0
        const isStillCashierCue = detectKoreCashierVerbalTakeoverCue(text, true, {
          snrHp85Db: finalAcoustics?.snrHp85Db,
          lowRumbleRatioDb: finalAcoustics?.lowRumbleRatioDb,
        })
        // v1.7.0 (§B.5.2): si DSR permaneció continuo >22 s en silencio tras takeover de Auto 1 y habla Auto 2 con apertura de orden -> rotar a Auto 2!
        if (
          !this.hardwareTakeover &&
          !this.remoteTakeover &&
          this.carPresent &&
          silenceSinceTakeoverMs > POST_TAKEOVER_CAR2_SILENCE_ROLLOVER_MS &&
          !isStillCashierCue &&
          CAR2_NEW_ORDER_OPENER_RE.test(text.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
        ) {
          log(
            `[Lane ${this.lane}] [ContinuousDSR] ${Math.round(silenceSinceTakeoverMs / 1000)}s silence after cashier takeover + Car 2 order opener -> sealing Car 1 & starting Car 2: "${text}"`
          )
          const car1Epoch = this.sessionEpoch
          const car1Outcome: 'confirmed' | 'abandoned' =
            this.brain.order.status === 'confirmed' ? 'confirmed' : 'abandoned'
          this.cancelPendingClose()
          this.processingQueue = this.processingQueue
            .then(() => this.rolloverConfirmedCarToNextCar(text, lang, receivedAtMs, car1Epoch, car1Outcome))
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err)
              log(`[Lane ${this.lane}] takeover rolloverConfirmedCarToNextCar failed (recovered): ${msg}`)
              this.clearSpeakingAndUnmute('rollover_error')
            })
          return
        }
        this.lastTakeoverActivityAtMs = nowFinalMs
        // Mantener transcripción pasiva visible en tableta y BD para aprendizaje continuo sin hablar ni llamar al cerebro
        this.brain.history.push({
          id: `t-${nowFinalMs}-${this.brain.history.length}`,
          role: this.hardwareTakeover || this.remoteTakeover || isStillCashierCue ? 'cashier' : 'customer',
          text,
          final: true,
          at: new Date().toISOString(),
          lang: lang || this.brain.lang,
        })
        this.emitSnapshot('live')
        return
      }
      // Blindaje defensa-con-defensa (v1.7.0 §B.5 & §B.6) cuando la orden ya fue confirmada y el auto sigue en el loop (DSR=true o gracia)
      if ((this.orderConfirmedAwaitingDeparture || this.postConfirmGraceTimer) && this.brain.order.status === 'confirmed') {
        const lastKoreAfterConfirm =
          this.lastKoreSpokenText || [...this.brain.history].reverse().find((h) => h.role === 'kore')?.text || ''
        const refConfirmMs = receivedAtMs > 0 ? receivedAtMs : nowFinalMs
        const msAfterConfirmSpeak = this.koreSpeaking
          ? 0
          : this.lastKoreSpeakEndedMs > 0
            ? Math.max(0, refConfirmMs - this.lastKoreSpeakEndedMs)
            : 999_999
        // v1.7.0 (§B.6.1): evaluar toma verbal de cajera ANTES de stripRecentKoreSelfEchoFromTranscript y sin bloqueo de 1.8 s
        if (
          !this.isLikelyKoreSelfEchoForTakeover(text, lastKoreAfterConfirm, msAfterConfirmSpeak) &&
          detectKoreCashierVerbalTakeoverCue(text, true, {
            lastKoreText: msAfterConfirmSpeak < 3_600 ? lastKoreAfterConfirm : undefined,
            msSinceLastKoreSpeech: msAfterConfirmSpeak,
            snrHp85Db: finalAcoustics?.snrHp85Db,
            lowRumbleRatioDb: finalAcoustics?.lowRumbleRatioDb,
          })
        ) {
          this.triggerCashierTakeover('verbal_cue', text, lang)
          return
        }
        const postConfirmEcho = stripRecentKoreSelfEchoFromTranscript(
          text,
          lastKoreAfterConfirm,
          msAfterConfirmSpeak >= 999_999 ? -1 : msAfterConfirmSpeak
        )
        if (postConfirmEcho.isPureSelfEcho) {
          log(`[Lane ${this.lane}] Dropped pure Kora self-echo: "${text}"`)
          return
        }
        const evalText = postConfirmEcho.cleanedText
        const elapsedMs = this.orderConfirmedAtMs > 0 ? Math.max(0, nowFinalMs - this.orderConfirmedAtMs) : 0
        const silenceAnchor = this.lastPostConfirmSilenceAnchorMs > 0 ? this.lastPostConfirmSilenceAnchorMs : this.orderConfirmedAtMs
        const silenceMs = silenceAnchor > 0 ? Math.max(0, nowFinalMs - silenceAnchor) : elapsedMs
        const decision = shouldReopenConfirmedOrder({
          text: evalText,
          elapsedMs,
          silenceMs,
          existingLineNames: this.brain.order.lines.map((l) => l.name),
          menu: this.brain.menu,
        })

        if (decision === 'ignore') {
          this.lastPostConfirmSilenceAnchorMs = nowFinalMs
          log(
            `[Lane ${this.lane}] [DefenseInDepth] Post-confirm ambiguous/non-edit overhear ignored while awaiting departure: "${text}" (${Math.round(elapsedMs / 1000)}s)`
          )
          return
        }

        if (decision === 'rollover_car2') {
          log(
            `[Lane ${this.lane}] [DefenseInDepth] Car 1 confirmed ${Math.round(elapsedMs / 1000)}s ago (silence=${Math.round(silenceMs / 1000)}s) + Car 2 opener -> sealing Car 1 & starting Car 2: "${text}"`
          )
          const car1Epoch = this.sessionEpoch
          this.orderConfirmedAwaitingDeparture = false
          this.orderConfirmedAtMs = 0
          this.lastPostConfirmSilenceAnchorMs = 0
          this.cancelPendingClose()
          this.processingQueue = this.processingQueue
            .then(() => this.rolloverConfirmedCarToNextCar(text, lang, receivedAtMs, car1Epoch, 'confirmed'))
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err)
              log(`[Lane ${this.lane}] rolloverConfirmedCarToNextCar failed (recovered): ${msg}`)
              this.clearSpeakingAndUnmute('rollover_error')
            })
          return
        }

        log(
          `[Lane ${this.lane}] [DefenseInDepth] ${decision === 'reopen_suborder' ? 'NEXT_SUBORDER' : 'Actionable add/edit/question'} within ${Math.round(elapsedMs / 1000)}s -> reopening Car 1: "${text}"`
        )
        this.orderConfirmedAwaitingDeparture = false
        this.orderConfirmedAtMs = 0
        this.lastPostConfirmSilenceAnchorMs = 0
        this.brain.order = { ...this.brain.order, status: 'building' }
      }
      this.cancelPendingClose()
      const turnEpoch = this.sessionEpoch
      this.queuedCustomerTurns += 1
      this.processingQueue = this.processingQueue
        .then(async () => {
          this.queuedCustomerTurns = Math.max(0, this.queuedCustomerTurns - 1)
          await this.handleCustomerUtterance(text, lang, receivedAtMs, turnEpoch, pcm16 ?? null, Boolean(verifiedByHelium))
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          log(`[Lane ${this.lane}] handleCustomerUtterance failed (recovered): ${msg}`)
          this.clearSpeakingAndUnmute('utterance_error')
        })
    })

    // Recuperación #1018 (v1.4.2): si el cliente habló (>= 480 ms VAD) pero Google devolvió vacío tras flush,
    // responder en 1 ms RAM con `repeat_es`/`repeat_en` (y al 2.º consecutivo transferir limpio a cajera).
    this.transcriber.on('speech_unheard', (ev: SpeechUnheardEvent) => {
      const { durationMs } = ev
      // v1.7.1 (A6): limpiar cualquier prefijo pendiente de coalescencia tras tramo ininteligible
      this.pendingCoalescePrefix = ''
      this.pendingCoalesceAtMs = 0
      // v1.7.1 (Live Fix #3): si un auto recién llegó y el ruido de motor/freno disparó [NO_SPEECH] antes de saludar,
      // emitir el saludo oficial "Bienvenido a Tacos Gavilan" en vez de abrir con "Disculpe, ¿me podría repetir eso?"!
      const hasAnyTurnSoFar = this.brain.history.some(
        (h) => h.role === 'kore' || h.role === 'customer' || h.role === 'cashier'
      )
      if (!hasAnyTurnSoFar && this.sessionActive && this.cfg.mode === 'live' && !this.koreSpeaking && !this.isCashierTakeoverActive()) {
        this.clearPendingGreetingTimer()
        const greetEpoch = this.sessionEpoch
        this.processingQueue = this.processingQueue
          .then(() => this.speakGreeting(greetEpoch, true))
          .catch(() => {})
        return
      }
      const isClosingReaskCandidate =
        Boolean(ev.closingState || this.isClosingTurnPromptActive()) &&
        this.brain.order.lines.length > 0 &&
        !this.brain.pending &&
        (!this.closingUnheardReaskSent || Boolean(ev.suggestedReplyText && ev.suggestedReplyText !== resolveClosingUnheardPrompt(this.brain.lang).text))
      const minCooldownMs = isClosingReaskCandidate ? 1_500 : 9_000
      if (
        !this.sessionActive ||
        this.cfg.mode !== 'live' ||
        !this.voice ||
        this.koreSpeaking ||
        this.isCashierTakeoverActive() ||
        this.orderConfirmedAwaitingDeparture ||
        this.postConfirmGraceTimer ||
        Date.now() - this.lastUnheardReplyAtMs < minCooldownMs
      ) {
        return
      }
      this.clearSilenceNudge()
      const turnEpoch = this.sessionEpoch
      this.processingQueue = this.processingQueue
        .then(async () => {
          const closingNow =
            Boolean(ev.closingState || this.isClosingTurnPromptActive()) &&
            this.brain.order.lines.length > 0 &&
            !this.brain.pending &&
            (!this.closingUnheardReaskSent || Boolean(ev.suggestedReplyText && ev.suggestedReplyText !== resolveClosingUnheardPrompt(this.brain.lang).text))
          const cooldownNow = closingNow ? 1_500 : 9_000
          if (
            !this.sessionActive ||
            this.sessionEpoch !== turnEpoch ||
            this.koreSpeaking ||
            this.isCashierTakeoverActive() ||
            this.orderConfirmedAwaitingDeparture ||
            this.postConfirmGraceTimer ||
            this.transcriber.isSpeechActiveRecently(1_200) ||
            Date.now() - this.lastUnheardReplyAtMs < cooldownNow ||
            !this.voice
          ) {
            return
          }
          this.lastUnheardReplyAtMs = Date.now()
          const lang = this.brain.lang
          if (closingNow) {
            const defaultClosing = resolveClosingUnheardPrompt(lang)
            const isCustomSecond = Boolean(ev.suggestedReplyText && ev.suggestedReplyText !== defaultClosing.text)
            const closingPrompt = isCustomSecond ? String(ev.suggestedReplyText) : defaultClosing.text
            const closingClipKey = isCustomSecond ? undefined : defaultClosing.clipKey
            log(`[Lane ${this.lane}] SPEECH_UNHEARD_CLOSING (${durationMs}ms) -> ${isCustomSecond ? '2ND' : '1-SHOT'} "${closingPrompt}" (${closingClipKey || 'tts'})`)
            const uttId = this.nextUtteranceId('unheard-closing')
            this.synthesizingUtteranceId = uttId
            const spClose = await this.voice.speak(this.lane, closingPrompt, {
              clipKey: closingClipKey,
              utteranceId: uttId,
              lang,
              onBeforeFirstAudioChunk: () => {
                if (
                  !this.sessionActive ||
                  this.sessionEpoch !== turnEpoch ||
                  this.isCashierTakeoverActive() ||
                  this.hasIncomingCustomerSpeechPrePlayback()
                ) {
                  return false
                }
                this.commitPlaybackStarted(uttId, computeSpeakingWatchdogMs(closingPrompt))
                this.emitSnapshot('live')
                return true
              },
            })
            this.synthesizingUtteranceId = null
            if (this.sessionEpoch !== turnEpoch) return
            if (spClose.emittedAudio) {
              this.closingUnheardReaskSent = true
              this.awaitingClosingUnheardConfirm = true
              this.lastKoreSpokenText = closingPrompt
              this.transcriber.setLastAssistantPrompt(closingPrompt)
              this.transcriber.setActiveExpectation({
                kind: 'close_condiments',
                lastKoreText: closingPrompt,
                lang,
                afterClosingPrompt: true,
              })
              this.brain.history.push({
                id: `k-unheard-close-${Date.now()}`,
                role: 'kore',
                text: closingPrompt,
                final: true,
                at: new Date().toISOString(),
                lang,
              })
              this.emitSnapshot('live')
            }
            if (!spClose.emittedAudio || spClose.cancelled || !this.audioIo) {
              this.clearSpeakingAndUnmute('unheard_closing_done')
              this.emitSnapshot('live')
            }
            return
          }
          const unheardAcoustics =
            (ev as { acoustics?: PullCloserAcousticsInput | null }).acoustics ??
            (this.transcriber as { getLastTurnAcoustics?: () => PullCloserAcousticsInput | null }).getLastTurnAcoustics?.() ??
            null
          const isGenuineLowSnrFarSpeech = Boolean(
            unheardAcoustics &&
              unheardAcoustics.speechP90DbFs < -36 &&
              unheardAcoustics.snrHp85Db < 11 &&
              unheardAcoustics.speechPeakDbFs < -22
          )
          const customerTurnsSoFar = this.brain.history.filter((h) => h.role === 'customer').length
          // v1.8.1 (152102 @ 00:15): en Turno 1 con carrito vacío y sin aclaración pendiente, si Dual-Ear devolvió
          // [NO_SPEECH] por murmullo lejano dentro de la cabina (< -18 dBFS, conductor hablando con copiloto),
          // esperar en silencio la 1.ª vez en lugar de interrumpir con "Disculpe, ¿me podría repetir eso?".
          if (
            customerTurnsSoFar === 0 &&
            this.brain.order.lines.length === 0 &&
            !this.brain.pending &&
            this.consecutiveUnheardCount === 0 &&
            (!unheardAcoustics || unheardAcoustics.speechPeakDbFs < -18.0)
          ) {
            this.consecutiveUnheardCount = 1
            log(
              `[Lane ${this.lane}] SPEECH_UNHEARD Turn-1 faint cabin chatter (${durationMs}ms, peakDb=${unheardAcoustics ? unheardAcoustics.speechPeakDbFs.toFixed(1) : 'n/a'}) -> holding silently once`
            )
            return
          }
          this.consecutiveUnheardCount += 1
          // v1.7.0 (§B.4.2): máx. 1× pull_closer por auto; en un 2.º fallo genuino <11 dB o 3.er unheard consecutivo -> auto-handoff a cajera!
          const isHandoff =
            this.consecutiveUnheardCount >= 3 || (isGenuineLowSnrFarSpeech && this.askedPullCloserInCar)
          const askPullCloser =
            !isHandoff &&
            shouldAskCustomerToPullCloserToScreen({
              turnIndex: customerTurnsSoFar + 1,
              cartLineCount: this.brain.order.lines.length,
              acoustics: unheardAcoustics,
              hadNoActionOrUnheard: true,
              isLiveMode: this.cfg.mode === 'live',
              askedPullCloserInCar: this.askedPullCloserInCar,
            })
          const clipKey = isHandoff
            ? lang === 'en'
              ? 'handoff_en'
              : 'handoff_es'
            : askPullCloser
              ? lang === 'en'
                ? 'repeat_pull_screen_en'
                : 'repeat_pull_screen_es'
              : undefined
          const replyText = isHandoff
            ? lang === 'en'
              ? 'One quick second, a team member will be right with you.'
              : 'Permítame un segundito, enseguida le atiende mi compañera.'
            : askPullCloser
              ? lang === 'en'
                ? PULL_CLOSER_SCREEN_EN
                : PULL_CLOSER_SCREEN_ES
              : lang === 'en'
                ? REPEAT_NOISE_REPLY_EN
                : REPEAT_NOISE_REPLY_ES
          log(
            `[Lane ${this.lane}] SPEECH_UNHEARD (${durationMs}ms, count=${this.consecutiveUnheardCount}, snr=${unheardAcoustics ? unheardAcoustics.snrHp85Db.toFixed(1) : 'n/a'}dB, peakDb=${unheardAcoustics ? unheardAcoustics.speechPeakDbFs.toFixed(1) : 'n/a'}) -> ${isHandoff ? 'AUTO-HANDOFF' : askPullCloser ? 'REPEAT_PULL_CLOSER' : 'REPEAT_NEUTRAL'} (${clipKey || 'tts'})`
          )
          const uttId = this.nextUtteranceId(isHandoff ? 'unheard-handoff' : 'unheard-repeat')
          this.synthesizingUtteranceId = uttId
          const sp = await this.voice.speak(this.lane, replyText, {
            clipKey,
            utteranceId: uttId,
            lang,
            onBeforeFirstAudioChunk: () => {
              if (!this.sessionActive || this.sessionEpoch !== turnEpoch) return false
              if (!isHandoff && (this.isCashierTakeoverActive() || this.hasIncomingCustomerSpeechPrePlayback())) {
                return false
              }
              this.commitPlaybackStarted(uttId, computeSpeakingWatchdogMs(replyText))
              this.emitSnapshot('live')
              return true
            },
          })
          this.synthesizingUtteranceId = null
          log(
            `[Lane ${this.lane}] TTS ttfa=${sp.ttfaMs}ms model=${sp.modelUsed || '-'} cache=${sp.fromCache} emitted=${sp.emittedAudio} cancelled=${sp.cancelled}`
          )
          if (this.sessionEpoch !== turnEpoch) return
          if (sp.emittedAudio) {
            if (askPullCloser) this.askedPullCloserInCar = true
            this.lastKoreSpokenText = replyText
            this.transcriber?.setLastAssistantPrompt(replyText)
            this.brain.history.push({
              id: `k-unheard-${Date.now()}`,
              role: 'kore',
              text: replyText,
              final: true,
              at: new Date().toISOString(),
              lang,
            })
            this.emitSnapshot('live')
          } else if (!isHandoff) {
            this.consecutiveUnheardCount = Math.max(0, this.consecutiveUnheardCount - 1)
          }
          if (!sp.emittedAudio || sp.cancelled || !this.audioIo) {
            this.clearSpeakingAndUnmute('unheard_done')
            this.emitSnapshot('live')
          }
          if (isHandoff) {
            this.autoFallbackTakeover = true
            this.carTakeoverLatchedUntilDeparture = true
            this.lastTakeoverActivityAtMs = Date.now()
            this.recordCashierTakeoverStart('verbal_cue')
            this.emitSnapshot('live')
          }
        })
        .catch(() => this.clearSpeakingAndUnmute('unheard_err'))
    })
  }

  public isLaneBusy(): boolean {
    return this.carPresent || this.sessionActive || this.koreSpeaking || this.manualSessionActive
  }

  public isCashierTakeoverActive(): boolean {
    return (
      this.hardwareTakeover ||
      this.carTakeoverLatchedUntilDeparture ||
      this.remoteTakeover ||
      this.autoFallbackTakeover
    )
  }

  public getDebugState() {
    return {
      lane: this.lane,
      carPresent: this.carPresent,
      manualSessionActive: this.manualSessionActive,
      sessionActive: this.sessionActive,
      sessionEpoch: this.sessionEpoch,
      koreSpeaking: this.koreSpeaking,
      micMuted: this.transcriber.isMuted,
      cashierTakeover: this.isCashierTakeoverActive(),
      carTakeoverLatched: this.carTakeoverLatchedUntilDeparture,
      pendingClose: Boolean(this.pendingClose),
      activeUtteranceId: this.activeUtteranceId,
    }
  }

  public async init(): Promise<void> {
    await this.tabletSync.connect()
    this.emitSnapshot('idle')
  }

  private nextUtteranceId(tag: string): string {
    return `utt-L${this.lane}-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  }

  private clearPendingGreetingTimer(): void {
    if (this.pendingGreetingTimer) {
      clearTimeout(this.pendingGreetingTimer)
      this.pendingGreetingTimer = null
    }
  }

  private clearManualStartIdleTimer(): void {
    if (this.manualStartIdleTimer) {
      clearTimeout(this.manualStartIdleTimer)
      this.manualStartIdleTimer = null
    }
  }

  private armManualStartIdleTimer(expectedEpoch: number, delayMs: number, reason: string): void {
    this.clearManualStartIdleTimer()
    if (!this.manualSessionActive) return
    this.manualStartIdleTimer = setTimeout(() => {
      this.manualStartIdleTimer = null
      if (!this.sessionActive || this.sessionEpoch !== expectedEpoch || !this.manualSessionActive) return
      const hasHumanTurn = this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')
      if (hasHumanTurn || this.brain.order.lines.length > 0 || this.isCashierTakeoverActive()) return
      log(`[Lane ${this.lane}] Manual remote_control 'start' had no customer speech (${reason}) -> auto-closing empty session`)
      this.manualSessionActive = false
      this.carPresent = false
      void this.onCarDeparted()
    }, delayMs)
  }

  private clearSilenceNudge(): void {
    if (this.silenceNudgeTimer) {
      clearTimeout(this.silenceNudgeTimer)
      this.silenceNudgeTimer = null
    }
    if (this.pendingSilenceNudgeTimer) {
      clearTimeout(this.pendingSilenceNudgeTimer)
      this.pendingSilenceNudgeTimer = null
    }
  }

  /**
   * Recuperación anti-silencio en aclaración pendiente (v1.6.3):
   * - Si Kora preguntó Regular/Super, carne, tamaño, tortilla, etc., re-pregunta a los 10 s con contexto del platillo.
   * - Si detecta ruido exterior justo a los 10 s, reintenta en 6 s (hasta 2×) en vez de morir en silencio como en f3007cfe.
   * - Si aún sigue callado tras +14 s, lanza un único check amable "¿Me alcanza a escuchar?".
   */
  private armPendingSilenceNudge(expectedEpoch: number, overrideDelayMs?: number): void {
    if (this.pendingSilenceNudgeTimer) {
      clearTimeout(this.pendingSilenceNudgeTimer)
      this.pendingSilenceNudgeTimer = null
    }
    const pendingNow = this.brain.pending
    if (!pendingNow || this.cfg.mode !== 'live' || !this.voice || this.isCashierTakeoverActive() || this.pendingClose) {
      return
    }
    const askedAt = pendingNow.askedAtMs
    if (askedAt !== this.lastPendingNudgedAskedAtMs) {
      this.lastPendingNudgedAskedAtMs = askedAt
      this.pendingNudgeCount = 0
      this.pendingNudgeDeferrals = 0
    }
    if (this.pendingNudgeCount >= 2) return
    const nextStep: 1 | 2 = this.pendingNudgeCount === 0 ? 1 : 2
    const lastCustomerText =
      [...this.brain.history].reverse().find((h) => h.role === 'customer')?.text || ''
    const lastKoreText =
      [...this.brain.history].reverse().find((h) => h.role === 'kore')?.text || ''
    const iceBreaker = resolveContextualSilenceIceBreaker({
      lang: this.brain.lang,
      orderLinesCount: this.brain.order.lines.length,
      hasAnyDrinkLine: false,
      hasCustomerTurn: true,
      lastKoreText,
      lastCustomerText,
      pending: pendingNow,
      nudgeStep: nextStep,
    })
    const delayMs = overrideDelayMs ?? iceBreaker.delayMs
    this.pendingSilenceNudgeTimer = setTimeout(() => {
      this.pendingSilenceNudgeTimer = null
      const curPending = this.brain.pending
      if (
        !this.sessionActive ||
        this.sessionEpoch !== expectedEpoch ||
        this.isCashierTakeoverActive() ||
        this.koreSpeaking ||
        this.pendingClose ||
        !curPending ||
        curPending.askedAtMs !== askedAt ||
        this.pendingNudgeCount >= 2 ||
        !this.voice
      ) {
        return
      }
      let forcedPendingPastVad = false
      if (this.transcriber.isSpeechActiveRecently(2_500) || this.transcriber.isRescueInFlight()) {
        if (this.pendingNudgeDeferrals < MAX_PENDING_NUDGE_DEFERRALS) {
          this.pendingNudgeDeferrals += 1
          log(
            `[Lane ${this.lane}] Pending silence recovery deferred (speech detected) -> retrying in ${PENDING_NUDGE_RETRY_MS}ms (${this.pendingNudgeDeferrals}/${MAX_PENDING_NUDGE_DEFERRALS})`
          )
          this.armPendingSilenceNudge(expectedEpoch, PENDING_NUDGE_RETRY_MS)
          return
        }
        if (this.interimText.trim().length === 0 && !this.transcriber.isRescueInFlight()) {
          forcedPendingPastVad = true
          this.transcriber.flushTurn()
          log(`[Lane ${this.lane}] Pending silence recovery forcing emit after ${this.pendingNudgeDeferrals}/${MAX_PENDING_NUDGE_DEFERRALS} VAD deferrals`)
        } else {
          log(`[Lane ${this.lane}] Pending silence recovery skipped — max defer retries reached`)
          return
        }
      }
      this.pendingNudgeDeferrals = 0
      this.pendingNudgeCount += 1
      const reprompt = iceBreaker.text
      log(
        `[Lane ${this.lane}] Pending silence recovery #${this.pendingNudgeCount} (${delayMs}ms, kind=${curPending.kind}) -> "${reprompt}"`
      )
      this.processingQueue = this.processingQueue
        .then(async () => {
          if (
            !this.sessionActive ||
            this.sessionEpoch !== expectedEpoch ||
            this.isCashierTakeoverActive() ||
            this.koreSpeaking ||
            !this.brain.pending ||
            this.brain.pending.askedAtMs !== askedAt ||
            !this.voice
          ) {
            return
          }
          if (
            (!forcedPendingPastVad && (this.transcriber.isSpeechActiveRecently(2_500) || this.transcriber.isRescueInFlight())) ||
            (forcedPendingPastVad && (this.interimText.trim().length > 0 || this.transcriber.isRescueInFlight()))
          ) {
            if (this.pendingNudgeDeferrals < MAX_PENDING_NUDGE_DEFERRALS) {
              this.pendingNudgeCount = Math.max(0, this.pendingNudgeCount - 1)
              this.pendingNudgeDeferrals += 1
              this.armPendingSilenceNudge(expectedEpoch, PENDING_NUDGE_RETRY_MS)
            }
            return
          }
          const uttId = this.nextUtteranceId('pending-nudge')
          this.synthesizingUtteranceId = uttId
          const sp = await this.voice.speak(this.lane, reprompt, {
            utteranceId: uttId,
            lang: this.brain.lang,
            onBeforeFirstAudioChunk: () => {
              if (
                !this.sessionActive ||
                this.sessionEpoch !== expectedEpoch ||
                this.isCashierTakeoverActive() ||
                !this.brain.pending ||
                this.brain.pending.askedAtMs !== askedAt ||
                this.hasIncomingCustomerSpeechPrePlayback()
              ) {
                return false
              }
              this.commitPlaybackStarted(uttId, computeSpeakingWatchdogMs(reprompt))
              this.emitSnapshot('live')
              return true
            },
          })
          this.synthesizingUtteranceId = null
          if (this.sessionEpoch !== expectedEpoch) return
          if (sp.emittedAudio) {
            this.lastKoreSpokenText = reprompt
            this.transcriber?.setLastAssistantPrompt(reprompt)
            this.brain.history.push({
              id: `k-pnudge-${Date.now()}`,
              role: 'kore',
              text: reprompt,
              final: true,
              at: new Date().toISOString(),
              lang: this.brain.lang,
            })
            this.emitSnapshot('live')
          } else {
            this.pendingNudgeCount = Math.max(0, this.pendingNudgeCount - 1)
          }
          if (!sp.emittedAudio || sp.cancelled || !this.audioIo) {
            this.clearSpeakingAndUnmute('pending_nudge_done')
            this.emitSnapshot('live')
            if (sp.emittedAudio && this.pendingNudgeCount < 2 && this.brain.pending?.askedAtMs === askedAt) {
              this.armPendingSilenceNudge(expectedEpoch)
            }
          }
        })
        .catch(() => this.clearSpeakingAndUnmute('pending_nudge_err'))
    }, delayMs)
  }

  private isClosingTurnPromptActive(): boolean {
    const lastKoreText = [...this.brain.history].reverse().find((h) => h.role === 'kore')?.text || ''
    if (!lastKoreText) return false
    if (
      /(?:¿\s*alguna\s+bebida(?:\s+o\s+postre)?[^?]*|¿\s*alg[uú]n\s+postre[^?]*|¿\s*algo\s+de\s+tomar|any\s+drink(?:\s+or\s+dessert)?[^?]*|any\s+dessert[^?]*|anything\s+to\s+drink)\s*\?\s*$/i.test(
        lastKoreText
      )
    ) {
      return true
    }
    return isClosingTurnExpectation({ kind: 'open_menu', lastKoreText })
  }

  private armSilenceNudge(expectedEpoch: number, overrideDelayMs?: number): void {
    this.clearSilenceNudge()
    if (this.silenceNudgeCount >= 2 || this.cfg.mode !== 'live' || !this.voice) return
    const isFinalNudge = this.silenceNudgeCount === 1
    const delayMs = overrideDelayMs ?? (isFinalNudge ? SILENCE_NUDGE_FINAL_MS : SILENCE_NUDGE_MS)
    this.silenceNudgeTimer = setTimeout(() => {
      this.silenceNudgeTimer = null
      if (
        !this.sessionActive ||
        this.sessionEpoch !== expectedEpoch ||
        this.cfg.mode !== 'live' ||
        !this.voice ||
        this.isCashierTakeoverActive() ||
        this.koreSpeaking ||
        this.silenceNudgeCount >= 2
      ) {
        return
      }
      const hasHumanTurn = this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')
      if (hasHumanTurn || this.brain.order.lines.length > 0) return
      let forcedPastVadRumble = false
      if (this.transcriber.isSpeechActiveRecently(2_500) || this.transcriber.isRescueInFlight()) {
        if (this.silenceNudgeSkipRetries < MAX_EMPTY_CART_VAD_DEFERRALS) {
          this.silenceNudgeSkipRetries += 1
          log(
            `[Lane ${this.lane}] Silence nudge #${this.silenceNudgeCount + 1} deferred (speech detected) -> retrying in ${EMPTY_CART_VAD_RETRY_MS}ms (${this.silenceNudgeSkipRetries}/${MAX_EMPTY_CART_VAD_DEFERRALS})`
          )
          this.armSilenceNudge(expectedEpoch, EMPTY_CART_VAD_RETRY_MS)
          return
        }
        if (this.interimText.trim().length > 0) {
          return
        }
        forcedPastVadRumble = true
        this.transcriber.flushTurn()
        log(
          `[Lane ${this.lane}] Silence nudge #${this.silenceNudgeCount + 1} forcing prompt after ${this.silenceNudgeSkipRetries}/${MAX_EMPTY_CART_VAD_DEFERRALS} empty-cart VAD deferrals (engine rumble guard)`
        )
      }
      this.silenceNudgeSkipRetries = 0
      const nudgeNumber = ++this.silenceNudgeCount
      const isSecondPrompt = nudgeNumber === 1
      const ib = resolveContextualSilenceIceBreaker({
        lang: 'es',
        orderLinesCount: 0,
        hasAnyDrinkLine: false,
        hasCustomerTurn: false,
        lastKoreText: '',
        lastCustomerText: '',
        pending: null,
        nudgeStep: isSecondPrompt ? 1 : 2,
      })
      log(`[Lane ${this.lane}] Silence nudge #${nudgeNumber} (${nudgeNumber === 1 ? '2nd' : '3rd'} overall, after ${delayMs}ms) -> "${ib.text}"`)
      this.processingQueue = this.processingQueue
        .then(async () => {
          if (
            !this.sessionActive ||
            this.sessionEpoch !== expectedEpoch ||
            this.isCashierTakeoverActive() ||
            this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier') ||
            (!forcedPastVadRumble && (this.transcriber.isSpeechActiveRecently(2_500) || this.transcriber.isRescueInFlight())) ||
            (forcedPastVadRumble && (this.interimText.trim().length > 0 || this.transcriber.isRescueInFlight())) ||
            !this.voice
          ) {
            return
          }
          const uttId = this.nextUtteranceId(isSecondPrompt ? 'nudge' : 'nudge-final')
          this.synthesizingUtteranceId = uttId
          const sp = await this.voice.speak(this.lane, ib.text, {
            clipKey: ib.clipKey,
            utteranceId: uttId,
            lang: 'es',
            onBeforeFirstAudioChunk: () => {
              if (
                !this.sessionActive ||
                this.sessionEpoch !== expectedEpoch ||
                this.isCashierTakeoverActive() ||
                this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier') ||
                this.hasIncomingCustomerSpeechPrePlayback()
              ) {
                return false
              }
              this.commitPlaybackStarted(uttId, computeSpeakingWatchdogMs(ib.text))
              this.emitSnapshot('live')
              return true
            },
          })
          this.synthesizingUtteranceId = null
          if (this.sessionEpoch !== expectedEpoch) return
          if (sp.emittedAudio) {
            this.lastKoreSpokenText = ib.text
            this.transcriber?.setLastAssistantPrompt(ib.text)
            this.brain.history.push({
              id: `k-nudge-${Date.now()}`,
              role: 'kore',
              text: ib.text,
              final: true,
              at: new Date().toISOString(),
              lang: 'es',
            })
            this.emitSnapshot('live')
          } else {
            this.silenceNudgeCount = Math.max(0, this.silenceNudgeCount - 1)
          }
          if (!sp.emittedAudio || sp.cancelled || !this.audioIo) {
            this.clearSpeakingAndUnmute('nudge_done')
            this.emitSnapshot('live')
            if (
              sp.emittedAudio &&
              isSecondPrompt &&
              !this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')
            ) {
              this.armSilenceNudge(expectedEpoch)
            } else if (
              sp.emittedAudio &&
              !isSecondPrompt &&
              this.manualSessionActive &&
              !this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')
            ) {
              this.armManualStartIdleTimer(expectedEpoch, MANUAL_START_EMPTY_IDLE_MS, 'after_final_nudge')
            }
          }
        })
        .catch(() => this.clearSpeakingAndUnmute('nudge_err'))
    }, delayMs)
  }

  /**
   * Rompe-hielos contextual (v1.6.3):
   * - Cubre saludo sin pedido (`empty_after_greeting`, ej. "Good morning."), `"un momento"`,
   *   pregunta de bebidas (`487c6918`), órdenes separadas y cierre (`7823c601`).
   * - Reinicia por cada nuevo turno del cliente (tope `MAX_IDLE_NUDGES_PER_CAR = 6` por auto).
   * - Siempre cuenta silencio REAL a partir de `playback_done`.
   */
  private armCartIdleNudge(expectedEpoch: number, overrideDelayMs?: number): void {
    this.clearSilenceNudge()
    if (
      this.cartIdleTurnCount >= 2 ||
      this.totalIdleNudgesThisCar >= MAX_IDLE_NUDGES_PER_CAR ||
      this.cfg.mode !== 'live' ||
      !this.voice ||
      this.orderConfirmedAwaitingDeparture ||
      this.pendingClose ||
      this.brain.pending
    ) {
      return
    }
    const hasCustomerTurn = this.brain.history.some((h) => h.role === 'customer')
    if (!hasCustomerTurn && this.brain.order.lines.length === 0) return

    const lastKoreText = [...this.brain.history].reverse().find((h) => h.role === 'kore')?.text || ''
    const lastCustomerText = [...this.brain.history].reverse().find((h) => h.role === 'customer')?.text || ''
    const hasAnyDrinkLine = this.brain.order.lines.some((l) =>
      /\b(?:horchata|jamaica|tamarindo|pina|piña|melon|sandia|fresa|limon|agua|coke|coca|sprite|fanta|champurrado|coffee|cafe|café|tea|drink|soda|bottle|jarrito|bottled)\b/i.test(
        `${l.name} ${l.category || ''}`
      )
    )
    const maxSubOrder = this.brain.order.lines.reduce((m, l) => Math.max(m, l.subOrder ?? 1), 1)
    const nextStep: 1 | 2 = this.cartIdleTurnCount === 0 ? 1 : 2
    const ib = resolveContextualSilenceIceBreaker({
      lang: this.brain.lang,
      orderLinesCount: this.brain.order.lines.length,
      hasAnyDrinkLine,
      hasCustomerTurn,
      lastKoreText,
      lastCustomerText,
      pending: null,
      activeSubOrder: maxSubOrder,
      nudgeStep: nextStep,
    })
    const delayMs = overrideDelayMs ?? ib.delayMs
    this.silenceNudgeTimer = setTimeout(() => {
      this.silenceNudgeTimer = null
      if (
        !this.sessionActive ||
        this.sessionEpoch !== expectedEpoch ||
        this.isCashierTakeoverActive() ||
        this.koreSpeaking ||
        this.cartIdleTurnCount >= 2 ||
        this.totalIdleNudgesThisCar >= MAX_IDLE_NUDGES_PER_CAR ||
        this.orderConfirmedAwaitingDeparture ||
        this.pendingClose ||
        this.brain.pending
      ) {
        return
      }
      let forcedEmptyCartPastVad = false
      const maxDeferralsHere =
        this.brain.order.lines.length === 0 ? MAX_EMPTY_CART_VAD_DEFERRALS : MAX_CART_IDLE_DEFERRALS
      if (this.transcriber.isSpeechActiveRecently(2_500) || this.transcriber.isRescueInFlight()) {
        if (this.cartIdleDeferrals < maxDeferralsHere) {
          this.cartIdleDeferrals += 1
          const retryDelay =
            this.brain.order.lines.length === 0 ? EMPTY_CART_VAD_RETRY_MS : CART_IDLE_RETRY_MS
          log(
            `[Lane ${this.lane}] Contextual ice-breaker (${ib.stage}) deferred (speech detected) -> retrying in ${retryDelay}ms (${this.cartIdleDeferrals}/${maxDeferralsHere})`
          )
          this.armCartIdleNudge(expectedEpoch, retryDelay)
          return
        }
        if (this.interimText.trim().length === 0 && !this.transcriber.isRescueInFlight()) {
          forcedEmptyCartPastVad = true
          this.transcriber.flushTurn()
          log(
            `[Lane ${this.lane}] Contextual ice-breaker (${ib.stage}) forcing prompt after ${this.cartIdleDeferrals}/${maxDeferralsHere} VAD deferrals`
          )
        } else {
          log(`[Lane ${this.lane}] Contextual ice-breaker skipped — max defer retries (${maxDeferralsHere}) reached`)
          return
        }
      }
      this.cartIdleDeferrals = 0
      this.cartIdleTurnCount += 1
      this.totalIdleNudgesThisCar += 1
      this.cartIdleNudgeSent = this.cartIdleTurnCount >= 2
      log(`[Lane ${this.lane}] Contextual ice-breaker #${this.cartIdleTurnCount} (${ib.stage}, ${delayMs}ms) -> "${ib.text}"`)
      this.processingQueue = this.processingQueue
        .then(async () => {
          if (
            !this.sessionActive ||
            this.sessionEpoch !== expectedEpoch ||
            this.isCashierTakeoverActive() ||
            this.koreSpeaking ||
            (!forcedEmptyCartPastVad && (this.transcriber.isSpeechActiveRecently(2_500) || this.transcriber.isRescueInFlight())) ||
            (forcedEmptyCartPastVad && (this.interimText.trim().length > 0 || this.transcriber.isRescueInFlight())) ||
            this.brain.pending ||
            !this.voice
          ) {
            return
          }
          const uttId = this.nextUtteranceId(`idle-${ib.stage}`)
          this.synthesizingUtteranceId = uttId
          const sp = await this.voice.speak(this.lane, ib.text, {
            clipKey: ib.clipKey,
            utteranceId: uttId,
            lang: this.brain.lang,
            onBeforeFirstAudioChunk: () => {
              if (
                !this.sessionActive ||
                this.sessionEpoch !== expectedEpoch ||
                this.isCashierTakeoverActive() ||
                this.brain.pending !== null ||
                this.hasIncomingCustomerSpeechPrePlayback()
              ) {
                return false
              }
              this.commitPlaybackStarted(uttId, computeSpeakingWatchdogMs(ib.text))
              this.emitSnapshot('live')
              return true
            },
          })
          this.synthesizingUtteranceId = null
          if (this.sessionEpoch !== expectedEpoch) return
          if (sp.emittedAudio) {
            this.lastKoreSpokenText = ib.text
            this.transcriber?.setLastAssistantPrompt(ib.text)
            this.brain.history.push({
              id: `k-cidle-${Date.now()}`,
              role: 'kore',
              text: ib.text,
              final: true,
              at: new Date().toISOString(),
              lang: this.brain.lang,
            })
            this.emitSnapshot('live')
          } else {
            this.cartIdleTurnCount = Math.max(0, this.cartIdleTurnCount - 1)
            this.totalIdleNudgesThisCar = Math.max(0, this.totalIdleNudgesThisCar - 1)
            this.cartIdleNudgeSent = this.cartIdleTurnCount >= 2
          }
          if (!sp.emittedAudio || sp.cancelled || !this.audioIo) {
            this.clearSpeakingAndUnmute('cart_idle_done')
            this.emitSnapshot('live')
            if (sp.emittedAudio && this.cartIdleTurnCount < 2 && this.totalIdleNudgesThisCar < MAX_IDLE_NUDGES_PER_CAR) {
              this.armCartIdleNudge(expectedEpoch)
            }
          }
        })
        .catch(() => this.clearSpeakingAndUnmute('cart_idle_err'))
    }, delayMs)
  }

  private cancelPendingClose(): void {
    this.pendingClose = null
    if (this.postConfirmGraceTimer) {
      clearTimeout(this.postConfirmGraceTimer)
      this.postConfirmGraceTimer = null
    }
  }

  private recordCashierTakeoverStart(source: 'headset_signal' | 'manual_button' | 'verbal_cue'): void {
    const nowIso = new Date().toISOString()
    this.lastTakeoverActivityAtMs = Date.now()
    if (!this.cashierIntervention) {
      this.cashierIntervention = {
        triggered: true,
        triggerSource: source,
        triggeredAt: nowIso,
        resumedToKoreCount: 0,
        cashierTurnCount: 1,
      }
    } else {
      this.cashierIntervention.triggered = true
      this.cashierIntervention.cashierTurnCount += 1
      if (!this.cashierIntervention.triggeredAt) this.cashierIntervention.triggeredAt = nowIso
      if (!this.cashierIntervention.triggerSource) this.cashierIntervention.triggerSource = source
    }
    this.brain.order = {
      ...this.brain.order,
      cashierIntervention: { ...this.cashierIntervention },
    }
  }

  /**
   * v1.7.0 (§B.6.1): Veta auto-eco del altavoz en detección de cajera SOLO si `msSinceLastKoreSpeech < 2,200`
   * y los tokens normalizados coinciden `>= 85%` con `lastKoreText`.
   */
  private isLikelyKoreSelfEchoForTakeover(
    rawFinalText: string,
    lastKoreText: string,
    msSinceLastKoreSpeech: number
  ): boolean {
    if (!lastKoreText || msSinceLastKoreSpeech < 0 || msSinceLastKoreSpeech >= 3_600) return false
    const txSpans = extractEchoWordSpans(rawFinalText)
    const koreSpans = extractEchoWordSpans(lastKoreText)
    if (txSpans.length === 0 || koreSpans.length === 0) return false
    const koreSet = new Set(koreSpans.map((s) => s.norm))
    let hits = 0
    for (const s of txSpans) {
      if (koreSet.has(s.norm)) hits++
    }
    return hits / txSpans.length >= 0.85
  }

  /**
   * v1.7.0 (§B.6.3): Hard-latch inmediato de intervención de cajera (verbal, CTS o botón remoto):
   * aborta TTS activo/en síntesis, purga colas y temporizadores, estampa `order.cashierIntervention`
   * y mantiene silencio total hasta partida del auto o rotación a Auto 2 tras >22 s de silencio en DSR continuo.
   */
  private triggerCashierTakeover(
    source: 'headset_signal' | 'manual_button' | 'verbal_cue',
    cueText?: string,
    langHint?: 'es' | 'en' | null
  ): void {
    if (source === 'verbal_cue') {
      log(
        `[Lane ${this.lane}] VERBAL CASHIER TAKEOVER DETECTED ("${cueText || ''}") -> Silencing Kore & latching until departure`
      )
      this.autoFallbackTakeover = true
      if (cueText && cueText.trim()) {
        this.brain.history.push({
          id: `cashier-${Date.now()}`,
          role: 'cashier',
          text: cueText.trim(),
          final: true,
          at: new Date().toISOString(),
          lang: langHint || this.brain.lang,
        })
      }
    }
    if (this.sessionActive) {
      this.carTakeoverLatchedUntilDeparture = true
    }
    this.lastTakeoverActivityAtMs = Date.now()
    this.queuedCustomerTurns = 0
    this.pendingCoalescePrefix = ''
    this.orderConfirmedAwaitingDeparture = false
    this.clearPendingGreetingTimer()
    this.clearPendingClosedAnnouncementTimer()
    this.clearSilenceNudge()
    this.cancelPendingClose()
    this.clearBargeInSorryTimer()
    this.clearSpeakingWatchdog()
    this.voice?.cancelCurrent()
    this.audioIo?.flushOut(this.lane)
    this.clearSpeakingAndUnmute(
      source === 'headset_signal'
        ? 'cts_takeover'
        : source === 'manual_button'
          ? 'remote_takeover'
          : 'verbal_cashier_takeover'
    )
    this.recordCashierTakeoverStart(source)
    this.emitSnapshot(this.sessionActive ? 'live' : 'idle')
  }

  private hasIncomingCustomerSpeechPrePlayback(): boolean {
    return (
      this.queuedCustomerTurns > 0 ||
      this.interimText.trim().length > 0 ||
      Boolean(this.transcriber?.hasActiveOrPendingCustomerSpeech(450))
    )
  }

  private clearMidOrderLoopBounceTimer(): void {
    if (this.midOrderLoopBounceTimer) {
      clearTimeout(this.midOrderLoopBounceTimer)
      this.midOrderLoopBounceTimer = null
    }
  }

  private clearPendingClosedAnnouncementTimer(): void {
    if (this.pendingClosedAnnouncementTimer) {
      clearTimeout(this.pendingClosedAnnouncementTimer)
      this.pendingClosedAnnouncementTimer = null
    }
  }

  private hasActiveUnconfirmedMidOrder(): boolean {
    if (!this.sessionActive || this.orderConfirmedAwaitingDeparture) return false
    if (this.brain.order.status === 'confirmed' || this.brain.order.status === 'cancelled') return false
    return (
      this.brain.order.lines.length > 0 ||
      this.brain.pending !== null ||
      (this.brain.order.driverPickup?.orders.length ?? 0) > 0
    )
  }

  private stripUnspokenTrailingKoreTurn(historyLenBeforeTurn: number, expectedReply?: string): void {
    const maybePop = (
      this.brain as unknown as { popUnspokenKoreReply?: (replyText?: string) => void }
    ).popUnspokenKoreReply
    if (typeof maybePop === 'function') {
      maybePop.call(this.brain, expectedReply)
    }
    while (
      this.brain.history.length > historyLenBeforeTurn &&
      this.brain.history[this.brain.history.length - 1]?.role === 'kore'
    ) {
      this.brain.history.pop()
    }
  }

  private recordCashierTakeoverEnd(): void {
    if (this.cashierIntervention) {
      this.cashierIntervention.resumedToKoreCount += 1
    }
  }

  public setBargeInMode(mode: KoreBargeInMode): void {
    this.bargeInMode = mode
  }

  public pushRefAudio24k(pcm24k: Buffer): void {
    this.bargeIn.pushRefPcm24k(pcm24k)
  }

  private clearBargeInSorryTimer(): void {
    if (this.bargeInSorryTimer) {
      clearTimeout(this.bargeInSorryTimer)
      this.bargeInSorryTimer = null
    }
    this.awaitingSpeechAfterBargeIn = false
  }

  private armBargeInSorryTimer(epoch: number): void {
    this.clearBargeInSorryTimer()
    this.awaitingSpeechAfterBargeIn = true
    this.bargeInSorryTimer = setTimeout(() => {
      this.bargeInSorryTimer = null
      if (!this.awaitingSpeechAfterBargeIn) return
      this.awaitingSpeechAfterBargeIn = false
      if (
        !this.sessionActive ||
        this.sessionEpoch !== epoch ||
        this.cfg.mode !== 'live' ||
        !this.voice ||
        !this.audioIo ||
        this.koreSpeaking ||
        this.isCashierTakeoverActive() ||
        this.orderConfirmedAwaitingDeparture ||
        this.hasIncomingCustomerSpeechPrePlayback()
      ) {
        return
      }
      // v1.7.0 (§B.1.2): Suprimir barge_in_sorry ("Disculpe, ¿me dijo algo?") cuando post-barge-in resolvió [NO_SPEECH],
      // salvo que exista una aclaración pendiente activa (en cuyo caso re-pregunta el slot corto pendiente).
      const hasPending =
        (this.brain as unknown as { hasPendingClarification?: () => boolean }).hasPendingClarification?.() ??
        Boolean(this.brain.pending)
      if (!hasPending || !this.brain.pending) {
        log(`[Lane ${this.lane}] Barge-in resolved [NO_SPEECH] with no pending clarification -> suppressing barge_in_sorry`)
        const hasHumanTurn = this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')
        if (!hasHumanTurn && this.brain.order.lines.length === 0) {
          this.armSilenceNudge(epoch)
        } else {
          this.armCartIdleNudge(epoch)
        }
        return
      }
      const lang = this.brain.lang === 'en' ? 'en' : 'es'
      const ib = resolveContextualSilenceIceBreaker({
        lang,
        orderLinesCount: this.brain.order.lines.length,
        hasAnyDrinkLine: false,
        hasCustomerTurn: true,
        lastKoreText: this.lastKoreSpokenText,
        lastCustomerText: '',
        pending: this.brain.pending,
        nudgeStep: 1,
      })
      const text = ib.text
      const uttId = this.nextUtteranceId('barge-pending')
      this.synthesizingUtteranceId = uttId
      log(`[Lane ${this.lane}] Barge-in had [NO_SPEECH] during pending(${this.brain.pending.kind}) -> re-asking "${text}"`)
      void this.voice
        .speak(this.lane, text, {
          clipKey: ib.clipKey,
          utteranceId: uttId,
          lang,
          onBeforeFirstAudioChunk: () => {
            if (
              !this.sessionActive ||
              this.sessionEpoch !== epoch ||
              this.isCashierTakeoverActive() ||
              !this.brain.pending ||
              this.hasIncomingCustomerSpeechPrePlayback()
            ) {
              return false
            }
            this.commitPlaybackStarted(uttId, computeSpeakingWatchdogMs(text))
            this.emitSnapshot('live')
            return true
          },
        })
        .then((sp) => {
          this.synthesizingUtteranceId = null
          if (this.sessionEpoch === epoch && sp.emittedAudio) {
            this.lastKoreSpokenText = text
            this.transcriber?.setLastAssistantPrompt(text)
            this.brain.history.push({
              id: `k-barge-pend-${Date.now()}`,
              role: 'kore',
              text,
              final: true,
              at: new Date().toISOString(),
              lang,
            })
            this.emitSnapshot('live')
          }
          if (!sp.emittedAudio || sp.cancelled || this.sessionEpoch !== epoch) {
            this.clearSpeakingAndUnmute('barge_sorry_done')
          }
        })
        .catch(() => {
          this.synthesizingUtteranceId = null
          this.clearSpeakingAndUnmute('barge_sorry_err')
        })
    }, 2_400)
  }

  private clearSpeakingWatchdog(): void {
    if (this.speakingWatchdog) {
      clearTimeout(this.speakingWatchdog)
      this.speakingWatchdog = null
    }
  }

  private armSpeakingWatchdog(utteranceId: string, watchdogMs = SPEAKING_WATCHDOG_MS): void {
    this.clearSpeakingWatchdog()
    const watchEpoch = this.sessionEpoch
    this.speakingWatchdog = setTimeout(() => {
      if (this.koreSpeaking && this.sessionEpoch === watchEpoch && this.activeUtteranceId === utteranceId) {
        log(`[Lane ${this.lane}] Speaking watchdog (${watchdogMs}ms) fired -> forcing mic unmute`)
        this.clearSpeakingAndUnmute('watchdog')
        this.maybeScheduleDeferredClose(watchEpoch, utteranceId)
      }
    }, watchdogMs)
  }

  private commitPlaybackStarted(utteranceId: string, watchdogMs = SPEAKING_WATCHDOG_MS): void {
    this.synthesizingUtteranceId = null
    this.playingUtteranceId = utteranceId
    this.koreSpeaking = true
    this.activeUtteranceId = utteranceId
    this.transcriber.setMuted(true)
    this.bargeIn.markSpeakingStarted()
    this.armSpeakingWatchdog(utteranceId, watchdogMs)
  }

  private waitForCurrentPlaybackDrain(maxWaitMs = 2_800): Promise<void> {
    if (!this.koreSpeaking) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.speakingDrainResolvers = this.speakingDrainResolvers.filter((fn) => fn !== finish)
        resolve()
      }
      const timer = setTimeout(finish, maxWaitMs)
      this.speakingDrainResolvers.push(finish)
    })
  }

  private clearSpeakingAndUnmute(reason: string): void {
    this.clearSpeakingWatchdog()
    const wasSpeaking = this.koreSpeaking
    this.koreSpeaking = false
    this.synthesizingUtteranceId = null
    this.playingUtteranceId = null
    this.activeUtteranceId = null
    this.bargeIn?.markSpeakingEnded()
    const afterAbruptFlush =
      reason === 'barge_in' ||
      reason === 'cts_takeover' ||
      reason === 'remote_takeover' ||
      reason === 'verbal_cashier_takeover' ||
      reason === 'remote_set_shadow' ||
      reason === 'playback_aborted:flush' ||
      reason === 'playback_aborted:cts_headset' ||
      reason === 'drain_flush'
    this.transcriber?.setMuted(false, { afterAbruptFlush })
    if (this.speakingDrainResolvers.length > 0) {
      const resolvers = this.speakingDrainResolvers.splice(0)
      for (const fn of resolvers) fn()
    }
    if (wasSpeaking) {
      this.lastKoreSpeakEndedMs = Date.now()
      log(`[Lane ${this.lane}] Mic unmuted & speaking=false (${reason})`)
    }
  }

  private maybeScheduleDeferredClose(epoch: number, completedUtteranceId: string | null): void {
    const pc = this.pendingClose
    if (!pc || pc.epoch !== epoch || !this.sessionActive || this.isCashierTakeoverActive()) return
    if (pc.utteranceId && completedUtteranceId && pc.utteranceId !== completedUtteranceId) return

    this.cancelPendingClose()
    if (pc.outcome === 'confirmed') {
      this.hadConfirmedOrderInSession = true
    } else if (pc.outcome === 'cancelled') {
      this.hadConfirmedOrderInSession = false
    }
    if (pc.outcome === 'confirmed' && this.carPresent) {
      this.orderConfirmedAwaitingDeparture = true
      this.orderConfirmedAtMs = Date.now()
      this.lastPostConfirmSilenceAnchorMs = this.orderConfirmedAtMs
      this.clearSilenceNudge()
      log(`[Lane ${this.lane}] Order confirmed -> staying silently open for actionable add-ons until CAR DEPARTED (DSR=false)`)
      return
    }
    const graceMs = pc.outcome === 'cancelled' ? 400 : POST_CONFIRM_GRACE_MS
    log(`[Lane ${this.lane}] Playback finished -> closing session in ${graceMs}ms unless customer speaks (${pc.outcome})`)
    this.orderConfirmedAtMs = Date.now()
    this.postConfirmGraceTimer = setTimeout(() => {
      this.postConfirmGraceTimer = null
      if (this.sessionActive && this.sessionEpoch === epoch && !this.isCashierTakeoverActive()) {
        void this.finalizeSession(pc.outcome, epoch)
      }
    }, graceMs)
  }

  public handleRemoteControl(payload: KoreLiveControlPayload): void {
    if (payload.action === 'takeover') {
      const wasActive = this.isCashierTakeoverActive()
      this.remoteTakeover = true
      if (!wasActive) {
        log(`[Lane ${this.lane}] REMOTE TAKEOVER from tablet -> Silencing Kore for remainder of car`)
        this.triggerCashierTakeover('manual_button')
      } else {
        if (this.sessionActive) this.carTakeoverLatchedUntilDeparture = true
        this.clearSilenceNudge()
        this.cancelPendingClose()
        this.emitSnapshot()
      }
    } else if (payload.action === 'release_takeover') {
      const wasActive = this.isCashierTakeoverActive()
      this.remoteTakeover = false
      this.carTakeoverLatchedUntilDeparture = false
      this.autoFallbackTakeover = false
      if (wasActive && !this.isCashierTakeoverActive()) {
        log(`[Lane ${this.lane}] REMOTE RELEASE TAKEOVER -> Resuming Kore listening`)
        this.clearSpeakingAndUnmute('remote_release')
        this.recordCashierTakeoverEnd()
        this.emitSnapshot()
      } else {
        this.emitSnapshot()
      }
    } else if (payload.action === 'start') {
      if (!this.sessionActive) {
        this.manualSessionActive = true
        this.carPresent = true
        const nextExpectedEpoch = this.sessionEpoch + 1
        void this.onCarArrived().then(() => {
          if (this.sessionActive && this.manualSessionActive && this.sessionEpoch === nextExpectedEpoch) {
            this.armManualStartIdleTimer(nextExpectedEpoch, MANUAL_START_MAX_SILENCE_MS, 'empty_lane_safety_cap')
          }
        })
      }
    } else if (payload.action === 'stop') {
      this.clearManualStartIdleTimer()
      this.manualSessionActive = false
      this.carPresent = false
      void this.onCarDeparted()
    } else if (payload.action === 'set_live') {
      this.applyLiveMode('live', 'remote_control')
    } else if (payload.action === 'set_shadow') {
      this.applyLiveMode('shadow-only', 'remote_control')
    }
  }

  private prewarmedLiveClips = false

  /** Cambia en caliente entre `'live'` (voz en bocina) y `'shadow-only'` (silencio) en `<15 ms` sin reiniciar. */
  public applyLiveMode(nextMode: 'live' | 'shadow-only', source: string): void {
    if (this.cfg.mode === nextMode) return
    this.cfg.mode = nextMode
    if (nextMode === 'shadow-only') {
      log(`[Lane ${this.lane}] MODE -> shadow-only (${source}) — Torre ${this.lane} SILENCIADA (sigue grabando)`)
      this.clearSilenceNudge()
      this.voice?.cancelCurrent()
      this.audioIo?.flushOut(this.lane)
      this.clearSpeakingAndUnmute('remote_set_shadow')
      this.emitSnapshot()
    } else {
      log(`[Lane ${this.lane}] MODE -> live (${source}) — Torre ${this.lane} ACTIVA EN VIVO`)
      if (this.voice && !this.prewarmedLiveClips) {
        this.prewarmedLiveClips = true
        void this.voice.prewarmMissingClips().catch((err) => {
          log(`[Lane ${this.lane}] Prewarm warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
      this.emitSnapshot()
    }
  }

  public handleSerialEvent(ev: SerialSignalEvent): void {
    if (this.cfg.ctsLanes.includes(this.lane)) {
      const prevCombined = this.isCashierTakeoverActive()
      const prevHardware = this.hardwareTakeover
      this.hardwareTakeover = ev.headsetTalkActive
      // Enclavar silencio de carro completo SOLO si hay una sesión activa (`sessionActive === true`)
      if (ev.headsetTalkActive && this.sessionActive) {
        this.carTakeoverLatchedUntilDeparture = true
      }
      const nextCombined = this.isCashierTakeoverActive()

      if (ev.headsetTalkActive && (!prevCombined || !prevHardware)) {
        log(
          `[Lane ${this.lane}] CASHIER TAKEOVER (CTS=true${this.carTakeoverLatchedUntilDeparture ? ', LATCHED until departure' : ''}) -> Silencing Kore immediately`
        )
        this.triggerCashierTakeover('headset_signal')
      } else if (!ev.headsetTalkActive && prevHardware) {
        this.lastTakeoverActivityAtMs = Date.now()
        if (this.carTakeoverLatchedUntilDeparture) {
          log(`[Lane ${this.lane}] Cashier released A1 Talk (CTS=false) -> Kore remains LATCHED SILENT until car departs`)
          this.emitSnapshot()
        } else if (!nextCombined && prevCombined) {
          log(`[Lane ${this.lane}] Cashier released A1 Talk (CTS=false) -> mic ready`)
          this.clearSpeakingAndUnmute('cts_released')
          this.recordCashierTakeoverEnd()
          this.emitSnapshot()
        }
      }
    }

    const rawCar = this.lane === 1 ? ev.car1Present : ev.car2Present
    if (rawCar === null) return
    const nextCar = Boolean(rawCar)
    if (nextCar) {
      this.clearManualStartIdleTimer()
      this.manualSessionActive = false
      // v1.7.0 (wave2_shard_63 #21): si DSR regresó a true en < 3.5 s durante una orden activa sin confirmar, preservar sesión y carrito!
      if (this.midOrderLoopBounceTimer) {
        this.clearMidOrderLoopBounceTimer()
        this.carPresent = true
        log(
          `[Lane ${this.lane}] Ignored brief <3.5s inductive-loop DSR bounce during active mid-order (lines=${this.brain.order.lines.length}) — session preserved`
        )
        this.emitSnapshot('live')
        return
      }
      if (!this.carPresent) {
        this.carPresent = true
        void this.onCarArrived()
      }
    } else if (!nextCar && this.carPresent && !this.manualSessionActive) {
      this.carPresent = false
      this.clearPendingClosedAnnouncementTimer()
      if (this.hasActiveUnconfirmedMidOrder()) {
        this.clearMidOrderLoopBounceTimer()
        const bounceEpoch = this.sessionEpoch
        log(
          `[Lane ${this.lane}] DSR dropped during active mid-order (lines=${this.brain.order.lines.length}) -> holding ${MID_ORDER_LOOP_BOUNCE_GUARD_MS}ms against loop bounce`
        )
        this.midOrderLoopBounceTimer = setTimeout(() => {
          this.midOrderLoopBounceTimer = null
          if (!this.carPresent && this.sessionActive && this.sessionEpoch === bounceEpoch && !this.manualSessionActive) {
            void this.onCarDeparted()
          }
        }, MID_ORDER_LOOP_BOUNCE_GUARD_MS)
        return
      }
      void this.onCarDeparted()
    }
  }

  public handlePcmIn(pcm16: Buffer): void {
    if (!this.sessionActive) return
    let refRms = 0
    if (!this.isCashierTakeoverActive()) {
      const bi = this.bargeIn.pushMicPcm16(pcm16)
      refRms = this.koreSpeaking ? Math.max(bi.metrics.playoutRefRms ?? 0, bi.metrics.refRms) : 0
      if (this.bargeInMode !== 'off' && bi.triggered && this.koreSpeaking) {
        const m = bi.metrics
        if (this.bargeInMode === 'shadow') {
          if (this.bargeIn.shouldLogShadow()) {
            log(
              `[Lane ${this.lane}] [BargeIn SHADOW] WOULD_TRIGGER mic=${m.micRms.toFixed(4)} ref=${m.refRms.toFixed(4)} res=${m.residualRms.toFixed(4)} erle=${m.erleDb.toFixed(1)}dB lag=${m.lagMs}ms a=${m.alpha.toFixed(2)}`
            )
          }
        } else if (this.bargeInMode === 'live' && this.cfg.mode === 'live') {
          log(
            `[Lane ${this.lane}] [BargeIn LIVE] INTERRUPTED Kore mic=${m.micRms.toFixed(4)} ref=${m.refRms.toFixed(4)} res=${m.residualRms.toFixed(4)} erle=${m.erleDb.toFixed(1)}dB lag=${m.lagMs}ms a=${m.alpha.toFixed(2)} preRoll=${bi.preRollChunks.length}`
          )
          this.bargeInCount += 1
          this.voice?.cancelCurrent()
          this.audioIo?.flushOut(this.lane)
          this.clearSpeakingAndUnmute('barge_in')
          this.transcriber.pushPreRollAfterBargeIn(bi.preRollChunks)
          this.armBargeInSorryTimer(this.sessionEpoch)
          this.emitSnapshot('live')
          return
        }
      }
    }
    this.transcriber.pushPcm16(pcm16, { refRms })
  }

  public handlePlaybackDone(ev: PlaybackDoneEvent): void {
    if (ev.lane !== this.lane) return
    if (this.activeUtteranceId && ev.utteranceId && ev.utteranceId !== this.activeUtteranceId) {
      return
    }
    this.clearSpeakingWatchdog()
    this.bargeIn?.markSpeakingEnded()
    if (this.speakingDrainResolvers.length > 0) {
      this.koreSpeaking = false
      this.playingUtteranceId = null
      this.activeUtteranceId = null
      const resolvers = this.speakingDrainResolvers.splice(0)
      for (const fn of resolvers) fn()
      this.emitSnapshot()
      this.maybeScheduleDeferredClose(this.sessionEpoch, ev.utteranceId)
      return
    }
    this.clearSpeakingAndUnmute(`playback_done:${ev.utteranceId}`)
    this.emitSnapshot()
    this.maybeScheduleDeferredClose(this.sessionEpoch, ev.utteranceId)
    if (
      this.sessionActive &&
      !this.pendingClose &&
      !this.orderConfirmedAwaitingDeparture &&
      !this.isCashierTakeoverActive()
    ) {
      if (this.brain.pending) {
        this.armPendingSilenceNudge(this.sessionEpoch)
      } else if (
        !this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier') &&
        this.brain.order.lines.length === 0
      ) {
        this.armSilenceNudge(this.sessionEpoch)
      } else {
        this.armCartIdleNudge(this.sessionEpoch)
      }
    }
  }

  public handlePlaybackAborted(ev: PlaybackAbortedEvent): void {
    if (ev.lane !== this.lane) return
    // Si tenemos una utterance activa o en síntesis Pre-TTFA y el evento abortado corresponde a otra vieja (o vacía de un flush previo), ignorar!
    const currentTrackedUttId = this.activeUtteranceId || this.synthesizingUtteranceId
    if (currentTrackedUttId) {
      if (ev.reason === 'device_reset') {
        // Un reset de dispositivo aborta TODO el carril -> desmutear siempre
      } else if (!ev.utteranceId || ev.utteranceId !== currentTrackedUttId) {
        return
      }
    } else if (ev.reason !== 'device_reset') {
      return
    }
    log(`[Lane ${this.lane}] PLAYBACK_ABORTED utt=${ev.utteranceId || '-'} reason=${ev.reason} playedMs=${ev.playedMs ?? -1}`)
    this.voice?.cancelCurrent()
    this.clearSpeakingAndUnmute(`playback_aborted:${ev.reason}`)
    this.emitSnapshot()
    this.maybeScheduleDeferredClose(this.sessionEpoch, ev.utteranceId)
    if (
      ev.reason !== 'flush' &&
      ev.reason !== 'device_reset' &&
      this.sessionActive &&
      !this.pendingClose &&
      !this.orderConfirmedAwaitingDeparture &&
      !this.isCashierTakeoverActive()
    ) {
      if (this.brain.pending) {
        this.armPendingSilenceNudge(this.sessionEpoch)
      } else if (
        !this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier') &&
        this.brain.order.lines.length === 0
      ) {
        this.armSilenceNudge(this.sessionEpoch)
      } else {
        this.armCartIdleNudge(this.sessionEpoch)
      }
    }
  }

  public async onCarArrived(): Promise<void> {
    this.clearMidOrderLoopBounceTimer()
    this.clearManualStartIdleTimer()
    this.clearPendingClosedAnnouncementTimer()
    this.clearPendingGreetingTimer()
    this.greetingDeferrals = 0
    this.clearSilenceNudge()
    this.bargeInCount = 0
    this.silenceNudgeCount = 0
    this.silenceNudgeSkipRetries = 0
    this.cartIdleNudgeSent = false
    this.cartIdleTurnCount = 0
    this.totalIdleNudgesThisCar = 0
    this.cartIdleDeferrals = 0
    this.pendingNudgeCount = 0
    this.pendingNudgeDeferrals = 0
    this.lastPendingNudgedAskedAtMs = 0
    this.cancelPendingClose()
    const myEpoch = ++this.sessionEpoch
    const sessionNowMs = Date.now()
    const sessionNow = new Date(sessionNowMs)
    log(`[Lane ${this.lane}] === CAR ARRIVED (${this.cfg.mode}, epoch=${myEpoch}) ===`)

    this.voice?.cancelCurrent()
    this.audioIo?.flushOut(this.lane)
    this.clearBargeInSorryTimer()
    this.bargeIn.reset()
    this.clearSpeakingAndUnmute('new_car')

    this.brain.resetForNewCar(sessionNow)
    this.tabletSync.bumpResetKey()
    this.orderConfirmedAwaitingDeparture = false
    this.orderConfirmedAtMs = 0
    this.lastPostConfirmSilenceAnchorMs = 0
    this.hadConfirmedOrderInSession = false
    this.closingUnheardReaskSent = false
    this.awaitingClosingUnheardConfirm = false
    this.carTakeoverLatchedUntilDeparture = false
    this.lastTakeoverActivityAtMs = 0
    this.askedPullCloserInCar = false
    this.pendingCoalescePrefix = ''
    this.pendingCoalesceAtMs = 0
    this.remoteTakeover = false
    this.autoFallbackTakeover = false
    this.transcriber.setLastAssistantPrompt('')
    this.transcriber.setSessionLanguageState('es', false)
    this.consecutiveUnheardCount = 0
    this.lastUnheardReplyAtMs = 0
    this.lastMicroAckAtMs = 0
    this.lastKoreSpeakEndedMs = 0
    this.lastKoreSpokenText = ''
    this.latenciesMs = []
    this.interimText = ''
    this.cashierIntervention = null

    const closedEval =
      this.holidayGate?.evaluateDriveThruClosed(sessionNow, this.brain.store?.weeklyHours) ?? null
    if (closedEval && closedEval.isClosedForDriveThru && !this.manualSessionActive) {
      log(
        `[Lane ${this.lane}] [HolidayGate] Store CLOSED (phase=${closedEval.phase}, ${closedEval.snap.holidayNameEs || 'horario regular'}) -> speaking closed-hours announcement & blocking phantom order taking`
      )
      this.sessionActive = false
      this.sessionStartedMs = 0
      this.sessionStartedAtIso = ''
      this.emitSnapshot('idle')
      if (this.cfg.mode === 'live' && this.voice && !this.hardwareTakeover) {
        const closedMsg = closedEval.bilingualAnnouncement
        this.pendingClosedAnnouncementTimer = setTimeout(() => {
          this.pendingClosedAnnouncementTimer = null
          if (this.sessionEpoch !== myEpoch || !this.carPresent || this.hardwareTakeover || !this.voice) return
          const closedUttId = this.nextUtteranceId('closed-hours')
          this.synthesizingUtteranceId = closedUttId
          void this.voice
            .speak(this.lane, closedMsg, {
              utteranceId: closedUttId,
              lang: 'es',
              onBeforeFirstAudioChunk: () => {
                if (this.sessionEpoch !== myEpoch || !this.carPresent || this.hardwareTakeover) return false
                this.commitPlaybackStarted(closedUttId, computeSpeakingWatchdogMs(closedMsg))
                return true
              },
            })
            .then((sp) => {
              this.synthesizingUtteranceId = null
              if (!sp.emittedAudio || sp.cancelled || !this.audioIo) {
                this.clearSpeakingAndUnmute('closed_hours_done')
              }
            })
            .catch(() => {
              this.synthesizingUtteranceId = null
              this.clearSpeakingAndUnmute('closed_hours_err')
            })
        }, 1_200)
      }
      return
    }

    this.sessionActive = true
    this.sessionStartedMs = sessionNowMs
    this.sessionStartedAtIso = sessionNow.toISOString()
    if (this.hardwareTakeover) {
      // Si la cajera ya tenía A1 presionado al llegar el auto, enclavar silencio desde el inicio y suprimir saludo
      this.carTakeoverLatchedUntilDeparture = true
      this.recordCashierTakeoverStart('headset_signal')
      log(`[Lane ${this.lane}] Car arrived while CTS=true -> Greeting suppressed & LATCHED until departure`)
    }

    this.emitSnapshot('connecting')
    try {
      await this.transcriber.openForCar()
    } catch (e: unknown) {
      log(`[Lane ${this.lane}] Failed opening transcriber: ${e instanceof Error ? e.message : String(e)}`)
      if (this.sessionEpoch === myEpoch) {
        this.sessionActive = false
        this.emitSnapshot('error')
      }
      return
    }
    if (this.sessionEpoch !== myEpoch || !this.sessionActive) return
    this.emitSnapshot('live')

    // Esperar 2 s extra antes del saludo manteniendo el oído abierto; v1.6.55 (#1/#7/#8/#9):
    // si solo hay pulso VAD transitorio o rescate Dual-Ear en vuelo, diferir 1 vez (+1.5 s) con log explícito
    // en lugar de abortar el saludo en silencio (dejaba al 40% de los carros sin bienvenida).
    if (this.cfg.mode === 'live' && this.voice && !this.isCashierTakeoverActive()) {
      this.clearPendingGreetingTimer()
      this.greetingDeferrals = 0
      log(`[Lane ${this.lane}] Greeting scheduled in ${GREETING_DELAY_MS}ms (epoch=${myEpoch})`)
      const scheduleGreetingAttempt = (delayMs: number): void => {
        this.pendingGreetingTimer = setTimeout(() => {
          this.pendingGreetingTimer = null
          if (!this.sessionActive || this.sessionEpoch !== myEpoch) {
            log(`[Lane ${this.lane}] Greeting skipped (session_inactive_or_epoch_changed)`)
            return
          }
          if (this.isCashierTakeoverActive()) {
            log(`[Lane ${this.lane}] Greeting skipped (cashier_takeover_active)`)
            return
          }
          if (this.koreSpeaking) {
            log(`[Lane ${this.lane}] Greeting skipped (kore_already_speaking)`)
            return
          }
          if (this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')) {
            log(`[Lane ${this.lane}] Greeting skipped (customer_or_cashier_turn_present)`)
            return
          }
          const hasStrayInterim = this.interimText.trim().length > 0
          let forcedPastTransient = false
          if (hasStrayInterim) {
            if (this.greetingDeferrals < 1) {
              this.greetingDeferrals += 1
              log(
                `[Lane ${this.lane}] Greeting deferred (live_interim="${this.interimText.trim().slice(0, 32)}") -> retrying in 900ms (${this.greetingDeferrals}/1)`
              )
              scheduleGreetingAttempt(900)
              return
            }
            forcedPastTransient = true
            log(
              `[Lane ${this.lane}] Greeting forcing emit after ${this.greetingDeferrals}/${MAX_GREETING_DEFERRALS} deferrals (0 confirmed customer turns after 4.4s)`
            )
          }
          this.processingQueue = this.processingQueue
            .then(() => this.speakGreeting(myEpoch, forcedPastTransient))
            .catch((err: unknown) => {
              log(`[Lane ${this.lane}] Greeting queue error (recovered): ${err instanceof Error ? err.message : String(err)}`)
              this.clearSpeakingAndUnmute('greeting_queue_error')
            })
        }, delayMs)
      }
      scheduleGreetingAttempt(GREETING_DELAY_MS)
    }
  }

  private async speakGreeting(expectedEpoch: number, forcedPastTransient = false): Promise<void> {
    if (
      !this.sessionActive ||
      this.sessionEpoch !== expectedEpoch ||
      this.isCashierTakeoverActive() ||
      !this.voice ||
      this.queuedCustomerTurns > 0 ||
      this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')
    ) {
      log(`[Lane ${this.lane}] Greeting aborted before speak (state_changed)`)
      return
    }
    if (
      !forcedPastTransient &&
      (this.interimText.trim().length > 0 ||
        Boolean(this.transcriber?.isSpeechActiveRecently(1_500)) ||
        Boolean(this.transcriber?.isRescueInFlight()))
    ) {
      if (this.greetingDeferrals < MAX_GREETING_DEFERRALS) {
        this.greetingDeferrals += 1
        log(
          `[Lane ${this.lane}] Greeting deferred in speakGreeting (interim/VAD/rescue) -> retrying in ${GREETING_DEFER_RETRY_MS}ms (${this.greetingDeferrals}/${MAX_GREETING_DEFERRALS})`
        )
        const nextForced = this.greetingDeferrals >= MAX_GREETING_DEFERRALS
        this.pendingGreetingTimer = setTimeout(() => {
          this.pendingGreetingTimer = null
          this.processingQueue = this.processingQueue
            .then(() => this.speakGreeting(expectedEpoch, nextForced))
            .catch((err: unknown) => {
              log(`[Lane ${this.lane}] Greeting queue error (recovered): ${err instanceof Error ? err.message : String(err)}`)
              this.clearSpeakingAndUnmute('greeting_queue_error')
            })
        }, GREETING_DEFER_RETRY_MS)
        return
      }
      log(`[Lane ${this.lane}] Greeting forcing emit in speakGreeting after deferral cap`)
    }

    const greetUttId = this.nextUtteranceId('greet')
    const greetingText = 'Bienvenido a Tacos Gavilan. What can I get started for you?'
    this.synthesizingUtteranceId = greetUttId
    try {
      const sp = await this.voice.speak(this.lane, greetingText, {
        clipKey: 'greeting_v2',
        utteranceId: greetUttId,
        lang: 'es',
        onBeforeFirstAudioChunk: () => {
          if (
            !this.sessionActive ||
            this.sessionEpoch !== expectedEpoch ||
            this.isCashierTakeoverActive() ||
            this.queuedCustomerTurns > 0 ||
            this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')
          ) {
            return false
          }
          this.commitPlaybackStarted(greetUttId)
          this.emitSnapshot('live')
          return true
        },
      })
      this.synthesizingUtteranceId = null
      if (this.sessionEpoch !== expectedEpoch) return
      if (sp.emittedAudio) {
        this.lastKoreSpokenText = greetingText
        this.transcriber?.setLastAssistantPrompt(greetingText)
        this.transcriber?.setActiveExpectation({ kind: 'open_menu', lastKoreText: greetingText, lang: 'es' })
        this.brain.history.push({
          id: `k-greet-${Date.now()}`,
          role: 'kore',
          text: greetingText,
          final: true,
          at: new Date().toISOString(),
          lang: 'es',
        })
        this.emitSnapshot('live')
      }
      if (!sp.emittedAudio || sp.cancelled || !this.audioIo) {
        this.clearSpeakingAndUnmute('greeting_no_audio_or_cancelled')
        this.emitSnapshot('live')
        if (!this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')) {
          this.armSilenceNudge(expectedEpoch)
        }
      }
    } catch (e: unknown) {
      this.synthesizingUtteranceId = null
      log(`[Lane ${this.lane}] Greeting speak error: ${e instanceof Error ? e.message : String(e)}`)
      this.clearSpeakingAndUnmute('greeting_error')
      this.emitSnapshot('live')
    }
  }

  private async handleCustomerUtterance(
    rawText: string,
    langHint: 'es' | 'en' | null,
    receivedAtMs: number,
    turnEpoch: number,
    turnPcm16: Buffer | null = null,
    verifiedByHelium = false
  ): Promise<void> {
    if (!this.sessionActive || this.sessionEpoch !== turnEpoch || this.isCashierTakeoverActive()) return
    const lastKoreReplyText =
      this.lastKoreSpokenText || [...this.brain.history].reverse().find((h) => h.role === 'kore')?.text || ''
    const refTurnMs = receivedAtMs > 0 ? receivedAtMs : Date.now()
    const msSinceKoreEnded = this.koreSpeaking
      ? 0
      : this.lastKoreSpeakEndedMs > 0
        ? Math.max(0, refTurnMs - this.lastKoreSpeakEndedMs)
        : -1
    const quietSinceKoreMs = msSinceKoreEnded >= 0 ? msSinceKoreEnded : 999_999
    const turnAcoustics =
      (this.transcriber as { getLastTurnAcoustics?: () => PullCloserAcousticsInput | null }).getLastTurnAcoustics?.() ??
      null

    // v1.7.0 (§B.6.1 & §B.6.2): Evaluar intervención verbal de cajera ANTES de stripRecentKoreSelfEchoFromTranscript
    // y SIN bloqueo de 1,800 ms (solo vetando auto-eco si <2,200 ms y >=85% coincidencia léxica con lastKoreReplyText).
    if (
      !this.isLikelyKoreSelfEchoForTakeover(rawText, lastKoreReplyText, quietSinceKoreMs) &&
      detectKoreCashierVerbalTakeoverCue(rawText, true, {
        lastKoreText: quietSinceKoreMs < 3_600 ? lastKoreReplyText : undefined,
        msSinceLastKoreSpeech: quietSinceKoreMs,
        snrHp85Db: turnAcoustics?.snrHp85Db,
        lowRumbleRatioDb: turnAcoustics?.lowRumbleRatioDb,
      })
    ) {
      this.triggerCashierTakeover('verbal_cue', rawText, langHint)
      return
    }

    const echoCheck = stripRecentKoreSelfEchoFromTranscript(rawText, lastKoreReplyText, msSinceKoreEnded)
    if (echoCheck.isPureSelfEcho) {
      log(`[Lane ${this.lane}] Dropped pure Kora self-echo: "${rawText}"`)
      if (this.brain.pending) {
        this.armPendingSilenceNudge(turnEpoch)
      } else if (!this.orderConfirmedAwaitingDeparture) {
        const hasHumanTurn = this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')
        if (!hasHumanTurn && this.brain.order.lines.length === 0) {
          this.armSilenceNudge(turnEpoch)
        } else {
          this.armCartIdleNudge(turnEpoch)
        }
      }
      return
    }
    const cleanedEchoText = echoCheck.cleanedText
    if (echoCheck.strippedEcho) {
      log(`[Lane ${this.lane}] Stripped Kora self-echo prefix -> "${cleanedEchoText}"`)
      if (
        detectKoreCashierVerbalTakeoverCue(cleanedEchoText, true, {
          snrHp85Db: turnAcoustics?.snrHp85Db,
          lowRumbleRatioDb: turnAcoustics?.lowRumbleRatioDb,
        })
      ) {
        this.triggerCashierTakeover('verbal_cue', cleanedEchoText, langHint)
        return
      }
    }
    // Si el cliente empieza a hablar durante los 2 s previos al saludo, cancelar la bienvenida y atender su orden.
    this.clearPendingGreetingTimer()
    const rawStashedPrefix = this.pendingCoalescePrefix.trim()
    const stashedFresh = rawStashedPrefix.length > 0 && this.pendingCoalesceAtMs > 0 && Date.now() - this.pendingCoalesceAtMs <= 6_000
    const stashedPrefix = stashedFresh ? rawStashedPrefix : ''
    this.pendingCoalescePrefix = ''
    this.pendingCoalesceAtMs = 0
    const text = stashedPrefix ? `${stashedPrefix} ${cleanedEchoText}`.replace(/\s{2,}/g, ' ').trim() : cleanedEchoText
    log(`[Lane ${this.lane}] CUSTOMER (${langHint || '?'}${stashedPrefix ? ', coalesced' : ''}): "${text}"`)
    this.clearSilenceNudge()
    this.cartIdleTurnCount = 0
    this.cartIdleNudgeSent = false
    this.cartIdleDeferrals = 0

    let effectiveCustomerText = text
    if (this.awaitingClosingUnheardConfirm) {
      this.awaitingClosingUnheardConfirm = false
      if (
        /^(?:(?:ah|oh|uh|um|bueno|pues)\s*,?\s*)*(?:s[ií]|si|yes|yeah|yep|yup|correcto|correct|as[ií]\s+es|that'?s\s+right)(?:\s*,?\s*(?:por\s+favor|please|gracias|thank\s+you|thanks))*[.!?]*$/i.test(
          text.trim()
        )
      ) {
        effectiveCustomerText = (langHint || this.brain.lang) === 'en' ? "Yes, that's all." : 'Sí, es todo.'
      }
    }

    // v1.8.1 (151820/151946/152102/152158): micro-acuse solo en turnos verdaderamente lentos (>= 3.5 s) con
    // enfriamiento de 20 s por carro y respetando estrictamente `this.brain.langLocked` (cero "One quick sec" en español ni "Un segundito" en inglés).
    const microAckLang = this.brain.langLocked
      ? this.brain.lang
      : detectCustomerTurnLang(text, langHint, this.brain.lang)
    const microAckKey = microAckLang === 'en' ? 'micro_ack_en' : 'micro_ack_es'
    const microAckText = microAckLang === 'en' ? 'One quick sec.' : 'Un segundito.'
    const microAckTimer =
      this.cfg.mode === 'live' && this.voice && Date.now() - this.lastMicroAckAtMs >= MICRO_ACK_COOLDOWN_MS
        ? setTimeout(() => {
            if (
              !this.sessionActive ||
              this.sessionEpoch !== turnEpoch ||
              this.isCashierTakeoverActive() ||
              this.koreSpeaking ||
              this.orderConfirmedAwaitingDeparture ||
              Date.now() - this.lastMicroAckAtMs < MICRO_ACK_COOLDOWN_MS ||
              !this.voice?.hasRamClip(microAckKey)
            ) {
              return
            }
            this.lastMicroAckAtMs = Date.now()
            const microUttId = this.nextUtteranceId('micro')
            this.synthesizingUtteranceId = microUttId
            void this.voice
              .speak(this.lane, microAckText, {
                clipKey: microAckKey,
                utteranceId: microUttId,
                lang: microAckLang,
                onBeforeFirstAudioChunk: () => {
                  if (
                    !this.sessionActive ||
                    this.sessionEpoch !== turnEpoch ||
                    this.isCashierTakeoverActive() ||
                    this.koreSpeaking ||
                    this.orderConfirmedAwaitingDeparture ||
                    this.hasIncomingCustomerSpeechPrePlayback()
                  ) {
                    return false
                  }
                  log(`[Lane ${this.lane}] MICRO-ACK (${microAckKey}) emitted at ${MICRO_ACK_DELAY_MS}ms while LLM thinks`)
                  this.commitPlaybackStarted(microUttId, 4_000)
                  return true
                },
              })
              .then((sp) => {
                if (this.synthesizingUtteranceId === microUttId) this.synthesizingUtteranceId = null
                if (this.sessionEpoch === turnEpoch && (!sp.emittedAudio || sp.cancelled || !this.audioIo)) {
                  this.clearSpeakingAndUnmute('micro_ack_no_audio')
                }
              })
              .catch(() => {
                if (this.synthesizingUtteranceId === microUttId) this.synthesizingUtteranceId = null
                if (this.sessionEpoch === turnEpoch) {
                  this.clearSpeakingAndUnmute('micro_ack_error')
                }
              })
          }, MICRO_ACK_DELAY_MS)
        : null

    const preTurnSnap = structuredClone(this.brain.exportSnapshot())
    const historyLenBeforeTurn = this.brain.history.length
    const cartLineCountBeforeTurn = this.brain.order.lines.length
    const serializeCartLinesForTts = () => {
      const linesPart = this.brain.order.lines
        .map(
          (l) =>
            `${l.lineId}:${l.name}:${l.quantity}:${l.modifiers.map((m) => `${m.quantity}x${m.name}`).join('+')}:${l.notes || ''}`
        )
        .join('|')
      const pickupPart = this.brain.order.driverPickup
        ? `${this.brain.order.driverPickup.platform}:${this.brain.order.driverPickup.orders.map((o) => `${o.customerName}#${o.orderCode || ''}`).join(',')}`
        : ''
      return `${linesPart}||${pickupPart}`
    }
    const cartFingerprintBeforeTurn = serializeCartLinesForTts()
    const customerTurnIndex = this.brain.history.filter((h) => h.role === 'customer').length + 1
    let res: Awaited<ReturnType<KoreOrderBrain['processCustomerTurn']>>
    try {
      res = await this.brain.processCustomerTurn(effectiveCustomerText, langHint, {
        acoustics: turnAcoustics,
        turnPcm16,
        verifiedByHelium,
        coalescedPrefix: stashedPrefix || undefined,
      })
    } finally {
      if (microAckTimer) clearTimeout(microAckTimer)
    }
    this.transcriber.setSessionLanguageState(this.brain.lang, this.brain.langLocked)
    if (!this.sessionActive || this.sessionEpoch !== turnEpoch || this.isCashierTakeoverActive()) {
      // v1.7.0 (§B.1.2 & §B.6): si la cajera tomó la línea mientras el LLM procesaba, revertir mutación fantasma / turno kore mudo!
      if (this.isCashierTakeoverActive()) {
        const currentCashierEntries = this.brain.history.filter((h) => h.role === 'cashier')
        this.brain.hydrateSnapshot(preTurnSnap)
        if (this.cashierIntervention) {
          this.brain.order = { ...this.brain.order, cashierIntervention: { ...this.cashierIntervention } }
        }
        for (const ce of currentCashierEntries) {
          if (!this.brain.history.some((h) => h.id === ce.id)) {
            this.brain.history.push(ce)
          }
        }
        this.emitSnapshot('live')
      } else {
        this.stripUnspokenTrailingKoreTurn(historyLenBeforeTurn, res.replyText)
      }
      return
    }

    // v1.7.0 (§B.4.2 + Contract DB-1): Compuerta acústica pura (<11 dB SNR + <-36 dBFS P90 + <-22 dBFS peak, máx. 1× por auto)
    const isPullCloserCandidate =
      Boolean(res.replyText) &&
      !res.shouldHandoffToCashier &&
      (res.clipKey === 'repeat_pull_screen_es' ||
        res.clipKey === 'repeat_pull_screen_en' ||
        res.replyText === PULL_CLOSER_SCREEN_ES ||
        res.replyText === PULL_CLOSER_SCREEN_EN)
    let turnWillMarkPullCloserAsked = false
    if (isPullCloserCandidate) {
      const isGenuineLowSnrFar = Boolean(
        turnAcoustics &&
          turnAcoustics.speechP90DbFs < -36 &&
          turnAcoustics.snrHp85Db < 11 &&
          turnAcoustics.speechPeakDbFs < -22
      )
      if (isGenuineLowSnrFar && this.askedPullCloserInCar) {
        // 2.º fallo genuino <11 dB -> auto-handoff limpio a cajera humana!
        const handoffReply =
          res.lang === 'en'
            ? 'One quick second, a team member will be right with you.'
            : 'Permítame un segundito, enseguida le atiende mi compañera.'
        res = {
          ...res,
          replyText: handoffReply,
          clipKey: res.lang === 'en' ? 'handoff_en' : 'handoff_es',
          shouldHandoffToCashier: true,
          handoffReason: 'second_low_snr_pull_closer',
        }
      } else if (
        shouldAskCustomerToPullCloserToScreen({
          turnIndex: customerTurnIndex,
          cartLineCount: cartLineCountBeforeTurn,
          acoustics: turnAcoustics,
          hadNoActionOrUnheard: true,
          isLiveMode: this.cfg.mode === 'live',
          askedPullCloserInCar: this.askedPullCloserInCar,
        })
      ) {
        turnWillMarkPullCloserAsked = true
      } else {
        const neutralRepeat = res.lang === 'en' ? REPEAT_NOISE_REPLY_EN : REPEAT_NOISE_REPLY_ES
        res = {
          ...res,
          replyText: neutralRepeat,
          clipKey: undefined,
        }
      }
      // Mantener sincronizado el texto del último turno kore si fue reemplazado antes de hablar
      const lastHistEntry = this.brain.history[this.brain.history.length - 1]
      if (lastHistEntry && lastHistEntry.role === 'kore' && this.brain.history.length > historyLenBeforeTurn) {
        lastHistEntry.text = res.replyText
      }
    }

    // Fix Orden #883 (v1.5.5): si el cerebro ignoró en silencio una muletilla pura ("Oh", "Ah", "Eh", "Mmm"),
    // NO hablar, NO mutear el micrófono y NO pisar el último prompt de Kora.
    if (!res.replyText) {
      this.stripUnspokenTrailingKoreTurn(historyLenBeforeTurn)
      log(
        `[Lane ${this.lane}] SILENT IGNORE (${res.toolsExecuted.join(',') || 'empty'}) for "${text}" -> keeping mic wide open`
      )
      if (this.brain.pending) {
        this.armPendingSilenceNudge(turnEpoch)
      } else if (!this.orderConfirmedAwaitingDeparture) {
        // v1.7.5 (Fix #4 — 150140): tras pausa respiratoria de Turno 1 con carrito vacío ("Yeah", "Eh, me da..."),
        // no dejar 16-22 s de silencio muerto si el cliente espera respuesta: re-contactar suavemente a los 3.8 s si sigue en silencio.
        const isEmptyCartFillerHold =
          this.brain.order.lines.length === 0 &&
          res.toolsExecuted.some((t) => t === 'hold:open_filler_breath' || t === 'hold:turn1_ack')
        this.armCartIdleNudge(turnEpoch, isEmptyCartFillerHold ? 3_800 : undefined)
      }
      return
    }

    const latency = Date.now() - receivedAtMs
    this.latenciesMs.push(latency)
    log(
      `[Lane ${this.lane}] KORE (${res.lang}, ${res.usedFastPath ? 'FAST-PATH' : 'LLM'}, ${res.brainMs}ms, tools=[${res.toolsExecuted.join(',')}]${res.shouldHandoffToCashier ? ', AUTO-HANDOFF' : ''}): "${res.replyText}"`
    )

    const buildNextActiveExpectation = (spokenReply: string) => {
      const askedDrinkOrDessertNow =
        /(?:¿\s*alguna\s+bebida(?:\s+o\s+postre)?[^?]*|¿\s*alg[uú]n\s+postre[^?]*|¿\s*algo\s+de\s+tomar|any\s+drink(?:\s+or\s+dessert)?[^?]*|any\s+dessert[^?]*|anything\s+to\s+drink)\s*\?\s*$/i.test(
          spokenReply
        )
      const askedTierNow = /(?:regular\s+(?:o|or)\s+s[uú]per|s[uú]per\s+(?:o|or)\s+regular)\s*\?\s*$/i.test(spokenReply)
      const askedDrinkSizeNow =
        /(?:mediana?\s+o\s+grande|grande\s+o\s+mediana?|medium\s+or\s+large|large\s+or\s+medium)\s*\?\s*$/i.test(
          spokenReply
        )
      const resolvedExpectationKind = askedTierNow
        ? !this.brain.pending || this.brain.pending.kind === 'meat' || this.brain.pending.kind === 'meat_and_tier'
          ? 'tier'
          : this.brain.pending.kind
        : askedDrinkSizeNow
          ? !this.brain.pending || this.brain.pending.kind === 'meat' || this.brain.pending.kind === 'drink_flavor'
            ? 'drink_size'
            : this.brain.pending.kind
          : this.brain.pending?.kind
      return resolvedExpectationKind
        ? {
            kind: resolvedExpectationKind,
            rawDishName: this.brain.pending?.rawDishName,
            lastKoreText: spokenReply,
            lang: res.lang,
          }
        : askedDrinkOrDessertNow
          ? { kind: 'drink_or_dessert' as const, lastKoreText: spokenReply, lang: res.lang, afterClosingPrompt: true }
          : {
              kind: 'open_menu' as const,
              lastKoreText: spokenReply,
              lang: res.lang,
              afterClosingPrompt:
                this.brain.order.lines.length > 0 && CLOSING_FOLLOWUP_PROMPT_RE.test(spokenReply.trim()),
            }
    }

    let spokenUtteranceId: string | null = null
    let waitingForSpeakerDrain = false

    // v1.7.1 (Live Fix #1 + A4 + A5): suprimir TTS previo SOLO si ya existe turno encolado o texto interino real (cero mudez por ruido de motor),
    // y si el carrito mutó con otro turno ya encolado (A5), omitir `voice.speak` directamente sin desperdiciar llamada a Cloud TTS.
    const hasConfirmedIncomingLexicalSpeech = this.queuedCustomerTurns > 0 || this.interimText.trim().length > 0
    if (
      hasConfirmedIncomingLexicalSpeech &&
      !res.shouldHandoffToCashier &&
      res.replyText
    ) {
      const cartFingerprintAfterTurn = serializeCartLinesForTts()
      if (cartFingerprintBeforeTurn === cartFingerprintAfterTurn) {
        log(
          `[Lane ${this.lane}] Suppressed intermediate clarification TTS (queuedTurns=${this.queuedCustomerTurns}): "${res.replyText}"`
        )
        this.brain.hydrateSnapshot(preTurnSnap)
        this.pendingCoalescePrefix = effectiveCustomerText
        this.pendingCoalesceAtMs = Date.now()
        this.emitSnapshot('live')
        return
      }
      this.brain.recordDeferredUnspokenTurnState(preTurnSnap)
      this.stripUnspokenTrailingKoreTurn(historyLenBeforeTurn, res.replyText)
      if (this.brain.order.status === 'confirmed' || this.brain.order.status === 'cancelled') {
        this.brain.order = { ...this.brain.order, status: 'building' }
      }
      log(
        `[Lane ${this.lane}] Deferred Kora TTS while customer continues speaking (queuedTurns=${this.queuedCustomerTurns}, cart mutated, unspoken Kore reply stripped)`
      )
      this.emitSnapshot('live')
      return
    }

    if (this.cfg.mode === 'shadow-only') {
      this.lastKoreSpokenText = res.replyText
      this.transcriber.setLastAssistantPrompt(res.replyText)
      this.transcriber.setActiveExpectation(buildNextActiveExpectation(res.replyText))
      this.emitSnapshot('live')
    } else if (this.cfg.mode === 'live' && this.voice && !this.isCashierTakeoverActive() && res.replyText) {
      if (this.koreSpeaking) {
        const prewarmPromise = this.voice
          .prewarmPhraseInBackground(res.replyText, res.lang, res.clipKey)
          .catch(() => false)
        await this.waitForCurrentPlaybackDrain(6_500)
        await Promise.race([prewarmPromise, new Promise<boolean>((r) => setTimeout(() => r(false), 250))])
        if (!this.sessionActive || this.sessionEpoch !== turnEpoch || this.isCashierTakeoverActive()) {
          this.stripUnspokenTrailingKoreTurn(historyLenBeforeTurn, res.replyText)
          if (!this.koreSpeaking && this.transcriber.isMuted) {
            this.clearSpeakingAndUnmute('drain_aborted')
          }
          this.emitSnapshot('live')
          return
        }
        if (this.koreSpeaking) {
          this.voice.cancelCurrent()
          this.audioIo?.flushOut(this.lane)
          this.clearSpeakingAndUnmute('drain_flush')
        }
      }
      const replyUttId = this.nextUtteranceId('reply')
      this.synthesizingUtteranceId = replyUttId
      let abortedPrePlaybackBySpeech = false
      try {
        const sp = await this.voice.speak(this.lane, res.replyText, {
          clipKey: res.clipKey,
          utteranceId: replyUttId,
          lang: res.lang,
          onBeforeFirstAudioChunk: () => {
            if (!this.sessionActive || this.sessionEpoch !== turnEpoch) return false
            if (!res.shouldHandoffToCashier && this.isCashierTakeoverActive()) return false
            if (!res.shouldHandoffToCashier && this.hasIncomingCustomerSpeechPrePlayback()) {
              abortedPrePlaybackBySpeech = true
              return false
            }
            this.commitPlaybackStarted(replyUttId, computeSpeakingWatchdogMs(res.replyText))
            this.emitSnapshot('live')
            return true
          },
        })
        this.synthesizingUtteranceId = null
        log(
          `[Lane ${this.lane}] TTS ttfa=${sp.ttfaMs}ms turnTotal=${Date.now() - receivedAtMs}ms (brain=${res.brainMs}ms) model=${sp.modelUsed || '-'} cache=${sp.fromCache} emitted=${sp.emittedAudio} cancelled=${sp.cancelled}`
        )
        if (this.sessionEpoch !== turnEpoch) return
        if (sp.emittedAudio) {
          if (turnWillMarkPullCloserAsked) this.askedPullCloserInCar = true
          this.lastKoreSpokenText = res.replyText
          this.transcriber.setLastAssistantPrompt(res.replyText)
          this.transcriber.setActiveExpectation(buildNextActiveExpectation(res.replyText))
          const lastEntry = this.brain.history[this.brain.history.length - 1]
          if (lastEntry && lastEntry.role === 'kore' && this.brain.history.length > historyLenBeforeTurn) {
            lastEntry.text = res.replyText
          } else {
            this.brain.history.push({
              id: `k-reply-${Date.now()}`,
              role: 'kore',
              text: res.replyText,
              final: true,
              at: new Date().toISOString(),
              lang: res.lang,
            })
          }
          this.emitSnapshot('live')
          if (sp.cancelled || !this.audioIo) {
            this.clearSpeakingAndUnmute('speak_done_immediate')
            this.emitSnapshot('live')
          } else {
            spokenUtteranceId = replyUttId
            waitingForSpeakerDrain = true
          }
        } else {
          // 0 bytes de audio salieron a bocina -> JAMÁS dejar turno {role:'kore'} fantasma en transcript/DB!
          const cartMutated = cartFingerprintBeforeTurn !== serializeCartLinesForTts()
          if (abortedPrePlaybackBySpeech && !cartMutated) {
            this.brain.hydrateSnapshot(preTurnSnap)
            this.pendingCoalescePrefix = effectiveCustomerText
            this.pendingCoalesceAtMs = Date.now()
            log(
              `[Lane ${this.lane}] Aborted pre-playback TTS (0 bytes, unmutated cart) -> restored snapshot & stashed prefix: "${effectiveCustomerText}"`
            )
          } else {
            if (abortedPrePlaybackBySpeech && cartMutated) {
              this.brain.recordDeferredUnspokenTurnState(preTurnSnap)
            }
            this.stripUnspokenTrailingKoreTurn(historyLenBeforeTurn, res.replyText)
            if (
              abortedPrePlaybackBySpeech &&
              (this.brain.order.status === 'confirmed' || this.brain.order.status === 'cancelled')
            ) {
              this.brain.order = { ...this.brain.order, status: 'building' }
            }
          }
          this.clearSpeakingAndUnmute('speak_no_audio_or_cancelled')
          this.emitSnapshot('live')
          if (abortedPrePlaybackBySpeech) return
          // v1.7.6 (12:18:42 PM 6a6716d0): Fail-safe absoluto en cierre confirmado — si TTS devolvió 0 bytes (sin barge-in),
          // reproducir al instante el clip oficial pre-calentado en RAM (`fast_sendoff_es` / `fast_sendoff_en`) para JAMÁS dejar mudo al cliente!
          if (
            res.shouldCloseSession &&
            res.closeReason !== 'customer_cancelled' &&
            this.sessionEpoch === turnEpoch &&
            !this.isCashierTakeoverActive() &&
            this.cfg.mode === 'live'
          ) {
            const fallbackClipKey = res.lang === 'en' ? 'fast_sendoff_en' : 'fast_sendoff_es'
            const fallbackText =
              res.lang === 'en'
                ? 'All set, thank you so much, please pull forward to the window!'
                : '¡Perfecto, muchas gracias, pase a la ventanilla por favor!'
            const fbUttId = this.nextUtteranceId('sendoff-fb')
            log(`[Lane ${this.lane}] Confirm TTS emitted 0 bytes -> firing RAM fail-safe ${fallbackClipKey}`)
            const fbSp = await this.voice.speak(this.lane, fallbackText, {
              clipKey: fallbackClipKey,
              utteranceId: fbUttId,
              lang: res.lang,
              onBeforeFirstAudioChunk: () => {
                if (!this.sessionActive || this.sessionEpoch !== turnEpoch || this.isCashierTakeoverActive()) return false
                this.commitPlaybackStarted(fbUttId, computeSpeakingWatchdogMs(fallbackText))
                this.emitSnapshot('live')
                return true
              },
            })
            if (fbSp.emittedAudio) {
              this.lastKoreSpokenText = fallbackText
              this.brain.history.push({
                id: `k-sendoff-fb-${Date.now()}`,
                role: 'kore',
                text: fallbackText,
                final: true,
                at: new Date().toISOString(),
                lang: res.lang,
              })
              this.emitSnapshot('live')
              if (fbSp.cancelled || !this.audioIo) {
                this.clearSpeakingAndUnmute('speak_sendoff_fb_immediate')
              } else {
                spokenUtteranceId = fbUttId
                waitingForSpeakerDrain = true
              }
            }
          }
        }
      } catch (e: unknown) {
        this.synthesizingUtteranceId = null
        this.stripUnspokenTrailingKoreTurn(historyLenBeforeTurn, res.replyText)
        log(`[Lane ${this.lane}] TTS speak error: ${e instanceof Error ? e.message : String(e)}`)
        this.clearSpeakingAndUnmute('speak_error')
        this.emitSnapshot('live')
      }
    } else {
      this.stripUnspokenTrailingKoreTurn(historyLenBeforeTurn, res.replyText)
    }

    if (res.shouldHandoffToCashier && this.sessionEpoch === turnEpoch) {
      this.autoFallbackTakeover = true
      this.carTakeoverLatchedUntilDeparture = true
      this.recordCashierTakeoverStart('verbal_cue')
      log(`[Lane ${this.lane}] AUTO-HANDOFF TO CASHIER (${res.handoffReason || 'confusion'}) -> Latched silent until departure`)
      this.emitSnapshot('live')
      return
    }

    if (res.shouldCloseSession && this.sessionEpoch === turnEpoch && !this.isCashierTakeoverActive()) {
      const closeOutcome = res.closeReason === 'customer_cancelled' ? 'cancelled' : 'confirmed'
      this.hadConfirmedOrderInSession = closeOutcome === 'confirmed'
      if (waitingForSpeakerDrain) {
        this.pendingClose = {
          epoch: turnEpoch,
          utteranceId: spokenUtteranceId,
          outcome: closeOutcome,
        }
        log(`[Lane ${this.lane}] Deferred session close until PLAYBACK_DONE (${spokenUtteranceId})`)
      } else if (closeOutcome === 'confirmed' && this.carPresent) {
        this.orderConfirmedAwaitingDeparture = true
        this.orderConfirmedAtMs = Date.now()
        this.lastPostConfirmSilenceAnchorMs = this.orderConfirmedAtMs
        this.clearSilenceNudge()
        log(`[Lane ${this.lane}] Order confirmed (no TTS wait) -> staying silently open until CAR DEPARTED`)
      } else {
        log(`[Lane ${this.lane}] Session closing (${res.closeReason})`)
        await this.finalizeSession(closeOutcome, turnEpoch)
      }
    } else if (
      this.sessionEpoch === turnEpoch &&
      !waitingForSpeakerDrain &&
      !this.isCashierTakeoverActive() &&
      !this.orderConfirmedAwaitingDeparture
    ) {
      if (this.brain.pending) {
        this.armPendingSilenceNudge(turnEpoch)
      } else {
        this.armCartIdleNudge(turnEpoch)
      }
    }
  }

  /**
   * Defensa-con-defensa (v1.6.0): si el sensor DSR sigue en `true` >18 s después de confirmar Auto 1
   * y entra un saludo claro de Auto 2 sin conector de edición, sella Auto 1 como `confirmed`,
   * reinicia el estado en limpio para Auto 2 y procesa ese texto como Turno 1 de Auto 2.
   */
  private async rolloverConfirmedCarToNextCar(
    text: string,
    lang: 'es' | 'en' | null,
    receivedAtMs: number,
    car1Epoch: number,
    car1Outcome: 'confirmed' | 'abandoned' = 'confirmed'
  ): Promise<void> {
    if (!this.sessionActive || this.sessionEpoch !== car1Epoch) return
    await this.finalizeSession(car1Outcome, car1Epoch, false)
    if (this.sessionActive) return

    const car2Epoch = ++this.sessionEpoch
    const car2NowMs = Date.now()
    const car2Now = new Date(car2NowMs)
    const closedEval =
      this.holidayGate?.evaluateDriveThruClosed(car2Now, this.brain.store?.weeklyHours) ?? null
    if (closedEval && closedEval.isClosedForDriveThru && !this.manualSessionActive) {
      log(
        `[Lane ${this.lane}] [HolidayGate] Store CLOSED on Car 2 rollover (phase=${closedEval.phase}, ${closedEval.snap.holidayNameEs || 'horario regular'}) -> staying idle`
      )
      this.emitSnapshot('idle')
      return
    }

    this.clearMidOrderLoopBounceTimer()
    this.clearManualStartIdleTimer()
    this.clearPendingClosedAnnouncementTimer()
    this.clearPendingGreetingTimer()
    this.greetingDeferrals = 0
    this.clearSilenceNudge()
    this.clearBargeInSorryTimer()
    this.bargeInCount = 0
    this.bargeIn.reset()
    this.silenceNudgeCount = 0
    this.silenceNudgeSkipRetries = 0
    this.cartIdleNudgeSent = false
    this.cartIdleTurnCount = 0
    this.totalIdleNudgesThisCar = 0
    this.cartIdleDeferrals = 0
    this.pendingNudgeCount = 0
    this.pendingNudgeDeferrals = 0
    this.lastPendingNudgedAskedAtMs = 0
    this.orderConfirmedAwaitingDeparture = false
    this.orderConfirmedAtMs = 0
    this.lastPostConfirmSilenceAnchorMs = 0
    this.hadConfirmedOrderInSession = false
    this.closingUnheardReaskSent = false
    this.awaitingClosingUnheardConfirm = false
    this.carTakeoverLatchedUntilDeparture = false
    this.lastTakeoverActivityAtMs = 0
    this.askedPullCloserInCar = false
    this.pendingCoalescePrefix = ''
    this.pendingCoalesceAtMs = 0
    this.remoteTakeover = false
    this.autoFallbackTakeover = false
    this.transcriber.setLastAssistantPrompt('')
    this.transcriber.setSessionLanguageState('es', false)
    this.consecutiveUnheardCount = 0
    this.lastUnheardReplyAtMs = 0
    this.lastMicroAckAtMs = 0
    this.lastKoreSpeakEndedMs = 0
    this.lastKoreSpokenText = ''
    this.latenciesMs = []
    this.interimText = ''
    this.cashierIntervention = null
    this.brain.resetForNewCar(car2Now)
    this.tabletSync.bumpResetKey()
    this.sessionActive = true
    this.sessionStartedMs = car2NowMs
    this.sessionStartedAtIso = car2Now.toISOString()
    try {
      await this.transcriber.openForCar()
    } catch (e: unknown) {
      log(`[Lane ${this.lane}] Failed opening transcriber for Car 2 rollover: ${e instanceof Error ? e.message : String(e)}`)
      if (this.sessionEpoch === car2Epoch) {
        this.sessionActive = false
        this.emitSnapshot('error')
      }
      return
    }
    if (this.sessionEpoch !== car2Epoch || !this.sessionActive) return
    this.emitSnapshot('live')
    await this.handleCustomerUtterance(text, lang, receivedAtMs, car2Epoch)
  }

  public async onCarDeparted(): Promise<void> {
    log(`[Lane ${this.lane}] === CAR DEPARTED ===`)
    this.clearMidOrderLoopBounceTimer()
    this.clearManualStartIdleTimer()
    this.clearPendingClosedAnnouncementTimer()
    const wasPreviouslyConfirmed = this.hadConfirmedOrderInSession
    const hadTakeoverOnCar = Boolean(
      this.cashierIntervention?.triggered ||
        this.carTakeoverLatchedUntilDeparture ||
        this.autoFallbackTakeover ||
        this.remoteTakeover ||
        this.hardwareTakeover
    )
    this.manualSessionActive = false
    this.orderConfirmedAwaitingDeparture = false
    this.orderConfirmedAtMs = 0
    this.lastPostConfirmSilenceAnchorMs = 0
    this.hadConfirmedOrderInSession = false
    this.closingUnheardReaskSent = false
    this.awaitingClosingUnheardConfirm = false
    this.carTakeoverLatchedUntilDeparture = false
    this.lastTakeoverActivityAtMs = 0
    this.askedPullCloserInCar = false
    this.pendingCoalescePrefix = ''
    this.pendingCoalesceAtMs = 0
    this.remoteTakeover = false
    this.autoFallbackTakeover = false
    this.transcriber.setLastAssistantPrompt('')
    this.transcriber.setSessionLanguageState('es', false)
    this.consecutiveUnheardCount = 0
    this.lastUnheardReplyAtMs = 0
    this.lastMicroAckAtMs = 0
    this.lastKoreSpeakEndedMs = 0
    this.lastKoreSpokenText = ''
    this.lastPendingNudgedAskedAtMs = 0
    this.pendingNudgeCount = 0
    this.pendingNudgeDeferrals = 0
    this.cartIdleTurnCount = 0
    this.totalIdleNudgesThisCar = 0
    this.cartIdleNudgeSent = false
    this.cartIdleDeferrals = 0
    this.clearPendingGreetingTimer()
    this.greetingDeferrals = 0
    this.clearSilenceNudge()
    this.cancelPendingClose()
    this.voice?.cancelCurrent()
    this.audioIo?.flushOut(this.lane)
    this.clearBargeInSorryTimer()
    this.clearSpeakingAndUnmute('car_departed')

    try {
      if (this.sessionActive) {
        const preservedPriorConfirm =
          wasPreviouslyConfirmed &&
          this.brain.order.lines.length > 0 &&
          !this.brain.pending
        // v1.7.0 (§B.6.3): JAMÁS auto-confirmar al partir si hubo takeover humano en un carrito parcial sin confirmar (Toast #1152 1x Flan fix)
        const pullForwardConfirmed =
          this.brain.order.status !== 'confirmed' &&
          !hadTakeoverOnCar &&
          (this.brain.canAutoConfirmOnDeparture() || preservedPriorConfirm)
        const outcome = this.brain.order.status === 'confirmed' || pullForwardConfirmed ? 'confirmed' : 'abandoned'
        await this.finalizeSession(outcome, this.sessionEpoch, pullForwardConfirmed)
      }
    } finally {
      // SIEMPRE emitir snapshot `idle` con `vehiclePresent: false` incluso si falló finalizeSession
      this.emitSnapshot('idle')
    }
  }

  /** Determina si la sesión tiene actividad real (evita contaminar DB con drive-bys vacíos que solo oyeron el saludo). */
  public hasPersistableActivity(): boolean {
    const hasHumanTurn = this.brain.history.some((h) => h.role === 'customer' || h.role === 'cashier')
    const hasLines = this.brain.order.lines.length > 0
    const hasDriverPickup = (this.brain.order.driverPickup?.orders.length || 0) > 0
    const hasCashierInt = Boolean(this.cashierIntervention?.triggered)
    return hasHumanTurn || hasLines || hasDriverPickup || hasCashierInt
  }

  private async finalizeSession(
    outcome: 'confirmed' | 'abandoned' | 'cancelled',
    expectedEpoch: number,
    autoConfirmedOnDeparture = false
  ): Promise<void> {
    if (!this.sessionActive || this.sessionEpoch !== expectedEpoch) return
    this.sessionActive = false
    this.sessionEpoch++
    this.clearMidOrderLoopBounceTimer()
    this.clearManualStartIdleTimer()
    this.clearPendingClosedAnnouncementTimer()
    this.clearPendingGreetingTimer()
    this.clearSilenceNudge()
    this.cancelPendingClose()
    this.clearSpeakingAndUnmute('finalize_session')

    try {
      await this.transcriber.closeForCar()
    } catch (e: unknown) {
      log(`[Lane ${this.lane}] Error closing transcriber: ${e instanceof Error ? e.message : String(e)}`)
    }
    this.emitSnapshot('ended')

    const sorted = [...this.latenciesMs].sort((a, b) => a - b)
    const avgMs = sorted.length ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : null
    const p95Ms = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : null

    if (this.hasPersistableActivity()) {
      const savedId = await this.tabletSync.saveCompletedSession({
        modelTag:
          this.cfg.mode === 'shadow-only'
            ? `kore-native-v${KORE_NATIVE_ENGINE_VERSION}-shadow`
            : `kore-native-v${KORE_NATIVE_ENGINE_VERSION}`,
        outcome,
        lang: this.brain.lang,
        startedAtIso: this.sessionStartedAtIso || new Date().toISOString(),
        endedAtIso: new Date().toISOString(),
        order: this.brain.order,
        transcript: this.brain.history,
        avgLatencyMs: avgMs,
        p95LatencyMs: p95Ms,
        bargeInCount: this.bargeInCount,
        cashierIntervention: this.cashierIntervention,
        autoConfirmedOnDeparture,
        shadowOnly: this.cfg.mode === 'shadow-only',
      })
      log(
        `[Lane ${this.lane}] Saved session id=${savedId ?? 'err'} outcome=${outcome}${autoConfirmedOnDeparture ? '(pull_forward)' : ''} lines=${this.brain.order.lines.length} cashierInt=${Boolean(this.cashierIntervention?.triggered)} avgLat=${avgMs ?? '-'}ms`
      )
    } else {
      log(`[Lane ${this.lane}] Skipped saving empty drive-by session (0 customer turns, 0 items)`)
    }
  }

  private emitSnapshot(phaseOverride?: 'idle' | 'connecting' | 'live' | 'ended' | 'error'): void {
    const phase = phaseOverride ?? (this.sessionActive ? 'live' : 'idle')
    const elapsedSec = this.sessionActive ? Math.round((Date.now() - this.sessionStartedMs) / 1000) : 0
    this.tabletSync.publishSnapshot({
      phase,
      order: this.brain.order,
      transcript: this.brain.history,
      interimText: this.interimText,
      vehiclePresent: this.carPresent,
      koreSpeaking: this.koreSpeaking,
      cashierTakeoverActive: this.isCashierTakeoverActive(),
      nativeMode: this.cfg.mode === 'live' ? 'live' : 'shadow-only',
      elapsedSec,
      sessionStartedMs: this.sessionActive && this.sessionStartedMs > 0 ? this.sessionStartedMs : undefined,
    })
  }

  public async stop(): Promise<void> {
    this.clearMidOrderLoopBounceTimer()
    this.clearPendingClosedAnnouncementTimer()
    if (this.sessionActive) {
      await this.finalizeSession('abandoned', this.sessionEpoch)
    }
    await this.voice?.close()
    await this.tabletSync.close()
  }
}

/** Parsea un archivo WAV de prueba (leyendo `'fmt '` real) y lo normaliza a PCM16 mono 16 kHz. */
function parseWavToPcm16kMono(rawWav: Buffer): Buffer {
  if (rawWav.length < 44 || rawWav.toString('ascii', 0, 4) !== 'RIFF' || rawWav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid WAV header (missing RIFF/WAVE)')
  }
  let off = 12
  let rate = 16000
  let ch = 1
  let bps = 16
  let dataStart = 44
  let dataLen = Math.max(0, rawWav.length - 44)
  while (off + 8 <= rawWav.length) {
    const id = rawWav.toString('ascii', off, off + 4)
    const sz = rawWav.readUInt32LE(off + 4)
    if (id === 'fmt ' && off + 24 <= rawWav.length) {
      ch = Math.max(1, rawWav.readUInt16LE(off + 10))
      rate = Math.max(8000, rawWav.readUInt32LE(off + 12))
      bps = rawWav.readUInt16LE(off + 22)
    } else if (id === 'data') {
      dataStart = off + 8
      dataLen = Math.min(sz, Math.max(0, rawWav.length - dataStart))
      break
    }
    off += 8 + sz + (sz % 2)
  }
  const raw = rawWav.subarray(dataStart, dataStart + dataLen)
  if (rate === 16000 && ch === 1 && bps === 16) return Buffer.from(raw)
  const frameBytes = Math.max(2, (bps / 8) * ch)
  const inFrames = Math.floor(raw.length / frameBytes)
  const outFrames = Math.max(1, Math.floor((inFrames * 16000) / rate))
  const out = Buffer.allocUnsafe(outFrames * 2)
  for (let i = 0; i < outFrames; i++) {
    const pos = (i * rate) / 16000
    const idx0 = Math.min(inFrames - 1, Math.floor(pos))
    const idx1 = Math.min(inFrames - 1, idx0 + 1)
    const frac = pos - idx0
    const s0 = raw.readInt16LE(idx0 * frameBytes)
    const s1 = raw.readInt16LE(idx1 * frameBytes)
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac))), i * 2)
  }
  return out
}

async function runOfflineReplay(cfg: KoreNativeConfig, brain: KoreOrderBrain): Promise<void> {
  if (!cfg.replayWavPath || !fs.existsSync(cfg.replayWavPath)) {
    throw new Error(`Replay WAV file not found: ${cfg.replayWavPath}`)
  }
  log(`=== OFFLINE REPLAY BENCHMARK: ${cfg.replayWavPath} ===`)
  const pcm = parseWavToPcm16kMono(fs.readFileSync(cfg.replayWavPath))

  const vocab = buildTacosGavilanCustomVocabulary(brain.menu)
  const transcriber = new KoreNativeTranscriber({
    apiKey: cfg.geminiApiKey,
    customVocabulary: vocab,
    onLog: log,
  })
  transcriber.on('error', (err: unknown) => {
    log(`[Replay] Transcriber error: ${err instanceof Error ? err.message : String(err)}`)
  })

  const heardTurns: Array<{
    text: string
    lang: 'es' | 'en' | null
    pcm16?: Buffer | null
    verifiedByHelium?: boolean
  }> = []
  transcriber.on('final', (ev) => {
    heardTurns.push({
      text: ev.text,
      lang: ev.lang,
      pcm16: ev.pcm16 ?? null,
      verifiedByHelium: Boolean(ev.verifiedByHelium),
    })
  })

  await transcriber.openForCar()
  const CHUNK = 1280 // 40 ms @ 16 kHz
  const CHUNK_PACE_MS = 40 // Ritmo real 1:1 para VAD y `silenceFlushMs` fieles a producción
  for (let p = 0; p < pcm.length; p += CHUNK) {
    transcriber.pushPcm16(pcm.subarray(p, Math.min(pcm.length, p + CHUNK)), { silenceFlushMs: 900 })
    await new Promise((r) => setTimeout(r, CHUNK_PACE_MS))
  }
  transcriber.flushTurn()
  await new Promise((r) => setTimeout(r, 2500))
  await transcriber.closeForCar()

  log(`Transcribed ${heardTurns.length} turn(s). Running KoreOrderBrain (Direct Audio Multimodal v1.8.0) on each turn...`)
  brain.resetForNewCar()
  for (const [i, t] of heardTurns.entries()) {
    const res = await brain.processCustomerTurn(t.text, t.lang, {
      turnPcm16: t.pcm16 ?? null,
      verifiedByHelium: Boolean(t.verifiedByHelium),
    })
    log(`  T${i + 1} [${t.lang ?? '?'}] "${t.text}"`)
    log(`      -> (${res.usedFastPath ? 'FAST' : 'LLM'} ${res.brainMs}ms, tools=[${res.toolsExecuted.join(',')}]) "${res.replyText}"`)
  }
  log(`FINAL ORDER (${brain.order.status}, ${brain.order.lines.length} lines):`)
  for (const l of brain.order.lines) {
    log(`  - ${l.quantity}x ${l.name} ($${(l.lineTotalCents / 100).toFixed(2)}) ${l.modifiers.map((m) => m.name).join(', ')}`)
  }
}

async function main(): Promise<void> {
  process.on('unhandledRejection', (reason) => {
    log(`[GUARD] Unhandled promise rejection prevented crash: ${reason instanceof Error ? reason.message : String(reason)}`)
  })
  process.on('uncaughtException', (err) => {
    log(`[GUARD] Uncaught exception: ${err.stack || err.message}`)
  })

  const cfg = parseCliConfig(process.argv.slice(2))
  const ignoreStoreHours =
    process.argv.includes('--ignore-store-hours') || process.env.KORE_IGNORE_STORE_HOURS === '1'
  if (!cfg.supabaseUrl || !cfg.supabaseServiceKey || !cfg.geminiApiKey) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY or GEMINI_API_KEY')
  }

  log(
    `Starting TEG-KoreNative v${KORE_NATIVE_ENGINE_VERSION} | mode=${cfg.mode} | store=#${cfg.storeId} (${cfg.storeCode}) | lanes=[${cfg.lanes.join(',')}] | ctsLanes=[${cfg.ctsLanes.join(',')}] | ignoreStoreHours=${ignoreStoreHours}`
  )

  // 1 solo cliente Supabase compartido con timeout de 15 s (protección ci_small)
  const sharedSupabase = createTimeoutSupabaseClient(cfg.supabaseUrl, cfg.supabaseServiceKey, 15_000)

  const menuCachePath = resolveDefaultMenuCachePath(cfg.clipsCacheDir)
  const brainByLane = new Map<KoreLaneNum, KoreOrderBrain>()
  for (const ln of cfg.lanes) {
    const b = new KoreOrderBrain({
      storeId: cfg.storeId,
      geminiApiKey: resolveLaneGeminiKey(cfg, ln),
      supabaseUrl: cfg.supabaseUrl,
      supabaseServiceKey: cfg.supabaseServiceKey,
      supabaseClient: sharedSupabase,
      menuCachePath,
      onLog: log,
    })
    await b.init()
    brainByLane.set(ln, b)
  }

  if (cfg.mode === 'replay') {
    await runOfflineReplay(cfg, brainByLane.get(cfg.lanes[0])!)
    return
  }

/** Atenúa PCM16 mono 24 kHz en software (`0.15..1.0`) para calibrar el volumen exterior de Kora sin afectar a la cajera ni el HME. */
function scalePcm16Gain(pcm: Buffer, gain: number): Buffer {
  if (!Number.isFinite(gain) || gain >= 0.995) return pcm
  const safeGain = Math.max(0.15, Math.min(1.0, gain))
  const out = Buffer.allocUnsafe(pcm.length)
  const samples = Math.floor(pcm.length / 2)
  for (let i = 0; i < samples; i++) {
    const s = Math.round(pcm.readInt16LE(i * 2) * safeGain)
    out.writeInt16LE(s > 32767 ? 32767 : s < -32768 ? -32768 : s, i * 2)
  }
  if (pcm.length % 2 === 1) out[pcm.length - 1] = pcm[pcm.length - 1]
  return out
}

  // Consultar modo, volumen y velocidad de habla persistidos en Supabase (`remote_fleet_devices.desired_config.{koreNativeMode,koreOutputGain,koreSpeechRate}`)
  const readPersistedNativeConfig = async (): Promise<{
    mode: 'live' | 'shadow-only' | null
    outputGain: number | null
    speechRate: number | null
    bargeInMode: KoreBargeInMode | null
  }> => {
    try {
      const { data } = await sharedSupabase
        .from('remote_fleet_devices')
        .select('desired_config')
        .eq('device_role', 'drivethru_audio_pc')
        .eq('enrollment_status', 'enrolled')
        .ilike('store_code', cfg.storeCode)
        .limit(1)
        .maybeSingle()
      const dc = (data?.desired_config && typeof data.desired_config === 'object'
        ? data.desired_config
        : null) as Record<string, unknown> | null
      const mode: 'live' | 'shadow-only' | null =
        dc?.koreNativeMode === 'live' ? 'live' : dc?.koreNativeMode === 'shadow-only' ? 'shadow-only' : null
      const rawGain = Number(dc?.koreOutputGain)
      const outputGain = Number.isFinite(rawGain) && rawGain >= 0.15 && rawGain <= 1.0 ? rawGain : null
      const rawRate = Number(dc?.koreSpeechRate)
      const speechRate =
        Number.isFinite(rawRate) && rawRate >= MIN_KORE_SPEECH_RATE && rawRate <= MAX_KORE_SPEECH_RATE ? rawRate : null
      const bargeInMode: KoreBargeInMode | null =
        dc?.koreBargeInMode === 'live' || dc?.koreBargeInMode === 'shadow' || dc?.koreBargeInMode === 'off'
          ? dc.koreBargeInMode
          : null
      return { mode, outputGain, speechRate, bargeInMode }
    } catch {
      return { mode: null, outputGain: null, speechRate: null, bargeInMode: null }
    }
  }

  let currentOutputGain = (() => {
    const envG = Number(process.env.KORE_OUTPUT_GAIN)
    return Number.isFinite(envG) && envG >= 0.15 && envG <= 1.0 ? envG : 1.0
  })()
  let currentSpeechRate = (() => {
    const envR = Number(process.env.KORE_SPEECH_RATE)
    return Number.isFinite(envR) && envR >= MIN_KORE_SPEECH_RATE && envR <= MAX_KORE_SPEECH_RATE
      ? envR
      : DEFAULT_KORE_SPEECH_RATE
  })()

  let currentBargeInMode: KoreBargeInMode = (() => {
    const raw = String(process.env.KORE_BARGE_IN_MODE || 'shadow').trim().toLowerCase()
    return raw === 'live' || raw === 'off' ? raw : 'shadow'
  })()
  const persistedCfg = await readPersistedNativeConfig()
  if (persistedCfg.bargeInMode) {
    currentBargeInMode = persistedCfg.bargeInMode
    log(`[KoreNative] Synced initial bargeInMode from remote_fleet_devices: '${currentBargeInMode}'`)
  } else {
    log(`[KoreNative] Using default bargeInMode: '${currentBargeInMode}' (override via desired_config.koreBargeInMode)`)
  }
  if (persistedCfg.mode && persistedCfg.mode !== cfg.mode) {
    log(`[KoreNative] Synced initial mode from remote_fleet_devices: '${persistedCfg.mode}' (was '${cfg.mode}')`)
    cfg.mode = persistedCfg.mode
  }
  if (persistedCfg.outputGain !== null) {
    currentOutputGain = persistedCfg.outputGain
    log(`[KoreNative] Synced initial outputGain from remote_fleet_devices: ${currentOutputGain.toFixed(2)}`)
  }
  if (persistedCfg.speechRate !== null) {
    currentSpeechRate = persistedCfg.speechRate
    log(`[KoreNative] Synced initial speechRate from remote_fleet_devices: ${currentSpeechRate.toFixed(2)}`)
  } else {
    log(`[KoreNative] Using default speechRate: ${currentSpeechRate.toFixed(2)} (override via desired_config.koreSpeechRate)`)
  }

  const audioIo = new AudioIoClient({
    exePath: cfg.audioIoExePath,
    deviceFilter: cfg.deviceFilter,
    comPort: cfg.comPort,
    lanes: cfg.lanes,
    ctsLanes: cfg.ctsLanes,
    invertCts: cfg.invertCts,
    invertDsr: cfg.invertDsr,
    invertDcd: cfg.invertDcd,
    fallbackDefaultAudio: cfg.fallbackDefaultAudio,
    onLog: log,
  })

  const holidayGate = new StoreHoursHolidayGate(sharedSupabase, cfg.storeId, ignoreStoreHours, log)
  await holidayGate.refresh(true)

  const runners = new Map<KoreLaneNum, KoreLaneRunner>()
  const voiceSynths: KoreVoiceSynth[] = []
  for (let idx = 0; idx < cfg.lanes.length; idx++) {
    const ln = cfg.lanes[idx]
    // Instanciar siempre KoreVoiceSynth en standby (cero audio en shadow-only) para permitir cambio instantáneo `<300 ms` a `--live` sin reiniciar
    const laneVoice = new KoreVoiceSynth({
      apiKey: resolveLaneGeminiKey(cfg, ln),
      apiKeys: cfg.geminiApiKeys,
      cacheDir: cfg.clipsCacheDir,
      lane: ln,
      voiceName: 'Kore',
      speechRate: currentSpeechRate,
      officialGreetingWavPath: cfg.officialGreetingWavPath,
      supabaseUrl: cfg.supabaseUrl,
      supabaseServiceKey: cfg.supabaseServiceKey,
      supabaseClient: sharedSupabase,
      onAudioChunk: (lane, pcm) => {
        const scaled = scalePcm16Gain(pcm, currentOutputGain)
        const sent = audioIo.sendPcmOut(lane, scaled)
        if (sent) {
          runners.get(lane)?.pushRefAudio24k(scaled)
        }
      },
      onUtteranceEnd: (lane, id) => audioIo.markUtteranceEnd(lane, id),
      onLog: log,
    })
    await laneVoice.init()
    if (cfg.mode === 'live' && idx === 0) {
      await laneVoice.prewarmMissingClips()
    }
    voiceSynths.push(laneVoice)
    const r = new KoreLaneRunner(ln, cfg, brainByLane.get(ln)!, laneVoice, audioIo, sharedSupabase, holidayGate)
    r.setBargeInMode(currentBargeInMode)
    await r.init()
    runners.set(ln, r)
  }

  // Bóveda Local + Sync Bidireccional Silencioso (v1.5.1): descarga los 1,679+ clips de Storage y sube nuevos solo cuando NO hay auto activo
  voiceSynths[0]?.startVaultSyncLoop(() => Array.from(runners.values()).some((r) => r.isLaneBusy()))

  // Respaldo pasivo cada 20 s (1 fila escalar) para modo live/shadow y volumen de salida `koreOutputGain` en caliente
  const modeSyncTimer = setInterval(() => {
    void readPersistedNativeConfig().then((dbCfg) => {
      if (dbCfg.outputGain !== null && Math.abs(dbCfg.outputGain - currentOutputGain) >= 0.01) {
        log(`[KoreNative] Synced live outputGain from remote_fleet_devices: ${currentOutputGain.toFixed(2)} -> ${dbCfg.outputGain.toFixed(2)}`)
        currentOutputGain = dbCfg.outputGain
      }
      if (dbCfg.speechRate !== null && Math.abs(dbCfg.speechRate - currentSpeechRate) >= 0.01) {
        log(`[KoreNative] Synced live speechRate from remote_fleet_devices: ${currentSpeechRate.toFixed(2)} -> ${dbCfg.speechRate.toFixed(2)}`)
        currentSpeechRate = dbCfg.speechRate
        for (const vs of voiceSynths) vs.setSpeechRate(currentSpeechRate)
      }
      if (dbCfg.bargeInMode && dbCfg.bargeInMode !== currentBargeInMode) {
        log(`[KoreNative] Synced live bargeInMode from remote_fleet_devices: '${currentBargeInMode}' -> '${dbCfg.bargeInMode}'`)
        currentBargeInMode = dbCfg.bargeInMode
        for (const r of runners.values()) r.setBargeInMode(currentBargeInMode)
      }
      if (!dbCfg.mode || dbCfg.mode === cfg.mode) return
      for (const r of runners.values()) {
        r.applyLiveMode(dbCfg.mode, 'db_sync')
      }
    })
  }, 20_000)
  modeSyncTimer.unref()

  const storeHoursTimer = setInterval(() => {
    void holidayGate.refresh(false)
  }, STORE_HOURS_REFRESH_MS)
  storeHoursTimer.unref()

  audioIo.on('pcm_in', (lane: KoreLaneNum, pcm: Buffer) => {
    runners.get(lane)?.handlePcmIn(pcm)
  })
  audioIo.on('serial', (ev: SerialSignalEvent) => {
    for (const r of runners.values()) r.handleSerialEvent(ev)
  })
  audioIo.on('playback_done', (ev: PlaybackDoneEvent) => {
    runners.get(ev.lane)?.handlePlaybackDone(ev)
  })
  audioIo.on('playback_aborted', (ev: PlaybackAbortedEvent) => {
    runners.get(ev.lane)?.handlePlaybackAborted(ev)
  })

  audioIo.start()

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    clearInterval(modeSyncTimer)
    clearInterval(storeHoursTimer)
    for (const v of voiceSynths) v.stopVaultSyncLoop()
    log(`Shutting down TEG-KoreNative v${KORE_NATIVE_ENGINE_VERSION} cleanly...`)
    const forceExit = setTimeout(() => {
      log('Shutdown timeout (5s) -> forcing exit')
      process.exit(0)
    }, 5_000)
    forceExit.unref()
    try {
      audioIo.stop()
      for (const r of runners.values()) await r.stop()
    } finally {
      clearTimeout(forceExit)
      process.exit(0)
    }
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

const isDirectEntry = (() => {
  if (process.env.KORE_FORCE_MAIN === '1') return true
  if (typeof process.argv[1] !== 'string') return false
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')) {
      return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
    }
  } catch {
    // fallback para bundle CJS
  }
  return true
})()

if (isDirectEntry) {
  main().catch((err) => {
    console.error('[KoreNative] FATAL:', err)
    process.exit(1)
  })
}
