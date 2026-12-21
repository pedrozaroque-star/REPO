/**
 * @module services/kore-native/engine/voice-synth
 * @description Motor de voz híbrido `Kore` v1.2 (una instancia aislada por carril) para `TEG-KoreNative`:
 *   1. **Clips instantáneos en RAM (`0 ms`)**: saludo bilingüe oficial (`officialGreetingWavPath` o Supabase Storage
 *      `order-ready-tts` `phone_v6/Kore/...`) + preguntas frecuentes cacheadas localmente como PCM16 24 kHz mono crudo.
 *   2. **Streaming TTS persistente (`~410 ms` TTFA)** vía WebSocket de `gemini-4-live` (voz `Kore`) para respuestas dinámicas.
 *
 * @businessRules
 * - **Aislamiento Dual-Lane y anti-stale session**: cada carril posee su propia instancia y todos los callbacks
 *   (`onmessage`/`onerror`/`onclose`) validan estrictamente `this.session === session` para que el cierre tardío
 *   de una sesión rotada jamás mate el turno activo de la nueva sesión.
 * - **Presupuesto de tiempo acotado (`<= 14 s < 18 s` watchdog)**: `ai.live.connect()` con timeout `8 s` y cancelación,
 *   rotación proactiva (`7 min / 8 turnos / 95 s / goAway`), y máximo 1 reintento acotado si no emitió audio.
 * - **Validación estricta de WAV y escritura atómica**: `parseWavToPcm24k` valida cabecera `RIFF`/`WAVE`, formato PCM
 *   lineal (`audioFormat === 1`), `16-bit`, tasa válida y límites de buffer; `prewarmMissingClips` exige `turnComplete`
 *   + duración mínima y escribe `.tmp -> rename` atómico.
 *
 * @dataFlow
 * - `KoreOrderBrain` (`replyText` / `clipKey`) -> `KoreVoiceSynth.speak()`
 *   -> chunks PCM16 24 kHz -> `AudioIoClient.sendPcmOut(lane, chunk)` -> WASAPI Behringer UFO202 -> `TEG-DT-RelayBridge`.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GoogleGenAI, Modality, type Session } from '@google/genai'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { KoreLaneNum, KoreLang } from './types'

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

export const TTS_SESSION_MAX_AGE_MS = 7 * 60 * 1000 // 7 minutos
export const TTS_SESSION_MAX_TURNS = 8
export const TTS_SESSION_MAX_IDLE_MS = 95_000
const TTS_CONNECT_TIMEOUT_MS = 8_000
const TTS_SPEAK_TOTAL_BUDGET_MS = 14_000 // Siempre menor al watchdog de 18 s en index.ts
const TTS_ATTEMPT_TIMEOUT_MS = 6_500
const MIN_VALID_CLIP_BYTES = 4_800 // >= 100 ms @ 24 kHz PCM16 mono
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
  supabaseClient?: SupabaseClient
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

/**
 * Valida estrictamente un archivo WAV PCM lineal 16-bit (`RIFF`/`WAVE`, `audioFormat === 1`, `bps === 16`,
 * `8000 <= rate <= 192000`) y devuelve PCM16 mono 24 kHz crudo (o Buffer vacío si es inválido/corrupto).
 */
export function parseWavToPcm24k(wavBuf: Buffer): Buffer {
  if (!wavBuf || wavBuf.length < 44) return Buffer.alloc(0)
  if (wavBuf.toString('ascii', 0, 4) !== 'RIFF' || wavBuf.toString('ascii', 8, 12) !== 'WAVE') {
    return Buffer.alloc(0)
  }

  let off = 12
  let foundFmt = false
  let foundData = false
  let audioFormat = 0
  let rate = 0
  let ch = 0
  let bps = 0
  let dataStart = 0
  let dataLen = 0

  while (off + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', off, off + 4)
    const sz = wavBuf.readUInt32LE(off + 4)
    const bodyStart = off + 8
    if (bodyStart > wavBuf.length) break

    if (id === 'fmt ') {
      if (sz < 16 || bodyStart + 16 > wavBuf.length) return Buffer.alloc(0)
      audioFormat = wavBuf.readUInt16LE(bodyStart)
      ch = wavBuf.readUInt16LE(bodyStart + 2)
      rate = wavBuf.readUInt32LE(bodyStart + 4)
      bps = wavBuf.readUInt16LE(bodyStart + 14)
      foundFmt = true
    } else if (id === 'data') {
      dataStart = bodyStart
      dataLen = Math.min(sz, Math.max(0, wavBuf.length - dataStart))
      foundData = true
      break
    }
    const advance = 8 + sz + (sz % 2)
    if (advance <= 0 || off + advance <= off) break
    off += advance
  }

  // Solo aceptar PCM lineal 16-bit válido dentro de rangos seguros
  if (!foundFmt || !foundData) return Buffer.alloc(0)
  if (audioFormat !== 1 || bps !== 16 || ch < 1 || ch > 8 || rate < 8000 || rate > 192000) {
    return Buffer.alloc(0)
  }

  const raw = wavBuf.subarray(dataStart, dataStart + dataLen)
  const frameBytes = 2 * ch
  const inFrames = Math.floor(raw.length / frameBytes)
  if (inFrames <= 0) return Buffer.alloc(0)
  if (rate === 24000 && ch === 1) return Buffer.from(raw.subarray(0, inFrames * 2))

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

function writeFileAtomic(targetPath: string, data: Buffer): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, data)
  fs.renameSync(tmpPath, targetPath)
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
  private turnResolve: ((completedNormally: boolean) => void) | null = null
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

    const candidateGreetingPaths = [
      this.opts.officialGreetingWavPath,
      path.join(this.opts.cacheDir, 'greeting-official.wav'),
    ].filter((p): p is string => Boolean(p && p.trim()))

    for (const wavPath of candidateGreetingPaths) {
      if (fs.existsSync(wavPath)) {
        try {
          const wav = fs.readFileSync(wavPath)
          const pcm = parseWavToPcm24k(wav)
          if (pcm.length >= MIN_VALID_CLIP_BYTES) {
            this.ramClips.set('greeting', pcm)
            this.opts.onLog?.(`${this.laneTag} Loaded official greeting WAV '${path.basename(wavPath)}' (${pcm.length} B PCM24k)`)
            break
          }
        } catch (e: unknown) {
          this.opts.onLog?.(`${this.laneTag} Official greeting WAV unreadable (${wavPath}): ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }

    for (const key of Object.keys(PREWARMED_CLIPS)) {
      if (this.ramClips.has(key)) continue
      const p = path.join(this.opts.cacheDir, `${key}.pcm24k`)
      if (fs.existsSync(p)) {
        const buf = fs.readFileSync(p)
        if (buf.length >= MIN_VALID_CLIP_BYTES) this.ramClips.set(key, buf)
      }
    }

    const missingKeys = Object.keys(PREWARMED_CLIPS).filter((k) => !this.ramClips.has(k))
    if (missingKeys.length > 0 && (this.opts.supabaseClient || (this.opts.supabaseUrl && this.opts.supabaseServiceKey))) {
      await this.hydrateMissingClipsFromStorage(missingKeys)
    }

    this.opts.onLog?.(`${this.laneTag} RAM fast-clips ready: ${this.ramClips.size}/${Object.keys(PREWARMED_CLIPS).length}`)
  }

  private async hydrateMissingClipsFromStorage(missingKeys: string[]): Promise<void> {
    try {
      const sb =
        this.opts.supabaseClient ??
        createClient(this.opts.supabaseUrl!, this.opts.supabaseServiceKey!, {
          auth: { persistSession: false, autoRefreshToken: false },
        })
      let downloaded = 0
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
            if (pcm.length >= MIN_VALID_CLIP_BYTES) {
              this.ramClips.set(key, pcm)
              try {
                writeFileAtomic(path.join(this.opts.cacheDir, `${key}.pcm24k`), pcm)
              } catch {
                // noop si disco solo-lectura
              }
              downloaded += 1
            }
          }
        } catch {
          // prewarmMissingClips generará el clip si no existe en Storage
        }
      }
      if (downloaded > 0) {
        this.opts.onLog?.(`${this.laneTag} Hydrated ${downloaded} approved clip(s) from Supabase Storage '${STORAGE_BUCKET}'`)
      }
    } catch (e: unknown) {
      this.opts.onLog?.(`${this.laneTag} Storage clip hydration skipped: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** Pre-sintetiza y persiste atómicamente (`.tmp -> rename`) solo clips verificados (`turnComplete && >= 100 ms`). */
  public async prewarmMissingClips(): Promise<void> {
    for (const [key, text] of Object.entries(PREWARMED_CLIPS)) {
      if (this.ramClips.has(key)) continue
      try {
        const { pcm, completedNormally } = await this.synthesizeToBuffer(text)
        if (completedNormally && pcm.length >= MIN_VALID_CLIP_BYTES) {
          writeFileAtomic(path.join(this.opts.cacheDir, `${key}.pcm24k`), pcm)
          this.ramClips.set(key, pcm)
          this.opts.onLog?.(`${this.laneTag} Cached clip '${key}' (${(pcm.length / 48000).toFixed(2)}s)`)
        } else {
          this.opts.onLog?.(`${this.laneTag} Prewarm '${key}' rejected (completed=${completedNormally}, bytes=${pcm.length})`)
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
      r(false)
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
   * Reproduce en `lane` respetando presupuesto total `<= 14 s < 18 s` watchdog.
   * Acepta `utteranceId` pre-generado desde `KoreLaneRunner` para eliminar ventanas de condición de carrera.
   */
  public async speak(
    lane: KoreLaneNum,
    text: string,
    opts?: { clipKey?: string; utteranceId?: string }
  ): Promise<SpeakResult> {
    const t0 = Date.now()
    const deadlineMs = t0 + TTS_SPEAK_TOTAL_BUDGET_MS
    const utteranceId = opts?.utteranceId || `utt-L${lane}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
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

    // Ruta streaming ~410 ms con presupuesto total <= 14 s y 1 reintento si muere antes del primer byte
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.activeCancelToken !== myToken) {
        return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: true, emittedAudio: false }
      }
      const remainingBudget = deadlineMs - Date.now()
      if (remainingBudget < 1_500) break

      try {
        await this.ensureLiveTtsSession(myToken, Math.min(TTS_CONNECT_TIMEOUT_MS, remainingBudget))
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

      const donePromise = new Promise<boolean>((resolve) => {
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

      const attemptWaitMs = Math.max(1_000, Math.min(TTS_ATTEMPT_TIMEOUT_MS, deadlineMs - Date.now()))
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | null = null
      await Promise.race([
        donePromise,
        new Promise<boolean>((r) => {
          timer = setTimeout(() => {
            timedOut = true
            this.opts.onLog?.(`${this.laneTag} Live TTS turn timeout (${attemptWaitMs}ms) -> rotating session`)
            this.closeSessionSilently()
            r(false)
          }, attemptWaitMs)
        }),
      ])
      if (timer) clearTimeout(timer)
      this.activeChunkSink = null
      this.turnResolve = null

      if (this.activeCancelToken !== myToken) {
        return { utteranceId, ttfaMs, fromCache: false, cancelled: true, emittedAudio }
      }

      if (!emittedAudio && attempt === 0 && Date.now() + 2_000 < deadlineMs) {
        this.opts.onLog?.(`${this.laneTag} TTS turn produced 0 audio bytes (timedOut=${timedOut}) -> retrying once on fresh session`)
        this.closeSessionSilently()
        continue
      }

      if (emittedAudio) {
        this.opts.onUtteranceEnd(lane, utteranceId)
      }

      if (this.shouldRotateSession()) {
        this.closeSessionSilently()
      }

      return { utteranceId, ttfaMs, fromCache: false, cancelled: false, emittedAudio }
    }

    return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: false, emittedAudio: false }
  }

  private async synthesizeToBuffer(text: string): Promise<{ pcm: Buffer; completedNormally: boolean }> {
    const token = this.activeCancelToken
    await this.ensureLiveTtsSession(token, TTS_CONNECT_TIMEOUT_MS)
    if (!this.session) return { pcm: Buffer.alloc(0), completedNormally: false }
    const chunks: Buffer[] = []
    this.chunkCaptureBuf = chunks
    this.activeChunkSink = null
    const donePromise = new Promise<boolean>((resolve) => {
      this.turnResolve = resolve
    })
    this.lastUsedAtMs = Date.now()
    this.sessionTurnCount += 1
    this.session.sendClientContent({
      turns: [{ role: 'user', parts: [{ text }] }],
      turnComplete: true,
    })
    let timer: ReturnType<typeof setTimeout> | null = null
    const completedNormally = await Promise.race([
      donePromise,
      new Promise<boolean>((r) => {
        timer = setTimeout(() => {
          this.closeSessionSilently()
          r(false)
        }, 10_000)
      }),
    ])
    if (timer) clearTimeout(timer)
    this.chunkCaptureBuf = null
    this.turnResolve = null
    if (!completedNormally || this.shouldRotateSession()) {
      this.closeSessionSilently()
    }
    return { pcm: Buffer.concat(chunks), completedNormally }
  }

  private async ensureLiveTtsSession(expectedToken: number, timeoutMs: number): Promise<void> {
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

    let createdSession: Session | null = null
    const connectPromise = this.ai.live.connect({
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
          // GUARDIA CRÍTICA ANTI-STALE: ignorar callbacks de sesiones ya cerradas/rotadas
          if (!createdSession || this.session !== createdSession) return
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
            r(true)
          }
        },
        onerror: (e) => {
          if (!createdSession || this.session !== createdSession) return
          this.opts.onLog?.(`${this.laneTag} Live TTS error: ${e?.message || e}`)
          this.session = null
          if (this.turnResolve) {
            const r = this.turnResolve
            this.turnResolve = null
            r(false)
          }
        },
        onclose: () => {
          if (!createdSession || this.session !== createdSession) return
          this.session = null
          if (this.turnResolve) {
            const r = this.turnResolve
            this.turnResolve = null
            r(false)
          }
        },
      },
    })

    let timer: ReturnType<typeof setTimeout> | null = null
    const session = await Promise.race([
      connectPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Live TTS connect timeout (${timeoutMs}ms)`)), Math.max(1_000, timeoutMs))
      }),
    ])
    if (timer) clearTimeout(timer)
    createdSession = session

    // Si durante la conexión se canceló el turno actual, cerrar inmediatamente sin colgar el socket
    if (this.activeCancelToken !== expectedToken) {
      try {
        session.close()
      } catch {
        // noop
      }
      return
    }

    this.session = session
    this.sessionCreatedAtMs = Date.now()
    this.lastUsedAtMs = this.sessionCreatedAtMs
    this.sessionTurnCount = 0
    this.goAwayRequested = false
  }
}
