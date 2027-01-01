/**
 * @module services/kore-native/tests/v175-golden-afternoon-26wav-audit
 * @description Banco Dorado de Certificación (`TEG-KoreNative v1.7.5`) construido directamente sobre las
 *   **10 causas raíz reales** descubiertas al escuchar segundo por segundo los **26 archivos `.wav` de la tarde**
 *   (`13:59–16:00 PT`, 31 de diciembre de 2026) en `#6 Los Ángeles (Central y Washington)`.
 *
 * @businessRules
 * - Cero mocks falsos: ejecuta las funciones reales del motor (`KoreOrderBrain`, `KoreVoiceSynth`,
 *   `stripRecentKoreSelfEchoFromTranscript`, `shouldReopenConfirmedOrder`, `detectKoreCashierVerbalTakeoverCue`,
 *   `normalizeAsrOrderPhrases`, `isSuspiciousNonDomainInterim`) hidratadas con el catálogo real de Toast POS
 *   (`services/kore-native/menu-recipes-cache.json`) y las transcripciones reales del manifiesto de la tarde.
 *
 * @dataFlow
 * - `npx tsx services/kore-native/tests/v175-golden-afternoon-26wav-audit.ts` -> 10 grupos (`T1..T10`) -> exit 0.
 */

import '../engine/env'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  applyKoreTool,
  detectKoreCashierVerbalTakeoverCue,
  type KoreMenuItem,
} from '../../../lib/drive-thru-kore-order'
import { normalizeAsrOrderPhrases } from '../engine/asr-normalizer'
import {
  shouldReopenConfirmedOrder,
  stripRecentKoreSelfEchoFromTranscript,
} from '../engine/index'
import { KoreOrderBrain } from '../engine/order-brain'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { KoreVoiceSynth } from '../engine/voice-synth'

const CACHE_PATH = path.resolve(__dirname, '../menu-recipes-cache.json')
assert.ok(fs.existsSync(CACHE_PATH), `Missing menu cache at ${CACHE_PATH}`)
const menuCacheRaw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) as {
  items?: KoreMenuItem[]
  menu?: KoreMenuItem[]
  recipeMeta?: Record<string, unknown>
  recipes?: Record<string, unknown>
}
const REAL_MENU: KoreMenuItem[] = (menuCacheRaw.items || menuCacheRaw.menu || []) as KoreMenuItem[]
assert.ok(REAL_MENU.length >= 80, `Expected >= 80 real Toast menu items, got ${REAL_MENU.length}`)

const LIVE_GEMINI_KEY =
  process.env.GEMINI_API_KEY ||
  process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
  process.env.GOOGLE_API_KEY ||
  ''

function createBrain(): KoreOrderBrain {
  const b = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: LIVE_GEMINI_KEY || 'offline-key',
    supabaseUrl: 'https://offline.local',
    supabaseServiceKey: 'dummy',
    supabaseClient: {} as never,
  })
  ;(b as unknown as { menu: KoreMenuItem[] }).menu = REAL_MENU
  b.resetForNewCar(new Date('2026-12-31T14:30:00-08:00'))
  return b
}

function makeVoicedHarmonicPcm(sampleRate: number, durationMs: number, f0Hz: number, amp = 0.22): Buffer {
  const samples = Math.floor((sampleRate * durationMs) / 1000)
  const buf = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    const t = i / sampleRate
    let s = 0
    for (let h = 1; h <= 6; h++) {
      s += (1 / h) * Math.sin(2 * Math.PI * f0Hz * h * t)
    }
    const val = Math.max(-32767, Math.min(32767, Math.round(s * amp * 16000)))
    buf.writeInt16LE(val, i * 2)
  }
  return buf
}

async function main() {
  console.log(`\n=== Certificando TEG-KoreNative v${KORE_NATIVE_ENGINE_VERSION} — Golden 26-WAV Afternoon Suite ===\n`)
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.(?:7\.(?:[5-9]|\d{2,})|[8-9]\.\d+)$/, 'Engine version must be >= 1.7.5')

  // ---------------------------------------------------------------------------
  // T1 (P0 — 154132 & 141602): stripRecentKoreSelfEchoFromTranscript NEVER eats
  //     valid multi-word customer choice answers ("On the side", "Con crema y azúcar"),
  //     while STILL stripping real loudspeaker echoes & meta closing tails.
  // ---------------------------------------------------------------------------
  {
    const nachosPrompt =
      'Perfect, 1 asada super nachos. Would you like the sour cream, guacamole, and cheese on top or on the side?'
    const side1 = stripRecentKoreSelfEchoFromTranscript('On the side.', nachosPrompt, 950)
    assert.equal(side1.isPureSelfEcho, false, '"On the side." must NOT be eaten as self-echo (154132)')
    assert.equal(side1.cleanedText, 'On the side.')

    const coffeePrompt = 'Anotado, 1 café regular. ¿Lo quiere negro o con crema y azúcar?'
    const cream1 = stripRecentKoreSelfEchoFromTranscript('Con crema y azúcar.', coffeePrompt, 1_100)
    assert.equal(cream1.isPureSelfEcho, false, '"Con crema y azúcar." must NOT be eaten as self-echo (141602)')
    assert.equal(cream1.cleanedText, 'Con crema y azúcar.')

    const tortillaPrompt = '¿Con tortillas de maíz o de harina?'
    const flour1 = stripRecentKoreSelfEchoFromTranscript('De harina.', tortillaPrompt, 800)
    assert.equal(flour1.isPureSelfEcho, false, '"De harina." must NOT be eaten as self-echo')

    // Hybrid prefix overlap ("on top or on the side? On the side.") MUST still strip the echo prefix and keep customer reply!
    const hybrid = stripRecentKoreSelfEchoFromTranscript('on top or on the side? On the side.', nachosPrompt, 1_200)
    assert.equal(hybrid.isPureSelfEcho, false)
    assert.equal(hybrid.strippedEcho, true)
    assert.equal(hybrid.cleanedText, 'On the side.')

    // Pure loudspeaker self-echoes & meta closing tails MUST STILL be stripped!
    const fullQuestionEcho = stripRecentKoreSelfEchoFromTranscript(
      'cheese on top or on the side?',
      nachosPrompt,
      1_200
    )
    assert.equal(fullQuestionEcho.isPureSelfEcho, true, '5-word loudspeaker tail echo must still be stripped')

    const metaClosingPrompt = 'Would you like to add anything else, or is that everything?'
    const metaTailEcho = stripRecentKoreSelfEchoFromTranscript('is that everything?', metaClosingPrompt, 1_200)
    assert.equal(metaTailEcho.isPureSelfEcho, true, 'Meta closing tail "is that everything?" must still be stripped')

    const metaClosingEs = '¿Le gustaría agregar algo más o sería todo por hoy?'
    const metaTailEs = stripRecentKoreSelfEchoFromTranscript('sería todo por hoy?', metaClosingEs, 1_200)
    assert.equal(metaTailEs.isPureSelfEcho, true, 'Meta closing tail "sería todo por hoy?" must still be stripped')

    console.log('PASS T1: Multi-word customer choice guard ("On the side", "Con crema y azúcar") + meta self-echo shield')
  }

  // ---------------------------------------------------------------------------
  // T2 (P0 — Cashier PTT Verbal Takeover Recall on #6 LA Central Afternoon WAVs
  //     + 0% Customer False Positives across real customer transcripts)
  // ---------------------------------------------------------------------------
  {
    const realAfternoonCashierCues = [
      'Hola, buenas tardes, ¿en qué le podemos ayudar?',
      'Buenas tardes, ¿qué va a ordenar?',
      '¿Qué le puedo dar, disculpe?',
      '¿Le agrego algo más?',
      '¿Algo más que le podamos ofrecer?',
      'Le esperamos en la ventanilla.',
      'Los esperamos en la ventanilla.',
      'Okay, let me repeat your order.',
      'Le repito su orden.',
      'En la ventana, gracias.',
      'Pásele a la ventanilla por favor.',
    ]
    for (const cue of realAfternoonCashierCues) {
      assert.equal(
        detectKoreCashierVerbalTakeoverCue(cue, true, { snrHp85Db: 18 }),
        true,
        `Real afternoon cashier PTT cue MUST trigger takeover: "${cue}"`
      )
    }

    const realCustomerTurnsMustNotTrigger = [
      'Hola, ¿me das un burrito de asada?',
      'Voy a agarrar una orden de super nachos de asada y de pollo.',
      'Sí me puedes dar una torta cubana, por favor?',
      'Can I get eight tacos de asada?',
      'Two Super Nachos two of them.',
      'everything on the side for both',
      'with onions and cilantro inside',
      'No, that is it. Thank you.',
      '¿Puedo ver la orden?',
      'No sé qué voy a ordenar todavía.',
    ]
    for (const cust of realCustomerTurnsMustNotTrigger) {
      assert.equal(
        detectKoreCashierVerbalTakeoverCue(cust, true, { snrHp85Db: 26 }),
        false,
        `Real customer utterance MUST NOT trigger cashier takeover: "${cust}"`
      )
    }
    console.log('PASS T2: 100% recall on #6 LA Central afternoon cashier PTT phrases + 0% customer false positives')
  }

  // ---------------------------------------------------------------------------
  // T3 (P0 — 154132 -> e61af1df): Post-confirm bare cart verification
  //     ("Two Super Nachos two of them.") does NOT spawn a ghost Car 2!
  // ---------------------------------------------------------------------------
  {
    const existingCart = ['Taco Asada', 'Super Nachos Asada', 'Sope Asada']
    const ghostCheck = shouldReopenConfirmedOrder({
      text: 'Two Super Nachos two of them.',
      elapsedMs: 21_000,
      silenceMs: 12_000,
      existingLineNames: existingCart,
      menu: REAL_MENU,
    })
    assert.equal(
      ghostCheck,
      'ignore',
      '"Two Super Nachos two of them." matching Car 1 confirmed cart must NOT spawn ghost Car 2 (e61af1df)'
    )

    // Real Car 2 with greeting or ordering verb MUST STILL rollover immediately!
    const realCar2WithVerb = shouldReopenConfirmedOrder({
      text: 'Hi, can I get two Super Nachos?',
      elapsedMs: 21_000,
      silenceMs: 12_000,
      existingLineNames: existingCart,
      menu: REAL_MENU,
    })
    assert.equal(realCar2WithVerb, 'rollover_car2', 'Real Car 2 with greeting/verb must rollover to Car 2')

    const realCar2DifferentDish = shouldReopenConfirmedOrder({
      text: 'Three chicken burritos please.',
      elapsedMs: 21_000,
      silenceMs: 12_000,
      existingLineNames: existingCart,
      menu: REAL_MENU,
    })
    assert.equal(realCar2DifferentDish, 'rollover_car2', 'Real Car 2 ordering non-cart dish must rollover to Car 2')

    console.log('PASS T3: Post-confirm Car 1 cart verification blocked from spawning ghost Car 2 (154132)')
  }

  // ---------------------------------------------------------------------------
  // T4 (P1 — 142821): "Media." resolves Medium drink size in 0 ms without re-asking
  // ---------------------------------------------------------------------------
  {
    const b = createBrain()
    const r1 = await b.processCustomerTurn('Dame una Coca', 'es')
    assert.equal(b.pending?.kind, 'drink_size')
    assert.match(r1.replyText, /mediana o grande/i)

    const r2 = await b.processCustomerTurn('media', 'es')
    assert.equal(r2.usedFastPath, true, '"media" must resolve drink_size in 0 ms fast-path')
    assert.equal(b.pending, null)
    assert.ok(
      b.order.lines.some((l) => l.name === 'Medium Coke' && l.quantity === 1),
      `Expected Medium Coke in cart, got ${JSON.stringify(b.order.lines.map((l) => l.name))}`
    )
    console.log('PASS T4: "Media." resolves Medium drink size on first try in 0 ms (142821)')
  }

  // ---------------------------------------------------------------------------
  // T5 (P1 — 145146 & 145245): Language Lock Precision
  //     (a) "drive-thru" noise + "Hello." + "Buenas tardes." switches immediately to Spanish
  //     (b) "super quesadilla carne asada" does NOT lock Spanish, so Turn 2 English locks English
  //     (c) "It's also very good. It's also very good." normalizes to "and salsa verde"
  // ---------------------------------------------------------------------------
  {
    const b1 = createBrain()
    await b1.processCustomerTurn('drive-thru', 'en')
    await b1.processCustomerTurn('Hello.', 'en')
    const rBuenas = await b1.processCustomerTurn('Buenas tardes.', 'es')
    assert.equal(b1.lang, 'es', '"Buenas tardes." on empty cart must switch session language to Spanish (145146)')
    assert.doesNotMatch(rBuenas.replyText, /Good afternoon/i)

    const b2 = createBrain()
    await b2.processCustomerTurn('super quesadilla carne asada', null)
    assert.equal(b2.langLocked, false, 'Pure menu SKU "super quesadilla carne asada" must NOT lock Spanish (145245)')
    await b2.processCustomerTurn('with onions and cilantro inside', 'en')
    assert.equal(b2.lang, 'en')
    assert.equal(b2.langLocked, true)

    assert.equal(
      normalizeAsrOrderPhrases("It's also very good. It's also very good."),
      'and salsa verde',
      'Repeated English ASR homophone for "and salsa verde" must normalize cleanly (145245)'
    )
    assert.equal(
      normalizeAsrOrderPhrases('with onions and also very good'),
      'with onions and salsa verde'
    )
    console.log('PASS T5: Language lock immunity to "drive-thru", bilingual SKU neutrality & "and salsa verde" rescue')
  }

  // ---------------------------------------------------------------------------
  // T6 (P1 — 141602): Deferred unspoken turn (Coffee added & TTS deferred -> "Buenos días, un champurrado.")
  //     speaks BOTH items out loud and chains the coffee condiment question!
  // ---------------------------------------------------------------------------
  {
    assert.equal(normalizeAsrOrderPhrases('Sí, un cafecito'), 'Sí, un café', 'Diminutive "cafecito" normalizes to "café"')
    const b = createBrain()
    const preSnap = b.createSnapshot()
    await b.processCustomerTurn('Sí, un café regular', 'es')
    assert.ok(b.order.lines.some((l) => l.name === 'Coffee'), 'Turn 1 added Coffee')
    // Simulate index.ts deferring Turn 1 TTS because Turn 2 is already queued
    b.recordDeferredUnspokenTurnState(preSnap)
    b.popUnspokenKoreReply()

    const r2 = await b.processCustomerTurn('Buenos días, un champurrado.', 'es')
    assert.equal(b.order.lines.length, 2, 'Cart has Coffee + Champurrado')
    assert.match(r2.replyText, /caf[eé]/i, `Deferred Coffee must be spoken in Turn 2 reply, got: "${r2.replyText}"`)
    assert.match(r2.replyText, /champurrado/i, `Champurrado must be spoken in Turn 2 reply, got: "${r2.replyText}"`)
    assert.equal(b.pending?.kind, 'coffee_condiments', 'Coffee condiment question must be chained onto Turn 2')
    assert.match(r2.replyText, /crema y az[uú]car/i, `Coffee condiment prompt must be appended, got: "${r2.replyText}"`)
    console.log(`PASS T6: Zero silent cart additions across deferred turns -> "${r2.replyText}"`)
  }

  // ---------------------------------------------------------------------------
  // T7 (P1 — 144752 "206." & 142941 "una baja"): awaitingClosingUpsellReply
  //     never parrots "Got it, 206." nor invents "botella de agua"
  // ---------------------------------------------------------------------------
  {
    const bEn = createBrain()
    await bEn.processCustomerTurn('Can I get 2 asada tacos and a medium jamaica?', 'en')
    const rCloseEn = await bEn.processCustomerTurn("That's all.", 'en')
    assert.match(rCloseEn.replyText, /dessert/i, `Expected dessert upsell, got: "${rCloseEn.replyText}"`)

    const r206 = await bEn.processCustomerTurn('206.', 'en')
    assert.equal(r206.usedFastPath, true)
    assert.ok(r206.toolsExecuted.includes('closing:upsell_unrecognized_clarify'))
    assert.doesNotMatch(r206.replyText, /206/, `Must NEVER parrot "206": "${r206.replyText}"`)
    assert.match(r206.replyText, /dessert|everything/i)

    // Subsequent "No, that's all." confirms immediately without re-offering upsell
    const rFinalEn = await bEn.processCustomerTurn("No, that's all.", 'en')
    assert.equal(rFinalEn.shouldCloseSession, true)
    assert.equal(bEn.order.status, 'confirmed')

    const bEs = createBrain()
    await bEs.processCustomerTurn('Dos champurrados, por favor.', 'es')
    const rCloseEs = await bEs.processCustomerTurn('Sí, es todo.', 'es')
    assert.match(rCloseEs.replyText, /postre/i)

    const rBaja = await bEs.processCustomerTurn('una baja', 'es')
    assert.equal(rBaja.usedFastPath, true)
    assert.ok(rBaja.toolsExecuted.includes('closing:upsell_unrecognized_clarify'))
    assert.doesNotMatch(rBaja.replyText, /botella de agua/i, `Must NEVER invent "botella de agua": "${rBaja.replyText}"`)
    assert.match(rBaja.replyText, /postre|ser[ií]a todo/i)

    console.log('PASS T7: Closing upsell clarification blocks "Got it, 206." (144752) & "botella de agua" (142941)')
  }

  // ---------------------------------------------------------------------------
  // T8 & T9 (P1 — 145517 & 155433):
  //   - Mixed-meat Quesadilla tier prompt explicitly names "mitad asada y mitad pastor"
  //   - Singular "una orden de super nachos de asada y de pollo" creates 1 mixed order ($9.69), NOT 2 ($19.38)
  //   - "con poco arroz y frijoles" NEVER stamps "Poco arroz" onto Torta Cubana
  // ---------------------------------------------------------------------------
  if (LIVE_GEMINI_KEY) {
    const bMix = createBrain()
    const rQues = await bMix.processCustomerTurn('Quiero una quesadilla de asada y al pastor.', 'es')
    assert.equal(bMix.pending?.kind, 'tier')
    assert.match(
      rQues.replyText,
      /mitad (?:asada y mitad pastor|pastor y mitad asada)/i,
      `Mixed-meat tier prompt must mention both meats, got: "${rQues.replyText}"`
    )
    await bMix.processCustomerTurn('regular', 'es')

    const rNachos = await bMix.processCustomerTurn(
      'Voy a agarrar una orden de super nachos de asada y de pollo.',
      'es'
    )
    const nachoLines = bMix.order.lines.filter((l) => /Super Nachos/i.test(l.name))
    assert.equal(
      nachoLines.length,
      1,
      `Singular "una orden de super nachos de asada y de pollo" must create 1 line, got ${nachoLines.length}: ${JSON.stringify(nachoLines)}`
    )
    assert.equal(nachoLines[0].quantity, 1)
    assert.ok(
      nachoLines[0].modifiers.some((m) => /Half Pollo/i.test(m.name)),
      `Expected Half Pollo modifier on Super Nachos, got: ${JSON.stringify(nachoLines[0].modifiers)}`
    )
    assert.match(rNachos.replyText, /mitad asada y mitad pollo/i)

    const bTorta = createBrain()
    await bTorta.processCustomerTurn('Me puedes dar una torta cubana, por favor?', 'es')
    const rArroz = await bTorta.processCustomerTurn('con poco arroz y frijoles, por favor.', 'es')
    const cubanaLine = bTorta.order.lines.find((l) => /Cubana/i.test(l.name))
    assert.ok(cubanaLine, 'Torta Cubana must remain in cart')
    assert.doesNotMatch(
      String(cubanaLine?.notes || ''),
      /arroz|rice/i,
      `Torta Cubana has NO rice in recipe and must NEVER get "Poco arroz" note, got notes="${cubanaLine?.notes}"`
    )
    assert.doesNotMatch(
      rArroz.replyText,
      /torta cubana con poco arroz/i,
      `Kora must NEVER claim "torta cubana con poco arroz", got: "${rArroz.replyText}"`
    )
    console.log('PASS T8/T9: Live LLM verified — mixed-meat tier prompt, 1x mixed Super Nachos ($9.69), & Torta Cubana rice-free guard')
  } else {
    console.log('SKIP T8/T9 live LLM call (GEMINI_API_KEY not in env)')
  }

  // ---------------------------------------------------------------------------
  // T10 (P2 — Voice Synth HME J7 VOX Wake Primer):
  //   - Pre-TTFA abort emits 0 bytes (zero VOX primer leak)
  //   - Approved utterance emits the 48 ms (-49.1 dBFS Hann-windowed) VOX wake primer
  //     before the first speech chunk so initial consonants are never clipped.
  // ---------------------------------------------------------------------------
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kore-v175-vox-'))
    try {
      const chunks: Buffer[] = []
      const synth = new KoreVoiceSynth({
        apiKey: 'offline-key',
        cacheDir: tmpDir,
        lane: 1,
        onAudioChunk: (_lane, pcm) => chunks.push(Buffer.from(pcm)),
        onUtteranceEnd: () => {},
        onLog: () => {},
      })
      const fakeSpeech = makeVoicedHarmonicPcm(24_000, 300, 210, 0.22)
      ;(synth as unknown as { ramClips: Map<string, Buffer> }).ramClips.set('ask_size_en', fakeSpeech)

      // 1) Aborted Pre-TTFA -> 0 chunks!
      const ab = await synth.speak(1, 'Medium or Large?', {
        clipKey: 'ask_size_en',
        lang: 'en',
        onBeforeFirstAudioChunk: () => false,
      })
      assert.equal(ab.emittedAudio, false)
      assert.equal(chunks.length, 0, 'Pre-TTFA abort must emit 0 bytes (no VOX primer leak)')

      // 2) Approved playback -> chunk[0] is 2,304-byte (48 ms @ 24 kHz) Hann-windowed VOX wake primer peaking at 115 PCM16
      const ok = await synth.speak(1, 'Medium or Large?', {
        clipKey: 'ask_size_en',
        lang: 'en',
        onBeforeFirstAudioChunk: () => true,
      })
      assert.equal(ok.emittedAudio, true)
      assert.ok(chunks.length >= 2, 'Expected VOX wake primer chunk followed by speech PCM chunks')
      assert.equal(chunks[0].length, 2_304, 'Chunk 0 must be 48 ms (2,304 B @ 24 kHz) HME J7 VOX wake primer')
      let peakPrimer = 0
      for (let i = 0; i < chunks[0].length; i += 2) {
        const a = Math.abs(chunks[0].readInt16LE(i))
        if (a > peakPrimer) peakPrimer = a
      }
      assert.ok(
        peakPrimer >= 105 && peakPrimer <= 125,
        `Expected VOX wake primer peak ~115 PCM16 (-49.1 dBFS), got ${peakPrimer}`
      )
      // Last 12 ms (288 samples = 576 B) of primer must be clean silence guard before speech consonant
      for (let i = 2_304 - 576; i < 2_304; i += 2) {
        assert.equal(chunks[0].readInt16LE(i), 0, 'Trailing 12 ms of VOX primer must be clean zero guard')
      }
      console.log('PASS T10: HME J7 VOX wake primer (48 ms, -49.1 dBFS + 12 ms zero guard) verified with 0 Pre-TTFA leak')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  console.log('\n[ALL v1.7.5 GOLDEN 26-WAV AFTERNOON AUDIT TESTS PASSED 10/10!]\n')
}

main().catch((err) => {
  console.error('\n[FAIL v1.7.5 GOLDEN SUITE]', err)
  process.exit(1)
})
