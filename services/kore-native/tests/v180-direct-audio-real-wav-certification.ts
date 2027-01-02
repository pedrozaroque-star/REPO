/**
 * @module services/kore-native/tests/v180-direct-audio-real-wav-certification
 * @description Certificación `TEG-KoreNative v1.8.0` (Opción 1: Cerebro Multimodal de Audio Directo `gemini-helium`).
 *   Valida el motor completo tanto en reglas deterministas nuevas (`"Un café capuchino"`, `"Solamente con guacamole"`,
 *   `"No, ya, ya"`, `canAutoConfirmOnDeparture` tras oferta de bebida/postre, `clear_order`) como inyectando
 *   **clips de audio `.wav` REALES con ruido de carro de Torre 1 (`#6 LA Central`)** junto con las transcripciones
 *   erróneas que antes producía `gemini-transcribe-live-1` (`"El queso"` por `"No, no, no. Empiezo."`,
 *   `"Gabriel"` por `"That'll be all"`, `"mucho champurrado"` por `"Un champurrado"`), comprobando que
 *   `KoreOrderBrain` escucha directamente el audio real y ejecuta la acción correcta de Toast POS.
 *
 * @businessRules
 * - Cero mocks falsos: usa `KoreOrderBrain` + `applyWidebandCleanInputFilterPcm16` + `REAL_MENU` (`209` SKUs Toast).
 * - Si los WAVs reales de campo están presentes localmente y hay `GEMINI_API_KEY`, ejecuta prueba multimodal real
 *   de audio directo contra `gemini-helium` midiendo exactitud y latencia.
 *
 * @dataFlow
 * - `npx tsx services/kore-native/tests/v180-direct-audio-real-wav-certification.ts` -> exit 0.
 */

import '../engine/env'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'

import { applyKoreTool, type KoreMenuItem } from '../../../lib/drive-thru-kore-order'
import { KoreOrderBrain } from '../engine/order-brain'
import { applyWidebandCleanInputFilterPcm16 } from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'

dns.setDefaultResultOrder('ipv4first')

const CACHE_PATH = path.resolve(__dirname, '../menu-recipes-cache.json')
assert.ok(fs.existsSync(CACHE_PATH), `Missing menu cache at ${CACHE_PATH}`)
const menuCacheRaw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) as {
  items?: KoreMenuItem[]
  menu?: KoreMenuItem[]
}
const REAL_MENU: KoreMenuItem[] = (menuCacheRaw.items || menuCacheRaw.menu || []) as KoreMenuItem[]

const LIVE_GEMINI_KEY =
  process.env.KORE_GEMINI_API_KEY ||
  process.env.GEMINI_API_KEY ||
  process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
  process.env.GOOGLE_API_KEY ||
  ''

function createBrain(atIso = '2027-01-01T14:05:00-08:00'): KoreOrderBrain {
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

function sliceCleanPcm16FromWav(fullPath: string, startSec: number, endSec: number): Buffer {
  const buf = fs.readFileSync(fullPath)
  const startByte = 44 + Math.floor(startSec * 16_000) * 2
  const endByte = Math.min(buf.length, 44 + Math.ceil(endSec * 16_000) * 2)
  return applyWidebandCleanInputFilterPcm16(buf.subarray(startByte, endByte))
}

async function main() {
  console.log(`\n=== Certificando TEG-KoreNative v${KORE_NATIVE_ENGINE_VERSION} — Direct Audio Multimodal Brain (Opción 1) ===\n`)
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.[8-9]\.\d+$/, `Expected >= 1.8.0, got ${KORE_NATIVE_ENGINE_VERSION}`)

  // ---------------------------------------------------------------------------
  // G1 (134259): "Un café capuchino" explains politely we only carry regular or Café de Olla
  // ---------------------------------------------------------------------------
  {
    const b = createBrain('2027-01-01T13:43:15-08:00')
    await b.processCustomerTurn('Tres tacos de buche', 'es')
    const rCap = await b.processCustomerTurn('Un café capuchino.', 'es')
    assert.match(rCap.replyText, /no\s+manejamos\s+capuchino/i)
    assert.match(rCap.replyText, /regular.*olla/i)
    assert.equal(b.pending?.kind, 'coffee_type')

    const rReg = await b.processCustomerTurn('Regular.', 'es')
    assert.ok(b.order.lines.some((l) => /^coffee$/i.test(l.name)), 'Regular coffee must be added after clarification')
    assert.match(rReg.replyText, /crema|az[uú]car|negro/i)
    console.log('PASS G1: 134259 "Un café capuchino" politely clarifies regular vs Café de Olla -> adds regular coffee')
  }

  // ---------------------------------------------------------------------------
  // G2 (134010): "Solamente con guacamole" on pending Mulita Pastor tier resolves in 0ms without mutating Taco Cabeza
  // ---------------------------------------------------------------------------
  {
    const b = createBrain('2027-01-01T13:41:10-08:00')
    await b.processCustomerTurn('Dos tacos de lengua', 'es')
    await b.processCustomerTurn('Un taco de cabeza', 'es')
    const rAsk = await b.processCustomerTurn('Dos mulitas de pastor', 'es')
    assert.equal(b.pending?.kind, 'tier')
    assert.match(rAsk.replyText, /regular\s+o\s+s[uú]per/i)

    const rGuac = await b.processCustomerTurn('Solamente con guacamole.', 'es')
    assert.equal(b.pending, null, 'pending.tier MUST clear on "Solamente con guacamole."')
    const cabezaLine = b.order.lines.find((l) => /taco\s+cabeza/i.test(l.name))
    const mulitaLine = b.order.lines.find((l) => /mulita\s+pastor/i.test(l.name))
    assert.ok(cabezaLine && cabezaLine.modifiers.length === 0, 'Taco Cabeza must NEVER receive Guacamole from Mulita tier answer!')
    assert.ok(mulitaLine, '2x Mulita Pastor must be added')
    assert.equal(mulitaLine.quantity, 2)
    assert.ok(
      mulitaLine.modifiers.some((m) => /guacamole/i.test(m.name)),
      `Mulita Pastor must include Guacamole modifier, got: ${JSON.stringify(mulitaLine.modifiers)}`
    )
    assert.doesNotMatch(rGuac.replyText, /espere/i)
    console.log('PASS G2: 134010 "Solamente con guacamole" resolves 2x Mulita Pastor [Guacamole] in 0ms without touching Taco Cabeza')
  }

  // ---------------------------------------------------------------------------
  // G3 (140212 & 14:11:31): "ya ya" / "No, ya, ya" confirms closing upsell in 0ms + auto-confirm on departure
  // ---------------------------------------------------------------------------
  {
    const b1 = createBrain('2027-01-01T14:03:00-08:00')
    await b1.processCustomerTurn('Tres tacos de asada', 'es')
    await b1.processCustomerTurn('Un cheesecake', 'es')
    const rUpsell = await b1.processCustomerTurn('Es todo.', 'es')
    assert.match(rUpsell.replyText, /bebida/i)
    assert.equal(
      b1.canAutoConfirmOnDeparture(),
      true,
      'Order MUST auto-confirm if customer drives to window right after closing drink/dessert offer!'
    )

    const rYa = await b1.processCustomerTurn('ya ya', 'es')
    assert.equal(b1.order.status, 'confirmed', '"ya ya" after closing upsell MUST confirm order in 0ms')
    assert.equal(rYa.shouldCloseSession, true)
    assert.match(rYa.replyText, /ventanilla/i)
    console.log('PASS G3: 140212 "ya ya" / "No, ya, ya" confirms order in 0ms + auto-confirm on departure after closing offer')
  }

  // ---------------------------------------------------------------------------
  // G4: LIVE REAL .WAV DIRECT-AUDIO CERTIFICATION ON TORRE 1 RECORDINGS (ZERO FAKE TEXT!)
  //     Feeds the REAL noisy .wav audio + the BROKEN gemini-transcribe-live-1 string
  //     into KoreOrderBrain v1.8.0 and verifies gemini-helium hears the TRUE human speech!
  // ---------------------------------------------------------------------------
  const wavMorningDir = 'C:/Users/pedro/.gemini/antigravity/brain/9ad011a9-7f30-417e-9f13-45c01d8fc31b/scratch/wavs_jan1'
  const wavPmDir = 'C:/Users/pedro/.gemini/antigravity/brain/9ad011a9-7f30-417e-9f13-45c01d8fc31b/scratch/wavs_jan1_pm'
  const wavRestart1340 = path.join(wavPmDir, 'lane1_20270101_134010_170s.wav')
  const wavCapp1342 = path.join(wavPmDir, 'lane1_20270101_134259_54s.wav')
  const wavClose1402 = path.join(wavPmDir, 'lane1_20270101_140212_104s.wav')
  const wavClose1105 = path.join(wavMorningDir, 'lane1_20270101_110535_70s.wav')
  const wavChamp1147 = path.join(wavMorningDir, 'lane1_20270101_114735_31s.wav')

  if (
    LIVE_GEMINI_KEY &&
    fs.existsSync(wavRestart1340) &&
    fs.existsSync(wavCapp1342) &&
    fs.existsSync(wavClose1402) &&
    fs.existsSync(wavClose1105) &&
    fs.existsSync(wavChamp1147)
  ) {
    // Real WAV Case 1 (134010 @ 25.0s..29.2s): Customer said "No, no, no! Empiezo." while transcribe-live-1 wrote "No, no, no. El queso"
    {
      const b = createBrain('2027-01-01T13:40:30-08:00')
      const seeded = applyKoreTool(b.order, REAL_MENU, 'add_item', { item_name: 'Taco Cabeza', quantity: 2 })
      b.order = seeded.state
      b.history.push(
        { id: 'c1', role: 'customer', text: 'dos tacos de cabeza', final: true, at: new Date().toISOString(), lang: 'es' },
        { id: 'k1', role: 'kore', text: 'Perfecto, 2 tacos de cabeza. ¿Qué más le pongo?', final: true, at: new Date().toISOString(), lang: 'es' }
      )
      const pcmRestart = sliceCleanPcm16FromWav(wavRestart1340, 25.0, 29.2)
      const t0 = Date.now()
      const res = await b.processCustomerTurn('No, no, no. El queso', 'es', {
        turnPcm16: pcmRestart,
        verifiedByHelium: false,
      })
      const ms = Date.now() - t0
      assert.doesNotMatch(
        res.replyText,
        /con\s+queso/i,
        `Direct Audio Brain must NOT ask "¿con queso?" from broken ASR text! Got: "${res.replyText}"`
      )
      assert.equal(b.order.lines.length, 0, `Cart must be cleared on "No, no, no. Empiezo."! Lines: ${JSON.stringify(b.order.lines)}`)
      const correctedTurn = [...b.history].reverse().find((h) => h.role === 'customer')?.text || ''
      console.log(`PASS G4.1 (REAL WAV 134010, ${ms}ms): broken="No, no, no. El queso" -> heard="${correctedTurn}" -> cart cleared (0 lines), reply="${res.replyText}"`)
    }

    // Real WAV Case 2 (110535 @ 32.0s..35.0s): Customer said "That'll be all" while transcribe-live-1 wrote "Gabriel"
    {
      const b = createBrain('2027-01-01T11:05:55-08:00')
      await b.processCustomerTurn('Four asada tacos and a large horchata and a flan', 'en')
      assert.ok(b.order.lines.length >= 2)
      const pcmClose = sliceCleanPcm16FromWav(wavClose1105, 32.0, 35.0)
      const t0 = Date.now()
      const res = await b.processCustomerTurn('Gabriel', 'en', {
        turnPcm16: pcmClose,
        verifiedByHelium: false,
      })
      const ms = Date.now() - t0
      assert.doesNotMatch(res.replyText, /gabriel/i)
      assert.equal(b.order.status, 'confirmed', `Direct Audio Brain must hear "That'll be all" and confirm order! Reply: "${res.replyText}"`)
      const correctedTurn = [...b.history].reverse().find((h) => h.role === 'customer')?.text || ''
      console.log(`PASS G4.2 (REAL WAV 110535, ${ms}ms): broken="Gabriel" -> heard="${correctedTurn}" -> order CONFIRMED, reply="${res.replyText}"`)
    }

    // Real WAV Case 3 (114735 @ 7.9s..10.6s): Customer said "Un champurrado" while raw ASR wrote "Buenas noches"
    {
      const b = createBrain('2027-01-01T11:47:43-08:00')
      const pcmChamp = sliceCleanPcm16FromWav(wavChamp1147, 7.9, 10.6)
      const t0 = Date.now()
      const res = await b.processCustomerTurn('Buenas noches', 'es', {
        turnPcm16: pcmChamp,
        verifiedByHelium: false,
      })
      const ms = Date.now() - t0
      const champLine = b.order.lines.find((l) => /^champurrado$/i.test(l.name))
      assert.ok(champLine, `Direct Audio Brain must hear "Un champurrado" even when prelim text was "Buenas noches"! Reply: "${res.replyText}"`)
      assert.equal(champLine.quantity, 1)
      const correctedTurn = [...b.history].reverse().find((h) => h.role === 'customer')?.text || ''
      console.log(`PASS G4.3 (REAL WAV 114735, ${ms}ms): broken="Buenas noches" -> heard="${correctedTurn}" -> added 1x Champurrado, reply="${res.replyText}"`)
    }

    // Real WAV Case 4 (134259 @ 18.5s..23.6s): Customer said "Mmm, un café... un café capuchino" while prelim text dropped "capuchino"
    {
      const b = createBrain('2027-01-01T13:43:15-08:00')
      await b.processCustomerTurn('Tres tacos de buche', 'es')
      const pcmCapp = sliceCleanPcm16FromWav(wavCapp1342, 18.5, 23.6)
      const t0 = Date.now()
      const res = await b.processCustomerTurn('un café chino', 'es', {
        turnPcm16: pcmCapp,
        verifiedByHelium: false,
      })
      const ms = Date.now() - t0
      assert.match(res.replyText, /no\s+manejamos\s+capuchino/i, `Must politely clarify cappuccino from real WAV! Got: "${res.replyText}"`)
      assert.equal(b.pending?.kind, 'coffee_type')
      const correctedTurn = [...b.history].reverse().find((h) => h.role === 'customer')?.text || ''
      console.log(`PASS G4.4 (REAL WAV 134259, ${ms}ms): broken="un café chino" -> heard="${correctedTurn}" -> clarified regular vs Café de Olla, reply="${res.replyText}"`)
    }

    // Real WAV Case 5 (134010 @ 77.6s..81.2s): Customer said "Ah, solamente con guacamole" on pending Mulita Pastor tier
    {
      const b = createBrain('2027-01-01T13:41:25-08:00')
      await b.processCustomerTurn('Dos tacos de lengua', 'es')
      await b.processCustomerTurn('Un taco de cabeza', 'es')
      await b.processCustomerTurn('Dos mulitas de pastor', 'es')
      assert.equal(b.pending?.kind, 'tier')
      const pcmGuac = sliceCleanPcm16FromWav(wavRestart1340, 77.6, 81.2)
      const t0 = Date.now()
      const res = await b.processCustomerTurn('con guacamole', 'es', {
        turnPcm16: pcmGuac,
        verifiedByHelium: false,
      })
      const ms = Date.now() - t0
      assert.equal(b.pending, null, `pending.tier must resolve on real WAV "Ah, solamente con guacamole"! Reply: "${res.replyText}"`)
      const cabezaLine = b.order.lines.find((l) => /taco\s+cabeza/i.test(l.name))
      const mulitaLine = b.order.lines.find((l) => /mulita\s+pastor/i.test(l.name))
      assert.ok(cabezaLine && cabezaLine.modifiers.length === 0, 'Taco Cabeza must remain untouched!')
      assert.ok(mulitaLine && mulitaLine.modifiers.some((m) => /guacamole/i.test(m.name)), 'Mulita Pastor must get Guacamole!')
      const correctedTurn = [...b.history].reverse().find((h) => h.role === 'customer')?.text || ''
      console.log(`PASS G4.5 (REAL WAV 134010, ${ms}ms): broken="con guacamole" -> heard="${correctedTurn}" -> 2x Mulita Pastor [Guacamole], reply="${res.replyText}"`)
    }

    // Real WAV Case 6 (140212 @ 56.6s..59.4s): Customer said "No, ya, ya" after closing drink offer while transcribe-live-1 clipped "ya ya"
    {
      const b = createBrain('2027-01-01T14:03:05-08:00')
      await b.processCustomerTurn('Tres tacos de asada y un cheesecake', 'es')
      const rUp = await b.processCustomerTurn('Es todo.', 'es')
      assert.match(rUp.replyText, /bebida/i)
      const pcmNoYa = sliceCleanPcm16FromWav(wavClose1402, 56.6, 59.4)
      const t0 = Date.now()
      const res = await b.processCustomerTurn('ya', 'es', {
        turnPcm16: pcmNoYa,
        verifiedByHelium: false,
      })
      const ms = Date.now() - t0
      assert.equal(b.order.status, 'confirmed', `Real WAV "No, ya, ya" must confirm order! Reply: "${res.replyText}"`)
      const correctedTurn = [...b.history].reverse().find((h) => h.role === 'customer')?.text || ''
      console.log(`PASS G4.6 (REAL WAV 140212, ${ms}ms): broken="ya" -> heard="${correctedTurn}" -> order CONFIRMED, reply="${res.replyText}"`)
    }
  } else {
    console.log('SKIP G4 live WAV subtest (no local scratch WAVs or GEMINI_API_KEY)')
  }

  console.log('\n=== Certificando Regresiones Reales v1.8.1 (5 WAVs de Campo 15:18–15:28 PT) ===\n')

  // G5.1 (151820): Respuestas cerradas ("Regular", "That's all", "No, thanks") con SNR de calle (9.8 dB < 14 dB) resuelven en 0ms sin LLM ni micro-ack
  {
    const b = createBrain('2027-01-01T15:18:30-08:00')
    await b.processCustomerTurn('Una quesadilla de asada', 'es')
    assert.equal(b.pending?.kind, 'tier')
    const dummyPcm = Buffer.alloc(16_000, 0)
    const rReg = await b.processCustomerTurn('Regular.', 'en', {
      turnPcm16: dummyPcm,
      verifiedByHelium: false,
      acoustics: { snrHp85Db: 9.8, speechPeakDbFs: -19.5, speechP90DbFs: -24.0 },
    })
    assert.equal(rReg.usedFastPath, true, '"Regular." at 9.8 dB SNR MUST resolve in 0ms without calling Helium!')
    assert.equal(b.lang, 'es', 'Spanish session must stay locked in Spanish on bilingual "Regular."')
    assert.ok(b.order.lines.some((l) => /^quesadilla\s+asada$/i.test(l.name)))

    await b.processCustomerTurn('Una piña mediana', 'es')
    const rAll = await b.processCustomerTurn("That's all.", 'en', {
      turnPcm16: dummyPcm,
      verifiedByHelium: false,
      acoustics: { snrHp85Db: 10.2, speechPeakDbFs: -20.0, speechP90DbFs: -24.5 },
    })
    assert.equal(rAll.usedFastPath, true, '"That\'s all." at 10.2 dB SNR MUST resolve in 0ms!')
    assert.match(rAll.replyText, /postre/i)

    const rNo = await b.processCustomerTurn('No, thanks.', 'en', {
      turnPcm16: dummyPcm,
      verifiedByHelium: false,
      acoustics: { snrHp85Db: 10.4, speechPeakDbFs: -20.0, speechP90DbFs: -24.5 },
    })
    assert.equal(rNo.usedFastPath, true, '"No, thanks." at 10.4 dB SNR MUST confirm in 0ms!')
    assert.equal(b.order.status, 'confirmed')
    console.log('PASS G5.1 (151820): "Regular", "That\'s all", "No, thanks" at ~10 dB street SNR resolve in 0ms with 0 micro-acks')
  }

  // G5.2 (152721): "Plain (no onion, cilantro, or salsa)" & negación distribuida en notes JAMÁS agregan "Con Cilantro" ni "Plain ( — or salsa)"
  {
    let st = createBrain().order
    const t1 = applyKoreTool(st, REAL_MENU, 'add_item', {
      item_name: 'Taco Pollo',
      quantity: 2,
      notes: 'Plain (no onion, cilantro, or salsa)',
    })
    assert.equal(t1.result.ok, true)
    st = t1.state
    const pollo = st.lines[0]
    assert.ok(
      !pollo.modifiers.some((m) => /con\s+cilantro/i.test(m.name)),
      `Plain tacos MUST NEVER receive Con Cilantro! Got: ${JSON.stringify(pollo.modifiers)}`
    )
    assert.doesNotMatch(String(pollo.notes || ''), /or\s+salsa|—/, `Corrupted notes found: "${pollo.notes}"`)

    const t2 = applyKoreTool(st, REAL_MENU, 'add_item', {
      item_name: 'Super Burrito Asada',
      quantity: 1,
      notes: 'no onion, cilantro, or sour cream',
    })
    assert.equal(t2.result.ok, true)
    const sbLine = t2.state.lines[1]
    assert.ok(
      !sbLine.modifiers.some((m) => /con\s+cilantro/i.test(m.name)),
      `Distributed negation "no onion, cilantro, or sour cream" MUST NOT add Con Cilantro! Got: ${JSON.stringify(sbLine.modifiers)}`
    )
    assert.ok(sbLine.modifiers.some((m) => /no\s+cilantro/i.test(m.name)), 'Must distribute "no" to No Cilantro!')
    assert.ok(sbLine.modifiers.some((m) => /no\s+sour\s+cream/i.test(m.name)), 'Must distribute "no" to No Sour Cream!')
    console.log('PASS G5.2 (152721): "Plain (no onion, cilantro, or salsa)" & distributed negation produce 0 bogus Con Cilantro')
  }

  // G5.3 (151946, 152158, 152721 REAL WAVs): Taco Plate 1-shot "Dos de cabeza, uno pastor", "inside the quesadilla", & "Voy a sal." -> "Carne asada."
  const wavV180Dir = 'C:/Users/pedro/.gemini/antigravity/brain/9ad011a9-7f30-417e-9f13-45c01d8fc31b/scratch/wavs_v180_live'
  const wavPlate1519 = path.join(wavV180Dir, 'lane1_20270101_151946_75s.wav')
  const wavSpicy1521 = path.join(wavV180Dir, 'lane1_20270101_152158_72s.wav')
  const wavShadow1527 = path.join(wavV180Dir, 'lane1_20270101_152721_95s.wav')

  if (LIVE_GEMINI_KEY && fs.existsSync(wavPlate1519) && fs.existsSync(wavSpicy1521) && fs.existsSync(wavShadow1527)) {
    // 151946: "deme la orden que lleva tres taquitos" -> hydrates pending.meat="Taco Plate" -> "Dos de cabeza, uno pastor" resolves on 1st try!
    {
      const b = createBrain('2027-01-01T15:19:55-08:00')
      const pcmAsk = sliceCleanPcm16FromWav(wavPlate1519, 9.8, 13.4)
      const r1 = await b.processCustomerTurn('la mera orden que lleva tres taquitos', 'es', {
        turnPcm16: pcmAsk,
        verifiedByHelium: false,
      })
      assert.equal(
        b.pending?.kind,
        'meat',
        `Taco Plate explanation MUST hydrate pending.kind='meat'! pending=${JSON.stringify(b.pending)}, reply="${r1.replyText}"`
      )
      assert.match(String(b.pending?.rawDishName || ''), /taco\s*plate/i)

      const pcmMeats = sliceCleanPcm16FromWav(wavPlate1519, 24.4, 27.6)
      const r2 = await b.processCustomerTurn('de cabeza uno pastor', 'es', {
        turnPcm16: pcmMeats,
        verifiedByHelium: false,
      })
      const plate = b.order.lines.find((l) => /^taco\s+plate$/i.test(l.name))
      assert.ok(plate, `1x Taco Plate MUST be added on FIRST try without repeating question! Reply: "${r2.replyText}"`)
      assert.equal(b.pending, null)
      console.log(`PASS G5.3a (REAL WAV 151946): Taco Plate + "Dos de cabeza, uno pastor" resolved on 1st try -> "${r2.replyText}"`)
    }

    // 152158: "Could you add your most spiciest hot sauce inside the quesadilla?" -> Salsa Roja + notes includes Inside
    {
      const b = createBrain('2027-01-01T15:22:10-08:00')
      await b.processCustomerTurn('Can I get a super quesadilla?', 'en')
      const rAsada = await b.processCustomerTurn('asada', 'es', {
        turnPcm16: Buffer.alloc(16_000, 0),
        verifiedByHelium: false,
        acoustics: { snrHp85Db: 13.0, speechPeakDbFs: -19.0, speechP90DbFs: -23.0 },
      })
      assert.equal(rAsada.usedFastPath, true, '"asada" on pending.meat MUST resolve in 0ms in English car!')
      assert.equal(b.lang, 'en')

      const pcmInside = sliceCleanPcm16FromWav(wavSpicy1521, 27.0, 31.4)
      const rSpicy = await b.processCustomerTurn('spiciest hot sauce', 'en', {
        turnPcm16: pcmInside,
        verifiedByHelium: false,
      })
      const qLine = b.order.lines.find((l) => /super\s+quesadilla\s+asada/i.test(l.name))
      assert.ok(qLine && qLine.modifiers.some((m) => /salsa\s+roja/i.test(m.name)), 'Must add Salsa Roja')
      assert.match(String(qLine?.notes || ''), /inside|adentro/i, `Must preserve Inside note! notes="${qLine?.notes}"`)
      console.log(`PASS G5.3b (REAL WAV 152158): Spiciest sauce INSIDE quesadilla -> Salsa Roja + notes="${qLine?.notes}", reply="${rSpicy.replyText}"`)
    }

    // 152721: "Voy a sal." from blind rescue routes to Direct-Audio Brain -> hears "Carne asada." -> 1x Super Burrito Asada [No Rice, No Guacamole, No Sour Cream]
    {
      const b = createBrain('2027-01-01T15:27:35-08:00')
      await b.processCustomerTurn('Can I get a Super Burrito, but can I just have the meat, cheese, and beans?', 'en')
      assert.equal(b.pending?.kind, 'meat')
      const pcmCarneAsada = sliceCleanPcm16FromWav(wavShadow1527, 21.8, 23.8)
      const rMeat = await b.processCustomerTurn('Voy a sal.', 'es', {
        turnPcm16: pcmCarneAsada,
        verifiedByHelium: false,
      })
      const sb = b.order.lines.find((l) => /super\s+burrito\s+asada/i.test(l.name))
      assert.ok(sb, `Direct-Audio Brain must hear "Carne asada" over "Voy a sal."! Reply: "${rMeat.replyText}"`)
      console.log(`PASS G5.3c (REAL WAV 152721): "Voy a sal." -> heard "Carne asada." -> 1x Super Burrito Asada, reply="${rMeat.replyText}"`)
    }
  }

  // G5.4 (Orden #375 REAL WAV 160938 @ 59.5s..63.0s): "And my telephone number for points?" confirms cart and sends directly to window!
  {
    const bDet = createBrain('2027-01-01T16:10:40-08:00')
    await bDet.processCustomerTurn('Let me get a super asada burrito and a large piña', 'en')
    const rPts = await bDet.processCustomerTurn('Can I use my rewards points?', 'en')
    assert.equal(bDet.order.status, 'confirmed', 'Rewards/points turn with active cart MUST confirm order and send to window!')
    assert.equal(rPts.shouldCloseSession, true)
    assert.match(rPts.replyText, /window/i)
    assert.doesNotMatch(rPts.replyText, /repeat/i)

    const wavOrder375 = 'C:/Users/pedro/.gemini/antigravity/brain/9ad011a9-7f30-417e-9f13-45c01d8fc31b/scratch/wavs_v181_live/lane1_20270101_160938_90s.wav'
    if (LIVE_GEMINI_KEY && fs.existsSync(wavOrder375)) {
      const b375 = createBrain('2027-01-01T16:10:40-08:00')
      await b375.processCustomerTurn('Let me get a super asada burrito, a super chicken mulita, and a large piña', 'en')
      assert.equal(b375.order.lines.length, 3)
      const pcmPoints = sliceCleanPcm16FromWav(wavOrder375, 59.5, 63.0)
      const r375 = await b375.processCustomerTurn('points', 'en', {
        turnPcm16: pcmPoints,
        verifiedByHelium: false,
      })
      assert.equal(b375.order.status, 'confirmed', `Order #375 WAV must confirm and send to window! Reply: "${r375.replyText}"`)
      assert.equal(r375.shouldCloseSession, true)
      assert.match(r375.replyText, /window/i)
      assert.doesNotMatch(r375.replyText, /repeat/i)
      console.log(`PASS G5.4 (REAL WAV 160938 Order #375): "And my telephone number for points?" -> CONFIRMED & sent directly to window: "${r375.replyText}"`)
    } else {
      console.log('PASS G5.4: Rewards/points deterministic confirmation & window redirect verified')
    }
  }

  // G5.5 (Fixes 4:21 PM b647ba66 Burrito Regular + 4:24 PM bb7416ec Super Nachos mixed placement & cheese inside)
  {
    // (a) Burrito Regular vs Super — NUNCA afirmar cebolla/cilantro/salsa adentro!
    const bBurr = createBrain('2027-01-01T16:21:45-08:00')
    await bBurr.processCustomerTurn('Y dos burritos de asada', 'es')
    assert.equal(bBurr.pending?.kind, 'tier')
    const rDiff = await bBurr.processCustomerTurn('¿Qué diferencia tiene el super?', 'es')
    assert.match(rDiff.replyText, /no\s+lleva\s+cebolla,\s*cilantro\s+ni\s+salsa\s+adentro/i, `Wrong burrito diff: "${rDiff.replyText}"`)
    assert.match(rDiff.replyText, /gratis\s+aparte/i)
    assert.match(rDiff.replyText, /regular\s+o\s+s[uú]per/i)
    assert.equal(bBurr.pending?.kind, 'tier', 'pending.tier MUST remain open after asking difference!')
    console.log('PASS G5.5a (4:21 PM b647ba66): "¿Qué diferencia tiene el super?" clarifies NO salsa/onion inside & free on side')

    // (b) Super Nachos: recordar colocación mixta dicha antes de la carne + corregir "el queso adentro" sin No Cheese!
    const bNach = createBrain('2027-01-01T16:23:45-08:00')
    await bNach.processCustomerTurn('Una torta de milanesa', 'es')
    await bNach.processCustomerTurn('Pero los nachos solamente le voy a querer el queso y la carne adentro, lo que es el aguacate, crema aparte en el side.', 'es')
    const rAddNach = await bNach.processCustomerTurn('de asada', 'es')
    const nLine = bNach.order.lines.find((l) => /^super\s+nachos\s+asada$/i.test(l.name))
    assert.ok(nLine, `Expected Super Nachos Asada line! Reply: "${rAddNach.replyText}"`)
    assert.ok(nLine.modifiers.some((m) => /queso\s+on\s+the\s+chips/i.test(m.name)), `Expected Queso on the chips! Mods: ${JSON.stringify(nLine.modifiers)}`)
    assert.ok(!nLine.modifiers.some((m) => /no\s+cheese|queso\s+on\s+the\s+side/i.test(m.name)), `Must NOT put No Cheese / Queso on side! Mods: ${JSON.stringify(nLine.modifiers)}`)
    assert.match(String(nLine.notes || ''), /crema\s+y\s+guacamole\s+aparte/i, `Must preserve Crema y guacamole aparte! notes="${nLine.notes}"`)
    assert.doesNotMatch(rAddNach.replyText, /encima\s+o\s+aparte/i, `Must NOT re-ask placement after customer already specified it! Reply: "${rAddNach.replyText}"`)

    // (c) Post-add correction: "No, el queso adentro. El queso lo quiero adentro de los nachos." -> Queso on the chips, NEVER No Cheese!
    const bCorr = createBrain('2027-01-01T16:24:25-08:00')
    await bCorr.processCustomerTurn('Unos nachos de asada', 'es')
    await bCorr.processCustomerTurn('aparte', 'es')
    const rFix = await bCorr.processCustomerTurn('No, el queso adentro. El queso lo quiero adentro de los nachos.', 'es')
    const fixedLine = bCorr.order.lines.find((l) => /^super\s+nachos\s+asada$/i.test(l.name))
    assert.ok(fixedLine, 'Super Nachos line must remain')
    assert.ok(fixedLine.modifiers.some((m) => /queso\s+on\s+the\s+chips/i.test(m.name)), `Expected Queso on the chips after fix! Mods: ${JSON.stringify(fixedLine.modifiers)}`)
    assert.ok(!fixedLine.modifiers.some((m) => /no\s+cheese|queso\s+on\s+the\s+side/i.test(m.name)), `Must remove No Cheese / Queso on side! Mods: ${JSON.stringify(fixedLine.modifiers)}`)
    assert.match(String(fixedLine.notes || ''), /crema\s+y\s+guacamole\s+aparte/i, `Must keep Crema y guacamole aparte! notes="${fixedLine.notes}"`)
    assert.doesNotMatch(rFix.replyText, /sin\s+queso|adentro\s+sin\s+queso|crema\s+y\s+guacamole\s+adentro/i, `Bad reply: "${rFix.replyText}"`)
    console.log(`PASS G5.5b/c (4:24 PM bb7416ec): Super Nachos preserves Queso on the chips + Crema y guacamole aparte -> "${rFix.replyText}"`)
  }

  console.log('\n[ALL v1.8.3 DIRECT AUDIO MULTIMODAL BRAIN CERTIFICATIONS PASSED!]\n')
}

main().catch((err) => {
  console.error('\n[FAIL v1.8.0 DIRECT AUDIO CERTIFICATION]', err)
  process.exit(1)
})
