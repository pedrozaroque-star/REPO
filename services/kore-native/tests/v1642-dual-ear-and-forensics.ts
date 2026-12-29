/**
 * @module services/kore-native/tests/v1642-dual-ear-and-forensics
 * @description Suite de regresión determinista v1.6.42 basada en audios reales de `#6 LA Central` (2026-12-28):
 *   - `#824` (`39727232`): `OFFER_YESNO_PROMPT_RE` + compuerta `passesDualEarGate` (`>= 6` bloques, `>= 0.010`, `9 s`) para `"Yes. Make that two."`
 *   - `#154809` (`eb1bccf0`): `emitClosingUnheardOnce` >= `0.010` + `"torta de asada con chorizo"` -> `Half Chorizo`
 *   - `#171058` (`8342707d`): `isRescueInFlight()` + `"cilantro y cebolla"` -> `Onions & Cilantro`
 *   - `#40e79834`: `"no cebolla, no mayonesa y no chile"` -> `No Onions`, `No Mayo`, `Sin Salsa`
 *   - `#2d9c59b8`: `"mulitas al pastor two"` -> `2x Mulita Pastor` (jamás `1x`)
 *   - `#d643a6f3`: `"Can I Actually, can I take off the the taco?"` NO debe secuestrar `pending='meat'` hacia `Taco`
 *   - `#816` (`94910714`): `Orden de Tortillas` (`$1.59`, jamás `Dz` `$4.49`) y `frasquitos de frijoles` / `chile y cebolla asada` -> cortesía `$0.00`
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  createKoreOrderState,
  normalizeKoreText,
  type KoreMenuItem,
} from '../../../lib/drive-thru-kore-order'
import { isShortAnswerOrClosingExpectation } from '../engine/contextual-ear'
import {
  extractExplicitQuantityNearDish,
  extractTurnExplicitModifiersForItem,
} from '../engine/modifier-extractor'
import { tryResolvePendingFastImpl, type PendingResolverCtx } from '../engine/pending-resolver'
import { KoreNativeTranscriber } from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION, type PendingClarification } from '../engine/types'

function makeItem(guid: string, name: string, category: string, priceCents: number): KoreMenuItem {
  return {
    guid,
    name,
    category,
    price: priceCents / 100,
    priceCents,
    description: '',
    modifierGroups: [],
  }
}

const TEST_MENU: KoreMenuItem[] = [
  makeItem('g-tort-maiz', 'Tortilla de Maiz', 'Sides', 159),
  makeItem('g-orden-harina', 'Orden Harina', 'Sides', 159),
  makeItem('g-dz-maiz', 'Dz. Tortillas Maiz', 'Meat by the Pound & Catering', 449),
  makeItem('g-beans', 'Beans', 'Sides', 249),
  makeItem('g-mulita-pastor', 'Mulita Pastor', 'Mulitas', 479),
  makeItem('g-super-mulita-pastor', 'Super Mulita Pastor', 'Mulitas', 629),
  makeItem('g-mulita-asada', 'Mulita Asada', 'Mulitas', 479),
  makeItem('g-torta-asada', 'Torta Asada', 'Tortas', 969),
  makeItem('g-torta-cubana', 'Torta Cubana', 'Tortas', 969),
]

function makePendingCtx(pending: PendingClarification, lang: 'es' | 'en' = 'es'): PendingResolverCtx {
  const familyTier = new Map<'burrito' | 'quesadilla' | 'mulita', 'regular' | 'super'>()
  familyTier.set('mulita', 'regular')
  return {
    order: createKoreOrderState(),
    menu: TEST_MENU,
    taxRatePct: 10.25,
    lang,
    pending,
    sessionMeatTierByFamily: familyTier,
    lastAddedLineId: null,
    lastAddedAtMs: 0,
    activeSplitOrderIndex: null,
    autoDefaultRegular: false,
    canAdvanceSubOrder: () => false,
    advanceSubOrderAndReply: () => ({ reply: '' }),
    getSessionNow: () => new Date('2026-12-28T23:50:00Z'),
    buildToolOpts: (latestCustomerText: string) => ({
      allowCourtesyModifiers: true,
      latestCustomerText,
      now: new Date('2026-12-28T23:50:00Z'),
    }),
    guardItemArgs: () => null,
    itemHasSuperCounterpart: (name) =>
      TEST_MENU.some((m) => m.name.toLowerCase() === `super ${name.toLowerCase()}`),
    itemHasTortillaChoiceGroup: () => false,
    recordTierPreferenceIfMeat: () => {},
    buildConsolidatedConfirmScript: () => 'Confirmed',
    nextAck: (l) => (l === 'en' ? 'Got it' : 'Perfecto'),
    ackForLines: (_lines, l) => (l === 'en' ? 'Got it' : 'Perfecto'),
    nextTailPrompt: () => (lang === 'en' ? 'Anything else?' : '¿Algo más?'),
  }
}

function run(): void {
  // 0. Versión compatible >= 1.6.42 (v1.6.43+)
  assert.ok(
    KORE_NATIVE_ENGINE_VERSION === '1.6.42' || KORE_NATIVE_ENGINE_VERSION === '1.6.43',
    `Engine version must be 1.6.42 or 1.6.43, got ${KORE_NATIVE_ENGINE_VERSION}`
  )

  // 1. #824: pregunta sí/no de oferta puntual reconocida como estado de respuesta corta
  assert.equal(
    isShortAnswerOrClosingExpectation(
      {
        kind: 'open_menu',
        lang: 'en',
        lastKoreText: 'Yes, we have delicious individual slices of cheesecake. Would you like to add one to your order?',
      },
      'Yes, we have delicious individual slices of cheesecake. Would you like to add one to your order?'
    ),
    true,
    '#824 cheesecake offer must count as short-answer state'
  )
  assert.equal(
    isShortAnswerOrClosingExpectation(
      {
        kind: 'open_menu',
        lang: 'es',
        lastKoreText: 'Sí, tenemos flan individual. ¿Le gustaría agregar uno a su orden?',
      },
      'Sí, tenemos flan individual. ¿Le gustaría agregar uno a su orden?'
    ),
    true,
    'Spanish offer prompt must count as short-answer state'
  )

  // 2. transcriber.ts: isRescueInFlight + umbrales v1.6.42 en código
  const txProto = KoreNativeTranscriber.prototype as unknown as { isRescueInFlight?: () => boolean }
  assert.equal(typeof txProto.isRescueInFlight, 'function', 'isRescueInFlight must exist on KoreNativeTranscriber')
  const txSrc = fs.readFileSync(path.join(__dirname, '..', 'engine', 'transcriber.ts'), 'utf8')
  assert.match(txSrc, /voiceBlocks >= 6 && peakVoiceRms >= 0\.014 && rescuedPcm\.length >= 9_600/)
  assert.match(txSrc, /Date\.now\(\) - this\.lastUnmutedAtMs <= 5_500/)
  assert.match(txSrc, /peakVoiceRms < 0\.012 \|\| this\.closingUnheardCountInCar >= 1/)
  assert.match(txSrc, /\[OTHER\]/)

  // 3. #40e79834: "no chile" -> Sin Salsa preservado junto con No Onions y No Mayo
  const mods40e = extractTurnExplicitModifiersForItem('No no cebolla, no mayonesa y no chile.', 'Torta Milanesa')
  assert.ok(mods40e.includes('No Onions'), `Expected No Onions in ${JSON.stringify(mods40e)}`)
  assert.ok(mods40e.includes('No Mayo'), `Expected No Mayo in ${JSON.stringify(mods40e)}`)
  assert.ok(mods40e.includes('Sin Salsa'), `Expected Sin Salsa in ${JSON.stringify(mods40e)}`)

  // 4. #8342707d: orden invertido "cilantro y cebolla" -> Onions & Cilantro
  const mods834 = extractTurnExplicitModifiersForItem('Sí, nada más que sean con cilantro y cebolla y la salsa', 'Burrito Asada')
  assert.ok(mods834.includes('Onions & Cilantro'), `Expected Onions & Cilantro in ${JSON.stringify(mods834)}`)

  // 5. #2d9c59b8: cantidad al final ("mulitas al pastor two") + preservar p.quantity
  assert.equal(extractExplicitQuantityNearDish('mulitas al pastor two', 'Mulita'), 2)
  assert.equal(extractExplicitQuantityNearDish('mulitas de asada dos', 'Mulita'), 2)
  assert.equal(extractExplicitQuantityNearDish('una mulita de asada y dos tacos de asada', 'Mulita'), 1)

  const ctxMul = makePendingCtx(
    { kind: 'dish_for_meat', rawDishName: 'Pastor', meat: 'Pastor', quantity: 2, askedAtMs: Date.now() },
    'es'
  )
  const mulTools: string[] = []
  const mulTxt = 'mulitas al pastor two'
  const mulRes = tryResolvePendingFastImpl(ctxMul, mulTxt, normalizeKoreText(mulTxt), mulTools)
  assert.ok(mulRes, 'dish_for_meat must resolve "mulitas al pastor two"')
  assert.equal(ctxMul.order.lines.length, 1)
  assert.equal(ctxMul.order.lines[0].name, 'Mulita Pastor')
  assert.equal(ctxMul.order.lines[0].quantity, 2, 'must preserve qty=2 instead of dropping to 1')

  // 6. #eb1bccf0 / #1b5065b5: "una torta de asada con chorizo" -> Half Chorizo (NO en Torta Cubana)
  const modsCombo = extractTurnExplicitModifiersForItem('una torta de asada con chorizo', 'Torta Asada')
  assert.ok(modsCombo.includes('Half Chorizo'), `Expected Half Chorizo in ${JSON.stringify(modsCombo)}`)
  const modsCubana = extractTurnExplicitModifiersForItem('una torta cubana con chorizo', 'Torta Cubana')
  assert.ok(!modsCubana.includes('Half Chorizo'), `Torta Cubana must not add Half Chorizo: ${JSON.stringify(modsCubana)}`)

  // 7. #d643a6f3: "Can I Actually, can I take off the the taco?" NO secuestra pending Torta -> Taco
  const ctxSwap = makePendingCtx(
    { kind: 'meat', rawDishName: 'Torta', quantity: 1, modifiers: [], notes: '', askedAtMs: Date.now() },
    'en'
  )
  const swapTools: string[] = []
  const swapTxt = 'Can I Actually, can I take off the the taco?'
  const swapRes = tryResolvePendingFastImpl(ctxSwap, swapTxt, normalizeKoreText(swapTxt), swapTools)
  assert.equal(swapRes, null, 'removal phrasing must veto pending:dish_swap')
  assert.equal(ctxSwap.pending?.rawDishName, 'Torta', 'pending dish must remain Torta')

  // 8. #816: Orden de Tortillas ($1.59, jamás Dz $4.49)
  const ctxCorn = makePendingCtx(
    { kind: 'tortilla', rawDishName: 'Orden de Tortillas', quantity: 1, askedAtMs: Date.now() },
    'es'
  )
  const cornTools: string[] = []
  const cornTxt = 'de maíz'
  const cornRes = tryResolvePendingFastImpl(ctxCorn, cornTxt, normalizeKoreText(cornTxt), cornTools)
  assert.ok(cornRes, 'Orden de Tortillas must resolve maíz')
  assert.equal(ctxCorn.order.lines[0].name, 'Tortilla de Maiz')
  assert.equal(ctxCorn.order.lines[0].unitPriceCents, 159)

  const ctxFlour = makePendingCtx(
    { kind: 'tortilla', rawDishName: 'Orden de Tortillas', quantity: 1, askedAtMs: Date.now() },
    'es'
  )
  const flourTools: string[] = []
  const flourTxt = 'harina'
  const flourRes = tryResolvePendingFastImpl(ctxFlour, flourTxt, normalizeKoreText(flourTxt), flourTools)
  assert.ok(flourRes, 'Orden de Tortillas must resolve harina')
  assert.equal(ctxFlour.order.lines[0].name, 'Orden Harina')
  assert.equal(ctxFlour.order.lines[0].unitPriceCents, 159)

  // 9. #816: candados post-LLM presentes en order-brain.ts + frasquitos en drive-thru-kore-order.ts
  const brainSrc = fs.readFileSync(path.join(__dirname, '..', 'engine', 'order-brain.ts'), 'utf8')
  assert.match(brainSrc, /guard:blocked_dz_tortillas_no_dozen/)
  assert.match(brainSrc, /guard:frasquitos_beans_to_courtesy/)
  assert.match(brainSrc, /PROHIBIDO decir "Let\\'s start over"/)
  const sharedSrc = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'lib', 'drive-thru-kore-order.ts'), 'utf8')
  assert.match(sharedSrc, /'frasquito', 'frasquitos'/)

  // 10. v1.6.43: "sin chiles / sin jalapeños" -> No Jalapeños (sin quitar salsa) + aislamiento cross-subOrder
  const modsJal = extractTurnExplicitModifiersForItem('Super nachos sin chiles y sin jalapeños', 'Super Nachos')
  assert.ok(modsJal.includes('No Jalapeños'), `Expected No Jalapeños in ${JSON.stringify(modsJal)}`)
  assert.ok(!modsJal.includes('Sin Salsa'), `sin chiles/jalapeños must not map to Sin Salsa: ${JSON.stringify(modsJal)}`)

  const ctxSub2 = makePendingCtx(
    { kind: 'drink_size', rawDishName: 'Horchata', quantity: 1, askedAtMs: Date.now() },
    'es'
  )
  ctxSub2.activeSubOrder = 2
  ctxSub2.order.lines.push({
    lineId: 'L-ord1-horchata',
    guid: 'g-lg-horchata',
    name: 'Large Horchata',
    category: 'Drinks',
    quantity: 2,
    unitPriceCents: 449,
    modifiers: [],
    notes: '',
    subOrder: 1,
  })
  const sub2Tools: string[] = []
  tryResolvePendingFastImpl(ctxSub2, 'grande pero solo una', normalizeKoreText('grande pero solo una'), sub2Tools)
  assert.equal(
    ctxSub2.order.lines.find((l) => l.lineId === 'L-ord1-horchata')?.quantity,
    2,
    'Sub-order 2 drink single-cap MUST NEVER modify or delete Sub-order 1 drink'
  )

  console.log('PASS v1642-dual-ear-and-forensics (ALL 10 forensic + v1.6.43 regression checks green)')
}

run()
