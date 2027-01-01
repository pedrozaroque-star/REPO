/**
 * @module services/kore-native/tests/v170-human-parity-overhaul
 * @description Permanent end-to-end cross-module integration, edge-case & runtime simulation
 *   suite (`npx tsx services/kore-native/tests/v170-human-parity-overhaul.ts`) certifying
 *   **TEG-KoreNative v1.7.0 ("Human-Parity Kora")** across all 5 Single-Writer modules:
 *   - Module A: `Program.cs` IPC contracts, `AudioIoClient` zero-deadlock backpressure,
 *     `KoreVoiceSynth` Pre-TTFA `onBeforeFirstAudioChunk` abort & 3-part zero-crossing cosine stitcher,
 *     `BargeInDetector` 8-subband log-spectral envelope coherence & gap-listening.
 *   - Module B: `KoreNativeTranscriber` `640 ms` pre-unmute ring buffer, `SoftLinearLeveler` `>=30 dB`
 *     sustained-vowel SNR preservation, `DANGLING_CLAUSE_END_RE`, 4-tier `computePragmaticEndpointMs`,
 *     `shouldAskCustomerToPullCloserToScreen` `<11 dB` max-1x gate, `evaluateDriveThruClosedHoursResponder`,
 *     `shouldReopenConfirmedOrder` Car-1 reopen & Car-2 rollover, unprimed `contextual-ear.ts`.
 *   - Module C: `asr-normalizer.ts` Levelt intra-utterance self-repairs, phonetic corpus rewrites,
 *     `CUSTOMER_QUESTION_RE`, `KORE_RESCUE_PRE_ONSET_FRAMES = 11`, `buildUnprimedDualEarRescuePrompt`,
 *     `vocab.ts` (`<= 100` balanced terms), `spoken-formatter.ts` zero spoken leaks, `>=5`-line modifier
 *     preservation & canonical `cebolla asada -> frijolitos -> salsa` sort.
 *   - Module D: `KoreOrderBrain` + `fast-paths.ts` + `pending-resolver.ts` + `modifier-extractor.ts` +
 *     `nachos-placement.ts` + `sub-order-state.ts` (`popUnspokenKoreReply`, coffee/50-50 drinks, cart math,
 *     partial split, decrement, swap, drink upgrade, pending chains, sub-order side guard, menu/dietary/pickup/
 *     holiday/handoff/language-lock truth).
 *   - Module E: `lib/drive-thru-kore-order.ts` + `lib/drive-thru-kore-fast-match.ts` + `lib/phone-live-kore.ts` +
 *     `lib/drive-thru-kore.ts` (`>95%` `detectKoreCashierVerbalTakeoverCue` with `0%` self-echo suicide &
 *     customer vetoes, `detectKoreSpokenLanguageDetailed`, zero `"¡Listo,"` fast clips, `"20 oz. Salsa"` zero
 *     `"1. Salsa"` leak, and omnichannel `KORE_OFFICIAL_BEANS_OIL_LARD_TRUTH`).
 *
 * @businessRules
 * - Official brand: strictly `Tacos Gavilan`; currency: `USD`; business day: `06:00 AM` – `05:59 AM` PT;
 *   PM shift: `05:00 PM` PT; `#6 LA Central` customer-facing name: `Los Ángeles (Central y Washington)`.
 * - Pot beans (`Frijol de la olla`): currently cooked with vegetable oil (no lard), upcoming Bodega transition
 *   to pork lard (no exact date yet). Refried/mashed beans: cooked with pork lard (NOT vegetarian). Zero chicken broth.
 *
 * @dataFlow
 * - Loads real 209-SKU `#6 LA Central` snapshot (`services/kore-native/menu-recipes-cache.json`) + optional
 *   real Bóveda PCM16 `.wav` recordings on disk (100% deterministic, zero external DB mutations).
 *
 * @notes
 * - Created in `v1.7.0` (`2026-12-31`) as the permanent cross-module regression & runtime simulation gate.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  applyKoreTool,
  computeKoreTotals,
  createKoreOrderState,
  detectKoreCashierVerbalTakeoverCue,
  detectKoreSpokenLanguage,
  detectKoreSpokenLanguageDetailed,
  formatKoreSpokenLineReadback,
  formatKoreSpokenOrderReadback,
  isTacoTuesdayBusinessDayPt,
  KORE_OFFICIAL_BEANS_OIL_LARD_TRUTH,
  normalizeKoreText,
  resolveKoreMenuItem,
  sortKoreCourtesyCondimentsCanonical,
} from '../../../lib/drive-thru-kore-order'
import { KORE_FAST_CLIP_SPECS } from '../../../lib/drive-thru-kore-fast-match'

import {
  buildUnprimedDualEarRescuePrompt,
  CUSTOMER_QUESTION_RE,
  extractDriverOrdersFromText,
  isSuspiciousCrossLangShortHallucination,
  KORE_RESCUE_PRE_ONSET_FRAMES,
  normalizeAsrOrderPhrases,
  PULL_CLOSER_SCREEN_ES,
  REPEAT_NOISE_REPLY_ES,
  resolveIntraUtteranceSelfRepairs,
} from '../engine/asr-normalizer'
import { AudioIoClient } from '../engine/audio-io-client'
import { BargeInDetector } from '../engine/barge-in-detector'
import { buildContextualEarSpec } from '../engine/contextual-ear'
import { ensureKoreNativeEnvLoaded } from '../engine/env'
import {
  evaluateDriveThruClosedHoursResponder,
  shouldAskCustomerToPullCloserToScreen,
  shouldReopenConfirmedOrder,
} from '../engine/index'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  buildConsolidatedConfirmScriptPure,
  getCanonicalCourtesyCondimentRank,
  sanitizeKoreSpokenReply,
  sanitizeSpokenReadbackLeaks,
  sortCourtesyCondimentsCanonical,
} from '../engine/spoken-formatter'
import { createSubOrderState, NEXT_SUBORDER_RE, SPLIT_ORDER_1_CUE_RE } from '../engine/sub-order-state'
import {
  computePragmaticEndpointMs,
  DANGLING_CLAUSE_END_RE,
  isDanglingFinalFragment,
  KoreNativeTranscriber,
  MAX_CONTINUOUS_VAD_MS,
  SILENT_TAIL_MAX_SPEAKER_LEAK_RMS,
  SoftLinearLeveler,
  WidebandCleanPreFilter16k,
} from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION, type KoreEarExpectationKind } from '../engine/types'
import { buildTacosGavilanCustomVocabulary, CORE_TACOS_GAVILAN_VOCABULARY } from '../engine/vocab'
import {
  KoreVoiceSynth,
  splicePcm24kZeroCrossingCosine,
  splitReplyForThreePartCacheStitch,
} from '../engine/voice-synth'

const REPO_ROOT = process.cwd()
const MENU_CACHE_PATH = path.resolve(REPO_ROOT, 'services/kore-native/menu-recipes-cache.json')

function makeVoicedHarmonicPcm(
  sampleRate: number,
  durationMs: number,
  f0Hz: number,
  rmsTarget: number,
  amRateHz = 0
): Buffer {
  const totalSamples = Math.round((sampleRate * durationMs) / 1000)
  const raw = new Float64Array(totalSamples)
  let sumSq = 0
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate
    const am = amRateHz > 0 ? 0.55 + 0.45 * Math.sin(2 * Math.PI * amRateHz * t) : 1.0
    const s =
      am *
      (1.0 * Math.sin(2 * Math.PI * f0Hz * t) +
        0.55 * Math.sin(2 * Math.PI * 2 * f0Hz * t + 0.3) +
        0.32 * Math.sin(2 * Math.PI * 3 * f0Hz * t + 0.7) +
        0.18 * Math.sin(2 * Math.PI * 4 * f0Hz * t + 1.1) +
        0.10 * Math.sin(2 * Math.PI * 6 * f0Hz * t + 0.4))
    raw[i] = s
    sumSq += s * s
  }
  const curRms = Math.sqrt(sumSq / Math.max(1, totalSamples))
  const scale = curRms > 0 ? rmsTarget / curRms : 0
  const out = Buffer.allocUnsafe(totalSamples * 2)
  for (let i = 0; i < totalSamples; i++) {
    const clamped = Math.max(-0.97, Math.min(0.97, raw[i] * scale))
    out.writeInt16LE(Math.round(clamped * 32767), i * 2)
  }
  return out
}

function makeFormantSpeechPcm(
  sampleRate: number,
  durationMs: number,
  f0Hz: number,
  rmsTarget: number,
  syllableRateHz: number,
  phaseOffset = 0
): Buffer {
  const totalSamples = Math.round((sampleRate * durationMs) / 1000)
  const raw = new Float64Array(totalSamples)
  let sumSq = 0
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate
    const f1 = 520 + 240 * Math.sin(2 * Math.PI * syllableRateHz * t + phaseOffset)
    const f2 = 1650 + 550 * Math.cos(2 * Math.PI * (syllableRateHz * 1.3) * t + phaseOffset)
    let s = 0
    for (let h = 1; h <= 16; h++) {
      const fh = h * f0Hz
      if (fh > 4800) break
      const g1 = Math.exp(-0.5 * ((fh - f1) / 180) ** 2)
      const g2 = 0.7 * Math.exp(-0.5 * ((fh - f2) / 280) ** 2)
      s += (0.12 / h + g1 + g2) * Math.sin(2 * Math.PI * fh * t + h * 0.3)
    }
    s *= 0.45 + 0.55 * Math.max(0, Math.sin(2 * Math.PI * syllableRateHz * t + phaseOffset))
    raw[i] = s
    sumSq += s * s
  }
  const scale = sumSq > 0 ? rmsTarget / Math.sqrt(sumSq / totalSamples) : 0
  const out = Buffer.allocUnsafe(totalSamples * 2)
  for (let i = 0; i < totalSamples; i++) {
    const clamped = Math.max(-0.97, Math.min(0.97, raw[i] * scale))
    out.writeInt16LE(Math.round(clamped * 32767), i * 2)
  }
  return out
}

function sliceInto40msFrames16k(pcm16k: Buffer): Buffer[] {
  const frameBytes = 640 * 2 // 40 ms @ 16 kHz PCM16
  const out: Buffer[] = []
  for (let off = 0; off + frameBytes <= pcm16k.length; off += frameBytes) {
    out.push(pcm16k.subarray(off, off + frameBytes))
  }
  return out
}

async function createOfflineBrain(nowIso = '2026-12-30T20:00:00Z'): Promise<KoreOrderBrain> {
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: process.env.GEMINI_API_KEY || 'offline-deterministic-key',
    supabaseUrl: 'http://127.0.0.1:9',
    supabaseServiceKey: 'offline-deterministic-key',
    menuCachePath: MENU_CACHE_PATH,
    onLog: () => {},
  })
  await brain.init()
  assert.ok(brain.menu.length >= 200, `Expected >=200 menu items from disk snapshot, got ${brain.menu.length}`)
  brain.resetForNewCar(new Date(nowIso))
  return brain
}

async function main(): Promise<void> {
  ensureKoreNativeEnvLoaded(REPO_ROOT)
  let passedGroups = 0

  // ==========================================================================
  // G1: Engine Version 1.7.0, Vocab <=100, Unprimed Dual-Ear & Contextual-Ear
  // ==========================================================================
  {
    assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.[7-9]\.\d+$/)
    assert.ok(
      CORE_TACOS_GAVILAN_VOCABULARY.length >= 90 && CORE_TACOS_GAVILAN_VOCABULARY.length <= 100,
      `CORE_TACOS_GAVILAN_VOCABULARY must be <=100, got ${CORE_TACOS_GAVILAN_VOCABULARY.length}`
    )
    assert.ok(buildTacosGavilanCustomVocabulary(['extra term 1', 'extra term 2']).length <= 100)
    for (const mustHave of ['frijolitos', 'frijoles de la olla', 'orden de tortillas', 'galón', 'piña']) {
      assert.ok(CORE_TACOS_GAVILAN_VOCABULARY.includes(mustHave), `vocab.ts missing "${mustHave}"`)
    }
    for (const banned of ['tripa', 'tripas', 'papelito', 'Tacos Gavilan']) {
      assert.ok(
        !CORE_TACOS_GAVILAN_VOCABULARY.some((v) => v.toLowerCase() === banned.toLowerCase()),
        `vocab.ts must NOT contain "${banned}"`
      )
    }

    assert.equal(KORE_RESCUE_PRE_ONSET_FRAMES, 11, 'Dual-Ear pre-onset margin must be 11 frames (440 ms)')
    for (const cfg of [
      { sessionLang: 'en' as const, langLocked: true },
      { sessionLang: 'es' as const, langLocked: true },
      { sessionLang: null, langLocked: false },
    ]) {
      const prompt = buildUnprimedDualEarRescuePrompt(cfg)
      const wordCount = prompt.split(/\s+/).filter(Boolean).length
      assert.ok(wordCount <= 48, `Unprimed Dual-Ear prompt too long (${wordCount} words)`)
      assert.match(prompt, /NEVER Polish, Portuguese/i)
      assert.doesNotMatch(prompt, /\b(?:champurrado|horchata|burrito|carnitas|cabeza|pastor)\b/i)
    }

    assert.equal(
      isSuspiciousCrossLangShortHallucination({
        transcript: 'Dobrze',
        sessionLang: 'en',
        langLocked: true,
        clipDurationMs: 650,
      }),
      true
    )
    assert.equal(
      isSuspiciousCrossLangShortHallucination({
        transcript: 'No jest',
        sessionLang: 'es',
        langLocked: true,
        clipDurationMs: 650,
      }),
      true
    )
    assert.equal(
      isSuspiciousCrossLangShortHallucination({
        transcript: 'un café',
        sessionLang: 'en',
        langLocked: true,
        clipDurationMs: 620,
      }),
      true
    )
    assert.equal(
      isSuspiciousCrossLangShortHallucination({
        transcript: "That's it",
        sessionLang: 'en',
        langLocked: true,
        clipDurationMs: 620,
      }),
      false
    )

    const allExpectKinds: KoreEarExpectationKind[] = [
      'tier',
      'tortilla',
      'salsa_color',
      'drink_size',
      'drink_flavor',
      'meat',
      'drink_or_dessert',
      'close_condiments',
      'nachos_placement',
    ]
    for (const kind of allExpectKinds) {
      const spec = buildContextualEarSpec({ kind, lastKoreText: 'Question?', lang: 'es' })
      if (spec) {
        assert.doesNotMatch(
          spec.promptHint,
          /\b(?:asada|pastor|carnitas|horchata|jamaica|champurrado|tamarindo)\b/i,
          `contextual-ear state "${kind}" must have ZERO primed menu word lists in promptHint`
        )
      }
    }
    passedGroups++
    console.log('PASS G1: Engine v1.7.0 + balanced vocab + 440ms unprimed Dual-Ear & contextual-ear')
  }

  // ==========================================================================
  // G2: Pre-TTFA onBeforeFirstAudioChunk Abort, popUnspokenKoreReply,
  //     3-Part Zero-Crossing Voice Stitcher & AudioIO Zero-Deadlock
  // ==========================================================================
  {
    const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'kore-v170-synth-'))
    try {
      let emittedBytes = 0
      let uttEnds = 0
      const synth = new KoreVoiceSynth({
        apiKey: 'offline-test-key',
        cacheDir: tmpCache,
        lane: 1,
        onAudioChunk: (_lane, pcm) => {
          emittedBytes += pcm.length
        },
        onUtteranceEnd: () => {
          uttEnds++
        },
        onLog: () => {},
      })

      // Seed RAM cache directly with female-pitched 24kHz PCM clips for deterministic offline test
      const fakeClip = makeVoicedHarmonicPcm(24_000, 420, 210, 0.22)
      const ramMap: Map<string, Buffer> = (synth as any).ramClips
      const splitProbe = splitReplyForThreePartCacheStitch('Muy bien, 3 tacos de buche. ¿Algo más?', 'es')
      assert.ok(splitProbe?.openerKey && splitProbe?.tailKey)
      ramMap.set('repeat_es', fakeClip)
      ramMap.set(splitProbe!.openerKey!, makeVoicedHarmonicPcm(24_000, 260, 210, 0.20))
      ramMap.set(splitProbe!.tailKey!, makeVoicedHarmonicPcm(24_000, 300, 215, 0.20))
      const coreDynHash: string = (synth as any).dynamicCacheHash('3 tacos de buche.', 'es')
      ;(synth as any).setDynamicRamClip(coreDynHash, fakeClip, false)

      // 1) Pre-TTFA abort on RAM clip -> 0 bytes emitted, 0 utteranceEnd calls
      const abortedRam = await synth.speak(1, 'Disculpe, ¿me podría repetir eso, por favor?', {
        clipKey: 'repeat_es',
        lang: 'es',
        onBeforeFirstAudioChunk: () => false,
      })
      assert.equal(abortedRam.emittedAudio, false)
      assert.equal(abortedRam.abortedPrePlayback, true)
      assert.equal(emittedBytes, 0, 'Pre-TTFA abort must emit 0 bytes to WASAPI')
      assert.equal(uttEnds, 0, 'Pre-TTFA abort must NOT call onUtteranceEnd')

      // 1b) Pre-TTFA abort AND full emission on 3-part compositional stitch
      const aborted3Part = await synth.speak(1, 'Muy bien, 3 tacos de buche. ¿Algo más?', {
        lang: 'es',
        onBeforeFirstAudioChunk: () => false,
      })
      assert.equal(aborted3Part.emittedAudio, false)
      assert.equal(aborted3Part.abortedPrePlayback, true)
      assert.equal(emittedBytes, 0)

      const played3Part = await synth.speak(1, 'Muy bien, 3 tacos de buche. ¿Algo más?', {
        lang: 'es',
        onBeforeFirstAudioChunk: () => true,
      })
      assert.equal(played3Part.emittedAudio, true)
      assert.equal(played3Part.fromCache, true)
      assert.ok(emittedBytes > 15_000, `Expected stitched 3-part PCM bytes > 15000, got ${emittedBytes}`)
      assert.equal(uttEnds, 1)

      // 2) 3-part compositional stitch split + zero-crossing cosine splice + Pre-TTFA pass & abort
      const split3 = splitReplyForThreePartCacheStitch('Muy bien, 3 tacos de buche. ¿Algo más?', 'es')
      assert.ok(split3, '3-part stitch splitter must decompose [Opener] + [Core] + [Tail]')
      assert.ok(split3!.openerKey, 'Must match prewarmed Slot-1 opener')
      assert.equal(split3!.core, '3 tacos de buche.')
      assert.ok(split3!.tailKey, 'Must match prewarmed Slot-3 tail question')

      const segA = makeVoicedHarmonicPcm(24_000, 220, 205, 0.25)
      const segB = makeVoicedHarmonicPcm(24_000, 240, 215, 0.25)
      const spliced = splicePcm24kZeroCrossingCosine(segA, segB, 55, 24_000)
      assert.ok(spliced.length > segA.length + segB.length - 4800, 'Spliced buffer must contain both clips + gap')
      let maxSampleStep = 0
      for (let i = 2; i < spliced.length; i += 2) {
        const diff = Math.abs(spliced.readInt16LE(i) - spliced.readInt16LE(i - 2))
        if (diff > maxSampleStep) maxSampleStep = diff
      }
      assert.ok(maxSampleStep < 6500, `Zero-crossing cosine splice must have 0 click spikes (maxStep=${maxSampleStep})`)

      // 3) popUnspokenKoreReply leaves 0 ghost Kora turns when Pre-TTFA aborts
      const b = await createOfflineBrain()
      const tRes = await b.processCustomerTurn('tres tacos de buche', 'es')
      assert.ok(b.history.some((h) => h.role === 'kore'), 'Brain pushes provisional kore turn')
      b.popUnspokenKoreReply(tRes.replyText)
      assert.equal(
        b.history.filter((h) => h.role === 'kore').length,
        0,
        'popUnspokenKoreReply must leave 0 ghost {role:"kore"} turns'
      )

      // 4) AudioIoClient zero-deadlock synthetic playback_aborted when child is not running
      const io = new AudioIoClient({ exePath: 'nonexistent.exe', deviceFilter: 'USB' })
      let abortedEventCount = 0
      io.on('playback_aborted', () => {
        abortedEventCount++
      })
      const wrote = io.sendPcmOut(1, fakeClip)
      assert.equal(wrote, false)
      io.markUtteranceEnd(1, 'utt-deadlock-check')
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(abortedEventCount, 1, 'markUtteranceEnd must emit synthetic playback_aborted on nextTick')
    } finally {
      fs.rmSync(tmpCache, { recursive: true, force: true })
    }
    passedGroups++
    console.log('PASS G2: Pre-TTFA abort (0 ghost turns) + 3-part zero-crossing stitcher + AudioIO zero-deadlock')
  }

  // ==========================================================================
  // G3: SoftLinearLeveler 33.5 dB Sustained Vowel, 640 ms Pre-Unmute Ring,
  //     DANGLING_CLAUSE_END_RE & 4-Tier Pragmatic Endpointing
  // ==========================================================================
  {
    const leveler = new SoftLinearLeveler()
    // 15 frames (600 ms) of ambient -61.5 dBFS (~0.00084 RMS)
    const ambientFrames = sliceInto40msFrames16k(makeVoicedHarmonicPcm(16_000, 600, 140, 0.00084))
    for (const f of ambientFrames) leveler.process(f)
    const floorBefore = leveler.getNoiseFloorRms()
    assert.ok(floorBefore < 0.0025, `Expected low ambient floor < 0.0025, got ${floorBefore}`)

    // 40 frames (1.6 s) of steady unmodulated sustained -28 dBFS vowel (~0.0398 RMS = 33.5 dB above 0.00084)
    const vowelFrames = sliceInto40msFrames16k(makeVoicedHarmonicPcm(16_000, 1600, 185, 0.0398, 0))
    let lastOut = leveler.process(vowelFrames[0])
    for (let i = 1; i < vowelFrames.length; i++) {
      lastOut = leveler.process(vowelFrames[i])
    }
    const snrHp85Db = 20 * Math.log10(lastOut.rawRms / Math.max(1e-6, lastOut.noiseFloorRms))
    assert.ok(
      snrHp85Db >= 30,
      `Sustained -28 dBFS vowel MUST preserve >=30 dB SNR without floor absorption (got ${snrHp85Db.toFixed(2)} dB)`
    )
    const speechP90DbFs = 20 * Math.log10(Math.max(1e-6, lastOut.rawRms))
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        acoustics: { speechPeakDbFs: -25, speechP90DbFs, snrHp85Db },
        hadNoActionOrUnheard: true,
        isLiveMode: true,
      }),
      false,
      '33.5 dB SNR vowel must NEVER trigger false pull_closer'
    )
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        acoustics: null,
        hadNoActionOrUnheard: true,
        isLiveMode: false,
      }),
      false,
      'null acoustics must NEVER trigger pull_closer'
    )
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        acoustics: { speechPeakDbFs: -39, speechP90DbFs: -42, snrHp85Db: 9.5 },
        hadNoActionOrUnheard: true,
        askedPullCloserInCar: false,
      }),
      true,
      'Genuine faint <11 dB SNR speech triggers pull_closer once'
    )
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        acoustics: { speechPeakDbFs: -39, speechP90DbFs: -42, snrHp85Db: 9.5 },
        hadNoActionOrUnheard: true,
        askedPullCloserInCar: true,
      }),
      false,
      'Max 1x pull_closer per car enforced'
    )

    // 640 ms (16-frame) pre-unmute ring buffer test
    const replayedFrames: unknown[] = []
    const tr = new KoreNativeTranscriber({ apiKey: 'offline-key', keepAliveWhileMuted: false, onLog: () => {} })
    ;(tr as any).active = true
    ;(tr as any).session = {
      sendRealtimeInput: (m: unknown) => replayedFrames.push(m),
      close: () => {},
    }
    tr.setMuted(true)
    const cleanCustomerFrame = sliceInto40msFrames16k(makeVoicedHarmonicPcm(16_000, 40, 195, 0.032))[0]
    for (let i = 0; i < 14; i++) {
      tr.pushPcm16(cleanCustomerFrame, { refRms: 0.0005 })
    }
    assert.ok(
      tr.getMutedSilentTailCount() >= 12 && tr.getMutedSilentTailCount() <= 16,
      `640ms pre-unmute ring should retain 12..16 echo-free frames, got ${tr.getMutedSilentTailCount()}`
    )
    replayedFrames.length = 0
    tr.setMuted(false)
    assert.ok(replayedFrames.length >= 12, `Expected >=12 replayed pre-unmute frames, got ${replayedFrames.length}`)
    assert.equal(SILENT_TAIL_MAX_SPEAKER_LEAK_RMS, 0.095)

    // DANGLING_CLAUSE_END_RE & isDanglingFinalFragment
    for (const completeUtterance of [
      'Can I get a Coke Zero large',
      'Make that a large',
      'Tacos de asada, cuatro',
      'Y un champurrado también',
      'Maria A.',
      'Regular',
      'Es todo, gracias',
    ]) {
      assert.equal(
        isDanglingFinalFragment(completeUtterance),
        false,
        `"${completeUtterance}" MUST NOT be flagged as dangling`
      )
    }
    for (const danglingUtterance of [
      'Can I get a',
      'Quiero dos tacos de',
      'de asada no cebolla no cilantro salsa',
    ]) {
      assert.equal(
        isDanglingFinalFragment(danglingUtterance),
        true,
        `"${danglingUtterance}" MUST be flagged as dangling`
      )
    }
    assert.equal(DANGLING_CLAUSE_END_RE.test('Y un champurrado tambien'), false)

    // 4-Tier computePragmaticEndpointMs + 9,500 ms safety cap (v1.7.6 calm human endpointing, zero 540ms speculative chop)
    assert.equal(MAX_CONTINUOUS_VAD_MS, 9_500)
    const t0 = computePragmaticEndpointMs({
      lastInterim: 'Regular',
      activeExpectation: { kind: 'tier', lastKoreText: '¿Regular o super?', lang: 'es' },
      prosodyDropRatio: 0.25,
    })
    assert.equal(t0.tier, 0)
    assert.equal(t0.vadSilenceMs, 380)
    assert.equal(t0.postFlushFallbackMs, 280)

    const t1 = computePragmaticEndpointMs({
      lastInterim: 'Quiero cuatro tacos de asada',
      prosodyDropRatio: 0.25,
    })
    assert.equal(t1.tier, 1)
    assert.equal(t1.vadSilenceMs, 780)
    assert.equal(t1.postFlushFallbackMs, 360)

    const t2 = computePragmaticEndpointMs({
      lastInterim: '',
      voiceEnergyBlocksInTurn: 5,
      isTurn1EmptyCart: false,
    })
    assert.equal(t2.tier, 2)
    assert.equal(t2.vadSilenceMs, 920)
    assert.equal(t2.speculativeDualEarAtMs, null)

    const t3 = computePragmaticEndpointMs({
      lastInterim: 'Quiero dos tacos de',
    })
    assert.equal(t3.tier, 3)
    assert.ok(t3.vadSilenceMs >= 1_550)

    passedGroups++
    console.log('PASS G3: SoftLinearLeveler 33.5dB vowel + 640ms pre-unmute ring + DANGLING_CLAUSE_END_RE + 4-tier VAD')
  }

  // ==========================================================================
  // G4: BargeInDetector 8-Subband Log-Spectral Coherence & Gap-Listening
  // ==========================================================================
  {
    // 1) Non-linear HME syllabic AGC + phase-shifted self-echo on moving-formant Kora speech -> 0 false triggers
    const biEcho = new BargeInDetector()
    let clockMs = 10_000
    biEcho.markSpeakingStarted(clockMs)
    const koreRef24k = makeFormantSpeechPcm(24_000, 1400, 215, 0.24, 3.4, 0)
    biEcho.pushRefPcm24k(koreRef24k, clockMs)

    // Simulate 80ms delayed HME J7 echo at 16kHz with non-linear syllabic compression + 1st-order all-pass phase shift
    const koreRef16k = makeFormantSpeechPcm(16_000, 1400, 215, 0.085, 3.4, 0)
    const silent80ms = Buffer.alloc(640 * 2 * 2) // 2 x 40ms = 80ms lag
    const delayedEcho16k = Buffer.concat([silent80ms, koreRef16k])
    let apPrevX = 0
    let apPrevY = 0
    let agcEnv = 0.02
    const distortedEcho = Buffer.allocUnsafe(delayedEcho16k.length)
    for (let i = 0; i < delayedEcho16k.length; i += 2) {
      const x = delayedEcho16k.readInt16LE(i) / 32768
      // All-pass phase rotation: y[n] = -0.62*x[n] + x[n-1] + 0.62*y[n-1]
      const yAp = -0.62 * x + apPrevX + 0.62 * apPrevY
      apPrevX = x
      apPrevY = yAp
      agcEnv = 0.996 * agcEnv + 0.004 * Math.abs(yAp)
      const nonLinearGain = 0.065 / Math.max(0.015, agcEnv)
      const yOut = Math.tanh(yAp * nonLinearGain * 0.9)
      distortedEcho.writeInt16LE(Math.round(Math.max(-0.95, Math.min(0.95, yOut)) * 32767), i)
    }

    let echoFalseTriggers = 0
    for (const frame of sliceInto40msFrames16k(distortedEcho)) {
      clockMs += 40
      const r = biEcho.pushMicPcm16(frame, clockMs)
      if (r.triggered) echoFalseTriggers++
    }
    assert.equal(echoFalseTriggers, 0, 'Non-linear HME AGC + phase-rotated self-echo MUST trigger 0 barge-ins')

    // 2) 48 Hz diesel truck rumble + broadband air-brake/wind hiss -> 0 false triggers
    const biDiesel = new BargeInDetector()
    clockMs = 20_000
    biDiesel.markSpeakingStarted(clockMs)
    biDiesel.pushRefPcm24k(makeVoicedHarmonicPcm(24_000, 1200, 215, 0.22, 3.5), clockMs)
    const dieselSamples = Math.round(16_000 * 1.2)
    const diesel16k = Buffer.allocUnsafe(dieselSamples * 2)
    let lcg = 0x12345678
    const dieselEcho16k = Buffer.concat([
      Buffer.alloc(640 * 2 * 2), // 80ms acoustic delay
      makeVoicedHarmonicPcm(16_000, 1120, 215, 0.055, 3.5),
    ])
    for (let i = 0; i < dieselSamples; i++) {
      const t = i / 16_000
      lcg = (Math.imul(lcg, 1664525) + 1013904223) >>> 0
      const white = (lcg / 0xffffffff) * 2 - 1
      const echo = i * 2 < dieselEcho16k.length ? dieselEcho16k.readInt16LE(i * 2) / 32768 : 0
      const s = echo + 0.12 * Math.sin(2 * Math.PI * 48 * t) + 0.04 * white
      diesel16k.writeInt16LE(Math.round(Math.max(-0.95, Math.min(0.95, s)) * 32767), i * 2)
    }
    let dieselFalseTriggers = 0
    for (const frame of sliceInto40msFrames16k(diesel16k)) {
      clockMs += 40
      if (biDiesel.pushMicPcm16(frame, clockMs).triggered) dieselFalseTriggers++
    }
    assert.equal(dieselFalseTriggers, 0, '48 Hz diesel engine rumble + air-brake hiss MUST trigger 0 barge-ins')

    // 3) Mode-2 Active Human Double-Talk (moving formants) over Kora playback -> triggers cleanly
    const biHuman = new BargeInDetector()
    clockMs = 30_000
    biHuman.markSpeakingStarted(clockMs)
    biHuman.pushRefPcm24k(makeFormantSpeechPcm(24_000, 1600, 215, 0.22, 3.4, 0), clockMs)
    const softEcho16k = Buffer.concat([
      Buffer.alloc(640 * 2 * 2),
      makeFormantSpeechPcm(16_000, 1520, 215, 0.035, 3.4, 0),
    ])
    const customerVoice16k = makeFormantSpeechPcm(16_000, 1600, 132, 0.085, 4.9, 1.7)
    const mixedDoubleTalk = Buffer.allocUnsafe(softEcho16k.length)
    for (let i = 0; i < softEcho16k.length; i += 2) {
      const tSec = i / 2 / 16_000
      const custSample = tSec >= 0.36 ? customerVoice16k.readInt16LE(i) : 0
      const sum = Math.max(-32767, Math.min(32767, softEcho16k.readInt16LE(i) + custSample))
      mixedDoubleTalk.writeInt16LE(sum, i)
    }
    let dtTriggered = false
    let dtPreRoll = 0
    for (const frame of sliceInto40msFrames16k(mixedDoubleTalk)) {
      clockMs += 40
      const r = biHuman.pushMicPcm16(frame, clockMs)
      if (r.triggered) {
        dtTriggered = true
        dtPreRoll = r.preRollChunks.length
        break
      }
    }
    assert.equal(dtTriggered, true, 'Human double-talk MUST trigger 8-subband BargeInDetector')
    assert.ok(dtPreRoll > 0, 'BargeInDetector must return pre-roll PCM chunks')

    // 4) Mode-1 Stitch/Pause Gap-Listening (120 ms quiet ref + human voice) -> triggers gap_speech
    const biGap = new BargeInDetector()
    clockMs = 50_000
    biGap.markSpeakingStarted(clockMs)
    const refBurst = makeFormantSpeechPcm(24_000, 240, 215, 0.20, 3.4, 0)
    const refPause = Buffer.alloc(Math.round(24_000 * 0.70) * 2) // 700ms stitch pause
    biGap.pushRefPcm24k(Buffer.concat([refBurst, refPause]), clockMs)
    let gapTriggered = false
    const echoBurstAndPause16k = Buffer.concat([
      Buffer.alloc(640 * 2 * 2), // 80ms acoustic lag
      makeFormantSpeechPcm(16_000, 240, 215, 0.04, 3.4, 0),
      Buffer.alloc(Math.round(16_000 * 0.20) * 2), // 200ms silent stitch gap (>=120ms quiet ref)
    ])
    for (const frame of sliceInto40msFrames16k(echoBurstAndPause16k)) {
      clockMs += 40
      biGap.pushMicPcm16(frame, clockMs)
    }
    for (const frame of sliceInto40msFrames16k(makeFormantSpeechPcm(16_000, 320, 145, 0.055, 4.5, 0.8))) {
      clockMs += 40
      const r = biGap.pushMicPcm16(frame, clockMs)
      if (r.triggered) {
        gapTriggered = true
        break
      }
    }
    assert.equal(gapTriggered, true, 'Gap-Listening MUST trigger during >=120ms TTS stitch pause')

    passedGroups++
    console.log('PASS G4: BargeInDetector 8-subband log-spectral coherence (0 self-echo/diesel FPs, clean double-talk & gap)')
  }

  // ==========================================================================
  // G5: detectKoreCashierVerbalTakeoverCue (>95% Recall, 0% Self-Echo, Vetoes)
  // ==========================================================================
  {
    const cashierUtterances = [
      'Bienvenidos a Tacos Gavilan, ¿en qué le puedo ayudar?',
      'Tacos Gavilan, buenas tardes, ¿qué va a llevar?',
      'Yo le tomo su orden por aquí.',
      'Adelante con su orden, le escucho.',
      'Disculpe, le hablo desde la ventanilla.',
      'Aquí le atiende la cajera.',
      '¿Qué más le pongo?',
      '¿En qué le puedo servir?',
      'What can I get started for you?',
      'Go ahead with your order.',
      'May I take your order?',
      'Pásele a la primera ventanilla por favor.',
      'Gracias, avance a la ventanilla.',
      'Le cobro en la ventanilla.',
      'Son 14 con 50 en la ventanilla.',
      'Please pull forward to the first window.',
      'Your total is $18.45 at the window.',
      'See you at the window!',
      'Ahorita se lo checamos en la ventana.',
      '¿Sería todo por hoy?',
      '¿Lo prefiere regular o super?',
      '¿La prefiere mediana o grande?',
      '¿Tortillas de maíz o de harina?',
      '¿Alguna bebida o postre?',
      'Anything else for your order?',
    ]
    let caught = 0
    for (const cue of cashierUtterances) {
      if (detectKoreCashierVerbalTakeoverCue(cue, true, { snrHp85Db: 28, lowRumbleRatioDb: 5 })) {
        caught++
      }
    }
    const recallPct = (caught / cashierUtterances.length) * 100
    assert.ok(recallPct > 95, `Expected >95% cashier verbal takeover recall, got ${recallPct.toFixed(1)}% (${caught}/${cashierUtterances.length})`)

    // Self-echo suicide veto (< 3,500 ms since Kora spoke) -> MUST be 0%
    const koraOwnPrompts = [
      'Bienvenido a Tacos Gavilan. What can I get started for you?',
      'Claro, 2 tacos de asada. ¿Qué más le pongo?',
      '¿Lo prefiere regular o super?',
      '¿La prefiere mediana o grande?',
      '¿Alguna bebida o postre con su orden?',
      '¡Perfecto! Pase a la ventanilla por favor.',
      'Perfect! Please pull forward to the window!',
    ]
    for (const koraPrompt of koraOwnPrompts) {
      assert.equal(
        detectKoreCashierVerbalTakeoverCue(koraPrompt, true, {
          lastKoreText: koraPrompt,
          msSinceLastKoreSpeech: 1_100,
          snrHp85Db: 30,
        }),
        false,
        `Self-echo of Kora's own turn MUST NOT trigger cashier suicide: "${koraPrompt}"`
      )
    }

    // Customer vetoes -> MUST be 0%
    const customerTurns = [
      '¿Puedo pasar a la ventana?',
      'Which window do I pull up to?',
      'Can I get 3 asada tacos and a medium horchata?',
      'Quiero cuatro tacos de pastor por favor.',
      'Do you guys have champurrado?',
      '¿Tienen agua de piña?',
      '¿Cuánto es mi total?',
      'How much is my order?',
      'Eso sería todo gracias',
    ]
    for (const cust of customerTurns) {
      assert.equal(
        detectKoreCashierVerbalTakeoverCue(cust, true, { snrHp85Db: 28 }),
        false,
        `Customer turn MUST be vetoed from cashier takeover: "${cust}"`
      )
    }

    passedGroups++
    console.log(`PASS G5: detectKoreCashierVerbalTakeoverCue (${recallPct.toFixed(1)}% recall, 0% self-echo suicide, 0% customer FPs)`)
  }

  // ==========================================================================
  // G6: Full OrderBrain + ASR Normalizer + Spoken Formatter E2E Flows
  // ==========================================================================
  {
    const baseBrain = await createOfflineBrain()
    const menu = baseBrain.menu

    // 6.1 Levelt self-repairs & phonetic corpus rewrites
    assert.match(
      resolveIntraUtteranceSelfRepairs('Cuatro, perdón, tres champurrados, por favor.'),
      /\btres champurrados\b/i
    )
    assert.doesNotMatch(
      resolveIntraUtteranceSelfRepairs('Cuatro, perdón, tres champurrados, por favor.'),
      /\bcuatro\b/i
    )
    // Additive list preservation on verbatim [2026-12-19 13:56:12] corpus turn
    const additiveRepair = resolveIntraUtteranceSelfRepairs(
      'Perdone, nomás un burrito de asada y dos burritos, digo, y dos tacos de asada y un agua de piña.'
    )
    assert.match(additiveRepair, /un burrito de asada/i)
    assert.match(additiveRepair, /dos tacos de asada/i)
    assert.match(additiveRepair, /un agua de piña/i)
    assert.doesNotMatch(additiveRepair, /dos burritos/i)

    assert.match(normalizeAsrOrderPhrases('ocho porados'), /\bcuatro champurrados\b/i)
    assert.match(normalizeAsrOrderPhrases('a regular burrito de asada with like cheese'), /\blight jack cheese\b/i)
    assert.match(normalizeAsrOrderPhrases('those tacos de buche'), /\bdos tacos de buche\b/i)
    assert.match(
      normalizeAsrOrderPhrases('For those sopes, what comes on the sopes?'),
      /^For those sopes/i,
      'Prepositional "For those sopes..." must NOT rewrite to "dos"'
    )

    const bSelf = await createOfflineBrain()
    await bSelf.processCustomerTurn('Cuatro, perdón, tres champurrados, por favor.', 'es')
    assert.equal(bSelf.order.lines.length, 1)
    assert.equal(bSelf.order.lines[0].name, 'Champurrado')
    assert.equal(bSelf.order.lines[0].quantity, 3)

    const bOcho = await createOfflineBrain()
    await bOcho.processCustomerTurn('ocho porados', 'es')
    assert.equal(bOcho.order.lines.length, 1)
    assert.equal(bOcho.order.lines[0].name, 'Champurrado')
    assert.equal(bOcho.order.lines[0].quantity, 4)

    const bLikeCheese = await createOfflineBrain()
    await bLikeCheese.processCustomerTurn('One regular asada burrito with like cheese', 'en')
    const burLine = bLikeCheese.order.lines[0]
    assert.ok(burLine, 'Expected Burrito Asada line')
    const burBlob = `${burLine.modifiers.map((m) => m.name).join(' ')} ${burLine.notes || ''}`
    assert.match(burBlob, /Poco\s+Queso|Light\s+.*Cheese|Jack\s+Cheese/i)

    // 6.2 "20 oz. Salsa" zero "1. Salsa" leak, zero POS leaks, >=5-line modifier preservation & canonical condiment sort
    const salsa20Item =
      menu.find((m) => /20\s*oz\.?\s*salsa/i.test(m.name)) ||
      resolveKoreMenuItem(menu, '20 oz salsa roja').item
    assert.ok(salsa20Item, '20 oz. Salsa SKU must exist in #6 LA Central menu')
    let leakState = createKoreOrderState()
    leakState = applyKoreTool(leakState, menu, 'add_item', {
      item_name: salsa20Item!.name,
      quantity: 1,
    }).state
    leakState = applyKoreTool(leakState, menu, 'add_item', {
      item_name: 'Burrito Beans/Cheese/Rice',
      quantity: 1,
      notes: 'EXTRA | Solo cilantro',
    }).state
    for (const lang of ['es', 'en'] as const) {
      const rb = formatKoreSpokenOrderReadback(leakState, { lang, includeTotal: false })
      const cleanSpoken = sanitizeKoreSpokenReply(
        sanitizeSpokenReadbackLeaks(rb.fullConfirmScript || rb.itemsReadback, lang),
        lang
      )
      assert.doesNotMatch(cleanSpoken, /\b1\.\s*salsa\b/i, `"20 oz. Salsa" must NEVER leak "1. Salsa": ${cleanSpoken}`)
      assert.doesNotMatch(cleanSpoken, /\bEXTRA\b|\|/, `Must strip "EXTRA |": ${cleanSpoken}`)
      assert.doesNotMatch(cleanSpoken, /beans\/cheese\/rice/i, `Must verbalize slashes cleanly: ${cleanSpoken}`)
      assert.doesNotMatch(cleanSpoken, /\bcortes[ií]a\b|\bcourtesy\b/i)
    }
    assert.equal(
      KORE_FAST_CLIP_SPECS.filter((s) => /\blistos?\b/i.test(s.text)).length,
      0,
      'Zero fast-match clips may contain informal "Listo"'
    )

    // >=5-line confirmation preserves exclusions/allergies/ice
    let fiveLineOrder = createKoreOrderState()
    fiveLineOrder = applyKoreTool(fiveLineOrder, menu, 'add_item', {
      item_name: 'Super Mulita Asada',
      quantity: 1,
      modifiers: ['No Sour Cream'],
    }).state
    fiveLineOrder = applyKoreTool(fiveLineOrder, menu, 'add_item', { item_name: 'Taco Pastor', quantity: 3 }).state
    fiveLineOrder = applyKoreTool(fiveLineOrder, menu, 'add_item', { item_name: 'Taco Pollo', quantity: 2 }).state
    fiveLineOrder = applyKoreTool(fiveLineOrder, menu, 'add_item', { item_name: 'Torta Asada', quantity: 1, modifiers: ['No Tomato'] }).state
    fiveLineOrder = applyKoreTool(fiveLineOrder, menu, 'add_item', {
      item_name: 'Medium Horchata',
      quantity: 1,
      notes: 'Sin hielo',
    }).state
    fiveLineOrder = applyKoreTool(fiveLineOrder, menu, 'add_item', { item_name: 'Champurrado', quantity: 1 }).state

    const confirm5En = buildConsolidatedConfirmScriptPure({
      order: fiveLineOrder,
      taxRatePct: 10.25,
      lang: 'en',
      askedTotal: false,
      sessionNow: new Date('2026-12-30T20:00:00Z'),
      turnStartLineIds: new Set(fiveLineOrder.lines.map((l) => l.lineId)),
      hadCorrectionOrEditInSession: false,
      hadConfusionOrRepeatInSession: false,
      activeSplitOrderIndex: null,
    })
    assert.match(confirm5En.script, /without sour cream|no sour cream/i)
    assert.match(confirm5En.script, /without tomato|no tomato/i)
    assert.match(confirm5En.script, /without ice|no ice/i)

    // Canonical condiment rank & sort: cebolla asada (1) -> frijolitos (2) -> salsa (3)
    assert.ok(
      getCanonicalCourtesyCondimentRank('Cebolla Asada (Cortesía)') <
        getCanonicalCourtesyCondimentRank('Frijol de la Olla (Cortesía)')
    )
    assert.ok(
      getCanonicalCourtesyCondimentRank('Frijol de la Olla (Cortesía)') <
        getCanonicalCourtesyCondimentRank('Salsa Verde (Cortesía)')
    )
    let condOrder = createKoreOrderState()
    condOrder = applyKoreTool(condOrder, menu, 'add_item', { item_name: 'Taco Asada', quantity: 2 }).state
    condOrder = applyKoreTool(condOrder, menu, 'add_item', { item_name: 'Salsa Verde', quantity: 1 }).state
    condOrder = applyKoreTool(condOrder, menu, 'add_item', { item_name: 'Frijolitos', quantity: 1 }).state
    condOrder = applyKoreTool(condOrder, menu, 'add_item', { item_name: 'Cebolla Asada', quantity: 1 }).state
    const sortedLines = sortCourtesyCondimentsCanonical(condOrder.lines)
    const sortedKoreOut = sortKoreCourtesyCondimentsCanonical(condOrder.lines)
    assert.match(sortedLines[1].name, /Cebolla Asada/i)
    assert.match(sortedLines[2].name, /Frijol de la Olla/i)
    assert.match(sortedLines[3].name, /Salsa Verde/i)
    assert.equal(sortedKoreOut.changed, true)
    assert.equal(sortedKoreOut.lines[1].name, sortedLines[1].name)

    const condRbEs = formatKoreSpokenOrderReadback(condOrder, { lang: 'es', includeTotal: false }).itemsReadback
    const idxCeb = condRbEs.toLowerCase().indexOf('cebolla asada')
    const idxFrij = condRbEs.toLowerCase().indexOf('frijol')
    const idxSal = condRbEs.toLowerCase().indexOf('salsa verde')
    assert.ok(idxCeb >= 0 && idxFrij > idxCeb && idxSal > idxFrij, `Expected canonical condiment order in "${condRbEs}"`)

    // 6.3 Coffee, NYE "cinco y cinco", same-turn dual coffee & 50/50 "mitad café de olla y mitad regular"
    const bOlla = await createOfflineBrain()
    await bOlla.processCustomerTurn('un café de olla por favor', 'es')
    assert.equal(bOlla.order.lines.length, 1)
    assert.equal(bOlla.order.lines[0].name, 'Café de olla')
    assert.equal(bOlla.order.lines[0].unitPriceCents, 379)
    assert.equal(bOlla.pending, null, 'Direct Café de olla must NOT nag for cream/sugar (BR-07)')

    // NYE "cinco y cinco" coffee guard (#165 #59):
    // (a) When NOT in coffee_condiments, bare "cinco y cinco" is blocked from hijacking into 5x Coffee!
    const bNyeGuard = await createOfflineBrain()
    const rNyeGuard = await bNyeGuard.processCustomerTurn('cinco y cinco', 'es')
    assert.equal(bNyeGuard.order.lines.length, 0, 'NYE "cinco y cinco" without coffee_condiments must NOT add phantom 5x Coffee')
    assert.ok(rNyeGuard.toolsExecuted.includes('guard:blocked_bare_number_pair_coffee_hijack'))

    // (b) When pending.kind === "coffee_condiments" IS active, "cinco y cinco" applies 5 creamers + 5 sugars cleanly!
    const bCinco = await createOfflineBrain()
    await bCinco.processCustomerTurn('un café grande', 'es')
    assert.equal(bCinco.pending?.kind, 'coffee_type')
    await bCinco.processCustomerTurn('Regular', 'es')
    assert.equal(bCinco.pending?.kind, 'coffee_condiments')
    await bCinco.processCustomerTurn('cinco y cinco', 'es')
    assert.equal(bCinco.order.lines.length, 1, '"cinco y cinco" under coffee_condiments must keep 1x Coffee')
    assert.equal(bCinco.order.lines[0].unitPriceCents, 259)
    const cincoNotes = `${bCinco.order.lines[0].modifiers.map((m) => `${m.quantity}x ${m.name}`).join(' ')} ${bCinco.order.lines[0].notes || ''}`
    assert.match(cincoNotes, /5/)

    let dualCoffeeState = createKoreOrderState()
    dualCoffeeState = applyKoreTool(
      dualCoffeeState,
      menu,
      'add_items',
      {
        items: [
          { item_name: 'Coffee', quantity: 1 },
          { item_name: 'Café de olla', quantity: 1 },
        ],
      },
      { customerUtterance: 'un café negro y un café de olla', lang: 'es' }
    ).state
    assert.equal(dualCoffeeState.lines.length, 2)
    assert.ok(dualCoffeeState.lines.some((l) => l.name === 'Coffee' && l.unitPriceCents === 259))
    assert.ok(dualCoffeeState.lines.some((l) => l.name === 'Café de olla' && l.unitPriceCents === 379))

    const bHalfCoffee = await createOfflineBrain()
    await bHalfCoffee.processCustomerTurn('Quiero un café mitad café de olla y mitad regular', 'es')
    assert.equal(bHalfCoffee.order.lines.length, 1)
    assert.equal(bHalfCoffee.order.lines[0].name, 'Café de olla')
    assert.equal(bHalfCoffee.order.lines[0].unitPriceCents, 379)
    assert.match(String(bHalfCoffee.order.lines[0].notes || ''), /Mitad\s+Regular|Half\s+Regular/i)

    // 6.4 Cart Math: 4+4+2=10, 6+4+2=12, and 5 plain + 4 regular = 9
    const b10 = await createOfflineBrain()
    await b10.processCustomerTurn('4 tacos de asada', 'es')
    await b10.processCustomerTurn('y otros 4 tacos de asada', 'es')
    await b10.processCustomerTurn('y 2 tacos de asada más', 'es')
    const sum10 = b10.order.lines
      .filter((l) => l.name === 'Taco Asada')
      .reduce((acc, l) => acc + l.quantity, 0)
    assert.equal(sum10, 10, `Expected 4+4+2 = 10x Taco Asada, got ${sum10}`)

    const b12 = await createOfflineBrain()
    await b12.processCustomerTurn('6 tacos al pastor', 'es')
    await b12.processCustomerTurn('Y 4 tacos al pastor', 'es')
    await b12.processCustomerTurn('Y 2 tacos más al pastor', 'es')
    const sum12 = b12.order.lines
      .filter((l) => l.name === 'Taco Pastor')
      .reduce((acc, l) => acc + l.quantity, 0)
    assert.equal(sum12, 12, `Expected 6+4+2 = 12x Taco Pastor, got ${sum12}`)

    const b9 = await createOfflineBrain()
    await b9.processCustomerTurn('5 asada tacos plain', 'en')
    await b9.processCustomerTurn('and 4 regular asada tacos with everything', 'en')
    const sum9 = b9.order.lines
      .filter((l) => l.name === 'Taco Asada')
      .reduce((acc, l) => acc + l.quantity, 0)
    assert.equal(sum9, 9, `Expected 5 plain + 4 regular = 9x Taco Asada, got ${sum9}`)

    // 6.5 Partial split ("in one of them" 2x Super -> 1x Super + 1x Super [mod]), "Remove one",
    //     "cámbialo a mulita de pollo", "make that a large", "tres bebidas -> Coca -> Mediana",
    //     and "dos órdenes de frijoles" sub-order guard
    const bSplit = await createOfflineBrain()
    await bSplit.processCustomerTurn('Two super asada burritos', 'en')
    assert.equal(bSplit.order.lines[0].name, 'Super Burrito Asada')
    assert.equal(bSplit.order.lines[0].quantity, 2)
    await bSplit.processCustomerTurn('No sour cream in one of them', 'en')
    const superLines = bSplit.order.lines.filter((l) => l.name === 'Super Burrito Asada')
    const totalSuperQty = superLines.reduce((a, l) => a + l.quantity, 0)
    assert.equal(totalSuperQty, 2, '2x Super split must preserve total quantity=2 and Super tier on both lines')
    assert.equal(superLines.length, 2, '2x Super must split into 1x Super + 1x Super [No Sour Cream]')
    assert.ok(
      superLines.some((l) =>
        `${l.modifiers.map((m) => m.name).join(' ')} ${l.notes || ''}`.match(/No\s+Sour\s+Cream|Sin\s+crema/i)
      )
    )

    // "Remove one"
    const bRemOne = await createOfflineBrain()
    await bRemOne.processCustomerTurn('Two champurrados please', 'en')
    assert.equal(bRemOne.order.lines[0].quantity, 2)
    await bRemOne.processCustomerTurn('Remove one champurrado', 'en')
    assert.equal(bRemOne.order.lines.length, 1)
    assert.equal(bRemOne.order.lines[0].quantity, 1, '"Remove one" must decrement 2 -> 1')

    // "cámbialo a mulita de pollo"
    const bSwap = await createOfflineBrain()
    await bSwap.processCustomerTurn('una torta de pollo', 'es')
    assert.equal(bSwap.order.lines[0].name, 'Torta Pollo')
    await bSwap.processCustomerTurn('cámbialo a mulita regular de pollo', 'es')
    assert.equal(bSwap.order.lines.some((l) => /torta/i.test(l.name)), false, 'Old Torta Pollo must be replaced in-place')
    assert.equal(bSwap.order.lines.some((l) => /mulita pollo/i.test(l.name)), true, 'New Mulita Pollo must be in cart')

    // "make that a large"
    const bUpgrade = await createOfflineBrain()
    await bUpgrade.processCustomerTurn('Can I get a medium horchata', 'en')
    assert.equal(bUpgrade.order.lines.length, 1)
    assert.equal(bUpgrade.order.lines[0].name, 'Medium Horchata')
    await bUpgrade.processCustomerTurn('Can you make that a large?', 'en')
    assert.equal(bUpgrade.order.lines.length, 1, 'Drink upgrade must mutate in-place, never duplicate')
    assert.equal(bUpgrade.order.lines[0].name, 'Large Horchata')

    // "tres bebidas -> Coca -> Mediana" (3x preserved across 2-step pending chain)
    const bChain = await createOfflineBrain()
    await bChain.processCustomerTurn('tres bebidas por favor', 'es')
    assert.equal(bChain.pending?.kind, 'drink_flavor')
    assert.equal(bChain.pending?.quantity, 3)
    await bChain.processCustomerTurn('Coca', 'es')
    assert.equal(bChain.pending?.kind, 'drink_size')
    assert.equal(bChain.pending?.quantity, 3)
    await bChain.processCustomerTurn('Mediana', 'es')
    assert.equal(bChain.pending, null)
    const cokeLine = bChain.order.lines.find((l) => /medium coke/i.test(l.name))
    assert.ok(cokeLine, 'Expected Medium Coke line after 3-step chain')
    assert.equal(cokeLine!.quantity, 3, 'Quantity 3 must survive drink_flavor -> drink_size chain')

    // "dos órdenes de frijoles" sub-order guard (expectedSubOrders === 1)
    assert.equal(SPLIT_ORDER_1_CUE_RE.test('dos órdenes de frijoles'), false)
    assert.equal(NEXT_SUBORDER_RE.test('una orden más de arroz'), false)
    const bSubGuard = await createOfflineBrain()
    await bSubGuard.processCustomerTurn('Quiero dos órdenes de frijoles', 'es')
    assert.equal(bSubGuard.exportSnapshot().expectedSubOrders, 1, '"dos órdenes de frijoles" MUST keep expectedSubOrders === 1')
    assert.equal(createSubOrderState().expectedSubOrders, 1)

    // 6.6 Tomatoes FAQ, Official Bodega Beans/Oil/Lard Truth, Gallon Horchata ($14.59),
    //     Olla Champurrado ($27.89), "seis platos, dos tacos en cada plato" (12 tacos + separator),
    //     "Maria A." & "A, T" DoorDash pickup, "Put me a live person!", and "A super burrito" EN lock
    assert.equal(CUSTOMER_QUESTION_RE.test('Do you guys have tomatoes?'), true)
    assert.equal(CUSTOMER_QUESTION_RE.test('Soy alérgico a los lácteos'), true)
    assert.equal(CUSTOMER_QUESTION_RE.test('I have a dairy allergy'), true)
    assert.equal(CUSTOMER_QUESTION_RE.test('una torta de asada sin tomate'), false)
    assert.equal(CUSTOMER_QUESTION_RE.test('No oil on the tortilla'), false)

    const bTomato = await createOfflineBrain()
    const rTomato = await bTomato.processCustomerTurn('Do you guys have tomatoes?', 'en')
    assert.equal(bTomato.order.lines.length, 0)
    assert.match(rTomato.replyText, /tomato/i)

    assert.match(KORE_OFFICIAL_BEANS_OIL_LARD_TRUTH.es, /aceite vegetal/i)
    assert.match(KORE_OFFICIAL_BEANS_OIL_LARD_TRUTH.es, /pr[oó]ximamente/i)
    assert.match(KORE_OFFICIAL_BEANS_OIL_LARD_TRUTH.es, /manteca de cerdo/i)
    assert.match(KORE_OFFICIAL_BEANS_OIL_LARD_TRUTH.en, /vegetable oil/i)
    assert.match(KORE_OFFICIAL_BEANS_OIL_LARD_TRUTH.en, /transition to pork lard/i)
    const bBeansFaq = await createOfflineBrain()
    const rBeansFaq = await bBeansFaq.processCustomerTurn('Do your beans have lard?', 'en')
    assert.match(rBeansFaq.replyText, /pork lard/i)
    assert.match(rBeansFaq.replyText, /vegetable oil/i)

    const bBulk = await createOfflineBrain()
    await bBulk.processCustomerTurn('Can I get a gallon of horchata', 'en')
    await bBulk.processCustomerTurn('and a box of champurrado', 'en')
    const galLine = bBulk.order.lines.find((l) => /gallon agua fresca/i.test(l.name))
    const ollaLine = bBulk.order.lines.find((l) => /champurrado to-go box/i.test(l.name))
    assert.ok(galLine, 'Expected Gallon Agua Fresca SKU')
    assert.equal(galLine!.unitPriceCents, 1459, 'Gallon Agua Fresca must be $14.59')
    assert.ok(ollaLine, 'Expected Champurrado To-Go Box (96oz) SKU')
    assert.equal(ollaLine!.unitPriceCents, 2789, 'Champurrado To-Go Box (96oz) must be $27.89')

    const bPlates = await createOfflineBrain('2026-12-30T20:00:00Z') // Wednesday -> regular $2.29/taco
    await bPlates.processCustomerTurn('Quiero seis platos, dos tacos en cada plato, de asada', 'es')
    assert.equal(
      bPlates.order.lines.some((l) => /^taco\s+plate$/i.test(l.name)),
      false,
      '"seis platos, dos tacos en cada plato" MUST NEVER ring 6x Taco Plate ($9.69 combo)!'
    )
    const plateTacos = bPlates.order.lines.find((l) => l.name === 'Taco Asada')
    assert.ok(plateTacos)
    assert.equal(plateTacos!.quantity, 12, '6 plates x 2 tacos each = 12x Taco Asada')
    assert.match(String(plateTacos!.notes || ''), /Taco separator/i)

    // DoorDash pickup: "Maria A." accepted, single-window "the window"/"la ventanilla", zero "Other", "A, T" zero Iced Tea
    const extractedMaria = extractDriverOrdersFromText('I have a DoorDash pickup for Maria A.')
    assert.equal(extractedMaria.length, 1)
    assert.match(String(extractedMaria[0].customer_name || ''), /^Maria A\.?$/i)

    const bPickup = await createOfflineBrain()
    const rPickup = await bPickup.processCustomerTurn('Hi, picking up a DoorDash order for Maria A.', 'en')
    assert.equal(bPickup.order.sessionKind, 'driver_pickup')
    assert.match(String(bPickup.order.driverPickup?.orders[0]?.customerName || ''), /^Maria A\.?$/i)
    assert.match(rPickup.replyText, /\bthe window\b/i)
    assert.doesNotMatch(rPickup.replyText, /\b(?:first|second|2nd)\s+window\b/i)
    assert.doesNotMatch(rPickup.replyText, /\bOther\b/)

    let onlinePickupState = createKoreOrderState()
    onlinePickupState = applyKoreTool(onlinePickupState, menu, 'register_driver_pickup', {
      platform: 'Other',
      orders: [{ customer_name: 'An Nguyen' }],
    }).state
    const onlineSummaryEn = applyKoreTool(onlinePickupState, menu, 'get_order', {}, { lang: 'en' }).result.message
    assert.doesNotMatch(onlineSummaryEn, /\bOther\b/)
    assert.match(onlineSummaryEn, /online order/i)

    const bAT = await createOfflineBrain()
    await bAT.processCustomerTurn('Picking up DoorDash', 'en')
    await bAT.processCustomerTurn('A, T', 'en')
    assert.equal(
      bAT.order.lines.some((l) => /tea/i.test(l.name)),
      false,
      'Spelled initials "A, T" during DoorDash pickup MUST NEVER ring Iced Tea!'
    )

    // "Put me a live person!" immediate human escalation
    const bHuman = await createOfflineBrain()
    const rHuman = await bHuman.processCustomerTurn('Put me a live person!', 'en')
    assert.equal(rHuman.shouldHandoffToCashier, true, '"Put me a live person!" must trigger shouldHandoffToCashier')
    assert.equal(bHuman.order.lines.length, 0)

    // "A super burrito" English lock
    const langDet = detectKoreSpokenLanguageDetailed('A super burrito', 'es')
    assert.equal(langDet.lang, 'en', '"A super burrito" must detect as English even with fallback="es"')
    assert.equal(detectKoreSpokenLanguage('5 asada tacos', 'en'), 'en')
    const bEnLock = await createOfflineBrain()
    const rEnLock = await bEnLock.processCustomerTurn('A super burrito', 'en')
    assert.equal(bEnLock.lang, 'en')
    assert.match(rEnLock.replyText, /which meat|what meat/i)

    passedGroups++
    console.log('PASS G6: All OrderBrain + ASR + SpokenFormatter E2E business flows certified')
  }

  // ==========================================================================
  // G7: AGENTS.md Mandatory Timezone, Business-Day (5:59 vs 6:00 AM, Midnight),
  //     Dec 30/31/Jan 1 Holiday Hours, Closed-Hours Responder, Accents & NaN Guards
  // ==========================================================================
  {
    const bMenu = (await createOfflineBrain()).menu

    // 1) Business-day 5:59 AM vs 6:00 AM & Midnight boundaries in America/Los_Angeles (PST = UTC-8 in Dec)
    // Tuesday 2026-12-29:
    // - 05:59 AM PST = 2026-12-29T13:59:00Z -> Monday business day (NOT Taco Tuesday -> $2.29)
    // - 06:00 AM PST = 2026-12-29T14:00:00Z -> Tuesday business day (Taco Tuesday -> $1.99!)
    // - 04:59 PM PST = 2026-12-30T00:59:00Z & 05:00 PM PST = 2026-12-30T01:00:00Z -> PM shift Tuesday ($1.99!)
    // - Wednesday 00:30 AM PST = 2026-12-30T08:30:00Z -> still Tuesday business day ($1.99!)
    // - Wednesday 05:59 AM PST = 2026-12-30T13:59:00Z -> still Tuesday business day ($1.99!)
    // - Wednesday 06:00 AM PST = 2026-12-30T14:00:00Z -> Wednesday business day (NOT Taco Tuesday -> $2.29)
    assert.equal(isTacoTuesdayBusinessDayPt(new Date('2026-12-29T13:59:00Z')), false, 'Tue 05:59 AM PT is Monday business day')
    assert.equal(isTacoTuesdayBusinessDayPt(new Date('2026-12-29T14:00:00Z')), true, 'Tue 06:00 AM PT starts Taco Tuesday')
    assert.equal(isTacoTuesdayBusinessDayPt(new Date('2026-12-30T00:59:00Z')), true, 'Tue 04:59 PM PT (AM shift end) is Taco Tuesday')
    assert.equal(isTacoTuesdayBusinessDayPt(new Date('2026-12-30T01:00:00Z')), true, 'Tue 05:00 PM PT (PM shift start) is Taco Tuesday')
    assert.equal(isTacoTuesdayBusinessDayPt(new Date('2026-12-30T08:30:00Z')), true, 'Wed 00:30 AM PT (post-midnight) is still Tuesday business day')
    assert.equal(isTacoTuesdayBusinessDayPt(new Date('2026-12-30T13:59:00Z')), true, 'Wed 05:59 AM PT is final minute of Tuesday business day')
    assert.equal(isTacoTuesdayBusinessDayPt(new Date('2026-12-30T14:00:00Z')), false, 'Wed 06:00 AM PT starts Wednesday business day')

    let tacoCart = createKoreOrderState()
    tacoCart = applyKoreTool(tacoCart, bMenu, 'add_item', { item_name: 'Taco Asada', quantity: 2 }).state
    const totMon559 = computeKoreTotals(tacoCart, 10.25, {
      applyTacoTuesday: true,
      now: new Date('2026-12-29T13:59:00Z'),
    })
    const totTue600 = computeKoreTotals(tacoCart, 10.25, {
      applyTacoTuesday: true,
      now: new Date('2026-12-29T14:00:00Z'),
    })
    assert.equal(totMon559.subtotalCents, 458, '2x Taco Asada @ Tue 05:59 AM PT = $4.58')
    assert.equal(totTue600.subtotalCents, 398, '2x Taco Asada @ Tue 06:00 AM PT = $3.98 ($1.99 each)')

    // 2) Dec 30 / Dec 31 / Jan 1 "mañana" / "hoy" hours in KoreOrderBrain
    const bDec30 = await createOfflineBrain('2026-12-30T21:00:00Z') // Dec 30 1:00 PM PST
    const rTomorrowNye = await bDec30.processCustomerTurn('¿A qué hora cierran mañana?', 'es')
    assert.match(rTomorrowNye.replyText, /4:00\s*PM/i, `Dec 30 "mañana" must report Dec 31 4:00 PM close: ${rTomorrowNye.replyText}`)

    const bDec31 = await createOfflineBrain('2026-12-31T21:00:00Z') // Dec 31 1:00 PM PST
    const rTodayNye = await bDec31.processCustomerTurn('¿A qué hora cierran hoy?', 'es')
    assert.match(rTodayNye.replyText, /4:00\s*PM/i, `Dec 31 "hoy" must report 4:00 PM close: ${rTodayNye.replyText}`)
    const rTomorrowNyDay = await bDec31.processCustomerTurn('What time do you open tomorrow?', 'en')
    assert.match(rTomorrowNyDay.replyText, /11:00\s*AM/i, `Dec 31 "tomorrow" must report Jan 1 11:00 AM open: ${rTomorrowNyDay.replyText}`)

    // 3) evaluateDriveThruClosedHoursResponder (Dec 31 15:30 open vs 16:10 grace vs 16:30 closed; Jan 1 10:30 closed vs 10:57 grace; Dec 25 closed)
    const openDec31_1530 = evaluateDriveThruClosedHoursResponder({
      storeId: 6,
      now: new Date('2026-12-31T23:30:00Z'), // 15:30 PST
    })
    assert.equal(openDec31_1530.isClosedForDriveThru, false)
    assert.equal(openDec31_1530.phase, 'open')

    const graceDec31_1610 = evaluateDriveThruClosedHoursResponder({
      storeId: 6,
      now: new Date('2027-01-01T00:10:00Z'), // Dec 31 16:10 PST (10m after 4:00 PM <= 15m grace)
    })
    assert.equal(graceDec31_1610.isClosedForDriveThru, false)
    assert.equal(graceDec31_1610.phase, 'post_close_grace')

    const closedDec31_1630 = evaluateDriveThruClosedHoursResponder({
      storeId: 6,
      now: new Date('2027-01-01T00:30:00Z'), // Dec 31 16:30 PST (30m after 4:00 PM > 15m)
    })
    assert.equal(closedDec31_1630.isClosedForDriveThru, true)
    assert.equal(closedDec31_1630.phase, 'after_close')
    assert.match(closedDec31_1630.announcementEs, /4:00\s*PM/i)
    assert.match(closedDec31_1630.announcementEn, /11:00\s*AM/i)

    const closedJan1_1030 = evaluateDriveThruClosedHoursResponder({
      storeId: 6,
      now: new Date('2027-01-01T18:30:00Z'), // Jan 1 10:30 AM PST (>5m before 11:00 AM)
    })
    assert.equal(closedJan1_1030.isClosedForDriveThru, true)
    assert.equal(closedJan1_1030.phase, 'before_open')
    assert.match(closedJan1_1030.bilingualAnnouncement, /11:00\s*AM/i)

    const graceJan1_1057 = evaluateDriveThruClosedHoursResponder({
      storeId: 6,
      now: new Date('2027-01-01T18:57:00Z'), // Jan 1 10:57 AM PST (3m before 11:00 AM <= 5m grace)
    })
    assert.equal(graceJan1_1057.isClosedForDriveThru, false)
    assert.equal(graceJan1_1057.phase, 'pre_open_grace')

    const closedDec25 = evaluateDriveThruClosedHoursResponder({
      storeId: 6,
      now: new Date('2026-12-25T21:00:00Z'), // Dec 25 1:00 PM PST
    })
    assert.equal(closedDec25.isClosedForDriveThru, true)
    assert.equal(closedDec25.phase, 'closed_all_day')

    // 4) Post-confirm shouldReopenConfirmedOrder
    assert.equal(shouldReopenConfirmedOrder({ text: '¡Disculpe!', elapsedMs: 4_200 }), 'reopen_edit')
    assert.equal(shouldReopenConfirmedOrder({ text: 'No! The order is wrong!', elapsedMs: 5_000 }), 'reopen_edit')
    assert.equal(shouldReopenConfirmedOrder({ text: 'I just talked to AI!', elapsedMs: 3_000 }), 'ignore')
    assert.equal(
      shouldReopenConfirmedOrder({
        text: 'Hi, can I get two tacos de asada please?',
        elapsedMs: 11_000,
        silenceMs: 9_500,
      }),
      'rollover_car2'
    )
    assert.equal(
      shouldReopenConfirmedOrder({
        text: 'Buenas tardes, me da tres tacos al pastor',
        elapsedMs: 19_000,
        silenceMs: 19_000,
      }),
      'rollover_car2'
    )

    // 5) Accent / Diacritic / Case symmetry ("Miércoles" vs "Miercoles", "Sábado" vs "Sabado", "Piña" vs "PINA")
    assert.equal(normalizeKoreText('Miércoles'), normalizeKoreText('Miercoles'))
    assert.equal(normalizeKoreText('Sábado'), normalizeKoreText('Sabado'))
    assert.equal(
      resolveKoreMenuItem(bMenu, 'Medium Piña').item?.guid,
      resolveKoreMenuItem(bMenu, 'MEDIUM PINA').item?.guid
    )
    assert.equal(
      resolveKoreMenuItem(bMenu, 'Café de Olla').item?.guid,
      resolveKoreMenuItem(bMenu, 'cafe de olla').item?.guid
    )
    assert.notEqual(PULL_CLOSER_SCREEN_ES, REPEAT_NOISE_REPLY_ES)

    // 6) Division-by-zero / NaN / Infinity math prevention
    const emptyTotals = computeKoreTotals(createKoreOrderState(), 0)
    assert.equal(Number.isFinite(emptyTotals.totalCents), true)
    assert.equal(emptyTotals.totalCents, 0)

    let courtesyOnly = createKoreOrderState()
    courtesyOnly = applyKoreTool(courtesyOnly, bMenu, 'add_item', {
      item_name: 'Frijol de la Olla (Cortesía)',
      quantity: 2,
    }).state
    const courtesyTotals = computeKoreTotals(courtesyOnly, 10.25)
    assert.equal(Number.isFinite(courtesyTotals.totalCents), true)
    assert.equal(courtesyTotals.totalCents, 0)
    assert.ok(formatKoreSpokenLineReadback(courtesyOnly.lines[0], 'es').length > 0)

    const silentFrame = Buffer.alloc(640 * 2) // all zeros
    const silentLvl = new SoftLinearLeveler().process(silentFrame)
    assert.equal(Number.isFinite(silentLvl.rms), true)
    assert.equal(Number.isFinite(silentLvl.gain), true)
    const silentBi = new BargeInDetector().pushMicPcm16(silentFrame, 1000)
    assert.equal(silentBi.triggered, false)
    assert.equal(Number.isFinite(silentBi.metrics.micRms), true)

    passedGroups++
    console.log('PASS G7: Pacific timezone boundaries (5:59/6:00 AM, midnight), NYE/NYD hours, Closed Responder, accents & 0-NaN math')
  }

  // ==========================================================================
  // G8: Real Field .WAV Acoustic DSP & Front-End Replay (#1049, #1100, #1101 + 2026-12-31 NYE WAVs)
  // ==========================================================================
  {
    const candidateRealWavs = [
      'C:/Users/pedro/.gemini/antigravity/brain/9ad011a9-7f30-417e-9f13-45c01d8fc31b/scratch/diag_1049/lane1_20261230_202502_144s.wav',
      'C:/Users/pedro/.gemini/antigravity/brain/9ad011a9-7f30-417e-9f13-45c01d8fc31b/scratch/diag_2107/lane1_20261230_210552_33s.wav',
      'C:/Users/pedro/.gemini/antigravity/brain/9ad011a9-7f30-417e-9f13-45c01d8fc31b/scratch/diag_2107/lane1_20261230_210633_66s.wav',
      'C:/Users/pedro/Antigravity_Boveda_Local/dt_wav_corpus/2026-12-31/lane1_20261231_080543_28s.wav',
      'C:/Users/pedro/Antigravity_Boveda_Local/dt_wav_corpus/2026-12-31/lane1_20261231_080614_41s.wav',
      'C:/Users/pedro/Antigravity_Boveda_Local/dt_wav_corpus/2026-12-31/lane1_20261231_082357_63s.wav',
      'C:/Users/pedro/Antigravity_Boveda_Local/dt_wav_corpus/2026-12-31/lane1_20261231_083143_42s.wav',
      'C:/Users/pedro/Antigravity_Boveda_Local/dt_wav_corpus/2026-12-31/lane1_20261231_084114_69s.wav',
    ].filter((p) => fs.existsSync(p))

    for (const wavPath of candidateRealWavs) {
      const buf = fs.readFileSync(wavPath)
      assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF')
      const pcm = buf.subarray(44)
      const fe = new WidebandCleanPreFilter16k()
      const lvl = new SoftLinearLeveler()
      const frames = sliceInto40msFrames16k(pcm)
      assert.ok(frames.length > 50, `Expected >50 40ms frames in ${path.basename(wavPath)}`)

      let voicedFrames = 0
      const voicedRmsList: number[] = []
      let minFloor = 1
      for (const fr of frames) {
        const cleanOut = fe.processFrame(fr)
        const lOut = lvl.process(cleanOut.pcm, { rawPreHpfRms: cleanOut.rawPreHpfRms })
        assert.equal(Number.isFinite(lOut.rms), true)
        assert.equal(Number.isFinite(lOut.noiseFloorRms), true)
        if (lOut.noiseFloorRms < minFloor) minFloor = lOut.noiseFloorRms
        if (lOut.vadSpeech) {
          voicedFrames++
          voicedRmsList.push(lOut.rawRms)
        }
      }
      assert.ok(voicedFrames > 5, `Expected real voiced speech frames in ${path.basename(wavPath)}`)
      voicedRmsList.sort((a, b) => a - b)
      const p90Rms = voicedRmsList[Math.floor(voicedRmsList.length * 0.9)] || voicedRmsList[voicedRmsList.length - 1]
      const peakRms = voicedRmsList[voicedRmsList.length - 1]
      const snrDb = 20 * Math.log10(p90Rms / Math.max(1e-6, minFloor))
      assert.ok(Number.isFinite(snrDb) && snrDb > 12, `Expected healthy >12 dB SNR on ${path.basename(wavPath)}, got ${snrDb.toFixed(2)} dB`)
      assert.equal(
        shouldAskCustomerToPullCloserToScreen({
          acoustics: {
            speechPeakDbFs: 20 * Math.log10(Math.max(1e-6, peakRms)),
            speechP90DbFs: 20 * Math.log10(Math.max(1e-6, p90Rms)),
            snrHp85Db: snrDb,
          },
          hadNoActionOrUnheard: true,
        }),
        false,
        `Real WAV ${path.basename(wavPath)} (SNR=${snrDb.toFixed(1)} dB) must trigger 0 false pull_closer`
      )
    }

    passedGroups++
    console.log(`PASS G8: Real field .WAV DSP & acoustic front-end replay (${candidateRealWavs.length} real WAVs, 0 NaNs, 0 false pull_closer)`)
  }

  console.log(`\nALL TEG-KoreNative v1.7.0 HUMAN-PARITY OVERHAUL GATES PASSED (${passedGroups}/8)!`)
}

main().catch((err) => {
  console.error('V170_HUMAN_PARITY_OVERHAUL_FAILED:', err)
  process.exit(1)
})
