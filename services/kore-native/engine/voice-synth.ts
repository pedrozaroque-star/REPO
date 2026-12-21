/**
 * @module services/kore-native/engine/voice-synth
 * @description Motor de voz híbrido `Kore` (una instancia aislada por carril) para `TEG-KoreNative v1.1`:
 *   1. **Clips instantáneos en RAM (`0 ms`)**: saludo bilingüe oficial (`officialGreetingWavPath` o Supabase Storage
 *      `order-ready-tts` `phone_v6/Kore/...`) + preguntas frecuentes cacheadas localmente como PCM16 24 kHz mono crudo.
 *   2. **Streaming TTS persistente (`~410 ms` TTFA)** vía WebSocket de `gemini-4-live` (voz `Kore`) para respuestas dinámicas
 *      (acuses con platillo y resumen final de confirmación).
 *
 * @businessRules
 * - **Aislamiento Dual-Lane**: cada carril (`lane=1` / `lane=2`) posee su propia instancia de `KoreVoiceSynth`,
 *   sesión WebSocket y `activeCancelToken`, eliminando cualquier cruce de audio o cancelación mutua entre Torre 1 y Torre 2.
 * - **Rotación proactiva 24/7**: rota la sesión `gemini-4-live` antes de acumular historial O(N²) o llegar al límite de
 *   sesión de Google (rotación por edad `>= 7 min`, `>= 8` turnos, inactividad `>= 95 s` o aviso `goAway` del servidor).
 * - **Recuperación sin silencio**: si el WebSocket cae antes de emitir el primer byte (`ttfaMs < 0` y no cancelado),
 *   reabre una sesión limpia y reintenta 1 vez automáticamente.
 * - **Cancelación instantánea (`cancelCurrent()`)** cuando la cajera presiona A1 Talk (`CTS=true`) o se va el carro.
 *
 * @dataFlow
 * - `KoreOrderBrain` (`replyText` / `clipKey`) -> `KoreVoiceSynth.speak()`
 *   -> chunks PCM16 24 kHz -> `AudioIoClient.sendPcmOut(lane, chunk)` -> WASAPI Behringer UFO202 -> `TEG-DT-RelayBridge`.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GoogleGenAI, Modality, type Session } from '@google/genai'
import { createClient } from '@supabase/supabase-js'
import type { KoreLaneNum, KoreLang } from './types'

export interface PrewarmedClipSpec {
  text: string
  lang: KoreLang
}

export const PREWARMED_CLIPS: Record<string, string> = {
  greeting: 'Welcome to Tacos Gavilan, ¿cómo te puedo ayudar?',
  ask_tier_es: '¿Lo prefiere Regular o Super?',
  ask_tier_en: 'Would you like that Regular or Super?',
  ask_meat_es: '¿De qué carne?',
  ask_meat_en: 'Which meat would you like?',
  ask_size_es: '¿La prefiere mediana o grande?',
  ask_size_en: 'Medium or Large?',
  ask_tortilla_es: '¿Con tortillas de maíz o de harina?',
  ask_tortilla_en: 'Corn or flour tortillas?',
  ask_placement_es: '¿En su platillo o aparte?',
  ask_placement_en: 'In your dish or on the side?',
  ask_salsa_es: '¿Salsa verde o salsa roja?',
  ask_salsa_en: 'Green or red salsa?',
}

const PREWARMED_CLIP_LANG: Record<string, KoreLang> = {
  greeting: 'es',
  ask_tier_es: 'es',
  ask_tier_en: 'en',
  ask_meat_es: 'es',
  ask_meat_en: 'en',
  ask_size_es: 'es',
  ask_size_en: 'en',
  ask_tortilla_es: 'es',
  ask_tortilla_en: 'en',
  ask_placement_es: 'es',
  ask_placement_en: 'en',
  ask_salsa_es: 'es',
  ask_salsa_en: 'en',
}

// Límites proactivos para evitar degradación O(N²) y cortes silenciosos de sesión en hora pico
export const TTS_SESSION_MAX_AGE_MS = 7 * 60 * 1000 // 7 minutos
export const TTS_SESSION_MAX_TURNS = 8
export const TTS_SESSION_MAX_IDLE_MS = 95_000
const TTS_TURN_TIMEOUT_MS = 12_000
const STORAGE_BUCKET = 'order-ready-tts'
const PHONE_CACHE_PREFIX = 'phone_kore38_v6'
const PHONE_STORAGE_DIR = 'phone_v6'

export interface KoreVoiceSynthOptions {
  apiKey: string
  cacheDir: string
  lane?: KoreLaneNum
  voiceName?: string
  officialGreetingWavPath?: string
  supabaseUrl?: string
  supabaseServiceKey?: string
  onAudioChunk: (lane: KoreLaneNum, pcm24k: Buffer) => void
  onUtteranceEnd: (lane: KoreLaneNum, utteranceId: string) => void
  onLog?: (msg: string) => void
}

export interface SpeakResult {
  utteranceId: string
  ttfaMs: number
  fromCache: boolean
  cancelled: boolean
  emittedAudio: boolean
}

/** Convierte un archivo WAV PCM (cualquier tasa/canales) a PCM16 mono 24 kHz crudo. */
export function parseWavToPcm24k(wavBuf: Buffer): Buffer {
  let off = 12
  let rate = 24000
  let ch = 1
  let bps = 16
  let dataStart = 44
  let dataLen = Math.max(0, wavBuf.length - 44)
  while (off + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', off, off + 4)
    const sz = wavBuf.readUInt32LE(off + 4)
    if (id === 'fmt ') {
      ch = Math.max(1, wavBuf.readUInt16LE(off + 10))
      rate = Math.max(8000, wavBuf.readUInt32LE(off + 12))
      bps = wavBuf.readUInt16LE(off + 22)
    } else if (id === 'data') {
      dataStart = off + 8
      dataLen = Math.min(sz, Math.max(0, wavBuf.length - dataStart))
      break
    }
    off += 8 + sz + (sz % 2)
  }
  const raw = wavBuf.subarray(dataStart, dataStart + dataLen)
  if (raw.length === 0) return Buffer.alloc(0)
  if (rate === 24000 && ch === 1 && bps === 16) return Buffer.from(raw)
  const frameBytes = Math.max(2, (bps / 8) * ch)
  const inFrames = Math.floor(raw.length / frameBytes)
  if (inFrames <= 0) return Buffer.alloc(0)
  const outFrames = Math.max(1, Math.floor((inFrames * 24000) / rate))
  const out = Buffer.allocUnsafe(outFrames * 2)
  for (let i = 0; i < outFrames; i++) {
    const pos = (i * rate) / 24000
    const idx0 = Math.min(inFrames - 1, Math.floor(pos))
    const idx1 = Math.min(inFrames - 1, idx0 + 1)
    const frac = pos - idx0
    const s0 = raw.readInt16LE(idx0 * frameBytes)
    const s1 = raw.readInt16LE(idx1 * frameBytes)
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac))), i * 2)
  }
  return out
}

function buildApprovedStoragePath(text: string, lang: KoreLang, voiceName: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  const hash = crypto
    .createHash('md5')
    .update(`${PHONE_CACHE_PREFIX}:${voiceName}:${lang}:${clean.toLowerCase()}`)
    .digest('hex')
  return `${PHONE_STORAGE_DIR}/${voiceName}/${lang}/${hash}.wav`
}

export class KoreVoiceSynth {
  private readonly ai: GoogleGenAI
  private readonly voiceName: string
  private readonly laneTag: string
  private readonly ramClips = new Map<string, Buffer>()
  private session: Session | null = null
  private sessionCreatedAtMs = 0
  private sessionTurnCount = 0
  private lastUsedAtMs = 0
  private goAwayRequested = false
  private activeLane: KoreLaneNum = 1
  private activeUtteranceId: string | null = null
  private activeCancelToken = 0
  private turnResolve: (() => void) | null = null
  private chunkCaptureBuf: Buffer[] | null = null
  private activeChunkSink: ((lane: KoreLaneNum, pcm: Buffer) => void) | null = null

  constructor(private readonly opts: KoreVoiceSynthOptions) {
    this.ai = new GoogleGenAI({
      apiKey: opts.apiKey,
      httpOptions: { apiVersion: 'v1beta' },
    })
    this.voiceName = opts.voiceName || 'Kore'
    this.activeLane = opts.lane ?? 1
    this.laneTag = opts.lane ? `[VoiceSynth L${opts.lane}]` : '[VoiceSynth]'
  }

  /** Expuesto para auditoría/diagnóstico de rotación 24/7. */
  public getSessionStats(): {
    connected: boolean
    ageMs: number
    turnCount: number
    goAwayRequested: boolean
    cachedClips: number
  } {
    return {
      connected: this.session !== null,
      ageMs: this.session ? Math.max(0, Date.now() - this.sessionCreatedAtMs) : 0,
      turnCount: this.sessionTurnCount,
      goAwayRequested: this.goAwayRequested,
      cachedClips: this.ramClips.size,
    }
  }

  /** Evalúa si la sesión actual debe rotarse antes de iniciar el siguiente turno. */
  public shouldRotateSession(nowMs = Date.now()): boolean {
    if (!this.session) return false
    if (this.goAwayRequested) return true
    if (this.sessionTurnCount >= TTS_SESSION_MAX_TURNS) return true
    if (nowMs - this.sessionCreatedAtMs >= TTS_SESSION_MAX_AGE_MS) return true
    if (nowMs - this.lastUsedAtMs >= TTS_SESSION_MAX_IDLE_MS) return true
    return false
  }

  public async init(): Promise<void> {
    fs.mkdirSync(this.opts.cacheDir, { recursive: true })

    // 1. Cargar saludo oficial WAV aprobado si existe en disco (ruta explícita o default en cacheDir)
    const candidateGreetingPaths = [
      this.opts.officialGreetingWavPath,
      path.join(this.opts.cacheDir, 'greeting-official.wav'),
    ].filter((p): p is string => Boolean(p && p.trim()))

    for (const wavPath of candidateGreetingPaths) {
      if (fs.existsSync(wavPath)) {
        try {
          const wav = fs.readFileSync(wavPath)
          const pcm = parseWavToPcm24k(wav)
          if (pcm.length > 0) {
            this.ramClips.set('greeting', pcm)
            this.opts.onLog?.(`${this.laneTag} Loaded official greeting WAV '${path.basename(wavPath)}' (${pcm.length} B PCM24k)`)
            break
          }
        } catch (e: unknown) {
          this.opts.onLog?.(`${this.laneTag} Official greeting WAV unreadable (${wavPath}): ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }

    // 2. Cargar clips PCM24k ya cacheados en disco local
    for (const key of Object.keys(PREWARMED_CLIPS)) {
      if (this.ramClips.has(key)) continue
      const p = path.join(this.opts.cacheDir, `${key}.pcm24k`)
      if (fs.existsSync(p)) {
        const buf = fs.readFileSync(p)
        if (buf.length > 0) this.ramClips.set(key, buf)
      }
    }

    // 3. Hidratar clips faltantes desde Supabase Storage (`order-ready-tts` aprobados, 0 RPD de Gemini, secuencial)
    const missingKeys = Object.keys(PREWARMED_CLIPS).filter((k) => !this.ramClips.has(k))
    if (missingKeys.length > 0 && this.opts.supabaseUrl && this.opts.supabaseServiceKey) {
      await this.hydrateMissingClipsFromStorage(missingKeys)
    }

    this.opts.onLog?.(`${this.laneTag} RAM fast-clips ready: ${this.ramClips.size}/${Object.keys(PREWARMED_CLIPS).length}`)
  }

  private async hydrateMissingClipsFromStorage(missingKeys: string[]): Promise<void> {
    try {
      const sb = createClient(this.opts.supabaseUrl!, this.opts.supabaseServiceKey!, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
      let downloaded = 0
      // Secuencial (protección ci_small, cero fan-out paralelo)
      for (const key of missingKeys) {
        const text = PREWARMED_CLIPS[key]
        const lang: KoreLang = PREWARMED_CLIP_LANG[key] || 'es'
        const storagePath = buildApprovedStoragePath(text, lang, this.voiceName)
        try {
          const dl = await Promise.race([
            sb.storage.from(STORAGE_BUCKET).download(storagePath),
            new Promise<{ data: null; error: { message: string } }>((resolve) =>
              setTimeout(() => resolve({ data: null, error: { message: 'storage_timeout' } }), 4_000)
            ),
          ])
          if (!dl.error && dl.data) {
            const wavBuf = Buffer.from(await dl.data.arrayBuffer())
            const pcm = parseWavToPcm24k(wavBuf)
            if (pcm.length > 0) {
              this.ramClips.set(key, pcm)
              try {
                fs.writeFileSync(path.join(this.opts.cacheDir, `${key}.pcm24k`), pcm)
              } catch {
                // noop si disco solo-lectura
              }
              downloaded += 1
            }
          }
        } catch {
          // Si no existe en Storage, prewarmMissingClips lo sintetizará después
        }
      }
      if (downloaded > 0) {
        this.opts.onLog?.(`${this.laneTag} Hydrated ${downloaded} approved clip(s) from Supabase Storage '${STORAGE_BUCKET}'`)
      }
    } catch (e: unknown) {
      this.opts.onLog?.(`${this.laneTag} Storage clip hydration skipped: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** Pre-sintetiza y guarda en disco los clips faltantes (se ejecuta una sola vez en arranque). */
  public async prewarmMissingClips(): Promise<void> {
    for (const [key, text] of Object.entries(PREWARMED_CLIPS)) {
      if (this.ramClips.has(key)) continue
      try {
        const pcm = await this.synthesizeToBuffer(text)
        if (pcm.length > 0) {
          fs.writeFileSync(path.join(this.opts.cacheDir, `${key}.pcm24k`), pcm)
          this.ramClips.set(key, pcm)
          this.opts.onLog?.(`${this.laneTag} Cached clip '${key}' (${(pcm.length / 48000).toFixed(2)}s)`)
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        this.opts.onLog?.(`${this.laneTag} Prewarm '${key}' skipped: ${msg}`)
      }
    }
  }

  public cancelCurrent(): void {
    this.activeCancelToken++
    this.activeUtteranceId = null
    this.activeChunkSink = null
    if (this.turnResolve) {
      const r = this.turnResolve
      this.turnResolve = null
      r()
    }
  }

  private closeSessionSilently(): void {
    const s = this.session
    this.session = null
    this.sessionCreatedAtMs = 0
    this.sessionTurnCount = 0
    this.goAwayRequested = false
    if (s) {
      try {
        s.close()
      } catch {
        // noop
      }
    }
  }

  public async close(): Promise<void> {
    this.cancelCurrent()
    this.closeSessionSilently()
  }

  /**
   * Reproduce en `lane` (1=Torre 1 L, 2=Torre 2 R).
   * Si existe `clipKey` en RAM -> `0 ms` de latencia; si no -> streaming por `gemini-4-live` (`~410 ms` TTFA).
   * Incluye rotación proactiva (7 min / 8 turnos / goAway) y 1 reintento automático si el socket muere antes del primer byte.
   */
  public async speak(
    lane: KoreLaneNum,
    text: string,
    opts?: { clipKey?: string }
  ): Promise<SpeakResult> {
    const t0 = Date.now()
    const utteranceId = `utt-L${lane}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const myToken = ++this.activeCancelToken
    this.activeLane = lane
    this.activeUtteranceId = utteranceId

    const cleanText = String(text || '').trim()
    if (!cleanText && !(opts?.clipKey && this.ramClips.has(opts.clipKey))) {
      return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: false, emittedAudio: false }
    }

    // Ruta 0 ms: Clip en RAM
    if (opts?.clipKey && this.ramClips.has(opts.clipKey)) {
      const buf = this.ramClips.get(opts.clipKey)!
      const CHUNK = 4800 // 100 ms @ 24 kHz PCM16
      let emitted = false
      for (let off = 0; off < buf.length; off += CHUNK) {
        if (this.activeCancelToken !== myToken) {
          return { utteranceId, ttfaMs: 0, fromCache: true, cancelled: true, emittedAudio: emitted }
        }
        this.opts.onAudioChunk(lane, buf.subarray(off, Math.min(buf.length, off + CHUNK)))
        emitted = true
      }
      if (this.activeCancelToken === myToken && emitted) {
        this.opts.onUtteranceEnd(lane, utteranceId)
      }
      return {
        utteranceId,
        ttfaMs: Date.now() - t0,
        fromCache: true,
        cancelled: this.activeCancelToken !== myToken,
        emittedAudio: emitted,
      }
    }

    // Ruta streaming ~410 ms: gemini-4-live WebSocket persistente con hasta 1 reintento si muere antes de emitir audio
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.activeCancelToken !== myToken) {
        return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: true, emittedAudio: false }
      }

      try {
        await this.ensureLiveTtsSession()
      } catch (e: unknown) {
        this.opts.onLog?.(`${this.laneTag} Failed opening Live TTS (attempt ${attempt + 1}): ${e instanceof Error ? e.message : String(e)}`)
        this.closeSessionSilently()
        if (attempt === 0) continue
        return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: false, emittedAudio: false }
      }

      if (!this.session || this.activeCancelToken !== myToken) {
        return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: this.activeCancelToken !== myToken, emittedAudio: false }
      }

      let ttfaMs = -1
      let emittedAudio = false
      const origOnChunk = this.opts.onAudioChunk
      const wrappedChunk = (ln: KoreLaneNum, pcm: Buffer) => {
        if (this.activeCancelToken !== myToken) return
        if (ttfaMs < 0) ttfaMs = Date.now() - t0
        emittedAudio = true
        origOnChunk(ln, pcm)
      }

      this.chunkCaptureBuf = null
      this.activeChunkSink = wrappedChunk

      const donePromise = new Promise<void>((resolve) => {
        this.turnResolve = resolve
      })

      this.lastUsedAtMs = Date.now()
      this.sessionTurnCount += 1

      try {
        this.session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: cleanText }] }],
          turnComplete: true,
        })
      } catch (e: unknown) {
        this.opts.onLog?.(`${this.laneTag} sendClientContent failed (attempt ${attempt + 1}): ${e instanceof Error ? e.message : String(e)}`)
        this.activeChunkSink = null
        this.turnResolve = null
        this.closeSessionSilently()
        if (attempt === 0) continue
        return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: false, emittedAudio: false }
      }

      let timer: ReturnType<typeof setTimeout> | null = null
      await Promise.race([
        donePromise,
        new Promise<void>((r) => {
          timer = setTimeout(() => {
            this.opts.onLog?.(`${this.laneTag} Live TTS turn timeout (${TTS_TURN_TIMEOUT_MS}ms) -> rotating session`)
            this.closeSessionSilently()
            r()
          }, TTS_TURN_TIMEOUT_MS)
        }),
      ])
      if (timer) clearTimeout(timer)
      this.activeChunkSink = null
      this.turnResolve = null

      if (this.activeCancelToken !== myToken) {
        return { utteranceId, ttfaMs, fromCache: false, cancelled: true, emittedAudio }
      }

      // Si el WebSocket cerró inesperadamente ANTES de emitir un solo byte, reintentar 1 vez en sesión nueva
      if (!emittedAudio && attempt === 0) {
        this.opts.onLog?.(`${this.laneTag} TTS turn produced 0 audio bytes (socket dropped?) -> retrying once on fresh session`)
        this.closeSessionSilently()
        continue
      }

      if (emittedAudio) {
        this.opts.onUtteranceEnd(lane, utteranceId)
      }

      // Si Google envió `goAway` o alcanzamos límite de turnos, cerrar limpiamente post-turno para que el siguiente sea fresco
      if (this.shouldRotateSession()) {
        this.closeSessionSilently()
      }

      return { utteranceId, ttfaMs, fromCache: false, cancelled: false, emittedAudio }
    }

    return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: false, emittedAudio: false }
  }

  private async synthesizeToBuffer(text: string): Promise<Buffer> {
    await this.ensureLiveTtsSession()
    if (!this.session) return Buffer.alloc(0)
    const chunks: Buffer[] = []
    this.chunkCaptureBuf = chunks
    this.activeChunkSink = null
    const donePromise = new Promise<void>((resolve) => {
      this.turnResolve = resolve
    })
    this.lastUsedAtMs = Date.now()
    this.sessionTurnCount += 1
    this.session.sendClientContent({
      turns: [{ role: 'user', parts: [{ text }] }],
      turnComplete: true,
    })
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      donePromise,
      new Promise<void>((r) => {
        timer = setTimeout(r, 10_000)
      }),
    ])
    if (timer) clearTimeout(timer)
    this.chunkCaptureBuf = null
    this.turnResolve = null
    if (this.shouldRotateSession()) this.closeSessionSilently()
    return Buffer.concat(chunks)
  }

  private async ensureLiveTtsSession(): Promise<void> {
    if (this.session && this.shouldRotateSession()) {
      const reason = this.goAwayRequested
        ? 'goAway'
        : this.sessionTurnCount >= TTS_SESSION_MAX_TURNS
          ? `turns=${this.sessionTurnCount}`
          : Date.now() - this.sessionCreatedAtMs >= TTS_SESSION_MAX_AGE_MS
            ? `age=${Math.round((Date.now() - this.sessionCreatedAtMs) / 1000)}s`
            : `idle=${Math.round((Date.now() - this.lastUsedAtMs) / 1000)}s`
      this.opts.onLog?.(`${this.laneTag} Rotating Live TTS session proactively (${reason})`)
      this.closeSessionSilently()
    }
    if (this.session) return

    const session = await this.ai.live.connect({
      model: 'gemini-4-live',
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voiceName } },
        },
        systemInstruction: {
          parts: [
            {
              text: 'You are a pure verbatim TTS voice synthesizer for Tacos Gavilan Drive-Thru. Speak ONLY the exact text given in each turn, word for word, in a warm, calm, steady Los Angeles cashier voice. Never add words, never answer questions, never comment.',
            },
          ],
        },
      },
      callbacks: {
        onmessage: (msg) => {
          // Detectar aviso `goAway` de Google para rotar limpiamente después del turno en curso
          if ((msg as { goAway?: unknown })?.goAway) {
            this.goAwayRequested = true
            this.opts.onLog?.(`${this.laneTag} Received server goAway -> scheduled clean session rotation`)
          }
          const sc = msg?.serverContent
          if (!sc) return
          if (sc.modelTurn?.parts) {
            for (const part of sc.modelTurn.parts) {
              if (part.inlineData?.data) {
                const pcm = Buffer.from(part.inlineData.data, 'base64')
                if (this.chunkCaptureBuf) {
                  this.chunkCaptureBuf.push(pcm)
                } else if (this.activeChunkSink) {
                  this.activeChunkSink(this.activeLane, pcm)
                }
              }
            }
          }
          if (sc.turnComplete && this.turnResolve) {
            const r = this.turnResolve
            this.turnResolve = null
            r()
          }
        },
        onerror: (e) => {
          this.opts.onLog?.(`${this.laneTag} Live TTS error: ${e?.message || e}`)
          if (this.session === session) this.session = null
          if (this.turnResolve) {
            const r = this.turnResolve
            this.turnResolve = null
            r()
          }
        },
        onclose: () => {
          if (this.session === session) this.session = null
          if (this.turnResolve) {
            const r = this.turnResolve
            this.turnResolve = null
            r()
          }
        },
      },
    })

    this.session = session
    this.sessionCreatedAtMs = Date.now()
    this.lastUsedAtMs = this.sessionCreatedAtMs
    this.sessionTurnCount = 0
    this.goAwayRequested = false
  }
}
