/**
 * @module services/kore-native/engine/transcriber
 * @description Cliente de transcripción streaming en tiempo real v1.4 sobre `gemini-transcribe-live-1`
 *   (WebSocket `v1beta`) con vocabulario prioritario de Tacos Gavilan (`customVocabulary` <= 100 términos)
 *   y detección de habla activa reciente (`isSpeechActiveRecently`) para proteger el Turno 1 frente al nudge.
 *
 * @businessRules
 * - Solo mantiene la conexión WebSocket abierta mientras un auto está presente (`openForCar()` / `closeForCar()`).
 * - `SoftLinearLeveler` v1.2:
 *   1) Piso de ruido adaptativo acotado (`<= 0.042`) que absorbe motores diésel/estática estacionaria sin trabar
 *      el cierre de turno ni amplificar ruido (`gain -> 1.0x`), pero **jamás absorbe voz humana** que sobresale
 *      sobre el motor (`reset` inmediato de `steadyBlocks` al subir `> 1.45×` el piso o al variar la envolvente).
 *   2) Amplificación lineal suave para voces lejanas de pasajero (`amp=0.01`).
 *   3) Limitador instantáneo de pico por bloque + rodilla suave *soft-knee* (`0.0%` hard clipping ante `amp=0.70`).
 * - Aislamiento estricto por `connEpoch` en `connectWebSocket`/`onmessage`/`onclose`/`reconnectTimer`: cero
 *   cruces entre carros *bumper-to-bumper* y encadenamiento fiable de los 4 reintentos de reconexión mid-car.
 * - `setMuted(true)` envía `audioStreamEnd: true` si había habla/interim abierto y limpia `lastInterim`.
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
  private readonly maxGain = 6.0

  public reset(): void {
    this.currentGain = 1.0
    this.noiseFloorRms = 0.0012
    this.prevRawRms = 0.0012
    this.steadyBlocks = 0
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
    const preThreshold = Math.max(0.0035, this.noiseFloorRms * 0.75)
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
    const dynamicThreshold = Math.max(0.0035, this.noiseFloorRms * 0.75)
    const vadSpeech = excessRawRms >= dynamicThreshold && (isAboveFloorJump || this.steadyBlocks < 18)

    // Ganancia objetivo: solo amplifica cuando hay señal vocal; bajo motor estacionario regresa a 1.0x
    const instantPeakCap = peak > 0.001 ? 0.86 / peak : this.maxGain
    if (vadSpeech && rawRms >= 0.002) {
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
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts = 0
  private lastSpeechAtMs = 0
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
      const hadOpenAudio = this.speechOpen || this.lastInterim.trim().length > 0
      this.speechOpen = false
      this.flushScheduled = false
      this.lastInterim = ''
      this.clearInterimTimer()
      if (hadOpenAudio && this.active && this.session) {
        try {
          this.session.sendRealtimeInput({ audioStreamEnd: true })
          this.lastSentAtMs = Date.now()
        } catch {
          // noop
        }
      }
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
    this.flushScheduled = false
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
          if (createdSession && this.session !== createdSession) return
          const sc = msg?.serverContent
          if (!sc) return

          if (sc.interimInputTranscription?.text) {
            if (this.muted) return
            const cleanedInterim = cleanTranscriptFragment(sc.interimInputTranscription.text)
            if (cleanedInterim) {
              this.lastInterim = cleanedInterim
              this.emit('interim', this.lastInterim)
              this.armInterimIdleFlush(computeAdaptiveSilenceFlushMs(cleanedInterim, 1_150))
            }
          }

          if (sc.inputTranscription && typeof sc.inputTranscription.text === 'string') {
            const text = cleanTranscriptFragment(sc.inputTranscription.text)
            const lang = normalizeGeminiLangCode(sc.inputTranscription.languageCode)
            this.lastInterim = ''
            this.flushScheduled = false
            this.clearInterimTimer()
            if (text) {
              this.emit('final', { text, lang, receivedAtMs: Date.now() })
            }
          }
        },
        onerror: (err) => {
          if (expectedEpoch !== this.connEpoch) return
          const msg = err?.message || String(err)
          this.opts.onLog?.(`[Transcriber] WS error: ${msg}`)
          if (this.listenerCount('error') > 0) {
            this.emit('error', msg)
          }
        },
        onclose: (ev) => {
          if (expectedEpoch !== this.connEpoch) return
          this.opts.onLog?.(`[Transcriber] WS closed (code=${ev?.code ?? '?'} reason=${ev?.reason ?? ''})`)
          if (createdSession && this.session === createdSession) this.session = null
          this.scheduleReconnect(expectedEpoch)
        },
      },
    })

    createdSession = session
    if (!this.active || expectedEpoch !== this.connEpoch) {
      try {
        session.close()
      } catch {
        // noop
      }
      return
    }
    this.session = session
    this.lastSentAtMs = Date.now()
  }

  public async closeForCar(): Promise<void> {
    this.connEpoch++
    this.active = false
    this.clearInterimTimer()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.lastInterim = ''
    this.speechOpen = false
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
      if (this.opts.keepAliveWhileMuted !== false && now - this.lastSentAtMs > 25_000) {
        const silent = Buffer.alloc(1280)
        try {
          this.session.sendRealtimeInput({
            audio: { data: silent.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
          })
          this.lastSentAtMs = now
        } catch {
          // noop
        }
      }
      return
    }

    const leveled = this.leveler.process(rawPcm16)
    try {
      this.session.sendRealtimeInput({
        audio: { data: leveled.pcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
      })
      this.lastSentAtMs = now
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      this.opts.onLog?.(`[Transcriber] sendRealtimeInput failed: ${msg}`)
      return
    }

    if (leveled.vadSpeech) {
      this.speechOpen = true
      this.lastSpeechAtMs = now
      this.flushScheduled = false
    } else if (this.speechOpen && !this.flushScheduled && now - this.lastSpeechAtMs >= silenceFlushMs) {
      this.flushTurn()
    }
  }

  public flushTurn(): void {
    if (!this.active || !this.session) return
    this.speechOpen = false
    this.flushScheduled = true
    this.clearInterimTimer()
    try {
      this.session.sendRealtimeInput({ audioStreamEnd: true })
      this.lastSentAtMs = Date.now()
    } catch {
      // noop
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
}
