/**
 * @module services/kore-native/engine/transcriber
 * @description Cliente de transcripción streaming en tiempo real sobre `gemini-transcribe-live-1`
 *   (WebSocket `v1beta`) con vocabulario prioritario de Tacos Gavilan (`customVocabulary` <= 100 términos).
 *
 * @businessRules
 * - Solo mantiene la conexión WebSocket abierta mientras un auto está presente (`openForCar()` / `closeForCar()`).
 * - `SoftLinearLeveler` v1.1 usa **piso de ruido adaptativo** (absorbe motores diésel/música constante sin trabar
 *   el VAD), **amplificación lineal suave** para voces lejanas de pasajero y **techo instantáneo anti-clipping**
 *   (`0%` de muestras recortadas incluso ante picos súbitos).
 * - Hybrid VAD combina detección adaptativa de voz sobre piso + **temporizador de inactividad sobre `interim`**
 *   (`850 ms`) para cerrar el turno con fiabilidad incluso en tráfico pesado.
 * - Auto-reconexión segura si el WebSocket cae a mitad de un carro sin tirar `ERR_UNHANDLED_ERROR`.
 *
 * @dataFlow
 * - `AudioIoClient` (PCM16 16 kHz mono 40 ms) -> `KoreNativeTranscriber.pushPcm16()`
 *   -> WebSocket `gemini-transcribe-live-1` -> eventos `interim` y `final` (`{ text, lang }`).
 */

import { EventEmitter } from 'node:events'
import { AudioTranscriptionConfigMode, GoogleGenAI, Modality, type Session } from '@google/genai'
import type { KoreLang } from './types'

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

/**
 * Nivelador lineal suave con piso de ruido adaptativo y limitador instantáneo de pico (0% hard clipping):
 * - Si entra ruido estacionario constante (ej. motor diésel `amp=0.03` durante >= 600 ms), el piso adaptativo
 *   lo absorbe, frena la ganancia hacia `1.0x` y marca `vadSpeech=false` (`rms < 0.011`).
 * - Si entra voz suave de pasajero (`amp=0.01` sobre piso silencioso), eleva hasta `6.0x` y marca `vadSpeech=true`.
 * - Ante cualquier pico súbito (`amp=0.70`), clampa la ganancia del bloque al instante con `0.86 / peak` (cero clipping).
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

    // Detectar envolvente estacionaria (motor diésel / aire / estática constante: variación < 12% entre bloques de 40 ms)
    const relDiff = Math.abs(rawRms - this.prevRawRms) / Math.max(0.0005, this.prevRawRms)
    this.prevRawRms = rawRms
    if (relDiff < 0.12 && rawRms > 0.002 && rawRms < 0.15) {
      this.steadyBlocks = Math.min(100, this.steadyBlocks + 1)
    } else {
      this.steadyBlocks = Math.max(0, this.steadyBlocks - 2)
    }

    // Actualizar piso de ruido adaptativo:
    // - Baja rápido si el ambiente se vuelve más silencioso.
    // - Sube hacia el ruido de motor solo cuando el nivel es estacionario sostenido (>= 15 bloques = 600 ms).
    if (rawRms < this.noiseFloorRms) {
      this.noiseFloorRms = this.noiseFloorRms * 0.8 + rawRms * 0.2
    } else if (this.steadyBlocks >= 15) {
      this.noiseFloorRms = this.noiseFloorRms * 0.82 + rawRms * 0.18
    } else {
      // Deriva ultra lenta para jamás tragarse voz humana modulada
      this.noiseFloorRms = this.noiseFloorRms * 0.995 + Math.min(rawRms, this.noiseFloorRms * 1.5) * 0.005
    }
    this.noiseFloorRms = Math.max(0.0004, Math.min(0.12, this.noiseFloorRms))

    const excessRawRms = Math.max(0, rawRms - this.noiseFloorRms * 1.15)
    const dynamicThreshold = Math.max(0.0035, this.noiseFloorRms * 0.9)
    const vadSpeech = excessRawRms >= dynamicThreshold && this.steadyBlocks < 18

    // Ganancia objetivo: solo amplifica cuando hay señal vocal; bajo motor estacionario regresa a 1.0x
    const instantPeakCap = peak > 0.001 ? 0.86 / peak : this.maxGain
    if (vadSpeech && rawRms >= 0.002) {
      const desired = Math.max(1.0, Math.min(this.maxGain, this.targetRms / rawRms, instantPeakCap))
      // Subida ágil para no perder la primera sílaba de voces suaves, bajada instantánea para picos
      const alpha = desired < this.currentGain ? 1.0 : 0.45
      this.currentGain = this.currentGain + (desired - this.currentGain) * alpha
    } else {
      // Ruido estacionario o silencio -> bajar suavemente hacia 1.0x (jamás amplificar motor diésel a 6x)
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
        // Soft-knee protector por encima de 0.92 para cero clipping digital duro
        const limited =
          Math.abs(scaled) <= 0.92
            ? scaled
            : Math.sign(scaled) * (0.92 + 0.07 * Math.tanh((Math.abs(scaled) - 0.92) / 0.08))
        outPcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(limited * 32767))), i * 2)
      }
    }

    // RMS útil sobre piso (escalado con la ganancia efectiva): < 0.011 en motor estacionario, >= 0.011 en voz suave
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

export class KoreNativeTranscriber extends EventEmitter {
  private readonly ai: GoogleGenAI
  private readonly leveler = new SoftLinearLeveler()
  private session: Session | null = null
  private active = false
  private muted = false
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

  public setMuted(muted: boolean): void {
    this.muted = muted
    if (muted) {
      this.speechOpen = false
      this.clearInterimTimer()
    }
  }

  public async openForCar(): Promise<void> {
    await this.closeForCar()
    this.active = true
    this.muted = false
    this.leveler.reset()
    this.lastInterim = ''
    this.speechOpen = false
    this.flushScheduled = false
    this.reconnectAttempts = 0
    await this.connectWebSocket()
  }

  private async connectWebSocket(): Promise<void> {
    if (!this.active) return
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
          this.reconnectAttempts = 0
          this.opts.onLog?.('[Transcriber] Connected to gemini-transcribe-live-1 (es-US/en-US + customVocab)')
        },
        onmessage: (msg) => {
          if (!this.active) return
          const sc = msg?.serverContent
          if (!sc) return

          if (sc.interimInputTranscription?.text) {
            this.lastInterim = sc.interimInputTranscription.text
            this.emit('interim', this.lastInterim)
            // Respaldo Hybrid VAD: si llegan interims y pasan 900 ms sin cambios, flushear turno incluso con ruido de fondo
            this.armInterimIdleFlush(900)
          }

          if (sc.inputTranscription && typeof sc.inputTranscription.text === 'string') {
            const text = sc.inputTranscription.text.trim()
            const lang = normalizeGeminiLangCode(sc.inputTranscription.languageCode)
            this.lastInterim = ''
            this.flushScheduled = false
            this.clearInterimTimer()
            if (text && text !== '.' && text.length > 0) {
              this.emit('final', { text, lang, receivedAtMs: Date.now() })
            }
          }
        },
        onerror: (err) => {
          const msg = err?.message || String(err)
          this.opts.onLog?.(`[Transcriber] WS error: ${msg}`)
          if (this.listenerCount('error') > 0) {
            this.emit('error', msg)
          }
        },
        onclose: (ev) => {
          this.opts.onLog?.(`[Transcriber] WS closed (code=${ev?.code ?? '?'} reason=${ev?.reason ?? ''})`)
          if (this.session === session) this.session = null
          // Si el carro sigue activo, reconectar automáticamente con backoff (máx 4 intentos)
          if (this.active && this.reconnectAttempts < 4) {
            const delayMs = Math.min(4000, 600 * Math.pow(2, this.reconnectAttempts++))
            this.opts.onLog?.(`[Transcriber] Reconnecting mid-car in ${delayMs}ms (attempt ${this.reconnectAttempts}/4)...`)
            this.reconnectTimer = setTimeout(() => {
              void this.connectWebSocket().catch((e: unknown) => {
                this.opts.onLog?.(`[Transcriber] Reconnect failed: ${e instanceof Error ? e.message : String(e)}`)
              })
            }, delayMs)
          }
        },
      },
    })

    if (!this.active) {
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
    const silenceFlushMs = opts?.silenceFlushMs ?? 900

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
    this.interimIdleTimer = setTimeout(() => {
      if (this.active && !this.muted && this.lastInterim.trim() && !this.flushScheduled) {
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
