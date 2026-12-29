/**
 * @module services/kore-native/tests/v1644-coffee-120528-fix
 * @description Pruebas forenses reales (`npx tsx`) basadas en el audio en vivo
 *   `lane1_20261229_120528_112s.wav` (sesión `ff580c36-a902-44a4-87db-a1a6682ff917`, `#6 LA Central`).
 *
 * @businessRules
 * - Nuestro café (`Coffee` `$2.59`, `Café de olla` `$3.79`) viene en un solo tamaño (sin onzas salvo pregunta).
 * - `"large coffee"` sin tipo aclara tamaño único y pregunta Regular o de la Olla (`0 ms`, cero add silencioso).
 * - `"Yeah, I want a large coffee pero de olla."` reemplaza `Coffee -> Café de olla` vía `update_item` aun
 *   durante `pending.kind === 'coffee_condiments'` (cero duplicación de cafés).
 * - `"Okay, está bien."` en `coffee_condiments` acepta el café tal cual (`pending = null`).
 * - `"Sí, me da otro café."` sin tipo pregunta Regular vs de la Olla.
 * - `"five creams, three sugars"` se aplica SOLO al café pendiente/regular (jamás a todos los cafés del carrito),
 *   respetando el cap `maxSelections: 7` de Toast POS (`modifiers <= 7`, exacto `5x, 3x` preservado en `notes`).
 *
 * @dataFlow
 * - Instancia `KoreOrderBrain` real con caché local SSD del menú de `#6 LA Central` (cero mutaciones DB).
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import { KoreOrderBrain } from '../engine/order-brain'
import { applyKoreTool, computeKoreTotals, createKoreOrderState } from '../../../lib/drive-thru-kore-order'

async function main() {
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
  })
  await brain.init()
  assert.ok(brain.menu.length >= 100, 'Expected hydrated menu for store #6')

  // 1. Replay fiel de los 6 turnos de ff580c36 (lane1_20261229_120528_112s.wav)
  brain.resetForNewCar(new Date('2026-12-29T20:05:46Z'))

  const t1 = await brain.processCustomerTurn('Yes, can I have a large coffee?')
  assert.equal(t1.usedFastPath, true, 'T1 should resolve via 0ms fast-path')
  assert.equal(t1.order.lines.length, 0, 'T1 must NOT silently add regular Coffee when size asked without type')
  assert.match(t1.replyText, /one size only/i, 'T1 must politely clarify coffee comes in one size only')
  assert.match(t1.replyText, /regular.*olla|olla.*regular/i, 'T1 must ask Regular or Café de Olla')
  assert.equal(brain.pending?.kind, 'coffee_type')
  console.log('PASS 1 T1 "Yes, can I have a large coffee?" -> one size only + ask Regular vs Olla (0 items)')

  const t2 = await brain.processCustomerTurn('Yeah, I want a large coffee pero de olla.')
  assert.equal(t2.usedFastPath, true, 'T2 should resolve via coffee_type fast-path')
  assert.equal(t2.order.lines.length, 1, 'T2 must produce exactly 1 line')
  assert.equal(t2.order.lines[0].name, 'Café de olla')
  assert.equal(t2.order.lines[0].unitPriceCents, 379)
  assert.equal(brain.pending?.kind, 'coffee_condiments')
  console.log('PASS 2 T2 "Yeah, I want a large coffee pero de olla." -> 1x Café de olla ($3.79)')

  const t3 = await brain.processCustomerTurn('Okay, está bien.')
  assert.equal(t3.usedFastPath, true, 'T3 should accept coffee as-is in 0ms')
  assert.equal(brain.pending, null, 'T3 must clear coffee_condiments pending instead of re-prompting')
  assert.doesNotMatch(t3.replyText, /creamers?\s+and\s+sugars?|cremas?\s+y\s+(?:sobres\s+de\s+)?az[uú]car/i)
  console.log('PASS 3 T3 "Okay, está bien." -> accepted as-is, pending cleared')

  const t4 = await brain.processCustomerTurn('Sí, me da otro café.')
  assert.equal(t4.usedFastPath, true, 'T4 should ask Regular vs Olla for 2nd coffee')
  assert.equal(t4.order.lines.length, 1, 'T4 must NOT silently add a duplicate regular Coffee yet')
  assert.equal(brain.pending?.kind, 'coffee_type')
  assert.match(t4.replyText, /regular.*olla|olla.*regular/i)
  console.log('PASS 4 T4 "Sí, me da otro café." -> asks Regular vs Olla (still 1 item)')

  const t5 = await brain.processCustomerTurn('no, regular')
  assert.equal(t5.usedFastPath, true, 'T5 should add 1x regular Coffee')
  assert.equal(t5.order.lines.length, 2, 'T5 must produce exactly 2 coffees (1x Olla + 1x Regular, NOT 3)')
  assert.equal(t5.order.lines[0].name, 'Café de olla')
  assert.equal(t5.order.lines[1].name, 'Coffee')
  const totals2 = computeKoreTotals(t5.order, brain.taxRatePct, { applyTacoTuesday: true, now: brain.getSessionNow() })
  assert.equal(totals2.subtotalCents, 638, 'Subtotal must be $6.38 (3.79 + 2.59), NOT $8.97')
  assert.equal(brain.pending?.kind, 'coffee_condiments')
  assert.equal(brain.pending?.lineId, t5.order.lines[1].lineId)
  console.log('PASS 5 T5 "no, regular" -> 1x Café de olla + 1x Coffee = $6.38 (NOT $8.97)')

  const t6 = await brain.processCustomerTurn('five creams, three sugars')
  assert.equal(t6.usedFastPath, true, 'T6 should apply cream/sugar to single target coffee in 0ms')
  const ollaLine = t6.order.lines.find((l) => l.name === 'Café de olla')!
  const regLine = t6.order.lines.find((l) => l.name === 'Coffee')!
  assert.equal(ollaLine.modifiers.length, 0, 'T6 MUST NOT spray cream/sugar onto Café de olla')
  assert.ok(!ollaLine.notes, 'T6 MUST NOT put cream/sugar note onto Café de olla')
  const regModSum = regLine.modifiers.reduce((acc, m) => acc + m.quantity, 0)
  assert.ok(regModSum === 7, `Toast Coffee sides maxSelections=7 clamp expected 7, got ${regModSum}`)
  assert.match(regLine.notes || '', /5x\s+Coffee Mate.*3x\s+Sugar/i, 'Exact 5x/3x must be preserved in notes')
  assert.match(t6.replyText, /5.*3|3.*5/, 'Spoken reply must confirm 5 creamers and 3 sugars')
  console.log('PASS 6 T6 "five creams, three sugars" -> scoped ONLY to L2 Coffee (Toast mod sum=7, notes=5x/3x)')

  // 2. Caso reemplazo directo cuando L1 Coffee YA estaba en carrito con pending='coffee_condiments'
  brain.resetForNewCar(new Date('2026-12-29T20:10:00Z'))
  brain.lang = 'en'
  brain.langLocked = true
  const seed = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Coffee', quantity: 1 },
    { lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['can I have a coffee'], applyTacoTuesday: true, now: brain.getSessionNow() }
  )
  assert.equal(seed.result.ok, true)
  brain.order = seed.state
  brain.pending = {
    kind: 'coffee_condiments',
    rawDishName: 'Coffee',
    quantity: 1,
    lineId: brain.order.lines[0].lineId,
    askedAtMs: Date.now(),
  }
  const rep = await brain.processCustomerTurn('Yeah, I want a large coffee pero de olla.')
  assert.equal(rep.usedFastPath, true)
  assert.equal(rep.order.lines.length, 1, 'In-cart Coffee must be REPLACED, NOT duplicated into 2 lines')
  assert.equal(rep.order.lines[0].name, 'Café de olla')
  assert.equal(rep.order.lines[0].unitPriceCents, 379)
  assert.match(rep.replyText, /one size only/i)
  console.log('PASS 7 In-cart Coffee + pending coffee_condiments + "pero de olla" -> REPLACED L1 in place (1 line, $3.79)')

  // 3. Español: "un café grande" aclara tamaño único y "3 cremas y 2 azúcares" en café regular
  brain.resetForNewCar(new Date('2026-12-29T20:15:00Z'))
  const es1 = await brain.processCustomerTurn('Me da un café grande por favor')
  assert.equal(es1.usedFastPath, true)
  assert.equal(es1.order.lines.length, 0)
  assert.match(es1.replyText, /un solo tama[ñn]o/i)
  assert.match(es1.replyText, /regular o de la olla/i)
  const es2 = await brain.processCustomerTurn('Regular')
  assert.equal(es2.usedFastPath, true)
  assert.equal(es2.order.lines.length, 1)
  assert.equal(es2.order.lines[0].name, 'Coffee')
  const es3 = await brain.processCustomerTurn('3 cremas y 2 azúcares aparte')
  assert.equal(es3.usedFastPath, true)
  assert.equal(es3.order.lines[0].modifiers.reduce((s, m) => s + m.quantity, 0), 5)
  assert.match(es3.order.lines[0].notes || '', /aparte/i)
  console.log('PASS 8 Español "un café grande" -> tamaño único -> "Regular" -> "3 cremas y 2 azúcares aparte"')

  console.log('ALL_V1644_TESTS_PASSED=8/8')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
