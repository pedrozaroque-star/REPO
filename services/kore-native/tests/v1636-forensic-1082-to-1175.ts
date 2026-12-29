/**
 * @module services/kore-native/tests/v1636-forensic-1082-to-1175
 * @description Regresión completa `TEG-KoreNative v1.6.36` — Auditoría Forense `#1082`, `#1142`, `#1157`, `#1161`, `#1166`, `#1175` + frase oficial educada de acercarse a la pantalla:
 *   1. Versión `1.6.36` + clips oficiales `repeat_pull_screen_es` / `repeat_pull_screen_en` (`120` clips RAM) a ritmo claro `1.00x`.
 *   2. `#1082` Voz femenina YIN (`estimateVocalPitchF0` + `isVerifiedFemalePitch`):
 *      - Aprueba tonos femeninos limpios (`220 Hz`, `207 Hz`, `136 Hz` cálido con `>= 3` cuadros sonoros).
 *      - Rechaza voz masculina `100.8 Hz` con 2.º armónico fuerte (`201.6 Hz`) incluso en buffers cortos (`3..7` cuadros sonoros) y rechaza gruñidos de *vocal-fry* aperiódico (`>= 0.80 s`, `rms >= 0.018`, `<= 1` cuadro sonoro).
 *   3. `#1082` `"on the side rice"` + `Large Piña` en inglés -> `"1 large pineapple agua fresca"` (preservando SKU `'Large Piña'`).
 *   4. `#1142` `"solo 8 te grande"` -> `"una horchata grande"`, autocorrección `"de asada, oh de pastor"` -> `"de pastor"`, y `drink_or_dessert` en `buildContextualEarSpec`.
 *   5. `#1157` `"Quiero una burrita de carne asada"` -> `"Quiero una mulita de carne asada"`, sanitizador pre-TTS anti-`"burrita"` y anti-`"le partido"`.
 *   6. `#1161` `detectCustomerTurnLang` EN (`"Can I have three asada tacos? Two with cheese."` -> `'en'`), `"to the cheese"` -> `"two with cheese"`, split `0 ms` `"Three asada tacos"` + `"Only two of them with cheese"` -> `1x Taco Asada + 2x Taco Asada [Jack Cheese]` (`$8.25`), y recapitulación `"Three asada tacos, two with jack cheese"` SIN duplicar `3 -> 6`!
 *   7. `#1166` `isOutOfContextForActiveState("el burrito de asada", { kind: 'close_condiments' }) === false` (jamás lo convierte en `"cebolla asada"`, manteniendo `"pizza"` === `true`), y `"Y me da otra quesadilla no más de asada"` -> `1x Quesadilla Asada` Regular en `0 ms`.
 *   8. `#1175` `PULL_CLOSER_SCREEN_ES` exacto (`"¿Podría acercarse un poco más a la pantalla, por favor? No logro escucharle bien."`) en `REPEAT_NOISE_REPLY_ES` y `matchPrewarmedClipKey`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { formatKoreSpokenOrderReadback } from '../../../lib/drive-thru-kore-order'
import {
  normalizeAsrOrderPhrases,
  PULL_CLOSER_SCREEN_EN,
  PULL_CLOSER_SCREEN_ES,
  REPEAT_NOISE_REPLY_EN,
  REPEAT_NOISE_REPLY_ES,
} from '../engine/asr-normalizer'
import {
  buildContextualEarSpec,
  detectCustomerTurnLang,
  isOutOfContextForActiveState,
} from '../engine/contextual-ear'
import { KoreOrderBrain } from '../engine/order-brain'
import { matchPrewarmedClipKey, sanitizeKoreSpokenReply } from '../engine/spoken-formatter'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import {
  estimateVocalPitchF0,
  getEffectivePlaybackRateForClip,
  isVerifiedFemalePitch,
  PREWARMED_CLIPS,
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

function makeHarmonicVoicePcm24k(durationSec: number, f0Hz: number, secondHarmonicGain = 0.35, leadSilenceSec = 0): Buffer {
  const leadSamples = Math.floor(24_000 * leadSilenceSec)
  const voiceSamples = Math.floor(24_000 * durationSec)
  const buf = Buffer.alloc((leadSamples + voiceSamples) * 2)
  for (let i = 0; i < voiceSamples; i++) {
    const t = i / 24_000
    const s =
      0.55 * Math.sin(2 * Math.PI * f0Hz * t) +
      secondHarmonicGain * Math.sin(2 * Math.PI * 2 * f0Hz * t + 0.3) +
      0.15 * Math.sin(2 * Math.PI * 3 * f0Hz * t)
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(s * 12_000))), (leadSamples + i) * 2)
  }
  return buf
}

function makeAperiodicFryPcm24k(durationSec: number): Buffer {
  const samples = Math.floor(24_000 * durationSec)
  const buf = Buffer.alloc(samples * 2)
  let x = 0x12345678
  for (let i = 0; i < samples; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    const rnd = ((x >>> 0) / 0xffffffff) * 2 - 1
    buf.writeInt16LE(Math.round(rnd * 4_500), i * 2)
  }
  return buf
}

async function main(): Promise<void> {
  // 1. Versión 1.6.36 y frase oficial educada de acercarse a la pantalla
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:3[6-9]|[4-9]\d)$/)
  assert.equal(
    PULL_CLOSER_SCREEN_ES,
    '¿Podría acercarse un poco más a la pantalla, por favor? No logro escucharle bien.'
  )
  assert.equal(
    PULL_CLOSER_SCREEN_EN,
    "Could you please pull a little closer to the screen? I'm having trouble hearing you clearly."
  )
  assert.equal(REPEAT_NOISE_REPLY_ES, PULL_CLOSER_SCREEN_ES)
  assert.equal(REPEAT_NOISE_REPLY_EN, PULL_CLOSER_SCREEN_EN)
  assert.equal(PREWARMED_CLIPS.repeat_pull_screen_es, PULL_CLOSER_SCREEN_ES)
  assert.equal(PREWARMED_CLIPS.repeat_pull_screen_en, PULL_CLOSER_SCREEN_EN)
  assert.equal(matchPrewarmedClipKey(PULL_CLOSER_SCREEN_ES), 'repeat_pull_screen_es')
  assert.equal(matchPrewarmedClipKey(PULL_CLOSER_SCREEN_EN), 'repeat_pull_screen_en')
  assert.equal(getEffectivePlaybackRateForClip(1.16, 'repeat_pull_screen_es'), 1.0)
  assert.equal(getEffectivePlaybackRateForClip(1.16, undefined, PULL_CLOSER_SCREEN_ES), 1.0)
  assert.ok(Object.keys(PREWARMED_CLIPS).length >= 120)
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION} + frase oficial pantalla ES/EN a 1.00x (${Object.keys(PREWARMED_CLIPS).length} clips)`)

  // 2. #1082 Compuerta femenina YIN (octava masculina 100.8 Hz, <8 cuadros con silencio inicial y vocal-fry)
  const fem208 = makeHarmonicVoicePcm24k(0.18, 208, 0.3, 0.22) // solo ~5 cuadros sonoros tras 220ms de silencio inicial (como clips #9/#10 de #1082)
  const fem208Gate = isVerifiedFemalePitch(fem208, 24000, false)
  assert.equal(fem208Gate.ok, true, `clean short female 208Hz must pass: ${JSON.stringify(fem208Gate)}`)

  const femWarm136 = makeHarmonicVoicePcm24k(0.45, 136, 0.25, 0) // #1043 voz femenina cálida 136 Hz -> DEBE pasar
  assert.equal(isVerifiedFemalePitch(femWarm136, 24000, false).ok, true, 'warm female 136Hz (#1043) MUST pass')

  const male101 = makeHarmonicVoicePcm24k(0.18, 100.8, 1.35, 0.22) // voz masculina 100.8 Hz con 2º armónico fuerte y <8 cuadros sonoros
  const male101F0 = estimateVocalPitchF0(male101, 24000)
  assert.ok(male101F0.medianHz < 120, `expected male 100.8Hz fundamental (not 201.6Hz!), got ${male101F0.medianHz}Hz`)
  assert.equal(isVerifiedFemalePitch(male101, 24000, false).ok, false, 'short male 100.8Hz MUST be rejected')

  const fry = makeAperiodicFryPcm24k(0.85)
  assert.equal(isVerifiedFemalePitch(fry, 24000, false).ok, false, 'loud aperiodic vocal-fry groan MUST be rejected')
  console.log(`PASS 2 #1082 Pitch Gate YIN: aprueba 208Hz/136Hz femenino y rechaza 100.8Hz (${male101F0.medianHz}Hz) + vocal-fry`)

  // 3. Rescates fonéticos y sanitización (#1142, #1157, #1161, #1166)
  assert.equal(normalizeAsrOrderPhrases('solo 8 te grande'), 'una horchata grande')
  assert.equal(normalizeAsrOrderPhrases('ocho te mediano'), 'una horchata mediana')
  assert.equal(normalizeAsrOrderPhrases('de asada, oh de pastor'), 'de pastor')
  assert.equal(normalizeAsrOrderPhrases('un sope de asada, oh de pastor'), 'un sope de pastor')
  assert.equal(normalizeAsrOrderPhrases('dos tacos de asada y dos de pastor'), 'dos tacos de asada y dos de pastor')
  assert.equal(normalizeAsrOrderPhrases('Quiero una burrita de carne asada'), 'Quiero una mulita de carne asada')
  assert.equal(normalizeAsrOrderPhrases('un super burrita de asada'), 'un super burrito de asada')
  assert.equal(normalizeAsrOrderPhrases('three asada tacos to the cheese'), 'three asada tacos two with cheese')
  assert.equal(normalizeAsrOrderPhrases('Y me da otra quesadilla no más.'), 'Y me da otra quesadilla normal.')
  assert.equal(normalizeAsrOrderPhrases('Y me da otra quesadilla no más de asada.'), 'Y me da otra quesadilla normal de asada.')
  assert.equal(
    sanitizeKoreSpokenReply('Claro, 1 burrita de asada con le partido a la mitad.', 'es'),
    'Claro, una mulita de asada partido a la mitad.'
  )
  console.log('PASS 3 rescates fonéticos #1142/#1157/#1161/#1166 + sanitizador anti-"burrita" y anti-"le partido"')

  // 4. Contextual-ear: #1166 "el burrito de asada" en close_condiments + #1161 detectCustomerTurnLang EN + #1142 drink_or_dessert
  assert.equal(isOutOfContextForActiveState('el burrito de asada', { kind: 'close_condiments' }), false)
  assert.equal(isOutOfContextForActiveState('una horchata grande', { kind: 'close_condiments' }), false)
  assert.equal(isOutOfContextForActiveState('pizza', { kind: 'close_condiments' }), true)
  assert.equal(detectCustomerTurnLang('Can I have three asada tacos? Two with cheese.'), 'en')
  assert.equal(detectCustomerTurnLang('Only two of them with cheese.'), 'en')
  const drinkDessertSpec = buildContextualEarSpec({ kind: 'drink_or_dessert' })
  assert.ok(drinkDessertSpec && /horchata/i.test(drinkDessertSpec.promptHint))
  console.log('PASS 4 Contextual-Ear: #1166 protege platillos reales en close_condiments + #1161 EN micro_ack + #1142 drink_or_dessert')

  // 5. Pruebas E2E reales sobre KoreOrderBrain en Store #6 LA Central
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY!
  const geminiKey = process.env.GEMINI_API_KEY!
  const sb = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false } })
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: geminiKey,
    supabaseUrl,
    supabaseServiceKey: supabaseKey,
    supabaseClient: sb,
  })
  await brain.init()

  // 5a. #1157 English spoken readback de Large Piña -> "1 large pineapple agua fresca" (conservando SKU 'Large Piña'!)
  brain.resetForNewCar()
  const rPina = await brain.processCustomerTurn('a large peanut', 'en')
  assert.equal(rPina.order.lines[0]?.name, 'Large Piña')
  const pinaSpoken = formatKoreSpokenOrderReadback(rPina.order, { lang: 'en', includeTotal: false }).itemsReadback
  assert.match(pinaSpoken, /1 large pineapple agua fresca/i)
  console.log(`PASS 5a #1157 Large Piña EN readback limpio -> "${pinaSpoken}" (SKU intacto: ${rPina.order.lines[0].name})`)

  // 5b. #1142 "solo 8 te grande" -> 1x Large Horchata ($4.09, JAMÁS 8x Large Iced Tea!) + "un sope de asada, oh de pastor" -> 1x Sope Pastor
  brain.resetForNewCar()
  const r1142a = await brain.processCustomerTurn(normalizeAsrOrderPhrases('un sope de asada, oh de pastor'), 'es')
  assert.equal(r1142a.order.lines.length, 1)
  assert.equal(r1142a.order.lines[0].name, 'Sope Pastor')
  const r1142b = await brain.processCustomerTurn(normalizeAsrOrderPhrases('solo 8 te grande'), 'es')
  assert.equal(r1142b.order.lines.length, 2)
  assert.equal(r1142b.order.lines[1].name, 'Large Horchata')
  assert.equal(r1142b.order.lines[1].quantity, 1)
  console.log('PASS 5b #1142 "un sope de asada, oh de pastor" -> 1x Sope Pastor + "solo 8 te grande" -> 1x Large Horchata')

  // 5c. #1157 "Quiero una burrita de carne asada" -> Mulita Asada (sin decir "BURRITA")
  brain.resetForNewCar()
  const r1157 = await brain.processCustomerTurn(normalizeAsrOrderPhrases('Quiero una burrita de carne asada'), 'es')
  assert.ok(!/burrita/i.test(r1157.replyText), `MUST NEVER say burrita: ${r1157.replyText}`)
  assert.equal(brain.pending?.kind, 'tier')
  assert.match(brain.pending?.rawDishName || '', /mulita\s+asada/i)
  const r1157Super = await brain.processCustomerTurn('Super', 'es')
  assert.equal(r1157Super.order.lines[0]?.name, 'Super Mulita Asada')
  console.log(`PASS 5c #1157 "una burrita de carne asada" -> Super Mulita Asada ($5.99), reply="${r1157.replyText}"`)

  // 5d. #1161 "Three asada tacos" -> "Only two of them with cheese" -> recap "Three asada tacos, two with jack cheese" = exact $8.25 (3 tacos, NO 6!)
  // Pin non-Tuesday date so Taco Tuesday ($1.99) does not alter the regular-day Toast #1161 $8.25 assertion on Tuesdays!
  brain.resetForNewCar(new Date('2026-12-23T20:00:00Z'))
  const r1161_1 = await brain.processCustomerTurn('Can I have three asada tacos?', 'en')
  assert.equal(r1161_1.usedFastPath, true)
  assert.equal(r1161_1.order.lines[0]?.quantity, 3)

  const r1161_2 = await brain.processCustomerTurn('Only two of them with cheese.', 'en')
  assert.equal(r1161_2.usedFastPath, true, `expected 0ms FAST-PATH #1g split, got ${r1161_2.toolsExecuted.join(',')}`)
  const totalAfterSplit = r1161_2.order.lines.reduce((s, l) => s + l.quantity, 0)
  assert.equal(totalAfterSplit, 3, `expected exact 3 tacos after split, got ${totalAfterSplit}`)
  assert.equal(r1161_2.totals.subtotalCents, 825, `expected exact $8.25 Toast #1161 subtotal, got ${r1161_2.totals.subtotalCents}`)

  const r1161_3 = await brain.processCustomerTurn('Three asada tacos, two with jack cheese.', 'en')
  assert.equal(r1161_3.usedFastPath, true)
  const totalAfterRecap = r1161_3.order.lines.reduce((s, l) => s + l.quantity, 0)
  assert.equal(totalAfterRecap, 3, `recap MUST NOT double 3 -> 6 tacos! got ${totalAfterRecap}`)
  assert.equal(r1161_3.totals.subtotalCents, 825)
  console.log(`PASS 5d #1161 3x Taco Asada -> "Only two of them with cheese" -> recap = exact 3 tacos ($8.25 USD, 0ms)`)

  // 5e. #1166 "Y me da otra quesadilla no más de asada." -> 1x Quesadilla Asada Regular en 0 ms (sin preguntar Regular o Super!)
  brain.resetForNewCar()
  const r1166 = await brain.processCustomerTurn(
    normalizeAsrOrderPhrases('Y me da otra quesadilla no más de asada.'),
    'es'
  )
  assert.equal(r1166.usedFastPath, true)
  assert.equal(r1166.order.lines[0]?.name, 'Quesadilla Asada')
  assert.equal(r1166.order.lines[0]?.lineTotalCents, 919)
  assert.equal(brain.pending, null)
  console.log('PASS 5e #1166 "otra quesadilla no más de asada" -> 1x Quesadilla Asada Regular ($9.19) en 0 ms')

  console.log('\nALL v1.6.36 FORENSIC & ZERO-REGRESSION TESTS PASSED (9/9)')
}

main().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
