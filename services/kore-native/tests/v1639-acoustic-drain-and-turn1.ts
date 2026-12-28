/**
 * @module services/kore-native/tests/v1639-acoustic-drain-and-turn1
 * @description Suite de verificación forense integral y cero-regresión para `TEG-KoreNative v1.6.39`
 *   (Auditoría 100 % Audio Real corte 5:30 PM en `#6 LA Central` — 11 archivos WAV / 16 autos reales en Torre 1):
 *
 *   - **PASS 1 — Versión & TEG Assistant Sync**:
 *     * `KORE_NATIVE_ENGINE_VERSION === '1.6.39'` y `app/api/support-chat/route.ts` sincronizado con `TEG-KoreNative v1.6.39`.
 *   - **PASS 2 — `P0-1a` Drenaje Acústico Físico Bocina→Micrófono de `360 ms` (`#570` y `#667`)**:
 *     * Tras `refRms = 0.035 >= 0.006` (TTS activo de Kora), los primeros `9` cuadros (`360 ms`,
 *       `SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES = 9`) con `refRms < 0.006` se drenan (`getMutedSilentTailCount() === 0`
 *       durante los cuadros `1..9`), mientras que los cuadros `10..14` (`5` cuadros = `200 ms`,
 *       `SILENT_TAIL_PREROLL_MAX_CHUNKS = 5`) SÍ se capturan y re-inyectan íntegros en `setMuted(false)`.
 *   - **PASS 3 — `P0-1b` Escudo Anti-Auto-Eco `stripRecentKoreSelfEchoFromTranscript` (`#570`, `#667`, `#632`)**:
 *     * Auto #2 (`#570`): Kora dijo `"Perfecto, 1 sope de asada. ¿Qué más le pongo?"` -> transcripción
 *       `"¿Qué más le pongo? Un horchata grande."` (`1800 ms` después) -> recorta `"¿Qué más le pongo?"`, conserva
 *       `"Un horchata grande."` (`isPureSelfEcho: false`, `strippedEcho: true`), cero falso positivo en
 *       `detectKoreCashierVerbalTakeoverCue` y `KoreOrderBrain` / `KoreLaneRunner` agrega `1x Large Horchata`.
 *     * Auto #16 (`#667`): Kora dijo `"Any drink or dessert?"` -> `"dessert"` (`900 ms`) -> `isPureSelfEcho === true` (`0 ms`).
 *     * Auto #12 (`#632`): Kora dijo `"¿Algo de tomar o algún postre?"` -> `"¿Postre?"` (`800 ms`) -> `isPureSelfEcho === true` (`0 ms`).
 *     * Guardia Cero-Regresión: respuestas válidas de cliente (`"Harina"`, `"Roja"`, `"Super"`, `"No"`, `"Maíz"`, `"Verde"`,
 *       `"Grande"`, `"Asada"`, `"Sí"`) JAMÁS se tratan como auto-eco aunque la pregunta de Kora termine en esa opción.
 *   - **PASS 4 — `P0-2` Signo `¿` Inicial en Español, Pausas de Turno 1 y Cantidad Suelta (`#585` y `#610`)**:
 *     * `"¿Me das"` y `"¿Me puedes dar"` con `¿` inicial activan `hold:open_filler_breath` (`replyText === ''`).
 *     * Con carrito vacío y sin `pending`, `"Sí."` y `"Sorry,"` aislados en Turno 1 activan `hold:open_filler_breath`
 *       (`replyText === ''`), mientras que `"Sí"` con líneas en carrito o `pending` activo NO se retiene.
 *     * Con carrito vacío, `"tres"` responde `"Claro, ¿tres de qué platillo le gustaría..."` (JAMÁS `"ordenar de tres"`)
 *       y el siguiente turno `"super burritos de asada"` agrega `3x Super Burrito Asada` (`$35.07` USD).
 *   - **PASS 5 — `P1-1` `"Beef. Hello?"` Fast-Path (`#567`), Reemplazo de Familia `"Pues... ¡Mulitas!"` (`#580`) y `"free tacos"` (`#575`)**:
 *     * `#567`: `"Super burrito"` (`pending.kind === 'meat'`) -> `"Beef. Hello?"` resuelve `1x Super Burrito Asada` (`$11.69` USD)
 *       en `< 50 ms` (`usedFastPath === true`); `"Hello?"` aislado NO agrega carne.
 *     * `#580`: `"Dos super burritos de asada"` -> `"Pues... ¡Mulitas!"` reemplaza en sitio por `2x Super Mulita Asada`
 *       (`$11.98` USD, `lines.length === 1`, sin `"¿de qué carne?"`); `"Y dos mulitas de pollo"` (aditivo) agrega una 2.ª línea.
 *     * `#575`: `"Yes, we have free tacos de buche"` / `"Yes, let me have free tacos de buche"` -> `3x Taco Buche` (`$6.87` USD),
 *       mientras `"Do you have free tacos?"` permanece como pregunta (`0` ítems agregados).
 *
 * @businessRules
 * - Ejecuta contra `KoreOrderBrain` real y el catálogo vivo de `#6 LA Central` en modo 100 % solo lectura (cero escrituras en DB).
 * - Todos los importes en centavos enteros de dólar estadounidense (`USD`).
 *
 * @dataFlow
 * - `.env.local` -> Supabase `#6 LA Central` (read-only menu) + `KoreOrderBrain` / `KoreNativeTranscriber` / `KoreLaneRunner`.
 *
 * @notes
 * - Ejecutar con: `npx tsx services/kore-native/tests/v1639-acoustic-drain-and-turn1.ts`
 */

import '../engine/env'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { detectKoreCashierVerbalTakeoverCue } from '../../../lib/drive-thru-kore-order'
import {
  normalizeAsrOrderPhrases,
  OPEN_FILLER_STARTER_RE,
  STRAY_SINGLE_ARTICLE_RE,
} from '../engine/asr-normalizer'
import {
  KoreLaneRunner,
  parseCliConfig,
  stripRecentKoreSelfEchoFromTranscript,
} from '../engine/index'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  KoreNativeTranscriber,
  SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES,
  SILENT_TAIL_MAX_REF_RMS,
  SILENT_TAIL_PREROLL_MAX_CHUNKS,
} from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'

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

/** Genera un cuadro PCM16 mono de duración y RMS controlados para pruebas deterministas del Transcriber. */
function makePcm16Mono(sampleRate: number, durationMs: number, targetRms: number, freqHz = 240): Buffer {
  const samples = Math.max(1, Math.round((sampleRate * durationMs) / 1000))
  const buf = Buffer.alloc(samples * 2)
  const peakAmp = Math.min(32767, Math.max(0, Math.round(targetRms * Math.SQRT2 * 32768)))
  for (let i = 0; i < samples; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * peakAmp)
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, s)), i * 2)
  }
  return buf
}

async function main(): Promise<void> {
  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 1 — Versión >= 1.6.39 y Sincronización del Asistente TEG
  // ═══════════════════════════════════════════════════════════════════════════
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:39|[4-9]\d)$/)
  const supportRouteSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/support-chat/route.ts'), 'utf8')
  assert.ok(
    supportRouteSrc.includes('@notes TEG-KoreNative v1.6.39'),
    'app/api/support-chat/route.ts must include @notes TEG-KoreNative v1.6.39'
  )
  const kbMatches = supportRouteSrc.match(/TEG-KoreNative v1\.6\.(?:39|[4-9]\d)/g) || []
  assert.ok(
    kbMatches.length >= 2,
    `app/api/support-chat/route.ts must sync TEG-KoreNative >= v1.6.39 in JSDoc + KB lines (found ${kbMatches.length})`
  )
  console.log(`PASS 1 versión compatible ${KORE_NATIVE_ENGINE_VERSION} (>= 1.6.39) + support-chat sincronizado (${kbMatches.length} referencias)`)

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 2 — P0-1a: Drenaje Acústico Físico de 360 ms (9 cuadros) + Pre-Roll Limpio de 200 ms (5 cuadros) (#570, #667)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    assert.equal(SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES, 9, '360ms physical horn-to-mic lag = 9 * 40ms frames')
    assert.equal(SILENT_TAIL_PREROLL_MAX_CHUNKS, 5, '200ms clean closing pre-roll = 5 * 40ms frames')
    assert.equal(SILENT_TAIL_MAX_REF_RMS, 0.006)

    const sentPayloads: Array<Record<string, unknown>> = []
    const tr = new KoreNativeTranscriber({ apiKey: 'offline-v1639-p0-1', keepAliveWhileMuted: false })
    try {
      ;(tr as unknown as { active: boolean; session: unknown }).active = true
      ;(tr as unknown as { session: unknown }).session = {
        sendRealtimeInput: (msg: Record<string, unknown>) => sentPayloads.push(msg),
        close: () => {},
      }

      tr.setMuted(true)
      assert.equal(tr.getSilentRefDrainFrames(), 0)
      assert.equal(tr.getMutedSilentTailCount(), 0)

      // 2a. Sin audio activo de Kora aún en esta ventana muteada (sawActiveRefInMuteWindow === false):
      //     captura directa acotada a SILENT_TAIL_PREROLL_MAX_CHUNKS = 5
      const cleanFrame = makePcm16Mono(16_000, 40, 0.038, 220)
      for (let i = 0; i < 7; i++) {
        tr.pushPcm16(cleanFrame, { refRms: 0.0005 })
      }
      assert.equal(tr.getMutedSilentTailCount(), 5, 'Pre-active-ref silent frames must cap at 5 chunks')

      // 2b. Sílaba activa de TTS de Kora (refRms = 0.035 >= 0.006) -> purga el anillo y activa drenaje acústico obligatorio
      const echoFrame = makePcm16Mono(16_000, 40, 0.055, 310)
      tr.pushPcm16(echoFrame, { refRms: 0.035 })
      assert.equal(tr.getMutedSilentTailCount(), 0, 'Active Kora TTS frame (refRms >= 0.006) MUST purge tail buffer')
      assert.equal(tr.getSilentRefDrainFrames(), 0)

      // 2c. Cuadros 1..9 post-TTS con refRms < 0.006 (360 ms de propagación física bocina -> aire -> micrófono):
      //     TODOS deben drenarse sin entrar al anillo pre-roll!
      for (let frameIdx = 1; frameIdx <= 9; frameIdx++) {
        const airborneEchoFrame = makePcm16Mono(16_000, 40, 0.048, 300 + frameIdx)
        tr.pushPcm16(airborneEchoFrame, { refRms: 0.0007 })
        assert.equal(
          tr.getMutedSilentTailCount(),
          0,
          `Frame ${frameIdx}/9 (360ms physical acoustic lag) MUST be drained (got count=${tr.getMutedSilentTailCount()})`
        )
        assert.equal(tr.getSilentRefDrainFrames(), frameIdx)
      }

      // 2d. Cuadros 10..14 (5 cuadros = 200 ms finales limpios antes de PLAYBACK_DONE):
      //     SÍ deben capturarse y re-inyectarse íntegros en setMuted(false)!
      const customerTailFrames = [10, 11, 12, 13, 14].map((idx) => makePcm16Mono(16_000, 40, 0.044, 180 + idx * 10))
      for (let i = 0; i < customerTailFrames.length; i++) {
        tr.pushPcm16(customerTailFrames[i], { refRms: 0.0006 })
        assert.equal(
          tr.getMutedSilentTailCount(),
          i + 1,
          `Clean post-drain frame ${10 + i} MUST be captured (expected ${i + 1}, got ${tr.getMutedSilentTailCount()})`
        )
      }
      assert.equal(tr.getMutedSilentTailCount(), 5)
      sentPayloads.length = 0

      // PLAYBACK_DONE -> setMuted(false) re-inyecta exactamente los 5 cuadros limpios (cuadros 10..14)
      tr.setMuted(false)
      assert.equal(tr.getMutedSilentTailCount(), 0)
      assert.equal(sentPayloads.length, 5, `Expected exact 5 post-drain frames (200ms) replayed on setMuted(false), got ${sentPayloads.length}`)
      assert.equal((tr as unknown as { speechOpen: boolean }).speechOpen, true)
      assert.ok((tr as unknown as { voiceEnergyBlocksInTurn: number }).voiceEnergyBlocksInTurn >= 5)

      // 2e. Re-entrada a setMuted(true) resetea contadores de drenaje
      tr.setMuted(true)
      assert.equal(tr.getSilentRefDrainFrames(), 0)
      assert.equal(tr.getMutedSilentTailCount(), 0)
    } finally {
      await tr.closeForCar()
    }
  }
  console.log('PASS 2 P0-1a Drenaje acústico físico 360ms (cuadros 1..9 descartados) + captura/replay intacto de cuadros 10..14 (200ms)')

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
  // PASS 3 — P0-1b: stripRecentKoreSelfEchoFromTranscript & KoreLaneRunner Shield (#570, #667, #632 + Zero-Regression)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 3a. Auto #2 (#570): Kora dijo "Perfecto, 1 sope de asada. ¿Qué más le pongo?" ->
    //     ASR: "¿Qué más le pongo? Un horchata grande." (1800ms después)
    const kore570 = 'Perfecto, 1 sope de asada. ¿Qué más le pongo?'
    const raw570 = '¿Qué más le pongo? Un horchata grande.'
    const res570 = stripRecentKoreSelfEchoFromTranscript(raw570, kore570, 1_800)
    assert.equal(res570.strippedEcho, true, '#570 must strip leading 4-word self-echo "¿Qué más le pongo?"')
    assert.equal(res570.isPureSelfEcho, false, '#570 must keep customer order suffix "Un horchata grande."')
    assert.equal(res570.cleanedText, 'Un horchata grande.')
    assert.equal(
      detectKoreCashierVerbalTakeoverCue(res570.cleanedText, {
        allowCashierQuestions: true,
        allowShortCashierPrompts: true,
      }),
      false,
      '#570 cleanedText MUST NEVER trigger detectKoreCashierVerbalTakeoverCue'
    )

    // Si solo llegó el eco puro completo "¿Qué más le pongo?" sin voz de cliente -> isPureSelfEcho === true
    const pure570 = stripRecentKoreSelfEchoFromTranscript('¿Qué más le pongo?', kore570, 1_800)
    assert.deepEqual(pure570, { cleanedText: '', strippedEcho: true, isPureSelfEcho: true })

    // Integración real #570 en KoreLaneRunner + KoreOrderBrain: cero takeover verbal falso + agrega 1x Large Horchata!
    brain.resetForNewCar()
    await brain.processCustomerTurn('Me da un sope de asada', 'es')
    assert.ok(brain.order.lines.some((l) => /sope\s+asada/i.test(l.name) && l.quantity === 1))

    const cfg570 = { ...parseCliConfig([]), mode: 'shadow-only' as const, broadcastToTabletInShadow: false }
    const runner570 = new KoreLaneRunner(1, cfg570, brain, null, null, sb)
    ;(runner570.tabletSync as unknown as { enabled: boolean }).enabled = false
    try {
      ;(runner570 as unknown as { sessionActive: boolean; sessionEpoch: number }).sessionActive = true
      ;(runner570 as unknown as { sessionEpoch: number }).sessionEpoch = 570
      ;(runner570 as unknown as { lastKoreSpokenText: string }).lastKoreSpokenText = kore570
      ;(runner570 as unknown as { lastKoreSpeakEndedMs: number }).lastKoreSpeakEndedMs = Date.now() - 1_800

      runner570.transcriber.emit('final', {
        text: raw570,
        lang: 'es',
        receivedAtMs: Date.now(),
      })
      await (runner570 as unknown as { processingQueue: Promise<void> }).processingQueue

      assert.equal(
        (runner570 as unknown as { carTakeoverLatchedUntilDeparture: boolean }).carTakeoverLatchedUntilDeparture,
        false,
        '#570 Kora MUST NOT suicide-latch verbal cashier takeover on her own prompt echo'
      )
      assert.equal((runner570 as unknown as { autoFallbackTakeover: boolean }).autoFallbackTakeover, false)
      const lgHorchata = brain.order.lines.find((l) => /large\s+horchata/i.test(l.name))
      assert.ok(
        lgHorchata && lgHorchata.quantity === 1,
        `#570 OrderBrain must add 1x Large Horchata from stripped transcript, got ${JSON.stringify(brain.order.lines)}`
      )
    } finally {
      ;(runner570 as unknown as { clearSilenceNudge: () => void }).clearSilenceNudge()
      ;(runner570 as unknown as { sessionActive: boolean }).sessionActive = false
      await runner570.transcriber.closeForCar()
    }

    // 3b. Auto #16 (#667): Kora dijo "Any drink or dessert?" -> "dessert" (900ms) -> isPureSelfEcho === true, descartado en 0ms!
    const t667 = performance.now()
    const res667 = stripRecentKoreSelfEchoFromTranscript('dessert', 'Any drink or dessert?', 900)
    const elapsed667Ms = performance.now() - t667
    assert.deepEqual(res667, { cleanedText: '', strippedEcho: true, isPureSelfEcho: true })
    assert.ok(elapsed667Ms < 5, `Expected 0ms pure self-echo drop on #667, took ${elapsed667Ms.toFixed(2)}ms`)

    // 3c. Auto #12 (#632): Kora dijo "¿Algo de tomar o algún postre?" -> "¿Postre?" (800ms) -> isPureSelfEcho === true, descartado en 0ms!
    const t632 = performance.now()
    const res632 = stripRecentKoreSelfEchoFromTranscript('¿Postre?', '¿Algo de tomar o algún postre?', 800)
    const elapsed632Ms = performance.now() - t632
    assert.deepEqual(res632, { cleanedText: '', strippedEcho: true, isPureSelfEcho: true })
    assert.ok(elapsed632Ms < 5, `Expected 0ms pure self-echo drop on #632, took ${elapsed632Ms.toFixed(2)}ms`)

    // Verificar en KoreLaneRunner que #667 ("dessert") y #632 ("¿Postre?") se descartan en 0ms sin invocar brain.processCustomerTurn
    const cfgEchoDrop = { ...parseCliConfig([]), mode: 'shadow-only' as const, broadcastToTabletInShadow: false }
    const runnerDrop = new KoreLaneRunner(1, cfgEchoDrop, brain, null, null, sb)
    ;(runnerDrop.tabletSync as unknown as { enabled: boolean }).enabled = false
    let brainTurnCalls = 0
    const origProcessTurn = brain.processCustomerTurn.bind(brain)
    brain.processCustomerTurn = (async (...args: Parameters<typeof origProcessTurn>) => {
      brainTurnCalls += 1
      return origProcessTurn(...args)
    }) as typeof brain.processCustomerTurn
    try {
      ;(runnerDrop as unknown as { sessionActive: boolean; sessionEpoch: number }).sessionActive = true
      ;(runnerDrop as unknown as { sessionEpoch: number }).sessionEpoch = 667
      ;(runnerDrop as unknown as { lastKoreSpokenText: string }).lastKoreSpokenText = 'Any drink or dessert?'
      ;(runnerDrop as unknown as { lastKoreSpeakEndedMs: number }).lastKoreSpeakEndedMs = Date.now() - 900

      runnerDrop.transcriber.emit('final', { text: 'dessert', lang: 'en', receivedAtMs: Date.now() })
      await (runnerDrop as unknown as { processingQueue: Promise<void> }).processingQueue
      assert.equal(brainTurnCalls, 0, '#667 pure self-echo "dessert" MUST be dropped in 0ms before OrderBrain')

      ;(runnerDrop as unknown as { lastKoreSpokenText: string }).lastKoreSpokenText = '¿Algo de tomar o algún postre?'
      ;(runnerDrop as unknown as { lastKoreSpeakEndedMs: number }).lastKoreSpeakEndedMs = Date.now() - 800
      runnerDrop.transcriber.emit('final', { text: '¿Postre?', lang: 'es', receivedAtMs: Date.now() })
      await (runnerDrop as unknown as { processingQueue: Promise<void> }).processingQueue
      assert.equal(brainTurnCalls, 0, '#632 pure self-echo "¿Postre?" MUST be dropped in 0ms before OrderBrain')
    } finally {
      brain.processCustomerTurn = origProcessTurn
      ;(runnerDrop as unknown as { clearSilenceNudge: () => void }).clearSilenceNudge()
      ;(runnerDrop as unknown as { sessionActive: boolean }).sessionActive = false
      await runnerDrop.transcriber.closeForCar()
    }

    // 3d. GUARDIA CRÍTICA CERO-REGRESIÓN: respuestas válidas de cliente cuando la pregunta de Kora termina con esa opción
    const zeroRegressionOptionCases: Array<{ kore: string; customer: string; ms: number }> = [
      { kore: '¿Tortillas de maíz o de harina?', customer: 'Harina', ms: 700 },
      { kore: '¿Salsa verde o roja?', customer: 'Roja', ms: 650 },
      { kore: '¿Regular o super?', customer: 'Super', ms: 600 },
      { kore: '¿Algo más?', customer: 'No', ms: 500 },
      { kore: '¿Tortillas de harina o de maíz?', customer: 'Maíz', ms: 650 },
      { kore: '¿Salsa roja o verde?', customer: 'Verde', ms: 650 },
      { kore: '¿Super o regular?', customer: 'Regular', ms: 600 },
      { kore: '¿Mediana o grande?', customer: 'Grande', ms: 600 },
      { kore: '¿Asada o pollo?', customer: 'Pollo', ms: 700 },
      { kore: '¿Horchata o jamaica?', customer: 'Jamaica', ms: 700 },
      { kore: '¿Cheesecake o flan?', customer: 'Flan', ms: 700 },
      { kore: '¿Sería todo, sí o no?', customer: 'Sí', ms: 550 },
    ]
    for (const tc of zeroRegressionOptionCases) {
      const r = stripRecentKoreSelfEchoFromTranscript(tc.customer, tc.kore, tc.ms)
      assert.equal(r.isPureSelfEcho, false, `Customer choice "${tc.customer}" after "${tc.kore}" MUST NEVER be dropped as self-echo`)
      assert.equal(r.strippedEcho, false, `Customer choice "${tc.customer}" after "${tc.kore}" MUST NOT be stripped`)
      assert.equal(r.cleanedText, tc.customer, `Customer choice "${tc.customer}" MUST be 100% preserved`)
    }

    // Fuera de la ventana de 5,000 ms no recorta nada
    const expired = stripRecentKoreSelfEchoFromTranscript(raw570, kore570, 6_500)
    assert.equal(expired.strippedEcho, false)
    assert.equal(expired.isPureSelfEcho, false)
    assert.equal(expired.cleanedText, raw570)
  }
  console.log('PASS 3 P0-1b stripRecentKoreSelfEchoFromTranscript (#570 Large Horchata sin takeover, #667/#632 drop 0ms, 12/12 guardias cero-regresión)')

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 4 — P0-2: Signo `¿` Inicial en Español, Pausas Turno 1 ("Sí.", "Sorry,") y Cantidad Suelta "tres" (#585, #610)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 4a. "¿Me das" / "¿Me puedes dar" con signo `¿` inicial de Gemini Live ASR -> hold:open_filler_breath (reply === '')
    for (const openSpanishLead of ['¿Me das', '¿Me das?', '¿Me da', '¿Me puedes dar', '¿Me puede dar', '¡Un']) {
      assert.ok(
        OPEN_FILLER_STARTER_RE.test(openSpanishLead) || STRAY_SINGLE_ARTICLE_RE.test(openSpanishLead),
        `Expected "${openSpanishLead}" with leading inverted punctuation to match OPEN_FILLER_STARTER_RE`
      )
    }
    assert.equal(STRAY_SINGLE_ARTICLE_RE.test('¿la?'), true)

    for (const phrase585 of ['¿Me das', '¿Me puedes dar']) {
      brain.resetForNewCar()
      const rHold = await brain.processCustomerTurn(phrase585, 'es')
      assert.equal(rHold.replyText, '', `"${phrase585}" must hold breath silently (reply === ''), got "${rHold.replyText}"`)
      assert.ok(
        rHold.toolsExecuted.includes('hold:open_filler_breath'),
        `"${phrase585}" must execute hold:open_filler_breath, got ${JSON.stringify(rHold.toolsExecuted)}`
      )
      assert.equal(rHold.shouldCloseSession, false)
    }

    // 4b. Carrito vacío Turno 1: "Sí." (#585) y "Sorry," (#610) aislados -> hold:open_filler_breath (reply === '')
    for (const [ackTurn1, lang] of [
      ['Sí.', 'es'],
      ['Sorry,', 'en'],
      ['Perdón,', 'es'],
      ['Disculpe', 'es'],
    ] as const) {
      brain.resetForNewCar()
      const rAck = await brain.processCustomerTurn(ackTurn1, lang)
      assert.equal(
        rAck.replyText,
        '',
        `Empty-cart Turn-1 "${ackTurn1}" MUST hold breath silently (reply === ''), got "${rAck.replyText}"`
      )
      assert.ok(
        rAck.toolsExecuted.includes('hold:open_filler_breath'),
        `Empty-cart Turn-1 "${ackTurn1}" must record hold:open_filler_breath, got ${JSON.stringify(rAck.toolsExecuted)}`
      )
      assert.equal(rAck.shouldCloseSession, false)
    }

    // Guardia Cero-Regresión: "Sí" cuando order.lines.length > 0 o pending está activo JAMÁS se retiene en silencio!
    brain.resetForNewCar()
    await brain.processCustomerTurn('Me da dos tacos de asada', 'es')
    assert.ok(brain.order.lines.length > 0)
    ;(brain as unknown as { lastSilentFillerHoldAtMs: number }).lastSilentFillerHoldAtMs = 0
    const rSiNonEmpty = await brain.processCustomerTurn('Sí', 'es')
    assert.equal(
      rSiNonEmpty.toolsExecuted.includes('hold:open_filler_breath'),
      false,
      '"Sí" when order.lines.length > 0 MUST NOT be held!'
    )
    assert.ok(rSiNonEmpty.replyText.trim().length > 0, '"Sí" with non-empty cart must produce a spoken reply')

    brain.resetForNewCar()
    brain.pending = {
      kind: 'sopes_confirm',
      rawDishName: 'Sope Asada',
      meat: 'Asada',
      quantity: 2,
      askedAtMs: Date.now(),
    }
    ;(brain as unknown as { lastSilentFillerHoldAtMs: number }).lastSilentFillerHoldAtMs = 0
    const rSiPending = await brain.processCustomerTurn('Sí', 'es')
    assert.equal(
      rSiPending.toolsExecuted.includes('hold:open_filler_breath'),
      false,
      '"Sí" when pending is active MUST NOT be held!'
    )
    assert.ok(rSiPending.replyText.trim().length > 0)

    // 4c. #585: Carrito vacío "tres" -> "Claro, ¿tres de qué platillo le gustaría..." (JAMÁS "ordenar de tres")
    //     seguido de "super burritos de asada" -> 3x Super Burrito Asada ($35.07 = 3507 cents)!
    brain.resetForNewCar()
    const rTres = await brain.processCustomerTurn('tres', 'es')
    assert.equal(rTres.usedFastPath, true, 'Empty-cart bare "tres" must resolve in 0ms fast-path')
    assert.match(
      rTres.replyText,
      /^Claro,\s*¿(?:tres|3)\s+de\s+qu[eé]\s+platillo\s+le\s+gustar[ií]a/i,
      `#585 expected "Claro, ¿tres de qué platillo le gustaría...", got "${rTres.replyText}"`
    )
    assert.ok(
      !/ordenar\s+de\s+tres|de\s+postre/i.test(rTres.replyText),
      `#585 MUST NEVER say "ordenar de tres" (sounds like "de postre"): "${rTres.replyText}"`
    )

    const rTresNext = await brain.processCustomerTurn('super burritos de asada', 'es')
    const sb3 = rTresNext.order.lines.find((l) => l.name === 'Super Burrito Asada')
    assert.ok(sb3, `#585 expected Super Burrito Asada after "tres" -> "super burritos de asada", got ${JSON.stringify(rTresNext.order.lines)}`)
    assert.equal(sb3.quantity, 3, `#585 expected quantity === 3, got ${sb3.quantity}`)
    assert.equal(sb3.lineTotalCents, 3507, `#585 expected $35.07 (3507 cents), got ${sb3.lineTotalCents}`)

    // Control anti-multiplicación: si el siguiente turno repite "tres super burritos de asada", agrega 3 (JAMÁS 3*3 = 9)
    brain.resetForNewCar()
    await brain.processCustomerTurn('tres', 'es')
    const rTresExplicit = await brain.processCustomerTurn('tres super burritos de asada', 'es')
    const sb3Explicit = rTresExplicit.order.lines.find((l) => l.name === 'Super Burrito Asada')
    assert.ok(sb3Explicit)
    assert.equal(sb3Explicit.quantity, 3, `Explicit "tres super burritos de asada" after "tres" must add 3 (not 9), got ${sb3Explicit.quantity}`)
    assert.equal(sb3Explicit.lineTotalCents, 3507)
  }
  console.log('PASS 4 P0-2 ("¿Me das"/"¿Me puedes dar" + Turno 1 "Sí."/"Sorry," hold + "tres" -> 3x Super Burrito Asada $35.07)')

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 5 — P1-1: Pending "Beef. Hello?" (#567), Dish-Family Swap "Pues... ¡Mulitas!" (#580) & "free tacos" (#575)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 5a. #567: "Super burrito" (pending.kind === 'meat') -> "Beef. Hello?" resuelve 1x Super Burrito Asada ($11.69) en <50ms fast-path
    brain.resetForNewCar()
    const r567a = await brain.processCustomerTurn('Super burrito', 'en')
    assert.equal(brain.pending?.kind, 'meat', `#567 expected pending.kind === 'meat', reply="${r567a.replyText}"`)

    // Guardia: "Hello?" aislado sin carne NO debe agregar ninguna carne
    const r567BareHello = await brain.processCustomerTurn('Hello?', 'en')
    assert.equal(r567BareHello.order.lines.length, 0, '#567 bare "Hello?" alone MUST NOT add meat')
    assert.equal(brain.pending?.kind, 'meat', '#567 bare "Hello?" must preserve pending.kind === "meat"')

    // Ahora "Beef. Hello?" -> resuelve en < 50ms fast-path a 1x Super Burrito Asada ($11.69 = 1169 cents)
    const r567b = await brain.processCustomerTurn('Beef. Hello?', 'en')
    assert.equal(r567b.usedFastPath, true, `#567 "Beef. Hello?" MUST resolve via <50ms fast-path, tools=${JSON.stringify(r567b.toolsExecuted)}`)
    assert.ok(r567b.brainMs < 50, `#567 expected brainMs < 50ms, got ${r567b.brainMs}ms`)
    const sb567 = r567b.order.lines.find((l) => l.name === 'Super Burrito Asada')
    assert.ok(sb567, `#567 expected 1x Super Burrito Asada, got ${JSON.stringify(r567b.order.lines)}`)
    assert.equal(sb567.quantity, 1)
    assert.equal(sb567.lineTotalCents, 1169, `#567 expected $11.69 (1169 cents), got ${sb567.lineTotalCents}`)

    // 5b. #580: "Dos super burritos de asada" -> "Pues... ¡Mulitas!" reemplaza en sitio por 2x Super Mulita Asada ($11.98 = 1198 cents)
    brain.resetForNewCar()
    const r580a = await brain.processCustomerTurn('Dos super burritos de asada', 'es')
    assert.equal(r580a.order.lines.length, 1)
    assert.equal(r580a.order.lines[0].name, 'Super Burrito Asada')
    assert.equal(r580a.order.lines[0].quantity, 2)

    const r580b = await brain.processCustomerTurn('Pues... ¡Mulitas!', 'es')
    assert.equal(r580b.usedFastPath, true, '#580 dish-family correction "Pues... ¡Mulitas!" must run on fast-path')
    assert.equal(
      r580b.order.lines.length,
      1,
      `#580 must replace in-place (1 line total, NOT 2 lines), got ${JSON.stringify(r580b.order.lines)}`
    )
    assert.equal(r580b.order.lines[0].name, 'Super Mulita Asada')
    assert.equal(r580b.order.lines[0].quantity, 2)
    assert.equal(r580b.order.lines[0].lineTotalCents, 1198, `#580 expected $11.98 (1198 cents), got ${r580b.order.lines[0].lineTotalCents}`)
    assert.ok(
      !/de\s+qu[eé]\s+carne/i.test(r580b.replyText),
      `#580 MUST NOT ask "¿de qué carne?": "${r580b.replyText}"`
    )

    // Guardia Cero-Regresión #580: "Y dos mulitas de pollo" (aditivo) conserva los 2 Super Burritos Asada y agrega una 2.ª línea!
    brain.resetForNewCar()
    await brain.processCustomerTurn('Dos super burritos de asada', 'es')
    let r580Add = await brain.processCustomerTurn('Y dos mulitas de pollo', 'es')
    if (brain.pending?.kind === 'tier') {
      r580Add = await brain.processCustomerTurn('Regulares', 'es')
    }
    assert.equal(
      r580Add.order.lines.length,
      2,
      `#580 additive "Y dos mulitas de pollo" must produce 2 cart lines, got ${JSON.stringify(r580Add.order.lines)}`
    )
    assert.ok(
      r580Add.order.lines.some((l) => l.name === 'Super Burrito Asada' && l.quantity === 2),
      '#580 additive turn MUST preserve 2x Super Burrito Asada'
    )
    assert.ok(
      r580Add.order.lines.some((l) => /mulita\s+pollo/i.test(l.name) && l.quantity === 2),
      '#580 additive turn MUST add 2x Mulita Pollo as 2nd line'
    )

    // 5c. #575: "Yes, we have free tacos de buche" / "Yes, let me have free tacos de buche" -> "three tacos de buche" -> 3x Taco Buche ($6.87)
    assert.match(
      normalizeAsrOrderPhrases('Yes, we have free tacos de buche'),
      /\bthree\s+tacos\s+de\s+buche\b/i,
      '#575 "Yes, we have free tacos de buche" must normalize to "three tacos de buche"'
    )
    assert.match(
      normalizeAsrOrderPhrases('Yes, let me have free tacos de buche'),
      /\bthree\s+tacos\s+de\s+buche\b/i,
      '#575 "Yes, let me have free tacos de buche" must normalize to "three tacos de buche"'
    )
    assert.match(
      normalizeAsrOrderPhrases('Do you have free tacos?'),
      /\bfree\s+tacos\b/i,
      '#575 genuine question "Do you have free tacos?" MUST preserve "free"'
    )

    for (const phrase575 of ['Yes, we have free tacos de buche', 'Yes, let me have free tacos de buche']) {
      brain.resetForNewCar()
      const r575 = await brain.processCustomerTurn(phrase575, 'en')
      const bucheLine = r575.order.lines.find((l) => l.name === 'Taco Buche')
      assert.ok(bucheLine, `#575 "${phrase575}" expected Taco Buche in cart, got ${JSON.stringify(r575.order.lines)}`)
      assert.equal(bucheLine.quantity, 3, `#575 expected 3x Taco Buche, got ${bucheLine.quantity}`)
      assert.equal(bucheLine.lineTotalCents, 687, `#575 expected $6.87 (687 cents), got ${bucheLine.lineTotalCents}`)
    }

    // Guardia: "Do you have free tacos?" se mantiene como pregunta y NO agrega tacos al carrito
    brain.resetForNewCar()
    const rFreeQuestion = await brain.processCustomerTurn('Do you have free tacos?', 'en')
    assert.equal(
      rFreeQuestion.order.lines.length,
      0,
      `#575 "Do you have free tacos?" MUST remain a question with 0 cart items, got ${JSON.stringify(rFreeQuestion.order.lines)}`
    )
  }
  console.log('PASS 5 P1-1 (#567 "Beef. Hello?" <50ms $11.69 + #580 "Pues... ¡Mulitas!" 2x Super Mulita $11.98 + #575 "free->three" 3x Taco Buche $6.87)')

  console.log('\nALL v1.6.39 ACOUSTIC DRAIN, SELF-ECHO SHIELD & TURN-1 SPANISH TESTS PASSED (5/5)')
}

main().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
