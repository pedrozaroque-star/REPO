/**
 * @module services/kore-native/tests/v1645-audio-131428-131646-132453
 * @description Pruebas forenses reales (`npx tsx`) basadas en los 3 audios reales en vivo de `v1.6.44`
 *   en `#6 LA Central`:
 *   - `lane1_20261229_132453_62s.wav` (`7f5cfafa`): `"No salsa."` / `"Sin salsa"` / `"No jalapeños"` jamás pierden `"no"`
 *     ni preguntan `"Green or red salsa?"`.
 *   - `lane1_20261229_131646_144s.wav` (`08df5ac6`): `"Regular"` aislado sin `pending` no duplica `Burrito Pollo`,
 *     `"Disculpe, ¿había dicho tres tacos de asada?"` / `"¿los tacos vienen plain?"` disparan detector verbal de cajera,
 *     y `v1.6.45` versión + guardia anti-pregunta fantasma Regular/Super.
 *   - `lane1_20261229_131428_97s.wav` (`3f012637`): `notes: "Adentro"` en inglés se pronuncia `"inside"`
 *     (jamás `"and Adentro"`), `localizeDishNameEn("Burrito Pollo") === "chicken burrito"`, y `transcriber.ts`
 *     re-verifica `"Yes"` / `"Sí"` aislado tras `"Anything else?"`.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { KoreOrderBrain } from '../engine/order-brain'
import { localizeDishNameEn } from '../engine/spoken-formatter'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import {
  applyKoreTool,
  createKoreOrderState,
  detectKoreCashierVerbalTakeoverCue,
  formatKoreSpokenOrderReadback,
} from '../../../lib/drive-thru-kore-order'

async function main() {
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:4[5-9]|[5-9]\d)$/)

  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
  })
  await brain.init()

  // 1. 132453: "No salsa." / "No salsa on the tacos." / "Sin salsa" / "No jalapeños" (0 ms, jamás "Green or red salsa?")
  brain.resetForNewCar(new Date('2026-12-29T21:24:55Z'))
  brain.lang = 'en'
  brain.langLocked = true
  const s1 = applyKoreTool(createKoreOrderState(), brain.menu, 'add_item', { item_name: 'Taco Asada', quantity: 2 }, {
    lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['two asada tacos'], applyTacoTuesday: true, now: brain.getSessionNow(),
  })
  assert.equal(s1.result.ok, true)
  brain.order = s1.state

  const rNoSalsa = await brain.processCustomerTurn('No salsa.')
  assert.equal(rNoSalsa.usedFastPath, true)
  assert.doesNotMatch(rNoSalsa.replyText, /green or red/i, 'MUST NOT ask Green or red salsa on "No salsa."')
  assert.match(rNoSalsa.replyText, /no salsa/i)
  assert.ok(rNoSalsa.toolsExecuted.includes('extra:no_salsa_0ms'))

  const rNoChiles = await brain.processCustomerTurn('No jalapeños.')
  assert.equal(rNoChiles.usedFastPath, true)
  assert.doesNotMatch(rNoChiles.replyText, /grilled|pickled/i, 'MUST NOT ask grilled vs pickled on "No jalapeños."')
  assert.ok(rNoChiles.toolsExecuted.includes('extra:no_chiles_0ms'))

  brain.lang = 'es'
  const rSinSalsa = await brain.processCustomerTurn('Sin salsa.')
  assert.equal(rSinSalsa.usedFastPath, true)
  assert.doesNotMatch(rSinSalsa.replyText, /verde o roja/i)
  console.log('PASS 1 132453: "No salsa." / "No jalapeños." / "Sin salsa." -> 0 ms sin bucle verde/roja')

  // 2. 131428: notes "Adentro" en inglés -> "inside", jamás "and Adentro"
  const burritoIn = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Burrito Pollo', quantity: 1, modifiers: ['Onions & Cilantro'], notes: 'Adentro' },
    { lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['regular chicken burrito onions and cilantro inside'], applyTacoTuesday: true, now: brain.getSessionNow() }
  )
  assert.equal(burritoIn.result.ok, true)
  const spokenEn = formatKoreSpokenOrderReadback(burritoIn.state, { lang: 'en', includeTotal: false }).itemsReadback
  assert.doesNotMatch(spokenEn, /adentro/i, `EN readback leaked Spanish "Adentro": ${spokenEn}`)
  assert.match(spokenEn, /inside/i, `EN readback must say "inside": ${spokenEn}`)
  console.log(`PASS 2 131428: EN readback = "${spokenEn}" (cero "and Adentro")`)

  // 3. 131428: localizeDishNameEn
  assert.equal(localizeDishNameEn('Burrito Pollo'), 'chicken burrito')
  assert.equal(localizeDishNameEn('Super Burrito Pollo'), 'super chicken burrito')
  assert.equal(localizeDishNameEn('Quesadilla Asada'), 'asada quesadilla')
  assert.equal(localizeDishNameEn('Mulita Queso'), 'cheese mulita')
  console.log('PASS 3 131428: localizeDishNameEn traduce SKUs a inglés natural')

  // 4. 131646: "Regular" aislado sin pending NO duplica Burrito Pollo en carrito
  brain.resetForNewCar(new Date('2026-12-29T21:16:47Z'))
  brain.lang = 'en'
  brain.langLocked = true
  const b1 = applyKoreTool(createKoreOrderState(), brain.menu, 'add_item', { item_name: 'Burrito Pollo', quantity: 1 }, {
    lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['regular burrito de pollo'], applyTacoTuesday: true, now: brain.getSessionNow(),
  })
  assert.equal(b1.result.ok, true)
  brain.order = b1.state
  brain.pending = null
  const rBareReg = await brain.processCustomerTurn('Regular')
  assert.equal(rBareReg.usedFastPath, true)
  assert.equal(rBareReg.order.lines.length, 1, 'Bare "Regular" without pending MUST NOT duplicate Burrito Pollo')
  assert.match(rBareReg.replyText, /chicken burrito/i)
  assert.ok(rBareReg.toolsExecuted.some((t) => t.startsWith('guard:bare_tier_no_dup')))
  console.log('PASS 4 131646: "Regular" aislado sin pending mantiene 1x Burrito Pollo (cero duplicado)')

  // 5. 131646: detector verbal de cajera reconoce frases reales de confirmación
  assert.equal(
    detectKoreCashierVerbalTakeoverCue('Disculpe, ¿había dicho tres tacos de asada?', { allowCashierQuestions: true }),
    true
  )
  assert.equal(
    detectKoreCashierVerbalTakeoverCue('Sí, ¿los tacos vienen plain?', { allowCashierQuestions: true }),
    true
  )
  assert.equal(
    detectKoreCashierVerbalTakeoverCue('Can I get three tacos de asada?', { allowCashierQuestions: true }),
    false
  )
  console.log('PASS 5 131646: detectKoreCashierVerbalTakeoverCue detecta cajera sin falsos positivos')

  // 6. 131428: transcriber.ts incluye re-verificación Dual-Ear de "Yes"/"Sí" aislado tras "Anything else?"
  const trSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/transcriber.ts'), 'utf8')
  assert.match(trSrc, /suspiciousBareYesOnClosing/)
  const obSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/order-brain.ts'), 'utf8')
  assert.match(obSrc, /blocked_phantom_tier_reask/)
  assert.match(obSrc, /rewrote_plain_to_update/)
  console.log('PASS 6 Source checks: Dual-Ear bare Yes, phantom tier reask guard, plain-to-update guard')

  console.log('ALL_V1645_TESTS_PASSED=6/6')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
