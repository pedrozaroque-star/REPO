/**
 * @module services/kore-native/tests/v176-jan1-forensic-ear-and-brain-audit
 * @description Suite Dorada de Certificación `TEG-KoreNative v1.7.6` construida sobre la auditoría forense
 *   exhaustiva (oído humano + logs Mini PC + Toast POS) de los **18 audios reales de Torre 1** del
 *   **1 de enero de 2027 (`11:01 AM – 12:19 PM PT`)** en `#6 Los Ángeles (Central y Washington)`.
 *
 * @businessRules
 * - Cero mocks falsos: ejecuta el motor real (`KoreOrderBrain`, `KoreVoiceSynth`, `transcriber`, `asr-normalizer`,
 *   `contextual-ear`, `nachos-placement`, `spoken-formatter`, `drive-thru-kore-order`) hidratado con el menú real
 *   de Toast POS (`services/kore-native/menu-recipes-cache.json`).
 * - Valida fronteras horarias reales en `America/Los_Angeles` (`05:59 AM`, `11:47 AM`, `12:00 PM`, `04:59 PM`, `07:00 PM PT`).
 *
 * @dataFlow
 * - `npx tsx services/kore-native/tests/v176-jan1-forensic-ear-and-brain-audit.ts` -> 10 grupos (`T1..T10`) -> exit 0.
 */

import '../engine/env'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  applyKoreTool,
  formatKoreSpokenOrderReadback,
  type KoreMenuItem,
} from '../../../lib/drive-thru-kore-order'
import {
  buildUnprimedDualEarRescuePrompt,
  hasBulkDrinkContainer,
  normalizeAsrOrderPhrases,
} from '../engine/asr-normalizer'
import { buildContextualEarSpec } from '../engine/contextual-ear'
import { parseNachosPlacementFromText } from '../engine/nachos-placement'
import { KoreOrderBrain, sanitizeKoreSpokenReply } from '../engine/order-brain'
import { clampSpokenTimeOfDayGreeting } from '../engine/spoken-formatter'
import {
  computePragmaticEndpointMs,
  RESCUE_ASR_MODEL,
  shouldRescueUnderTranscribedStub,
  shouldReverifySuspiciousLiveFinal,
} from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { isVerifiedFemalePitch } from '../engine/voice-synth'

const CACHE_PATH = path.resolve(__dirname, '../menu-recipes-cache.json')
assert.ok(fs.existsSync(CACHE_PATH), `Missing menu cache at ${CACHE_PATH}`)
const menuCacheRaw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) as {
  items?: KoreMenuItem[]
  menu?: KoreMenuItem[]
}
const REAL_MENU: KoreMenuItem[] = (menuCacheRaw.items || menuCacheRaw.menu || []) as KoreMenuItem[]
assert.ok(REAL_MENU.length >= 80, `Expected >= 80 real Toast menu items, got ${REAL_MENU.length}`)

const LIVE_GEMINI_KEY =
  process.env.KORE_GEMINI_API_KEY ||
  process.env.GEMINI_API_KEY ||
  process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
  process.env.GOOGLE_API_KEY ||
  ''

function createBrain(atIso = '2027-01-01T11:45:00-08:00'): KoreOrderBrain {
  const b = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: LIVE_GEMINI_KEY || 'offline-key',
    supabaseUrl: 'https://offline.local',
    supabaseServiceKey: 'dummy',
    supabaseClient: {} as never,
  })
  ;(b as unknown as { menu: KoreMenuItem[] }).menu = REAL_MENU
  b.resetForNewCar(new Date(atIso))
  return b
}

function makeHarmonicVoicePcm24k(durationMs: number, f0Hz: number, amp = 0.22): Buffer {
  const sampleRate = 24_000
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
  console.log(`\n=== Certificando TEG-KoreNative v${KORE_NATIVE_ENGINE_VERSION} — Jan 1 Forensic Ear & Brain Suite ===\n`)
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.(?:7\.(?:[6-9]|\d{2,})|[8-9]\.\d+)$/, 'Engine version must be >= 1.7.6')

  // ---------------------------------------------------------------------------
  // T1 (11:47 AM df3ebcc9): Deterministic America/Los_Angeles Time-of-Day Greeting Clamp
  // ---------------------------------------------------------------------------
  {
    const morning1147 = new Date('2027-01-01T11:47:49-08:00')
    const earlyMorning0559 = new Date('2027-01-01T05:59:00-08:00')
    const noon1200 = new Date('2027-01-01T12:00:01-08:00')
    const lateAfternoon1659 = new Date('2027-01-01T16:59:00-08:00')
    const evening1900 = new Date('2027-01-01T19:00:05-08:00')

    assert.equal(
      clampSpokenTimeOfDayGreeting('¡Buenas noches! Disculpe, ¿cuántos champurrados le gustaría?', morning1147),
      '¡Buenos días! Disculpe, ¿cuántos champurrados le gustaría?'
    )
    assert.equal(
      sanitizeKoreSpokenReply('¡Buenas noches! ¿Qué le puedo servir?', 'es', { now: earlyMorning0559 }),
      '¡Buenos días! ¿Qué le puedo servir?'
    )
    assert.equal(
      clampSpokenTimeOfDayGreeting('Good evening! What can I get started for you?', morning1147),
      'Good morning! What can I get started for you?'
    )
    assert.equal(
      clampSpokenTimeOfDayGreeting('¡Buenas noches! ¿En qué le puedo ayudar?', noon1200),
      '¡Buenas tardes! ¿En qué le puedo ayudar?'
    )
    assert.equal(
      clampSpokenTimeOfDayGreeting('Buenos días, ¿algo más?', lateAfternoon1659),
      'Buenas tardes, ¿algo más?'
    )
    assert.equal(
      clampSpokenTimeOfDayGreeting('¡Buenas tardes! ¿Qué le servimos?', evening1900),
      '¡Buenas noches! ¿Qué le servimos?'
    )
    console.log('PASS T1: Deterministic America/Los_Angeles greeting clamp (05:59, 11:47, 12:00, 16:59, 19:00 PT)')
  }

  // ---------------------------------------------------------------------------
  // T2 (11:21 AM 2ab352c4): Mid-utterance quantity self-correction ("dos un burrito" -> "un burrito"),
  //     repeated-noun correction ("Un burrito, un burrito.") & compound downward cap + trailing bare dish
  // ---------------------------------------------------------------------------
  {
    assert.equal(normalizeAsrOrderPhrases('¿Me da dos un burrito?'), 'Me da un burrito?')
    assert.equal(normalizeAsrOrderPhrases('orden uno, dos tacos de asada'), 'orden uno, dos tacos de asada')
    assert.equal(normalizeAsrOrderPhrases('twenty one tacos'), 'twenty one tacos')

    // Case A: Cart had 2x Burrito Asada -> "No, no, solamente quiero un burrito. Y me da dos sopes." -> "De carnitas."
    const b1 = createBrain('2027-01-01T11:21:20-08:00')
    const seeded = applyKoreTool(b1.order, REAL_MENU, 'add_item', {
      item_name: 'Burrito Asada',
      quantity: 2,
    })
    assert.equal(seeded.result.ok, true)
    b1.order = seeded.state

    const rCompound = await b1.processCustomerTurn('No, no, solamente quiero un burrito. Y me da dos sopes.', 'es')
    const burritosAfterCap = b1.order.lines.filter((l) => /burrito/i.test(l.name))
    assert.equal(burritosAfterCap.length, 1)
    assert.equal(burritosAfterCap[0].quantity, 1, 'Burrito quantity MUST drop from 2 to 1 (never 3!)')
    assert.equal(b1.pending?.kind, 'meat', 'Trailing "dos sopes" MUST remain pending meat')
    assert.equal(b1.pending?.quantity, 2)
    assert.match(rCompound.replyText, /carne.*sopes/i)

    const rSopesMeat = await b1.processCustomerTurn('De carnitas.', 'es')
    const sopeLine = b1.order.lines.find((l) => /sope\s+carnitas/i.test(l.name))
    assert.ok(sopeLine, 'Expected Sope Carnitas in cart after answering "De carnitas."')
    assert.equal(sopeLine.quantity, 2)
    assert.equal(b1.pending, null)
    assert.doesNotMatch(rSopesMeat.replyText, /buenas\s+noches/i)

    // Case B: Cart had 2x Burrito Asada -> customer insists "Un burrito, un burrito." -> 0ms update to 1
    const b2 = createBrain('2027-01-01T11:21:40-08:00')
    await b2.processCustomerTurn('Dos burritos regulares de asada', 'es')
    assert.equal(b2.order.lines[0]?.quantity, 2)
    await b2.processCustomerTurn('Un burrito, un burrito.', 'es')
    assert.equal(b2.order.lines[0]?.quantity, 1, '"Un burrito, un burrito." must update 2 -> 1 in 0ms')
    console.log('PASS T2: 11:21 AM self-correction ("dos un burrito"), compound cap + 2 sopes, and "Un burrito, un burrito."')
  }

  // ---------------------------------------------------------------------------
  // T3 (11:25 AM dc01f4c0): Spanglish "un container de champurrado" -> Champurrado To-Go Box (96oz),
  //     while protecting "free beans container" from false bulk drink match
  // ---------------------------------------------------------------------------
  {
    assert.equal(hasBulkDrinkContainer('Me puede dar un container de champurrado'), true)
    assert.equal(hasBulkDrinkContainer('dos contenedores de café de olla'), true)
    assert.equal(hasBulkDrinkContainer('Can I get a free beans container?'), false)

    const b = createBrain('2027-01-01T11:25:30-08:00')
    await b.processCustomerTurn('¿Me puede dar un container de champurrado?', 'es')
    assert.equal(b.order.lines.length, 1)
    assert.match(b.order.lines[0].name, /champurrado\s+to-go\s+box/i)
    assert.equal(b.order.lines[0].quantity, 1)
    console.log('PASS T3: 11:25 AM Spanglish "un container de champurrado" -> Champurrado To-Go Box (96oz)')
  }

  // ---------------------------------------------------------------------------
  // T4 (11:40 AM 710ac475): getMissingClosingDrinkDessertOffer with { ignoreConfirmedStatus: true }
  // ---------------------------------------------------------------------------
  {
    const b = createBrain('2027-01-01T11:40:20-08:00')
    await b.processCustomerTurn('Four asada tacos', 'en')
    assert.equal(b.order.lines.length, 1)
    b.order = { ...b.order, status: 'confirmed' }
    assert.equal(
      b.getMissingClosingDrinkDessertOffer("That's it"),
      null,
      'Without ignoreConfirmedStatus, confirmed status blocks duplicate offer'
    )
    const offer = b.getMissingClosingDrinkDessertOffer("That's it", { ignoreConfirmedStatus: true })
    assert.ok(offer, 'LLM confirm_order path MUST still trigger 1-time closing drink/dessert offer')
    assert.equal(offer.clipKey, 'ask_upsell_both_en')
    console.log('PASS T4: 11:40 AM closing drink/dessert offer guaranteed on confirm_order')
  }

  // ---------------------------------------------------------------------------
  // T5 (11:43 AM cb08c112): Orphan protein stub rescue ("asada" in open_menu >= 12 blocks)
  //     + 0ms additive pronoun-meat ellipsis ("Y uno de pastor" after 3x Super Mulita Asada)
  // ---------------------------------------------------------------------------
  {
    assert.equal(
      shouldRescueUnderTranscribedStub('asada', 16, { kind: 'open_menu', lastKoreText: 'Hola, ¿qué le servimos?', lang: 'es' }),
      true,
      'Orphan "asada" on open_menu with 16 voice blocks (640ms) MUST trigger Helium stub rescue'
    )
    assert.equal(
      shouldRescueUnderTranscribedStub('asada', 16, { kind: 'meat', lastKoreText: '¿De qué carne?', lang: 'es' }),
      false,
      'Valid 1-word answer "asada" when pending=meat MUST NOT trigger stub rescue'
    )

    const b = createBrain('2027-01-01T11:44:00-08:00')
    await b.processCustomerTurn('Tres super mulitas de asada', 'es')
    assert.equal(b.order.lines.length, 1)
    assert.equal(b.order.lines[0].name, 'Super Mulita Asada')
    assert.equal(b.order.lines[0].quantity, 3)

    const rEllipsis = await b.processCustomerTurn('Y uno de pastor.', 'es')
    assert.equal(b.order.lines.length, 2, '"Y uno de pastor" must add 1x Super Mulita Pastor in 0ms')
    assert.equal(b.order.lines[1].name, 'Super Mulita Pastor')
    assert.equal(b.order.lines[1].quantity, 1)
    assert.equal(b.pending, null)
    assert.doesNotMatch(rEllipsis.replyText, /¿de\s+qu[eé]\s+carne/i)
    console.log('PASS T5: 11:43 AM orphan protein stub rescue + "Y uno de pastor" -> 1x Super Mulita Pastor in 0ms')
  }

  // ---------------------------------------------------------------------------
  // T6 (11:43 AM & 15:41 PM): Super Nachos "encima" phonetic rescue ("sí, mamá" / "empima")
  //     + grammar fix ("with everything on top" / "con todo encima" — zero "with on top")
  // ---------------------------------------------------------------------------
  {
    assert.equal(parseNachosPlacementFromText('sí, mamá', null, true).allOnTop, true)
    assert.equal(parseNachosPlacementFromText('empima', null, true).allOnTop, true)
    assert.equal(parseNachosPlacementFromText('sí, mamá', null, false).specified, false)
    assert.equal(buildContextualEarSpec({ kind: 'nachos_placement', lang: 'es' })?.matchesChoice('empima'), true)

    const b = createBrain('2027-01-01T11:44:20-08:00')
    await b.processCustomerTurn('Unos super nachos de asada', 'es')
    assert.equal(b.pending?.kind, 'nachos_placement')
    const rPlace = await b.processCustomerTurn('empima', 'es')
    assert.equal(b.pending, null)
    assert.doesNotMatch(rPlace.replyText, /\bcon\s+encima\b/i)

    const readEn = formatKoreSpokenOrderReadback(b.order, { lang: 'en', includeTotal: false }).itemsReadback
    const readEs = formatKoreSpokenOrderReadback(b.order, { lang: 'es', includeTotal: false }).itemsReadback
    assert.doesNotMatch(readEn, /\bwith\s+on\s+top\b/i)
    assert.doesNotMatch(readEs, /\bcon\s+encima\b/i)

    // When LLM explicitly puts notes: "on top" / "Encima", localizePlacedNoteSegment formats to "everything on top" / "todo encima"
    const llmNoteOut = applyKoreTool(b.order, REAL_MENU, 'add_item', {
      item_name: 'Super Nachos Pollo',
      quantity: 1,
      notes: 'on top',
    })
    assert.equal(llmNoteOut.result.ok, true)
    const readNoteEn = formatKoreSpokenOrderReadback(llmNoteOut.state, { lang: 'en', includeTotal: false }).itemsReadback
    const readNoteEs = formatKoreSpokenOrderReadback(llmNoteOut.state, { lang: 'es', includeTotal: false }).itemsReadback
    assert.doesNotMatch(readNoteEn, /\bwith\s+on\s+top\b/i)
    assert.match(readNoteEn, /\beverything\s+on\s+top\b/i)
    assert.doesNotMatch(readNoteEs, /\bcon\s+encima\b/i)
    assert.match(readNoteEs, /\btodo\s+encima\b/i)
    assert.equal(
      sanitizeKoreSpokenReply('Got it, 1 asada super nachos with on top. Anything else?', 'en'),
      'Got it, 1 asada super nachos with everything on top. Anything else?'
    )
    console.log('PASS T6: Super Nachos "encima" rescue + clean grammar ("everything on top" / "todo encima")')
  }

  // ---------------------------------------------------------------------------
  // T7 (11:05, 11:12, 11:29, 11:47 AM): Suspicious live ASR reverify triggers + "mucho champurrado"
  // ---------------------------------------------------------------------------
  {
    const morning = new Date('2027-01-01T11:47:45-08:00')
    const night = new Date('2027-01-01T20:15:00-08:00')
    const openExp = { kind: 'open_menu' as const, lastKoreText: '¿Algo más?', lang: 'es' as const }

    assert.equal(shouldReverifySuspiciousLiveFinal('¿Qué quieres comer?', openExp, morning), true)
    assert.equal(shouldReverifySuspiciousLiveFinal('Y un poquito de carnitas.', openExp, morning), true)
    assert.equal(shouldReverifySuspiciousLiveFinal('mucho champurrado', openExp, morning), true)
    assert.equal(shouldReverifySuspiciousLiveFinal('Buenas noches.', openExp, morning), true)
    assert.equal(shouldReverifySuspiciousLiveFinal('Buenas noches.', openExp, night), false)
    assert.equal(shouldReverifySuspiciousLiveFinal('Gabriel.', openExp, morning), true)
    assert.equal(shouldReverifySuspiciousLiveFinal('Cuatro tacos de asada.', openExp, morning), false)

    assert.equal(normalizeAsrOrderPhrases('mucho champurrado'), 'un champurrado')
    console.log('PASS T7: Suspicious live ASR triggers ("¿Qué quieres comer?", "poquito de carnitas", "mucho champurrado", "Gabriel", morning "Buenas noches")')
  }

  // ---------------------------------------------------------------------------
  // T8 (12:08 PM a00f3f18): 0ms Tier Split "Uno regular y uno super" / "One regular and one super"
  // ---------------------------------------------------------------------------
  {
    const bEs = createBrain('2027-01-01T12:08:50-08:00')
    const rAsk = await bEs.processCustomerTurn('Dos burritos de asada', 'es')
    assert.equal(bEs.pending?.kind, 'tier')
    assert.match(rAsk.replyText, /regular\s+o\s+s[uú]per/i)

    const rSplit = await bEs.processCustomerTurn('Uno regular y uno super.', 'es')
    assert.equal(bEs.pending, null, 'pending.tier MUST clear after "Uno regular y uno super"')
    assert.equal(bEs.order.lines.length, 2)
    assert.equal(bEs.order.lines[0].name, 'Burrito Asada')
    assert.equal(bEs.order.lines[0].quantity, 1)
    assert.equal(bEs.order.lines[1].name, 'Super Burrito Asada')
    assert.equal(bEs.order.lines[1].quantity, 1)
    assert.doesNotMatch(rSplit.replyText, /entonces/i)

    // Ambiguous "Super Regular." without quantities MUST still ask to clarify
    const bAmb = createBrain('2027-01-01T12:09:10-08:00')
    await bAmb.processCustomerTurn('Un burrito de asada', 'es')
    assert.equal(bAmb.pending?.kind, 'tier')
    await bAmb.processCustomerTurn('Super regular.', 'es')
    assert.equal(bAmb.pending?.kind, 'tier', 'Ambiguous "Super regular." without counts must still re-clarify')
    console.log('PASS T8: 12:08 PM 0ms Tier Split ("Uno regular y uno super") + ambiguity guard preserved')
  }

  // ---------------------------------------------------------------------------
  // T9 (12:18:42 PM 6a6716d0): Female Pitch Gate accepts warm 148.4 Hz Kore cadence (lowMaleRatio=0)
  //     while rejecting 118 Hz male voice
  // ---------------------------------------------------------------------------
  {
    const warmFemale149Hz = makeHarmonicVoicePcm24k(900, 149)
    const male118Hz = makeHarmonicVoicePcm24k(900, 118)

    const gateFemale = isVerifiedFemalePitch(warmFemale149Hz, 24_000, true)
    const gateMale = isVerifiedFemalePitch(male118Hz, 24_000, true)

    assert.equal(
      gateFemale.ok,
      true,
      `149 Hz clean female confirmation voice (lowMale=${gateFemale.analysis.lowMaleRatio}) MUST pass strictLite`
    )
    assert.equal(gateMale.ok, false, '118 Hz male voice MUST be rejected by strictLite')
    console.log('PASS T9: 12:18 PM warm 149 Hz female confirmation voice passes strictLite; 118 Hz male blocked')
  }

  // ---------------------------------------------------------------------------
  // T10: Upgraded ASR Engine Contracts (RESCUE_ASR_MODEL = gemini-helium, calm 4-tier VAD, stateHint prompt)
  // ---------------------------------------------------------------------------
  {
    assert.equal(RESCUE_ASR_MODEL, 'gemini-helium')
    const epOrder = computePragmaticEndpointMs({
      lastInterim: 'Quiero cuatro tacos de asada',
      prosodyDropRatio: 0.25,
    })
    assert.equal(epOrder.vadSilenceMs, 780, 'Order clauses must allow 780ms natural breath between items')
    assert.equal(epOrder.speculativeDualEarAtMs, null)

    const epNeutral = computePragmaticEndpointMs({
      lastInterim: '',
      voiceEnergyBlocksInTurn: 8,
      isTurn1EmptyCart: false,
    })
    assert.equal(epNeutral.speculativeDualEarAtMs, null, '540ms speculative chop must remain disabled')

    const promptWithQtyHint = buildUnprimedDualEarRescuePrompt({
      sessionLang: 'es',
      langLocked: true,
      stateHint: 'quantity',
    })
    assert.match(promptWithQtyHint, /Mexican taqueria drive-thru/i)
    assert.match(promptWithQtyHint, /how many/i)
    assert.doesNotMatch(promptWithQtyHint, /\b(?:champurrado|horchata|carnitas|pastor)\b/i)
    console.log('PASS T10: RESCUE_ASR_MODEL = gemini-helium + calm 780ms breath endpointing + zero-menu-stuffing stateHint')
  }

  console.log('\n[ALL v1.7.6 JAN 1 FORENSIC EAR & BRAIN AUDIT TESTS PASSED 10/10!]\n')
}

main().catch((err) => {
  console.error('\n[FAIL v1.7.6 JAN 1 FORENSIC SUITE]', err)
  process.exit(1)
})
