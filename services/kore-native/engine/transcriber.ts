/**
 * @module services/kore-native/engine/transcriber
 * @description Cliente de transcripción streaming en tiempo real v1.4.1 sobre `gemini-transcribe-live-1`
 *   (WebSocket `v1beta`) con vocabulario prioritario de Tacos Gavilan (`customVocabulary` <= 100 términos),
 *   **Oído Siempre Caliente** (*comfort noise* `-60 dB` continuo durante mute + pre-calentamiento `400 ms` tras
 *   `setupComplete` + *dither* `-63 dB` anti-Noise-Gate HME) y `isSpeechActiveRecently`.
 *
 * @businessRules
 * - Solo mantiene la conexión WebSocket abierta mientras un auto está presente (`openForCar()` / `closeForCar()`).
 * - **Oído Siempre Caliente v1.4.1 (A/B verificado en vivo contra `gemini-transcribe-live-1`)**:
 *   1) Espera `setupComplete` (timeout `1,500 ms`) y envía `10` cuadros (`400 ms`) de *comfort noise* (`±22` / `-60 dB`)
 *      para calibrar el VAD en la nube ANTES de la primera sílaba del cliente.
 *   2) Mientras `this.muted === true`, continúa enviando *comfort noise* inaudible (`±22` PCM16, `1280 B` / `40 ms`) para
 *      que el VAD del servidor jamás se duerma durante los 3–5 s del saludo o respuesta de Kora.
 *   3) Mientras `this.muted === false`, inyecta *dither* mínimo inaudible (`±22` / `-63 dB`) sobre `leveled.pcm` sin
 *      alterar las mediciones de `SoftLinearLeveler`, evitando que el *Noise Gate* digital puro (`0.0000`) de HME apague el ASR.
 *   4) `setMuted(true)` solo envía `audioStreamEnd: true` si `this.lastInterim.trim().length > 0` (jamás reinicia el VAD en silencio).
 *   5) `setMuted(false)` invoca `leveler.resetOnUnmute()` (`steadyBlocks = 0`, `currentGain >= 1.5x`, `noiseFloorRms <= 0.002`)
 *      para que el eco del saludo jamás frene la ganancia inicial al abrir el micrófono.
 * - `SoftLinearLeveler` v1.2: piso de ruido adaptativo acotado (`<= 0.042`), amplificación lineal suave y limitador `0.0%` clipping.
 * - Aislamiento estricto por `connEpoch` en `connectWebSocket`/`onmessage`/`onclose`/`reconnectTimer`.
 * - Filtra transcripciones no vocales (`[noise]`, `[music]`, `(static)`, `[inaudible]`, solo puntuación).
 *
 * @dataFlow
 * - `AudioIoClient` (PCM16 16 kHz mono 40 ms) -> `KoreNativeTranscriber.pushPcm16()`
 *   -> WebSocket `gemini-transcribe-live-1` -> eventos `interim` y `final` (`{ text, lang }`).
 */

import { EventEmitter } from 'node:events'
import { AudioTranscriptionConfigMode, GoogleGenAI, Modality, type Session } from '@google/genai'
import { findUnavailableMeatsInText } from '../../../lib/drive-thru-kore-order'
import { BARE_NO_DRINK_REPLY_RE, DONE_PHRASE_RE, isGreetingEchoTranscript, THANKS_ONLY_RE } from './asr-normalizer'
import {
  buildContextualEarSpec,
  isClosingTurnExpectation,
  isOutOfContextForActiveState,
  isShortAnswerOrClosingExpectation,
} from './contextual-ear'
import type { ActiveEarExpectation, KoreLang, SpeechUnheardEvent } from './types'

const NON_SPEECH_TAG_RE =
  /^(?:\s*(?:\[[^\]]{1,40}\]|\([^)]{1,40}\)|<[^>]{1,40}>|[.,!?;:…\-—~*]+)\s*)+$/i
const STRIP_INLINE_NOISE_TAG_RE =
  /\s*(?:\[(?:noise|music|silence|inaudible|unintelligible|static|cough|laughter|applause|background\s+noise|engine|wind|siren|ambulance|horn|honk|traffic|screaming|beep)\]|\((?:noise|music|silence|inaudible|unintelligible|static|cough|laughter|applause|background\s+noise|engine|wind|siren|ambulance|horn|honk|traffic|screaming|beep)\))\s*/gi

const SHORT_TERMINAL_INTERIM_RE =
  /^(?:(?:y|and|so|si|sí|no|ah|eh|bueno|okay|ok|okey|yeah|yep|nope)\s*,?\s*)*(?:no|nope|si|sí|yes|yeah|yep|ok|okay|okey|ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|va\s+a\s+ser\s+(?:es\s+)?todo|solamente|nada\s+m[aá]s|nada\s+gracias|est[aá]\s+bien|as[ií]\s+est[aá]\s+bien|no\s+gracias|no\s+thank\s+you|that'?s\s+(?:it|all)|it'?s\s+all|that(?:'ll|\s+will|\s+would)\s+be\s+(?:it|all|everything)|all\s+set|nothing\s+else|doordash|door\s*dash|uber\s*eats?|grubhub|grub\s*hub|regular|super|mediana|grande|medium|large|salsa\s+verde|salsa\s+roja|green\s+(?:salsa|sauce)|red\s+(?:salsa|sauce)|las\s+dos|ambas|both|ma[ií]z|harina|corn|flour|aparte|on\s+the\s+side|(?:de\s+)?(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana)|solo\s+queso|puro\s+queso|(?:solo\s+)?arroz\s+y\s+frijol(?:es)?|(?:con\s+)?poco\s+hielo|sin\s+hielo|light\s+ice|no\s+ice|burrito|gracias|muchas\s+gracias|thank\s+you|thanks)(?:\s*,?\s*(?:por\s+favor|please|gracias|thank\s+you|thanks))*[.!?]*$/i

const DANGLING_CLAUSE_END_RE =
  /\b(?:a|an|the|and|or|with|without|no|for|of|to|some|uh|um|uhh|umm|do|get|have|want|need|gonna|like|take|order|give|make|one|two|three|four|five|six|seven|eight|nine|ten|medium|large|mediana|mediano|grande|y|o|e|de|del|con|sin|para|un|una|unos|unas|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|el|la|los|las|me|da|dar|darme|dame|puede|puedes|podr[ií]a|podr[ií]as|ponme|regala|agarrar|quiero|quisiera|puedo|este|eh|mmm|tambi[eé]n|pero)\s*[,….]*$/i

const OPEN_STARTER_ONLY_RE =
  /^(?:(?:oh\s+)?(?:yes|yeah|si|sí|ok|okay|okey|um|uh|well|so|y|and|then|and\s+then)\s*,?\s*)*(?:(?:can|could)\s+i\s+(?:also\s+)?(?:get|have|do)(?:\s+(?:a|an|some))?|let\s+me\s+(?:get|do)(?:\s+(?:a|an|some))?|i(?:'ll|'d)\s+(?:also\s+)?(?:have|like|take|get|do)(?:\s+(?:a|an|some))?|i\s+(?:want|need)(?:\s+(?:a|an|some))?|give\s+me(?:\s+(?:a|an|some))?|(?:me\s+)?(?:puede|puedes|podr[ií]a|podr[ií]as|da|das|regala)\s*(?:dar|darme)?(?:\s+(?:un|una|unos|unas))?|quiero(?:\s+(?:un|una|unos|unas))?|quisiera(?:\s+(?:un|una|unos|unas))?|y\s+(?:un|una|unos|unas|dos|tres))?\s*[,….]*$/i

/** Detecta un `FINAL` prematuro cortado a media frase en preposición/arranque ("I'll get a torta de", "And then I'll do", "Can I also do a taco the", "I need", "No, no, no. I want", "¿Puede dar"). */
export function isDanglingFinalFragment(text: string): boolean {
  const clean = String(text || '').trim()
  if (!clean || clean.length > 95) return false
  if (SHORT_TERMINAL_INTERIM_RE.test(clean)) return false
  return DANGLING_CLAUSE_END_RE.test(clean) || OPEN_STARTER_ONLY_RE.test(clean)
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
export function computeAdaptiveSilenceFlushMs(
  lastInterim: string,
  baseFlushMs = 1_450,
  activeExp?: ActiveEarExpectation | null
): number {
  const clean = String(lastInterim || '').trim()
  if (!clean) return baseFlushMs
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
  if (DANGLING_CLAUSE_END_RE.test(clean) || OPEN_STARTER_ONLY_RE.test(clean)) {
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

const MAX_AMBIENT_FLOOR_RMS = 0.042
const CLEAR_SPEECH_RMS_FLOOR = 0.048
const COMFORT_NOISE_AMP_PCM16 = 22 // ~ -60 dB / -63 dB inaudible comfort noise & anti-Noise-Gate dither
const PREWARM_COMFORT_FRAMES = 10 // 10 × 40 ms = 400 ms de calibración VAD tras setupComplete
const SETUP_COMPLETE_TIMEOUT_MS = 1_500
const RESCUE_ASR_MODEL = 'gemini-3.5-flash-lite'
const RESCUE_ASR_TIMEOUT_MS = 4_200
const RESCUE_PREROLL_CHUNKS = 15 // 600 ms pre-roll @ 40 ms/chunk (v1.6.16: evita recortar "Es todo." / "No.")
const RESCUE_MAX_TURN_CHUNKS = 300 // 12.0 s máx. @ 40 ms/chunk (~384 KB RAM — cubre frases pausadas largas como #994)
export const SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES = 9 // v1.6.39 (P0-1 #570/#667): 360 ms (9 × 40 ms) drenaje acústico físico bocina exterior -> aire -> mic tras refRms >= 0.006
export const SILENT_TAIL_PREROLL_MAX_CHUNKS = 5 // v1.6.39 (P0-1): 200 ms (5 × 40 ms @ 16 kHz PCM16) ventana final limpia justo antes de PLAYBACK_DONE
export const SILENT_TAIL_MAX_REF_RMS = 0.006 // v1.6.38 (P0-1): solo guarda cuadros donde salida a bocina refRms < 0.006
export const SILENT_TAIL_MIN_SPEECH_PEAK_RMS = 0.014 // v1.6.38 (P0-1): umbral mínimo de inicio vocal para replay post-unmute
export const MAX_CONTINUOUS_VAD_MS = 9_500 // v1.6.38 (P1-5 #1522): tope 9.5 s de VAD continuo bajo sirenas/ruido extremo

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

/**
 * v1.6.38 (P0-3 #85 / #45): Detecta si un `interim` capturado al hacer flush es un reciclado fantasma
 * del turno anterior (`voiceEnergyBlocksInTurn === 0`, `turnSeq` viejo, o igual/sufijo del `FINAL` previo).
 */
export function isStaleCarryoverInterim(
  candidateInterim: string,
  prevFinalText: string,
  voiceEnergyBlocksInTurn: number,
  interimTurnSeq?: number,
  currentTurnSeq?: number
): boolean {
  const candNorm = normalizeForStaleInterimCheck(candidateInterim)
  if (!candNorm) return true
  if (voiceEnergyBlocksInTurn <= 0) return true
  if (
    typeof interimTurnSeq === 'number' &&
    interimTurnSeq >= 0 &&
    typeof currentTurnSeq === 'number' &&
    interimTurnSeq !== currentTurnSeq
  ) {
    return true
  }
  const prevNorm = normalizeForStaleInterimCheck(prevFinalText)
  if (prevNorm.length > 0 && (prevNorm === candNorm || prevNorm.endsWith(` ${candNorm}`))) {
    return true
  }
  return false
}

/**
 * v1.6.32 (#994): Detecta un fragmento severamente incompleto de Live ASR (ej. "chiles" o "y cebolla y"
 * tras >= 1.6 s de voz activa continua = >= 40 bloques de energía vocal), para rescatar la frase completa
 * con el Oído Dual sin añadir 0 ms a turnos normales.
 */
export function shouldRescueUnderTranscribedStub(text: string, activeVoiceBlocks: number): boolean {
  if (activeVoiceBlocks < 40) return false
  const clean = String(text || '').trim()
  if (!clean || clean.length > 18) return false
  if (DONE_PHRASE_RE.test(clean) || BARE_NO_DRINK_REPLY_RE.test(clean) || THANKS_ONLY_RE.test(clean)) {
    return false
  }
  const words = clean.split(/\s+/).filter(Boolean)
  return words.length <= 2
}

const DUAL_EAR_RESCUE_PROMPT_BASE =
  `You are a strict verbatim bilingual (Spanish and English) drive-thru speech transcriber for Tacos Gavilan listening to an outdoor drive-thru speaker post microphone (voices may sound distant, soft, or slightly muffled). Transcribe ONLY the exact words spoken by the human customer, keeping their exact language. Official Tacos Gavilan meats are: asada (carne asada), pastor (al pastor), pollo (chicken), carnitas, cabeza, lengua, buche, chorizo, milanesa, jamón, salchicha, cubana, or meatless/veggie ("No meat", "Sin carne", "Veggie", "Solo frijol y queso") — we do NOT serve barbacoa, birria, suadero, or tripa, so NEVER guess generic taqueria phrases like "tres tacos de barbacoa con cebolla y cilantro" from distant audio. Pay careful attention to both full menu orders (tacos, burritos, tortas, quesadillas, mulitas, sopes, nachos, huevos a la mexicana, huevos rancheros, aguas frescas, horchata, jamaica — including English-accented "har-my-ka" / "hibiscus" — tamarindo, piña, champurrado, frijoles, cebolla, chiles) and brief replies ("No", "Sí", "Yes", "Regular", "Super", "Es todo", "Nomás eso", "Corn", "Flour", "Maíz", "Harina", "Medium", "Large", "Mediana", "Grande", "Sería todo", "Solo eso", "Solo la comida", "Gracias", "That's all", "That's it", "Nothing else").`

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
 * Nivelador lineal suave v1.2 con piso de ruido adaptativo acotado y limitador instantáneo de pico (`0%` clipping):
 * - Motor diésel estacionario (`amp=0.03..0.042`): `steadyBlocks >= 15` (600 ms) absorbe el piso hasta `<= 0.042`,
 *   frena ganancia a `1.0x` y marca `vadSpeech=false` (`rms=0.0000 < 0.011`).
 * - Voz humana sobre motor diésel (`amp=0.11`, ~2.6× el motor): el salto energético resetea `steadyBlocks = 0` en el
 *   primer bloque (`<40 ms`) y congela `noiseFloorRms` (nunca absorbe voz clara `>= 0.048`) -> `vadSpeech=true`.
 * - Voz suave de pasajero (`amp=0.01` sobre piso silencioso): eleva ganancia y marca `vadSpeech=true` (`rms >= 0.011`).
 * - Pico súbito (`amp=0.70`): techo instantáneo `0.86 / peak` + rodilla *soft-knee* -> `0/640` muestras recortadas.
 */
export class SoftLinearLeveler {
  private currentGain = 1.0
  private prevAppliedGain = 1.0
  private noiseFloorRms = 0.002
  private prevRawRms = 0.002
  private steadyBlocks = 0
  private readonly targetRms = 0.13
  private readonly maxGain = 6.5

  public reset(): void {
    this.currentGain = 1.0
    this.prevAppliedGain = 1.0
    this.noiseFloorRms = 0.002
    this.prevRawRms = 0.002
    this.steadyBlocks = 0
  }

  /**
   * Restablece la agilidad al desmutear tras hablar Kora (`setMuted(true -> false)`):
   * limpia `steadyBlocks` y conserva el piso ambiental real aprendido (`0.002..0.018`, jamás lo baja a `0.0014`),
   * arrancando en `1.0x` para no bombear estática de calle hacia Google tras quitar `VocaEffectPack`.
   */
  public getNoiseFloorRms(): number {
    return this.noiseFloorRms
  }

  /**
   * v1.6.38 (P1-5 #1522): Recalibra el piso ambiental tras `>= 9.5 s` continuos de VAD abierto
   * (ej. sirena de emergencia de 21 s o motor pesado), liberando el bloqueo del endpointing.
   */
  public recalibrateNoiseFloor(observedRawRms: number): void {
    const clamped = Math.max(0.004, Math.min(MAX_AMBIENT_FLOOR_RMS, observedRawRms * 0.85))
    this.noiseFloorRms = clamped
    this.prevRawRms = clamped
    this.steadyBlocks = 18
    this.currentGain = 1.0
    this.prevAppliedGain = 1.0
  }

  public resetOnUnmute(): void {
    this.steadyBlocks = 0
    this.noiseFloorRms = Math.max(0.002, Math.min(this.noiseFloorRms, 0.018))
    this.prevRawRms = this.noiseFloorRms
    this.currentGain = 1.0
    this.prevAppliedGain = 1.0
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

    // Detectar estacionariedad de ruido de fondo (calle/aire/motor) vs salto vocal.
    // El piso ambiental real de exterior sin VocaEffectPack (`rawRms <= 0.0068, peak < 0.032`) varía ±25% entre bloques;
    // permitir `relDiff < 0.28` ahí evita falsos VAD de 6–22 s tras desmutear.
    const relDiff = Math.abs(rawRms - this.prevRawRms) / Math.max(0.0005, this.prevRawRms)
    this.prevRawRms = rawRms

    const isLowAmbientHiss = rawRms <= 0.0068 && peak < 0.032
    const isAboveFloorJump = rawRms > this.noiseFloorRms * 1.45 && rawRms >= CLEAR_SPEECH_RMS_FLOOR
    const relJumpLimit = isLowAmbientHiss ? 0.28 : 0.14
    if (relDiff >= relJumpLimit || isAboveFloorJump) {
      this.steadyBlocks = 0
    } else if (rawRms > 0.002 && rawRms < CLEAR_SPEECH_RMS_FLOOR) {
      this.steadyBlocks = Math.min(25, this.steadyBlocks + 1)
    } else {
      this.steadyBlocks = Math.max(0, this.steadyBlocks - 2)
    }

    // Evaluar VAD ANTES de dejar que un ruido nuevo arrastre el piso hacia arriba
    const preExcess = Math.max(0, rawRms - this.noiseFloorRms * 1.25)
    const preThreshold = Math.max(0.0032, this.noiseFloorRms * 1.05)
    const likelySpeech = !isLowAmbientHiss && preExcess >= preThreshold && (isAboveFloorJump || this.steadyBlocks < 15)

    // Actualizar piso de ruido adaptativo (congelado durante voz activa y acotado a MAX_AMBIENT_FLOOR_RMS):
    if (rawRms < this.noiseFloorRms) {
      this.noiseFloorRms = this.noiseFloorRms * 0.78 + rawRms * 0.22
    } else if (isLowAmbientHiss) {
      // Piso ambiental limpio de exterior/preamp sin VocaEffectPack -> fijar en <200 ms
      this.noiseFloorRms = this.noiseFloorRms * 0.78 + rawRms * 0.22
    } else if (this.steadyBlocks >= 15 && rawRms < CLEAR_SPEECH_RMS_FLOOR) {
      // Motor diésel o ruido de fondo estacionario sostenido (>= 600 ms) -> absorber rápido hacia el piso
      this.noiseFloorRms = this.noiseFloorRms * 0.82 + rawRms * 0.18
    } else if (!likelySpeech) {
      this.noiseFloorRms = this.noiseFloorRms * 0.994 + Math.min(rawRms, MAX_AMBIENT_FLOOR_RMS) * 0.006
    }
    this.noiseFloorRms = Math.max(0.0004, Math.min(MAX_AMBIENT_FLOOR_RMS, this.noiseFloorRms))

    const excessRawRms = Math.max(0, rawRms - this.noiseFloorRms * 1.25)
    const dynamicThreshold = Math.max(0.0032, this.noiseFloorRms * 1.05)
    const vadSpeech = !isLowAmbientHiss && excessRawRms >= dynamicThreshold && (isAboveFloorJump || this.steadyBlocks < 18)

    // Ganancia objetivo: solo amplifica cuando hay señal vocal; bajo ambiente o motor regresa rápido a 1.0x
    const instantPeakCap = peak > 0.001 ? 0.86 / peak : this.maxGain
    if (vadSpeech && rawRms >= 0.0025) {
      const desired = Math.max(1.0, Math.min(this.maxGain, this.targetRms / rawRms, instantPeakCap))
      const alpha = desired < this.currentGain ? 1.0 : 0.45
      this.currentGain = this.currentGain + (desired - this.currentGain) * alpha
    } else {
      const targetIdle = this.steadyBlocks >= 10 || isLowAmbientHiss ? 1.0 : 1.1
      this.currentGain = this.currentGain + (targetIdle - this.currentGain) * 0.25
    }

    // Techo INSTANTÁNEO de seguridad por bloque (lookahead 40 ms): garantiza 0.0% de hard clipping
    const effectiveGain = Math.max(0.2, Math.min(this.currentGain, instantPeakCap))
    this.currentGain = Math.min(this.currentGain, instantPeakCap)
    // Rampa lineal suave muestra a muestra (prevAppliedGain -> effectiveGain) sin saltos bruscos de 40 ms (fix Orden #201)
    const startGain = Math.min(this.prevAppliedGain, instantPeakCap)
    this.prevAppliedGain = effectiveGain

    let outPcm = pcm16
    if (Math.abs(effectiveGain - 1.0) > 0.03 || Math.abs(startGain - 1.0) > 0.03) {
      outPcm = Buffer.allocUnsafe(pcm16.length)
      const denom = Math.max(1, samples - 1)
      for (let i = 0; i < samples; i++) {
        const g = startGain + ((effectiveGain - startGain) * i) / denom
        const scaled = (pcm16.readInt16LE(i * 2) / 32768) * g
        const limited =
          Math.abs(scaled) <= 0.92
            ? scaled
            : Math.sign(scaled) * (0.92 + 0.07 * Math.tanh((Math.abs(scaled) - 0.92) / 0.08))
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

  private isReadyForAudio(): boolean {
    return this.active || !this.explicitlyClosed
  }

  private recordMutedSilentTailFrame(rawPcm16: Buffer, refRms?: number): void {
    if (!rawPcm16 || rawPcm16.length < 2) return
    if (typeof refRms !== 'number' || !Number.isFinite(refRms)) return
    if (refRms < SILENT_TAIL_MAX_REF_RMS) {
      if (this.sawActiveRefInMuteWindow) {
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

  private cancelActiveRescue(): void {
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
      this.flushScheduled = false
      this.lastInterim = ''
      this.clearInterimTimer()
      this.clearPostFlushFallbackTimer()
      this.clearUnheardTurnTimer()
      this.clearCoalesceFinal()
      this.cancelActiveRescue()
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
          this.preRollChunks = echoFreeTail.slice(-RESCUE_PREROLL_CHUNKS)
        }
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
    this.cancelActiveRescue()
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
          const sc = msg?.serverContent
          if (!sc) return

          if (sc.interimInputTranscription?.text) {
            if (this.muted || this.unmutedFramesInCurrentTurn === 0) return
            const cleanedInterim = cleanTranscriptFragment(sc.interimInputTranscription.text)
            if (cleanedInterim) {
              if (
                this.voiceEnergyBlocksInTurn === 0 &&
                isStaleCarryoverInterim(cleanedInterim, this.lastTurnFinalText, 0) &&
                normalizeForStaleInterimCheck(this.lastTurnFinalText).length > 0
              ) {
                this.opts.onLog?.(
                  `[Transcriber] Ignored stale carryover interim packet: "${cleanedInterim}" (prevFinal="${this.lastTurnFinalText.slice(-40)}")`
                )
                return
              }
              this.lastInterim = cleanedInterim
              this.lastInterimTurnSeq = this.turnSeq
              this.clearUnheardTurnTimer()
              this.cancelActiveRescue()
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
            if (!text && rawTrText.trim().length > 0) {
              this.opts.onLog?.(`[Transcriber] Dropped non-speech inputTranscription: "${rawTrText.trim().slice(0, 60)}"`)
            }
            if (this.turnPcmChunks.length > 0) {
              const joined = Buffer.concat(this.turnPcmChunks)
              this.lastFinalRawPcm = joined.length > 384_000 ? joined.subarray(joined.length - 384_000) : joined
            }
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
            this.flushScheduled = false
            this.clearInterimTimer()
            this.clearPostFlushFallbackTimer()
            this.clearUnheardTurnTimer()
            this.cancelActiveRescue()
            if (text) {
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

  public async closeForCar(): Promise<void> {
    this.connEpoch++
    this.explicitlyClosed = true
    this.active = false
    this.clearInterimTimer()
    this.clearPostFlushFallbackTimer()
    this.clearUnheardTurnTimer()
    this.clearCoalesceFinal()
    this.cancelActiveRescue()
    this.lastPromotedFallback = null
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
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
    this.mutedSilentTailChunks = []
    this.silentRefDrainFrames = 0
    this.sawActiveRefInMuteWindow = false
    this.audioSentSinceStreamEnd = false
    this.lastInterimTurnSeq = -1
    this.unmutedFramesInCurrentTurn = 0
    this.lastTurnFinalText = ''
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
    const baseFlushMs = opts?.silenceFlushMs ?? 1_080
    const silenceFlushMs = computeAdaptiveSilenceFlushMs(this.lastInterim, baseFlushMs, this.activeExpectation)

    const leveled = this.leveler.process(rawPcm16)
    this.unmutedFramesInCurrentTurn += 1
    if (this.active && this.session) {
      const ditheredPcm = addInaudibleDitherPcm16(leveled.pcm, COMFORT_NOISE_AMP_PCM16)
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

    // Buffer circular RAM (<= 12 s) con PCM16 CRUDO sin bombeo dinámico para Oído Dual v1.5.2 (normalización plana al rescatar)
    const chunkCopy = Buffer.from(rawPcm16)
    const frameDurationMs = Math.max(10, Math.round(((rawPcm16.length >> 1) / 16_000) * 1000))
    if (leveled.vadSpeech) {
      if (!this.speechOpen) {
        this.lastInterim = ''
        this.lastInterimTurnSeq = -1
        this.speechOpenedAtMs = now
        this.continuousVadOpenMs = 0
        if (this.preRollChunks.length > 0) {
          this.turnPcmChunks.push(...this.preRollChunks)
          this.preRollChunks = []
        }
      }
      this.continuousVadOpenMs += frameDurationMs
      this.turnPcmChunks.push(chunkCopy)
      if (this.turnPcmChunks.length > RESCUE_MAX_TURN_CHUNKS) {
        this.turnPcmChunks.shift()
      }
      this.speechOpen = true
      this.speechBlocksInTurn += 1
      const voiceBlockMinRms = Math.max(0.009, Math.min(0.022, leveled.noiseFloorRms) * 2.4)
      const postUnmuteReady = now >= this.ignoreUnheardUntilMs || leveled.rawRms >= 0.018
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
      this.cancelActiveRescue()
      const continuousElapsedMs = Math.max(
        this.continuousVadOpenMs,
        this.speechOpenedAtMs > 0 ? now - this.speechOpenedAtMs : 0
      )
      if (continuousElapsedMs >= MAX_CONTINUOUS_VAD_MS) {
        this.opts.onLog?.(
          `[Transcriber] Max continuous VAD (${Math.round(continuousElapsedMs)}ms >= ${MAX_CONTINUOUS_VAD_MS}ms) -> forcing flushTurn & noise-floor recalibration`
        )
        this.leveler.recalibrateNoiseFloor(leveled.rawRms)
        this.flushTurn()
      }
    } else if (this.speechOpen) {
      this.continuousVadOpenMs += frameDurationMs
      // Conservar cola corta de silencio hasta el flush para no cortar la última sílaba
      this.turnPcmChunks.push(chunkCopy)
      if (this.turnPcmChunks.length > RESCUE_MAX_TURN_CHUNKS) {
        this.turnPcmChunks.shift()
      }
      const continuousElapsedMs = Math.max(
        this.continuousVadOpenMs,
        this.speechOpenedAtMs > 0 ? now - this.speechOpenedAtMs : 0
      )
      if (continuousElapsedMs >= MAX_CONTINUOUS_VAD_MS) {
        this.opts.onLog?.(
          `[Transcriber] Max continuous VAD (${Math.round(continuousElapsedMs)}ms >= ${MAX_CONTINUOUS_VAD_MS}ms) -> forcing flushTurn & noise-floor recalibration`
        )
        this.leveler.recalibrateNoiseFloor(leveled.rawRms)
        this.flushTurn()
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

  public flushTurn(): void {
    if (!this.isReadyForAudio()) return
    const expectedEpoch = this.connEpoch
    const flushTurnSeq = this.turnSeq
    const interimTurnSeq = this.lastInterimTurnSeq
    const prevFinalSnap = this.lastTurnFinalText
    const voiceBlocks = this.voiceEnergyBlocksInTurn
    const peakVoiceRms = this.maxVoiceRawRmsInTurn
    const rescuedPcm = this.turnPcmChunks.length > 0 ? Buffer.concat(this.turnPcmChunks) : null
    if (rescuedPcm && rescuedPcm.length >= 3_200) {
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
      isStaleCarryoverInterim(snapshotInterim, prevFinalSnap, voiceBlocks, interimTurnSeq, flushTurnSeq)
    if (isStaleInterim) {
      this.opts.onLog?.(
        `[Transcriber] Refused stale interim promotion ("${snapshotInterim}", voiceBlocks=${voiceBlocks}, prevFinal="${prevFinalSnap.slice(-40)}") -> falling through to Dual-Ear`
      )
    }

    const isShortAnswerState = isShortAnswerOrClosingExpectation(
      this.activeExpectation,
      this.lastAssistantPrompt
    )
    const passesDualEarGate = Boolean(
      rescuedPcm &&
        ((isShortAnswerState &&
          voiceBlocks >= 2 &&
          peakVoiceRms >= 0.018 &&
          rescuedPcm.length >= 3_200) ||
          (voiceBlocks >= 4 && peakVoiceRms >= 0.030 && rescuedPcm.length >= 6_400) ||
          (voiceBlocks >= 5 && peakVoiceRms >= 0.05 && rescuedPcm.length >= 8_000) ||
          (voiceBlocks >= 6 && peakVoiceRms >= 0.02 && rescuedPcm.length >= 9_600) ||
          (voiceBlocks >= 10 && peakVoiceRms >= 0.012 && rescuedPcm.length >= 12_800) ||
          (Date.now() - this.lastUnmutedAtMs <= 4_500 &&
            voiceBlocks >= 4 &&
            peakVoiceRms >= 0.012 &&
            rescuedPcm.length >= 6_400) ||
          (Date.now() - this.lastUnmutedAtMs <= 4_500 &&
            voiceBlocks >= 3 &&
            peakVoiceRms >= 0.020 &&
            rescuedPcm.length >= 4_800))
    )

    if (snapshotInterim.length > 0 && !isStaleInterim) {
      this.postFlushFallbackTimer = setTimeout(() => {
        this.postFlushFallbackTimer = null
        if (expectedEpoch !== this.connEpoch || !this.isReadyForAudio() || this.muted) return
        if (this.turnSeq !== flushTurnSeq) return
        if (this.lastInterim.trim().length > 0 || this.speechOpen) return
        if (
          isStaleCarryoverInterim(
            snapshotInterim,
            this.lastTurnFinalText,
            voiceBlocks,
            interimTurnSeq,
            this.turnSeq
          )
        ) {
          return
        }
        this.flushScheduled = false
        this.speechOpen = false
        this.clearInterimTimer()
        this.lastPromotedFallback = { text: snapshotInterim, atMs: Date.now() }
        this.opts.onLog?.(`[Transcriber] Post-flush fallback promoted interim -> final: "${snapshotInterim}"`)
        this.handleFinalWithSemanticCoalesce(snapshotInterim, null)
      }, 450)
    } else if (rescuedPcm && passesDualEarGate) {
      const durationMs = voiceBlocks * 40
      this.unheardTurnTimer = setTimeout(() => {
        this.unheardTurnTimer = null
        if (expectedEpoch !== this.connEpoch || !this.isReadyForAudio() || this.muted) return
        if (this.lastInterim.trim().length > 0 || this.speechOpen) return
        const seq = ++this.rescueSeq
        void this.runMultimodalRescue(expectedEpoch, seq, rescuedPcm, durationMs, peakVoiceRms)
      }, 520)
    } else if (rescuedPcm && voiceBlocks >= 2 && peakVoiceRms >= 0.018) {
      this.opts.onLog?.(
        `[Transcriber] Dual-ear skipped (blocks=${voiceBlocks}, dur=${voiceBlocks * 40}ms, peakRms=${peakVoiceRms.toFixed(4)}, bytes=${rescuedPcm.length})`
      )
    }
  }

  private async runMultimodalRescue(
    expectedEpoch: number,
    seq: number,
    pcm16: Buffer,
    durationMs: number,
    peakVoiceRms: number
  ): Promise<void> {
    const t0 = Date.now()
    const ac = new AbortController()
    this.rescueAbort = ac
    this.rescueInFlight = true
    const timeoutId = setTimeout(() => ac.abort(), RESCUE_ASR_TIMEOUT_MS)
    try {
      // Normalización plana única sobre todo el clip (<= 3.0x, techo 22,000 — probado en #994: >5x degrada ASR de voz suave)
      const samples = pcm16.length >> 1
      let clipPeak = 0
      for (let i = 0; i < samples; i++) {
        const a = Math.abs(pcm16.readInt16LE(i * 2))
        if (a > clipPeak) clipPeak = a
      }
      let normalizedPcm = pcm16
      if (clipPeak > 400 && clipPeak < 24_000) {
        const flatGain = Math.min(3.0, 22_000 / clipPeak)
        if (flatGain > 1.12) {
          normalizedPcm = Buffer.allocUnsafe(pcm16.length)
          for (let i = 0; i < samples; i++) {
            const s = Math.round(pcm16.readInt16LE(i * 2) * flatGain)
            normalizedPcm.writeInt16LE(Math.max(-32767, Math.min(32767, s)), i * 2)
          }
        }
      }
      const wavB64 = wrapPcm16MonoToWav(normalizedPcm, 16_000).toString('base64')
      // v1.6.32 (#994): prompt calibrado en audio real HME (voces suaves/lejanas no deben botarse como [UNINTELLIGIBLE]
      // salvo que haya cero palabras reconocibles; mantiene [NO_SPEECH] estricto en ruido puro de motor/calle).
      const activeSpec = buildContextualEarSpec(this.activeExpectation)
      const cleanStateHint = activeSpec
        ? activeSpec.promptHint.replace(/\s*(?:otherwise|or)\s+(?:return\s+)?\[OTHER\]\.?/gi, '').trim()
        : ''
      const stateContextLine = cleanStateHint
        ? ` Current conversation context: ${cleanStateHint} NEVER output [OTHER] — if the customer spoke any real Spanish or English words (including "A la mexicana", "rancheros", "Sí, un champurrado", "No meat", or another menu item/question), transcribe their exact spoken words verbatim.`
        : ''
      const resp = await this.rescueAi.models.generateContent({
        model: RESCUE_ASR_MODEL,
        contents: [
          { inlineData: { mimeType: 'audio/wav', data: wavB64 } },
          `${DUAL_EAR_RESCUE_PROMPT_BASE}${stateContextLine} NEVER invent words that were not spoken. No timestamps, quotes, or commentary. Reply EXACTLY [NO_SPEECH] ONLY if there is purely engine, exhaust, traffic, wind, horn, music, siren, static, or silence with NO human voice. Reply EXACTLY [UNINTELLIGIBLE] if a human voice is too distant or muffled to clearly hear what they ordered.`,
        ],
        config: {
          temperature: 0,
          maxOutputTokens: 120,
          abortSignal: ac.signal,
        },
      })

      if (expectedEpoch !== this.connEpoch || seq !== this.rescueSeq || !this.isReadyForAudio() || this.muted) return
      if (this.lastInterim.trim().length > 0 || this.speechOpen) return
      this.flushScheduled = false

      const raw = String(resp?.text || '').trim()
      const elapsed = Date.now() - t0
      const isClosingExp = isClosingTurnExpectation(this.activeExpectation, this.lastAssistantPrompt)
      const emitClosingUnheardOnce = (tag: string): boolean => {
        if (!isClosingExp || durationMs < 160 || peakVoiceRms < 0.020 || this.closingUnheardCountInCar >= 1) {
          return false
        }
        this.closingUnheardCountInCar += 1
        const lang = this.activeExpectation?.lang === 'en' ? 'en' : 'es'
        const suggestedReplyText = lang === 'en' ? 'Will that complete your order?' : '¿Sería todo por hoy?'
        const payload: SpeechUnheardEvent = {
          durationMs,
          peakVoiceRms,
          closingState: true,
          expectationKind: this.activeExpectation?.kind ?? null,
          suggestedReplyText,
          receivedAtMs: Date.now(),
        }
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}): ${tag} on closing state -> 1-shot "${suggestedReplyText}"`
        )
        this.emit('speech_unheard', payload)
        return true
      }

      if (!raw || /\[NO_SPEECH\]|^SILENCE$|^NONE$/i.test(raw)) {
        if (emitClosingUnheardOnce('[NO_SPEECH]')) return
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}): [NO_SPEECH] -> ignored ambient noise`
        )
        return
      }
      if (/\[UNINTELLIGIBLE\]/i.test(raw)) {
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
        this.emit('speech_unheard', { durationMs, peakVoiceRms, receivedAtMs: Date.now() })
        return
      }
      const unquoted = raw.replace(/^["'«“]+|["'»”]+$/g, '').trim()
      const cleaned = cleanTranscriptFragment(unquoted)
      if (!cleaned || cleaned.length > 220) {
        this.opts.onLog?.(`[Transcriber] Dual-ear rescue (${elapsed}ms): discarded invalid text "${raw.slice(0, 60)}"`)
        return
      }
      const rescueWordCount = cleaned.split(/\s+/).filter(Boolean).length
      // v1.6.18 (#634fcd2c): jamás descartar cierres reales como "No, eso es todo, gracias." solo porque el VAD midió 280 ms.
      const isKnownShortClosing =
        DONE_PHRASE_RE.test(cleaned) ||
        THANKS_ONLY_RE.test(cleaned) ||
        BARE_NO_DRINK_REPLY_RE.test(cleaned)
      if (!isKnownShortClosing && ((durationMs < 240 && rescueWordCount > 2) || (durationMs < 400 && rescueWordCount >= 4))) {
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, words=${rescueWordCount}): discarded implausible text "${cleaned.slice(0, 60)}"`
        )
        return
      }
      // v1.6.36 (#1175): si Live ASR no escuchó nada y el Oído Dual sobre voz lejana devuelve >6.0 palabras/seg (>=6 palabras)
      // o alucina una carne fuera de menú (ej. "tres tacos de barbacoa con cebolla y cilantro" en 920 ms con peakRms=0.0511),
      // pedir educadamente al cliente que se acerque más a la pantalla en vez de decir "no manejamos barbacoa".
      const rescueWordsPerSec = durationMs > 0 ? rescueWordCount / (durationMs / 1_000) : 99
      const faintUnavailableMeatHallucination =
        !isKnownShortClosing &&
        peakVoiceRms < 0.095 &&
        findUnavailableMeatsInText(cleaned).length > 0
      const impossibleDistantBurst =
        !isKnownShortClosing &&
        durationMs >= 400 &&
        rescueWordCount >= 6 &&
        rescueWordsPerSec > 6.0
      if (faintUnavailableMeatHallucination || impossibleDistantBurst) {
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, words=${rescueWordCount}, wps=${rescueWordsPerSec.toFixed(1)}, peakRms=${peakVoiceRms.toFixed(4)}): distant hallucination "${cleaned.slice(0, 60)}" -> emitting speech_unheard`
        )
        this.emit('speech_unheard', { durationMs, receivedAtMs: Date.now() })
        return
      }
      this.lastPromotedFallback = { text: cleaned, atMs: Date.now() }
      this.opts.onLog?.(
        `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}) -> FINAL: "${cleaned}"`
      )
      this.handleFinalWithSemanticCoalesce(cleaned, null)
    } catch (e: unknown) {
      if (expectedEpoch !== this.connEpoch || seq !== this.rescueSeq || !this.active || this.muted) return
      this.flushScheduled = false
      const msg = e instanceof Error ? e.message : String(e)
      this.opts.onLog?.(`[Transcriber] Dual-ear rescue failed (${Date.now() - t0}ms): ${msg}`)
      if (durationMs >= 640 && peakVoiceRms >= 0.014 && !this.lastInterim.trim() && !this.speechOpen) {
        this.emit('speech_unheard', { durationMs, receivedAtMs: Date.now() })
      }
    } finally {
      clearTimeout(timeoutId)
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
  private handleFinalWithSemanticCoalesce(text: string, lang: KoreLang | null): void {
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

    if (merges < 2 && now - startedAtMs < MAX_COALESCE_WINDOW_MS && isDanglingFinalFragment(mergedText)) {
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
    if (
      rawSnap &&
      rawSnap.length >= 3_200 &&
      !this.reverifyInFlight &&
      isOutOfContextForActiveState(mergedText, this.activeExpectation)
    ) {
      const expSnap = this.activeExpectation!
      void this.reverifyContextualFinal(this.connEpoch, mergedText, mergedLang, rawSnap, expSnap, now)
      return
    }
    if (
      rawSnap &&
      rawSnap.length >= 16_000 &&
      !this.reverifyInFlight &&
      shouldRescueUnderTranscribedStub(mergedText, finalVoiceBlocks)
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
    this.reverifyInFlight = true
    const t0 = Date.now()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), RESCUE_ASR_TIMEOUT_MS)
    try {
      const samples = pcm16.length >> 1
      let clipPeak = 0
      for (let i = 0; i < samples; i++) {
        const a = Math.abs(pcm16.readInt16LE(i * 2))
        if (a > clipPeak) clipPeak = a
      }
      let normPcm = pcm16
      if (clipPeak > 400 && clipPeak < 24_000) {
        const flatGain = Math.min(3.0, 22_000 / clipPeak)
        if (flatGain > 1.12) {
          normPcm = Buffer.allocUnsafe(pcm16.length)
          for (let i = 0; i < samples; i++) {
            const s = Math.round(pcm16.readInt16LE(i * 2) * flatGain)
            normPcm.writeInt16LE(Math.max(-32767, Math.min(32767, s)), i * 2)
          }
        }
      }
      const wavB64 = wrapPcm16MonoToWav(normPcm, 16_000).toString('base64')
      const resp = await this.rescueAi.models.generateContent({
        model: RESCUE_ASR_MODEL,
        contents: [
          { inlineData: { mimeType: 'audio/wav', data: wavB64 } },
          `${DUAL_EAR_RESCUE_PROMPT_BASE} NEVER invent words that were not spoken. No timestamps, quotes, or commentary. Reply EXACTLY [NO_SPEECH] ONLY if there is no human voice. Reply EXACTLY [UNINTELLIGIBLE] ONLY if zero words are recognizable.`,
        ],
        config: { temperature: 0, maxOutputTokens: 120, abortSignal: ac.signal },
      })
      if (expectedEpoch !== this.connEpoch || !this.isReadyForAudio()) return
      const candidate = cleanTranscriptFragment(
        String(resp?.text || '').replace(/^["'«“]+|["'»”]+$/g, '').trim()
      )
      const origWords = originalText.split(/\s+/).filter(Boolean).length
      const candWords = candidate.split(/\s+/).filter(Boolean).length
      if (
        candidate &&
        candidate.length <= 220 &&
        !/\[NO_SPEECH\]|\[UNINTELLIGIBLE\]/i.test(candidate) &&
        candWords >= origWords + 2
      ) {
        this.opts.onLog?.(
          `[Transcriber] Under-transcribed stub rescue (${voiceBlocks * 40}ms voice, ${Date.now() - t0}ms): "${originalText}" -> "${candidate}"`
        )
        this.emitFinalTranscript(candidate, lang, receivedAtMs)
        return
      }
    } catch {
      // Safe fallback to original transcript on timeout/error
    } finally {
      clearTimeout(timer)
      this.reverifyInFlight = false
    }
    if (expectedEpoch !== this.connEpoch || !this.isReadyForAudio()) return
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
    const spec = buildContextualEarSpec(exp)
    if (!spec) {
      this.emitFinalTranscript(originalText, lang, receivedAtMs)
      return
    }
    this.reverifyInFlight = true
    const t0 = Date.now()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 2_400)
    try {
      const samples = pcm16.length >> 1
      let clipPeak = 0
      for (let i = 0; i < samples; i++) {
        const a = Math.abs(pcm16.readInt16LE(i * 2))
        if (a > clipPeak) clipPeak = a
      }
      let normPcm = pcm16
      if (clipPeak > 400 && clipPeak < 24_000) {
        const flatGain = Math.min(3.0, 22_000 / clipPeak)
        if (flatGain > 1.12) {
          normPcm = Buffer.allocUnsafe(pcm16.length)
          for (let i = 0; i < samples; i++) {
            const s = Math.round(pcm16.readInt16LE(i * 2) * flatGain)
            normPcm.writeInt16LE(Math.max(-32767, Math.min(32767, s)), i * 2)
          }
        }
      }
      const wavB64 = wrapPcm16MonoToWav(normPcm, 16_000).toString('base64')
      const resp = await this.rescueAi.models.generateContent({
        model: RESCUE_ASR_MODEL,
        contents: [
          { inlineData: { mimeType: 'audio/wav', data: wavB64 } },
          `${spec.promptHint} Reply with ONLY the exact words heard (no punctuation/quotes), or [OTHER] if the speaker clearly said something unrelated.`,
        ],
        config: { temperature: 0, maxOutputTokens: 28, abortSignal: ac.signal },
      })
      if (expectedEpoch !== this.connEpoch || !this.isReadyForAudio()) return
      const candidate = cleanTranscriptFragment(
        String(resp?.text || '').replace(/^["'«“]+|["'»”]+$/g, '').trim()
      )
      const candNorm = candidate.toLowerCase().replace(/[^a-z0-9áéíóúñ\s]+/gi, ' ').trim()
      if (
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
    if (expectedEpoch !== this.connEpoch || !this.isReadyForAudio()) return
    this.emitFinalTranscript(originalText, lang, receivedAtMs)
  }
}
