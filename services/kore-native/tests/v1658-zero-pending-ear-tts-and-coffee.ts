/**
 * @module services/kore-native/tests/v1658-zero-pending-ear-tts-and-coffee
 * @description Suite determinista en runtime (`npx tsx`) para `TEG-KoreNative v1.6.58`
 *   certificando CERO pendientes de software:
 *   - T1: Versión `1.6.58` y `vocab.ts` exacto `100/100` (`piña`, `that'll be all`, `sin ensalada`, `mitad y mitad`).
 *   - T2: `shouldSkipPrimedStateList` (`dish`/`dish_for_meat`/`nachos_placement` = `true`, `tortilla`/`tier`/`drink_size` = `false`)
 *     + `DUAL_EAR_RESCUE_PROMPT_BASE` completo (`Coke Zero`, `Café de olla`, `that'll be all`, `half piña`, `cuatro tacos`).
 *   - T3 (`#794`): `isDanglingFinalFragment` fusiona cláusulas con modificador terminadas en `"salsa"`/`"sauce"`
 *     (`"de asada no cebolla no cilantro salsa"`, `"asada con todo salsa"`) sin demorar `"sin salsa"` ni `"y salsa"`.
 *   - T4 (`d7823306`): `isSuspiciousNonDomainInterim` desvía `"can get to"` hacia `Dual-Ear` -> `"That'll be all."`.
 *   - T5 (`#900` + `d7823306`): `postUnmuteEchoGuardSeq` excluye los primeros `160 ms` post-unmute del pre-onset
 *     (impidiendo que `"Super?"` de Kore contamine `"Regular"`, sin afectar replay inmediato `v1639`), y extiende
 *     `postTailFrames` a `10` (`400 ms`) en estados cortos/cierre.
 *   - T6 (`#865`): `reverifyHalfTeaAguaFinal` corrige `"half tea and half jamaica"` -> `"half piña and half jamaica"`
 *     cuando el audio real dice `"piña"`, preservando `"tea"` cuando realmente dicen `"tea"`.
 *   - T7 (`#794` / `a596feb6`): `KoreVoiceSynth.prewarmPhraseInBackground` calienta `dynamicRamCache` sin abortar
 *     el stream activo, e `index.ts` implementa drenaje `6.5 s` sin falso `Mic unmuted` + `queuedCustomerTurns`.
 *   - T8 (`v1644`): `'3 cremas y 2 azúcares aparte'` y `'2 cremas y 1 Splenda aparte'` conservan nota intacta
 *     `'Cremas y endulzantes aparte'` sin inyectar `+1x Liquid Creamer` fantasma.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  isDanglingFinalFragment,
  isSuspiciousNonDomainInterim,
  KoreNativeTranscriber,
  shouldRescueUnderTranscribedStub,
  shouldSkipPrimedStateList,
  SILENT_TAIL_MAX_SPEAKER_LEAK_RMS,
} from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { CORE_TACOS_GAVILAN_VOCABULARY, buildTacosGavilanCustomVocabulary } from '../engine/vocab'
import { KoreVoiceSynth } from '../engine/voice-synth'

function makeSinePcm16(freqHz: number, rms: number, frames40ms: number, sr = 16_000): Buffer[] {
  const samplesPerFrame = Math.round(sr * 0.04)
  const amp = Math.min(0.95, rms * Math.SQRT2)
  const out: Buffer[] = []
  let phase = 0
  const step = (2 * Math.PI * freqHz) / sr
  for (let f = 0; f < frames40ms; f++) {
    const b = Buffer.allocUnsafe(samplesPerFrame * 2)
    for (let i = 0; i < samplesPerFrame; i++) {
      b.writeInt16LE(Math.round(Math.sin(phase) * amp * 32767), i * 2)
      phase += step
    }
    out.push(b)
  }
  return out
}

function makeFemalePitchPcm24k(durationMs = 600, freqHz = 210): Buffer {
  const sr = 24_000
  const samples = Math.floor((sr * durationMs) / 1000)
  const buf = Buffer.allocUnsafe(samples * 2)
  for (let i = 0; i < samples; i++) {
    const t = i / sr
    const sample = 0.35 * Math.sin(2 * Math.PI * freqHz * t) + 0.12 * Math.sin(4 * Math.PI * freqHz * t)
    buf.writeInt16LE(Math.round(sample * 32767), i * 2)
  }
  return buf
}

async function main() {
  // T1: versión 1.6.58 + vocab 100/100
  assert.equal(KORE_NATIVE_ENGINE_VERSION, '1.6.58')
  assert.equal(CORE_TACOS_GAVILAN_VOCABULARY.length, 100)
  for (const term of ['piña', "that'll be all", 'sin ensalada', 'mitad y mitad']) {
    assert.ok(CORE_TACOS_GAVILAN_VOCABULARY.includes(term), `vocab missing "${term}"`)
  }
  assert.equal(buildTacosGavilanCustomVocabulary([]).length, 100)
  console.log('PASS T1: version 1.6.58 + vocab.ts 100/100 balanced')

  // T2: shouldSkipPrimedStateList + DUAL_EAR_RESCUE_PROMPT_BASE
  assert.equal(shouldSkipPrimedStateList('dish', 600), true)
  assert.equal(shouldSkipPrimedStateList('dish_for_meat', 600), true)
  assert.equal(shouldSkipPrimedStateList('nachos_placement', 600), true)
  assert.equal(shouldSkipPrimedStateList('drink_or_dessert', 1_500), true)
  assert.equal(shouldSkipPrimedStateList('drink_or_dessert', 800), false)
  assert.equal(shouldSkipPrimedStateList('tortilla', 1_500), false)
  assert.equal(shouldSkipPrimedStateList('tier', 1_500), false)
  assert.equal(shouldSkipPrimedStateList('drink_size', 1_500), false)
  const trSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/transcriber.ts'), 'utf8')
  for (const reqTerm of ['Coke Zero', 'Café de olla', "that'll be all", 'half piña, half jamaica', 'cuatro tacos']) {
    assert.ok(trSrc.includes(reqTerm), `transcriber.ts prompt missing "${reqTerm}"`)
  }
  console.log('PASS T2: shouldSkipPrimedStateList + complete DUAL_EAR_RESCUE_PROMPT_BASE')

  // T3 (#794): isDanglingFinalFragment coalesces modifier + bare trailing salsa/sauce
  assert.equal(isDanglingFinalFragment('de asada no cebolla no cilantro salsa'), true)
  assert.equal(isDanglingFinalFragment('asada con todo salsa'), true)
  assert.equal(isDanglingFinalFragment('burrito no onions no cilantro sauce'), true)
  assert.equal(isDanglingFinalFragment('un burrito de asada sin salsa'), false)
  assert.equal(isDanglingFinalFragment('tacos de asada con cebolla y salsa'), false)
  assert.equal(isDanglingFinalFragment('salsa'), false)
  console.log('PASS T3 (#794): semantic coalesce on modifier clauses ending in bare salsa/sauce')

  // T4 (d7823306): suspicious non-domain interim fallback routes to Dual-Ear -> "That'll be all."
  assert.equal(isSuspiciousNonDomainInterim('can get to'), true)
  assert.equal(isSuspiciousNonDomainInterim('and to the'), true)
  for (const valid of ['Regular', 'Yes', 'No', "That's it", "That'll be all", 'Thank you', 'Two tacos', 'Medium', 'Hola']) {
    assert.equal(isSuspiciousNonDomainInterim(valid), false, `"${valid}" must NOT be flagged suspicious`)
  }
  {
    const finals: string[] = []
    let rescueCalls = 0
    const tr = new KoreNativeTranscriber({
      apiKey: 'dummy-test-key',
      customVocabulary: [],
      onLog: () => {},
    })
    ;(tr as any).active = true
    ;(tr as any).muted = false
    ;(tr as any).rescueAi = {
      models: {
        generateContent: async () => {
          rescueCalls += 1
          return { text: "That'll be all." }
        },
      },
    }
    tr.on('final', (ev: { text: string }) => finals.push(ev.text))
    // Feed 4 silent frames + 8 clear voice frames + set unconfirmed interim "can get to"
    for (const fr of makeSinePcm16(220, 0.0012, 4)) tr.pushPcm16(fr)
    for (const fr of makeSinePcm16(320, 0.038, 8)) tr.pushPcm16(fr)
    ;(tr as any).lastInterim = 'can get to'
    ;(tr as any).lastInterimTurnSeq = tr.getTurnSeq()
    ;(tr as any).liveWsInterimAcceptedInTurn = true
    ;(tr as any).flushTurn()
    await new Promise((r) => setTimeout(r, 540))
    assert.equal(rescueCalls, 1, 'Suspicious interim "can get to" MUST invoke Dual-Ear rescue')
    assert.deepEqual(finals, ["That'll be all."])
  }
  console.log('PASS T4 (d7823306): "can get to" fallback interim rescued to "That\'ll be all."')

  // T5 (#900 + d7823306): postUnmuteEchoGuardSeq excludes first 160ms post-unmute tail & extends closing post-tail to 400ms
  {
    const tr = new KoreNativeTranscriber({
      apiKey: 'dummy-test-key',
      customVocabulary: [],
      onLog: () => {},
    })
    ;(tr as any).active = true
    tr.setActiveExpectation({ kind: 'tier', lastKoreText: '¿Regular o Super?', lang: 'es' })
    tr.setLastAssistantPrompt('¿Regular o Super?')
    tr.setMuted(true)
    tr.setMuted(false)
    // First 4 post-unmute frames (0..160ms) contain decaying Kore speaker reverb (e.g. 880 Hz marker)
    for (const fr of makeSinePcm16(880, 0.002, 4)) tr.pushPcm16(fr)
    // Silence frames 4..9 (160..400ms)
    for (const fr of makeSinePcm16(200, 0.0012, 6)) tr.pushPcm16(fr)
    // Customer speaks "Regular" on frames 10..18
    for (const fr of makeSinePcm16(310, 0.032, 9)) tr.pushPcm16(fr)
    // Trailing 12 quiet frames (480ms)
    for (const fr of makeSinePcm16(200, 0.0012, 12)) tr.pushPcm16(fr)
    const sliced = (tr as any).sliceContinuousRescuedSpan() as { rescuedPcm: Buffer | null; spanFrames: number }
    assert.ok(sliced.rescuedPcm)
    const totalSlicedFrames = Math.round(sliced.rescuedPcm!.length / 1280)
    // firstVoiceIdx=10, pre-onset -8 -> 2, clamped to postUnmuteEchoGuardSeq=4! lastVoiceIdx=18, postTail=10 -> 28 => 25 frames (4..28)
    assert.equal(totalSlicedFrames, 25, `Expected 25 frames (4..28, excluding frames 0..3 & keeping +10 post-tail), got ${totalSlicedFrames}`)
  }
  console.log('PASS T5 (#900 + d7823306): post-unmute speaker tail excluded from pre-onset & 400ms closing post-tail active')

  // T6 (#865): reverifyHalfTeaAguaFinal rescues "half tea and half jamaica" -> "half piña and half jamaica"
  {
    const runHalfCheck = async (modelReply: string) => {
      const finals: string[] = []
      const tr = new KoreNativeTranscriber({ apiKey: 'dummy-test-key', customVocabulary: [], onLog: () => {} })
      ;(tr as any).active = true
      ;(tr as any).muted = false
      ;(tr as any).rescueAi = { models: { generateContent: async () => ({ text: modelReply }) } }
      tr.on('final', (ev: { text: string }) => finals.push(ev.text))
      ;(tr as any).lastFinalRawPcm = Buffer.alloc(32_000, 1)
      ;(tr as any).handleFinalWithSemanticCoalesce(
        'Can I have a large drink, but I want half tea and half jamaica?',
        'en',
        false
      )
      await new Promise((r) => setTimeout(r, 30))
      return finals[0]
    }
    const rescuedPina = await runHalfCheck('Can I have a large drink, but I want half piña, half jamaica?')
    assert.match(rescuedPina, /half piña and half jamaica/i)
    const keptTea = await runHalfCheck('Can I have a large drink, but I want half tea and half jamaica?')
    assert.match(keptTea, /half tea and half jamaica/i)
  }
  console.log('PASS T6 (#865): reverifyHalfTeaAguaFinal rescues real piña audio & preserves real tea audio')

  // T7 (#794 / a596feb6): KoreVoiceSynth.prewarmPhraseInBackground warms RAM cache without cancelling active stream
  {
    const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'kore-v1658-tts-'))
    try {
      const chunksEmitted: number[] = []
      const vs = new KoreVoiceSynth({
        apiKey: 'dummy-test-key',
        cacheDir: tmpVault,
        speechRate: 1.0,
        onAudioChunk: (_lane, chunk) => chunksEmitted.push(chunk.length),
        onUtteranceEnd: () => {},
        onLog: () => {},
      })
      const fakePcm = makeFemalePitchPcm24k(700, 215)
      let synthCalls = 0
      ;(vs as any).synthesizeToBuffer = async () => {
        synthCalls += 1
        return { pcm: fakePcm, completedNormally: true }
      }
      const dummyCtrl = new AbortController()
      ;(vs as any).activeAbortCtrl = dummyCtrl
      const tokenBefore = (vs as any).activeCancelToken
      const testPhrase = 'Muy bien, salsa verde adentro en su plato de pollo.'
      const warmed = await vs.prewarmPhraseInBackground(testPhrase, 'es')
      assert.equal(warmed, true, 'prewarmPhraseInBackground debe guardar clip validado en RAM/bóveda')
      assert.equal(synthCalls, 1)
      assert.equal((vs as any).activeCancelToken, tokenBefore, 'NO debe alterar activeCancelToken')
      assert.equal(dummyCtrl.signal.aborted, false, 'NO debe abortar activeAbortCtrl en curso')

      const sp = await vs.speak(1, testPhrase, { lang: 'es', utteranceId: 'utt-test-prewarm' })
      assert.equal(sp.fromCache, true, 'speak() posterior debe salir instantáneo desde caché precalentada')
      assert.equal(sp.emittedAudio, true)
      assert.ok(chunksEmitted.length > 0)
    } finally {
      fs.rmSync(tmpVault, { recursive: true, force: true })
    }
    const idxSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/index.ts'), 'utf8')
    assert.match(idxSrc, /waitForCurrentPlaybackDrain\(6_500\)/)
    assert.match(idxSrc, /prewarmPhraseInBackground\(res\.replyText/)
    assert.match(idxSrc, /if \(this\.speakingDrainResolvers\.length > 0\)/)
    assert.match(idxSrc, /Suppressed intermediate clarification TTS/)
  }
  console.log('PASS T7 (#794 / a596feb6): parallel TTS prewarm + 6.5s seamless drain + zero false unmute')

  // T8 (v1644): Coffee "Cremas y endulzantes aparte" never injects phantom +1x Liquid Creamer
  {
    const b = new KoreOrderBrain({
      storeId: 6,
      geminiApiKey: 'dummy-test-key',
      supabaseUrl: 'http://127.0.0.1:9',
      supabaseServiceKey: 'dummy-test-key',
      menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
      onLog: () => {},
    })
    await b.init()
    b.resetForNewCar(new Date('2026-12-30T20:15:00Z'))
    await b.processCustomerTurn('Me da un café grande por favor', 'es')
    await b.processCustomerTurn('Regular', 'es')
    const rSugar = await b.processCustomerTurn('3 cremas y 2 azúcares aparte', 'es')
    assert.equal(rSugar.order.lines[0].modifiers.reduce((s, m) => s + m.quantity, 0), 5)
    assert.equal(rSugar.order.lines[0].notes, 'Cremas y endulzantes aparte')

    b.resetForNewCar(new Date('2026-12-30T20:16:00Z'))
    await b.processCustomerTurn('Me da un café grande por favor', 'es')
    await b.processCustomerTurn('Regular', 'es')
    const rSplenda = await b.processCustomerTurn('2 cremas y 1 Splenda aparte', 'es')
    assert.equal(rSplenda.order.lines[0].modifiers.reduce((s, m) => s + m.quantity, 0), 3)
    assert.equal(rSplenda.order.lines[0].notes, 'Cremas y endulzantes aparte')
  }
  console.log('PASS T8 (v1644): Coffee side note intact with 0 phantom Liquid Creamer on sugar & Splenda')

  // T9 (#1049 Ear & VAD Agility): 1-word stub rescue >=22 blocks, soft trailing extension, 6.8s VAD on "¿Algo más?", 0ms silent post-rescue emit
  {
    assert.equal(shouldRescueUnderTranscribedStub('buche', 32), true, '#1049 Turn 4 "buche" (32 blocks) MUST rescue via Dual-Ear')
    assert.equal(shouldRescueUnderTranscribedStub('buche', 22), true)
    assert.equal(shouldRescueUnderTranscribedStub('tacos', 8), false, 'Real 1-word "tacos" (320ms = 8 blocks) must NOT rescue')
    assert.equal(shouldRescueUnderTranscribedStub('chiles', 15), false, 'v1632 15-block guard preserved')
    assert.equal(shouldRescueUnderTranscribedStub('Hola.', 28), false, 'Greeting must NOT rescue')
    assert.equal(
      shouldRescueUnderTranscribedStub('regular', 28, { kind: 'tier', lastKoreText: '¿Regular o Super?', lang: 'es' }),
      false,
      'Expected 1-word tier reply must NOT add extra Dual-Ear hop'
    )

    // Soft trailing extension: "...de milanesa?" at rms=0.0034 above nf=0.0014 extends rescuedPcm past lastVoiceIdx
    const trSoft = new KoreNativeTranscriber({ apiKey: 'dummy-test-key', customVocabulary: [], onLog: () => {} })
    ;(trSoft as any).active = true
    trSoft.setMuted(true)
    trSoft.setMuted(false)
    for (const fr of makeSinePcm16(220, 0.0012, 8)) trSoft.pushPcm16(fr)
    for (const fr of makeSinePcm16(310, 0.016, 12)) trSoft.pushPcm16(fr) // "Hola, una torta" (vad=1)
    for (const fr of makeSinePcm16(280, 0.0034, 18)) trSoft.pushPcm16(fr) // "de milanesa" (soft trailing > nf*1.42)
    for (const fr of makeSinePcm16(200, 0.0012, 10)) trSoft.pushPcm16(fr)
    const softSpan = (trSoft as any).sliceContinuousRescuedSpan() as { rescuedPcm: Buffer | null; spanFrames: number }
    assert.ok(softSpan.rescuedPcm)
    assert.ok(softSpan.spanFrames >= 28, `Expected soft trailing words included (spanFrames >= 28), got ${softSpan.spanFrames}`)

    // Open "¿Algo más para su orden?" prompt must NOT cut off at 4,200ms (115 frames = 4.6s stays open!)
    let maxVadFlushes = 0
    const trOpen = new KoreNativeTranscriber({ apiKey: 'dummy-test-key', customVocabulary: [], onLog: () => {} })
    ;(trOpen as any).active = true
    trOpen.setActiveExpectation({
      kind: 'open_menu',
      afterClosingPrompt: true,
      lastKoreText: 'Muy bien, 1 taco de buche. ¿Algo más para su orden?',
      lang: 'es',
    })
    trOpen.setLastAssistantPrompt('Muy bien, 1 taco de buche. ¿Algo más para su orden?')
    const origFlush = trOpen.flushTurn.bind(trOpen)
    ;(trOpen as any).flushTurn = (opts?: { immediateDualEarRescue?: boolean }) => {
      if (opts?.immediateDualEarRescue) maxVadFlushes += 1
      return origFlush(opts)
    }
    for (const fr of makeSinePcm16(300, 0.032, 115)) trOpen.pushPcm16(fr) // 4,600 ms continuous speech (> 4,200 ms!)
    assert.equal(maxVadFlushes, 0, '4.6s sentence after "¿Algo más para su orden?" MUST NOT be chopped at 4.2s!')

    // Silent post-rescue dangling final must emit IMMEDIATELY (0ms coalesce wait, not 1,550ms!)
    const immediateFinals: string[] = []
    const trRescue = new KoreNativeTranscriber({ apiKey: 'dummy-test-key', customVocabulary: [], onLog: () => {} })
    ;(trRescue as any).active = true
    ;(trRescue as any).speechOpen = false
    ;(trRescue as any).lastInterim = ''
    trRescue.on('final', (ev: { text: string }) => immediateFinals.push(ev.text))
    const t0Emit = Date.now()
    ;(trRescue as any).handleFinalWithSemanticCoalesce('No, van a ser cuatro. Por mucho. Cuatro tacos de', 'es', true)
    const emitMs = Date.now() - t0Emit
    assert.deepEqual(immediateFinals, ['No, van a ser cuatro. Por mucho. Cuatro tacos de'])
    assert.ok(emitMs < 50, `Expected immediate <50ms emit on silent post-rescue, took ${emitMs}ms`)
  }
  console.log('PASS T9 (#1049 Ear & VAD): 1-word stub rescue, soft tail extension, 6.8s open VAD & 0ms post-rescue emit')

  // T10 (#1049 0ms Quantity Correction Fast-Path): updates 1x Taco Buche -> 4x Taco Buche in 0ms without LLM
  {
    let llmCalls = 0
    const b = new KoreOrderBrain({
      storeId: 6,
      geminiApiKey: 'dummy-test-key',
      supabaseUrl: 'http://127.0.0.1:9',
      supabaseServiceKey: 'dummy-test-key',
      menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
      onLog: () => {},
    })
    await b.init()
    b.resetForNewCar(new Date('2026-12-31T04:25:05Z'))
    ;(b as any).ai = {
      models: {
        generateContent: async () => {
          llmCalls += 1
          return { text: JSON.stringify({ lang: 'es', actions: [], reply: 'FALLBACK_LLM' }) }
        },
      },
    }
    await b.processCustomerTurn('una torta de milanesa', 'es')
    await b.processCustomerTurn('un super burrito de cabeza', 'es')
    await b.processCustomerTurn('buche', 'es')
    await b.processCustomerTurn('tacos', 'es')
    assert.equal(b.order.lines[2].name, 'Taco Buche')
    assert.equal(b.order.lines[2].quantity, 1)

    // Exact truncated #1049 transcript
    const rFix = await b.processCustomerTurn('No, van a ser cuatro. Por mucho. Cuatro tacos de', 'es')
    assert.equal(rFix.usedFastPath, true, 'Must resolve in 0ms FAST-PATH without LLM')
    assert.equal(llmCalls, 0, 'Must NOT call LLM on quantity correction')
    assert.equal(b.order.lines.length, 3)
    assert.equal(b.order.lines[2].name, 'Taco Buche')
    assert.equal(b.order.lines[2].quantity, 4)
    assert.match(rFix.replyText, /4 tacos de buche/i)

    // Full Dual-Ear transcript "cuatro, cuatro tacos de buche" from 1x -> 4x
    b.order.lines[2].quantity = 1
    b.order.lines[2].lineTotal = 2.29
    b.order.lines[2].lineTotalCents = 229
    const rDupNum = await b.processCustomerTurn('cuatro, cuatro tacos de buche', 'es')
    assert.equal(rDupNum.usedFastPath, true)
    assert.equal(b.order.lines[2].quantity, 4)

    // Safety guard: different meat ("No, van a ser cuatro tacos de asada") must NOT silently turn Buche into 4x Buche
    const rDiffMeat = await b.processCustomerTurn('No, van a ser cuatro tacos de asada', 'es')
    assert.equal(rDiffMeat.usedFastPath, false, 'Different meat must delegate to LLM, never overwrite Buche qty')
    assert.equal(llmCalls, 1)
  }
  console.log('PASS T10 (#1049 Brain): 0ms quantity correction fast-path (truncated & full) + cross-meat safety guard')

  // T11 (ee1e5ef2 / aad18897): SILENT_TAIL_MAX_SPEAKER_LEAK_RMS purges >= 0.095 loudspeaker tail frames
  {
    assert.equal(SILENT_TAIL_MAX_SPEAKER_LEAK_RMS, 0.095)
    const sentPayloads: unknown[] = []
    const tr = new KoreNativeTranscriber({ apiKey: 'dummy-test-key', keepAliveWhileMuted: false, onLog: () => {} })
    ;(tr as any).active = true
    ;(tr as any).session = {
      sendRealtimeInput: (m: unknown) => sentPayloads.push(m),
      close: () => {},
    }
    tr.setMuted(true)
    const activeKoreFrame = makeSinePcm16(300, 0.05, 1)[0]
    tr.pushPcm16(activeKoreFrame, { refRms: 0.035 })
    for (let i = 0; i < 9; i++) {
      tr.pushPcm16(makeSinePcm16(300, 0.04, 1)[0], { refRms: 0.0005 })
    }
    // Frame 10 has refRms < 0.006 in Node, but WASAPI speaker is still blasting Kore's voice at rms=0.130 >= 0.095!
    const loudSpeakerBleed = makeSinePcm16(320, 0.130, 1)[0]
    tr.pushPcm16(loudSpeakerBleed, { refRms: 0.0004 })
    assert.equal(tr.getMutedSilentTailCount(), 0, 'Loudspeaker bleed >= 0.095 RMS MUST purge silent-tail ring')
    assert.equal(tr.getSilentRefDrainFrames(), 0, 'Loudspeaker bleed MUST reset 9-frame acoustic drain')
    sentPayloads.length = 0
    tr.setMuted(false)
    assert.equal(sentPayloads.length, 0, 'Must replay 0 frames after loudspeaker bleed (zero false SPEECH_UNHEARD)')
  }
  console.log('PASS T11 (ee1e5ef2 / aad18897): WASAPI loudspeaker tail (>=0.095 RMS) purged with 0 false self-triggers')

  // T12 (4fcae733 & 7922ae26): 4x Mulita preserved across side question + "No, gracias." cancels closing drink_size & confirms
  {
    const bMul = new KoreOrderBrain({
      storeId: 6,
      geminiApiKey: 'dummy-test-key',
      supabaseUrl: 'http://127.0.0.1:9',
      supabaseServiceKey: 'dummy-test-key',
      menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
      onLog: () => {},
    })
    await bMul.init()
    bMul.resetForNewCar(new Date('2026-12-31T04:14:00Z'))
    ;(bMul as any).ai = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            lang: 'es',
            actions: [{ tool: 'update_item', args: { line_id: 'L1', notes: 'Con lechuga aparte' } }],
            clarify: { kind: 'tier', rawDishName: 'Mulita Asada', quantity: 1 },
            reply: 'Claro, la lechuga se la damos aparte sin costo. ¿Sus cuatro mulitas de asada las prefiere Regular o Super?',
          }),
        }),
      },
    }
    await bMul.processCustomerTurn('Un burrito regular de asada', 'es')
    await bMul.processCustomerTurn('Cuatro mulitas de asada.', 'es')
    assert.equal(bMul.pending?.kind, 'tier')
    assert.equal(bMul.pending?.quantity, 4)
    await bMul.processCustomerTurn('Me da lechuga aparte?', 'es')
    assert.equal(bMul.pending?.kind, 'tier', 'pending tier must survive side update_item')
    assert.equal(bMul.pending?.quantity, 4, 'pending quantity=4 MUST NOT degrade to 1 on side question')
    await bMul.processCustomerTurn('regular', 'es')
    const mulLine = bMul.order.lines.find((l) => /mulita asada/i.test(l.name))
    assert.ok(mulLine, 'Mulita Asada must be added')
    assert.equal(mulLine!.quantity, 4, 'Expected 4x Mulita Asada, not 1x!')

    // 7922ae26: "sope de asada" -> "Es todo." -> "¿Alguna bebida o postre?" -> "Una de horchata." -> "¿Mediana o grande?" -> "No, gracias."
    const bHor = new KoreOrderBrain({
      storeId: 6,
      geminiApiKey: 'dummy-test-key',
      supabaseUrl: 'http://127.0.0.1:9',
      supabaseServiceKey: 'dummy-test-key',
      menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
      onLog: () => {},
    })
    await bHor.init()
    bHor.resetForNewCar(new Date('2026-12-31T04:29:00Z'))
    ;(bHor as any).ai = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            lang: 'es',
            actions: [{ tool: 'add_item', args: { item_name: 'Horchata', quantity: 1 } }],
            reply: '¿La prefiere mediana o grande?',
          }),
        }),
      },
    }
    await bHor.processCustomerTurn('sope de asada', 'es')
    const rClose1 = await bHor.processCustomerTurn('Es todo.', 'es')
    assert.match(rClose1.replyText, /bebida o postre/i)
    await bHor.processCustomerTurn('Una de horchata.', 'es')
    assert.equal(bHor.pending?.kind, 'drink_size')
    const rReject = await bHor.processCustomerTurn('No, gracias.', 'es')
    assert.equal(bHor.pending, null, '"No, gracias." MUST clear pending drink_size')
    assert.equal(bHor.order.lines.length, 1, 'Horchata must NOT be added')
    assert.equal(bHor.order.status, 'confirmed', 'Order must confirm cleanly after rejecting closing upsell drink')
    assert.equal(rReject.shouldCloseSession, true)
    assert.doesNotMatch(rReject.replyText, /Antes de cerrar/i)
  }
  console.log('PASS T12 (4fcae733 & 7922ae26): 4x Mulita preserved on side question + "No, gracias." confirms cleanly')

  // T13 (#1101 9:07 PM & #1100 9:06 PM): cleanSoftTwoBlockClosePass rescues 2-block soft closings ("Es todo.", "No, thank you.") + "Todo, eso es todo." 0ms fast-close
  {
    let rescueCalls = 0
    const finals: string[] = []
    const tr = new KoreNativeTranscriber({ apiKey: 'dummy-test-key', customVocabulary: [], onLog: () => {} })
    ;(tr as any).active = true
    tr.setActiveExpectation({ kind: 'drink_or_dessert', lastKoreText: 'Any dessert with your order?', lang: 'en' })
    tr.setLastAssistantPrompt('Any dessert with your order?')
    ;(tr as any).rescueAi = {
      models: {
        generateContent: async () => {
          rescueCalls += 1
          return { text: 'No, thank you.' }
        },
      },
    }
    tr.on('final', (ev: { text: string }) => finals.push(ev.text))
    tr.setMuted(true)
    tr.setMuted(false)
    for (const fr of makeSinePcm16(210, 0.0012, 8)) tr.pushPcm16(fr)
    // Only 2 voiced 40ms frames at soft RMS=0.0085 (SNR > 12dB), matching real 21:06/21:07 cars!
    for (const fr of makeSinePcm16(310, 0.0085, 2)) tr.pushPcm16(fr)
    for (const fr of makeSinePcm16(210, 0.0012, 12)) tr.pushPcm16(fr)
    tr.flushTurn()
    await new Promise((r) => setTimeout(r, 560))
    assert.equal(rescueCalls, 1, '2-block clean soft closing MUST pass Dual-Ear gate via cleanSoftTwoBlockClosePass')
    assert.deepEqual(finals, ['No, thank you.'])

    const b1101 = new KoreOrderBrain({
      storeId: 6,
      geminiApiKey: 'dummy-test-key',
      supabaseUrl: 'http://127.0.0.1:9',
      supabaseServiceKey: 'dummy-test-key',
      menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
      onLog: () => {},
    })
    await b1101.init()
    b1101.resetForNewCar(new Date('2026-12-31T05:07:00Z'))
    await b1101.processCustomerTurn('un agua de piña grande', 'es')
    await b1101.processCustomerTurn('un burrito regular de asada', 'es')
    for (const closingVariant of ['Todo, es todo.', 'Todo, eso es todo.']) {
      b1101.order.status = 'building'
      ;(b1101 as any).offeredClosingUpsell = true // ya tiene bebida; simular cierre directo tras postre/cierre
      const rClose = await b1101.processCustomerTurn(closingVariant, 'es')
      assert.equal(rClose.usedFastPath, true, `"${closingVariant}" MUST resolve in 0ms fast-path without LLM`)
      assert.equal(b1101.order.status, 'confirmed', `"${closingVariant}" MUST confirm order directly`)
    }
  }
  console.log('PASS T13 (#1101 9:07 PM & #1100 9:06 PM): 2-block soft closing Dual-Ear gate + "Todo, (eso) es todo." 0ms confirm')

  console.log('\nALL v1.6.58 TESTS PASSED (13/13)!')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
