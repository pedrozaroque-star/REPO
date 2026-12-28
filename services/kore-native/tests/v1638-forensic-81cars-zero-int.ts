/**
 * @module services/kore-native/tests/v1638-forensic-81cars-zero-int
 * @description Suite de verificación forense integral y cero-regresión para `TEG-KoreNative v1.6.38`
 *   (Auditoría 100 % Audio Real de 66 archivos WAV / 81 episodios / 75 autos reales en `#6 LA Central`,
 *   eliminando el *Closing-Turn Cliff* y las 41 intervenciones prevenibles por software):
 *
 *   - **Versión & Sync**: `KORE_NATIVE_ENGINE_VERSION === '1.6.38'`, `CORE_TACOS_GAVILAN_VOCABULARY` (`100/100`),
 *     y prompt de `app/api/support-chat/route.ts` sincronizado a `v1.6.38`.
 *   - **P0-1 (`FIX-HALF-DUPLEX-TAIL-PREROLL`)**:
 *     * Anillo de cola libre de eco (`SILENT_TAIL_PREROLL_MAX_CHUNKS = 18`, `refRms < 0.006`) en `KoreNativeTranscriber`
 *       descarta cuadros con eco activo (`refRms >= 0.006`), conserva cuadros limpios post-sílaba y los re-inyecta en
 *       `setMuted(false)` (`#1513`, `#212` `"Nomás eso"`, `#242` `"Es todo"`).
 *     * `StreamingEofSilenceTrimmerPcm24k` y `trimTrailingEofSilencePcm24k` en `voice-synth.ts` recortan silencio final
 *       en EOF del stream SSE preservando el 100 % de las pausas intermedias y el habla audible.
 *   - **P0-2 (`FIX-DUAL-EAR-SHORT-CLOSE-GATE`)**:
 *     * `"No."` corto de `80 ms` (`2` bloques, `peakRms = 0.025..0.056`) pasa la compuerta del *Dual-Ear* en
 *       `drink_or_dessert` y `close_condiments` incluso `> 4.5 s` después de `setMuted(false)` (`#1418`, `#1535`, `#69`).
 *     * Ráfaga `< 240 ms` (`>= 160 ms`) `[UNINTELLIGIBLE]` en estado de cierre emite `speech_unheard` 1-shot con
 *       `"¿Sería todo por hoy?"` / `"Will that complete your order?"` (`#1542`).
 *     * Palabra OOV `"sojo"` falla `drink_or_dessert.matchesChoice` (`isOutOfContextForActiveState === true`, `W1#02`).
 *   - **P0-3 (`FIX-STALE-INTERIM-CARRYOVER-AND-SALSA-GUESS`)**:
 *     * `postFlushFallbackTimer` rechaza promover interims reciclados `"extra"` / `"green sauce"` cuando
 *       `voiceEnergyBlocksInTurn === 0` o coinciden con el `FINAL` previo, cayendo al *Dual-Ear* (`#85`, `#45`).
 *     * `pending.kind === 'salsa_color'` ante `"extra"` repregunta `"¿Verde o roja?"` en `0 ms` sin inventar `Salsa Roja` (`#85`).
 *   - **P1-1 (`FIX-SUBORDER-DE-FRIJOLES-AND-CONTAINERS`)**:
 *     * `"una orden de arroz"` + `"las dos órdenes de frijoles"` mantiene `expectedSubOrders === 1` (`#213`).
 *     * `"two veggie tacos"` -> `"No, separate orders"` aclara *separate containers* vs *two separate checks/orders*,
 *       y `"separate containers"` conserva `1` sola cuenta con nota de empaque (`#96`).
 *   - **P1-2 (`FIX-PLATO-HALF-MEAT-TORTILLA-AND-SPOKEN-DUP`)**:
 *     * `"el plato de carne asada y pollo mitad y mitad"` resuelve `Plato Asada [Half Pollo]` y pregunta tortilla
 *       (`Maíz o Harina`) sin `"¿de qué carne?"` ni handoff (`#166`).
 *     * `Super Nachos` mitad asada + mitad cabeza + doble carne (`$15.28` USD) pronuncia `"mitad asada y mitad cabeza"`
 *       UNA sola vez sin duplicación (`#69`).
 *   - **P1-3 (`FIX-CART-DEDUP-PHANTOM-AND-DRIVER-RESCUE`)**:
 *     * `"Can I have a second large horchata?"` agrega la 2.ª `Large Horchata` (`2x`, `#1388`).
 *     * `"mediana Eso sería todo"` con `add_item` redundante confirma limpio sin `blocked_by_prior_error` (`#1509`)
 *       y preserva cláusulas multi-ítem tras `drink_size`.
 *     * `"Picking up DoorDash"` y `"I have an order for pickup"` piden el nombre del cliente sin registrar
 *       `"Picking Up DoorDash"` (`#1526`, `#1527`), mientras `"I have a DoorDash order for Ray"` registra `"Ray"` (`#23`).
 *   - **P1-4 (`FIX-BREAKFAST-FAQ-SUPREME-QUESADILLA-AND-MOD-GUARDS`)**:
 *     * `"What comes in the breakfast burritos?"` responde ingredientes reales sin agregar ítems (`#2`).
 *     * Pregunta por *Huevos a la Mexicana* da ingredientes exactos reales (cero queso/guacamole/lechuga inventados, `#96`).
 *     * `"burrito supre de asada"` -> `Super Burrito Asada` (`$11.69`, `#21`).
 *     * Carrito vacío `"¿Cómo?"` re-saluda con calidez y `"¿Es un robot?"` responde identidad (`#1450`).
 *     * `"una mulita de asada"` seguida de `"una quesadilla regular"` agrega `Quesadilla Queso` (`$5.49`, NO Asada, `#213`).
 *     * `"poco arroz"` guarda nota `"Poco arroz"` con cero `[No Rice]` (`#243`).
 *     * `update_item` `"No onion and no cheese on the burrito"` NO inventa `[No Cilantro, No Sour Cream]` (`#282`).
 *   - **P1-5 (`FIX-BILINGUAL-PHONETIC-ASR-AND-SELF-REPAIR-GUARD`)**:
 *     * `"Can I get an huarache?"` / `"a huarache"` -> `horchata` (`#1494`).
 *     * `"medium har-my-ka"` -> `Medium Jamaica` (`#236`).
 *     * `"un agua, una horchata mediana"` -> una sola `Medium Horchata` sin `Bottled Water` extra (`#122`).
 *     * `"No meat"` pasa el oído contextual de `meat` (`#146`).
 *     * `"No, uh, a"` tras `close_condiments` NO cierra la sesión prematuramente (`#1474`).
 *     * VAD continuo bajo sirena corta a los `9.5 s` (`MAX_CONTINUOUS_VAD_MS`, `#1522`) y el *silence nudge* en carrito
 *       vacío bajo vibración de motor fuerza el aviso tras `2` diferimientos (`MAX_EMPTY_CART_VAD_DEFERRALS = 2`, `#30`).
 *   - **P0-HW (`orderConfirmedAwaitingDeparture` Reopen Guard)**:
 *     * Ignora sobre-escuchas ambiguas/fuera de menú (`"And the coconut water"`, `"And uh, the cup of water?"`, `#1553`)
 *       y lecturas pasivas del carrito (`#204`) sin voltear `confirmed -> abandoned`, mientras `"Actually add a medium horchata"`
 *       sí reabre la orden confirmada (`#896`).
 *
 * @businessRules
 * - Ejecuta contra `KoreOrderBrain` real y el catálogo vivo de `#6 LA Central` en modo 100 % solo lectura (cero escrituras en DB).
 * - Todos los montos en centavos enteros de dólar estadounidense (`USD`).
 *
 * @dataFlow
 * - `.env.local` -> Supabase `#6 LA Central` (read-only menu) + motores reales `OrderBrain` / `Transcriber` / `VoiceSynth` / `LaneRunner`.
 *
 * @notes
 * - Ejecutar con: `npx tsx services/kore-native/tests/v1638-forensic-81cars-zero-int.ts`
 */

import '../engine/env'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import {
  applyKoreTool,
  createKoreOrderState,
  formatKoreSpokenOrderReadback,
} from '../../../lib/drive-thru-kore-order'
import {
  ADDITIVE_QTY_CUE_RE,
  AI_IDENTITY_QUESTION_RE,
  extractDriverOrdersFromText,
  normalizeAsrOrderPhrases,
} from '../engine/asr-normalizer'
import { BargeInDetector } from '../engine/barge-in-detector'
import {
  buildContextualEarSpec,
  isOutOfContextForActiveState,
} from '../engine/contextual-ear'
import {
  KoreLaneRunner,
  MAX_EMPTY_CART_VAD_DEFERRALS,
  parseCliConfig,
  resolveClosingUnheardPrompt,
  shouldReopenConfirmedOrder,
} from '../engine/index'
import { extractExplicitModifiers } from '../engine/modifier-extractor'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  detectRequestedSubOrderCount,
  NEXT_SUBORDER_RE,
  SPLIT_ORDER_1_CUE_RE,
} from '../engine/sub-order-state'
import {
  isStaleCarryoverInterim,
  KoreNativeTranscriber,
  MAX_CONTINUOUS_VAD_MS,
  SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES,
  SILENT_TAIL_MAX_REF_RMS,
  SILENT_TAIL_PREROLL_MAX_CHUNKS,
} from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION, type SpeechUnheardEvent } from '../engine/types'
import { CORE_TACOS_GAVILAN_VOCABULARY } from '../engine/vocab'
import {
  PREWARMED_CLIPS,
  SSE_EOF_SILENCE_TRIM_RMS,
  StreamingEofSilenceTrimmerPcm24k,
  trimTrailingEofSilencePcm24k,
  type KoreVoiceSynth,
} from '../engine/voice-synth'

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

/** Genera un bloque PCM16 mono con RMS controlado para pruebas deterministas de VAD / Pre-Roll / Trimmer. */
function makePcm16Mono(sampleRate: number, durationMs: number, targetRms: number, freqHz = 240): Buffer {
  const samples = Math.max(1, Math.round((sampleRate * durationMs) / 1000))
  const buf = Buffer.alloc(samples * 2)
  // Para una onda senoidal pura, peak = rms * sqrt(2)
  const peakAmp = Math.min(32767, Math.max(0, Math.round(targetRms * Math.SQRT2 * 32768)))
  for (let i = 0; i < samples; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * peakAmp)
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, s)), i * 2)
  }
  return buf
}

async function main(): Promise<void> {
  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 1 — Versión >= 1.6.38, Vocabulario 100/100 y TEG Assistant Sync
  // ═══════════════════════════════════════════════════════════════════════════
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:3[89]|[4-9]\d)$/)
  assert.equal(CORE_TACOS_GAVILAN_VOCABULARY.length, 100)
  for (const term of ['no meat', 'a la mexicana', 'hibiscus', 'har-my-ka', 'agua de jamaica', 'agua de horchata']) {
    assert.ok(CORE_TACOS_GAVILAN_VOCABULARY.includes(term), `Missing "${term}" in CORE_TACOS_GAVILAN_VOCABULARY`)
  }
  assert.equal(PREWARMED_CLIPS.ask_complete_today_es, '¿Sería todo por hoy?')
  assert.equal(PREWARMED_CLIPS.ask_complete_today_en, 'Will that complete your order?')
  const supportRouteSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/support-chat/route.ts'), 'utf8')
  assert.ok(
    /TEG-KoreNative v1\.6\.(?:3[89]|[4-9]\d)/.test(supportRouteSrc),
    'app/api/support-chat/route.ts must be synced with TEG-KoreNative >= v1.6.38'
  )
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION} (>= 1.6.38) + vocab 100/100 + support-chat sincronizado`)

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 2 — P0-1: Echo-Free Silent-Tail Pre-Roll (#1513, #212, #242) + 360ms Acoustic Drain & Voice-Synth EOF Trim
  // ═══════════════════════════════════════════════════════════════════════════
  {
    assert.equal(SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES, 9)
    assert.equal(SILENT_TAIL_PREROLL_MAX_CHUNKS, 5)
    assert.equal(SILENT_TAIL_MAX_REF_RMS, 0.006)

    // 2a. BargeInDetector playoutRefRms: reporta refRms >= 0.006 mientras la bocina suena y < 0.006 en cola silenciosa
    const det = new BargeInDetector()
    det.markSpeakingStarted(0)
    det.pushRefPcm24k(makePcm16Mono(24_000, 80, 0.08, 260))
    det.pushRefPcm24k(makePcm16Mono(24_000, 80, 0.0005, 260))
    const micQuiet = makePcm16Mono(16_000, 40, 0.001)
    det.pushMicPcm16(micQuiet, 0)
    assert.ok(det.getLastPlayoutRefRms() >= 0.006, 'Active TTS frame must report refRms >= 0.006')
    det.pushMicPcm16(micQuiet, 40)
    det.pushMicPcm16(micQuiet, 80)
    assert.ok(det.getLastPlayoutRefRms() < 0.006, 'Silent tail frame must report refRms < 0.006')

    // 2b. KoreNativeTranscriber: descarta cuadros con eco (refRms >= 0.006), drena 9 cuadros (360ms lag físico) y re-inyecta 5 cuadros limpios en setMuted(false)
    const sentPayloads: Array<Record<string, unknown>> = []
    const tr = new KoreNativeTranscriber({ apiKey: 'offline-p0-1', keepAliveWhileMuted: false })
    try {
      ;(tr as unknown as { active: boolean; session: unknown }).active = true
      ;(tr as unknown as { session: unknown }).session = {
        sendRealtimeInput: (msg: Record<string, unknown>) => sentPayloads.push(msg),
        close: () => {},
      }

      tr.setMuted(true)
      const speechFrame40ms = makePcm16Mono(16_000, 40, 0.042, 230) // "Nomás eso" (#212) / "Es todo" (#1513, #242)
      // Si primero entra un cuadro limpio pero luego vuelve otra sílaba de Kora (refRms = 0.035 >= 0.006), el anillo DEBE limpiarse
      tr.pushPcm16(speechFrame40ms, { refRms: 0.001 })
      assert.equal(tr.getMutedSilentTailCount(), 1)
      tr.pushPcm16(speechFrame40ms, { refRms: 0.035 })
      assert.equal(tr.getMutedSilentTailCount(), 0, 'Echo frame (refRms >= 0.006) MUST purge silent-tail ring')

      // Drenaje acústico físico bocina -> aire -> micrófono: primeros 9 bloques (360 ms) con refRms < 0.006 se descartan
      for (let i = 0; i < SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES; i++) {
        tr.pushPcm16(speechFrame40ms, { refRms: 0.0008 })
        assert.equal(tr.getMutedSilentTailCount(), 0, `Acoustic drain frame ${i + 1}/9 must not enter pre-roll`)
      }
      assert.equal(tr.getSilentRefDrainFrames(), SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES)

      // Tras los 360 ms de drenaje, el cliente dice "Nomás eso" / "Es todo" en los últimos 200 ms (5 bloques) antes de PLAYBACK_DONE
      for (let i = 0; i < SILENT_TAIL_PREROLL_MAX_CHUNKS; i++) {
        tr.pushPcm16(speechFrame40ms, { refRms: 0.0008 })
      }
      assert.equal(tr.getMutedSilentTailCount(), SILENT_TAIL_PREROLL_MAX_CHUNKS)
      sentPayloads.length = 0

      // PLAYBACK_DONE -> setMuted(false) debe reproducir inmediatamente los 5 bloques al nivelador/stream!
      tr.setMuted(false)
      assert.equal(tr.getMutedSilentTailCount(), 0)
      assert.equal(
        sentPayloads.length,
        SILENT_TAIL_PREROLL_MAX_CHUNKS,
        `Expected ${SILENT_TAIL_PREROLL_MAX_CHUNKS} echo-free tail frames replayed on unmute, got ${sentPayloads.length}`
      )
      assert.equal(
        (tr as unknown as { speechOpen: boolean }).speechOpen,
        true,
        'Replayed echo-free speech onset must open speechOpen immediately'
      )
      assert.ok(
        (tr as unknown as { voiceEnergyBlocksInTurn: number }).voiceEnergyBlocksInTurn >= 5,
        'Replayed echo-free tail must accumulate voiceEnergyBlocksInTurn without 40ms blackout loss'
      )
    } finally {
      await tr.closeForCar()
    }

    // 2c. StreamingEofSilenceTrimmerPcm24k & trimTrailingEofSilencePcm24k: preserva pausa intermedia y recorta solo silencio EOF
    const speechA = makePcm16Mono(24_000, 320, 0.08, 220)
    const midPause = makePcm16Mono(24_000, 200, 0.0004, 220) // pausa natural entre dos oraciones (< 0.0025 RMS)
    const speechB = makePcm16Mono(24_000, 280, 0.08, 240)
    const trailingEofSilence = makePcm16Mono(24_000, 480, 0.0003, 220) // cola muda SSE antes de HTTP EOF
    const expectedIntactBytes = speechA.length + midPause.length + speechB.length

    const emittedChunks: Buffer[] = []
    const trimmer = new StreamingEofSilenceTrimmerPcm24k((chunk) => emittedChunks.push(Buffer.from(chunk)), SSE_EOF_SILENCE_TRIM_RMS)
    trimmer.push(speechA)
    trimmer.push(midPause)
    trimmer.push(speechB)
    trimmer.push(trailingEofSilence)
    trimmer.finishAtEof()

    const streamedOut = Buffer.concat(emittedChunks)
    assert.equal(
      streamedOut.length,
      expectedIntactBytes,
      `EOF trimmer must preserve 100% of speechA + midPause + speechB (${expectedIntactBytes}B) and drop 480ms EOF silence, got ${streamedOut.length}B`
    )
    assert.ok(trimmer.getTrimmedMs() >= 450, `Expected >=450ms trimmed at EOF, got ${trimmer.getTrimmedMs()}ms`)

    const batchTrimmed = trimTrailingEofSilencePcm24k(
      Buffer.concat([speechA, midPause, speechB, trailingEofSilence]),
      SSE_EOF_SILENCE_TRIM_RMS
    )
    assert.equal(batchTrimmed.length, expectedIntactBytes)
  }
  console.log('PASS 2 P0-1 Echo-Free Silent-Tail Pre-Roll (#1513/#212/#242) + recorte de silencio EOF SSE sin tocar pausas medias')

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 3 — P0-2: Dual-Ear 80ms "No." Gate >4.5s Post-Unmute (#1418, #1535, #69),
  //          1-Shot Closing Unheard "¿Sería todo por hoy?" (#1542), & "sojo" OOV Gate (W1#02)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 3a. 80ms (2 bloques, peakRms ~0.042) "No." en drink_or_dessert y close_condiments > 4.5s post-unmute dispara Dual-Ear
    for (const expKind of ['drink_or_dessert', 'close_condiments'] as const) {
      const finals: string[] = []
      let rescueCalls = 0
      const tr = new KoreNativeTranscriber({ apiKey: 'offline-p0-2', keepAliveWhileMuted: false })
      try {
        ;(tr as unknown as { active: boolean; session: unknown }).active = true
        ;(tr as unknown as { session: unknown }).session = { sendRealtimeInput: () => {}, close: () => {} }
        ;(tr as unknown as { rescueAi: unknown }).rescueAi = {
          models: {
            generateContent: async () => {
              rescueCalls += 1
              return { text: 'No.' }
            },
          },
        }
        tr.on('final', (ev: { text: string }) => finals.push(ev.text))
        tr.setActiveExpectation({ kind: expKind, lang: 'en' })
        // Simular que pasaron 8.5 segundos desde setMuted(false) (> 4,500 ms!)
        ;(tr as unknown as { lastUnmutedAtMs: number; ignoreUnheardUntilMs: number }).lastUnmutedAtMs = Date.now() - 8_500
        ;(tr as unknown as { ignoreUnheardUntilMs: number }).ignoreUnheardUntilMs = 0

        const quiet40ms = makePcm16Mono(16_000, 40, 0.001)
        const crispNo40ms = makePcm16Mono(16_000, 40, 0.042, 210) // 2 bloques = 80ms, peakRms = 0.042 in [0.025..0.056]
        tr.pushPcm16(quiet40ms) // pre-roll
        tr.pushPcm16(crispNo40ms)
        tr.pushPcm16(crispNo40ms)
        tr.pushPcm16(quiet40ms) // post-tail -> 4 * 1280 = 5,120 bytes >= 3,200 bytes
        tr.flushTurn()
        await sleep(620)

        assert.equal(rescueCalls, 1, `Expected 80ms "No." on ${expKind} (>4.5s post-unmute) to trigger Dual-Ear rescue`)
        assert.deepEqual(finals, ['No.'], `Expected Dual-Ear to emit final "No." on ${expKind}, got ${JSON.stringify(finals)}`)
      } finally {
        await tr.closeForCar()
      }
    }

    // 3b. #1542: <240ms (200ms = 5 bloques, peakRms=0.032) [UNINTELLIGIBLE] en estado de cierre emite 1-shot "¿Sería todo por hoy?"
    assert.deepEqual(resolveClosingUnheardPrompt('es'), {
      text: '¿Sería todo por hoy?',
      clipKey: 'ask_complete_today_es',
    })
    assert.deepEqual(resolveClosingUnheardPrompt('en'), {
      text: 'Will that complete your order?',
      clipKey: 'ask_complete_today_en',
    })

    const unheardEvents: SpeechUnheardEvent[] = []
    const tr1542 = new KoreNativeTranscriber({ apiKey: 'offline-1542', keepAliveWhileMuted: false })
    try {
      ;(tr1542 as unknown as { active: boolean; session: unknown }).active = true
      ;(tr1542 as unknown as { session: unknown }).session = { sendRealtimeInput: () => {}, close: () => {} }
      ;(tr1542 as unknown as { rescueAi: unknown }).rescueAi = {
        models: {
          generateContent: async () => ({ text: '[UNINTELLIGIBLE]' }),
        },
      }
      tr1542.on('speech_unheard', (ev: SpeechUnheardEvent) => unheardEvents.push(ev))
      tr1542.setActiveExpectation({ kind: 'close_condiments', lang: 'es' })
      ;(tr1542 as unknown as { ignoreUnheardUntilMs: number }).ignoreUnheardUntilMs = 0

      const burst40ms = makePcm16Mono(16_000, 40, 0.032, 220)
      // 1.ª ráfaga de 200ms (< 240ms) -> DEBE emitir 1-shot "¿Sería todo por hoy?"
      for (let i = 0; i < 5; i++) tr1542.pushPcm16(burst40ms)
      tr1542.flushTurn()
      await sleep(620)
      assert.equal(unheardEvents.length, 1, '#1542 200ms [UNINTELLIGIBLE] on close_condiments must emit speech_unheard')
      assert.equal(unheardEvents[0].closingState, true)
      assert.equal(unheardEvents[0].suggestedReplyText, '¿Sería todo por hoy?')

      // 2.ª ráfaga corta <240ms [UNINTELLIGIBLE] en el mismo auto -> tope 1-shot (NO repite en bucle)
      for (let i = 0; i < 5; i++) tr1542.pushPcm16(burst40ms)
      tr1542.flushTurn()
      await sleep(620)
      assert.equal(unheardEvents.length, 1, '#1542 closing unheard prompt must be strictly 1-shot per car')
    } finally {
      await tr1542.closeForCar()
    }

    // 3c. W1#02: 1-word OOV gibberish "sojo" falla drink_or_dessert.matchesChoice (dispara re-verificación contextual)
    const ddSpec = buildContextualEarSpec({ kind: 'drink_or_dessert' })
    assert.ok(ddSpec, 'drink_or_dessert contextual ear spec must exist')
    assert.equal(ddSpec.matchesChoice('sojo'), false, '1-word OOV "sojo" MUST fail drink_or_dessert.matchesChoice')
    assert.equal(isOutOfContextForActiveState('sojo', { kind: 'drink_or_dessert' }), true)
    assert.equal(isOutOfContextForActiveState('No.', { kind: 'drink_or_dessert' }), false)
    assert.equal(isOutOfContextForActiveState('Solo la comida', { kind: 'drink_or_dessert' }), false)
    assert.equal(isOutOfContextForActiveState('Una horchata mediana', { kind: 'drink_or_dessert' }), false)
  }
  console.log('PASS 3 P0-2 Dual-Ear 80ms "No." >4.5s (#1418/#1535/#69) + 1-shot "¿Sería todo por hoy?" (#1542) + OOV "sojo" (W1#02)')

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 4 — P0-3 (Audio Side): Stale Interim Carry-Over Purge (#85 "extra", #45 "green sauce")
  // ═══════════════════════════════════════════════════════════════════════════
  {
    assert.equal(isStaleCarryoverInterim('extra', 'Salsa extra', 4, 2, 2), true, '#85 suffix of prior final must be stale')
    assert.equal(isStaleCarryoverInterim('green sauce', 'with green sauce', 5, 2, 2), true, '#45 suffix must be stale')
    assert.equal(isStaleCarryoverInterim('Verde', 'Salsa extra', 0, 2, 2), true, '0 voice blocks must be stale')
    assert.equal(isStaleCarryoverInterim('extra', 'Dos tacos', 4, 1, 2), true, 'older turnSeq must be stale')
    assert.equal(isStaleCarryoverInterim('Verde', 'Salsa extra', 4, 2, 2), false, 'fresh "Verde" must NOT be stale')

    // En KoreNativeTranscriber real: setMuted(true) envía audioStreamEnd cuando hubo bloques de audio aunque lastInterim === ''
    // y postFlushFallbackTimer NO promueve "extra" / "green sauce" reciclados -> cae a Dual-Ear y emite "Verde" (#85)
    const sentMsgs: Array<Record<string, unknown>> = []
    const finals: string[] = []
    const tr85 = new KoreNativeTranscriber({ apiKey: 'offline-p0-3', keepAliveWhileMuted: false })
    try {
      ;(tr85 as unknown as { active: boolean; session: unknown }).active = true
      ;(tr85 as unknown as { session: unknown }).session = {
        sendRealtimeInput: (msg: Record<string, unknown>) => sentMsgs.push(msg),
        close: () => {},
      }
      ;(tr85 as unknown as { rescueAi: unknown }).rescueAi = {
        models: {
          generateContent: async () => ({ text: 'Verde' }),
        },
      }
      tr85.on('final', (ev: { text: string }) => finals.push(ev.text))
      tr85.setActiveExpectation({ kind: 'salsa_color', lang: 'es' })

      // Enviar 1 bloque sin interim y mutear -> DEBE mandar audioStreamEnd: true
      tr85.pushPcm16(makePcm16Mono(16_000, 40, 0.002))
      sentMsgs.length = 0
      tr85.setMuted(true)
      assert.ok(
        sentMsgs.some((m) => m.audioStreamEnd === true),
        'setMuted(true) must send audioStreamEnd:true whenever audio frames were sent'
      )

      // Turno 2 (#85): turno previo cerró con "Salsa extra"; cliente dice "Verde" (5 bloques = 200ms), pero un interim viejo "extra" quedó colgado
      tr85.setMuted(false)
      ;(tr85 as unknown as { ignoreUnheardUntilMs: number }).ignoreUnheardUntilMs = 0
      ;(tr85 as unknown as { lastTurnFinalText: string }).lastTurnFinalText = 'Salsa extra'
      const verdeBlock = makePcm16Mono(16_000, 40, 0.04, 230)
      for (let i = 0; i < 5; i++) tr85.pushPcm16(verdeBlock)
      ;(tr85 as unknown as { lastInterim: string; lastInterimTurnSeq: number }).lastInterim = 'extra'
      ;(tr85 as unknown as { lastInterimTurnSeq: number }).lastInterimTurnSeq = tr85.getTurnSeq()

      tr85.flushTurn()
      await sleep(620)
      assert.ok(!finals.includes('extra'), '#85 stale interim "extra" MUST NOT be promoted by postFlushFallbackTimer')
      assert.deepEqual(finals, ['Verde'], `#85 refusing stale interim must fall through to Dual-Ear "Verde", got ${JSON.stringify(finals)}`)

      // Turno 3 (#45): stale interim "green sauce" con voiceEnergyBlocksInTurn === 0 TAMPOCO debe promoverse
      finals.length = 0
      ;(tr85 as unknown as { voiceEnergyBlocksInTurn: number }).voiceEnergyBlocksInTurn = 0
      ;(tr85 as unknown as { lastInterim: string; lastInterimTurnSeq: number }).lastInterim = 'green sauce'
      ;(tr85 as unknown as { lastInterimTurnSeq: number }).lastInterimTurnSeq = tr85.getTurnSeq()
      tr85.flushTurn()
      await sleep(520)
      assert.ok(!finals.includes('green sauce'), '#45 stale interim "green sauce" with 0 voice blocks MUST NOT be promoted')
    } finally {
      await tr85.closeForCar()
    }
  }
  console.log('PASS 4 P0-3 Audio: purga audioStreamEnd + bloqueo de interim reciclado ("extra"/"green sauce") con caída a Dual-Ear')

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
  // PASS 5 — P0-3 (Brain Side): pending.kind === 'salsa_color' ante "extra" repregunta "¿Verde o roja?" (#85)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    brain.resetForNewCar()
    await brain.processCustomerTurn('Me da dos tacos de asada', 'es')
    brain.pending = {
      kind: 'salsa_color',
      rawDishName: 'Salsa Extra',
      quantity: 1,
      askedAtMs: Date.now(),
    }
    const rExtra = await brain.processCustomerTurn('extra', 'es')
    assert.equal(brain.pending?.kind, 'salsa_color', `#85 pending.kind must stay salsa_color on "extra", reply="${rExtra.replyText}"`)
    assert.match(rExtra.replyText, /verde.*roja|roja.*verde/i, `#85 must re-ask verde o roja: "${rExtra.replyText}"`)
    const hasInventedRoja = brain.order.lines.some(
      (l) => /salsa\s+roja/i.test(l.name) || l.modifiers.some((m) => /salsa\s+roja/i.test(m.name))
    )
    assert.equal(hasInventedRoja, false, '#85 MUST NEVER invent Salsa Roja on ambiguous "extra"')

    const rVerde = await brain.processCustomerTurn('Verde', 'es')
    assert.equal(brain.pending, null)
    const hasVerde =
      brain.order.lines.some((l) => /salsa\s+verde/i.test(l.name)) ||
      brain.order.lines.some((l) => l.modifiers.some((m) => /salsa\s+verde/i.test(m.name)))
    assert.equal(hasVerde, true, `#85 "Verde" after re-ask must apply Salsa Verde: ${JSON.stringify(rVerde.order.lines)}`)
  }
  console.log('PASS 5 P0-3 Brain (#85): pending=salsa_color con "extra" repregunta "¿Verde o roja?" sin inventar Salsa Roja')

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 6 — P1-1: Side-Order "dos órdenes de frijoles" (#213) & "separate orders" Containers Clarification (#96)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 6a. Contratos puros en sub-order-state.ts
    for (const sidePhrase of [
      'una orden de arroz',
      'las dos órdenes de frijoles',
      'dos ordenes de frijoles',
      'two orders of beans',
      'three orders of tacos',
      'segunda orden de arroz',
    ]) {
      assert.equal(detectRequestedSubOrderCount(sidePhrase), null, `Must NOT detect sub-orders on "${sidePhrase}"`)
      assert.equal(SPLIT_ORDER_1_CUE_RE.test(sidePhrase), false, `SPLIT_ORDER_1_CUE_RE must reject "${sidePhrase}"`)
      assert.equal(NEXT_SUBORDER_RE.test(sidePhrase), false, `NEXT_SUBORDER_RE must reject "${sidePhrase}"`)
    }
    assert.equal(detectRequestedSubOrderCount('dos órdenes separadas'), 2)
    assert.equal(NEXT_SUBORDER_RE.test('la segunda orden'), true)

    // 6b. #213 en KoreOrderBrain real: "una orden de arroz" + "las dos órdenes de frijoles" mantiene expectedSubOrders === 1
    brain.resetForNewCar()
    await brain.processCustomerTurn('Me da una mulita de asada regular', 'es')
    await brain.processCustomerTurn('Y una orden de arroz', 'es')
    const rFrijoles = await brain.processCustomerTurn('Y las dos órdenes de frijoles', 'es')
    assert.equal(rFrijoles.order.expectedSubOrders, 1, `#213 expectedSubOrders must remain 1: ${rFrijoles.replyText}`)
    assert.equal(rFrijoles.order.activeSubOrder, 1)
    const rClose213 = await brain.processCustomerTurn('Eso es todo', 'es')
    assert.ok(
      !/segunda\s+orden|second\s+order/i.test(rClose213.replyText),
      `#213 must NOT ask for a 2nd order on "Eso es todo": "${rClose213.replyText}"`
    )

    // 6c. #96 en KoreOrderBrain real: "two veggie tacos" -> "No, separate orders" aclara envases vs cuentas
    brain.resetForNewCar()
    const rVeggie = await brain.processCustomerTurn('Can I get two veggie tacos?', 'en')
    assert.ok(rVeggie.order.lines.some((l) => /taco.*veg/i.test(l.name) && l.quantity === 2))
    const rSepAsk = await brain.processCustomerTurn('No, separate orders', 'en')
    assert.match(
      rSepAsk.replyText,
      /separate\s+containers|platos\s+separados|one\s+check|misma\s+cuenta/i,
      `#96 must clarify separate containers vs separate checks: "${rSepAsk.replyText}"`
    )
    const rSepContainers = await brain.processCustomerTurn('Two separate containers, yeah', 'en')
    assert.equal(
      rSepContainers.order.expectedSubOrders,
      1,
      `#96 "separate containers" must keep expectedSubOrders === 1, reply="${rSepContainers.replyText}"`
    )
    const vegLine = rSepContainers.order.lines.find((l) => /taco.*veg/i.test(l.name))
    assert.ok(
      vegLine && /separad|separate|1\/1|1\\1/i.test(vegLine.notes || ''),
      `#96 expected separate-container packing note on veggie tacos, got notes="${vegLine?.notes}"`
    )

    // Control #96b: si el cliente aclara "two separate checks", SÍ abre Sub-Order #2
    brain.resetForNewCar()
    await brain.processCustomerTurn('Can I get two veggie tacos?', 'en')
    await brain.processCustomerTurn('No, separate orders', 'en')
    const rTwoChecks = await brain.processCustomerTurn('Pay separate on two checks', 'en')
    assert.equal(rTwoChecks.order.expectedSubOrders, 2, '#96 "two checks" must open Sub-Order #2')
  }
  console.log('PASS 6 P1-1 (#213 + #96): "dos órdenes de frijoles" conserva 1 cuenta y "separate orders" aclara envases separados')

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 7 — P1-2: Plato Mitad y Mitad + Tortilla (#166) & Super Nachos Half-Meat Sin Duplicación Hablada (#69)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 7a. #166: "el plato de carne asada y pollo mitad y mitad" -> Plato Asada [Half Pollo] + pregunta tortilla (jamás "¿de qué carne?" ni handoff)
    brain.resetForNewCar()
    const r166a = await brain.processCustomerTurn('Me da el plato de carne asada y pollo mitad y mitad', 'es')
    assert.equal(r166a.shouldHandoffToCashier ?? false, false, `#166 MUST NOT handoff to cashier: "${r166a.replyText}"`)
    assert.ok(!/de\s+qu[eé]\s+carne/i.test(r166a.replyText), `#166 MUST NOT ask "¿de qué carne?": "${r166a.replyText}"`)

    let finalOrder166 = r166a.order
    if (!finalOrder166.lines.some((l) => /^plato\s+/i.test(l.name))) {
      assert.match(r166a.replyText, /ma[ií]z|harina|tortilla/i, `#166 expected tortilla prompt, got "${r166a.replyText}"`)
      const r166b = await brain.processCustomerTurn('De maíz', 'es')
      assert.equal(r166b.shouldHandoffToCashier ?? false, false)
      finalOrder166 = r166b.order
    } else if (/ma[ií]z|harina|tortilla/i.test(r166a.replyText)) {
      const r166b = await brain.processCustomerTurn('De maíz', 'es')
      finalOrder166 = r166b.order
    }
    const platoLine = finalOrder166.lines.find((l) => /^plato\s+/i.test(l.name))
    assert.ok(platoLine, `#166 expected Plato in cart, got ${JSON.stringify(finalOrder166.lines)}`)
    assert.ok(
      platoLine.modifiers.some((m) => /half\s+(?:pollo|asada)/i.test(m.name)),
      `#166 expected Half Pollo/Asada modifier on Plato: ${JSON.stringify(platoLine.modifiers)}`
    )
    assert.ok(
      platoLine.modifiers.some((m) => /corn\s+tortilla|ma[ií]z/i.test(m.name)),
      `#166 expected Corn Tortilla modifier on Plato: ${JSON.stringify(platoLine.modifiers)}`
    )

    // 7b. #69: Super Nachos mitad asada + mitad cabeza + doble carne = $15.28 exactos y "mitad asada y mitad cabeza" dicho UNA sola vez
    let st69 = createKoreOrderState()
    const add69 = applyKoreTool(
      st69,
      brain.menu,
      'add_item',
      {
        item_name: 'Super Nachos Asada',
        quantity: 1,
        modifiers: ['Half Cabeza', 'Doble Carne', 'Queso on the chips'],
      },
      { customerText: 'unos super nachos mitad asada y mitad cabeza con doble carne todo encima' }
    )
    assert.equal(add69.result.ok, true, `#69 Super Nachos half+double failed: ${JSON.stringify(add69.result)}`)
    st69 = add69.state
    assert.equal(st69.lines[0].lineTotalCents, 1528, `#69 expected exact $15.28 (1528 cents), got ${st69.lines[0].lineTotalCents}`)

    const spokenEs69 = formatKoreSpokenOrderReadback(st69, { lang: 'es', includeTotal: false }).itemsReadback
    const matchesEs69 = spokenEs69.match(/mitad\s+\w+\s+y\s+mitad\s+\w+/gi) || []
    assert.equal(
      matchesEs69.length,
      1,
      `#69 ES readback must mention "mitad X y mitad Y" ONCE (no duplication), got "${spokenEs69}"`
    )

    const spokenEn69 = formatKoreSpokenOrderReadback(st69, { lang: 'en', includeTotal: false }).itemsReadback
    const matchesEn69 = spokenEn69.match(/half\s+\w+\s+and\s+half\s+\w+/gi) || []
    assert.equal(
      matchesEn69.length,
      1,
      `#69 EN readback must mention "half X and half Y" ONCE (no duplication), got "${spokenEn69}"`
    )
  }
  console.log('PASS 7 P1-2 (#166 Plato Asada [Half Pollo + Corn Tortilla] sin handoff + #69 Super Nachos $15.28 sin duplicar mitad)')

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 8 — P1-3: "a second large horchata" (#1388), Phantom-Dedup Closing (#1509), & Driver Pickup Rescue (#1526, #1527, #23)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 8a. #1388: "Can I have a second large horchata?" agrega la 2.ª Large Horchata (2x)
    assert.equal(ADDITIVE_QTY_CUE_RE.test('Can I have a second large horchata?'), true)
    brain.resetForNewCar()
    await brain.processCustomerTurn('Can I get two asada tacos and a large horchata?', 'en')
    const r1388 = await brain.processCustomerTurn('Can I have a second large horchata?', 'en')
    const totalHorchatas = r1388.order.lines
      .filter((l) => /large\s+horchata/i.test(l.name))
      .reduce((sum, l) => sum + l.quantity, 0)
    assert.equal(totalHorchatas, 2, `#1388 expected 2x Large Horchata, got ${totalHorchatas}: ${JSON.stringify(r1388.order.lines)}`)

    // 8b. #1509: multi-ítem con drink_size preserva el 2.º platillo ("y un taco de asada") y "mediana Eso sería todo" confirma limpio
    brain.resetForNewCar()
    const r1509a = await brain.processCustomerTurn('Me da un agua de piña y un taco de asada', 'es')
    const r1509b = await brain.processCustomerTurn('Mediana. Eso sería todo.', 'es')
    assert.ok(
      r1509b.order.lines.some((l) => /medium\s+pi[ñn]a/i.test(l.name)),
      `#1509 expected Medium Piña in cart: ${JSON.stringify(r1509b.order.lines)}`
    )
    assert.ok(
      r1509b.order.lines.some((l) => /taco\s+asada/i.test(l.name)) ||
        r1509a.order.lines.some((l) => /taco\s+asada/i.test(l.name)),
      `#1509 trailing "y un taco de asada" must NOT be lost across drink_size: ${JSON.stringify(r1509b.order.lines)}`
    )
    assert.ok(
      !r1509b.toolsExecuted.some((t) => /confirm_order:blocked_by_prior_error/i.test(t)),
      `#1509 confirm_order must NOT be blocked by phantom dedup: ${JSON.stringify(r1509b.toolsExecuted)}`
    )
    assert.ok(
      !/de\s+qu[eé]\s+carne|no\s+pude|error/i.test(r1509b.replyText),
      `#1509 closing turn must confirm/advance cleanly without error prompt: "${r1509b.replyText}"`
    )

    // Control determinista #1509c: cuando el ítem ya fue agregado en el turno y el LLM emite add_item duplicado + confirm_order
    // en "mediana Eso sería todo", guard:benign_phantom_dedup_noop NO debe bloquear confirm_order!
    const aiModelsRef1509 = (brain as unknown as { ai: { models: { generateContent: (...a: unknown[]) => Promise<unknown> } } }).ai.models
    const origGen1509 = aiModelsRef1509.generateContent
    try {
      brain.resetForNewCar()
      await brain.processCustomerTurn('Me da dos tacos de asada y un agua de piña mediana', 'es')
      aiModelsRef1509.generateContent = async () => ({
        text: JSON.stringify({
          reply: '¡Perfecto, muchas gracias, pase a la ventanilla por favor!',
          actions: [
            { tool: 'add_item', args: { item_name: 'Medium Piña', quantity: 1 } },
            { tool: 'confirm_order', args: {} },
          ],
        }),
      })
      const r1509Det = await brain.processCustomerTurn('mediana, uh, eso sería todo', 'es')
      assert.ok(
        !r1509Det.toolsExecuted.some((t) => /confirm_order:blocked_by_prior_error/i.test(t)),
        `#1509c redundant add_item on closing turn MUST NOT block confirm_order: ${JSON.stringify(r1509Det.toolsExecuted)}`
      )
      const pinaCount = r1509Det.order.lines
        .filter((l) => /medium\s+pi[ñn]a/i.test(l.name))
        .reduce((s, l) => s + l.quantity, 0)
      assert.equal(pinaCount, 1, `#1509c redundant add_item must not duplicate Medium Piña (got ${pinaCount})`)
    } finally {
      aiModelsRef1509.generateContent = origGen1509
    }

    // 8c. #1526, #1527 & #23: Driver pickup stopwords vs real customer name "Ray"
    assert.deepEqual(extractDriverOrdersFromText('Picking up DoorDash', true), [])
    assert.deepEqual(extractDriverOrdersFromText('I have an order for pickup', true), [])
    const rayExtracted = extractDriverOrdersFromText('I have a DoorDash order for Ray', false)
    assert.equal(rayExtracted.length, 1)
    assert.equal(rayExtracted[0].customer_name, 'Ray')

    brain.resetForNewCar()
    const r1527 = await brain.processCustomerTurn('Picking up DoorDash', 'en')
    assert.equal(r1527.shouldCloseSession, false, '#1527 "Picking up DoorDash" must NOT close session without a customer name')
    assert.ok(
      !/picking\s+up\s+doordash/i.test(r1527.replyText),
      `#1527 must NEVER say "for Picking Up DoorDash": "${r1527.replyText}"`
    )
    assert.match(r1527.replyText, /name|nombre/i, `#1527 must ask for the customer name: "${r1527.replyText}"`)

    brain.resetForNewCar()
    const r1526 = await brain.processCustomerTurn('I have an order for pickup', 'en')
    assert.equal(r1526.shouldCloseSession, false)
    assert.match(r1526.replyText, /name|doordash|uber|pickup/i, `#1526 must ask for pickup name/platform: "${r1526.replyText}"`)

    brain.resetForNewCar()
    const r23 = await brain.processCustomerTurn('I have a DoorDash order for Ray', 'en')
    assert.equal(r23.order.sessionKind, 'driver_pickup', `#23 expected driver_pickup sessionKind, reply="${r23.replyText}"`)
    const registeredNames = [
      r23.order.driverPickup?.customerName || '',
      ...(r23.order.driverPickup?.orders?.map((o) => o.customerName || '') || []),
    ].join(' ')
    assert.match(registeredNames, /\bRay\b/i, `#23 expected driver pickup registered for "Ray", got "${registeredNames}"`)
  }
  console.log('PASS 8 P1-3 (#1388 2x Large Horchata + #1509 drink_size multi-ítem/close + #1526/#1527/#23 Driver Pickup Ray)')

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 9 — P1-4: Breakfast Burrito & Huevos a la Mexicana FAQ (#2, #96), "burrito supre" (#21),
  //          Empty-Cart "¿Cómo?" & "¿Es un robot?" (#1450), "quesadilla regular" (#213),
  //          "poco arroz" (#243) & update_item Modifier Over-Stripping Guard (#282)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 9a. #2: "What comes in the breakfast burritos?" responde ingredientes y agrega 0 ítems
    brain.resetForNewCar()
    const rFaqBf = await brain.processCustomerTurn('What comes in the breakfast burritos?', 'en')
    assert.equal(rFaqBf.order.lines.length, 0, `#2 ingredient question must NOT add items: ${JSON.stringify(rFaqBf.order.lines)}`)
    assert.match(rFaqBf.replyText, /eggs?|huevos?/i, `#2 must mention eggs: "${rFaqBf.replyText}"`)
    assert.match(rFaqBf.replyText, /rice|beans|arroz|frijol/i, `#2 must mention rice/beans: "${rFaqBf.replyText}"`)

    // 9b. #96: Huevos a la Mexicana ingredientes exactos reales (CERO queso/cotija/queso fresco/guacamole/lechuga)
    brain.resetForNewCar()
    const rFaqMex = await brain.processCustomerTurn('What comes in the huevos a la mexicana?', 'en')
    assert.equal(rFaqMex.order.lines.length, 0)
    assert.match(rFaqMex.replyText, /eggs?|huevos?/i)
    assert.match(rFaqMex.replyText, /tomato|tomate|jitomate/i)
    assert.match(rFaqMex.replyText, /onion|cebolla/i)
    assert.ok(
      !/\b(?:cotija|queso\s+fresco|cheese|guacamole|guac|lettuce|lechuga)\b/i.test(rFaqMex.replyText),
      `#96 Huevos a la Mexicana MUST NOT hallucinate cheese/guac/lettuce: "${rFaqMex.replyText}"`
    )

    // 9c. #21: "burrito supre de asada" (crudo directo al brain) -> Super Burrito Asada ($11.69 = 1169 cents)
    assert.match(normalizeAsrOrderPhrases('burrito supre de asada'), /super\s+burrito/i)
    brain.resetForNewCar()
    const r21 = await brain.processCustomerTurn('Me da un burrito supre de asada', 'es')
    const sb21 = r21.order.lines.find((l) => /super\s+burrito\s+asada/i.test(l.name))
    assert.ok(sb21, `#21 expected Super Burrito Asada, got ${JSON.stringify(r21.order.lines)}`)
    assert.equal(sb21.lineTotalCents, 1169)

    // 9d. #1450: Carrito vacío "¿Cómo?" re-saluda con calidez & "¿Es un robot?" responde identidad
    assert.equal(AI_IDENTITY_QUESTION_RE.test('¿Es un robot?'), true)
    assert.equal(AI_IDENTITY_QUESTION_RE.test('¿Sí es un robot o no?'), true)
    brain.resetForNewCar()
    const rComo = await brain.processCustomerTurn('¿Cómo?', 'es')
    assert.equal(rComo.order.lines.length, 0)
    assert.ok(
      !/me\s+lo\s+repite|acercarse\s+un\s+poco\s+m[aá]s\s+a\s+la\s+pantalla/i.test(rComo.replyText),
      `#1450 empty-cart "¿Cómo?" must re-greet instead of asking to repeat: "${rComo.replyText}"`
    )
    assert.match(rComo.replyText, /tacos\s+gavil[aá]n|ordenar|ayudarle|servirle|gustar[ií]a/i)

    const rRobot = await brain.processCustomerTurn('¿Es un robot?', 'es')
    assert.equal(rRobot.shouldHandoffToCashier ?? false, false)
    assert.ok(
      !/acercarse\s+un\s+poco\s+m[aá]s\s+a\s+la\s+pantalla/i.test(rRobot.replyText),
      `#1450 "¿Es un robot?" must answer identity, not screen pull-closer: "${rRobot.replyText}"`
    )
    assert.match(rRobot.replyText, /asistente|virtual|tacos\s+gavil[aá]n|ordenar|gustar[ií]a/i)

    // 9e. #213: "una mulita de asada" luego "una quesadilla regular" -> Quesadilla Queso ($5.49 = 549 cents, NO Quesadilla Asada!)
    brain.resetForNewCar()
    await brain.processCustomerTurn('Me da una mulita de asada regular', 'es')
    const rQuesa213 = await brain.processCustomerTurn('Y una quesadilla regular', 'es')
    const quesaLine = rQuesa213.order.lines.find((l) => /quesadilla/i.test(l.name))
    assert.ok(quesaLine, `#213 expected Quesadilla in cart: ${JSON.stringify(rQuesa213.order.lines)}`)
    assert.equal(quesaLine.name, 'Quesadilla Queso', `#213 meatless "una quesadilla regular" MUST NOT inherit Asada, got ${quesaLine.name}`)
    assert.equal(quesaLine.lineTotalCents, 549)

    // 9f. #243: "poco arroz" guarda nota "Poco arroz" con CERO [No Rice]
    const extPoco = extractExplicitModifiers('poco arroz')
    assert.equal(extPoco.mods.includes('No Rice'), false, '#243 extractExplicitModifiers("poco arroz") MUST NOT output No Rice')
    brain.resetForNewCar()
    await brain.processCustomerTurn('Me da un burrito de asada', 'es')
    const r243 = await brain.processCustomerTurn('Regular, con poco arroz', 'es')
    const bur243 = r243.order.lines.find((l) => /burrito\s+asada/i.test(l.name))
    assert.ok(bur243, `#243 expected Burrito Asada in cart: ${JSON.stringify(r243.order.lines)}`)
    assert.equal(
      bur243.modifiers.some((m) => /no\s+rice|sin\s+arroz/i.test(m.name)),
      false,
      `#243 "poco arroz" MUST NEVER attach [No Rice]: ${JSON.stringify(bur243.modifiers)}`
    )
    assert.match(bur243.notes || '', /poco\s+arroz/i, `#243 expected note "Poco arroz", got "${bur243.notes}"`)

    // 9g. #282: update_item "No onion and no cheese on the burrito" NO agrega [No Cilantro, No Sour Cream]
    //     Prueba tanto en vivo (LLM real) como determinista cuando el LLM emite el modificador compuesto de Toast
    //     "No Onions & Cilantro" + "No Sour Cream" no pedidos por el cliente.
    brain.resetForNewCar()
    await brain.processCustomerTurn('Can I get a super quesadilla al pastor with no sour cream?', 'en')
    await brain.processCustomerTurn('And a super burrito al pastor', 'en')
    const r282 = await brain.processCustomerTurn('No onion and no cheese on the burrito', 'en')
    const bur282 = r282.order.lines.find((l) => /super\s+burrito\s+pastor/i.test(l.name))
    assert.ok(bur282, `#282 expected Super Burrito Pastor: ${JSON.stringify(r282.order.lines)}`)
    const bur282Mods = bur282.modifiers.map((m) => m.name)
    assert.ok(bur282Mods.some((m) => /no\s+onions?/i.test(m)), `#282 expected No Onions on burrito: ${JSON.stringify(bur282Mods)}`)
    assert.ok(bur282Mods.some((m) => /no\s+cheese/i.test(m)), `#282 expected No Cheese on burrito: ${JSON.stringify(bur282Mods)}`)
    assert.equal(
      bur282Mods.some((m) => /no\s+cilantro/i.test(m)),
      false,
      `#282 MUST NOT over-strip No Cilantro on burrito: ${JSON.stringify(bur282Mods)}`
    )
    assert.equal(
      bur282Mods.some((m) => /no\s+sour\s+cream/i.test(m)),
      false,
      `#282 MUST NOT leak No Sour Cream onto burrito: ${JSON.stringify(bur282Mods)}`
    )

    // Control determinista #282b: si el LLM estructurado envía ["No Onions & Cilantro", "No Cilantro", "No Sour Cream", "No Cheese"]
    // para "No onion and no cheese on the burrito", la guardia real de runStructuredLlmBrain -> update_item DEBE conservar No Onion + No Cheese
    // y filtrar No Cilantro + No Sour Cream!
    const aiModelsRef282 = (brain as unknown as { ai: { models: { generateContent: (...a: unknown[]) => Promise<unknown> } } }).ai.models
    const origGen282 = aiModelsRef282.generateContent
    try {
      brain.resetForNewCar()
      await brain.processCustomerTurn('Can I get a super quesadilla al pastor with no sour cream?', 'en')
      await brain.processCustomerTurn('And a super burrito al pastor', 'en')
      const burTargetId = brain.order.lines.find((l) => /super\s+burrito\s+pastor/i.test(l.name))!.lineId
      aiModelsRef282.generateContent = async () => ({
        text: JSON.stringify({
          reply: 'Got it, no onion and no cheese on the super pastor burrito. Anything else?',
          actions: [
            {
              tool: 'update_item',
              args: {
                line_id: burTargetId,
                add_modifiers: ['No Onions & Cilantro', 'No Cilantro', 'No Sour Cream', 'No Cheese'],
              },
            },
          ],
        }),
      })
      const r282Det = await brain.processCustomerTurn('No onion and no cheese on the burrito', 'en')
      const bur282Det = r282Det.order.lines.find((l) => l.lineId === burTargetId)!
      const detMods = bur282Det.modifiers.map((m) => m.name)
      assert.ok(detMods.some((m) => /no\s+onions?/i.test(m)), `#282b deterministic must keep No Onion: ${JSON.stringify(detMods)}`)
      assert.ok(detMods.some((m) => /no\s+cheese/i.test(m)), `#282b deterministic must keep No Cheese: ${JSON.stringify(detMods)}`)
      assert.equal(
        detMods.some((m) => /no\s+cilantro/i.test(m)),
        false,
        `#282b compound "No Onions & Cilantro" MUST NOT leak No Cilantro when customer only said "No onion and no cheese": ${JSON.stringify(detMods)}`
      )
      assert.equal(
        detMods.some((m) => /no\s+sour\s+cream/i.test(m)),
        false,
        `#282b MUST NOT leak No Sour Cream: ${JSON.stringify(detMods)}`
      )
    } finally {
      aiModelsRef282.generateContent = origGen282
    }
  }
  console.log('PASS 9 P1-4 (#2/#96 FAQs + #21 supre + #1450 ¿Cómo?/robot + #213 Quesadilla Queso + #243 Poco arroz + #282 update_item)')

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 10 — P1-5: Rescates Fonéticos Bilingües (#1494 huarache->horchata, #236 har-my-ka->jamaica,
  //           #122 agua->horchata, #146 No meat), Guardia Auto-Corrección (#1474),
  //           Tope VAD Sirena 9.5s (#1522) & Tope Deferrals Motor 2x (#30)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 10a. #1494, #236, #122: normalizador + KoreOrderBrain con transcripciones crudas de ASR
    assert.match(normalizeAsrOrderPhrases('Can I get an huarache?'), /\bhorchata\b/i)
    assert.match(normalizeAsrOrderPhrases('Can I get a huarache?'), /\bhorchata\b/i)
    assert.match(normalizeAsrOrderPhrases('Can I get a medium har-my-ka?'), /\bmedium\s+jamaica\b/i)
    assert.equal(normalizeAsrOrderPhrases('un agua, una horchata mediana'), 'una horchata mediana')

    brain.resetForNewCar()
    const r1494a = await brain.processCustomerTurn('Can I get an huarache?', 'en')
    assert.ok(
      !/don'?t\s+(?:carry|have|sell)|no\s+manejamos|huarache/i.test(r1494a.replyText),
      `#1494 "an huarache" must resolve to horchata, not off-menu: "${r1494a.replyText}"`
    )
    brain.resetForNewCar()
    const r1494b = await brain.processCustomerTurn('Can I get a huarache?', 'en')
    assert.ok(
      !/don'?t\s+(?:carry|have|sell)|no\s+manejamos|huarache/i.test(r1494b.replyText),
      `#1494 "a huarache" must resolve to horchata, not off-menu: "${r1494b.replyText}"`
    )

    brain.resetForNewCar()
    const r236 = await brain.processCustomerTurn('Can I get a medium har-my-ka?', 'en')
    assert.equal(r236.order.lines.length, 1)
    assert.equal(r236.order.lines[0].name, 'Medium Jamaica')

    brain.resetForNewCar()
    const r122 = await brain.processCustomerTurn('un agua, una horchata mediana', 'es')
    assert.equal(r122.order.lines.length, 1, `#122 must NOT add extra Bottled Water: ${JSON.stringify(r122.order.lines)}`)
    assert.equal(r122.order.lines[0].name, 'Medium Horchata')

    // 10b. #146 & #156: "No meat" / "sin carne" en contextual-ear + Super Burrito no meat + dish_for_meat qty=6
    const meatSpec = buildContextualEarSpec({ kind: 'meat' })
    assert.ok(meatSpec && /no\s+meat/i.test(meatSpec.promptHint), '#146 meat promptHint must include "no meat"')
    assert.equal(isOutOfContextForActiveState('No meat', { kind: 'meat' }), false)
    assert.equal(isOutOfContextForActiveState('sin carne', { kind: 'meat' }), false)

    // 1-turn "Super Burrito no meat": o aclara Beans/Rice/Cheese ($9.49) vs Vegetariano ($11.69), o agrega directo sin carne (JAMÁS pastor/asada!)
    brain.resetForNewCar()
    const r146OneTurn = await brain.processCustomerTurn('Can I get a super burrito no meat?', 'en')
    assert.ok(
      r146OneTurn.order.lines.some((l) => /super\s+burrito.*(?:beans|veg)/i.test(l.name)) ||
        /beans\/rice\/cheese|vegetariano|veggie/i.test(r146OneTurn.replyText),
      `#146 1-turn must clarify or add meatless Super Burrito: reply="${r146OneTurn.replyText}" lines=${JSON.stringify(r146OneTurn.order.lines)}`
    )
    assert.ok(
      !r146OneTurn.order.lines.some((l) => /pastor|asada|pollo|carnitas/i.test(l.name)),
      `#146 "Super Burrito no meat" MUST NOT add meat: ${JSON.stringify(r146OneTurn.order.lines)}`
    )

    // 2-turn real #146 ("Can I get a super burrito?" -> pending='meat' -> "No meat") -> Super Burrito Beans/Rice/Cheese ($9.49 = 949 cents)
    brain.resetForNewCar()
    await brain.processCustomerTurn('Can I get a super burrito?', 'en')
    const r146TwoTurn = await brain.processCustomerTurn('No meat', 'en')
    assert.ok(
      r146TwoTurn.order.lines.some((l) => l.name === 'Super Burrito Beans/Rice/Cheese' && l.lineTotalCents === 949),
      `#146 2-turn pending=meat + "No meat" expected Super Burrito Beans/Rice/Cheese ($9.49), got ${JSON.stringify(r146TwoTurn.order.lines)}`
    )

    brain.resetForNewCar()
    await brain.processCustomerTurn('Me da seis de asada', 'es')
    const r156 = await brain.processCustomerTurn('Tacos', 'es')
    const t156 = r156.order.lines.find((l) => /taco\s+asada/i.test(l.name))
    assert.ok(t156 && t156.quantity === 6, `#156 dish_for_meat must preserve pending qty=6, got ${JSON.stringify(r156.order.lines)}`)

    // 10c. #1474: "No, uh, a" después de close_condiments NO hace fast-close
    brain.resetForNewCar()
    await brain.processCustomerTurn('Can I get three asada tacos?', 'en')
    await brain.processCustomerTurn("That's it.", 'en')
    const r1474 = await brain.processCustomerTurn('No, uh, a', 'en')
    assert.equal(
      r1474.shouldCloseSession,
      false,
      `#1474 dangling self-repair "No, uh, a" after close_condiments MUST NOT fast-close! reply="${r1474.replyText}"`
    )

    // 10d. #1522: Sirena continua de 21s se corta a los MAX_CONTINUOUS_VAD_MS = 9,500ms forzando flushTurn + recalibración
    assert.equal(MAX_CONTINUOUS_VAD_MS, 9_500)
    const sirenLogs: string[] = []
    const tr1522 = new KoreNativeTranscriber({
      apiKey: 'offline-1522',
      keepAliveWhileMuted: false,
      onLog: (m) => sirenLogs.push(m),
    })
    try {
      ;(tr1522 as unknown as { active: boolean; session: unknown }).active = true
      ;(tr1522 as unknown as { session: unknown }).session = { sendRealtimeInput: () => {}, close: () => {} }
      const sirenFrame40ms = makePcm16Mono(16_000, 40, 0.055, 620)
      let forcedFlushAtFrame = -1
      // 250 bloques * 40 ms = 10,000 ms (> 9,500 ms)
      for (let f = 1; f <= 250; f++) {
        tr1522.pushPcm16(sirenFrame40ms)
        if (!(tr1522 as unknown as { speechOpen: boolean }).speechOpen) {
          forcedFlushAtFrame = f
          break
        }
      }
      // 9,500 ms / 40 ms = 237.5 -> bloque 238!
      assert.ok(
        forcedFlushAtFrame >= 235 && forcedFlushAtFrame <= 240,
        `#1522 continuous VAD must force flushTurn at ~9.5s (frame 238), got frame=${forcedFlushAtFrame}`
      )
      assert.ok(
        sirenLogs.some((l) => l.includes('Max continuous VAD')),
        `#1522 expected Max continuous VAD log, got ${JSON.stringify(sirenLogs)}`
      )
    } finally {
      await tr1522.closeForCar()
    }

    // 10e. #30: MAX_EMPTY_CART_VAD_DEFERRALS === 2 fuerza el silence nudge tras 2 diferimientos bajo ruido de motor
    assert.equal(MAX_EMPTY_CART_VAD_DEFERRALS, 2)
    brain.resetForNewCar()
    const cfg = { ...parseCliConfig([]), mode: 'live' as const, broadcastToTabletInShadow: false }
    const spokenNudges: Array<{ text: string; clipKey?: string }> = []
    const stubVoice = {
      speak: async (_lane: number, text: string, opts?: { clipKey?: string }) => {
        spokenNudges.push({ text, clipKey: opts?.clipKey })
        return { utteranceId: 'u-nudge', ttfaMs: 1, fromCache: true, cancelled: false, emittedAudio: false }
      },
      cancelCurrent: () => {},
    } as unknown as KoreVoiceSynth

    const runner = new KoreLaneRunner(1, cfg, brain, stubVoice, null, sb)
    ;(runner.tabletSync as unknown as { enabled: boolean }).enabled = false
    try {
      ;(runner as unknown as { sessionActive: boolean; sessionEpoch: number }).sessionActive = true
      ;(runner as unknown as { sessionEpoch: number }).sessionEpoch = 77
      runner.transcriber.isSpeechActiveRecently = () => true // motor diésel continuo activando VAD sin interim

      // Diferimiento #1 (0 -> 1)
      ;(runner as unknown as { armSilenceNudge: (ep: number, ms?: number) => void }).armSilenceNudge(77, 15)
      await sleep(35)
      ;(runner as unknown as { clearSilenceNudge: () => void }).clearSilenceNudge()
      assert.equal((runner as unknown as { silenceNudgeSkipRetries: number }).silenceNudgeSkipRetries, 1)
      assert.equal(spokenNudges.length, 0)

      // Diferimiento #2 (1 -> 2 === MAX_EMPTY_CART_VAD_DEFERRALS)
      ;(runner as unknown as { armSilenceNudge: (ep: number, ms?: number) => void }).armSilenceNudge(77, 15)
      await sleep(35)
      ;(runner as unknown as { clearSilenceNudge: () => void }).clearSilenceNudge()
      assert.equal((runner as unknown as { silenceNudgeSkipRetries: number }).silenceNudgeSkipRetries, 2)
      assert.equal(spokenNudges.length, 0)

      // Intento #3 (alcanzó tope 2/2 sin interim) -> DEBE forzar y emitir el aviso bilingüe de paciencia!
      ;(runner as unknown as { armSilenceNudge: (ep: number, ms?: number) => void }).armSilenceNudge(77, 15)
      await sleep(45)
      assert.equal(spokenNudges.length, 1, '#30 greeting nudge MUST fire after 2 empty-cart VAD deferrals')
      assert.equal(spokenNudges[0].clipKey, 'silence_nudge_bilingual')
    } finally {
      ;(runner as unknown as { clearSilenceNudge: () => void }).clearSilenceNudge()
      ;(runner as unknown as { sessionActive: boolean }).sessionActive = false
      await runner.transcriber.closeForCar()
    }
  }
  console.log('PASS 10 P1-5 (#1494 huarache + #236 har-my-ka + #122 agua + #146 No meat + #1474 self-repair + #1522 9.5s VAD + #30 2x nudge)')

  // ═══════════════════════════════════════════════════════════════════════════
  // PASS 11 — P0-HW: Post-Confirm Reopen Guard en orderConfirmedAwaitingDeparture (#1553, #204, #896)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // 11a. Clasificador puro shouldReopenConfirmedOrder
    assert.equal(
      shouldReopenConfirmedOrder({
        text: 'And the coconut water',
        elapsedMs: 3_500,
        menu: brain.menu,
        existingLineNames: ['Taco Asada', 'Cup of Water'],
      }),
      'ignore',
      '#1553 off-menu overhear "And the coconut water" MUST be ignored'
    )
    assert.equal(
      shouldReopenConfirmedOrder({
        text: 'And uh, the cup of water?',
        elapsedMs: 4_000,
        menu: brain.menu,
        existingLineNames: ['Taco Asada', 'Cup of Water'],
      }),
      'ignore',
      '#1553 muffled overhear "And uh, the cup of water?" MUST be ignored'
    )
    assert.equal(
      shouldReopenConfirmedOrder({
        text: 'un burrito al pastor',
        elapsedMs: 5_000,
        menu: brain.menu,
        existingLineNames: ['Burrito Pastor'],
      }),
      'ignore',
      '#204 passive readback of existing item without additive verb MUST be ignored'
    )
    assert.equal(
      shouldReopenConfirmedOrder({
        text: 'Actually add a medium horchata',
        elapsedMs: 4_000,
        menu: brain.menu,
        existingLineNames: ['Taco Asada'],
      }),
      'reopen_edit',
      '#896 "Actually add a medium horchata" MUST reopen confirmed order'
    )
    assert.equal(
      shouldReopenConfirmedOrder({
        text: 'Me da otra orden separada',
        elapsedMs: 6_000,
        menu: brain.menu,
        existingLineNames: ['Taco Asada'],
      }),
      'reopen_suborder'
    )

    // 11b. Integración real en KoreLaneRunner: sobre-escucha #1553 mantiene status === 'confirmed', mientras #896 reabre y agrega Horchata
    brain.resetForNewCar()
    await brain.processCustomerTurn('Can I get two asada tacos?', 'en')
    brain.order = { ...brain.order, status: 'confirmed' }

    const cfg = { ...parseCliConfig([]), mode: 'shadow-only' as const, broadcastToTabletInShadow: false }
    const runnerHw = new KoreLaneRunner(1, cfg, brain, null, null, sb)
    ;(runnerHw.tabletSync as unknown as { enabled: boolean }).enabled = false
    try {
      ;(runnerHw as unknown as { sessionActive: boolean; sessionEpoch: number }).sessionActive = true
      ;(runnerHw as unknown as { sessionEpoch: number }).sessionEpoch = 88
      ;(runnerHw as unknown as { orderConfirmedAwaitingDeparture: boolean; orderConfirmedAtMs: number }).orderConfirmedAwaitingDeparture = true
      ;(runnerHw as unknown as { orderConfirmedAtMs: number }).orderConfirmedAtMs = Date.now() - 3_000

      // Sobre-escucha #1553 -> NO debe reabrir ni llamar al brain
      runnerHw.transcriber.emit('final', {
        text: 'And the coconut water',
        lang: 'en',
        receivedAtMs: Date.now(),
      })
      await sleep(50)
      assert.equal(
        (runnerHw as unknown as { orderConfirmedAwaitingDeparture: boolean }).orderConfirmedAwaitingDeparture,
        true,
        '#1553 orderConfirmedAwaitingDeparture must stay true on "And the coconut water"'
      )
      assert.equal(brain.order.status, 'confirmed', '#1553 order status MUST remain confirmed')

      // Adición real #896 -> SÍ debe reabrir y agregar Medium Horchata
      runnerHw.transcriber.emit('final', {
        text: 'Actually add a medium horchata',
        lang: 'en',
        receivedAtMs: Date.now(),
      })
      await (runnerHw as unknown as { processingQueue: Promise<void> }).processingQueue
      assert.equal(
        (runnerHw as unknown as { orderConfirmedAwaitingDeparture: boolean }).orderConfirmedAwaitingDeparture,
        false,
        '#896 orderConfirmedAwaitingDeparture must clear on genuine add-on'
      )
      assert.ok(
        brain.order.lines.some((l) => /medium\s+horchata/i.test(l.name)),
        `#896 reopened order must add Medium Horchata: ${JSON.stringify(brain.order.lines)}`
      )
    } finally {
      ;(runnerHw as unknown as { sessionActive: boolean }).sessionActive = false
      await runnerHw.transcriber.closeForCar()
    }
  }
  console.log('PASS 11 P0-HW (#1553/#204 sobre-escuchas ignoradas manteniendo confirmed + #896 "Actually add a medium horchata" reabre)')

  console.log('\nALL v1.6.38 FORENSIC 81-CAR ZERO-INTERVENTION & ZERO-REGRESSION TESTS PASSED (11/11)')
}

main().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
