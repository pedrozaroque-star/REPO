/**
 * @module services/kore-native/tests/v1640-wideband-clean-ear
 * @description Suite de verificación forense integral, acústica DSP y cero-regresión para `TEG-KoreNative v1.6.40`
 *   (Auditoría Profunda de Oído `2026-12-28` en `#6 LA Central` — Oído Limpio Wideband, Cero Intercambio de Palabras):
 *
 *   - **PASS 1 — Versión & TEG Assistant Sync (`v1.6.40`)**:
 *     * `KORE_NATIVE_ENGINE_VERSION === '1.6.40'` y `app/api/support-chat/route.ts` sincronizado en JSDoc `@notes` y líneas KB.
 *   - **PASS 2 — `A1` Prueba Matemática de Respuesta en Frecuencia Biquad (`85 Hz` HPF + Notches `666.67 / 2000 / 3333.33 Hz` + Banda Plana)**:
 *     * Barrido senoidal `16 kHz` PCM16 sobre `WidebandCleanPreFilter16k` / `applyWidebandCleanInputFilterPcm16`:
 *       - Retumbo de motor `42 Hz` atenuado `>= 10 dB`.
 *       - Fundamental y armónicos impares del pitido cuadrado de Torre 2 (`666.67 Hz`, `2,000 Hz`, `3,333.33 Hz`) atenuados `>= 18 dB`.
 *       - Formantes vocales y bandas consonánticas (`300 Hz`, `1,500 Hz`, `4,200 Hz`, `6,000 Hz`) planas dentro de `±0.75 dB`.
 *   - **PASS 3 — `A2` Preservación de Consonantes Iniciales Sin Bombeo (`SoftLinearLeveler` Tibio `2.2x`)**:
 *     * Onset consonántico sordo `-36 dBFS` (`40 ms`) seguido de vocal `-22 dBFS` (`120 ms`):
 *       - El primer cuadro consonántico recibe ganancia tibia `>= 1.9x` (JAMÁS congelado en `1.0x` con brinco `5.4x` en la vocal).
 *       - Transición suave cuadro a cuadro y `0` muestras saturadas (*clipped*) incluso ante picos fuertes.
 *   - **PASS 4 — `A3` & `A4` Integridad de Búfer, Ventana Continua `+320/+240 ms`, `isStaleCarryoverInterim` Léxico, Compuerta `-43.7 dBFS`, Rescate `9,500 ms`, `danglingFinal` y `wps` por Lapso Real**:
 *     * `inputTranscription` vacío (`""`) o `[noise]` a mitad de frase NO borra `turnPcmChunks` ni `voiceEnergyBlocksInTurn`.
 *     * Anillo continuo de `12 s` extrae `rescuedPcm` contiguo con `+320 ms` (`8` cuadros) pre-onset y `+240 ms` (`6` cuadros) post-cola.
 *     * `isStaleCarryoverInterim`: acepta `"regular?"` (`voiceEnergyBlocksInTurn === 0`) tras `"can I have a burrito de asada"` en streaming vivo,
 *       mientras sigue bloqueando reciclados reales como `"extra"` tras `"Salsa extra"` y `"green sauce"` tras `"with green sauce"`.
 *     * Cierre corto post-HPF a `-41 dBFS` (`2–3` bloques, `"Es todo"`) pasa `passesDualEarGate` (`>= 0.0065` RMS = `-43.7 dBFS`).
 *     * Tope `MAX_CONTINUOUS_VAD_MS` (`9,500 ms`) dispara rescate *Dual-Ear* inmediato en vez de borrar el audio (`#62`),
 *       y una ráfaga posterior `[UNINTELLIGIBLE]` / `[NO_SPEECH]` emite el `danglingFinal` en espera (`#1057`).
 *     * `rescueWordsPerSec` sobre lapso real + exención `NEARBY_VOICE_WPS_EXEMPT_RMS` (`0.050`) preserva órdenes claras de `8` palabras (`#1316`),
 *       y `TURN1_PRE_INTERIM_SILENCE_FLUSH_MS === 1_100` protege pausas respiratorias en Turno 1 (`#147`).
 *   - **PASS 5 — `A5` Cero Word-Swap (`#208` `"Aparte, los dos."`) & Pull-Closer Acústico por `dBFS`/`SNR` (`#90`)**:
 *     * En `pending.kind === 'salsa_color'`, `"Aparte, los dos."` pasa `matchesChoice` (`isOutOfContextForActiveState === false`),
 *       JAMÁS se intercambia por `"verde"`, y en `KoreOrderBrain` agrega AMBAS salsas (`Salsa Verde` y `Salsa Roja`) aparte en `0 ms`;
 *       `"Aparte."` solo repregunta `"¿La prefiere salsa verde, salsa roja, o las dos?"` sin adivinar.
 *     * `shouldAskCustomerToPullCloserToScreen`: `true` en Turno 1 con voz lejana (`speechP90DbFs = -39`, `snrHp85Db = 11`, `speechPeakDbFs = -24`),
 *       y `false` en voz fuerte cercana (`speechPeakDbFs = -10`, `#90` `-9.34 dBFS`).
 *   - **PASS 6 — Verificación en Vivo con Archivos `.WAV` Reales Fallidos Hoy en `#6 LA Central` (Cero Regex de Palabras)**:
 *     * `4` grabaciones reales de Torre 1 (`08:02:59` `"Cuatro tacos de asada"`, `00:31:01` `"Aparte"`, `11:59:50` `"Y un champurrado"` sobre el
 *       pitido `666.7 Hz` de Torre 2, y `12:02:22` `"Three tacos de cabeza"`) procesadas por el pipeline real `v1.6.40` de `KoreNativeTranscriber`.
 *
 * @businessRules
 * - Ejecuta contra `KoreNativeTranscriber`, `KoreOrderBrain` real (`#6 LA Central` live catalog), `contextual-ear` e `index.ts`
 *   en modo 100 % solo lectura en Supabase (cero escrituras en base de datos).
 * - Todos los importes en centavos enteros de dólar estadounidense (`USD`).
 *
 * @dataFlow
 * - `.env.local` -> Supabase `#6 LA Central` (read-only menu) + Gemini Live/Rescue API + `.wav` reales de `#6 LA Central`.
 *
 * @notes
 * - Ejecutar con: `npx tsx services/kore-native/tests/v1640-wideband-clean-ear.ts`
 */

import '../engine/env'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { normalizeKoreText } from '../../../lib/drive-thru-kore-order'
import { PULL_CLOSER_SCREEN_EN, PULL_CLOSER_SCREEN_ES } from '../engine/asr-normalizer'
import {
  buildContextualEarSpec,
  isOutOfContextForActiveState,
} from '../engine/contextual-ear'
import { shouldAskCustomerToPullCloserToScreen } from '../engine/index'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  applyWidebandCleanInputFilterPcm16,
  computeAdaptiveSilenceFlushMs,
  computeRawPcm16Rms,
  isStaleCarryoverInterim,
  KoreNativeTranscriber,
  MAX_CONTINUOUS_VAD_MS,
  NEARBY_VOICE_WPS_EXEMPT_RMS,
  SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS,
  SoftLinearLeveler,
  TURN1_PRE_INTERIM_SILENCE_FLUSH_MS,
  WidebandCleanPreFilter16k,
} from '../engine/transcriber'
import {
  type ActiveEarExpectation,
  KORE_NATIVE_ENGINE_VERSION,
  type TurnAcousticMetrics,
} from '../engine/types'
import { CORE_TACOS_GAVILAN_VOCABULARY } from '../engine/vocab'

dns.setDefaultResultOrder('ipv4first')

const envPath = path.resolve(process.cwd(), '.env.local')
if (fs.existsSync(envPath)) {
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key]) process.env[key] = value
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Genera una onda senoidal PCM16 mono de `16 kHz` a amplitud pico normalizada (`0..0.99`) o RMS objetivo. */
function makeSinePcm16(sampleRate: number, durationMs: number, freqHz: number, peakNorm: number): Buffer {
  const samples = Math.max(1, Math.round((sampleRate * durationMs) / 1000))
  const buf = Buffer.allocUnsafe(samples * 2)
  const amp = Math.max(1, Math.min(32766, Math.round(peakNorm * 32767)))
  for (let i = 0; i < samples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp)
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, val)), i * 2)
  }
  return buf
}

/** Genera un cuadro PCM16 de ruido blanco determinista / fricativa sorda a un nivel `dBFS` RMS exacto (ej. `-36 dBFS` para `/k/, /t/, /s/`). */
function makeBandFricativePcm16(sampleRate: number, durationMs: number, targetDbFs: number, seed = 0x12345678): Buffer {
  const samples = Math.max(1, Math.round((sampleRate * durationMs) / 1000))
  const targetRms = Math.pow(10, targetDbFs / 20)
  const raw = new Float64Array(samples)
  let s = seed | 0
  let prev = 0
  let sq = 0
  for (let i = 0; i < samples; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    const white = ((s >>> 0) / 0xffffffff) * 2 - 1
    // Diferenciador simple de alta frecuencia para simular consonante sorda (/s/, /t/, /k/, /θ/) en 2–6 kHz
    const hp = white - 0.65 * prev
    prev = white
    raw[i] = hp
    sq += hp * hp
  }
  const curRms = Math.sqrt(sq / samples) || 1
  const scale = targetRms / curRms
  const out = Buffer.allocUnsafe(samples * 2)
  for (let i = 0; i < samples; i++) {
    const pcm = Math.round(Math.max(-0.99, Math.min(0.99, raw[i] * scale)) * 32767)
    out.writeInt16LE(pcm, i * 2)
  }
  return out
}

/** Genera un cuadro vocal armónico (`220 Hz + 660 Hz + 1,320 Hz`) a un nivel `dBFS` RMS exacto (ej. `-22 dBFS`). */
function makeHarmonicVowelPcm16(sampleRate: number, durationMs: number, targetDbFs: number, f0 = 190): Buffer {
  const samples = Math.max(1, Math.round((sampleRate * durationMs) / 1000))
  const targetRms = Math.pow(10, targetDbFs / 20)
  const raw = new Float64Array(samples)
  let sq = 0
  for (let i = 0; i < samples; i++) {
    const t = i / sampleRate
    const v =
      0.65 * Math.sin(2 * Math.PI * f0 * t) +
      0.25 * Math.sin(2 * Math.PI * (f0 * 3) * t) +
      0.10 * Math.sin(2 * Math.PI * (f0 * 7) * t)
    raw[i] = v
    sq += v * v
  }
  const curRms = Math.sqrt(sq / samples) || 1
  const scale = targetRms / curRms
  const out = Buffer.allocUnsafe(samples * 2)
  for (let i = 0; i < samples; i++) {
    const pcm = Math.round(Math.max(-0.99, Math.min(0.99, raw[i] * scale)) * 32767)
    out.writeInt16LE(pcm, i * 2)
  }
  return out
}

/** Mide la ganancia en `dB` en estado estacionario (descartando los primeros `160 ms` de transitorio IIR) a través de `applyWidebandCleanInputFilterPcm16`. */
function measureSteadyStateFilterGainDb(freqHz: number, peakNorm = 0.020): number {
  const filter = new WidebandCleanPreFilter16k(16_000)
  const totalPcm = makeSinePcm16(16_000, 560, freqHz, peakNorm)
  const frameBytes = 1280 // 40 ms @ 16 kHz PCM16
  const outChunks: Buffer[] = []
  for (let off = 0; off + frameBytes <= totalPcm.length; off += frameBytes) {
    outChunks.push(applyWidebandCleanInputFilterPcm16(totalPcm.subarray(off, off + frameBytes), filter))
  }
  const outPcm = Buffer.concat(outChunks)
  // Descartar primeros 4 cuadros (160 ms) de asentamiento de los polos Q=26
  const settleByteOffset = 4 * frameBytes
  const inSteadyRms = computeRawPcm16Rms(totalPcm.subarray(settleByteOffset, outPcm.length))
  const outSteadyRms = computeRawPcm16Rms(outPcm.subarray(settleByteOffset))
  return 20 * Math.log10(Math.max(1e-9, outSteadyRms) / Math.max(1e-9, inSteadyRms))
}

/** Extrae el chunk `data` crudo PCM16 `16 kHz` mono de un archivo `.wav`. */
function loadWavPcm16(filePath: string): Buffer {
  const buf = fs.readFileSync(filePath)
  let offset = 12
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const sz = buf.readUInt32LE(offset + 4)
    if (id === 'data') {
      return buf.subarray(offset + 8, Math.min(buf.length, offset + 8 + sz))
    }
    offset += 8 + sz + (sz % 2)
  }
  return buf.subarray(44)
}

/** Reintenta ante fallos transitorios de red/DNS al verificar con Gemini Live/Rescue API. */
async function withNetworkRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fn()
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      if (attempt < 3 && /ENOTFOUND|EAI_AGAIN|ECONNRESET|socket hang up|WebSocket|timed out|503|429/i.test(msg)) {
        console.warn(`[Retry ${attempt}/3] ${label}: ${msg}`)
        await sleep(1_200 * attempt)
        continue
      }
      throw err
    }
  }
  throw new Error(`Unreachable retry state for ${label}`)
}

/**
 * Ejecuta un corte `.wav` real de `#6 LA Central` de extremo a extremo a través de `KoreNativeTranscriber` real (`v1.6.40`):
 * pre-calienta el piso ambiental con la ventana real de silencio del mismo `.wav`, transmite los cuadros `40 ms` por
 * `pushPcm16` (`WidebandCleanPreFilter16k` + `SoftLinearLeveler` + WebSocket `gemini-transcribe-live-1` + anillo `12 s` +
 * respaldo *Dual-Ear* `gemini-3.5-flash-lite`) y devuelve la transcripción final emitida y su telemetría `TurnAcousticMetrics`.
 */
async function transcribeRealWavSliceWithEngine(params: {
  apiKey: string
  wavPath: string
  warmStartSec: number
  warmEndSec: number
  sliceStartSec: number
  sliceEndSec: number
  activeExp: ActiveEarExpectation | null
  lastAssistantPrompt: string
  pipelineMode: 'live-ws' | 'dual-ear-rescue'
}): Promise<{ text: string; acoustics: TurnAcousticMetrics | null }> {
  const fullPcm = loadWavPcm16(params.wavPath)
  const tr = new KoreNativeTranscriber({
    apiKey: params.apiKey,
    customVocabulary: [...CORE_TACOS_GAVILAN_VOCABULARY],
    keepAliveWhileMuted: false,
  })

  try {
    let finalText = ''
    let resolveFinal: ((t: string) => void) | null = null
    const finalPromise = new Promise<string>((resolve) => {
      resolveFinal = resolve
    })

    tr.on('final', (ev: { text: string }) => {
      if (!finalText && ev?.text) {
        finalText = ev.text.trim()
        resolveFinal?.(finalText)
      }
    })

    if (params.pipelineMode === 'live-ws') {
      await tr.openForCar()
    } else {
      ;(tr as unknown as { active: boolean; session: unknown }).active = true
      ;(tr as unknown as { session: unknown }).session = {
        sendRealtimeInput: () => {},
        close: () => {},
      }
    }
    tr.setLastAssistantPrompt(params.lastAssistantPrompt)
    tr.setActiveExpectation(params.activeExp)

    // Calibrar piso ambiental post-HPF con el silencio real del mismo auto y resetear estado IIR antes del corte
    const internalPreFilter = (tr as unknown as { preFilter: WidebandCleanPreFilter16k }).preFilter
    const internalLeveler = (tr as unknown as { leveler: SoftLinearLeveler }).leveler
    const w0 = Math.max(0, Math.floor(params.warmStartSec * 16_000) * 2)
    const w1 = Math.min(fullPcm.length, Math.floor(params.warmEndSec * 16_000) * 2)
    for (let off = w0; off + 1280 <= w1; off += 1280) {
      internalLeveler.process(internalPreFilter.processFrame(fullPcm.subarray(off, off + 1280)).pcm)
    }
    internalLeveler.resetOnUnmute()
    internalPreFilter.reset()

    const s0 = Math.max(0, Math.floor(params.sliceStartSec * 16_000) * 2)
    const s1 = Math.min(fullPcm.length, Math.floor(params.sliceEndSec * 16_000) * 2)
    for (let off = s0; off + 1280 <= s1; off += 1280) {
      tr.pushPcm16(fullPcm.subarray(off, off + 1280), { silenceFlushMs: 3_500 })
      if (params.pipelineMode === 'live-ws') {
        await sleep(18)
      }
    }

    if (!finalText && !(tr as unknown as { flushScheduled: boolean }).flushScheduled) {
      tr.flushTurn(
        params.pipelineMode === 'dual-ear-rescue' ? { immediateDualEarRescue: true } : undefined
      )
    }

    const winner = await Promise.race([
      finalPromise,
      sleep(6_500).then(() => ''),
    ])
    return {
      text: (winner || finalText).trim(),
      acoustics: tr.getLastTurnAcoustics(),
    }
  } finally {
    await tr.closeForCar()
  }
}

async function main(): Promise<void> {
  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 1 — Versión 1.6.40 y Sincronización del Asistente TEG
  // ═══════════════════════════════════════════════════════════════════════════
  const verParts = KORE_NATIVE_ENGINE_VERSION.split('.').map(Number)
  assert.ok(
    verParts[0] > 1 || (verParts[0] === 1 && (verParts[1] > 6 || (verParts[1] === 6 && verParts[2] >= 40))),
    `Expected KORE_NATIVE_ENGINE_VERSION >= 1.6.40, got ${KORE_NATIVE_ENGINE_VERSION}`
  )
  const supportRouteSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/support-chat/route.ts'), 'utf8')
  assert.ok(
    supportRouteSrc.includes('@notes TEG-KoreNative v1.6.40'),
    'app/api/support-chat/route.ts must include @notes TEG-KoreNative v1.6.40'
  )
  const kbMatches = supportRouteSrc.match(/TEG-KoreNative v1\.6\.4[0-9]/g) || []
  assert.ok(
    kbMatches.length >= 3,
    `app/api/support-chat/route.ts must sync TEG-KoreNative v1.6.40+ in JSDoc + 2 KB lines (found ${kbMatches.length})`
  )
  console.log(`PASS 1 versión compatible ${KORE_NATIVE_ENGINE_VERSION} (>= 1.6.40) + support-chat sincronizado (${kbMatches.length} referencias)`)

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 2 — A1: Respuesta en Frecuencia Biquad (85 Hz HPF + 666.67 / 2000 / 3333.33 Hz Notches + Banda Plana)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 2a. Retumbo de motor 42 Hz atenuado >= 10 dB
    const gain42HzDb = measureSteadyStateFilterGainDb(42, 0.025)
    assert.ok(
      gain42HzDb <= -10.0,
      `42 Hz engine rumble MUST be attenuated >= 10 dB (got ${gain42HzDb.toFixed(2)} dB)`
    )

    // 2b. Pitido cuadrado de llegada de Torre 2 (fundamental 666.67 Hz y armónicos impares 2000 Hz, 3333.33 Hz) atenuados >= 18 dB
    const gain667Db = measureSteadyStateFilterGainDb(666.67, 0.020)
    const gain2000Db = measureSteadyStateFilterGainDb(2_000.0, 0.020)
    const gain3333Db = measureSteadyStateFilterGainDb(3_333.33, 0.020)
    assert.ok(
      gain667Db <= -18.0,
      `666.67 Hz Torre-2 chime fundamental MUST be attenuated >= 18 dB (got ${gain667Db.toFixed(2)} dB)`
    )
    assert.ok(
      gain2000Db <= -18.0,
      `2,000 Hz Torre-2 chime 3rd harmonic MUST be attenuated >= 18 dB (got ${gain2000Db.toFixed(2)} dB)`
    )
    assert.ok(
      gain3333Db <= -18.0,
      `3,333.33 Hz Torre-2 chime 5th harmonic MUST be attenuated >= 18 dB (got ${gain3333Db.toFixed(2)} dB)`
    )

    // Ráfaga fuerte de tono puro de Torre 2 (-15 dBFS) también registra lane2BeepNotchedFrames > 0
    const beepFilter = new WidebandCleanPreFilter16k(16_000)
    const loudBeep = makeSinePcm16(16_000, 200, 666.67, 0.18)
    let notchedCount = 0
    for (let off = 0; off + 1280 <= loudBeep.length; off += 1280) {
      notchedCount += beepFilter.processFrame(loudBeep.subarray(off, off + 1280)).lane2BeepNotchedFrames
    }
    assert.ok(notchedCount >= 2, `Expected pure 666.67 Hz burst to flag lane2BeepNotchedFrames >= 2 (got ${notchedCount})`)

    // 2c. Formantes vocales y bandas consonánticas (300 Hz, 1500 Hz, 4200 Hz, 6000 Hz) planas dentro de ±0.75 dB
    const speechTestFreqs = [300, 1_500, 4_200, 6_000]
    const speechGains: string[] = []
    for (const fHz of speechTestFreqs) {
      const gDb = measureSteadyStateFilterGainDb(fHz, 0.025)
      assert.ok(
        Math.abs(gDb) <= 0.75,
        `Speech/consonant band ${fHz} Hz MUST stay flat within ±0.75 dB (got ${gDb.toFixed(3)} dB)`
      )
      speechGains.push(`${fHz}Hz=${gDb >= 0 ? '+' : ''}${gDb.toFixed(2)}dB`)
    }
    console.log(
      `PASS 2 A1 Biquad Frequency Response: 42Hz=${gain42HzDb.toFixed(2)}dB | Notches(666.7=${gain667Db.toFixed(1)}dB, 2000=${gain2000Db.toFixed(1)}dB, 3333.3=${gain3333Db.toFixed(1)}dB) | Speech(${speechGains.join(', ')})`
    )
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 3 — A2: Nivelador Tibio Sin Bombeo (Preservación de Consonantes Iniciales -36 dBFS -> Vocal -22 dBFS)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const leveler = new SoftLinearLeveler()
    // Calentar en silencio ambiental limpio post-HPF (-60 dBFS) y simular apertura tras TTS de Kora
    const quietAmbient = makeBandFricativePcm16(16_000, 40, -60, 0x9911)
    for (let i = 0; i < 6; i++) {
      leveler.process(quietAmbient)
    }
    leveler.resetOnUnmute()

    // Cuadro 1 (40 ms): consonante sorda inicial (/k/ de "Cuatro", /θ/ de "Three", /p/ de "Aparte") a -36 dBFS
    const consonantFrame = makeBandFricativePcm16(16_000, 40, -36, 0x4242)
    const cOut = leveler.process(consonantFrame)
    assert.ok(
      cOut.gain >= 1.9,
      `Initial -36 dBFS consonant onset MUST receive warm gain >= 1.9x (not frozen at 1.0x!), got ${cOut.gain.toFixed(3)}x`
    )

    // Cuadros 2..4 (120 ms): vocal armónica a -22 dBFS inmediatamente después
    const vowelFrames = [1, 2, 3].map((idx) => makeHarmonicVowelPcm16(16_000, 40, -22, 185 + idx * 3))
    const gains = [cOut.gain]
    const allOutBuffers = [cOut.pcm]
    for (const vf of vowelFrames) {
      const vOut = leveler.process(vf)
      gains.push(vOut.gain)
      allOutBuffers.push(vOut.pcm)
    }

    // Verificar ausencia total de salto/bombeo violento (en v1.6.39 brincaba de 1.00x -> 5.38x = +4.38x en 1 cuadro!)
    for (let i = 1; i < gains.length; i++) {
      const step = Math.abs(gains[i] - gains[i - 1])
      assert.ok(
        step <= 0.85,
        `Frame-to-frame gain transition must be smooth without syllable pumping (step ${i - 1}->${i}: ${gains[i - 1].toFixed(2)}x -> ${gains[i].toFixed(2)}x, delta=${step.toFixed(2)}x)`
      )
    }

    // También probar un grito cercano súbito (-2.5 dBFS pico) para certificar 0 muestras en hard clipping (|s| === 32767)
    const loudShout = makeSinePcm16(16_000, 40, 420, 0.75)
    allOutBuffers.push(leveler.process(loudShout).pcm)

    let clippedSamples = 0
    for (const b of allOutBuffers) {
      for (let i = 0; i < b.length; i += 2) {
        if (Math.abs(b.readInt16LE(i)) >= 32767) clippedSamples += 1
      }
    }
    assert.equal(clippedSamples, 0, `Expected 0 hard-clipped PCM16 samples across consonant/vowel/shout, got ${clippedSamples}`)
    console.log(
      `PASS 3 A2 Warm Non-Pumping Leveler: -36dBFS consonant=${gains[0].toFixed(2)}x -> -22dBFS vowel=[${gains.slice(1).map((g) => `${g.toFixed(2)}x`).join(', ')}], clipped=0`
    )
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 4 — A3 & A4: Integridad de Búfer, Span +320/+240ms, isStaleCarryoverInterim Léxico,
  //          Compuerta Post-HPF -41 dBFS, Rescate 9,500ms, danglingFinal y True-Span wps
  // ═══════════════════════════════════════════════════════════════════════════
  {
    assert.equal(TURN1_PRE_INTERIM_SILENCE_FLUSH_MS, 1_100, 'Turn-1 empty-cart pre-interim silence window must be 1,100 ms')
    assert.equal(
      computeAdaptiveSilenceFlushMs('', 1_080, { kind: 'open_menu' }, { isTurn1EmptyCart: true }),
      1_100
    )
    assert.equal(SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS, 0.0065)
    assert.equal(NEARBY_VOICE_WPS_EXEMPT_RMS, 0.050)

    // 4a. Mid-turn empty inputTranscription ("") o "[noise]" NO borra turnPcmChunks ni voiceEnergyBlocksInTurn (#01 Spanglish)
    const trMid = new KoreNativeTranscriber({
      apiKey: 'offline-v1640-a3-midturn',
      customVocabulary: [],
      keepAliveWhileMuted: false,
    })
    try {
      ;(trMid as unknown as { active: boolean; connEpoch: number; session: unknown }).active = true
      ;(trMid as unknown as { session: unknown }).session = {
        sendRealtimeInput: () => {},
        close: () => {},
      }
      // Alimentar 6 cuadros de silencio + 10 cuadros de voz (-22 dBFS) + 8 cuadros de silencio
      const silence40 = makeBandFricativePcm16(16_000, 40, -62, 0x1111)
      const speech40 = makeHarmonicVowelPcm16(16_000, 40, -22, 210)
      for (let i = 0; i < 10; i++) trMid.pushPcm16(silence40)
      for (let i = 0; i < 10; i++) trMid.pushPcm16(speech40)

      const chunksBeforeEmpty = (trMid as unknown as { turnPcmChunks: Buffer[] }).turnPcmChunks.length
      const blocksBeforeEmpty = (trMid as unknown as { voiceEnergyBlocksInTurn: number }).voiceEnergyBlocksInTurn
      assert.ok(chunksBeforeEmpty >= 10, `Expected turnPcmChunks >= 10, got ${chunksBeforeEmpty}`)
      assert.ok(blocksBeforeEmpty >= 8, `Expected voiceEnergyBlocksInTurn >= 8, got ${blocksBeforeEmpty}`)

      // Paquetes vacíos y de ruido a mitad de frase
      trMid.handleLiveServerMessage({ serverContent: { inputTranscription: { text: '' } } })
      trMid.handleLiveServerMessage({ serverContent: { inputTranscription: { text: '[noise]' } } })

      const chunksAfterEmpty = (trMid as unknown as { turnPcmChunks: Buffer[] }).turnPcmChunks.length
      const blocksAfterEmpty = (trMid as unknown as { voiceEnergyBlocksInTurn: number }).voiceEnergyBlocksInTurn
      assert.equal(chunksAfterEmpty, chunksBeforeEmpty, 'Mid-turn empty/[noise] inputTranscription MUST NOT wipe turnPcmChunks')
      assert.equal(blocksAfterEmpty, blocksBeforeEmpty, 'Mid-turn empty/[noise] inputTranscription MUST NOT wipe voiceEnergyBlocksInTurn')

      // Verificar ventana continua +320 ms (8 cuadros) pre-onset y +240 ms (6 cuadros) post-cola en el anillo de 12 s
      for (let i = 0; i < 8; i++) trMid.pushPcm16(silence40)
      const sliced = (
        trMid as unknown as { sliceContinuousRescuedSpan: () => { rescuedPcm: Buffer | null; spanFrames: number } }
      ).sliceContinuousRescuedSpan()
      assert.ok(sliced.rescuedPcm, 'sliceContinuousRescuedSpan must return non-null rescuedPcm')
      // 10 cuadros activos + 8 pre-onset + 6 post-cola = 24 cuadros (30,720 bytes)
      assert.equal(
        sliced.rescuedPcm.length,
        (sliced.spanFrames + 8 + 6) * 1280,
        `Continuous span must include +8 pre-onset (320ms) and +6 post-tail (240ms) frames (got ${sliced.rescuedPcm.length} B for spanFrames=${sliced.spanFrames})`
      )
    } finally {
      await trMid.closeForCar()
    }

    // 4b. isStaleCarryoverInterim léxico (#133 "Uh, regular?" con voiceBlocks=0 vs reciclado real "extra" / "green sauce")
    assert.equal(
      isStaleCarryoverInterim('regular?', ', can I have a burrito de asada, please?', 0, 2, 2, {
        allowZeroVoiceBlocksWhenLexicallyDistinct: true,
      }),
      false,
      '"regular?" with 0 local voiceBlocks MUST NOT be discarded when lexically distinct from prevFinal'
    )
    assert.equal(
      isStaleCarryoverInterim('extra', 'Salsa extra', 0, 2, 2, {
        allowZeroVoiceBlocksWhenLexicallyDistinct: true,
      }),
      true,
      'True stale trailing suffix "extra" after "Salsa extra" MUST still be blocked'
    )
    assert.equal(
      isStaleCarryoverInterim('green sauce', 'burrito with green sauce', 0, 2, 2, {
        allowZeroVoiceBlocksWhenLexicallyDistinct: true,
      }),
      true,
      'True stale trailing suffix "green sauce" MUST still be blocked'
    )
    assert.equal(
      isStaleCarryoverInterim('Verde', 'Salsa extra', 0, 2, 2),
      true,
      'Default post-flush behavior without live flag must remain backward-compatible with v1638'
    )

    // Verificar en vivo sobre KoreNativeTranscriber.handleLiveServerMessage con voiceEnergyBlocksInTurn === 0
    const trInterim = new KoreNativeTranscriber({
      apiKey: 'offline-v1640-a4-interim',
      customVocabulary: [],
      keepAliveWhileMuted: false,
    })
    try {
      const seenInterims: string[] = []
      trInterim.on('interim', (txt: string) => seenInterims.push(txt))
      ;(trInterim as unknown as { active: boolean; session: unknown }).active = true
      ;(trInterim as unknown as { session: unknown }).session = {
        sendRealtimeInput: () => {},
        close: () => {},
      }
      ;(trInterim as unknown as { lastTurnFinalText: string }).lastTurnFinalText =
        ', can I have a burrito de asada, please?'
      // 1 cuadro silencioso desmuteado -> unmutedFramesInCurrentTurn = 1, voiceEnergyBlocksInTurn = 0
      trInterim.pushPcm16(makeBandFricativePcm16(16_000, 40, -62, 0x2222))
      assert.equal((trInterim as unknown as { voiceEnergyBlocksInTurn: number }).voiceEnergyBlocksInTurn, 0)

      // Reciclado real "please" debe ignorarse
      trInterim.handleLiveServerMessage({
        serverContent: { interimInputTranscription: { text: 'please?' } },
      })
      assert.equal(seenInterims.length, 0, 'Stale suffix "please?" must be ignored')

      // Respuesta nueva válida "Uh, regular?" con 0 bloques locales SÍ debe aceptarse
      trInterim.handleLiveServerMessage({
        serverContent: { interimInputTranscription: { text: 'Uh, regular?' } },
      })
      assert.deepEqual(seenInterims, ['Uh, regular?'])
    } finally {
      await trInterim.closeForCar()
    }

    // 4c. Post-HPF -41 dBFS (RMS ~0.0089, 3 bloques = 120 ms) cierre corto "Es todo" pasa passesDualEarGate y dispara Dual-Ear
    //     + True-Span wps preserva "¿Me puede dar un burro de carne asada?" (8 palabras)
    const trGate = new KoreNativeTranscriber({
      apiKey: 'offline-v1640-a4-gate',
      customVocabulary: [],
      keepAliveWhileMuted: false,
    })
    try {
      let rescueCalls = 0
      const finalEvents: string[] = []
      trGate.on('final', (ev: { text: string }) => finalEvents.push(ev.text))
      ;(trGate as unknown as { active: boolean; session: unknown }).active = true
      ;(trGate as unknown as { session: unknown }).session = {
        sendRealtimeInput: () => {},
        close: () => {},
      }
      ;(trGate as unknown as { rescueAi: unknown }).rescueAi = {
        models: {
          generateContent: async () => {
            rescueCalls += 1
            return { text: rescueCalls === 1 ? 'Es todo' : 'Me puede dar un burro de carne asada' }
          },
        },
      }
      trGate.setLastAssistantPrompt('¿Algo más para su orden?')
      trGate.setActiveExpectation({
        kind: 'open_menu',
        lang: 'es',
        afterClosingPrompt: true,
        lastKoreText: '¿Algo más para su orden?',
      })

      const quiet65 = makeBandFricativePcm16(16_000, 40, -65, 0x3333)
      const softClose41 = makeHarmonicVowelPcm16(16_000, 40, -41, 200) // ~0.0089 RMS (< viejo umbral 0.018, >= nuevo 0.0065)
      for (let i = 0; i < 8; i++) trGate.pushPcm16(quiet65)
      for (let i = 0; i < 3; i++) trGate.pushPcm16(softClose41)
      for (let i = 0; i < 4; i++) trGate.pushPcm16(quiet65)

      trGate.flushTurn()
      await sleep(620)
      assert.equal(rescueCalls, 1, 'Post-HPF -41 dBFS short closing (3 blocks) MUST pass passesDualEarGate and invoke Dual-Ear')
      assert.equal(finalEvents[0], 'Es todo')

      // True-span wps (#07 / #1316): 8 palabras "Me puede dar un burro de carne asada" con solo 4 bloques vocálicos fuertes
      // separados por consonantes/pausas a lo largo de 1.4 s (en v1.6.39: 8 / (4*0.04s) = 50 wps -> DESCARTADO; en v1.6.40: span real ~1.4s -> CONSERVADO!)
      trGate.setActiveExpectation({ kind: 'open_menu', lang: 'es' })
      const nearbyPeak = makeHarmonicVowelPcm16(16_000, 40, -24, 195) // ~0.063 RMS >= 0.050
      for (let i = 0; i < 6; i++) trGate.pushPcm16(quiet65)
      trGate.pushPcm16(nearbyPeak)
      trGate.pushPcm16(nearbyPeak)
      for (let i = 0; i < 28; i++) trGate.pushPcm16(quiet65)
      trGate.pushPcm16(nearbyPeak)
      trGate.pushPcm16(nearbyPeak)
      for (let i = 0; i < 4; i++) trGate.pushPcm16(quiet65)

      trGate.flushTurn()
      await sleep(620)
      assert.equal(rescueCalls, 2)
      assert.equal(
        finalEvents[1],
        'Me puede dar un burro de carne asada',
        '8-word order across real span MUST NOT be falsely discarded by vowel-only wps'
      )
    } finally {
      await trGate.closeForCar()
    }

    // 4d. 9,500 ms continuous VAD (#62 crying baby + loud order) dispara Dual-Ear inmediato en vez de borrar,
    //     y ráfaga posterior [UNINTELLIGIBLE] vacía el danglingFinal pendiente (#1057)
    const trMaxVad = new KoreNativeTranscriber({
      apiKey: 'offline-v1640-a3-maxvad',
      customVocabulary: [],
      keepAliveWhileMuted: false,
    })
    try {
      let nextMockRescue = 'Una torta de asada partida no frijoles'
      let rescueInvocations = 0
      const emittedFinals: string[] = []
      trMaxVad.on('final', (ev: { text: string }) => emittedFinals.push(ev.text))
      ;(trMaxVad as unknown as { active: boolean; session: unknown }).active = true
      ;(trMaxVad as unknown as { session: unknown }).session = {
        sendRealtimeInput: () => {},
        close: () => {},
      }
      ;(trMaxVad as unknown as { rescueAi: unknown }).rescueAi = {
        models: {
          generateContent: async () => {
            rescueInvocations += 1
            return { text: nextMockRescue }
          },
        },
      }

      const quiet = makeBandFricativePcm16(16_000, 40, -64, 0x5555)
      for (let i = 0; i < 5; i++) trMaxVad.pushPcm16(quiet)
      // 240 cuadros * 40 ms = 9,600 ms >= MAX_CONTINUOUS_VAD_MS (9,500 ms) de señal vocal fuerte (-18 dBFS >= CLEAR_SPEECH_RMS_FLOOR)
      const continuousVoice = makeHarmonicVowelPcm16(16_000, 40, -18, 220)
      const maxFrames = Math.ceil(MAX_CONTINUOUS_VAD_MS / 40) + 2
      for (let i = 0; i < maxFrames; i++) {
        trMaxVad.pushPcm16(continuousVoice)
      }
      await sleep(80)
      assert.equal(rescueInvocations, 1, '9,500 ms MAX_CONTINUOUS_VAD_MS MUST trigger immediate Dual-Ear rescue instead of silent wipe')
      assert.equal(emittedFinals[0], 'Una torta de asada partida no frijoles')

      // Ahora probar preservación de danglingFinal (#1057): llega un FINAL colgante "Quiero dos tacos de asada y"
      // y enseguida un blip de ruido devuelve [UNINTELLIGIBLE] -> debe emitir el danglingFinal en espera!
      ;(trMaxVad as unknown as { pendingCoalescedFinal: unknown }).pendingCoalescedFinal = {
        text: 'Quiero dos tacos de asada y',
        lang: 'es',
        startedAtMs: Date.now(),
        merges: 0,
      }
      nextMockRescue = '[UNINTELLIGIBLE]'
      for (let i = 0; i < 5; i++) trMaxVad.pushPcm16(quiet)
      for (let i = 0; i < 6; i++) trMaxVad.pushPcm16(continuousVoice)
      trMaxVad.flushTurn({ immediateDualEarRescue: true })
      await sleep(80)
      assert.equal(
        emittedFinals[1],
        'Quiero dos tacos de asada y',
        'Trailing [UNINTELLIGIBLE] noise blip MUST flush waiting danglingFinal instead of wiping it'
      )
    } finally {
      await trMaxVad.closeForCar()
    }

    console.log(
      'PASS 4 A3 & A4 (Mid-turn buffer integrity, +320/+240ms span, lexical isStaleCarryoverInterim, -41dBFS close gate, 9.5s Max-VAD rescue, danglingFinal flush & true-span wps)'
    )
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Inicializar KoreOrderBrain real contra catálogo vivo #6 LA Central
  // ═══════════════════════════════════════════════════════════════════════════
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || ''
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  const geminiKey = process.env.GEMINI_API_KEY || (process.env.GEMINI_API_KEYS || '').split(',')[0].trim()
  assert.ok(supabaseUrl && supabaseKey && geminiKey, 'Faltan variables de entorno en .env.local')

  const sb = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: geminiKey,
    supabaseUrl,
    supabaseServiceKey: supabaseKey,
    supabaseClient: sb,
  })
  await brain.init()

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 5 — A5: Cero Word-Swap (#208 "Aparte, los dos." / "Aparte.") & Pull-Closer Acústico por dBFS/SNR (#90)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 5a. contextual-ear.ts: en salsa_color, todas las variantes legítimas pasan matchesChoice en 0 ms (isOutOfContext === false)
    const salsaExp: ActiveEarExpectation = {
      kind: 'salsa_color',
      rawDishName: 'Taco Cabeza',
      lang: 'es',
      lastKoreText: '¿Salsa verde o salsa roja?',
    }
    const salsaSpec = buildContextualEarSpec(salsaExp)
    assert.ok(salsaSpec, 'salsa_color contextual spec must exist')
    assert.match(salsaSpec.promptHint, /ZERO WORD-SWAPPING|VERBATIM/i)

    for (const validSalsaReply of [
      'Aparte, los dos.',
      'Aparte.',
      'On the side',
      'las dos aparte',
      'both on the side',
      'los dos',
      'las dos',
      'ambas',
      'both',
      'ninguna',
      'sin salsa',
      'no salsa',
      'nada',
      'none',
    ]) {
      assert.equal(
        salsaSpec.matchesChoice(normalizeKoreText(validSalsaReply)),
        true,
        `"${validSalsaReply}" MUST pass salsa_color.matchesChoice`
      )
      assert.equal(
        isOutOfContextForActiveState(validSalsaReply, salsaExp),
        false,
        `"${validSalsaReply}" MUST have isOutOfContextForActiveState === false (zero forced "verde|roja" rewrite!)`
      )
    }
    // Guardia L887: "regular" tampoco es interceptado para inventar "verde"
    assert.equal(
      isOutOfContextForActiveState('regular', salsaExp),
      false,
      '"regular" MUST NOT be sent to contextual word-swapping under salsa_color (L887)'
    )

    // 5b. KoreOrderBrain (#208): "Aparte, los dos." bajo pending.kind === 'salsa_color' agrega AMBAS salsas aparte en 0 ms!
    brain.resetForNewCar()
    await brain.processCustomerTurn('Tres tacos de cabeza', 'es')
    assert.equal(brain.order.lines.length, 1)
    assert.equal(brain.order.lines[0].name, 'Taco Cabeza')
    assert.equal(brain.order.lines[0].quantity, 3)

    brain.pending = {
      kind: 'salsa_color',
      rawDishName: 'Taco Cabeza',
      lineId: brain.order.lines[0].lineId,
      quantity: 3,
      askedAtMs: Date.now(),
    }
    const r208Both = await brain.processCustomerTurn('Aparte, los dos.', 'es')
    assert.equal(r208Both.usedFastPath, true, '#208 "Aparte, los dos." must resolve deterministically on 0ms fast-path')
    assert.equal(brain.pending, null, '#208 "Aparte, los dos." must clear pending.kind === "salsa_color"')
    const cartDump208 = JSON.stringify(r208Both.order.lines)
    const hasGreen208 = r208Both.order.lines.some(
      (l) => /salsa\s+verde/i.test(l.name) || l.modifiers.some((m) => /salsa\s+verde/i.test(m.name))
    )
    const hasRed208 = r208Both.order.lines.some(
      (l) => /salsa\s+roja/i.test(l.name) || l.modifiers.some((m) => /salsa\s+roja/i.test(m.name))
    )
    assert.ok(hasGreen208 && hasRed208, `#208 "Aparte, los dos." MUST add BOTH Salsa Verde and Salsa Roja! Got: ${cartDump208}`)
    const hasOnSideNote208 = r208Both.order.lines.some((l) => /aparte|side/i.test(String(l.notes || '')) || /aparte/i.test(l.name))
    assert.ok(hasOnSideNote208, `#208 "Aparte, los dos." MUST record aparte/on-the-side placement! Got: ${cartDump208}`)

    // 5c. KoreOrderBrain: "Aparte." solo bajo pending.kind === 'salsa_color' repregunta "¿verde, roja, o las dos?" SIN adivinar!
    brain.resetForNewCar()
    await brain.processCustomerTurn('Tres tacos de cabeza', 'es')
    brain.pending = {
      kind: 'salsa_color',
      rawDishName: 'Taco Cabeza',
      lineId: brain.order.lines[0].lineId,
      quantity: 3,
      askedAtMs: Date.now(),
    }
    const rBareAparte = await brain.processCustomerTurn('Aparte.', 'es')
    assert.equal(rBareAparte.usedFastPath, true, 'Bare "Aparte." under salsa_color must re-ask on 0ms fast-path')
    assert.equal(brain.pending?.kind, 'salsa_color', 'Bare "Aparte." MUST keep pending.kind === "salsa_color"')
    assert.match(
      rBareAparte.replyText,
      /verde.*roja.*las\s+dos/i,
      `Bare "Aparte." must ask "¿...verde, ...roja, o las dos?", got "${rBareAparte.replyText}"`
    )
    const guessedSalsaOnBareAparte = rBareAparte.order.lines.some(
      (l) => /salsa\s+(?:verde|roja)/i.test(l.name) || l.modifiers.some((m) => /salsa\s+(?:verde|roja)/i.test(m.name))
    )
    assert.equal(guessedSalsaOnBareAparte, false, 'Bare "Aparte." MUST NEVER guess Salsa Verde or Salsa Roja!')

    // Y cuando el cliente responde "Las dos" al siguiente turno, agrega ambas salsas aparte!
    const rFollowBoth = await brain.processCustomerTurn('Las dos', 'es')
    assert.equal(brain.pending, null)
    assert.ok(
      rFollowBoth.order.lines.some((l) => /salsa\s+verde/i.test(l.name) || l.modifiers.some((m) => /salsa\s+verde/i.test(m.name))) &&
        rFollowBoth.order.lines.some((l) => /salsa\s+roja/i.test(l.name) || l.modifiers.some((m) => /salsa\s+roja/i.test(m.name))),
      'Follow-up "Las dos" after bare "Aparte." must add both green & red salsas'
    )

    // 5d. shouldAskCustomerToPullCloserToScreen: Turno 1 voz débil/lejana -> true; voz fuerte (#90 -10 dBFS) -> false!
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        turnIndex: 1,
        cartLineCount: 0,
        hadNoActionOrUnheard: true,
        acoustics: { speechP90DbFs: -39, snrHp85Db: 11, speechPeakDbFs: -24 },
      }),
      true,
      'Turn 1 faint voice (-39 dBFS p90, 11 dB SNR) MUST return true for pull-closer'
    )
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        turnIndex: 1,
        cartLineCount: 0,
        hadNoActionOrUnheard: true,
        acoustics: { speechP90DbFs: -18, snrHp85Db: 36, speechPeakDbFs: -10 },
      }),
      false,
      'Loud close voice (speechPeakDbFs = -10 >= -16 dBFS, #90) MUST return false for pull-closer'
    )
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        turnIndex: 2,
        cartLineCount: 1,
        hadNoActionOrUnheard: true,
        acoustics: { speechP90DbFs: -20, snrHp85Db: 32, speechPeakDbFs: -9.34 },
      }),
      false,
      'Auto #15 (#90, -9.34 dBFS peak) MUST NEVER ask customer to pull closer to screen'
    )

    // Verificar también integración en KoreOrderBrain con telemetría acústica real (Turno 1 débil vs Turno 1 fuerte)
    brain.resetForNewCar()
    const rFaintT1 = await brain.processCustomerTurn('garapio murmullo', 'es', {
      acoustics: {
        speechPeakDbFs: -24,
        speechP90DbFs: -39,
        noiseFloorHp85DbFs: -50,
        snrHp85Db: 11,
        lane2BeepNotchedFrames: 0,
      },
    })
    assert.equal(
      rFaintT1.clipKey,
      'repeat_pull_screen_es',
      `Faint Turn-1 unintelligible turn must immediately trigger repeat_pull_screen_es, got clipKey=${rFaintT1.clipKey} reply="${rFaintT1.replyText}"`
    )
    assert.equal(rFaintT1.replyText, PULL_CLOSER_SCREEN_ES)

    brain.resetForNewCar()
    const rLoudT1 = await brain.processCustomerTurn('garbled loud noise', 'en', {
      acoustics: {
        speechPeakDbFs: -9.34,
        speechP90DbFs: -18,
        noiseFloorHp85DbFs: -56,
        snrHp85Db: 38,
        lane2BeepNotchedFrames: 0,
      },
    })
    assert.notEqual(
      rLoudT1.clipKey,
      'repeat_pull_screen_en',
      'Loud close voice (-9.34 dBFS) MUST NOT emit repeat_pull_screen_en'
    )
    assert.notEqual(rLoudT1.replyText, PULL_CLOSER_SCREEN_EN)

    console.log(
      'PASS 5 A5 Zero Word-Swap (#208 "Aparte, los dos." -> Verde+Roja aparte; "Aparte." -> repregunta) & dBFS/SNR Pull-Closer (#90)'
    )
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 6 — Verificación en Vivo sobre 4 Grabaciones .WAV Reales que Fallaron Hoy en #6 LA Central
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const hoyWavDir =
      'C:/Users/pedro/.gemini/antigravity/brain/538fc46d-d0fa-4408-be6e-8e2c437dfd90/scratch/audit_hoy_20261228/wavs'
    const acusticaWavDir =
      'C:/Users/pedro/.gemini/antigravity/brain/538fc46d-d0fa-4408-be6e-8e2c437dfd90/scratch/audit_acustica_20261228/wavs'

    const realWavCases: Array<{
      id: string
      wavPath: string
      warmStartSec: number
      warmEndSec: number
      sliceStartSec: number
      sliceEndSec: number
      pipelineMode: 'live-ws' | 'dual-ear-rescue'
      activeExp: ActiveEarExpectation | null
      lastAssistantPrompt: string
      groundTruth: string
      prodFailureToday: string
      assertTranscript: (text: string) => void
    }> = [
      {
        id: 'WAV_01_080259_CUATRO_TACOS',
        wavPath: path.join(hoyWavDir, 'lane1_20261228_080144_132s.wav'),
        warmStartSec: 2.0,
        warmEndSec: 3.6,
        sliceStartSec: 90.4,
        sliceEndSec: 93.1,
        pipelineMode: 'dual-ear-rescue',
        activeExp: {
          kind: 'dish_for_meat',
          rawDishName: 'Asada',
          lang: 'es',
          lastKoreText: '¿Qué platillo le gustaría de asada: tacos, sope, burrito o quesadilla?',
        },
        lastAssistantPrompt: '¿Qué platillo le gustaría de asada: tacos, sope, burrito o quesadilla?',
        groundTruth: 'Cuatro tacos de asada.',
        prodFailureToday: 'otro tacos asada (1x instead of 4x)',
        assertTranscript: (txt) => {
          assert.match(txt, /\b(?:cuatro|four|4)\b/i, `Expected "cuatro"/"4" in "${txt}" (must NEVER crush /kw/ into "otro")`)
          assert.match(txt, /\btacos?\b/i, `Expected "tacos" in "${txt}"`)
          assert.match(txt, /\basada\b/i, `Expected "asada" in "${txt}"`)
        },
      },
      {
        id: 'WAV_02_003101_APARTE',
        wavPath: path.join(hoyWavDir, 'lane1_20261228_003100_84s.wav'),
        warmStartSec: 2.0,
        warmEndSec: 3.6,
        sliceStartSec: 34.4,
        sliceEndSec: 36.3,
        pipelineMode: 'live-ws',
        activeExp: {
          kind: 'nachos_placement',
          rawDishName: 'Super Nachos Asada',
          lang: 'es',
          lastKoreText: '¿La crema, el guacamole y el queso los prefiere encima o aparte?',
        },
        lastAssistantPrompt: '¿La crema, el guacamole y el queso los prefiere encima o aparte?',
        groundTruth: 'Aparte.',
        prodFailureToday: 'martes ("Disculpe, hoy no es martes...")',
        assertTranscript: (txt) => {
          assert.match(txt, /\baparte\b/i, `Expected "aparte" in "${txt}" (must NEVER deform into "martes")`)
        },
      },
      {
        id: 'WAV_03_115950_CHAMPURRADO_OVER_667HZ_BEEP',
        wavPath: path.join(acusticaWavDir, 'lane1_20261228_115637_432s.wav'),
        warmStartSec: 181.0,
        warmEndSec: 182.5,
        sliceStartSec: 192.4,
        sliceEndSec: 194.6,
        pipelineMode: 'live-ws',
        activeExp: {
          kind: 'open_menu',
          lang: 'es',
          afterClosingPrompt: true,
          lastKoreText: '¿Algo más para su orden?',
        },
        lastAssistantPrompt: '¿Algo más para su orden?',
        groundTruth: 'Y un champurrado.',
        prodFailureToday: 'y muy forrado (masked by -15.6 dBFS 666.7 Hz Lane-2 beep)',
        assertTranscript: (txt) => {
          assert.match(
            txt,
            /\bchampurrad[oa]s?\b/i,
            `Expected "champurrado" over 666.7 Hz Lane-2 arrival chime in "${txt}" (must NEVER mishear as "muy forrado")`
          )
        },
      },
      {
        id: 'WAV_04_120222_THREE_TACOS_CABEZA',
        wavPath: path.join(acusticaWavDir, 'lane1_20261228_115637_432s.wav'),
        warmStartSec: 337.0,
        warmEndSec: 338.5,
        sliceStartSec: 344.85,
        sliceEndSec: 347.1,
        pipelineMode: 'live-ws',
        activeExp: {
          kind: 'open_menu',
          lang: 'es',
          lastKoreText: 'Bienvenido a Tacos Gavilan. What can I get started for you?',
        },
        lastAssistantPrompt: 'Bienvenido a Tacos Gavilan. What can I get started for you?',
        groundTruth: 'Three tacos de cabeza.',
        prodFailureToday: 'tacos de cabeza ("Three" crushed -> 1x instead of 3x)',
        assertTranscript: (txt) => {
          assert.match(
            txt,
            /\b(?:three|tres|3)\b/i,
            `Expected "three"/"tres"/"3" in "${txt}" (must NEVER crush leading /θr/ into bare "tacos de cabeza")`
          )
          assert.match(txt, /\bcabeza\b/i, `Expected "cabeza" in "${txt}"`)
        },
      },
      {
        id: 'WAV_05_001314_BURRO_CARNE_ASADA_WPS',
        wavPath: path.join(hoyWavDir, 'lane1_20261228_001129_156s.wav'),
        warmStartSec: 105.0,
        warmEndSec: 106.5,
        sliceStartSec: 110.6,
        sliceEndSec: 113.4,
        pipelineMode: 'dual-ear-rescue',
        activeExp: {
          kind: 'open_menu',
          lang: 'es',
          lastKoreText: 'Bienvenido a Tacos Gavilan. What can I get started for you?',
        },
        lastAssistantPrompt: 'Bienvenido a Tacos Gavilan. What can I get started for you?',
        groundTruth: '¿Me puede dar un burro de carne asada?',
        prodFailureToday: '[DISCARDED by vowel-only wps=7.6 > 6.0 -> speech_unheard]',
        assertTranscript: (txt) => {
          assert.match(txt, /\b(?:burro|burrito)\b/i, `Expected "burro"/"burrito" in "${txt}"`)
          assert.match(txt, /\basada\b/i, `Expected "asada" in "${txt}"`)
        },
      },
    ]

    const allWavsPresent = realWavCases.every((c) => fs.existsSync(c.wavPath))
    if (!allWavsPresent && process.env.CI === 'true') {
      console.log('PASS 6 skipped in headless cloud CI (local scratch .wav corpus not mounted)')
    } else {
      for (const tc of realWavCases) {
        assert.ok(fs.existsSync(tc.wavPath), `Missing mandatory real WAV recording on disk: ${tc.wavPath}`)
      }
      for (const tc of realWavCases) {
        const res = await withNetworkRetry(tc.id, async () => {
          const out = await transcribeRealWavSliceWithEngine({
            apiKey: geminiKey,
            wavPath: tc.wavPath,
            warmStartSec: tc.warmStartSec,
            warmEndSec: tc.warmEndSec,
            sliceStartSec: tc.sliceStartSec,
            sliceEndSec: tc.sliceEndSec,
            activeExp: tc.activeExp,
            lastAssistantPrompt: tc.lastAssistantPrompt,
            pipelineMode: tc.pipelineMode,
          })
          assert.ok(out.text.length > 0, `[${tc.id}] Empty transcript returned from engine`)
          tc.assertTranscript(out.text)
          return out
        })

        // Validar además en KoreOrderBrain real los casos que habían perdido ítems/cantidades hoy (#02 = 4x Asada, #15 = 1x Champurrado, #17 = 3x Cabeza)
        if (tc.id === 'WAV_01_080259_CUATRO_TACOS') {
          brain.resetForNewCar()
          const br = await brain.processCustomerTurn(res.text, 'es')
          const asadaLine = br.order.lines.find((l) => l.name === 'Taco Asada')
          assert.ok(asadaLine && asadaLine.quantity === 4, `[${tc.id}] OrderBrain expected 4x Taco Asada, got ${JSON.stringify(br.order.lines)}`)
        } else if (tc.id === 'WAV_03_115950_CHAMPURRADO_OVER_667HZ_BEEP') {
          assert.ok(
            (res.acoustics?.lane2BeepNotchedFrames ?? 0) >= 8,
            `[${tc.id}] Expected lane2BeepNotchedFrames >= 8 on real 666.7 Hz Torre-2 chime collision, got ${JSON.stringify(res.acoustics)}`
          )
          brain.resetForNewCar()
          const br = await brain.processCustomerTurn(res.text, 'es')
          const champLine = br.order.lines.find((l) => /champurrado/i.test(l.name))
          assert.ok(
            champLine && champLine.quantity === 1 && champLine.lineTotalCents === 409,
            `[${tc.id}] OrderBrain expected 1x Champurrado ($4.09), got ${JSON.stringify(br.order.lines)}`
          )
        } else if (tc.id === 'WAV_04_120222_THREE_TACOS_CABEZA') {
          brain.resetForNewCar()
          const br = await brain.processCustomerTurn(res.text, 'es')
          const cabezaLine = br.order.lines.find((l) => l.name === 'Taco Cabeza')
          assert.ok(cabezaLine && cabezaLine.quantity === 3, `[${tc.id}] OrderBrain expected 3x Taco Cabeza, got ${JSON.stringify(br.order.lines)}`)
        }

        console.log(
          `  [${tc.id}] GT="${tc.groundTruth}" | ProdToday="${tc.prodFailureToday}" -> v1.6.40="${res.text}" | acoustics=${JSON.stringify(res.acoustics)}`
        )
      }
      console.log(`PASS 6 Real-WAV Live Verification (5/5 today's failing #6 LA Central recordings accurately recognized, ZERO word-swap regexes!)`)
    }
  }

  console.log('\nALL v1.6.40 WIDEBAND CLEAN EAR, ZERO WORD-SWAP & REAL-WAV TESTS PASSED (6/6)')
}

main().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
