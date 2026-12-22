/**
 * @module services/kore-native/engine/voice-synth
 * @description Motor de voz híbrido 100% verbatim `Kore` v1.4 (una instancia aislada por carril) para `TEG-KoreNative`:
 *   1. **Clips instantáneos en RAM y NVMe (`0 ms`)**: saludo bilingüe oficial (`officialGreetingWavPath` o Supabase Storage
 *      `order-ready-tts` `phone_v6/Kore/...`), preguntas frecuentes pre-sintetizadas (`kore38b_*.pcm24k`) y caché
 *      dinámica LRU persistente en disco (`kore38b_dyn_<md5>.pcm24k`, máx. `120` clips) de respuestas repetidas.
 *   2. **Streaming TTS dedicado 100% verbatim (`~650–850 ms` TTFA)** vía HTTPS SSE (`:streamGenerateContent?alt=sse`)
 *      sobre **`gemini-3.8-flash-tts`** (primario, voz femenina `Kore` con prosodia ágil de ventanilla Drive-Thru) con
 *      respaldo automático **`gemini-3.8-flash-lite-tts`** + compuerta acústica YIN femenina (`15_360` / `38_400` B intacta).
 *
 * @businessRules
 * - **PROHIBIDO usar modelos conversacionales (`gemini-4-live`) como TTS**: los modelos conversacionales responden al
 *   texto del cerebro en vez de leerlo palabra por palabra (incidente real 2026-12-21 4:13 PM PT en `#6 LA Central`,
 *   donde `gemini-4-live` repitió `"Por favor, adelante con su orden."` 4 veces en lugar de confirmar los 3 tacos).
 *   `gemini-3.8-flash-tts` es un modelo TTS dedicado que pronuncia **100% verbatim** el texto exacto del cerebro.
 * - **Aislamiento Dual-Lane y cancelación `<15 ms`**: cada carril posee su propia instancia y `AbortController` activo;
 *   al pulsar `A1 Talk` (`CTS=true`), `takeover` o `set_shadow`, `cancelCurrent()` aborta el socket SSE de inmediato y
 *   bloquea cualquier chunk tardío mediante `activeCancelToken`.
 * - **Aislamiento de caché `kore38_*.pcm24k`**: el prefijo `kore38_` ignora automáticamente cualquier `.pcm24k` previo
 *   generado por `gemini-4-live` en el Mini PC y solo persiste atómicamente (`.tmp -> rename`) clips `STOP`-completos
 *   de `gemini-3.8-flash-tts` que pasan la compuerta femenina YIN (`medianHz >= 148 Hz`, `p25Hz >= 120 Hz`).
 * - **Presupuesto total acotado (`<= 14 s < 18 s` watchdog)**: TTFA watchdog `4.5 s` + idle entre chunks `3.2 s` +
 *   techo global `14 s`; solo hace failover si `emittedAudio === false` (jamás mezcla dos voces en la misma frase).
 *
 * @dataFlow
 * - `KoreOrderBrain` (`replyText` / `clipKey` / `lang`) -> `KoreVoiceSynth.speak()`
 *   -> chunks PCM16 24 kHz mono -> `AudioIoClient.sendPcmOut(lane, chunk)` -> WASAPI Behringer UFO202 -> `TEG-DT-RelayBridge`.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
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
  ask_meat_and_tier_es: '¿De qué carne, y Regular o Super?',
  ask_meat_and_tier_en: 'Which meat, and Regular or Super?',
  silence_nudge_es: 'Tómese su tiempo, cuando guste aquí le escucho.',
  silence_nudge_en: "Take your time, I'm right here whenever you're ready.",
  handoff_es: 'Permítame un segundito, enseguida le atiende mi compañera.',
  handoff_en: 'One quick second, a team member will be right with you.',
  repeat_es: 'Disculpe, no le escuché bien por el ruido, ¿me lo repite por favor?',
  repeat_en: 'Sorry, I missed that with the outside noise, could you repeat that please?',
  // v1.5.0 — Top 30 frases reales más frecuentes en #6 LA Central (1 ms RAM, cero espera TTS)
  hello_es: '¡Hola! Sí le escucho, ¿qué le gustaría ordenar?',
  hello_en: 'Hi! I can hear you, what can I get for you?',
  listen_es: 'Sí, dígame, aquí le escucho.',
  listen_en: "Go ahead, I'm listening.",
  no_drink_more_es: 'Muy bien, ¿algo más para su orden?',
  no_drink_more_en: 'No problem, anything else for your order?',
  ask_coffee_cond_es: '¿Cuántas cremas y sobres de azúcar va a querer?',
  ask_coffee_cond_en: 'How many creamers and sugars would you like?',
  ask_driver_es: 'Claro, ¿cuál es el nombre del cliente o el código de la orden en su aplicación?',
  ask_driver_en: 'Sure! What is the customer name or order code on your delivery app?',
  empty_order_es: 'Disculpe, aún no tengo platillos anotados — ¿qué le gustaría ordenar?',
  empty_order_en: "Sorry, I don't have any items on your order yet — what would you like to order?",
  ask_breakfast_burrito_es: '¿De qué le gustaría su burrito de desayuno: chorizo, jamón, asada, salchicha, a la mexicana o huevo con queso?',
  ask_breakfast_burrito_en: 'Which breakfast burrito would you like: chorizo, ham, asada, sausage, a la mexicana, or egg and cheese?',
  ack_1_champ_es: 'Muy bien, 1 champurrado. ¿Algo más?',
  ack_2_champ_es: 'Muy bien, 2 champurrados. ¿Algo más?',
  ack_3_champ_es: 'Muy bien, 3 champurrados. ¿Algo más?',
  ack_1_bur_asada_es: 'Muy bien, 1 burrito regular de asada. ¿Algo más?',
  ack_1_sbur_asada_es: 'Muy bien, 1 super burrito de asada. ¿Algo más?',
  ack_1_torta_asada_es: 'Muy bien, 1 torta de asada. ¿Algo más?',
  ack_2_taco_asada_drink_es: 'Muy bien, 2 tacos de asada. ¿Algo de tomar?',
  ack_2_taco_asada_more_es: 'Muy bien, 2 tacos de asada. ¿Algo más?',
  ack_3_taco_asada_drink_es: 'Muy bien, 3 tacos de asada. ¿Algo de tomar?',
  ack_4_taco_asada_drink_es: 'Muy bien, 4 tacos de asada. ¿Algo de tomar?',
  ack_1_horch_med_es: 'Muy bien, 1 Horchata mediana. ¿Algo más?',
  ack_1_horch_lg_es: 'Muy bien, 1 Horchata grande. ¿Algo más?',
  ack_1_bur_asada_en: 'Got it, 1 regular asada burrito. Anything else?',
  ack_1_sbur_asada_en: 'Got it, 1 super asada burrito. Anything else?',
  ack_1_torta_asada_en: 'Got it, 1 asada torta. Anything else?',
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
  ask_meat_and_tier_es: 'es',
  ask_meat_and_tier_en: 'en',
  silence_nudge_es: 'es',
  silence_nudge_en: 'en',
  handoff_es: 'es',
  handoff_en: 'en',
  repeat_es: 'es',
  repeat_en: 'en',
  hello_es: 'es',
  hello_en: 'en',
  listen_es: 'es',
  listen_en: 'en',
  no_drink_more_es: 'es',
  no_drink_more_en: 'en',
  ask_coffee_cond_es: 'es',
  ask_coffee_cond_en: 'en',
  ask_driver_es: 'es',
  ask_driver_en: 'en',
  empty_order_es: 'es',
  empty_order_en: 'en',
  ask_breakfast_burrito_es: 'es',
  ask_breakfast_burrito_en: 'en',
  ack_1_champ_es: 'es',
  ack_2_champ_es: 'es',
  ack_3_champ_es: 'es',
  ack_1_bur_asada_es: 'es',
  ack_1_sbur_asada_es: 'es',
  ack_1_torta_asada_es: 'es',
  ack_2_taco_asada_drink_es: 'es',
  ack_2_taco_asada_more_es: 'es',
  ack_3_taco_asada_drink_es: 'es',
  ack_4_taco_asada_drink_es: 'es',
  ack_1_horch_med_es: 'es',
  ack_1_horch_lg_es: 'es',
  ack_1_bur_asada_en: 'en',
  ack_1_sbur_asada_en: 'en',
  ack_1_torta_asada_en: 'en',
}

const PREWARMED_KEY_BY_LOWER_TEXT = new Map<string, string>(
  Object.entries(PREWARMED_CLIPS).map(([k, txt]) => [txt.replace(/\s+/g, ' ').trim().toLowerCase(), k])
)

export const TTS_PRIMARY_MODEL = 'gemini-3.8-flash-tts'
export const TTS_FALLBACK_MODEL = 'gemini-3.8-flash-lite-tts'
const TTS_STREAM_MODELS = [TTS_PRIMARY_MODEL, TTS_FALLBACK_MODEL] as const

// Exportadas por compatibilidad con tests/diagnósticos previos
export const TTS_SESSION_MAX_AGE_MS = 7 * 60 * 1000
export const TTS_SESSION_MAX_TURNS = 8
export const TTS_SESSION_MAX_IDLE_MS = 95_000

const TTS_SPEAK_TOTAL_BUDGET_MS = 14_000 // Siempre menor al watchdog de 18 s en index.ts
const TTS_TTFA_WATCHDOG_MS = 4_500
const TTS_CHUNK_IDLE_WATCHDOG_MS = 3_200
const TTS_PREWARM_TIMEOUT_MS = 12_000
const MIN_VALID_CLIP_BYTES = 4_800 // >= 100 ms @ 24 kHz PCM16 mono
const PRE_VERIFY_FLASH_BYTES = 15_360 // 0.32 s @ 24 kHz PCM16 mono (~75 ms wall-clock en SSE)
const PRE_VERIFY_LITE_BYTES = 38_400 // 0.80 s estrictos en lite-tts
const MAX_PRE_VERIFY_BYTES = 48_000 // 1.00 s techo anti-silencio inicial
const MIN_FEMALE_PITCH_HZ = 148
const MAX_DYNAMIC_RAM_CLIPS = 240
const MAX_DYNAMIC_DISK_CLIPS = 180
const MAX_DYNAMIC_CACHE_CHARS = 240
const DISK_CACHE_PREFIX = 'kore38b_'
const LEGACY_KORE38_DISK_PREFIX = 'kore38_'
const DYNAMIC_DISK_PREFIX = 'kore38b_dyn_'
const STORAGE_BUCKET = 'order-ready-tts'
const PHONE_CACHE_PREFIX = 'phone_kore38_v6'
const PHONE_STORAGE_DIR = 'phone_v6'

export interface KoreVoiceSynthOptions {
  apiKey: string
  apiKeys?: string[]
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
  modelUsed?: string
}

export interface VocalPitchAnalysis {
  medianHz: number
  p25Hz: number
  p75Hz: number
  lowMaleRatio: number
  voicedFrames: number
}

/**
 * Estima la frecuencia fundamental vocal (`F0` en Hz) sobre PCM16 mono (o WAV RIFF) mediante YIN (CMNDF)
 * con muestreo estratificado (`<= 80` cuadros, `< 2 ms` CPU) para blindar la identidad femenina de `Kore`.
 */
export function estimateVocalPitchF0(pcmOrWav: Buffer, sampleRate = 24000): VocalPitchAnalysis {
  if (!pcmOrWav || pcmOrWav.length < 2400) {
    return { medianHz: 0, p25Hz: 0, p75Hz: 0, lowMaleRatio: 0, voicedFrames: 0 }
  }
  const hasRiff = pcmOrWav.length >= 44 && pcmOrWav.subarray(0, 4).toString('ascii') === 'RIFF'
  const raw = hasRiff ? pcmOrWav.subarray(44) : pcmOrWav
  const totalSamples = Math.floor(raw.length / 2)

  const windowSamples = Math.round(sampleRate * 0.03)
  const maxLag = Math.ceil(sampleRate / 70)
  const minLag = Math.max(16, Math.floor(sampleRate / 360))
  const frameLen = windowSamples + maxLag
  const hopLen = Math.round(sampleRate * 0.015)

  if (totalSamples < frameLen) {
    return { medianHz: 0, p25Hz: 0, p75Hz: 0, lowMaleRatio: 0, voicedFrames: 0 }
  }

  const samples = new Float32Array(totalSamples)
  for (let i = 0; i < totalSamples; i++) {
    samples[i] = raw.readInt16LE(i * 2) / 32768
  }

  const diff = new Float32Array(maxLag + 1)
  const cmndf = new Float32Array(maxLag + 1)
  const f0Values: number[] = []

  const totalFrames = Math.floor((totalSamples - frameLen) / hopLen) + 1
  const frameStride = totalFrames > 80 ? Math.max(1, Math.floor(totalFrames / 80)) : 1
  const effectiveHop = hopLen * frameStride

  for (let start = 0; start + frameLen <= totalSamples; start += effectiveHop) {
    let sumSq = 0
    for (let i = 0; i < windowSamples; i++) {
      const v = samples[start + i]
      sumSq += v * v
    }
    if (Math.sqrt(sumSq / windowSamples) < 0.018) continue

    diff[0] = 0
    cmndf[0] = 1
    let runningSum = 0

    for (let tau = 1; tau <= maxLag; tau++) {
      let d = 0
      for (let i = 0; i < windowSamples; i++) {
        const delta = samples[start + i] - samples[start + i + tau]
        d += delta * delta
      }
      diff[tau] = d
      runningSum += d
      cmndf[tau] = runningSum > 1e-12 ? (d * tau) / runningSum : 1
    }

    let chosenTau = -1
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmndf[tau] < 0.16) {
        while (tau + 1 <= maxLag && cmndf[tau + 1] < cmndf[tau]) tau++
        chosenTau = tau
        break
      }
    }

    if (chosenTau === -1) {
      let minVal = 999
      let minIdx = -1
      for (let tau = minLag; tau <= maxLag; tau++) {
        if (cmndf[tau] < minVal) {
          minVal = cmndf[tau]
          minIdx = tau
        }
      }
      if (minVal < 0.28) chosenTau = minIdx
    }

    if (chosenTau <= 0) continue

    const doubleMin = Math.floor(chosenTau * 1.9)
    const doubleMax = Math.min(maxLag, Math.ceil(chosenTau * 2.1))
    if (doubleMin <= maxLag && cmndf[chosenTau] > 0.08) {
      let bestDoubleVal = 999
      let bestDoubleTau = -1
      for (let t2 = doubleMin; t2 <= doubleMax; t2++) {
        if (cmndf[t2] < bestDoubleVal) {
          bestDoubleVal = cmndf[t2]
          bestDoubleTau = t2
        }
      }
      if (bestDoubleTau > 0 && bestDoubleVal < cmndf[chosenTau] * 0.55) {
        chosenTau = bestDoubleTau
      }
    }

    let refinedTau = chosenTau
    if (chosenTau > minLag && chosenTau < maxLag) {
      const s0 = cmndf[chosenTau - 1]
      const s1 = cmndf[chosenTau]
      const s2 = cmndf[chosenTau + 1]
      if (s1 <= s0 && s1 <= s2) {
        const denom = 2 * (2 * s1 - s2 - s0)
        if (Math.abs(denom) > 1e-9) {
          refinedTau = chosenTau + Math.max(-0.5, Math.min(0.5, (s2 - s0) / denom))
        }
      }
    }

    f0Values.push(sampleRate / refinedTau)
  }

  if (f0Values.length === 0) {
    return { medianHz: 0, p25Hz: 0, p75Hz: 0, lowMaleRatio: 0, voicedFrames: 0 }
  }

  f0Values.sort((a, b) => a - b)
  const n = f0Values.length
  const lowMaleFrames = f0Values.filter((f) => f < 135).length
  return {
    medianHz: Number(f0Values[Math.floor(n * 0.5)].toFixed(1)),
    p25Hz: Number(f0Values[Math.floor(n * 0.25)].toFixed(1)),
    p75Hz: Number(f0Values[Math.floor(n * 0.75)].toFixed(1)),
    lowMaleRatio: Number((lowMaleFrames / n).toFixed(3)),
    voicedFrames: n,
  }
}

export function isVerifiedFemalePitch(
  pcmOrWav: Buffer,
  sampleRate = 24000,
  strictLite = false
): { ok: boolean; analysis: VocalPitchAnalysis } {
  const analysis = estimateVocalPitchF0(pcmOrWav, sampleRate)
  if (analysis.voicedFrames < 8) return { ok: true, analysis }
  const ok = strictLite
    ? analysis.medianHz >= 172 && analysis.p25Hz >= 145 && analysis.lowMaleRatio < 0.16
    : analysis.medianHz >= MIN_FEMALE_PITCH_HZ && analysis.p25Hz >= 120 && analysis.lowMaleRatio < 0.36
  return { ok, analysis }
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

function getDriveThruStylePrompt(lang: KoreLang): string {
  return lang === 'es'
    ? 'warm, upbeat, and friendly female voice, speaking with a natural Mexican Spanish accent at a brisk, natural drive-thru cashier pace, crisp diction without long pauses or loud inhales, polite and welcoming, never exaggerated and never shouting'
    : 'warm, upbeat, and friendly female voice, speaking with a natural American English accent at a brisk, natural drive-thru cashier pace, crisp diction without long pauses or loud inhales, pronouncing Gavilan cleanly as Gah-vee-lahn, polite and welcoming, never exaggerated and never shouting'
}

export function inferSpokenLang(text: string, hint?: KoreLang): KoreLang {
  if (hint === 'es' || hint === 'en') return hint
  if (/[¿¡áéíóúñü]/i.test(text)) return 'es'
  if (
    /\b(?:hola|buenos|buenas|gracias|algo|mas|por favor|ventanilla|prefiere|carne|mediana|grande|aparte|listo|perfecto|muy bien|claro|cuantos|tomese|seria|serian|orden|platillo)\b/i.test(
      text
    )
  ) {
    return 'es'
  }
  return 'en'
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

function normalizeKeyPool(primaryKey: string, extraKeys?: string[]): string[] {
  const raw = [...(extraKeys || []), primaryKey]
    .map((k) => String(k || '').trim())
    .filter(Boolean)
  const dedup = Array.from(new Set(raw))
  const aq = dedup.filter((k) => k.startsWith('AQ.'))
  const other = dedup.filter((k) => !k.startsWith('AQ.'))
  return [...aq, ...other]
}

export class KoreVoiceSynth {
  private readonly keyPool: string[]
  private readonly keyCooldownUntil = new Map<string, number>()
  private readonly voiceName: string
  private readonly laneTag: string
  private readonly ramClips = new Map<string, Buffer>()
  private readonly dynamicRamCache = new Map<string, Buffer>()
  private activeCancelToken = 0
  private activeAbortCtrl: AbortController | null = null
  private totalTurnsSpoken = 0
  private lastModelUsed = TTS_PRIMARY_MODEL

  constructor(private readonly opts: KoreVoiceSynthOptions) {
    this.keyPool = normalizeKeyPool(opts.apiKey, opts.apiKeys)
    this.voiceName = opts.voiceName || 'Kore'
    this.laneTag = opts.lane ? `[VoiceSynth L${opts.lane}]` : '[VoiceSynth]'
  }

  public getSessionStats(): {
    connected: boolean
    ageMs: number
    turnCount: number
    goAwayRequested: boolean
    cachedClips: number
    dynamicCachedClips: number
    lastModelUsed: string
  } {
    return {
      connected: true, // Stateless HTTPS/2 SSE: siempre listo sin sesión WS que expire cada 10 min
      ageMs: 0,
      turnCount: this.totalTurnsSpoken,
      goAwayRequested: false,
      cachedClips: this.ramClips.size,
      dynamicCachedClips: this.dynamicRamCache.size,
      lastModelUsed: this.lastModelUsed,
    }
  }

  public shouldRotateSession(_nowMs = Date.now()): boolean {
    return false
  }

  private diskClipPath(key: string): string {
    return path.join(this.opts.cacheDir, `${DISK_CACHE_PREFIX}${key}.pcm24k`)
  }

  private legacyKore38DiskClipPath(key: string): string {
    return path.join(this.opts.cacheDir, `${LEGACY_KORE38_DISK_PREFIX}${key}.pcm24k`)
  }

  private dynamicCacheKey(text: string, lang: KoreLang): string {
    return `${this.voiceName}:${lang}:${text.replace(/\s+/g, ' ').trim().toLowerCase()}`
  }

  private dynamicCacheHash(text: string, lang: KoreLang): string {
    return crypto.createHash('md5').update(this.dynamicCacheKey(text, lang)).digest('hex')
  }

  private dynamicDiskClipPath(hash: string): string {
    return path.join(this.opts.cacheDir, `${DYNAMIC_DISK_PREFIX}${hash}.pcm24k`)
  }

  private pruneDynamicDiskCache(): void {
    try {
      const files = fs
        .readdirSync(this.opts.cacheDir)
        .filter((f) => f.startsWith(DYNAMIC_DISK_PREFIX) && f.endsWith('.pcm24k'))
      if (files.length <= MAX_DYNAMIC_DISK_CLIPS) return
      const withMtime = files
        .map((name) => {
          const full = path.join(this.opts.cacheDir, name)
          try {
            return { full, mtimeMs: fs.statSync(full).mtimeMs }
          } catch {
            return { full, mtimeMs: 0 }
          }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const stale of withMtime.slice(MAX_DYNAMIC_DISK_CLIPS)) {
        try {
          fs.unlinkSync(stale.full)
        } catch {
          // noop
        }
      }
    } catch {
      // noop
    }
  }

  private setDynamicRamClip(cacheHash: string, pcm: Buffer, persistToDisk = true): void {
    if (pcm.length < MIN_VALID_CLIP_BYTES) return
    if (this.dynamicRamCache.has(cacheHash)) {
      this.dynamicRamCache.delete(cacheHash)
    } else if (this.dynamicRamCache.size >= MAX_DYNAMIC_RAM_CLIPS) {
      const oldest = this.dynamicRamCache.keys().next().value
      if (oldest) this.dynamicRamCache.delete(oldest)
    }
    this.dynamicRamCache.set(cacheHash, pcm)
    if (persistToDisk) {
      try {
        writeFileAtomic(this.dynamicDiskClipPath(cacheHash), pcm)
        this.pruneDynamicDiskCache()
      } catch {
        // noop si disco solo-lectura
      }
    }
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

    // Cargar SOLO clips versionados `kore38b_*.pcm24k` (con respaldo solo-lectura `kore38_*.pcm24k` salvo `silence_nudge_es`,
    // ignorando siempre cualquier archivo viejo sin prefijo generado por `gemini-4-live`)
    for (const key of Object.keys(PREWARMED_CLIPS)) {
      if (this.ramClips.has(key)) continue
      const p = this.diskClipPath(key)
      if (fs.existsSync(p)) {
        const buf = fs.readFileSync(p)
        if (buf.length >= MIN_VALID_CLIP_BYTES) {
          this.ramClips.set(key, buf)
          continue
        }
      }
      if (key !== 'silence_nudge_es') {
        const legacyP = this.legacyKore38DiskClipPath(key)
        if (fs.existsSync(legacyP)) {
          const buf = fs.readFileSync(legacyP)
          if (buf.length >= MIN_VALID_CLIP_BYTES) this.ramClips.set(key, buf)
        }
      }
    }

    // Cargar caché dinámica persistente en disco (`kore38b_dyn_<md5>.pcm24k`, máx. 120 clips más recientes)
    try {
      const dynFiles = fs
        .readdirSync(this.opts.cacheDir)
        .filter((f) => f.startsWith(DYNAMIC_DISK_PREFIX) && f.endsWith('.pcm24k'))
        .map((name) => {
          const full = path.join(this.opts.cacheDir, name)
          const hash = name.slice(DYNAMIC_DISK_PREFIX.length, -'.pcm24k'.length)
          try {
            return { full, hash, mtimeMs: fs.statSync(full).mtimeMs }
          } catch {
            return { full, hash, mtimeMs: 0 }
          }
        })
        .filter((e) => /^[a-f0-9]{32}$/i.test(e.hash))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, MAX_DYNAMIC_DISK_CLIPS)
      for (const entry of dynFiles) {
        try {
          const buf = fs.readFileSync(entry.full)
          if (buf.length >= MIN_VALID_CLIP_BYTES) {
            this.dynamicRamCache.set(entry.hash, buf)
          }
        } catch {
          // noop
        }
      }
    } catch {
      // noop
    }

    const missingKeys = Object.keys(PREWARMED_CLIPS).filter((k) => !this.ramClips.has(k))
    if (missingKeys.length > 0 && (this.opts.supabaseClient || (this.opts.supabaseUrl && this.opts.supabaseServiceKey))) {
      await this.hydrateMissingClipsFromStorage(missingKeys)
    }

    this.opts.onLog?.(
      `${this.laneTag} Kore 3.8 Verbatim TTS v1.4 ready (${TTS_PRIMARY_MODEL}) | RAM fast-clips: ${this.ramClips.size}/${Object.keys(PREWARMED_CLIPS).length} | dynDiskCache: ${this.dynamicRamCache.size}`
    )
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
                writeFileAtomic(this.diskClipPath(key), pcm)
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
        this.opts.onLog?.(`${this.laneTag} Hydrated ${downloaded} approved Kore 3.8 clip(s) from Supabase Storage '${STORAGE_BUCKET}'`)
      }
    } catch (e: unknown) {
      this.opts.onLog?.(`${this.laneTag} Storage clip hydration skipped: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** Pre-sintetiza y persiste atómicamente (`.tmp -> rename`) solo clips verificados de `gemini-3.8-flash-tts`. */
  public async prewarmMissingClips(): Promise<void> {
    for (const [key, text] of Object.entries(PREWARMED_CLIPS)) {
      if (this.ramClips.has(key)) continue
      const lang: KoreLang = PREWARMED_CLIP_LANG[key] || 'es'
      try {
        const { pcm, completedNormally } = await this.synthesizeToBuffer(text, lang)
        const pitch = isVerifiedFemalePitch(pcm, 24000, false)
        if (completedNormally && pcm.length >= MIN_VALID_CLIP_BYTES && pitch.ok) {
          writeFileAtomic(this.diskClipPath(key), pcm)
          this.ramClips.set(key, pcm)
          this.opts.onLog?.(
            `${this.laneTag} Cached Kore 3.8 clip '${key}' (${(pcm.length / 48000).toFixed(2)}s, F0=${pitch.analysis.medianHz}Hz)`
          )
        } else {
          this.opts.onLog?.(
            `${this.laneTag} Prewarm '${key}' rejected (completed=${completedNormally}, bytes=${pcm.length}, pitchOk=${pitch.ok}, F0=${pitch.analysis.medianHz}Hz)`
          )
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        this.opts.onLog?.(`${this.laneTag} Prewarm '${key}' skipped: ${msg}`)
      }
    }
  }

  public cancelCurrent(): void {
    this.activeCancelToken++
    if (this.activeAbortCtrl) {
      try {
        this.activeAbortCtrl.abort()
      } catch {
        // noop
      }
      this.activeAbortCtrl = null
    }
  }

  public async close(): Promise<void> {
    this.cancelCurrent()
  }

  private emitBufferedPcm(
    lane: KoreLaneNum,
    buf: Buffer,
    myToken: number,
    utteranceId: string,
    t0: number
  ): SpeakResult {
    const CHUNK = 4800 // 100 ms @ 24 kHz PCM16 mono
    let emitted = false
    for (let off = 0; off < buf.length; off += CHUNK) {
      if (this.activeCancelToken !== myToken) {
        return { utteranceId, ttfaMs: 0, fromCache: true, cancelled: true, emittedAudio: emitted, modelUsed: 'ram_cache' }
      }
      this.opts.onAudioChunk(lane, buf.subarray(off, Math.min(buf.length, off + CHUNK)))
      emitted = true
    }
    if (this.activeCancelToken === myToken && emitted) {
      this.totalTurnsSpoken++
      this.opts.onUtteranceEnd(lane, utteranceId)
    }
    return {
      utteranceId,
      ttfaMs: Date.now() - t0,
      fromCache: true,
      cancelled: this.activeCancelToken !== myToken,
      emittedAudio: emitted,
      modelUsed: 'ram_cache',
    }
  }

  /**
   * Reproduce en `lane` 100% verbatim respetando presupuesto total `<= 14 s < 18 s` watchdog.
   * Acepta `utteranceId` pre-generado desde `KoreLaneRunner` y `lang` para prosodia ES/EN nativa.
   */
  public async speak(
    lane: KoreLaneNum,
    text: string,
    opts?: { clipKey?: string; utteranceId?: string; lang?: KoreLang }
  ): Promise<SpeakResult> {
    const t0 = Date.now()
    const deadlineMs = t0 + TTS_SPEAK_TOTAL_BUDGET_MS
    const utteranceId = opts?.utteranceId || `utt-L${lane}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    // Cancelar cualquier stream previo en curso en este carril antes de empezar el nuevo
    if (this.activeAbortCtrl) {
      try {
        this.activeAbortCtrl.abort()
      } catch {
        // noop
      }
      this.activeAbortCtrl = null
    }
    const myToken = ++this.activeCancelToken

    const cleanText = String(text || '').replace(/\s+/g, ' ').trim()
    if (!cleanText && !(opts?.clipKey && this.ramClips.has(opts.clipKey))) {
      return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: false, emittedAudio: false }
    }

    // Ruta 1 (0 ms): Clip pre-calentado oficial en RAM (por clipKey explícito o coincidencia exacta de texto de los 50 clips!)
    const exactPrewarmKey = opts?.clipKey || PREWARMED_KEY_BY_LOWER_TEXT.get(cleanText.toLowerCase())
    if (exactPrewarmKey && this.ramClips.has(exactPrewarmKey)) {
      return this.emitBufferedPcm(lane, this.ramClips.get(exactPrewarmKey)!, myToken, utteranceId, t0)
    }

    const lang = inferSpokenLang(cleanText, opts?.lang)

    // Ruta 2 (0 ms): Frase dinámica repetida en caché RAM/NVMe LRU (verificada Kore 3.8)
    const dynKey = cleanText.length <= MAX_DYNAMIC_CACHE_CHARS ? this.dynamicCacheHash(cleanText, lang) : null
    if (dynKey && this.dynamicRamCache.has(dynKey)) {
      const hit = this.dynamicRamCache.get(dynKey)!
      // Renovar posición LRU
      this.dynamicRamCache.delete(dynKey)
      this.dynamicRamCache.set(dynKey, hit)
      return this.emitBufferedPcm(lane, hit, myToken, utteranceId, t0)
    }

    // Ruta 3 (~650-850 ms TTFA): Streaming HTTPS SSE verbatim sobre `gemini-3.8-flash-tts` -> respaldo `gemini-3.8-flash-lite-tts`
    const attempts = this.buildCandidatePairs()
    for (let i = 0; i < attempts.length; i++) {
      if (this.activeCancelToken !== myToken) {
        return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: true, emittedAudio: false }
      }
      const remainingMs = deadlineMs - Date.now()
      if (remainingMs < 1_500) break

      const { model, key } = attempts[i]
      const res = await this.streamVerbatimAttempt({
        lane,
        model,
        apiKey: key,
        text: cleanText,
        lang,
        myToken,
        t0,
        deadlineMs,
      })

      if (this.activeCancelToken !== myToken) {
        return {
          utteranceId,
          ttfaMs: res.ttfaMs,
          fromCache: false,
          cancelled: true,
          emittedAudio: res.emittedAudio,
          modelUsed: model,
        }
      }

      if (res.emittedAudio) {
        this.lastModelUsed = model
        this.totalTurnsSpoken++
        this.opts.onUtteranceEnd(lane, utteranceId)
        if (
          dynKey &&
          model === TTS_PRIMARY_MODEL &&
          res.completedCleanly &&
          res.fullPcm.length >= MIN_VALID_CLIP_BYTES &&
          isVerifiedFemalePitch(res.fullPcm, 24000, false).ok
        ) {
          this.setDynamicRamClip(dynKey, res.fullPcm)
        }
        return {
          utteranceId,
          ttfaMs: res.ttfaMs,
          fromCache: false,
          cancelled: false,
          emittedAudio: true,
          modelUsed: model,
        }
      }

      this.opts.onLog?.(`${this.laneTag} ${model} attempt ${i + 1}/${attempts.length} failed (${res.failReason || 'no_audio'})`)
    }

    return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: false, emittedAudio: false }
  }

  private buildCandidatePairs(): Array<{ model: string; key: string }> {
    const now = Date.now()
    const isSingleKey = this.keyPool.length <= 1
    const readyKeys = this.keyPool.filter((k) => isSingleKey || (this.keyCooldownUntil.get(k) || 0) <= now)
    const keys = readyKeys.length > 0 ? readyKeys : this.keyPool
    const pairs: Array<{ model: string; key: string }> = []
    // Primario SIEMPRE `gemini-3.8-flash-tts` (hasta 2 intentos si es llave única)
    for (const k of keys) {
      pairs.push({ model: TTS_PRIMARY_MODEL, key: k })
    }
    if (isSingleKey && keys[0]) {
      pairs.push({ model: TTS_PRIMARY_MODEL, key: keys[0] })
    }
    // Respaldo secundario: `gemini-3.8-flash-lite-tts` con compuerta femenina estricta
    for (const k of keys) {
      pairs.push({ model: TTS_FALLBACK_MODEL, key: k })
    }
    return pairs
  }

  private async streamVerbatimAttempt(params: {
    lane: KoreLaneNum
    model: string
    apiKey: string
    text: string
    lang: KoreLang
    myToken: number
    t0: number
    deadlineMs: number
  }): Promise<{
    emittedAudio: boolean
    ttfaMs: number
    completedCleanly: boolean
    fullPcm: Buffer
    failReason?: string
  }> {
    const { lane, model, apiKey, text, lang, myToken, t0, deadlineMs } = params
    const isLite = model.includes('lite')
    const ctrl = new AbortController()
    this.activeAbortCtrl = ctrl

    const totalBudgetMs = Math.max(1_500, deadlineMs - Date.now())
    let watchdogReason = ''
    let ttfaTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      watchdogReason = `ttfa_timeout_${TTS_TTFA_WATCHDOG_MS}ms`
      ctrl.abort()
    }, Math.min(TTS_TTFA_WATCHDOG_MS, totalBudgetMs))
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    const hardTimer = setTimeout(() => {
      watchdogReason = `hard_budget_${totalBudgetMs}ms`
      ctrl.abort()
    }, totalBudgetMs)

    const armIdleWatchdog = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        watchdogReason = `chunk_idle_${TTS_CHUNK_IDLE_WATCHDOG_MS}ms`
        ctrl.abort()
      }, TTS_CHUNK_IDLE_WATCHDOG_MS)
    }

    const cleanupTimers = () => {
      if (ttfaTimer) {
        clearTimeout(ttfaTimer)
        ttfaTimer = null
      }
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      clearTimeout(hardTimer)
      if (this.activeAbortCtrl === ctrl) {
        this.activeAbortCtrl = null
      }
    }

    let ttfaMs = -1
    let emittedAudio = false
    let sawFinishStop = false
    let sawSseError = false
    let rejectedPitch = false
    const allPcmParts: Buffer[] = []
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null

    try {
      const stylePrompt = getDriveThruStylePrompt(lang)
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json',
          },
          signal: ctrl.signal,
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text, speech_metadata: { style: stylePrompt } }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voiceName } },
              },
            },
          }),
        }
      )

      if (!res.ok || !res.body) {
        const errBody = await res.text().catch(() => '')
        if (this.keyPool.length > 1 && (res.status === 429 || res.status >= 500 || res.status === 401 || res.status === 403)) {
          this.keyCooldownUntil.set(apiKey, Date.now() + (res.status === 429 ? 20_000 : 45_000))
        }
        return {
          emittedAudio: false,
          ttfaMs: -1,
          completedCleanly: false,
          fullPcm: Buffer.alloc(0),
          failReason: `http_${res.status}:${errBody.slice(0, 120)}`,
        }
      }

      reader = res.body.getReader()
      const decoder = new TextDecoder()
      let sseBuf = ''
      let isFirstChunk = true
      let carryByte: Buffer | null = null
      let hasVerifiedFemale = false
      let pendingChunks: Buffer[] = []
      let pendingBytes = 0
      const requiredPreVerify = isLite ? PRE_VERIFY_LITE_BYTES : PRE_VERIFY_FLASH_BYTES

      const emitChunk = (buf: Buffer) => {
        if (buf.length === 0 || this.activeCancelToken !== myToken) return
        if (ttfaMs < 0) ttfaMs = Date.now() - t0
        emittedAudio = true
        this.opts.onAudioChunk(lane, buf)
      }

      const parseSseLine = (line: string): Buffer | null => {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) return null
        const jsonStr = trimmed.slice(5).trim()
        if (!jsonStr) return null
        if (jsonStr === '[DONE]') {
          sawFinishStop = true
          return null
        }
        try {
          const parsed = JSON.parse(jsonStr) as {
            error?: unknown
            candidates?: Array<{
              finishReason?: string
              content?: { parts?: Array<{ inlineData?: { data?: string } }> }
            }>
          }
          if (parsed?.error) {
            sawSseError = true
            return null
          }
          const cand = parsed?.candidates?.[0]
          if (cand?.finishReason === 'STOP') {
            sawFinishStop = true
          } else if (cand?.finishReason && cand.finishReason !== 'STOP') {
            sawSseError = true
          }
          const b64 = cand?.content?.parts?.find((p) => p?.inlineData?.data)?.inlineData?.data
          return b64 ? Buffer.from(b64, 'base64') : null
        } catch {
          return null
        }
      }

      const processRawChunk = (input: Buffer): boolean => {
        let raw = input
        if (isFirstChunk) {
          isFirstChunk = false
          if (ttfaTimer) {
            clearTimeout(ttfaTimer)
            ttfaTimer = null
          }
          if (raw.length >= 44 && raw.subarray(0, 4).toString('ascii') === 'RIFF') {
            raw = raw.subarray(44)
          }
        }
        if (carryByte) {
          raw = Buffer.concat([carryByte, raw])
          carryByte = null
        }
        if (raw.length % 2 !== 0) {
          carryByte = raw.subarray(raw.length - 1)
          raw = raw.subarray(0, raw.length - 1)
        }
        if (raw.length === 0) return true

        allPcmParts.push(raw)

        if (!hasVerifiedFemale) {
          pendingChunks.push(raw)
          pendingBytes += raw.length
          if (pendingBytes >= requiredPreVerify) {
            const candidate = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes)
            const gate = isVerifiedFemalePitch(candidate, 24000, isLite)
            if (gate.analysis.voicedFrames < 8 && pendingBytes < MAX_PRE_VERIFY_BYTES) {
              return true
            }
            if (!gate.ok) {
              this.opts.onLog?.(
                `${this.laneTag} Pitch gate rejected ${model} (F0=${gate.analysis.medianHz}Hz, p25=${gate.analysis.p25Hz}Hz, lowMale=${gate.analysis.lowMaleRatio})`
              )
              rejectedPitch = true
              return false
            }
            hasVerifiedFemale = true
            pendingChunks = []
            pendingBytes = 0
            emitChunk(candidate)
          }
          return true
        }

        emitChunk(raw)
        return true
      }

      while (true) {
        if (this.activeCancelToken !== myToken) break
        const { done, value } = await reader.read()
        if (done) break
        armIdleWatchdog()

        sseBuf += decoder.decode(value, { stream: true })
        const lines = sseBuf.split('\n')
        sseBuf = lines.pop() || ''

        for (const line of lines) {
          const chunk = parseSseLine(line)
          if (!chunk || chunk.length === 0) continue
          if (!processRawChunk(chunk)) break
        }
        if (rejectedPitch || sawSseError || this.activeCancelToken !== myToken) break
      }

      if (!rejectedPitch && !sawSseError && this.activeCancelToken === myToken) {
        sseBuf += decoder.decode()
        if (sseBuf.trim()) {
          for (const tailLine of sseBuf.split('\n')) {
            const tail = parseSseLine(tailLine)
            if (tail && tail.length > 0 && !processRawChunk(tail)) break
          }
        }
        // Si la frase fue corta (< requiredPreVerify bytes), verificar y emitir el bloque acumulado
        if (!rejectedPitch && !hasVerifiedFemale && pendingBytes > 0) {
          const candidate = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes)
          const gate = isVerifiedFemalePitch(candidate, 24000, isLite)
          if (gate.ok) {
            hasVerifiedFemale = true
            emitChunk(candidate)
          } else {
            rejectedPitch = true
          }
        }
      }

      const fullPcm = allPcmParts.length > 0 ? Buffer.concat(allPcmParts) : Buffer.alloc(0)
      return {
        emittedAudio,
        ttfaMs,
        completedCleanly: sawFinishStop && !sawSseError && !rejectedPitch && !watchdogReason,
        fullPcm,
        failReason: rejectedPitch
          ? 'male_pitch_rejected'
          : sawSseError
            ? 'sse_error'
            : watchdogReason || (emittedAudio ? undefined : 'empty_audio'),
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      return {
        emittedAudio,
        ttfaMs,
        completedCleanly: false,
        fullPcm: Buffer.alloc(0),
        failReason: watchdogReason || msg,
      }
    } finally {
      cleanupTimers()
      if (reader) {
        await reader.cancel().catch(() => null)
      }
    }
  }

  /** Pre-sintetiza un clip completo en memoria usando exclusivamente `gemini-3.8-flash-tts` verbatim. */
  private async synthesizeToBuffer(text: string, lang: KoreLang): Promise<{ pcm: Buffer; completedNormally: boolean }> {
    const apiKey = this.keyPool[0]
    if (!apiKey) return { pcm: Buffer.alloc(0), completedNormally: false }

    const stylePrompt = getDriveThruStylePrompt(lang)
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${TTS_PRIMARY_MODEL}:generateContent`,
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(TTS_PREWARM_TIMEOUT_MS),
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text, speech_metadata: { style: stylePrompt } }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voiceName } },
            },
          },
        }),
      }
    )
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`Prewarm HTTP ${res.status}: ${errText.slice(0, 140)}`)
    }
    const json = (await res.json()) as {
      candidates?: Array<{
        finishReason?: string
        content?: { parts?: Array<{ inlineData?: { data?: string } }> }
      }>
    }
    const cand = json.candidates?.[0]
    const b64 = cand?.content?.parts?.find((p) => p?.inlineData?.data)?.inlineData?.data
    if (!b64) return { pcm: Buffer.alloc(0), completedNormally: false }

    let raw: Buffer = Buffer.from(b64, 'base64')
    if (raw.length >= 44 && raw.subarray(0, 4).toString('ascii') === 'RIFF') {
      const parsed = parseWavToPcm24k(raw)
      raw = parsed.length > 0 ? parsed : raw.subarray(44)
    }
    if (raw.length % 2 !== 0) raw = raw.subarray(0, raw.length - 1)
    return {
      pcm: raw,
      completedNormally: !cand?.finishReason || cand.finishReason === 'STOP',
    }
  }
}

export { TTS_STREAM_MODELS }
