/**
 * @module services/kore-native/engine/transcriber
 * @description Cliente de transcripción streaming en tiempo real `TEG-KoreNative v1.6.40` sobre `gemini-transcribe-live-1`
 *   (WebSocket `v1beta`) con **Oído Limpio Wideband (Pipeline B empírico: 0% -> 82.4% en clips fallidos reales, Cero Word-Swap)**:
 *   - **A1 (`WidebandCleanPreFilter16k`)**: Cascada IIR Biquad en Forma Directa II Transpuesta @ `16,000 Hz` con pasa-altos
 *     Butterworth de 2.º orden (`fc = 85 Hz`, `Q = 0.7071`, banda plana `85–7,500 Hz` sin pasa-bajos ni *high-shelf* digital)
 *     + triple *Notch* quirúrgico (`666.67 Hz Q=16`, `2,000.0 Hz Q=22`, `3,333.33 Hz Q=26`) y atenuación `-18 dB` de cuadros
 *     de tono puro contra el sangrado del pitido cuadrado de llegada de Torre 2 (`Lane 2`) en Base HME `J7`.
 *   - **A2 (`SoftLinearLeveler` Warm-Resting `2.2x`)**: Ganancia tibia en reposo (`2.2x` / `+6.8 dB`), adaptación suave sin
 *     bombeo silábico (`alpha = 0.12`, `targetRms = 0.085`, tope `6.0x` en streaming y `8.5x` en rescate *Dual-Ear*) con
 *     limitador suave `Math.tanh` (`0.0%` *hard clipping*), preservando consonantes iniciales `/k/, /t/, /p/, /s/, /θ/`.
 *   - **A3 (Integridad de Búfer + Anillo Continuo `12 s` `+320/+240 ms`)**: Jamás borra `turnPcmChunks` ante paquetes
 *     `inputTranscription` vacíos/`[noise]` a mitad de frase; recorta `rescuedPcm` contiguo `[firstVoiceIdx - 8 .. lastVoiceIdx + 6]`;
 *     ejecuta rescate *Dual-Ear* inmediato al alcanzar `MAX_CONTINUOUS_VAD_MS` (`9,500 ms`, `#62`); y preserva `danglingFinal`
 *     en espera ante ráfagas cortas `[NO_SPEECH]` / `[UNINTELLIGIBLE]` (`#1057`).
 *   - **A4 & A5a**: `isStaleCarryoverInterim` léxico en streaming vivo, compuerta post-HPF `-43.7 dBFS` (`0.0065` RMS) en
 *     cierres cortos, `rescueWordsPerSec` sobre lapso continuo real con exención de voz cercana (`peakVoiceRms >= 0.050`, `#1316`),
 *     endpointing pre-interim de Turno 1 a `1,100 ms` (`#147`) y telemetría acústica `TurnAcousticMetrics` (`dBFS` / `SNR`).
 *
 * @businessRules
 * - Solo mantiene la conexión WebSocket abierta mientras un auto está presente (`openForCar()` / `closeForCar()`).
 * - Cero *regex* de intercambio de palabras (*Zero Word-Swapping*).
 * - El estado de los filtros Biquad solo se reinicia al abrir/cerrar sesión de auto (`openForCar` / `closeForCar`), jamás a mitad de palabra.
 *
 * @dataFlow
 * - `AudioIoClient` (PCM16 16 kHz mono 40 ms) -> `WidebandCleanPreFilter16k` -> `SoftLinearLeveler`
 *   -> WebSocket `gemini-transcribe-live-1` + Anillo `12 s` *Dual-Ear* -> eventos `interim`, `final` y `speech_unheard`.
 *
 * @notes
 * - `v1.6.40` (2026-12-28): Implementación integral Pipeline B Wideband Clean Ear DSP & Buffer Integrity (`A1..A5a`).
 */

import { EventEmitter } from 'node:events'
import { AudioTranscriptionConfigMode, GoogleGenAI, Modality, type Session } from '@google/genai'
import { findUnavailableMeatsInText, normalizeKoreText } from '../../../lib/drive-thru-kore-order'
import { BARE_NO_DRINK_REPLY_RE, DONE_PHRASE_RE, isGreetingEchoTranscript, THANKS_ONLY_RE } from './asr-normalizer'
import {
  AMBIGUOUS_ANYTHING_ELSE_PROMPT_RE,
  buildContextualEarSpec,
  isClosingTurnExpectation,
  isOutOfContextForActiveState,
  isShortAnswerOrClosingExpectation,
  shouldReverifyBareYesOnClosing,
  resolveContextualEarSpecForReverify,
} from './contextual-ear'
import type { ActiveEarExpectation, KoreLang, SpeechUnheardEvent, TurnAcousticMetrics } from './types'

const NON_SPEECH_TAG_RE =
  /^(?:\s*(?:\[[^\]]{1,40}\]|\([^)]{1,40}\)|<[^>]{1,40}>|[.,!?;:…\-—~*]+)\s*)+$/i
const STRIP_INLINE_NOISE_TAG_RE =
  /\s*(?:\[(?:noise|music|silence|inaudible|unintelligible|static|cough|laughter|applause|background\s+noise|engine|wind|siren|ambulance|horn|honk|traffic|screaming|beep)\]|\((?:noise|music|silence|inaudible|unintelligible|static|cough|laughter|applause|background\s+noise|engine|wind|siren|ambulance|horn|honk|traffic|screaming|beep)\))\s*/gi

const SHORT_TERMINAL_INTERIM_RE =
  /^(?:(?:y|and|so|si|sí|no|ah|eh|bueno|okay|ok|okey|yeah|yep|nope)\s*,?\s*)*(?:no|nope|si|sí|yes|yeah|yep|ok|okay|okey|ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|va\s+a\s+ser\s+(?:es\s+)?todo|solamente|nada\s+m[aá]s|nada\s+gracias|solo|no[.,\s]+solo|est[aá]\s+bien|as[ií]\s+est[aá]\s+bien|no\s+gracias|no\s+thank\s+you|that'?s\s+(?:it|all)|it'?s\s+all|that(?:'ll|\s+will|\s+would)\s+be\s+(?:it|all|everything)|all\s+set|nothing\s+else|doordash|door\s*dash|uber\s*eats?|grubhub|grub\s*hub|regular|super|mediana|grande|medium|large|salsa\s+verde|salsa\s+roja|green\s+(?:salsa|sauce)|red\s+(?:salsa|sauce)|las\s+dos|ambas|both|ma[ií]z|harina|corn|flour|aparte|on\s+the\s+side|(?:de\s+)?(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana)|solo\s+queso|puro\s+queso|(?:solo\s+)?arroz\s+y\s+frijol(?:es)?|(?:con\s+)?poco\s+hielo|sin\s+hielo|light\s+ice|no\s+ice|burrito|gracias|muchas\s+gracias|thank\s+you|thanks)(?:\s*,?\s*(?:por\s+favor|please|gracias|thank\s+you|thanks))*[.!?]*$/i

const DANGLING_CLAUSE_END_RE =
  /\b(?:a|an|the|and|or|with|without|no|for|of|to|some|uh|um|uhh|umm|do|get|have|want|need|gonna|like|take|order|give|make|one|two|three|four|five|six|seven|eight|nine|ten|medium|large|mediana|mediano|grande|y|o|e|de|del|con|sin|para|un|una|unos|unas|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|el|la|los|las|me|da|dar|darme|dame|puede|puedes|podr[ií]a|podr[ií]as|ponme|regala|agarrar|quiero|quisiera|puedo|este|eh|mmm|tambi[eé]n|pero)\s*[,….]*$/i

const OPEN_STARTER_ONLY_RE =
  /^(?:(?:oh\s+)?(?:yes|yeah|si|sí|ok|okay|okey|um|uh|well|so|y|and|then|and\s+then)\s*,?\s*)*(?:(?:can|could)\s+i\s+(?:also\s+)?(?:get|have|do)(?:\s+(?:a|an|some))?|let\s+me\s+(?:get|do)(?:\s+(?:a|an|some))?|i(?:'ll|'d)\s+(?:also\s+)?(?:have|like|take|get|do)(?:\s+(?:a|an|some))?|i\s+(?:want|need)(?:\s+(?:a|an|some))?|give\s+me(?:\s+(?:a|an|some))?|(?:me\s+)?(?:puede|puedes|podr[ií]a|podr[ií]as|da|das|regala)\s*(?:dar|darme)?(?:\s+(?:un|una|unos|unas))?|quiero(?:\s+(?:un|una|unos|unas))?|quisiera(?:\s+(?:un|una|unos|unas))?|y\s+(?:un|una|unos|unas|dos|tres))\s*[,….]*$/i

/** Detecta un `FINAL` prematuro cortado a media frase en preposición/arranque ("I'll get a torta de", "And then I'll do", "Can I also do a taco the", "I need", "No, no, no. I want", "¿Puede dar"). */
const COMPLETE_SIZE_OR_QTY_REPLY_RE =
  /(?:\b(?:horchata|jamaica|tamarindo|pi[ñn]a|coca|coke|diet\s+coke|pepsi|sprite|fanta|lemonade|limonada|iced\s+tea|tea|agua(?:\s+fresca)?|bebida|drink|soda|refresco|una|un|a|yes|s[ií]|si|yeah|ok|okay)(?:\s*,\s*|\s+)(?:mediana?s?|medianos?|grandes?|medium|large)|\b(?:make\s+that|hazl[ao]s?|dej[ae]l[ao]s?\s+en|quiero|just|only|solo|solamente|mejor)(?:\s*,\s*|\s+)(?:one|two|three|four|five|six|uno|una|dos|tres|cuatro|cinco|seis))\s*[.!?]*$/i

export function isDanglingFinalFragment(text: string): boolean {
  const clean = String(text || '').trim()
  if (!clean || clean.length > 95) return false
  if (SHORT_TERMINAL_INTERIM_RE.test(clean)) return false
  if (COMPLETE_SIZE_OR_QTY_REPLY_RE.test(clean)) return false
  const words = clean.split(/\s+/).filter(Boolean)
  const endsBareSalsaAfterMods =
    words.length >= 4 &&
    /\b(?:no|sin|without|con|with)\s+\w+/i.test(clean) &&
    /\b(?:cebollas?|onions?|cilantro|crema|cream|queso|cheese|aguacate|guacamole|frijol(?:es)?|beans?|arroz|rice|todo|everything)\s+(?:salsa|sauce)\s*[.!?]*$/i.test(
      clean
    )
  return DANGLING_CLAUSE_END_RE.test(clean) || OPEN_STARTER_ONLY_RE.test(clean) || endsBareSalsaAfterMods
}

const DANGLING_FINAL_COALESCE_MS = 1_550
const MAX_COALESCE_WINDOW_MS = 3_800

const COMPLETE_ORDER_TAIL_RE =
  /\b(?:asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|jam[oó]n|salchicha|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|horchata|jamaica|tamarindo|pi[ñn]a|sprite|fanta|coca|coke|pepsi|champurrado|caf[eé]|flan|cheesecake|arroz|frijoles?|rice|beans|aguacate|guacamole|queso|cheese|crema|sour\s+cream|cebolla|onions?|cilantro|tomate|tomato|chile|salsa|hielo|ice|agua|water|mediana?s?|medium|grandes?|large|regular|super|verde|roja|green|red|aparte|on\s+the\s+side|por\s+favor|please|gracias|thank\s+you|thanks)[.!?]*$/i

/**
 * Calcula el silencio óptimo antes de cerrar un turno (`audioStreamEnd`):
 * - `550 ms` vivo (`650 ms` compat default `1,450 ms`): respuestas cortas completas ("Es todo", "That would be it", "Mediana", "Super", "DoorDash", o `"No."` en pregunta binaria como `close_condiments`)
 * - `780 ms` vivo (`950 ms` compat default `1,450 ms`): frase de orden completa (`>=3` palabras o `cantidad+platillo`, termina en carne/platillo/bebida/modificador/cortesía sin cláusula abierta)
 * - `1,550 ms`: cláusula abierta o duda a media frase ("Can I get a...", "¿Me das a...", "Y una...", "mulita or the")
 * - `baseFlushMs` (`1,080 ms` vivo en `v1.6.34`, `1,450 ms` compat): frase normal o ambigua
 */
export const TURN1_PRE_INTERIM_SILENCE_FLUSH_MS = 1_100

export function computeAdaptiveSilenceFlushMs(
  lastInterim: string,
  baseFlushMs = 1_450,
  activeExp?: ActiveEarExpectation | null,
  opts?: { isTurn1EmptyCart?: boolean }
): number {
  const clean = String(lastInterim || '').trim()
  if (!clean) {
    const isTurn1Open =
      opts?.isTurn1EmptyCart === true ||
      (!isShortAnswerOrClosingExpectation(activeExp) &&
        (!activeExp || (activeExp.kind === 'open_menu' && !activeExp.afterClosingPrompt)))
    if (isTurn1Open) {
      return Math.max(baseFlushMs, TURN1_PRE_INTERIM_SILENCE_FLUSH_MS)
    }
    return baseFlushMs
  }
  const shortFlushCap = baseFlushMs <= 1_200 ? 550 : 650
  const completeOrderCap = baseFlushMs <= 1_200 ? 780 : 950
  if (SHORT_TERMINAL_INTERIM_RE.test(clean)) {
    if (/^no[.!?]*$/i.test(clean)) {
      const isBinaryCloseState =
        activeExp?.kind === 'close_condiments' ||
        activeExp?.kind === 'high_qty' ||
        activeExp?.kind === 'sopes_confirm' ||
        activeExp?.kind === 'burrito_confirm' ||
        activeExp?.kind === 'nachos_placement'
      return isBinaryCloseState ? Math.min(baseFlushMs, shortFlushCap) : baseFlushMs
    }
    return Math.min(baseFlushMs, shortFlushCap)
  }
  if (!COMPLETE_SIZE_OR_QTY_REPLY_RE.test(clean) && (DANGLING_CLAUSE_END_RE.test(clean) || OPEN_STARTER_ONLY_RE.test(clean))) {
    return Math.max(baseFlushMs, 1_550)
  }
  const wordCount = clean.split(/\s+/).filter(Boolean).length
  const isTwoWordCompleteItem =
    wordCount === 2 &&
    /^(?:un|una|unos|unas|a|an|one|dos|two|tres|three|cuatro|four|cinco|five|more|extra|m[aá]s|\d+)\s+/i.test(clean)
  if (
    (wordCount >= 3 || isTwoWordCompleteItem) &&
    !/[…]\s*$/.test(clean) &&
    !/\b(?:o\s+el|o\s+la|or\s+the|or\s+a|or\s+an|umm?|uhh?|ehh?|hmm?)\s*$/i.test(clean) &&
    COMPLETE_ORDER_TAIL_RE.test(clean)
  ) {
    return Math.min(baseFlushMs, completeOrderCap)
  }
  return baseFlushMs
}

export interface KoreNativeTranscriberOptions {
  apiKey: string
  customVocabulary: string[]
  keepAliveWhileMuted?: boolean
  onLog?: (msg: string) => void
}

export interface LevelerOutput {
  pcm: Buffer
  /** RMS útil por encima del piso adaptativo (tras nivelado); < 0.011 bajo motor estacionario, >= 0.011 en voz suave. */
  rms: number
  /** RMS crudo sin modificar de la entrada. */
  rawRms: number
  /** Piso de ruido ambiental estimado dinámicamente. */
  noiseFloorRms: number
  /** Ganancia lineal efectiva aplicada a este bloque (ya clampeada al techo instantáneo anti-clipping). */
  gain: number
  /** `true` cuando el bloque supera significativamente el piso de ruido adaptativo (voz activa). */
  vadSpeech: boolean
}

const WARM_RESTING_GAIN = 2.2 // v1.6.40 (A2): +6.8 dB reposo tibio anti-aplastamiento de consonantes iniciales /k/, /t/, /p/, /s/, /θ/
const STREAM_TARGET_RMS = 0.085 // v1.6.40 (A2): -21.4 dBFS objetivo lineal sin bombeo silábico
const STREAM_MAX_GAIN = 6.0 // v1.6.40 (A2): tope suave en streaming vivo
const RESCUE_TARGET_RMS = 0.088 // v1.6.40 (A2): -21.1 dBFS objetivo limpio para ventana continua Dual-Ear
const RESCUE_MAX_GAIN = 6.0 // v1.6.54: baja de 8.5x (+18.6dB) a 6.0x (+15.6dB) para evitar inflar ruido de motor/eco
const MAX_AMBIENT_FLOOR_RMS = 0.038
const CLEAR_SPEECH_RMS_FLOOR = 0.042
const COMFORT_NOISE_AMP_PCM16 = 22 // ~ -60 dB / -63 dB inaudible comfort noise & anti-Noise-Gate dither
const PREWARM_COMFORT_FRAMES = 10 // 10 × 40 ms = 400 ms de calibración VAD tras setupComplete
const SETUP_COMPLETE_TIMEOUT_MS = 1_500
const RESCUE_ASR_MODEL = 'gemini-3.5-flash-lite'
const RESCUE_ASR_TIMEOUT_MS = 4_200
const RESCUE_PREROLL_CHUNKS = 15 // 600 ms pre-roll @ 40 ms/chunk (v1.6.16: evita recortar "Es todo." / "No.")
const RESCUE_MAX_TURN_CHUNKS = 300 // 12.0 s máx. @ 40 ms/chunk (~384 KB RAM — anillo continuo post-HPF/notch)
const RESCUE_SPAN_PRE_ONSET_FRAMES = 8 // v1.6.40 (A3): +320 ms (8 × 40 ms) margen pre-inicio vocal
const RESCUE_SPAN_POST_TAIL_FRAMES = 6 // v1.6.40 (A3): +240 ms (6 × 40 ms) margen post-cola vocal
export const SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS = 0.0065 // v1.6.40 (A4): -43.7 dBFS post-HPF en estados cortos/cierre
export const NEARBY_VOICE_WPS_EXEMPT_RMS = 0.050 // v1.6.40 (A4 #1316): >= -26 dBFS exento de rechazo wps lejano
export const SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES = 9 // v1.6.39 (P0-1 #570/#667): 360 ms (9 × 40 ms) drenaje acústico físico bocina exterior -> aire -> mic tras refRms >= 0.006
export const SILENT_TAIL_PREROLL_MAX_CHUNKS = 5 // v1.6.39 (P0-1): 200 ms (5 × 40 ms @ 16 kHz PCM16) ventana final limpia justo antes de PLAYBACK_DONE
export const SILENT_TAIL_MAX_REF_RMS = 0.006 // v1.6.38 (P0-1): solo guarda cuadros donde salida a bocina refRms < 0.006
export const SILENT_TAIL_MIN_SPEECH_PEAK_RMS = 0.014 // v1.6.38 (P0-1): umbral mínimo de inicio vocal para replay post-unmute
export const SILENT_TAIL_MAX_SPEAKER_LEAK_RMS = 0.095 // v1.6.58 (ee1e5ef2/aad18897): >= -20.4 dBFS tras TTS activo = sangrado físico bocina HME/WASAPI (cliente real <= 0.070)
export const MAX_CONTINUOUS_VAD_MS = 6_800 // v1.6.56 (#730): tope 6.8 s orden abierta bajo música/ruido (antes 9.5 s)
export const SHORT_ANSWER_MAX_CONTINUOUS_VAD_MS = 4_200 // v1.6.56 (#730): tope 4.2 s en respuestas cortas/pending/cierre

export function computeRawPcm16Rms(pcm16: Buffer): number {
  const samples = pcm16 ? pcm16.length >> 1 : 0
  if (samples <= 0) return 0
  let sumSq = 0
  for (let i = 0; i < samples; i++) {
    const s = pcm16.readInt16LE(i * 2) / 32768
    sumSq += s * s
  }
  return Math.sqrt(sumSq / samples)
}

export function normalizeForStaleInterimCheck(text: string): string {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export interface StaleCarryoverInterimOptions {
  /**
   * En arribo streaming vivo (`sc.interimInputTranscription`) con `turnSeq` coincidente,
   * acepta `interim` aunque `voiceEnergyBlocksInTurn === 0` siempre que NO tenga coincidencia léxica
   * (exacta o sufijo en frontera de palabra) con `prevFinalText` (fix `#133` `"Uh, regular?"`).
   */
  allowZeroVoiceBlocksWhenLexicallyDistinct?: boolean
}

/**
 * v1.6.38 / v1.6.40 (A4 #85 / #45 / #133): Detecta si un `interim` es un reciclado fantasma del turno anterior:
 * - Rechaza siempre paquetes vacíos, de un `turnSeq` anterior o con coincidencia léxica exacta/sufijo de `prevFinalText`.
 * - En promoción post-flush sin `opts.allowZeroVoiceBlocksWhenLexicallyDistinct`, mantiene guardia `voiceEnergyBlocksInTurn <= 0`.
 * - En streaming vivo (`allowZeroVoiceBlocksWhenLexicallyDistinct: true`), NO descarta interims léxicamente nuevos como `"regular?"`.
 */
export function isStaleCarryoverInterim(
  candidateInterim: string,
  prevFinalText: string,
  voiceEnergyBlocksInTurn: number,
  interimTurnSeq?: number,
  currentTurnSeq?: number,
  opts?: StaleCarryoverInterimOptions
): boolean {
  const candNorm = normalizeForStaleInterimCheck(candidateInterim)
  if (!candNorm) return true
  if (
    typeof interimTurnSeq === 'number' &&
    interimTurnSeq >= 0 &&
    typeof currentTurnSeq === 'number' &&
    interimTurnSeq !== currentTurnSeq
  ) {
    return true
  }
  const prevNorm = normalizeForStaleInterimCheck(prevFinalText)
  const isRepeatableShortReply = /^(?:regular|super|mediana|grande|medium|large|si|yes|no|solo|verde|roja|green|red|corn|flour|maiz|harina|dos|tres|one|two|three)$/.test(candNorm)
  if (
    prevNorm.length > 0 &&
    !(isRepeatableShortReply && voiceEnergyBlocksInTurn >= 2) &&
    (prevNorm === candNorm || prevNorm.endsWith(` ${candNorm}`))
  ) {
    return true
  }
  if (voiceEnergyBlocksInTurn <= 0 && !opts?.allowZeroVoiceBlocksWhenLexicallyDistinct) {
    return true
  }
  return false
}

const SINGLE_WORD_PENDING_EXPECTATION_KINDS = new Set<ActiveEarExpectation['kind']>([
  'tier',
  'drink_size',
  'drink_flavor',
  'tortilla',
  'salsa_color',
  'meat',
  'nachos_placement',
  'condiment_placement',
  'coffee_type',
  'coffee_condiments',
  'high_qty',
  'sopes_confirm',
  'burrito_confirm',
])

/**
 * v1.6.32 (#994) + v1.6.58 (#1049): Detecta un fragmento severamente incompleto de Live ASR:
 * - 1 palabra no terminal (ej. `"buche"` cuando el cliente dijo `"Ah, cuatro tacos de buche"` con `32` bloques = `1.28 s`
 *   de energía vocal activa; una palabra real aislada como `"tacos"` dura `~8` bloques = `320 ms`) -> rescate desde `>= 22` bloques
 *   (`>= 880 ms` de voz activa), salvo saludos cortos o respuestas esperadas a un `pending` puntual.
 * - 2 palabras cortas (`<= 18` chars, ej. `"y cebolla"`) -> rescate desde `>= 30` bloques (`>= 1.20 s` de voz activa).
 */
export function shouldRescueUnderTranscribedStub(
  text: string,
  activeVoiceBlocks: number,
  activeExpectation?: ActiveEarExpectation | null
): boolean {
  if (activeVoiceBlocks < 22) return false
  const clean = String(text || '').trim()
  if (!clean || clean.length > 18) return false
  if (DONE_PHRASE_RE.test(clean) || BARE_NO_DRINK_REPLY_RE.test(clean) || THANKS_ONLY_RE.test(clean)) {
    return false
  }
  if (/^(?:hola|hello|hi|hey|ready|listo|s[ií]|yes|yeah|no|ok|okay|buenos?\s+d[ií]as|buenas?\s+(?:tardes|noches))[.!?]*$/i.test(clean)) {
    return false
  }
  const words = clean.split(/\s+/).filter(Boolean)
  if (words.length === 1) {
    if (activeExpectation && SINGLE_WORD_PENDING_EXPECTATION_KINDS.has(activeExpectation.kind)) {
      const spec = buildContextualEarSpec(activeExpectation)
      if (spec?.matchesChoice(normalizeKoreText(clean))) {
        return activeVoiceBlocks >= 40
      }
    }
    return activeVoiceBlocks >= 22
  }
  if (words.length === 2) {
    return activeVoiceBlocks >= 30
  }
  return false
}

export const CLEAN_UNPRIMED_DRINK_REVERIFY_MIN_BYTES = 64_000 // ~2.0s @ 16 kHz mono PCM16 incl. ~560ms padding (~1.44s voz real)
const BARE_YES_ORIG_RE = /^(?:yes|yeah|yep|s[ií])[.!?]*$/i
const BARE_YES_ALLOWED_RE =
  /^(?:yes|yeah|yep|yup|si|claro|sure)(?:\s+(?:please|por\s+favor|gracias|thanks))?$/i

export function shouldSkipPrimedStateList(
  stateLabel: string | null | undefined,
  durationMs: number
): boolean {
  if (!stateLabel) return true
  if (stateLabel === 'dish' || stateLabel === 'dish_for_meat' || stateLabel === 'nachos_placement') {
    return true
  }
  // Omitir la lista larga en `drink_or_dessert` (incl. durationMs >= 1_200); preservar hints cortos en tortilla/close_condiments/salsa_color/drink_size/tier.
  return stateLabel === 'drink_or_dessert' && durationMs >= 1_200
}

export function normalizeContextualEarCandidate(candidate: string): string {
  return normalizeKoreText(candidate)
}

export function shouldUseCleanUnprimedReverifyPrompt(
  stateLabel: string,
  pcmByteLength: number
): boolean {
  if (stateLabel === 'dish' || stateLabel === 'dish_for_meat' || stateLabel === 'nachos_placement') {
    return true
  }
  return stateLabel === 'drink_or_dessert' && pcmByteLength >= CLEAN_UNPRIMED_DRINK_REVERIFY_MIN_BYTES
}

/**
 * Guardia mínima en `drink_or_dessert`: si llegara un `"Sí"`/`"Yes"` aislado, impide reescribirlo
 * a un platillo o bebida específica inventada, pero permite afirmativos corteses (`"Yes, please"`, `"Sí, por favor"`),
 * cierres (`"Es todo"`, `"That's it"`) y negativas (`"No gracias"`).
 */
export function shouldBlockBareYesRewriteToMenuItem(
  originalText: string,
  stateLabel: string,
  candNorm: string
): boolean {
  if (stateLabel !== 'drink_or_dessert') return false
  if (!BARE_YES_ORIG_RE.test(originalText.trim())) return false
  const norm = normalizeContextualEarCandidate(candNorm)
  if (!norm) return false
  if (BARE_YES_ALLOWED_RE.test(norm)) return false
  if (DONE_PHRASE_RE.test(norm)) return false
  if (BARE_NO_DRINK_REPLY_RE.test(norm)) return false
  if (THANKS_ONLY_RE.test(norm)) return false
  return true
}

const DUAL_EAR_RESCUE_PROMPT_BASE =
  `You are a strict verbatim bilingual (Spanish and English) drive-thru speech transcriber listening to an outdoor speaker microphone at Tacos Gavilan (tacos, cuatro tacos, burritos, super burrito, torta, sope, quesadilla, mulita, nachos, plato; meats: asada, pastor, pollo, carnitas, cabeza, lengua, buche, chorizo, milanesa, jamón, salchicha, cubana, veggie/no meat; drinks/extras: horchata, jamaica ("har-my-ka"), piña/pineapple ("half piña, half jamaica" — do NOT confuse with "half tea"), tamarindo, champurrado, Café de olla, Water/bottled water, Coke, Diet Coke, Coke Zero, Sprite, Fanta, Lemonade, Iced Tea, frijolitos/beans; closings: "es todo", "that's it", "that's all", "that'll be all"). Transcribe ONLY exact words spoken by the human customer in their exact language. NEVER swap "flour"/"harina" with "corn"/"maíz", and NEVER invent words or names not spoken.`

const VALID_DOMAIN_INTERIM_WORD_RE =
  /\b(?:tacos?|burritos?|burros?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|huevos?|eggs?|breakfast|flans?|cheesecakes?|asada|steak|beef|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|milanesa|cubana|jam[oó]n|ham|salchicha|sausage|veggie|vegetariano|horchatas?|jamaicas?|hibiscus|tamarindos?|pi[ñn]as?|pineapple|aguas?|champurrados?|caf[eé]s?|coffees?|olla|cocas?|cokes?|diet|zero|sprites?|fantas?|lemonades?|limonadas?|teas?|waters?|botellas?|bottles?|sodas?|refrescos?|drinks?|bebidas?|postres?|desserts?|arroz|rice|frijol(?:es|itos)?|beans?|quesos?|cheeses?|cremas?|cream(?:ers?)?|guacamole|aguacates?|avocados?|cebollas?|onions?|cilantro|salsas?|sauces?|verde|green|roja|red|lim[oó]n(?:es)?|limes?|lemons?|chiles?|jalape[ñn]os?|ensalada|salad|tortillas?|ma[ií]z|corn|harina|flour|hielo|ice|az[uú]car(?:es)?|sugars?|splenda|regular(?:es)?|normales?|sencill[oa]s?|s[uú]per|supreme|mediana?s?|medianos?|medium|grandes?|large|chica?s?|small|aparte|side|adentro|inside|encima|top|todo|all|everything|it|nothing|nada|solamente|solo|eso|set|done|good|fine|gracias|thanks|thank|please|favor|s[ií]|si|yes|yeah|yep|no|nope|ok|okay|hola|hi|hello|buenos|buenas|mande|what|huh|how|cu[aá]nto|total|price|precio|doordash|uber|grubhub|postmates|pickup|delivery|orden(?:es)?|orders?|person|persona|cajera|manager|representative|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\b/i

export function isSuspiciousNonDomainInterim(text: string): boolean {
  const clean = String(text || '').trim()
  if (!clean) return false
  const words = clean.split(/\s+/).filter(Boolean)
  if (words.length === 0 || words.length > 4) return false
  if (DONE_PHRASE_RE.test(clean) || THANKS_ONLY_RE.test(clean) || BARE_NO_DRINK_REPLY_RE.test(clean)) {
    return false
  }
  return !VALID_DOMAIN_INTERIM_WORD_RE.test(clean)
}

function wrapPcm16MonoToWav(pcm16: Buffer, sampleRate = 16_000): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm16.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm16.length, 40)
  return Buffer.concat([header, pcm16])
}

let ditherRngState = 0x5a17_c3d1
function nextDitherSample(amplitude = COMFORT_NOISE_AMP_PCM16): number {
  let x = ditherRngState | 0
  x ^= x << 13
  x ^= x >>> 17
  x ^= x << 5
  ditherRngState = x
  const span = amplitude * 2 + 1
  return ((x >>> 0) % span) - amplitude
}

/** Genera un bloque PCM16 mono de *comfort noise* inaudible (`±22` ≈ `-60 dB`, default `1280 B` = `40 ms @ 16 kHz`). */
export function createComfortNoisePcm16(byteLength = 1280, amplitude = COMFORT_NOISE_AMP_PCM16): Buffer {
  const safeBytes = Math.max(2, byteLength - (byteLength % 2))
  const buf = Buffer.allocUnsafe(safeBytes)
  const samples = safeBytes >> 1
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(nextDitherSample(amplitude), i * 2)
  }
  return buf
}

/** Inyecta *dither* mínimo inaudible (`±22` ≈ `-63 dB`) en una copia nueva sin mutar el buffer ni afectar `SoftLinearLeveler`. */
export function addInaudibleDitherPcm16(pcm16: Buffer, amplitude = COMFORT_NOISE_AMP_PCM16): Buffer {
  const samples = pcm16.length >> 1
  if (samples <= 0) return pcm16
  const out = Buffer.allocUnsafe(samples * 2)
  for (let i = 0; i < samples; i++) {
    const s = pcm16.readInt16LE(i * 2) + nextDitherSample(amplitude)
    out.writeInt16LE(Math.max(-32767, Math.min(32767, s)), i * 2)
  }
  return out
}

/**
 * v1.6.40 (A1): Sección IIR Biquad en Forma Directa II Transpuesta (Direct-Form II Transposed).
 * Preserva continuidad exacta de estado (`z1`, `z2`) entre cuadros PCM16 de 40 ms sin clics ni pérdida de precisión.
 */
export class BiquadDf2T {
  private z1 = 0
  private z2 = 0

  constructor(
    private readonly b0: number,
    private readonly b1: number,
    private readonly b2: number,
    private readonly a1: number,
    private readonly a2: number
  ) {}

  /** Pasa-altos Butterworth de 2.º orden (`fc = 85 Hz`, `Q = 0.7071`), respuesta plana `85–7,500 Hz`. */
  public static highPassButterworth(fsRate: number, fc: number, Q = Math.SQRT1_2): BiquadDf2T {
    const w0 = (2 * Math.PI * fc) / fsRate
    const cosw0 = Math.cos(w0)
    const sinw0 = Math.sin(w0)
    const alpha = sinw0 / (2 * Q)
    const b0 = (1 + cosw0) / 2
    const b1 = -(1 + cosw0)
    const b2 = (1 + cosw0) / 2
    const a0 = 1 + alpha
    const a1 = -2 * cosw0
    const a2 = 1 - alpha
    return new BiquadDf2T(b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)
  }

  /** Filtro Notch quirúrgico de 2.º orden (`f0` exacta, `Q` estrecho). */
  public static notch(fsRate: number, f0: number, Q: number): BiquadDf2T {
    const w0 = (2 * Math.PI * f0) / fsRate
    const cosw0 = Math.cos(w0)
    const sinw0 = Math.sin(w0)
    const alpha = sinw0 / (2 * Q)
    const b0 = 1
    const b1 = -2 * cosw0
    const b2 = 1
    const a0 = 1 + alpha
    const a1 = -2 * cosw0
    const a2 = 1 - alpha
    return new BiquadDf2T(b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)
  }

  public reset(): void {
    this.z1 = 0
    this.z2 = 0
  }

  public processSample(x: number): number {
    const y = this.b0 * x + this.z1
    this.z1 = this.b1 * x - this.a1 * y + this.z2
    this.z2 = this.b2 * x - this.a2 * y
    return y
  }
}

export interface WidebandFilterFrameResult {
  pcm: Buffer
  preNotchHpRms: number
  postFilterRms: number
  postFilterPeak: number
  lane2BeepNotchedFrames: number
  pureBeepAttenuatedFrames: number
}

/**
 * v1.6.40 (A1): Cadena de pre-filtrado limpio de banda ancha @ `16,000 Hz` (Pipeline B):
 * 1) Pasa-altos Butterworth de 2.º orden @ `85 Hz` (`Q = 0.7071`) ÚNICAMENTE (`85–7,500 Hz` plano; CERO pasa-bajos, CERO *high-shelf*).
 * 2) Triple *Notch* quirúrgico contra el pitido cuadrado de llegada de Torre 2 (`Lane 2` en Base HME `J7`):
 *    `666.67 Hz` (`Q = 16`), `2,000.0 Hz` (`Q = 22`) y `3,333.33 Hz` (`Q = 26`).
 * 3) Atenuación `-18 dB` (`0.125x`) de cuadros dominados por tono puro de Torre 2 sin habla simultánea, evitando falsos disparos
 *    de VAD mientras voz simultánea como `"Y un champurrado"` pasa íntegra y cristalina.
 */
export class WidebandCleanPreFilter16k {
  private readonly hp85: BiquadDf2T
  private readonly notch60: BiquadDf2T
  private readonly notch180: BiquadDf2T
  private readonly notch445: BiquadDf2T
  private readonly notch667: BiquadDf2T
  private readonly notch2000: BiquadDf2T
  private readonly notch3333: BiquadDf2T
  private prevBeepScale = 1.0

  constructor(fsRate = 16_000) {
    this.hp85 = BiquadDf2T.highPassButterworth(fsRate, 85, Math.SQRT1_2)
    // v1.6.43 (P1 DSP Forensics): notches quirúrgicos ultra-angostos contra hum eléctrico (60/180 Hz) y pitido HME (445 Hz)
    // con Q más alto en 445 Hz (Q=40 -> ancho -3dB de solo 11 Hz) para no comer formantes vocálicos (/u/, /o/ en "champurrado"),
    // y usando energía post-hum/445 como referencia de beep 666.7 Hz en isPureBeep para evitar falsos blanking -18 dB.
    this.notch60 = BiquadDf2T.notch(fsRate, 60.0, 18)
    this.notch180 = BiquadDf2T.notch(fsRate, 180.0, 32)
    this.notch445 = BiquadDf2T.notch(fsRate, 445.0, 42)
    this.notch667 = BiquadDf2T.notch(fsRate, 666.67, 16)
    this.notch2000 = BiquadDf2T.notch(fsRate, 2000.0, 22)
    this.notch3333 = BiquadDf2T.notch(fsRate, 3333.33, 26)
  }

  public reset(): void {
    this.hp85.reset()
    this.notch60.reset()
    this.notch180.reset()
    this.notch445.reset()
    this.notch667.reset()
    this.notch2000.reset()
    this.notch3333.reset()
    this.prevBeepScale = 1.0
  }

  public processFrame(pcm16: Buffer): WidebandFilterFrameResult {
    const n = pcm16 ? pcm16.length >> 1 : 0
    if (n <= 0) {
      return {
        pcm: pcm16,
        preNotchHpRms: 0,
        postFilterRms: 0,
        postFilterPeak: 0,
        lane2BeepNotchedFrames: 0,
        pureBeepAttenuatedFrames: 0,
      }
    }

    const hpFloats = new Float64Array(n)
    const outFloats = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const x = pcm16.readInt16LE(i * 2) / 32768
      const yHp = this.hp85.processSample(x)
      const yH60 = this.notch60.processSample(yHp)
      const yH180 = this.notch180.processSample(yH60)
      hpFloats[i] = yH180
      const yN445 = this.notch445.processSample(yH180)
      const yN1 = this.notch667.processSample(yN445)
      const yN2 = this.notch2000.processSample(yN1)
      outFloats[i] = this.notch3333.processSample(yN2)
    }

    const subBlock = 640 // 40 ms @ 16 kHz
    let totalPreSq = 0
    let totalPostSq = 0
    let overallPeak = 0
    let lane2BeepNotchedFrames = 0
    let pureBeepAttenuatedFrames = 0

    for (let start = 0; start < n; start += subBlock) {
      const end = Math.min(n, start + subBlock)
      const len = end - start
      const q1End = start + Math.max(1, Math.floor(len * 0.25))
      const q1Len = Math.max(1, q1End - start)
      const q4Start = start + Math.floor(len * 0.75)
      const q4Len = Math.max(1, end - q4Start)
      let preSq = 0
      let postSq = 0
      let q1PostSq = 0
      let q4PreSq = 0
      let q4PostSq = 0
      for (let i = start; i < end; i++) {
        const a = hpFloats[i]
        const c = outFloats[i]
        const a2 = a * a
        const c2 = c * c
        preSq += a2
        postSq += c2
        if (i < q1End) {
          q1PostSq += c2
        }
        if (i >= q4Start) {
          q4PreSq += a2
          q4PostSq += c2
        }
      }
      totalPreSq += preSq
      const preRms = Math.sqrt(preSq / len)
      const postRms = Math.sqrt(postSq / len)
      const q1PostRms = Math.sqrt(q1PostSq / q1Len)
      const q4PostRms = Math.sqrt(q4PostSq / q4Len)
      const minEdgeQuarterPostRms = Math.min(q1PostRms, q4PostRms)
      const removedRatio = preSq > 1e-12 ? Math.max(0, (preSq - postSq) / preSq) : 0
      const q4RemovedRatio = q4PreSq > 1e-12 ? Math.max(0, (q4PreSq - q4PostSq) / q4PreSq) : 0

      if (preRms >= 0.015 && removedRatio >= 0.55) {
        lane2BeepNotchedFrames += 1
      }

      const isPureBeep =
        preRms >= 0.022 &&
        removedRatio >= 0.65 &&
        (postRms < 0.028 || (len >= 160 && q4RemovedRatio >= 0.995))
      const targetScale = isPureBeep ? 0.125 : 1.0 // -18.06 dB pure-tone beep blanking
      if (isPureBeep) pureBeepAttenuatedFrames += 1

      const rampSamples = Math.min(32, len)
      for (let i = start; i < end; i++) {
        const k = i - start
        const scale =
          k < rampSamples && this.prevBeepScale !== targetScale
            ? this.prevBeepScale + ((targetScale - this.prevBeepScale) * (k + 1)) / rampSamples
            : targetScale
        const v = outFloats[i] * scale
        outFloats[i] = v
        totalPostSq += v * v
        const av = Math.abs(v)
        if (av > overallPeak) overallPeak = av
      }
      this.prevBeepScale = targetScale
    }

    const outBuf = Buffer.allocUnsafe(n * 2)
    for (let i = 0; i < n; i++) {
      const clamped = Math.max(-1, Math.min(1, outFloats[i]))
      outBuf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(clamped * 32767))), i * 2)
    }

    return {
      pcm: outBuf,
      preNotchHpRms: Math.sqrt(totalPreSq / n),
      postFilterRms: Math.sqrt(totalPostSq / n),
      postFilterPeak: overallPeak,
      lane2BeepNotchedFrames,
      pureBeepAttenuatedFrames,
    }
  }
}

/**
 * Helper puro exportado para barridos de respuesta en frecuencia y pruebas deterministas de `A1`
 * (`85 Hz` Butterworth HPF + triple *Notch* `666.67 / 2000 / 3333.33 Hz` @ `16 kHz` PCM16).
 */
export function applyWidebandCleanInputFilterPcm16(
  pcm16: Buffer,
  state?: WidebandCleanPreFilter16k
): Buffer {
  const filter = state ?? new WidebandCleanPreFilter16k(16_000)
  return filter.processFrame(pcm16).pcm
}

/**
 * v1.6.40 (A2): Normalización suave de ganancia de frase completa para ventana continua `rescuedPcm` (*Dual-Ear*):
 * - Calcula RMS activo sobre cuadros vocales, eleva hacia `targetRms = 0.088` con tope `8.5x` y rodilla `Math.tanh`
 *   por encima de `0.88` (`0.0%` *hard clipping*, sin aplastar transitorios ni inflar siseo).
 */
export function normalizeRescueSpanPcm16(pcm16: Buffer): { pcm: Buffer; appliedGain: number } {
  const samples = pcm16 ? pcm16.length >> 1 : 0
  if (samples <= 0) return { pcm: pcm16, appliedGain: 1.0 }

  const blockSamples = 640
  const totalBlocks = Math.floor(samples / blockSamples)
  let slicePeak = 0
  for (let i = 0; i < samples; i++) {
    const a = Math.abs(pcm16.readInt16LE(i * 2)) / 32768
    if (a > slicePeak) slicePeak = a
  }
  if (slicePeak < 1e-4) return { pcm: pcm16, appliedGain: 1.0 }

  let activeRms = slicePeak * 0.35
  let hpFloor = 0.003
  let p95BlockRms = slicePeak * 0.5
  if (totalBlocks > 0) {
    const blockRms = new Float64Array(totalBlocks)
    for (let b = 0; b < totalBlocks; b++) {
      let sq = 0
      const base = b * blockSamples
      for (let i = 0; i < blockSamples; i++) {
        const v = pcm16.readInt16LE((base + i) * 2) / 32768
        sq += v * v
      }
      blockRms[b] = Math.sqrt(sq / blockSamples)
    }
    const sorted = Array.from(blockRms).sort((a, b) => a - b)
    hpFloor = Math.max(0.0008, sorted[Math.floor(sorted.length * 0.2)] || 0.0012)
    p95BlockRms = Math.max(0.002, sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || activeRms)
    const vadThresh = Math.max(0.0030, hpFloor * 1.85)
    let activeSq = 0
    let activeCount = 0
    for (let b = 0; b < totalBlocks; b++) {
      if (blockRms[b] >= vadThresh * 0.85) {
        activeSq += blockRms[b] * blockRms[b]
        activeCount++
      }
    }
    if (activeCount > 0) {
      activeRms = Math.sqrt(activeSq / activeCount)
    }
  }

  const dynamicMaxGain = hpFloor <= 0.0025 ? 8.5 : RESCUE_MAX_GAIN
  const rawDesiredGain = Math.max(1.0, Math.min(dynamicMaxGain, RESCUE_TARGET_RMS / Math.max(1e-4, activeRms)))
  // v1.6.58 (#1049 Turn 1): acotar por energía vocal real (p95BlockRms) en lugar de un click aislado de 1 muestra;
  // el limitador suave Math.tanh (>0.88) protege 100% contra clipping sin ahogar voces lejanas/bajas.
  const blockPeakCap = 0.34 / Math.max(1e-4, p95BlockRms)
  const appliedGain = Math.max(1.0, Math.min(rawDesiredGain, Math.max(1.0, blockPeakCap)))
  if (appliedGain <= 1.05) {
    return { pcm: pcm16, appliedGain: 1.0 }
  }

  const out = Buffer.allocUnsafe(samples * 2)
  const allowSoftTailLift = hpFloor <= 0.0028 && totalBlocks >= 20 && activeRms < 0.016
  const softSpeechGate = Math.max(0.00225, hpFloor * 1.18)
  let prevGain = appliedGain
  for (let b = 0; b <= totalBlocks; b++) {
    const startSample = b * blockSamples
    const endSample = Math.min(samples, startSample + blockSamples)
    if (startSample >= endSample) break
    let targetBlockGain = appliedGain
    if (allowSoftTailLift && b < totalBlocks) {
      let sq = 0
      for (let i = startSample; i < endSample; i++) {
        const v = pcm16.readInt16LE(i * 2) / 32768
        sq += v * v
      }
      const bRms = Math.sqrt(sq / (endSample - startSample))
      if (bRms >= softSpeechGate && bRms * appliedGain < 0.058) {
        targetBlockGain = Math.min(16.0, appliedGain * 2.15, 0.062 / Math.max(1e-4, bRms))
      }
    }
    const nextGain = prevGain * 0.55 + targetBlockGain * 0.45
    const spanLen = Math.max(1, endSample - startSample)
    for (let i = startSample; i < endSample; i++) {
      const g = prevGain + ((nextGain - prevGain) * (i - startSample)) / spanLen
      const scaled = (pcm16.readInt16LE(i * 2) / 32768) * g
      const lim =
        Math.abs(scaled) <= 0.88
          ? scaled
          : Math.sign(scaled) * (0.88 + 0.10 * Math.tanh((Math.abs(scaled) - 0.88) / 0.10))
      out.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(lim * 32767))), i * 2)
    }
    prevGain = nextGain
  }
  return { pcm: out, appliedGain }
}

/**
 * Nivelador lineal continuo sin bombeo v1.6.40 (`A2` Warm-Resting `2.2x`) sobre señal limpia post-HPF/post-Notch:
 * - Mantiene ganancia tibia en reposo de `2.2x` (`+6.8 dB`) para que consonantes iniciales sordas `/k/, /t/, /p/, /s/, /θ/`
 *   (`"Cuatro"`, `"Can I"`, `"Three"`, `"Aparte"`) jamás sean aplastadas a `1.0x` frente a `5.4x` en la vocal.
 * - Adaptación suave de envolvente (`alpha = 0.12` ataque y liberación suave, `targetRms = 0.085`, `maxGain = 6.0x`).
 * - Techo instantáneo *lookahead* de 40 ms + limitador *soft-knee* `Math.tanh` desde `0.88` (`0.0%` *hard clipping*).
 */
export class SoftLinearLeveler {
  private currentGain = WARM_RESTING_GAIN
  private prevAppliedGain = WARM_RESTING_GAIN
  private noiseFloorRms = 0.0012
  private prevRawRms = 0.0012
  private steadyBlocks = 0
  private readonly targetRms = STREAM_TARGET_RMS
  private readonly maxGain = STREAM_MAX_GAIN

  public reset(): void {
    this.currentGain = WARM_RESTING_GAIN
    this.prevAppliedGain = WARM_RESTING_GAIN
    this.noiseFloorRms = 0.0012
    this.prevRawRms = 0.0012
    this.steadyBlocks = 0
  }

  public getNoiseFloorRms(): number {
    return this.noiseFloorRms
  }

  /**
   * v1.6.38 / v1.6.40: Recalibra el piso ambiental tras `>= 9.5 s` continuos de VAD abierto
   * (después de disparar rescate *Dual-Ear* sobre el tramo capturado).
   */
  public recalibrateNoiseFloor(observedRawRms: number): void {
    const clamped = Math.max(0.003, Math.min(MAX_AMBIENT_FLOOR_RMS, observedRawRms * 0.85))
    this.noiseFloorRms = clamped
    this.prevRawRms = clamped
    this.steadyBlocks = 18
    const safeWarm = Math.max(1.2, Math.min(WARM_RESTING_GAIN, 0.032 / Math.max(0.001, clamped)))
    this.currentGain = safeWarm
    this.prevAppliedGain = safeWarm
  }

  public resetOnUnmute(): void {
    this.steadyBlocks = 0
    this.noiseFloorRms = Math.max(0.0008, Math.min(this.noiseFloorRms, 0.016))
    this.prevRawRms = this.noiseFloorRms
    const warmStart = Math.max(1.6, Math.min(WARM_RESTING_GAIN, 0.032 / Math.max(0.001, this.noiseFloorRms)))
    this.currentGain = warmStart
    this.prevAppliedGain = warmStart
  }

  public process(pcm16: Buffer): LevelerOutput {
    const samples = pcm16.length >> 1
    if (samples <= 0) {
      return { pcm: pcm16, rms: 0, rawRms: 0, noiseFloorRms: this.noiseFloorRms, gain: 1, vadSpeech: false }
    }

    let sumSq = 0
    let peak = 0
    for (let i = 0; i < samples; i++) {
      const s = pcm16.readInt16LE(i * 2) / 32768
      const a = Math.abs(s)
      if (a > peak) peak = a
      sumSq += s * s
    }
    const rawRms = Math.sqrt(sumSq / samples)

    const relDiff = Math.abs(rawRms - this.prevRawRms) / Math.max(0.0004, this.prevRawRms)
    this.prevRawRms = rawRms

    // Post-85Hz-HPF el piso real mediano cae a -61.74 dBFS (~0.00082 RMS); solo <= 0.0022 (-53.1 dBFS) es siseo basal puro
    const isLowAmbientHiss = rawRms <= 0.0022 && peak < 0.012
    const isAboveFloorJump = rawRms > this.noiseFloorRms * 1.45 && rawRms >= CLEAR_SPEECH_RMS_FLOOR
    const relJumpLimit = isLowAmbientHiss ? 0.28 : 0.14
    if (relDiff >= relJumpLimit || isAboveFloorJump) {
      this.steadyBlocks = 0
    } else if (rawRms > 0.0015 && rawRms < CLEAR_SPEECH_RMS_FLOOR) {
      this.steadyBlocks = Math.min(25, this.steadyBlocks + 1)
    } else {
      this.steadyBlocks = Math.max(0, this.steadyBlocks - 2)
    }

    const preExcess = Math.max(0, rawRms - this.noiseFloorRms * 1.20)
    const preThreshold = Math.max(0.0022, this.noiseFloorRms * 0.95)
    const likelySpeech = !isLowAmbientHiss && preExcess >= preThreshold && (isAboveFloorJump || this.steadyBlocks < 15)

    if (rawRms < this.noiseFloorRms) {
      this.noiseFloorRms = this.noiseFloorRms * 0.78 + rawRms * 0.22
    } else if (isLowAmbientHiss) {
      this.noiseFloorRms = this.noiseFloorRms * 0.78 + rawRms * 0.22
    } else if (this.steadyBlocks >= 15 && rawRms < CLEAR_SPEECH_RMS_FLOOR) {
      this.noiseFloorRms = this.noiseFloorRms * 0.82 + rawRms * 0.18
    } else if (!likelySpeech) {
      this.noiseFloorRms = this.noiseFloorRms * 0.994 + Math.min(rawRms, MAX_AMBIENT_FLOOR_RMS) * 0.006
    }
    this.noiseFloorRms = Math.max(0.0004, Math.min(MAX_AMBIENT_FLOOR_RMS, this.noiseFloorRms))

    const excessRawRms = Math.max(0, rawRms - this.noiseFloorRms * 1.20)
    const dynamicThreshold = Math.max(0.0022, this.noiseFloorRms * 0.95)
    const vadSpeech = !isLowAmbientHiss && excessRawRms >= dynamicThreshold && (isAboveFloorJump || this.steadyBlocks < 18)

    // Ganancia continua sin bombeo (A2): reposo tibio 2.2x + adaptación suave alpha = 0.12
    const instantPeakCap = peak > 0.001 ? 0.88 / peak : this.maxGain
    const warmIdleTarget =
      this.steadyBlocks >= 15 && this.noiseFloorRms > 0.014
        ? Math.max(1.2, Math.min(WARM_RESTING_GAIN, 0.032 / this.noiseFloorRms))
        : WARM_RESTING_GAIN
    if (rawRms >= 0.0045 && (vadSpeech || this.steadyBlocks < 15)) {
      const desired = Math.max(1.0, Math.min(this.maxGain, this.targetRms / rawRms))
      this.currentGain = this.currentGain + (desired - this.currentGain) * 0.12
    } else {
      this.currentGain = this.currentGain + (warmIdleTarget - this.currentGain) * 0.06
    }

    const effectiveGain = Math.max(0.2, Math.min(this.currentGain, instantPeakCap))
    if (effectiveGain < this.currentGain) {
      this.currentGain = this.currentGain * 0.65 + effectiveGain * 0.35
    }
    const startGain = Math.min(this.prevAppliedGain, instantPeakCap)
    this.prevAppliedGain = effectiveGain

    let outPcm = pcm16
    if (Math.abs(effectiveGain - 1.0) > 0.02 || Math.abs(startGain - 1.0) > 0.02) {
      outPcm = Buffer.allocUnsafe(pcm16.length)
      const denom = Math.max(1, samples - 1)
      for (let i = 0; i < samples; i++) {
        const g = startGain + ((effectiveGain - startGain) * i) / denom
        const scaled = (pcm16.readInt16LE(i * 2) / 32768) * g
        const limited =
          Math.abs(scaled) <= 0.88
            ? scaled
            : Math.sign(scaled) * (0.88 + 0.10 * Math.tanh((Math.abs(scaled) - 0.88) / 0.10))
        outPcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(limited * 32767))), i * 2)
      }
    }

    const speechOutRms = vadSpeech ? rawRms * effectiveGain : excessRawRms * effectiveGain
    return {
      pcm: outPcm,
      rms: speechOutRms,
      rawRms,
      noiseFloorRms: this.noiseFloorRms,
      gain: effectiveGain,
      vadSpeech,
    }
  }
}

function normalizeGeminiLangCode(raw?: string | null): KoreLang | null {
  if (!raw) return null
  const low = raw.toLowerCase()
  if (low.startsWith('es')) return 'es'
  if (low.startsWith('en')) return 'en'
  return null
}

/** Limpia etiquetas acústicas no verbales (`[noise]`, `[siren]`, `(cough)`), quita puntuación inicial huérfana (`. Es todo.`) y descarta solo puntuación. */
export function cleanTranscriptFragment(raw: string): string {
  const stripped = String(raw || '')
    .replace(/\u0000/g, '')
    .replace(STRIP_INLINE_NOISE_TAG_RE, ' ')
    .replace(
      /\b(uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|one|two|three|four|five|six|seven|eight|nine|ten)(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|horchatas?|jamaicas?|tamarindos?|champurrados?)\b/gi,
      '$1 $2'
    )
    .replace(
      /\b(?:un|una)\s+(dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce)\s+(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?)\b/gi,
      '$1 $2'
    )
    .replace(/^[.,!?;:…\-—~*\s]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!stripped || NON_SPEECH_TAG_RE.test(stripped)) return ''
  // Exigir al menos 1 letra o dígito real
  if (!/[\p{L}\p{N}]/u.test(stripped)) return ''
  return stripped
}

export class KoreNativeTranscriber extends EventEmitter {
  private readonly ai: GoogleGenAI
  private readonly rescueAi: GoogleGenAI
  private readonly preFilter = new WidebandCleanPreFilter16k(16_000)
  private readonly leveler = new SoftLinearLeveler()
  private session: Session | null = null
  private active = false
  private muted = false
  private lastUnmutedAtMs = 0
  private connEpoch = 0
  private lastSentAtMs = 0
  private lastInterim = ''
  private interimIdleTimer: ReturnType<typeof setTimeout> | null = null
  private postFlushFallbackTimer: ReturnType<typeof setTimeout> | null = null
  private unheardTurnTimer: ReturnType<typeof setTimeout> | null = null
  private lastPromotedFallback: { text: string; atMs: number } | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pendingCoalescedFinal: { text: string; lang: KoreLang | null; startedAtMs: number; merges: number } | null = null
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts = 0
  private lastSpeechAtMs = 0
  private speechBlocksInTurn = 0
  private voiceEnergyBlocksInTurn = 0
  private maxVoiceRawRmsInTurn = 0
  private ignoreUnheardUntilMs = 0
  private preRollChunks: Buffer[] = []
  private turnPcmChunks: Buffer[] = []
  private rescueSeq = 0
  private rescueInFlight = false
  private rescueAbort: AbortController | null = null
  private lastAssistantPrompt = ''
  private lastAssistantPromptAtMs = 0
  private activeExpectation: ActiveEarExpectation | null = null
  private lastFinalRawPcm: Buffer | null = null
  private lastFinalVoiceBlocks = 0
  private reverifyInFlight = false
  private speechOpen = false
  private flushScheduled = false
  private explicitlyClosed = false
  private mutedSilentTailChunks: Buffer[] = []
  private silentRefDrainFrames = 0
  private sawActiveRefInMuteWindow = false
  private audioSentSinceStreamEnd = false
  private turnSeq = 0
  private lastInterimTurnSeq = -1
  private unmutedFramesInCurrentTurn = 0
  private lastTurnFinalText = ''
  private speechOpenedAtMs = 0
  private continuousVadOpenMs = 0
  private closingUnheardCountInCar = 0
  private unmutedRingChunks: Buffer[] = []
  private unmutedRingBaseSeq = 0
  private firstVoiceFrameSeq = -1
  private lastVoiceFrameSeq = -1
  private turnVoiceFrameRmsList: number[] = []
  private turnAllFrameRmsList: number[] = []
  private maxVoicePeakAmpInTurn = 0
  private maxObservedPeakAmpInTurn = 0
  private lane2BeepNotchedFramesInTurn = 0
  private lastTurnAcoustics: TurnAcousticMetrics | null = null
  private liveWsInterimAcceptedInTurn = false
  private maxVadProtectedRescueSeq = -1
  private postUnmuteEchoGuardSeq = -1

  constructor(private readonly opts: KoreNativeTranscriberOptions) {
    super()
    this.ai = new GoogleGenAI({
      apiKey: opts.apiKey,
      httpOptions: { apiVersion: 'v1beta' },
    })
    this.rescueAi = new GoogleGenAI({
      apiKey: opts.apiKey,
    })
  }

  public isActive(): boolean {
    return this.active && this.session !== null
  }

  public get isMuted(): boolean {
    return this.muted
  }

  /** v1.6.42 (#8342707d): indica si Dual-Ear está en espera/en vuelo para evitar que el nudge de silencio interrumpa una respuesta recién dicha. */
  public isRescueInFlight(): boolean {
    return this.rescueInFlight || this.reverifyInFlight || this.unheardTurnTimer !== null
  }

  public getTurnSeq(): number {
    return this.turnSeq
  }

  public getMutedSilentTailCount(): number {
    return this.mutedSilentTailChunks.length
  }

  public getSilentRefDrainFrames(): number {
    return this.silentRefDrainFrames
  }

  public getLastTurnFinalText(): string {
    return this.lastTurnFinalText
  }

  public getLastTurnAcoustics(): TurnAcousticMetrics | null {
    return this.lastTurnAcoustics
  }

  private resetTurnRingAndAcoustics(clearRingBuffer: boolean): void {
    if (clearRingBuffer) {
      this.unmutedRingChunks = []
      this.unmutedRingBaseSeq = 0
      this.postUnmuteEchoGuardSeq = -1
    }
    this.firstVoiceFrameSeq = -1
    this.lastVoiceFrameSeq = -1
    this.turnVoiceFrameRmsList = []
    this.turnAllFrameRmsList = []
    this.maxVoicePeakAmpInTurn = 0
    this.maxObservedPeakAmpInTurn = 0
    this.lane2BeepNotchedFramesInTurn = 0
    this.liveWsInterimAcceptedInTurn = false
  }

  private snapshotCurrentTurnAcoustics(): TurnAcousticMetrics | null {
    if (this.turnVoiceFrameRmsList.length === 0 && this.turnAllFrameRmsList.length === 0) {
      return null
    }
    const activeList =
      this.turnVoiceFrameRmsList.length > 0 ? this.turnVoiceFrameRmsList : this.turnAllFrameRmsList
    const sorted = [...activeList].sort((a, b) => a - b)
    const p90Idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * 0.9)))
    const p90Rms = Math.max(1e-5, sorted[p90Idx] || 1e-5)
    const peakAmp = Math.max(
      p90Rms,
      this.turnVoiceFrameRmsList.length > 0 ? this.maxVoicePeakAmpInTurn : this.maxObservedPeakAmpInTurn
    )
    const floorRms = Math.max(1e-5, this.leveler.getNoiseFloorRms())
    const toDb = (lin: number): number =>
      Number(Math.max(-96, Math.min(0, 20 * Math.log10(Math.max(1e-5, lin)))).toFixed(2))
    const speechPeakDbFs = toDb(peakAmp)
    const speechP90DbFs = toDb(p90Rms)
    const noiseFloorHp85DbFs = toDb(floorRms)
    const snrHp85Db = Number((speechP90DbFs - noiseFloorHp85DbFs).toFixed(2))
    return {
      speechPeakDbFs,
      speechP90DbFs,
      noiseFloorHp85DbFs,
      snrHp85Db,
      lane2BeepNotchedFrames: this.lane2BeepNotchedFramesInTurn,
    }
  }

  /**
   * v1.6.40 (A3): Recorta la ventana continua `[firstVoiceIdx - 8 .. lastVoiceIdx + 6]` (`+320 ms` pre-onset
   * + `+240 ms` post-tail) desde el anillo circular `12 s` post-HPF/notch, devolviendo también `spanFrames` real.
   */
  private sliceContinuousRescuedSpan(): { rescuedPcm: Buffer | null; spanFrames: number } {
    const ringLen = this.unmutedRingChunks.length
    if (
      ringLen > 0 &&
      this.firstVoiceFrameSeq >= 0 &&
      this.lastVoiceFrameSeq >= this.firstVoiceFrameSeq
    ) {
      const firstVoiceIdx = Math.max(0, this.firstVoiceFrameSeq - this.unmutedRingBaseSeq)
      const lastVoiceIdx = Math.min(ringLen - 1, this.lastVoiceFrameSeq - this.unmutedRingBaseSeq)
      if (lastVoiceIdx >= firstVoiceIdx) {
        let sliceStartIdx = Math.max(0, firstVoiceIdx - RESCUE_SPAN_PRE_ONSET_FRAMES)
        if (this.postUnmuteEchoGuardSeq >= 0 && this.firstVoiceFrameSeq >= this.postUnmuteEchoGuardSeq) {
          const guardIdx = Math.max(0, this.postUnmuteEchoGuardSeq - this.unmutedRingBaseSeq)
          if (guardIdx <= firstVoiceIdx) {
            sliceStartIdx = Math.max(sliceStartIdx, guardIdx)
          }
        }
        // v1.6.58 (#1049 Turn 1): extender cola vocal hasta +28 cuadros (1.12 s) si el cliente baja el volumen al final
        // de la oración ("...de milanesa?" a rms=0.0033 vs nf=0.0021, justo debajo de vadSpeech=0.0046).
        const softTailMinRms = Math.max(0.0028, this.leveler.getNoiseFloorRms() * 1.42)
        const maxSoftScanIdx = Math.min(ringLen - 1, lastVoiceIdx + 28)
        let effectiveLastVoiceIdx = lastVoiceIdx
        for (let scanIdx = lastVoiceIdx + 1; scanIdx <= maxSoftScanIdx; scanIdx++) {
          if (computeRawPcm16Rms(this.unmutedRingChunks[scanIdx]) >= softTailMinRms) {
            effectiveLastVoiceIdx = scanIdx
          }
        }
        const hadSoftTrailingSpeech = effectiveLastVoiceIdx > lastVoiceIdx
        const postTailFrames = hadSoftTrailingSpeech
          ? Math.max(RESCUE_SPAN_POST_TAIL_FRAMES, 18)
          : isShortAnswerOrClosingExpectation(this.activeExpectation, this.lastAssistantPrompt)
            ? Math.max(RESCUE_SPAN_POST_TAIL_FRAMES, 10)
            : RESCUE_SPAN_POST_TAIL_FRAMES
        const sliceEndIdx = Math.min(ringLen - 1, effectiveLastVoiceIdx + postTailFrames)
        const sliced = this.unmutedRingChunks.slice(sliceStartIdx, sliceEndIdx + 1)
        const spanFrames = effectiveLastVoiceIdx - firstVoiceIdx + 1
        return {
          rescuedPcm: sliced.length > 0 ? Buffer.concat(sliced) : null,
          spanFrames,
        }
      }
    }
    if (this.turnPcmChunks.length > 0) {
      const fallbackPcm = Buffer.concat(this.turnPcmChunks)
      const approxFrames = Math.max(1, Math.round((fallbackPcm.length >> 1) / 640))
      return { rescuedPcm: fallbackPcm, spanFrames: Math.max(this.voiceEnergyBlocksInTurn, approxFrames) }
    }
    return { rescuedPcm: null, spanFrames: 0 }
  }

  private pushCleanFrameToRing(cleanPcm16: Buffer): number {
    this.unmutedRingChunks.push(cleanPcm16)
    while (this.unmutedRingChunks.length > RESCUE_MAX_TURN_CHUNKS) {
      this.unmutedRingChunks.shift()
      this.unmutedRingBaseSeq += 1
    }
    return this.unmutedRingBaseSeq + this.unmutedRingChunks.length - 1
  }

  private isReadyForAudio(): boolean {
    return this.active || !this.explicitlyClosed
  }

  private recordMutedSilentTailFrame(rawPcm16: Buffer, refRms?: number): void {
    if (!rawPcm16 || rawPcm16.length < 2) return
    if (typeof refRms !== 'number' || !Number.isFinite(refRms)) return
    if (refRms < SILENT_TAIL_MAX_REF_RMS) {
      if (this.sawActiveRefInMuteWindow) {
        // v1.6.58 (ee1e5ef2 / aad18897): si la bocina HME/WASAPI sigue sonando fuerte (>= 0.095 RMS) tras vaciarse refPlayQueue,
        // es audio propio de Kore (cliente exterior real <= 0.070 RMS) -> reiniciar drenaje para cero falso SPEECH_UNHEARD.
        if (computeRawPcm16Rms(rawPcm16) >= SILENT_TAIL_MAX_SPEAKER_LEAK_RMS) {
          this.silentRefDrainFrames = 0
          if (this.mutedSilentTailChunks.length > 0) {
            this.mutedSilentTailChunks = []
          }
          return
        }
        this.silentRefDrainFrames += 1
        if (this.silentRefDrainFrames <= SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES) {
          return
        }
      }
      this.mutedSilentTailChunks.push(Buffer.from(rawPcm16))
      while (this.mutedSilentTailChunks.length > SILENT_TAIL_PREROLL_MAX_CHUNKS) {
        this.mutedSilentTailChunks.shift()
      }
    } else {
      // refRms >= 0.006 -> bocina de Kora activa: reiniciar drenaje acústico físico de 360 ms (9 cuadros) y purgar cola
      this.sawActiveRefInMuteWindow = true
      this.silentRefDrainFrames = 0
      if (this.mutedSilentTailChunks.length > 0) {
        this.mutedSilentTailChunks = []
      }
    }
  }

  /** Registra la última pregunta/frase hablada por Kora para dar contexto sin inventar palabras al Oído Dual. */
  public setLastAssistantPrompt(text: string): void {
    const cleaned = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140)
    this.lastAssistantPrompt = cleaned
    this.lastAssistantPromptAtMs = cleaned ? Date.now() : 0
  }

  /** v1.6.30: Registra el paso activo del menú para el Oído Guiado por Estado (*State-Aware Contextual Ear*). */
  public setActiveExpectation(exp: ActiveEarExpectation | null): void {
    this.activeExpectation = exp
  }

  /**
   * Indica si el cliente está hablando o tuvo actividad vocal/interim reciente (`withinMs`, default 2.5 s).
   * Evita que el aviso de silencio (`silenceNudgeTimer`) interrumpa y mutée el micrófono en medio del Turno 1 (#728).
   */
  public isSpeechActiveRecently(withinMs = 2_500): boolean {
    if (!this.active || this.muted) return false
    if (this.speechOpen || this.rescueInFlight) return true
    if (this.lastInterim.trim().length > 0) return true
    return this.lastSpeechAtMs > 0 && Date.now() - this.lastSpeechAtMs < withinMs
  }

  private cancelActiveRescue(forceCancelMaxVad = true): void {
    if (!forceCancelMaxVad && this.rescueInFlight && this.rescueSeq === this.maxVadProtectedRescueSeq) {
      return
    }
    this.maxVadProtectedRescueSeq = -1
    this.rescueSeq++
    this.rescueInFlight = false
    if (this.rescueAbort) {
      try {
        this.rescueAbort.abort()
      } catch {
        // noop
      }
      this.rescueAbort = null
    }
  }

  public setMuted(muted: boolean): void {
    const prevMuted = this.muted
    this.muted = muted
    if (muted) {
      this.silentRefDrainFrames = 0
      this.sawActiveRefInMuteWindow = false
      this.mutedSilentTailChunks = []
    }
    if (muted && !prevMuted) {
      // v1.6.38 (P0-3): enviar SIEMPRE audioStreamEnd:true al mutear si hubo interim abierto O cuadros de audio desde el último audioStreamEnd
      const shouldEndStream = this.lastInterim.trim().length > 0 || this.audioSentSinceStreamEnd
      this.turnSeq++
      this.lastInterimTurnSeq = -1
      this.unmutedFramesInCurrentTurn = 0
      this.speechOpen = false
      this.speechOpenedAtMs = 0
      this.continuousVadOpenMs = 0
      this.speechBlocksInTurn = 0
      this.voiceEnergyBlocksInTurn = 0
      this.maxVoiceRawRmsInTurn = 0
      this.preRollChunks = []
      this.turnPcmChunks = []
      this.resetTurnRingAndAcoustics(true)
      this.flushScheduled = false
      this.lastInterim = ''
      this.clearInterimTimer()
      this.clearPostFlushFallbackTimer()
      this.clearUnheardTurnTimer()
      this.clearCoalesceFinal()
      this.cancelActiveRescue(true)
      if (shouldEndStream && this.active && this.session) {
        try {
          this.session.sendRealtimeInput({ audioStreamEnd: true })
          this.audioSentSinceStreamEnd = false
          this.lastSentAtMs = Date.now()
        } catch {
          // noop
        }
      } else {
        this.audioSentSinceStreamEnd = false
      }
    } else if (!muted && prevMuted) {
      const echoFreeTail = this.mutedSilentTailChunks.splice(0)
      this.leveler.resetOnUnmute()
      this.turnSeq++
      this.lastInterimTurnSeq = -1
      this.unmutedFramesInCurrentTurn = 0
      this.lastUnmutedAtMs = Date.now()
      this.ignoreUnheardUntilMs = echoFreeTail.length > 0 ? 0 : this.lastUnmutedAtMs + 40
      this.lastInterim = ''
      this.speechOpen = false
      this.speechOpenedAtMs = 0
      this.continuousVadOpenMs = 0
      this.voiceEnergyBlocksInTurn = 0
      this.maxVoiceRawRmsInTurn = 0
      this.preRollChunks = []
      this.turnPcmChunks = []
      this.resetTurnRingAndAcoustics(true)

      if (echoFreeTail.length > 0 && this.isReadyForAudio()) {
        let tailPeakRms = 0
        for (const frame of echoFreeTail) {
          const rms = computeRawPcm16Rms(frame)
          if (rms > tailPeakRms) tailPeakRms = rms
        }
        const onsetMinRms = Math.max(
          SILENT_TAIL_MIN_SPEECH_PEAK_RMS,
          this.leveler.getNoiseFloorRms() * 2.2
        )
        if (tailPeakRms >= onsetMinRms) {
          this.opts.onLog?.(
            `[Transcriber] Replaying ${echoFreeTail.length} echo-free silent-tail frames (${echoFreeTail.length * 40}ms, peakRms=${tailPeakRms.toFixed(4)} >= ${onsetMinRms.toFixed(4)})`
          )
          for (const frame of echoFreeTail) {
            if (frame.length > 0) this.pushPcm16(frame)
          }
        } else {
          const cleanPreRoll = echoFreeTail
            .slice(-RESCUE_PREROLL_CHUNKS)
            .map((fr) => this.preFilter.processFrame(fr).pcm)
          this.preRollChunks = cleanPreRoll
          for (const cleanFr of cleanPreRoll) {
            this.pushCleanFrameToRing(cleanFr)
          }
          this.postUnmuteEchoGuardSeq = this.unmutedRingBaseSeq + this.unmutedRingChunks.length + 4
        }
      } else {
        this.postUnmuteEchoGuardSeq = this.unmutedRingBaseSeq + 4
      }
    }
  }

  /**
   * v1.6.16: inyecta audio crudo previo (pre-roll <= 600 ms) capturado durante un barge-in confirmado
   * para no perder la primera sílaba del cliente ("Salsa roja...", "No...").
   */
  public pushPreRollAfterBargeIn(chunks: Buffer[]): void {
    if (!this.active || this.muted || chunks.length === 0) return
    this.ignoreUnheardUntilMs = 0
    for (const chunk of chunks) {
      if (chunk.length > 0) this.pushPcm16(chunk)
    }
  }

  public async openForCar(): Promise<void> {
    await this.closeForCar()
    const myEpoch = ++this.connEpoch
    this.explicitlyClosed = false
    this.active = true
    this.muted = false
    this.preFilter.reset()
    this.leveler.reset()
    this.lastInterim = ''
    this.speechOpen = false
    this.speechOpenedAtMs = 0
    this.continuousVadOpenMs = 0
    this.speechBlocksInTurn = 0
    this.voiceEnergyBlocksInTurn = 0
    this.maxVoiceRawRmsInTurn = 0
    this.ignoreUnheardUntilMs = 0
    this.preRollChunks = []
    this.turnPcmChunks = []
    this.resetTurnRingAndAcoustics(true)
    this.lastTurnAcoustics = null
    this.mutedSilentTailChunks = []
    this.silentRefDrainFrames = 0
    this.sawActiveRefInMuteWindow = false
    this.audioSentSinceStreamEnd = false
    this.turnSeq = 0
    this.lastInterimTurnSeq = -1
    this.unmutedFramesInCurrentTurn = 0
    this.lastTurnFinalText = ''
    this.closingUnheardCountInCar = 0
    this.flushScheduled = false
    this.clearUnheardTurnTimer()
    this.cancelActiveRescue(true)
    this.reconnectAttempts = 0
    await this.connectWebSocket(myEpoch)
  }

  private scheduleReconnect(expectedEpoch: number): void {
    if (!this.active || expectedEpoch !== this.connEpoch) return
    if (this.reconnectTimer || this.reconnectAttempts >= 4) return
    const delayMs = Math.min(4000, 600 * Math.pow(2, this.reconnectAttempts++))
    this.opts.onLog?.(`[Transcriber] Reconnecting mid-car in ${delayMs}ms (attempt ${this.reconnectAttempts}/4)...`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.active || expectedEpoch !== this.connEpoch) return
      void this.connectWebSocket(expectedEpoch).catch((e: unknown) => {
        this.opts.onLog?.(`[Transcriber] Reconnect attempt ${this.reconnectAttempts} failed: ${e instanceof Error ? e.message : String(e)}`)
        // Encadenar intentos #2..#4 si el intento actual falló antes de abrir el socket
        this.scheduleReconnect(expectedEpoch)
      })
    }, delayMs)
  }

  private async connectWebSocket(expectedEpoch: number): Promise<void> {
    if (!this.active || expectedEpoch !== this.connEpoch) return

    let createdSession: Session | null = null
    let resolveSetupComplete: (() => void) | null = null
    const setupCompletePromise = new Promise<void>((resolve) => {
      resolveSetupComplete = resolve
    })
    const markSetupResolved = () => {
      if (resolveSetupComplete) {
        const fn = resolveSetupComplete
        resolveSetupComplete = null
        fn()
      }
    }

    const session = await this.ai.live.connect({
      model: 'gemini-transcribe-live-1',
      config: {
        responseModalities: [Modality.TEXT],
        inputAudioTranscription: {
          mode: AudioTranscriptionConfigMode.VERBATIM,
          languageCodes: ['es-US', 'en-US'],
          customVocabulary: this.opts.customVocabulary,
        },
      },
      callbacks: {
        onopen: () => {
          if (expectedEpoch !== this.connEpoch || !this.active) return
          this.reconnectAttempts = 0
          this.opts.onLog?.('[Transcriber] Connected to gemini-transcribe-live-1 (es-US/en-US + customVocab)')
        },
        onmessage: (msg) => {
          if (expectedEpoch !== this.connEpoch || !this.active) return
          if ((msg as { setupComplete?: unknown })?.setupComplete) {
            markSetupResolved()
          }
          if (createdSession && this.session !== createdSession) return
          this.handleLiveServerMessage(msg, expectedEpoch)
        },
        onerror: (err) => {
          markSetupResolved()
          if (expectedEpoch !== this.connEpoch) return
          const msg = err?.message || String(err)
          this.opts.onLog?.(`[Transcriber] WS error: ${msg}`)
          if (this.listenerCount('error') > 0) {
            this.emit('error', msg)
          }
        },
        onclose: (ev) => {
          markSetupResolved()
          if (expectedEpoch !== this.connEpoch) return
          this.opts.onLog?.(`[Transcriber] WS closed (code=${ev?.code ?? '?'} reason=${ev?.reason ?? ''})`)
          if (createdSession && this.session === createdSession) this.session = null
          this.scheduleReconnect(expectedEpoch)
        },
      },
    })

    createdSession = session
    if (!this.active || expectedEpoch !== this.connEpoch) {
      markSetupResolved()
      try {
        session.close()
      } catch {
        // noop
      }
      return
    }
    this.session = session
    this.lastSentAtMs = Date.now()

    // Esperar setupComplete (máx. 1,500 ms) y pre-calentar el VAD en la nube con 400 ms (10 × 40 ms) de comfort noise -60 dB
    let setupTimer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      setupCompletePromise,
      new Promise<void>((resolve) => {
        setupTimer = setTimeout(resolve, SETUP_COMPLETE_TIMEOUT_MS)
      }),
    ])
    if (setupTimer) clearTimeout(setupTimer)

    if (this.active && expectedEpoch === this.connEpoch && this.session === session) {
      for (let i = 0; i < PREWARM_COMFORT_FRAMES; i++) {
        try {
          const warmFrame = createComfortNoisePcm16(1280, COMFORT_NOISE_AMP_PCM16)
          session.sendRealtimeInput({
            audio: { data: warmFrame.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
          })
        } catch {
          break
        }
      }
      this.lastSentAtMs = Date.now()
    }
  }

  /**
   * Procesa mensajes `serverContent` del stream `gemini-transcribe-live-1`:
   * - `A4`: Acepta `interim` léxicamente distinto aunque `voiceEnergyBlocksInTurn === 0` (`"regular?"`).
   * - `A3`: JAMÁS borra `turnPcmChunks` ni `voiceEnergyBlocksInTurn` cuando llega `inputTranscription` vacío / `[noise]` a mitad de turno.
   */
  public handleLiveServerMessage(
    msg: {
      serverContent?: {
        interimInputTranscription?: { text?: string | null } | null
        inputTranscription?: { text?: string | null; languageCode?: string | null } | null
      } | null
    },
    expectedEpoch = this.connEpoch
  ): void {
    if (expectedEpoch !== this.connEpoch || !this.active) return
    const sc = msg?.serverContent
    if (!sc) return

    if (sc.interimInputTranscription?.text) {
      if (this.muted || this.unmutedFramesInCurrentTurn === 0) return
      const cleanedInterim = cleanTranscriptFragment(sc.interimInputTranscription.text)
      if (cleanedInterim) {
        if (
          isStaleCarryoverInterim(
            cleanedInterim,
            this.lastTurnFinalText,
            this.voiceEnergyBlocksInTurn,
            this.turnSeq,
            this.turnSeq,
            { allowZeroVoiceBlocksWhenLexicallyDistinct: true }
          ) &&
          normalizeForStaleInterimCheck(this.lastTurnFinalText).length > 0
        ) {
          this.opts.onLog?.(
            `[Transcriber] Ignored stale carryover interim packet: "${cleanedInterim}" (prevFinal="${this.lastTurnFinalText.slice(-40)}")`
          )
          return
        }
        this.lastInterim = cleanedInterim
        this.lastInterimTurnSeq = this.turnSeq
        this.liveWsInterimAcceptedInTurn = true
        this.clearUnheardTurnTimer()
        this.cancelActiveRescue(false)
        this.extendCoalesceTimerIfActive()
        this.emit(
          'interim',
          this.pendingCoalescedFinal ? `${this.pendingCoalescedFinal.text} ${this.lastInterim}` : this.lastInterim
        )
        this.armInterimIdleFlush(computeAdaptiveSilenceFlushMs(cleanedInterim, 1_050, this.activeExpectation))
      }
    }

    if (sc.inputTranscription && typeof sc.inputTranscription.text === 'string') {
      const rawTrText = sc.inputTranscription.text
      const text = cleanTranscriptFragment(rawTrText)
      const lang = normalizeGeminiLangCode(sc.inputTranscription.languageCode)
      if (!text) {
        // v1.6.40 (A3 BUG_03 fix): NUNCA borrar turnPcmChunks, anillo continuo ni voiceEnergyBlocksInTurn
        // cuando Gemini emite un paquete inputTranscription vacío ("") o [noise] a mitad de oración ("Can I get four tacos de asada?")!
        if (rawTrText.trim().length > 0) {
          this.opts.onLog?.(
            `[Transcriber] Ignored non-speech inputTranscription mid-turn (buffer preserved, chunks=${this.turnPcmChunks.length}): "${rawTrText.trim().slice(0, 60)}"`
          )
        }
        return
      }

      const { rescuedPcm } = this.sliceContinuousRescuedSpan()
      if (rescuedPcm && rescuedPcm.length >= 2_560) {
        this.lastFinalRawPcm = rescuedPcm.length > 384_000 ? rescuedPcm.subarray(rescuedPcm.length - 384_000) : rescuedPcm
      } else if (this.turnPcmChunks.length > 0) {
        const joined = Buffer.concat(this.turnPcmChunks)
        this.lastFinalRawPcm = joined.length > 384_000 ? joined.subarray(joined.length - 384_000) : joined
      }
      const turnAcoustics = this.snapshotCurrentTurnAcoustics()
      if (turnAcoustics) this.lastTurnAcoustics = turnAcoustics
      this.lastFinalVoiceBlocks = this.voiceEnergyBlocksInTurn
      this.turnSeq++
      this.lastInterimTurnSeq = -1
      this.unmutedFramesInCurrentTurn = 0
      this.lastInterim = ''
      this.speechOpen = false
      this.speechOpenedAtMs = 0
      this.continuousVadOpenMs = 0
      this.speechBlocksInTurn = 0
      this.voiceEnergyBlocksInTurn = 0
      this.maxVoiceRawRmsInTurn = 0
      this.turnPcmChunks = []
      this.resetTurnRingAndAcoustics(false)
      this.flushScheduled = false
      this.clearInterimTimer()
      this.clearPostFlushFallbackTimer()
      this.clearUnheardTurnTimer()
      this.cancelActiveRescue(true)

      const normText = text.toLowerCase().replace(/[^a-z0-9áéíóúñ]+/gi, ' ').trim()
      const normPrev = this.lastPromotedFallback
        ? this.lastPromotedFallback.text.toLowerCase().replace(/[^a-z0-9áéíóúñ]+/gi, ' ').trim()
        : ''
      const dup =
        this.lastPromotedFallback &&
        Date.now() - this.lastPromotedFallback.atMs < 2_500 &&
        normPrev === normText
      if (dup) {
        this.lastPromotedFallback = null
      } else {
        this.lastPromotedFallback = null
        this.lastTurnFinalText = text
        this.handleFinalWithSemanticCoalesce(text, lang)
      }
    }
  }

  public async closeForCar(): Promise<void> {
    this.connEpoch++
    this.explicitlyClosed = true
    this.active = false
    this.clearInterimTimer()
    this.clearPostFlushFallbackTimer()
    this.clearUnheardTurnTimer()
    this.clearCoalesceFinal()
    this.cancelActiveRescue(true)
    this.lastPromotedFallback = null
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.preFilter.reset()
    this.lastInterim = ''
    this.speechOpen = false
    this.speechOpenedAtMs = 0
    this.continuousVadOpenMs = 0
    this.speechBlocksInTurn = 0
    this.voiceEnergyBlocksInTurn = 0
    this.maxVoiceRawRmsInTurn = 0
    this.ignoreUnheardUntilMs = 0
    this.activeExpectation = null
    this.lastFinalRawPcm = null
    this.lastFinalVoiceBlocks = 0
    this.reverifyInFlight = false
    this.preRollChunks = []
    this.turnPcmChunks = []
    this.resetTurnRingAndAcoustics(true)
    this.lastTurnAcoustics = null
    this.mutedSilentTailChunks = []
    this.silentRefDrainFrames = 0
    this.sawActiveRefInMuteWindow = false
    this.audioSentSinceStreamEnd = false
    this.lastInterimTurnSeq = -1
    this.unmutedFramesInCurrentTurn = 0
    this.lastTurnFinalText = ''
    this.lastAssistantPrompt = ''
    this.lastAssistantPromptAtMs = 0
    this.closingUnheardCountInCar = 0
    this.flushScheduled = false
    const s = this.session
    this.session = null
    if (s) {
      try {
        s.sendRealtimeInput({ audioStreamEnd: true })
      } catch {
        // noop
      }
      try {
        s.close()
      } catch {
        // noop
      }
    }
  }

  /**
   * Envía un bloque PCM16 16 kHz mono (40 ms = 1280 bytes).
   * Usa `SoftLinearLeveler` adaptativo + cierre por silencio (`900 ms`) o inactividad de `interim`.
   */
  public pushPcm16(rawPcm16: Buffer, opts?: { silenceFlushMs?: number; refRms?: number }): void {
    const now = Date.now()
    if (this.muted) {
      this.recordMutedSilentTailFrame(rawPcm16, opts?.refRms)
      // Oído Siempre Caliente v1.4.1: seguir enviando comfort noise -60 dB (±22 PCM16) cada bloque mientras Kora habla
      // para que el VAD en la nube jamás quede frío/dormido al abrir el micrófono (`6:57`/`6:58`/`#935`).
      if (this.active && this.session && this.opts.keepAliveWhileMuted !== false) {
        const comfort = createComfortNoisePcm16(rawPcm16.length >= 2 ? rawPcm16.length : 1280, COMFORT_NOISE_AMP_PCM16)
        try {
          this.session.sendRealtimeInput({
            audio: { data: comfort.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
          })
          this.audioSentSinceStreamEnd = true
          this.lastSentAtMs = now
        } catch {
          // noop
        }
      }
      return
    }

    if (!this.isReadyForAudio()) return
    const isHelloReassurePrompt = /(?:i\s+still\s+have\b|ya\s+tengo\s+anotado\s*:)/i.test(this.lastAssistantPrompt || '')
    const isShortOrClosingNow =
      !isHelloReassurePrompt &&
      isShortAnswerOrClosingExpectation(this.activeExpectation, this.lastAssistantPrompt)
    // v1.6.58 (#1049): "¿Algo más?" / "What else?" / "¿Qué más le pongo?" son turnos ABIERTOS de pedido post-ítem #1
    // (donde el cliente dicta o corrige frases de 4.5-6.0 s como "No, van a ser cuatro... cuatro tacos de buche");
    // mantener 6,800 ms ahí (y siempre que Live ASR ya lleve >= 4 palabras activas), reservando 4,200 ms a pending cortos y cierres sí/no.
    const isOpenAnythingElsePrompt = AMBIGUOUS_ANYTHING_ELSE_PROMPT_RE.test((this.lastAssistantPrompt || '').trim())
    const activeInterimWordCount = this.lastInterim.trim() ? this.lastInterim.trim().split(/\s+/).length : 0
    const useShortMaxVadCap = isShortOrClosingNow && !isOpenAnythingElsePrompt && activeInterimWordCount < 4
    const isTurn1EmptyCart =
      this.lastTurnFinalText.trim().length === 0 && !isShortOrClosingNow
    const baseFlushMs = opts?.silenceFlushMs ?? 1_080
    const silenceFlushMs = computeAdaptiveSilenceFlushMs(
      this.lastInterim,
      baseFlushMs,
      this.activeExpectation,
      { isTurn1EmptyCart }
    )

    // v1.6.40 (A1): Pre-filtrado limpio de banda ancha (85 Hz Butterworth HPF + Triple Notch 666.67/2000/3333.33 Hz)
    const filtered = this.preFilter.processFrame(rawPcm16)
    const cleanPcm16 = filtered.pcm
    if (filtered.lane2BeepNotchedFrames > 0) {
      this.lane2BeepNotchedFramesInTurn += filtered.lane2BeepNotchedFrames
    }
    if (filtered.postFilterPeak > this.maxObservedPeakAmpInTurn) {
      this.maxObservedPeakAmpInTurn = filtered.postFilterPeak
    }
    this.turnAllFrameRmsList.push(filtered.postFilterRms)
    if (this.turnAllFrameRmsList.length > RESCUE_MAX_TURN_CHUNKS) {
      this.turnAllFrameRmsList.shift()
    }

    // v1.6.40 (A2): Nivelación tibia sin bombeo (2.2x resting, alpha=0.12) medida sobre señal post-HPF/post-notch (+5.17 dB SNR)
    const leveled = this.leveler.process(cleanPcm16)
    this.unmutedFramesInCurrentTurn += 1
    if (this.active && this.session) {
      const ditheredPcm = addInaudibleDitherPcm16(leveled.pcm, 16)
      try {
        this.session.sendRealtimeInput({
          audio: { data: ditheredPcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
        })
        this.audioSentSinceStreamEnd = true
        this.lastSentAtMs = now
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        this.opts.onLog?.(`[Transcriber] sendRealtimeInput failed: ${msg}`)
        return
      }
    }

    // v1.6.40 (A3): Anillo circular continuo de 12 s (300 × 40 ms) post-HPF/notch para recorte contiguo +320ms/+240ms
    const chunkCopy = Buffer.from(cleanPcm16)
    const frameSeq = this.pushCleanFrameToRing(chunkCopy)
    const frameDurationMs = Math.max(10, Math.round(((cleanPcm16.length >> 1) / 16_000) * 1000))
    const inPostUnmuteDecayGuard =
      this.postUnmuteEchoGuardSeq >= 0 && frameSeq < this.postUnmuteEchoGuardSeq
    if (leveled.vadSpeech && !inPostUnmuteDecayGuard) {
      if (!this.speechOpen) {
        if (!this.liveWsInterimAcceptedInTurn) {
          this.lastInterim = ''
          this.lastInterimTurnSeq = -1
        }
        this.speechOpenedAtMs = now
        this.continuousVadOpenMs = 0
        if (this.preRollChunks.length > 0) {
          this.turnPcmChunks.push(...this.preRollChunks)
          this.preRollChunks = []
        }
      }
      if (this.firstVoiceFrameSeq < 0) {
        this.firstVoiceFrameSeq = frameSeq
      }
      this.lastVoiceFrameSeq = frameSeq
      this.turnVoiceFrameRmsList.push(leveled.rawRms)
      if (this.turnVoiceFrameRmsList.length > RESCUE_MAX_TURN_CHUNKS) {
        this.turnVoiceFrameRmsList.shift()
      }
      if (filtered.postFilterPeak > this.maxVoicePeakAmpInTurn) {
        this.maxVoicePeakAmpInTurn = filtered.postFilterPeak
      }

      this.continuousVadOpenMs += frameDurationMs
      this.turnPcmChunks.push(chunkCopy)
      if (this.turnPcmChunks.length > RESCUE_MAX_TURN_CHUNKS) {
        this.turnPcmChunks.shift()
      }
      this.speechOpen = true
      this.speechBlocksInTurn += 1
      const voiceBlockMinRms = Math.max(0.0045, Math.min(0.020, leveled.noiseFloorRms) * 2.2)
      const postUnmuteReady = now >= this.ignoreUnheardUntilMs || leveled.rawRms >= SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS
      if (postUnmuteReady && leveled.rawRms >= voiceBlockMinRms) {
        this.voiceEnergyBlocksInTurn += 1
        if (leveled.rawRms > this.maxVoiceRawRmsInTurn) {
          this.maxVoiceRawRmsInTurn = leveled.rawRms
        }
      }
      this.lastSpeechAtMs = now
      this.flushScheduled = false
      this.clearPostFlushFallbackTimer()
      this.clearUnheardTurnTimer()
      this.cancelActiveRescue(false)
      const continuousElapsedMs = Math.max(
        this.continuousVadOpenMs,
        this.speechOpenedAtMs > 0 ? now - this.speechOpenedAtMs : 0
      )
      const maxVadNowMs = useShortMaxVadCap ? SHORT_ANSWER_MAX_CONTINUOUS_VAD_MS : MAX_CONTINUOUS_VAD_MS
      if (continuousElapsedMs >= maxVadNowMs) {
        this.opts.onLog?.(
          `[Transcriber] Max continuous VAD (${Math.round(continuousElapsedMs)}ms >= ${maxVadNowMs}ms) -> forcing flushTurn with Dual-Ear rescue & noise-floor recalibration`
        )
        // v1.6.40 (A3 #62): Ejecutar flushTurn CON rescate Dual-Ear inmediato ANTES de recalibrar piso ambiental
        this.flushTurn({ immediateDualEarRescue: true })
        this.leveler.recalibrateNoiseFloor(leveled.rawRms)
      }
    } else if (this.speechOpen) {
      this.continuousVadOpenMs += frameDurationMs
      this.turnPcmChunks.push(chunkCopy)
      if (this.turnPcmChunks.length > RESCUE_MAX_TURN_CHUNKS) {
        this.turnPcmChunks.shift()
      }
      const continuousElapsedMs = Math.max(
        this.continuousVadOpenMs,
        this.speechOpenedAtMs > 0 ? now - this.speechOpenedAtMs : 0
      )
      const maxVadNowMs = useShortMaxVadCap ? SHORT_ANSWER_MAX_CONTINUOUS_VAD_MS : MAX_CONTINUOUS_VAD_MS
      if (continuousElapsedMs >= maxVadNowMs) {
        this.opts.onLog?.(
          `[Transcriber] Max continuous VAD (${Math.round(continuousElapsedMs)}ms >= ${maxVadNowMs}ms) -> forcing flushTurn with Dual-Ear rescue & noise-floor recalibration`
        )
        this.flushTurn({ immediateDualEarRescue: true })
        this.leveler.recalibrateNoiseFloor(leveled.rawRms)
        return
      }
      if (!this.flushScheduled && now - this.lastSpeechAtMs >= silenceFlushMs) {
        this.flushTurn()
      }
    } else {
      this.preRollChunks.push(chunkCopy)
      if (this.preRollChunks.length > RESCUE_PREROLL_CHUNKS) {
        this.preRollChunks.shift()
      }
    }
  }

  public flushTurn(flushOpts?: { immediateDualEarRescue?: boolean }): void {
    if (!this.isReadyForAudio()) return
    const expectedEpoch = this.connEpoch
    const flushTurnSeq = this.turnSeq
    const interimTurnSeq = this.lastInterimTurnSeq
    const prevFinalSnap = this.lastTurnFinalText
    const voiceBlocks = this.voiceEnergyBlocksInTurn
    const peakVoiceRms = this.maxVoiceRawRmsInTurn
    const allowZeroBlocksForLiveWs =
      this.liveWsInterimAcceptedInTurn && this.unmutedFramesInCurrentTurn > 0
    const { rescuedPcm, spanFrames } = this.sliceContinuousRescuedSpan()
    const turnAcousticsSnap = this.snapshotCurrentTurnAcoustics()
    if (turnAcousticsSnap) {
      this.lastTurnAcoustics = turnAcousticsSnap
    }
    if (rescuedPcm && rescuedPcm.length >= 2_560) {
      this.lastFinalRawPcm = rescuedPcm.length > 384_000 ? rescuedPcm.subarray(rescuedPcm.length - 384_000) : rescuedPcm
      this.lastFinalVoiceBlocks = voiceBlocks
    }
    this.speechOpen = false
    this.speechOpenedAtMs = 0
    this.continuousVadOpenMs = 0
    this.speechBlocksInTurn = 0
    this.voiceEnergyBlocksInTurn = 0
    this.maxVoiceRawRmsInTurn = 0
    this.turnPcmChunks = []
    this.resetTurnRingAndAcoustics(false)
    this.lastInterimTurnSeq = -1
    this.flushScheduled = true
    this.clearInterimTimer()
    this.clearPostFlushFallbackTimer()
    this.clearUnheardTurnTimer()
    if (this.active && this.session) {
      try {
        this.session.sendRealtimeInput({ audioStreamEnd: true })
        this.audioSentSinceStreamEnd = false
        this.lastSentAtMs = Date.now()
      } catch {
        // noop
      }
    }
    const snapshotInterim = cleanTranscriptFragment(this.lastInterim)
    this.lastInterim = ''
    const isStaleInterim =
      snapshotInterim.length > 0 &&
      isStaleCarryoverInterim(
        snapshotInterim,
        prevFinalSnap,
        voiceBlocks,
        interimTurnSeq,
        flushTurnSeq,
        allowZeroBlocksForLiveWs ? { allowZeroVoiceBlocksWhenLexicallyDistinct: true } : undefined
      )
    if (isStaleInterim) {
      this.opts.onLog?.(
        `[Transcriber] Refused stale interim promotion ("${snapshotInterim}", voiceBlocks=${voiceBlocks}, prevFinal="${prevFinalSnap.slice(-40)}") -> falling through to Dual-Ear`
      )
    }

    const isShortAnswerState = isShortAnswerOrClosingExpectation(
      this.activeExpectation,
      this.lastAssistantPrompt
    )
    // v1.6.55 (#4/#10): mantener piso SNR >= 5 dB contra ruido puro, pero abrir paso por SNR limpio (>= 12 dB)
    // para voces suaves reales (ej. #4 "regular" peakRms=0.0137 a snr=20.1dB!) sin dejar pasar susurros de fondo (< 0.008).
    const rescueSnrOk = !turnAcousticsSnap || turnAcousticsSnap.snrHp85Db >= 5.0
    const cleanShortSnrPass = Boolean(
      turnAcousticsSnap && turnAcousticsSnap.snrHp85Db >= 12.0 && peakVoiceRms >= 0.008
    )
    const cleanSustainedSnrPass = Boolean(
      turnAcousticsSnap && turnAcousticsSnap.snrHp85Db >= 14.0 && peakVoiceRms >= 0.012
    )
    // v1.6.56 (2:29:51 PM "una botella de agua": dur=5520ms, peakRms=0.0116, snr=9.3dB -> skipped -> 27s mudo!):
    // permitir rescate en habla sostenida con ruido de motor (>= 10 bloques? usar >= 5 bloques + dur >= 1200ms o >= 10 bloques)
    const sustainedNoisySpeechPass = Boolean(
      turnAcousticsSnap &&
        turnAcousticsSnap.snrHp85Db >= 7.5 &&
        peakVoiceRms >= 0.009 &&
        ((voiceBlocks >= 5 && spanFrames >= 30 && rescuedPcm && rescuedPcm.length >= 24_000) ||
          (voiceBlocks >= 10 && rescuedPcm && rescuedPcm.length >= 16_000))
    )
    // v1.6.56 (#794 02:00:55Z "Oh, Coca está bien, por favor. Es todo."): 4 bloques claros con SNR>=12dB y >=500ms audio
    const cleanMidSpeechPass = Boolean(
      turnAcousticsSnap &&
        turnAcousticsSnap.snrHp85Db >= 12.0 &&
        voiceBlocks >= 4 &&
        (peakVoiceRms >= 0.012 || (turnAcousticsSnap.snrHp85Db >= 14.0 && peakVoiceRms >= 0.0105)) &&
        rescuedPcm &&
        rescuedPcm.length >= 16_000
    )
    // v1.6.58 (#1101 21:07 "Es todo." blocks=2, peakRms=0.0070, snr=11.5dB & #1100 21:06 "No, thank you." blocks=2, peakRms=0.0104, snr=12.6dB):
    // rescatar cierres/respuestas cortas suaves de 2 bloques vocales con SNR limpio (>= 10.5 dB) y >= 0.0065 RMS post-HPF.
    const cleanSoftTwoBlockClosePass = Boolean(
      isShortAnswerState &&
        voiceBlocks >= 2 &&
        rescuedPcm &&
        rescuedPcm.length >= 16_000 &&
        turnAcousticsSnap &&
        turnAcousticsSnap.snrHp85Db >= 10.5 &&
        peakVoiceRms >= SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS
    )
    const passesDualEarGate = Boolean(
      rescuedPcm &&
        rescueSnrOk &&
        ((isShortAnswerState &&
          voiceBlocks >= 3 &&
          rescuedPcm.length >= 4_800 &&
          (peakVoiceRms >= Math.max(SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS, 0.014) || cleanShortSnrPass)) ||
          cleanSoftTwoBlockClosePass ||
          (voiceBlocks >= 5 && peakVoiceRms >= 0.028 && rescuedPcm.length >= 8_000) ||
          (voiceBlocks >= 7 && peakVoiceRms >= 0.022 && rescuedPcm.length >= 11_200) ||
          (voiceBlocks >= 8 && cleanSustainedSnrPass && rescuedPcm.length >= 12_800) ||
          sustainedNoisySpeechPass ||
          cleanMidSpeechPass ||
          (voiceBlocks >= 12 && peakVoiceRms >= 0.018 && rescuedPcm.length >= 15_360))
    )

    const trueDurationMs = Math.max(voiceBlocks * 40, spanFrames * 40)

    if (snapshotInterim.length > 0 && !isStaleInterim) {
      this.postFlushFallbackTimer = setTimeout(() => {
        this.postFlushFallbackTimer = null
        if (expectedEpoch !== this.connEpoch || !this.isReadyForAudio() || this.muted) return
        if (this.turnSeq !== flushTurnSeq) return
        if (this.lastInterim.trim().length > 0 || this.speechOpen) {
          this.flushScheduled = false
          return
        }
        if (
          isStaleCarryoverInterim(
            snapshotInterim,
            this.lastTurnFinalText,
            voiceBlocks,
            interimTurnSeq,
            this.turnSeq,
            allowZeroBlocksForLiveWs ? { allowZeroVoiceBlocksWhenLexicallyDistinct: true } : undefined
          )
        ) {
          return
        }
        this.flushScheduled = false
        this.speechOpen = false
        this.clearInterimTimer()
        if (turnAcousticsSnap) this.lastTurnAcoustics = turnAcousticsSnap
        if (rescuedPcm && passesDualEarGate && isSuspiciousNonDomainInterim(snapshotInterim)) {
          this.opts.onLog?.(
            `[Transcriber] Suspicious non-domain fallback interim "${snapshotInterim}" -> verifying via Dual-Ear rescue`
          )
          const seq = ++this.rescueSeq
          void this.runMultimodalRescue(
            expectedEpoch,
            seq,
            rescuedPcm,
            trueDurationMs,
            peakVoiceRms,
            turnAcousticsSnap ?? undefined,
            false
          )
          return
        }
        this.lastPromotedFallback = { text: snapshotInterim, atMs: Date.now() }
        this.opts.onLog?.(`[Transcriber] Post-flush fallback promoted interim -> final: "${snapshotInterim}"`)
        this.handleFinalWithSemanticCoalesce(snapshotInterim, null)
      }, 450)
    } else if (rescuedPcm && passesDualEarGate) {
      if (flushOpts?.immediateDualEarRescue) {
        const seq = ++this.rescueSeq
        this.maxVadProtectedRescueSeq = seq
        void this.runMultimodalRescue(
          expectedEpoch,
          seq,
          rescuedPcm,
          trueDurationMs,
          peakVoiceRms,
          turnAcousticsSnap ?? undefined,
          true
        )
      } else {
        this.unheardTurnTimer = setTimeout(() => {
          this.unheardTurnTimer = null
          if (expectedEpoch !== this.connEpoch || !this.isReadyForAudio() || this.muted) return
          if (this.lastInterim.trim().length > 0 || this.speechOpen) {
          this.flushScheduled = false
          return
        }
          const seq = ++this.rescueSeq
          void this.runMultimodalRescue(
            expectedEpoch,
            seq,
            rescuedPcm,
            trueDurationMs,
            peakVoiceRms,
            turnAcousticsSnap ?? undefined,
            false
          )
        }, 520)
      }
    } else {
      this.flushScheduled = false
      if (rescuedPcm && voiceBlocks >= 2 && peakVoiceRms >= SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS) {
        const snrSkip = turnAcousticsSnap?.snrHp85Db ?? null
        this.opts.onLog?.(
          `[Transcriber] Dual-ear skipped (blocks=${voiceBlocks}, dur=${trueDurationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}, snr=${snrSkip !== null ? snrSkip.toFixed(1) : 'n/a'}dB, bytes=${rescuedPcm.length})`
        )
        if (
          trueDurationMs >= 1_200 &&
          voiceBlocks >= 4 &&
          peakVoiceRms >= 0.011 &&
          (snrSkip === null || snrSkip >= 7.0)
        ) {
          this.emit('speech_unheard', {
            durationMs: trueDurationMs,
            peakVoiceRms,
            receivedAtMs: Date.now(),
            acoustics: turnAcousticsSnap ?? undefined,
          })
        }
      }
    }
  }

  /**
   * v1.6.40 (A3 #1057): Si hay un `danglingFinal` válido esperando en coalescencia y una ráfaga corta posterior
   * de ruido devuelve `[NO_SPEECH]` o `[UNINTELLIGIBLE]`, emite de inmediato el `danglingFinal` acumulado en vez de borrarlo.
   */
  private flushWaitingDanglingFinalOnNoiseBlip(reasonTag: string): boolean {
    const pending = this.pendingCoalescedFinal
    if (!pending || !this.isReadyForAudio() || this.muted) return false
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
    this.pendingCoalescedFinal = null
    this.opts.onLog?.(
      `[Transcriber] Preserved & flushed waiting dangling FINAL after ${reasonTag} blip: "${pending.text}"`
    )
    this.emitFinalTranscript(pending.text, pending.lang, Date.now())
    return true
  }

  private async runMultimodalRescue(
    expectedEpoch: number,
    seq: number,
    pcm16: Buffer,
    durationMs: number,
    peakVoiceRms: number,
    turnAcoustics?: TurnAcousticMetrics,
    fromMaxVadForceFlush = false
  ): Promise<void> {
    const t0 = Date.now()
    const ac = new AbortController()
    this.rescueAbort = ac
    this.rescueInFlight = true
    const timeoutId = setTimeout(() => ac.abort(), RESCUE_ASR_TIMEOUT_MS)
    try {
      // v1.6.40 (A2): Normalización activa de frase completa (targetRms=0.088, tope 8.5x + soft-knee tanh 0% clipping)
      const { pcm: normalizedPcm } = normalizeRescueSpanPcm16(pcm16)
      const wavB64 = wrapPcm16MonoToWav(normalizedPcm, 16_000).toString('base64')
      const activeSpec = buildContextualEarSpec(this.activeExpectation)
      // v1.6.50 (#826 / b17aac0a): En `drink_or_dessert` (incl. durationMs >= 1.4s), NO inyectar listas largas de bebidas
      // que sesguen al ASR; en los demás estados (tortilla, close_condiments, salsa_color, drink_size) se preservan los hints cortos.
      const skipPrimedStateList = shouldSkipPrimedStateList(activeSpec?.stateLabel, durationMs)
      const cleanStateHint = skipPrimedStateList || !activeSpec
        ? ''
        : activeSpec.promptHint
            .replace(/[^.]*\[OTHER\][^.]*\.?/gi, '')
            .replace(/\s{2,}/g, ' ')
            .trim()
      const stateContextLine = cleanStateHint
        ? ` Current conversation context: ${cleanStateHint} Transcribe the words spoken by the customer verbatim — do NOT refuse clear or moderately soft human speech. Only return [NO_SPEECH] when there is genuinely no human speech (silence, engine, beep, or traffic). Never guess or swap between "regular" vs "super", "flour"/"harina" vs "corn"/"maíz", or between meats.`
        : activeSpec?.stateLabel === 'drink_or_dessert'
          ? ' Keep the speaker exact language (English if spoken in English, Spanish if spoken in Spanish). Do NOT guess or substitute a drink from memory — transcribe only what you clearly hear.'
          : ''
      const rescuePromptText =
        activeSpec?.stateLabel === 'tier' && durationMs <= 1_800
          ? 'You are a strict verbatim bilingual (Spanish and English) drive-thru speech transcriber listening to an outdoor speaker microphone. Current conversation context: Context: The customer was just asked "Regular or Super?". Expected tier answers if acoustically matching: "regular", "normal", "sencillo", "super", "supreme", or modifiers ("no sour cream", "sin crema"), or another menu item. Transcribe ONLY exact words spoken by the human customer (no quotes, timestamps, or commentary). Return [NO_SPEECH] ONLY if there is no human voice.'
          : `${DUAL_EAR_RESCUE_PROMPT_BASE}${stateContextLine} No timestamps, quotes, or commentary. Return [NO_SPEECH] ONLY when audio has no human voice (pure silence, engine, traffic, beep, or horn). Return [UNINTELLIGIBLE] ONLY if zero words are recognizable.`
      const resp = await this.rescueAi.models.generateContent({
        model: RESCUE_ASR_MODEL,
        contents: [
          { inlineData: { mimeType: 'audio/wav', data: wavB64 } },
          rescuePromptText,
        ],
        config: {
          temperature: 0,
          maxOutputTokens: 120,
          abortSignal: ac.signal,
        },
      })

      if (expectedEpoch !== this.connEpoch || seq !== this.rescueSeq || !this.isReadyForAudio() || this.muted) return
      if (!fromMaxVadForceFlush && (this.lastInterim.trim().length > 0 || this.speechOpen)) return
      this.flushScheduled = false
      if (turnAcoustics) this.lastTurnAcoustics = turnAcoustics
      const acousticsPayload = turnAcoustics ?? this.lastTurnAcoustics ?? undefined

      const raw = String(resp?.text || '').trim()
      const elapsed = Date.now() - t0
      const isClosingExp = isClosingTurnExpectation(this.activeExpectation, this.lastAssistantPrompt)
      const emitClosingUnheardOnce = (tag: string): boolean => {
        if (!isClosingExp || durationMs < 160 || peakVoiceRms < 0.012 || this.closingUnheardCountInCar >= 2) {
          return false
        }
        if (this.closingUnheardCountInCar === 1 && (durationMs < 280 || peakVoiceRms < 0.015)) {
          return false
        }
        this.closingUnheardCountInCar += 1
        const isSecond = this.closingUnheardCountInCar === 2
        const lang = this.activeExpectation?.lang === 'en' ? 'en' : 'es'
        const suggestedReplyText = isSecond
          ? lang === 'en'
            ? "Sorry, I didn't catch that — is that everything, or would you like to add something?"
            : 'Disculpe, no alcancé a escucharle — ¿sería todo o agregamos algo más?'
          : lang === 'en'
            ? 'Will that complete your order?'
            : '¿Sería todo por hoy?'
        const payload: SpeechUnheardEvent = {
          durationMs,
          peakVoiceRms,
          closingState: true,
          expectationKind: this.activeExpectation?.kind ?? null,
          suggestedReplyText,
          receivedAtMs: Date.now(),
          acoustics: acousticsPayload,
        }
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}): ${tag} on closing state -> ${isSecond ? '2nd' : '1-shot'} "${suggestedReplyText}"`
        )
        this.emit('speech_unheard', payload)
        return true
      }

      if (!raw || /\[NO_SPEECH\]|^SILENCE$|^NONE$/i.test(raw)) {
        if (this.flushWaitingDanglingFinalOnNoiseBlip('[NO_SPEECH]')) return
        if (emitClosingUnheardOnce('[NO_SPEECH]')) return
        const noSpeechSnr = acousticsPayload?.snrHp85Db ?? null
        if (
          durationMs >= 700 &&
          peakVoiceRms >= 0.018 &&
          (noSpeechSnr === null || noSpeechSnr >= 10.0)
        ) {
          this.opts.onLog?.(
            `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}, snr=${noSpeechSnr !== null ? noSpeechSnr.toFixed(1) : 'n/a'}dB): [NO_SPEECH] sustained real voice -> emitting speech_unheard`
          )
          this.emit('speech_unheard', {
            durationMs,
            peakVoiceRms,
            receivedAtMs: Date.now(),
            acoustics: acousticsPayload,
          })
          return
        }
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}): [NO_SPEECH] -> ignored ambient noise`
        )
        return
      }
      if (/\[UNINTELLIGIBLE\]|\[OTHER\]/i.test(raw)) {
        if (this.flushWaitingDanglingFinalOnNoiseBlip('[UNINTELLIGIBLE]')) return
        if (emitClosingUnheardOnce('[UNINTELLIGIBLE]')) return
        if (durationMs < 240) {
          this.opts.onLog?.(
            `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}): [UNINTELLIGIBLE] short burst -> ignored`
          )
          return
        }
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}): [UNINTELLIGIBLE] -> emitting speech_unheard`
        )
        this.emit('speech_unheard', {
          durationMs,
          peakVoiceRms,
          receivedAtMs: Date.now(),
          acoustics: acousticsPayload,
        })
        return
      }
      const unquoted = raw.replace(/^["'«“]+|["'»”]+$/g, '').trim()
      const cleaned = cleanTranscriptFragment(unquoted)
      if (!cleaned || cleaned.length > 220) {
        if (this.flushWaitingDanglingFinalOnNoiseBlip('invalid_text')) return
        this.opts.onLog?.(`[Transcriber] Dual-ear rescue (${elapsed}ms): discarded invalid text "${raw.slice(0, 60)}"`)
        return
      }
      const rescueWordCount = cleaned.split(/\s+/).filter(Boolean).length
      const isKnownShortClosing =
        DONE_PHRASE_RE.test(cleaned) ||
        THANKS_ONLY_RE.test(cleaned) ||
        BARE_NO_DRINK_REPLY_RE.test(cleaned)
      const isStrongNearbyVoice = peakVoiceRms >= NEARBY_VOICE_WPS_EXEMPT_RMS
      if (
        !isKnownShortClosing &&
        !isStrongNearbyVoice &&
        ((durationMs < 240 && rescueWordCount > 2) || (durationMs < 400 && rescueWordCount >= 4))
      ) {
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, words=${rescueWordCount}): discarded implausible text "${cleaned.slice(0, 60)}"`
        )
        return
      }
      // v1.6.40 (A4 #1316): wps calculado sobre el lapso continuo REAL Math.max(0.40, (lastVoiceIdx - firstVoiceIdx + 1) * 0.04)
      // y exención para voces cercanas/fuertes (peakVoiceRms >= 0.050 / -26 dBFS: "¿Me puede dar un burro de carne asada?").
      const trueSpanSec = Math.max(0.40, durationMs / 1_000)
      const rescueWordsPerSec = rescueWordCount / trueSpanSec
      const faintUnavailableMeatHallucination =
        !isKnownShortClosing &&
        peakVoiceRms < 0.095 &&
        findUnavailableMeatsInText(cleaned).length > 0
      const impossibleDistantBurst =
        !isKnownShortClosing &&
        !isStrongNearbyVoice &&
        durationMs >= 400 &&
        rescueWordCount >= 6 &&
        rescueWordsPerSec > 6.0
      const faintGreetingOrBrandHallucination =
        peakVoiceRms < 0.032 &&
        /^(?:gavilan|tacos\s+gavilan|hola|hola\s+buenas|hello|arriba)[.!?]*$/i.test(cleaned.trim())
      const ultraLowTierOrMenuGuess =
        !isKnownShortClosing &&
        peakVoiceRms < 0.025 &&
        durationMs < 400 &&
        rescueWordCount <= 2 &&
        /^(?:(?:de\s+)?(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)|super|flan|horchata)[.!?]*$/i.test(cleaned.trim())
      if (faintUnavailableMeatHallucination || impossibleDistantBurst || faintGreetingOrBrandHallucination || ultraLowTierOrMenuGuess) {
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, words=${rescueWordCount}, wps=${rescueWordsPerSec.toFixed(1)}, peakRms=${peakVoiceRms.toFixed(4)}): distant hallucination "${cleaned.slice(0, 60)}" -> emitting speech_unheard`
        )
        this.emit('speech_unheard', {
          durationMs,
          peakVoiceRms,
          receivedAtMs: Date.now(),
          acoustics: acousticsPayload,
        })
        return
      }
      this.lastPromotedFallback = { text: cleaned, atMs: Date.now() }
      this.opts.onLog?.(
        `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}) -> FINAL: "${cleaned}"`
      )
      this.handleFinalWithSemanticCoalesce(cleaned, null, true)
    } catch (e: unknown) {
      if (expectedEpoch !== this.connEpoch || seq !== this.rescueSeq || !this.active || this.muted) return
      this.flushScheduled = false
      const msg = e instanceof Error ? e.message : String(e)
      this.opts.onLog?.(`[Transcriber] Dual-ear rescue failed (${Date.now() - t0}ms): ${msg}`)
      if (this.flushWaitingDanglingFinalOnNoiseBlip('rescue_error')) return
      if (durationMs >= 640 && peakVoiceRms >= 0.014 && !this.lastInterim.trim() && !this.speechOpen) {
        this.emit('speech_unheard', {
          durationMs,
          peakVoiceRms,
          receivedAtMs: Date.now(),
          acoustics: turnAcoustics ?? this.lastTurnAcoustics ?? undefined,
        })
      }
    } finally {
      clearTimeout(timeoutId)
      if (this.maxVadProtectedRescueSeq === seq) {
        this.maxVadProtectedRescueSeq = -1
      }
      if (this.rescueAbort === ac) {
        this.rescueAbort = null
        this.rescueInFlight = false
      }
    }
  }

  private armInterimIdleFlush(delayMs: number): void {
    this.clearInterimTimer()
    const expectedEpoch = this.connEpoch
    this.interimIdleTimer = setTimeout(() => {
      if (expectedEpoch === this.connEpoch && this.active && !this.muted && this.lastInterim.trim() && !this.flushScheduled) {
        this.flushTurn()
      }
    }, delayMs)
  }

  private clearInterimTimer(): void {
    if (this.interimIdleTimer) {
      clearTimeout(this.interimIdleTimer)
      this.interimIdleTimer = null
    }
  }

  private clearPostFlushFallbackTimer(): void {
    if (this.postFlushFallbackTimer) {
      clearTimeout(this.postFlushFallbackTimer)
      this.postFlushFallbackTimer = null
    }
  }

  private clearUnheardTurnTimer(): void {
    if (this.unheardTurnTimer) {
      clearTimeout(this.unheardTurnTimer)
      this.unheardTurnTimer = null
    }
  }

  private clearCoalesceFinal(): void {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
    this.pendingCoalescedFinal = null
  }

  private extendCoalesceTimerIfActive(): void {
    if (!this.pendingCoalescedFinal || !this.coalesceTimer) return
    const remainingCap = MAX_COALESCE_WINDOW_MS - (Date.now() - this.pendingCoalescedFinal.startedAtMs)
    if (remainingCap <= 80) return
    clearTimeout(this.coalesceTimer)
    const expectedEpoch = this.connEpoch
    this.coalesceTimer = setTimeout(() => {
      this.flushCoalescedFinal(expectedEpoch)
    }, Math.min(DANGLING_FINAL_COALESCE_MS, remainingCap))
  }

  private emitFinalTranscript(text: string, lang: KoreLang | null, receivedAtMs: number): void {
    this.lastTurnFinalText = text
    this.turnSeq++
    this.lastInterimTurnSeq = -1
    this.unmutedFramesInCurrentTurn = 0
    this.liveWsInterimAcceptedInTurn = false
    this.emit('final', { text, lang, receivedAtMs })
  }

  private flushCoalescedFinal(expectedEpoch: number): void {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
    const pending = this.pendingCoalescedFinal
    if (!pending || expectedEpoch !== this.connEpoch || !this.isReadyForAudio() || this.muted) {
      this.pendingCoalescedFinal = null
      return
    }
    // Fix v1.5.7 (#1110): si el cliente volvió a hablar mientras vencía el coalesce de un fragmento abierto
    // ("Sí, dos de asada y uno" -> +304 ms "uno regular con la pura carne y"), extender hasta MAX_COALESCE_WINDOW_MS.
    const remainingCap = MAX_COALESCE_WINDOW_MS - (Date.now() - pending.startedAtMs)
    if (remainingCap > 200 && (this.speechOpen || this.isSpeechActiveRecently(1_100))) {
      this.coalesceTimer = setTimeout(() => {
        this.flushCoalescedFinal(expectedEpoch)
      }, Math.min(900, remainingCap))
      return
    }
    this.pendingCoalescedFinal = null
    this.emitFinalTranscript(pending.text, pending.lang, Date.now())
  }

  /**
   * Smart Semantic Endpointing v1.5: si `gemini-transcribe-live-1` corta un `FINAL` prematuro en preposición/arranque
   * ("Can I also do a taco the", "I'll get a torta de", "¿Me das a"), espera `2,200 ms` para fusionarlo con la
   * continuación ("chicken", "chorizo", "un pan con frijoles") en un solo turno fluido en vez de interrumpir al cliente.
   */
  private handleFinalWithSemanticCoalesce(text: string, lang: KoreLang | null, fromRescue = false): void {
    const now = Date.now()
    if (
      this.lastAssistantPrompt &&
      isGreetingEchoTranscript(text, this.lastAssistantPrompt, now - this.lastAssistantPromptAtMs)
    ) {
      this.opts.onLog?.(`[Transcriber] Dropped greeting echo transcript: "${text}"`)
      return
    }
    const prev = this.pendingCoalescedFinal
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
    const mergedText = prev ? `${prev.text} ${text}`.replace(/\s{2,}/g, ' ').trim() : text
    const mergedLang = lang ?? prev?.lang ?? null
    const merges = prev ? prev.merges + 1 : 0
    const startedAtMs = prev ? prev.startedAtMs : now

    const silentPostRescue = fromRescue && !this.speechOpen && this.lastInterim.trim().length === 0
    if (!silentPostRescue && merges < 2 && now - startedAtMs < MAX_COALESCE_WINDOW_MS && isDanglingFinalFragment(mergedText)) {
      this.pendingCoalescedFinal = { text: mergedText, lang: mergedLang, startedAtMs, merges }
      const expectedEpoch = this.connEpoch
      const delay = Math.min(DANGLING_FINAL_COALESCE_MS, Math.max(200, MAX_COALESCE_WINDOW_MS - (now - startedAtMs)))
      this.coalesceTimer = setTimeout(() => {
        this.flushCoalescedFinal(expectedEpoch)
      }, delay)
      this.opts.onLog?.(`[Transcriber] Coalescing dangling FINAL (${delay}ms): "${mergedText}"`)
      return
    }

    this.pendingCoalescedFinal = null
    const rawSnap = this.lastFinalRawPcm
    const finalVoiceBlocks = this.lastFinalVoiceBlocks
    this.lastFinalRawPcm = null
    this.lastFinalVoiceBlocks = 0
    // v1.6.50 (#826 / b17aac0a): JAMÁS encadenar una 2ª pasada de RESCUE_ASR_MODEL sobre texto que YA provino de Dual-ear rescue
    // (evita +1.1s extra de silencio muerto y la alucinación "Sí" -> "un Café de olla").
    if (fromRescue) {
      this.emitFinalTranscript(mergedText, mergedLang, now)
      return
    }
    // v1.6.45 (131428) + v1.6.50 (#826) + v1.6.51 (#3 003b3ddf): solo re-verificar "Yes."/"Sí." aislado cuando el prompt previo
    // fue abierto ("Anything else?" / "¿Algo más?"), omitiendo preguntas sí/no explícitas ("¿Sería todo por hoy?" / "Is that everything?").
    const suspiciousBareYesOnClosing =
      shouldReverifyBareYesOnClosing(this.activeExpectation, this.lastAssistantPrompt) &&
      /^(?:yes|yeah|yep|s[ií])[.!?]*$/i.test(mergedText.trim())
    if (
      rawSnap &&
      rawSnap.length >= 3_200 &&
      !this.reverifyInFlight &&
      (isOutOfContextForActiveState(mergedText, this.activeExpectation) ||
        (suspiciousBareYesOnClosing && rawSnap.length >= 8_000))
    ) {
      const expSnap = this.activeExpectation!
      void this.reverifyContextualFinal(this.connEpoch, mergedText, mergedLang, rawSnap, expSnap, now)
      return
    }
    if (
      rawSnap &&
      rawSnap.length >= 16_000 &&
      !this.reverifyInFlight &&
      /\bhalf\s+tea\b/i.test(mergedText) &&
      !/\biced\s+tea\b/i.test(mergedText) &&
      /\b(?:jamaica|horchata|tamarindo)\b/i.test(mergedText)
    ) {
      void this.reverifyHalfTeaAguaFinal(this.connEpoch, mergedText, mergedLang, rawSnap, now)
      return
    }
    if (
      rawSnap &&
      rawSnap.length >= 16_000 &&
      !this.reverifyInFlight &&
      shouldRescueUnderTranscribedStub(mergedText, finalVoiceBlocks, this.activeExpectation)
    ) {
      void this.reverifyUnderTranscribedFinal(this.connEpoch, mergedText, mergedLang, rawSnap, finalVoiceBlocks, now)
      return
    }
    this.emitFinalTranscript(mergedText, mergedLang, now)
  }

  /**
   * v1.6.32 (#994): Si el cliente habló >= 1.6 s reales (`>= 40` bloques de voz) pero `gemini-transcribe-live-1`
   * solo alcanzó a transcribir 1–2 palabras (ej. `"chiles"` tras pedir agua de jamaica, frijolitos, cebolla y chile),
   * rescata la frase completa con el Oído Dual (`flatGain <= 3.0x`) sobre el WAV crudo en RAM.
   */
  private async reverifyUnderTranscribedFinal(
    expectedEpoch: number,
    originalText: string,
    lang: KoreLang | null,
    pcm16: Buffer,
    voiceBlocks: number,
    receivedAtMs: number
  ): Promise<void> {
    const reverifyTurnSeq = this.turnSeq
    this.reverifyInFlight = true
    const t0 = Date.now()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), RESCUE_ASR_TIMEOUT_MS)
    try {
      const { pcm: normPcm } = normalizeRescueSpanPcm16(pcm16)
      const wavB64 = wrapPcm16MonoToWav(normPcm, 16_000).toString('base64')
      const resp = await this.rescueAi.models.generateContent({
        model: RESCUE_ASR_MODEL,
        contents: [
          { inlineData: { mimeType: 'audio/wav', data: wavB64 } },
          `${DUAL_EAR_RESCUE_PROMPT_BASE} NEVER invent words that were not spoken. No timestamps, quotes, or commentary. Reply EXACTLY [NO_SPEECH] ONLY if there is no human voice. Reply EXACTLY [UNINTELLIGIBLE] ONLY if zero words are recognizable.`,
        ],
        config: { temperature: 0, maxOutputTokens: 120, abortSignal: ac.signal },
      })
      if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
      const candidate = cleanTranscriptFragment(
        String(resp?.text || '').replace(/^["'«“]+|["'»”]+$/g, '').trim()
      )
      const origWords = originalText.split(/\s+/).filter(Boolean).length
      const candWords = candidate.split(/\s+/).filter(Boolean).length
      if (
        candidate &&
        candidate.length <= 220 &&
        !/\[NO_SPEECH\]|\[UNINTELLIGIBLE\]/i.test(candidate) &&
        candWords >= origWords + 1 &&
        normalizeKoreText(candidate) !== normalizeKoreText(originalText)
      ) {
        this.opts.onLog?.(
          `[Transcriber] Under-transcribed stub rescue (${voiceBlocks * 40}ms voice, ${Date.now() - t0}ms): "${originalText}" -> "${candidate}"`
        )
        this.emitFinalTranscript(candidate, lang, receivedAtMs)
        return
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      this.opts.onLog?.(`[Transcriber] Under-transcribed stub rescue error (${Date.now() - t0}ms): ${msg}`)
    } finally {
      clearTimeout(timer)
      this.reverifyInFlight = false
    }
    if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
    this.emitFinalTranscript(originalText, lang, receivedAtMs)
  }

  private async reverifyHalfTeaAguaFinal(
    expectedEpoch: number,
    originalText: string,
    lang: KoreLang | null,
    pcm16: Buffer,
    receivedAtMs: number
  ): Promise<void> {
    const reverifyTurnSeq = this.turnSeq
    this.reverifyInFlight = true
    const t0 = Date.now()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), RESCUE_ASR_TIMEOUT_MS)
    try {
      const { pcm: normPcm } = normalizeRescueSpanPcm16(pcm16)
      const wavB64 = wrapPcm16MonoToWav(normPcm, 16_000).toString('base64')
      const resp = await this.rescueAi.models.generateContent({
        model: RESCUE_ASR_MODEL,
        contents: [
          { inlineData: { mimeType: 'audio/wav', data: wavB64 } },
          `${DUAL_EAR_RESCUE_PROMPT_BASE} Listen carefully to the flavor after "half": in English-accented orders, "piña" (agua fresca) is often spoken softly as "pee-nya"/"peenya" (e.g. "half piña, half jamaica") whereas "tea" has a sharp /t/ ("half tea"). Transcribe ONLY the exact spoken words. No timestamps, quotes, or commentary.`,
        ],
        config: { temperature: 0, maxOutputTokens: 96, abortSignal: ac.signal },
      })
      if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
      const candidate = cleanTranscriptFragment(
        String(resp?.text || '').replace(/^["'«“]+|["'»”]+$/g, '').trim()
      )
      if (candidate && /\b(?:pi[ñn]a|pineapple)\b/i.test(candidate) && !/\b(?:iced\s+tea|\btea\b)\b/i.test(candidate)) {
        const patched = originalText.replace(/\bhalf\s+tea\b/gi, 'half piña')
        this.opts.onLog?.(
          `[Transcriber] Phonetic half-agua rescue (${Date.now() - t0}ms): "${originalText}" -> "${patched}"`
        )
        this.emitFinalTranscript(patched, lang, receivedAtMs)
        return
      }
    } catch {
      // fallback to originalText
    } finally {
      clearTimeout(timer)
      this.reverifyInFlight = false
    }
    if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
    this.emitFinalTranscript(originalText, lang, receivedAtMs)
  }

  /**
   * v1.6.30: Re-verifica en <= 1.8 s un turno corto fuera de contexto usando el WAV crudo en RAM
   * y únicamente las opciones válidas del paso actual del menú (ej. "pollo" -> "corn" en `tortilla`,
   * "banana" -> "no" en `close_condiments`). Si no coincide o vence timeout, emite el texto original.
   */
  private async reverifyContextualFinal(
    expectedEpoch: number,
    originalText: string,
    lang: KoreLang | null,
    pcm16: Buffer,
    exp: ActiveEarExpectation,
    receivedAtMs: number
  ): Promise<void> {
    const spec = resolveContextualEarSpecForReverify(exp, this.lastAssistantPrompt)
    if (!spec) {
      this.emitFinalTranscript(originalText, lang, receivedAtMs)
      return
    }
    const reverifyTurnSeq = this.turnSeq
    this.reverifyInFlight = true
    const t0 = Date.now()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 2_400)
    try {
      const { pcm: normPcm } = normalizeRescueSpanPcm16(pcm16)
      const wavB64 = wrapPcm16MonoToWav(normPcm, 16_000).toString('base64')
      // v1.6.50 (#826 / b17aac0a): En `drink_or_dessert` y clips >= 2.0s incl. padding (~1.44s voz real), usar transcripción limpia
      // sin lista de bebidas para evitar sesgo "con eso" / "un Café de olla", manteniendo línea neutra anti-confusión.
      const useCleanUnprimedPrompt = shouldUseCleanUnprimedReverifyPrompt(spec.stateLabel, pcm16.length)
      const promptText = useCleanUnprimedPrompt
        ? spec.stateLabel === 'drink_or_dessert'
          ? 'You are a strict verbatim bilingual (Spanish and English) speech transcriber for a Tacos Gavilan drive-thru speaker microphone. "har-my-ka"=Jamaica; Coke Zero/Diet Coke exist. Transcribe ONLY the exact spoken words in the exact language spoken (English or Spanish). Do NOT translate, guess, add, or substitute menu items. No quotes/commentary. Reply [OTHER] if unclear.'
          : 'You are a strict verbatim bilingual (Spanish and English) speech transcriber for a Tacos Gavilan drive-thru speaker microphone. Transcribe ONLY the exact words spoken by the customer in their exact language (English or Spanish). Do NOT translate, guess, force, or substitute any menu item or choice (such as "Super Nachos", "aparte", or "on the side"). If the speaker was cut off, said "no"/"not", or named a meat or different item, transcribe it literally. No quotes/commentary. Reply [OTHER] if unclear.'
        : `${spec.promptHint} Transcribe verbatim ONLY the exact words actually spoken in the audio (no punctuation or quotes). NEVER force, guess, or substitute a choice when the speaker actually said a different word (such as "aparte", "los dos", "regular", or another menu item) — reply [OTHER] whenever the spoken audio does not phonetically match the valid choices.`
      const resp = await this.rescueAi.models.generateContent({
        model: RESCUE_ASR_MODEL,
        contents: [
          { inlineData: { mimeType: 'audio/wav', data: wavB64 } },
          promptText,
        ],
        config: { temperature: 0, maxOutputTokens: useCleanUnprimedPrompt ? 48 : 28, abortSignal: ac.signal },
      })
      if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
      const candidate = cleanTranscriptFragment(
        String(resp?.text || '').replace(/^["'«“]+|["'»”]+$/g, '').trim()
      )
      const candNorm = normalizeContextualEarCandidate(candidate)
      // v1.6.50 (#826): jamás permitir que `reverifyContextualFinal` sustituya un "Sí"/"Yes" aislado en `drink_or_dessert` por un ítem inventado
      const blocksBareYesToMenuItem = shouldBlockBareYesRewriteToMenuItem(
        originalText,
        spec.stateLabel,
        candNorm
      )
      const origNormCmp = normalizeContextualEarCandidate(originalText)
      const blocksTierOppositeSwap =
        spec.stateLabel === 'tier' &&
        ((/\b(?:reg|ular|gular|egular)\b/.test(origNormCmp) && /\bsuper|supreme\b/.test(candNorm)) ||
          (/\b(?:sup|uper|super)\b/.test(origNormCmp) && /\bregular|normal|sencill/.test(candNorm)))
      if (
        !blocksBareYesToMenuItem &&
        !blocksTierOppositeSwap &&
        candidate &&
        !/\[OTHER\]|\[NO_SPEECH\]|\[UNINTELLIGIBLE\]/i.test(candidate) &&
        spec.matchesChoice(candNorm)
      ) {
        this.opts.onLog?.(
          `[Transcriber] Contextual-ear fix (${spec.stateLabel}, ${Date.now() - t0}ms): "${originalText}" -> "${candidate}"`
        )
        this.emitFinalTranscript(candidate, lang, receivedAtMs)
        return
      }
    } catch {
      // Fall back to original transcript safely on timeout/error
    } finally {
      clearTimeout(timer)
      this.reverifyInFlight = false
    }
    if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
    this.emitFinalTranscript(originalText, lang, receivedAtMs)
  }
}
