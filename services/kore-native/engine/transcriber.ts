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
import type { KoreLang } from './types'

const NON_SPEECH_TAG_RE =
  /^(?:\s*(?:\[[^\]]{1,40}\]|\([^)]{1,40}\)|<[^>]{1,40}>|[.,!?;:…\-—~*]+)\s*)+$/i
const STRIP_INLINE_NOISE_TAG_RE =
  /\s*(?:\[(?:noise|music|silence|inaudible|unintelligible|static|cough|laughter|applause|background\s+noise|engine|wind|siren|ambulance|horn|honk|traffic|screaming|beep)\]|\((?:noise|music|silence|inaudible|unintelligible|static|cough|laughter|applause|background\s+noise|engine|wind|siren|ambulance|horn|honk|traffic|screaming|beep)\))\s*/gi

const SHORT_TERMINAL_INTERIM_RE =
  /^(?:(?:y|and|so|si|sí|no|ah|eh|bueno|okay|ok|okey|yeah|yep|nope)\s*,?\s*)*(?:ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|va\s+a\s+ser\s+(?:es\s+)?todo|solamente|nada\s+m[aá]s|that'?s\s+(?:it|all)|that(?:'ll|\s+will|\s+would)\s+be\s+(?:it|all|everything)|all\s+set|nothing\s+else|regular|super|mediana|grande|medium|large|salsa\s+verde|salsa\s+roja|green\s+(?:salsa|sauce)|red\s+(?:salsa|sauce)|las\s+dos|ambas|both|ma[ií]z|harina|corn|flour|aparte|on\s+the\s+side|(?:de\s+)?(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana)|solo\s+queso|puro\s+queso|(?:solo\s+)?arroz\s+y\s+frijol(?:es)?|(?:con\s+)?poco\s+hielo|sin\s+hielo|light\s+ice|no\s+ice|burrito|gracias|muchas\s+gracias|thank\s+you|thanks)(?:\s*,?\s*(?:por\s+favor|please|gracias|thank\s+you|thanks))*[.!?]*$/i

const DANGLING_CLAUSE_END_RE =
  /\b(?:a|an|the|and|or|with|without|no|for|of|to|some|uh|um|uhh|umm|get|have|want|like|take|order|give|make|y|o|e|de|del|con|sin|para|un|una|unos|unas|el|la|los|las|me|da|dar|quiero|quisiera|puedo|este|eh|mmm|tambi[eé]n|pero)\s*[,…]*$/i

const OPEN_STARTER_ONLY_RE =
  /^(?:(?:oh\s+)?(?:yes|yeah|si|sí|ok|okay|okey|um|uh|well|so|y|and)\s*,?\s*)*(?:(?:can|could)\s+i\s+(?:get|have)(?:\s+(?:a|an|some))?|let\s+me\s+get(?:\s+(?:a|an|some))?|i(?:'ll|'d)\s+(?:have|like|take)(?:\s+(?:a|an|some))?|i\s+want(?:\s+(?:a|an|some))?|give\s+me(?:\s+(?:a|an|some))?|me\s+(?:puede|puedes|da|das)\s*(?:dar)?(?:\s+(?:un|una|unos|unas))?|quiero(?:\s+(?:un|una|unos|unas))?|quisiera(?:\s+(?:un|una|unos|unas))?|y\s+(?:un|una|unos|unas|dos|tres))?\s*[,….]*$/i

/**
 * Calcula el silencio óptimo antes de cerrar un turno (`audioStreamEnd`):
 * - `680 ms`: respuestas cortas completas ("Es todo", "That would be it", "Mediana", "Super")
 * - `2,200 ms`: cláusula abierta o duda a media frase ("Can I get a...", "with green sauce and...", "Y una...")
 * - `1,150 ms` (base): frase normal completa
 */
export function computeAdaptiveSilenceFlushMs(lastInterim: string, baseFlushMs = 1_150): number {
  const clean = String(lastInterim || '').trim()
  if (!clean) return baseFlushMs
  if (SHORT_TERMINAL_INTERIM_RE.test(clean)) return Math.min(baseFlushMs, 680)
  if (DANGLING_CLAUSE_END_RE.test(clean) || OPEN_STARTER_ONLY_RE.test(clean)) {
    return Math.max(baseFlushMs, 2_200)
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
  private noiseFloorRms = 0.0012
  private prevRawRms = 0.0012
  private steadyBlocks = 0
  private readonly targetRms = 0.13
  private readonly maxGain = 14.0

  public reset(): void {
    this.currentGain = 1.0
    this.noiseFloorRms = 0.0012
    this.prevRawRms = 0.0012
    this.steadyBlocks = 0
  }

  /**
   * Restablece la agilidad al desmutear tras hablar Kora (`setMuted(true -> false)`):
   * limpia `steadyBlocks`, mantiene `noiseFloorRms <= 0.002` y arranca con ganancia ágil (`>= 1.5x`)
   * para que el eco fuerte del saludo jamás amortigüe la primera palabra del cliente (`7:21`).
   */
  public resetOnUnmute(): void {
    this.steadyBlocks = 0
    this.noiseFloorRms = Math.min(this.noiseFloorRms, 0.0014)
    this.prevRawRms = this.noiseFloorRms
    this.currentGain = Math.max(this.currentGain, 2.0)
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

    // Detectar estacionariedad estricta de ruido de fondo (motor en ralentí / aire / estática) vs salto vocal.
    // Cualquier salto energético brusco (`relDiff >= 0.12`) o señal vocal clara (`>= 0.048`) resetea `steadyBlocks` a 0
    // en <40 ms para que el VAD jamás quede sordo después de varios segundos de motor diésel.
    const relDiff = Math.abs(rawRms - this.prevRawRms) / Math.max(0.0005, this.prevRawRms)
    this.prevRawRms = rawRms

    const isAboveFloorJump = rawRms > this.noiseFloorRms * 1.45 && rawRms >= CLEAR_SPEECH_RMS_FLOOR
    if (relDiff >= 0.12 || isAboveFloorJump) {
      this.steadyBlocks = 0
    } else if (rawRms > 0.002 && rawRms < CLEAR_SPEECH_RMS_FLOOR) {
      this.steadyBlocks = Math.min(25, this.steadyBlocks + 1)
    } else {
      this.steadyBlocks = Math.max(0, this.steadyBlocks - 2)
    }

    // Evaluar VAD ANTES de dejar que un ruido nuevo arrastre el piso hacia arriba
    const preExcess = Math.max(0, rawRms - this.noiseFloorRms * 1.15)
    const preThreshold = Math.max(0.0018, this.noiseFloorRms * 0.75)
    const likelySpeech = preExcess >= preThreshold && (isAboveFloorJump || this.steadyBlocks < 15)

    // Actualizar piso de ruido adaptativo (congelado durante voz activa y acotado a MAX_AMBIENT_FLOOR_RMS):
    if (rawRms < this.noiseFloorRms) {
      this.noiseFloorRms = this.noiseFloorRms * 0.8 + rawRms * 0.2
    } else if (this.steadyBlocks >= 15 && rawRms < CLEAR_SPEECH_RMS_FLOOR) {
      // Motor diésel o ruido de fondo estacionario sostenido (>= 600 ms) -> absorber rápido hacia el piso
      this.noiseFloorRms = this.noiseFloorRms * 0.82 + rawRms * 0.18
    } else if (!likelySpeech) {
      this.noiseFloorRms = this.noiseFloorRms * 0.996 + Math.min(rawRms, MAX_AMBIENT_FLOOR_RMS) * 0.004
    }
    this.noiseFloorRms = Math.max(0.0004, Math.min(MAX_AMBIENT_FLOOR_RMS, this.noiseFloorRms))

    const excessRawRms = Math.max(0, rawRms - this.noiseFloorRms * 1.15)
    const dynamicThreshold = Math.max(0.0018, this.noiseFloorRms * 0.75)
    const vadSpeech = excessRawRms >= dynamicThreshold && (isAboveFloorJump || this.steadyBlocks < 18)

    // Ganancia objetivo: solo amplifica cuando hay señal vocal; bajo motor estacionario regresa a 1.0x
    const instantPeakCap = peak > 0.001 ? 0.86 / peak : this.maxGain
    if (vadSpeech && rawRms >= 0.0015) {
      const desired = Math.max(1.0, Math.min(this.maxGain, this.targetRms / rawRms, instantPeakCap))
      const alpha = desired < this.currentGain ? 1.0 : 0.45
      this.currentGain = this.currentGain + (desired - this.currentGain) * alpha
    } else {
      const targetIdle = this.steadyBlocks >= 15 ? 1.0 : 1.25
      this.currentGain = this.currentGain + (targetIdle - this.currentGain) * 0.15
    }

    // Techo INSTANTÁNEO de seguridad por bloque (lookahead 40 ms): garantiza 0.0% de hard clipping
    const effectiveGain = Math.max(0.2, Math.min(this.currentGain, instantPeakCap))
    this.currentGain = Math.min(this.currentGain, instantPeakCap)

    let outPcm = pcm16
    if (Math.abs(effectiveGain - 1.0) > 0.03) {
      outPcm = Buffer.allocUnsafe(pcm16.length)
      for (let i = 0; i < samples; i++) {
        const scaled = (pcm16.readInt16LE(i * 2) / 32768) * effectiveGain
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
  private readonly leveler = new SoftLinearLeveler()
  private session: Session | null = null
  private active = false
  private muted = false
  private connEpoch = 0
  private lastSentAtMs = 0
  private lastInterim = ''
  private interimIdleTimer: ReturnType<typeof setTimeout> | null = null
  private postFlushFallbackTimer: ReturnType<typeof setTimeout> | null = null
  private unheardTurnTimer: ReturnType<typeof setTimeout> | null = null
  private lastPromotedFallback: { text: string; atMs: number } | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts = 0
  private lastSpeechAtMs = 0
  private speechBlocksInTurn = 0
  private speechOpen = false
  private flushScheduled = false

  constructor(private readonly opts: KoreNativeTranscriberOptions) {
    super()
    this.ai = new GoogleGenAI({
      apiKey: opts.apiKey,
      httpOptions: { apiVersion: 'v1beta' },
    })
  }

  public isActive(): boolean {
    return this.active && this.session !== null
  }

  public get isMuted(): boolean {
    return this.muted
  }

  /**
   * Indica si el cliente está hablando o tuvo actividad vocal/interim reciente (`withinMs`, default 2.5 s).
   * Evita que el aviso de silencio (`silenceNudgeTimer`) interrumpa y mutée el micrófono en medio del Turno 1 (#728).
   */
  public isSpeechActiveRecently(withinMs = 2_500): boolean {
    if (!this.active || this.muted) return false
    if (this.speechOpen) return true
    if (this.lastInterim.trim().length > 0) return true
    return this.lastSpeechAtMs > 0 && Date.now() - this.lastSpeechAtMs < withinMs
  }

  public setMuted(muted: boolean): void {
    const prevMuted = this.muted
    this.muted = muted
    if (muted && !prevMuted) {
      // SOLO enviar audioStreamEnd si realmente había un interim abierto; nunca reiniciar el VAD en silencio!
      const hadOpenInterim = this.lastInterim.trim().length > 0
      this.speechOpen = false
      this.speechBlocksInTurn = 0
      this.flushScheduled = false
      this.lastInterim = ''
      this.clearInterimTimer()
      this.clearPostFlushFallbackTimer()
      this.clearUnheardTurnTimer()
      if (hadOpenInterim && this.active && this.session) {
        try {
          this.session.sendRealtimeInput({ audioStreamEnd: true })
          this.lastSentAtMs = Date.now()
        } catch {
          // noop
        }
      }
    } else if (!muted && prevMuted) {
      this.leveler.resetOnUnmute()
    }
  }

  public async openForCar(): Promise<void> {
    await this.closeForCar()
    const myEpoch = ++this.connEpoch
    this.active = true
    this.muted = false
    this.leveler.reset()
    this.lastInterim = ''
    this.speechOpen = false
    this.speechBlocksInTurn = 0
    this.flushScheduled = false
    this.clearUnheardTurnTimer()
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
            if (this.muted) return
            const cleanedInterim = cleanTranscriptFragment(sc.interimInputTranscription.text)
            if (cleanedInterim) {
              this.lastInterim = cleanedInterim
              this.clearUnheardTurnTimer()
              this.emit('interim', this.lastInterim)
              this.armInterimIdleFlush(computeAdaptiveSilenceFlushMs(cleanedInterim, 1_150))
            }
          }

          if (sc.inputTranscription && typeof sc.inputTranscription.text === 'string') {
            const text = cleanTranscriptFragment(sc.inputTranscription.text)
            const lang = normalizeGeminiLangCode(sc.inputTranscription.languageCode)
            this.lastInterim = ''
            this.speechBlocksInTurn = 0
            this.flushScheduled = false
            this.clearInterimTimer()
            this.clearPostFlushFallbackTimer()
            this.clearUnheardTurnTimer()
            if (text) {
              const dup =
                this.lastPromotedFallback &&
                Date.now() - this.lastPromotedFallback.atMs < 2_500 &&
                this.lastPromotedFallback.text.toLowerCase() === text.toLowerCase()
              if (dup) {
                this.lastPromotedFallback = null
              } else {
                this.lastPromotedFallback = null
                this.emit('final', { text, lang, receivedAtMs: Date.now() })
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
    this.active = false
    this.clearInterimTimer()
    this.clearPostFlushFallbackTimer()
    this.clearUnheardTurnTimer()
    this.lastPromotedFallback = null
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.lastInterim = ''
    this.speechOpen = false
    this.speechBlocksInTurn = 0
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
  public pushPcm16(rawPcm16: Buffer, opts?: { silenceFlushMs?: number }): void {
    if (!this.active || !this.session) return
    const now = Date.now()
    const baseFlushMs = opts?.silenceFlushMs ?? 1_150
    const silenceFlushMs = computeAdaptiveSilenceFlushMs(this.lastInterim, baseFlushMs)

    if (this.muted) {
      // Oído Siempre Caliente v1.4.1: seguir enviando comfort noise -60 dB (±22 PCM16) cada bloque mientras Kora habla
      // para que el VAD en la nube jamás quede frío/dormido al abrir el micrófono (`6:57`/`6:58`/`#935`).
      if (this.opts.keepAliveWhileMuted !== false) {
        const comfort = createComfortNoisePcm16(rawPcm16.length >= 2 ? rawPcm16.length : 1280, COMFORT_NOISE_AMP_PCM16)
        try {
          this.session.sendRealtimeInput({
            audio: { data: comfort.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
          })
          this.lastSentAtMs = now
        } catch {
          // noop
        }
      }
      return
    }

    const leveled = this.leveler.process(rawPcm16)
    const ditheredPcm = addInaudibleDitherPcm16(leveled.pcm, COMFORT_NOISE_AMP_PCM16)
    try {
      this.session.sendRealtimeInput({
        audio: { data: ditheredPcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
      })
      this.lastSentAtMs = now
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      this.opts.onLog?.(`[Transcriber] sendRealtimeInput failed: ${msg}`)
      return
    }

    if (leveled.vadSpeech) {
      this.speechOpen = true
      this.speechBlocksInTurn += 1
      this.lastSpeechAtMs = now
      this.flushScheduled = false
      this.clearPostFlushFallbackTimer()
      this.clearUnheardTurnTimer()
    } else if (this.speechOpen && !this.flushScheduled && now - this.lastSpeechAtMs >= silenceFlushMs) {
      this.flushTurn()
    }
  }

  public flushTurn(): void {
    if (!this.active || !this.session) return
    const expectedEpoch = this.connEpoch
    const spokenBlocks = this.speechBlocksInTurn
    this.speechOpen = false
    this.speechBlocksInTurn = 0
    this.flushScheduled = true
    this.clearInterimTimer()
    this.clearPostFlushFallbackTimer()
    this.clearUnheardTurnTimer()
    try {
      this.session.sendRealtimeInput({ audioStreamEnd: true })
      this.lastSentAtMs = Date.now()
    } catch {
      // noop
    }
    // Rescate 7:21 PM: si Google solo emitió `interim` y no devuelve `final` tras `audioStreamEnd`,
    // promover `lastInterim` a `final` a los 750 ms para que Kora jamás quede muda.
    if (this.lastInterim.trim().length > 0) {
      this.postFlushFallbackTimer = setTimeout(() => {
        this.postFlushFallbackTimer = null
        if (expectedEpoch !== this.connEpoch || !this.active || this.muted) return
        const promoted = cleanTranscriptFragment(this.lastInterim)
        this.lastInterim = ''
        this.flushScheduled = false
        this.speechOpen = false
        this.clearInterimTimer()
        if (promoted) {
          this.lastPromotedFallback = { text: promoted, atMs: Date.now() }
          this.opts.onLog?.(`[Transcriber] Post-flush fallback promoted interim -> final: "${promoted}"`)
          this.emit('final', { text: promoted, lang: null, receivedAtMs: Date.now() })
        }
      }, 750)
    } else if (spokenBlocks >= 12) {
      // Rescate #1018 (v1.4.2): el cliente SÍ habló (>= 480 ms VAD real) pero Google devolvió 0 palabras -> pedir repetir en 1 ms!
      const durationMs = spokenBlocks * 40
      this.unheardTurnTimer = setTimeout(() => {
        this.unheardTurnTimer = null
        if (expectedEpoch !== this.connEpoch || !this.active || this.muted) return
        if (this.lastInterim.trim().length > 0 || this.speechOpen) return
        this.flushScheduled = false
        this.opts.onLog?.(`[Transcriber] Speech unheard after flush (${durationMs}ms active VAD, 0 words from ASR) -> emitting speech_unheard`)
        this.emit('speech_unheard', { durationMs, receivedAtMs: Date.now() })
      }, 1_500)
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
}
