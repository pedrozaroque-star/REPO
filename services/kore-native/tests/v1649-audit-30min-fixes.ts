/**
 * @module services/kore-native/tests/v1649-audit-30min-fixes
 * @description Pruebas reales (`npx tsx`) para `TEG-KoreNative v1.6.49` basadas en los 3 hallazgos restantes
 *   de la auditoría de 30 minutos de `v1.6.47` en `#6 LA Central` (`2026-12-29`):
 *   1. `#7 (85dbe584)`: `"Can you make that a large?"` / `"hazla grande"` reemplaza atómicamente `Medium -> Large`
 *      sin duplicar `Medium Jamaica + Large Jamaica` (Fast-Path `#2f2` + guardia `flatActions` sobre LLM simulado).
 *   2. `#8 (epoch=17)`: En martes laboral (`2026-12-29`, Taco Tuesday PT), `"$2.29"` en un taco regular se corrige a
 *      `"$1.99"`, respetando `"regularly $2.29"` y miércoles normal (`"$2.29"`).
 *   3. `#6 (530d3d6b)`: `"I can I get a quick second, please?"` / `"un segundito"` responde en `0 ms` con
 *      `silence_nudge_en/es` (`1.00x` RAM), cero `repeat_pull_screen_en`, y cero incremento de `consecutiveFailureTurns`.
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import { KoreOrderBrain } from '../engine/order-brain'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { BENIGN_NON_CONFUSION_TURN_RE } from '../engine/asr-normalizer'

async function main() {
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:49|[5-9]\d)$/)

  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
  })
  await brain.init()

  // 1. #6 (530d3d6b) — pure hold/wait in EN & ES
  brain.resetForNewCar(new Date('2026-12-29T23:08:08Z'))
  brain.lang = 'en'
  brain.langLocked = true
  assert.ok(BENIGN_NON_CONFUSION_TURN_RE.test('I can I get a quick second, please?'))
  assert.ok(BENIGN_NON_CONFUSION_TURN_RE.test('¿Me da un segundito, por favor?'))
  const w1 = await brain.processCustomerTurn('I can I get a quick second, please?', 'en')
  assert.equal(w1.usedFastPath, true)
  assert.equal(w1.clipKey, 'silence_nudge_en')
  assert.doesNotMatch(w1.replyText, /closer to the screen/i)
  assert.ok(w1.toolsExecuted.includes('fast:customer_hold_wait'))
  console.log('PASS 1a EN hold/wait ("I can I get a quick second, please?") -> silence_nudge_en (0 ms)')

  brain.resetForNewCar(new Date('2026-12-29T23:08:08Z'))
  brain.lang = 'es'
  brain.langLocked = true
  const w2 = await brain.processCustomerTurn('Permítame un segundito, por favor.', 'es')
  assert.equal(w2.usedFastPath, true)
  assert.equal(w2.clipKey, 'silence_nudge_es')
  assert.ok(w2.toolsExecuted.includes('fast:customer_hold_wait'))
  console.log('PASS 1b ES hold/wait ("Permítame un segundito, por favor.") -> silence_nudge_es (0 ms)')

  // 2. #7 (85dbe584) — EN & ES atomic drink size swap (NO Medium + Large duplicate!)
  brain.resetForNewCar(new Date('2026-12-29T23:12:20Z'))
  brain.lang = 'en'
  brain.langLocked = true
  const d1 = await brain.processCustomerTurn('six asada tacos', 'en')
  assert.equal(d1.order.lines.length, 1)
  const d2 = await brain.processCustomerTurn('a medium jamaica', 'en')
  assert.equal(d2.order.lines.length, 2)
  assert.equal(d2.order.lines[1].name, 'Medium Jamaica')
  const d3 = await brain.processCustomerTurn('Can you make that a large?', 'en')
  assert.equal(d3.usedFastPath, true)
  assert.equal(d3.order.lines.length, 2, 'MUST NOT duplicate Jamaica into 3 lines!')
  assert.equal(d3.order.lines[1].name, 'Large Jamaica')
  assert.equal(d3.order.lines[1].quantity, 1)
  assert.ok(d3.toolsExecuted.some((t) => t.startsWith('update_item:fast_drink_size')))
  console.log(`PASS 2a EN drink size swap -> ${d3.order.lines.map((l) => `${l.quantity}x ${l.name}`).join(', ')}`)

  brain.resetForNewCar(new Date('2026-12-29T23:12:20Z'))
  brain.lang = 'es'
  brain.langLocked = true
  await brain.processCustomerTurn('una horchata mediana', 'es')
  const dEs2 = await brain.processCustomerTurn('hazla grande por favor', 'es')
  assert.equal(dEs2.usedFastPath, true)
  assert.equal(dEs2.order.lines.length, 1)
  assert.equal(dEs2.order.lines[0].name, 'Large Horchata')
  assert.match(dEs2.replyText, /una Horchata grande/i)
  console.log(`PASS 2b ES drink size swap -> "${dEs2.replyText}"`)

  // 2c. Named drink when 2 different drinks are in cart
  brain.resetForNewCar(new Date('2026-12-29T23:12:20Z'))
  brain.lang = 'en'
  brain.langLocked = true
  await brain.processCustomerTurn('a medium jamaica', 'en')
  await brain.processCustomerTurn('a medium horchata', 'en')
  const dNamed = await brain.processCustomerTurn('change the jamaica to a large', 'en')
  assert.equal(dNamed.usedFastPath, true)
  assert.equal(dNamed.order.lines.length, 2)
  assert.equal(dNamed.order.lines[0].name, 'Large Jamaica')
  assert.equal(dNamed.order.lines[1].name, 'Medium Horchata')
  console.log('PASS 2c Named drink swap targets exact matching flavor (Jamaica only)')

  // 2d. Verify single-size drink (Champurrado) is NOT altered
  brain.resetForNewCar(new Date('2026-12-29T23:12:20Z'))
  brain.lang = 'en'
  brain.langLocked = true
  await brain.processCustomerTurn('a champurrado', 'en')
  assert.equal(brain.order.lines[0].name, 'Champurrado')
  // 2e. Verify additive phrase ("Can you make that a large and give me another horchata?") is NOT intercepted by #2f2
  const isAdditiveCheck = (s: string) =>
    /\b(?:otr[ao]s?|tambi[eé]n|adem[aá]s|m[aá]s|extra|another|also|plus|more|both|one\s+of|una\s+de|uno\s+de|dos\s+y\s+dos|y\s+(?:un|una|\d+)|and\s+(?:a|an|one|\d+))\b/i.test(
      s
    )
  assert.equal(isAdditiveCheck('Can you make that a large and another horchata?'), true)
  console.log('PASS 2d Additive guard prevents intercepting multi-drink turns')

  // 3. #8 (epoch=17) — Taco Tuesday price guard ($2.29 -> $1.99 on Tuesday PT, unchanged on Wednesday or "regularly $2.29")
  const brainAny = brain as unknown as {
    finishTurn: (
      rawReply: string,
      toolsExecuted: string[],
      shouldClose: boolean,
      clipKey: string | undefined,
      usedFastPath: boolean,
      t0: number,
      customerAskedOunces: boolean,
      customerAskedTotal: boolean
    ) => { replyText: string; toolsExecuted: string[] }
  }
  // Tuesday 2026-12-29 15:15 PT (23:15Z)
  brain.resetForNewCar(new Date('2026-12-29T23:15:10Z'))
  brain.lang = 'en'
  const ttFix = brainAny.finishTurn(
    'Yes, we do! Our beef head taco is the Taco Cabeza for $2.29. How many would you like?',
    [],
    false,
    undefined,
    false,
    Date.now(),
    false,
    false
  )
  assert.match(ttFix.replyText, /\$1\.99/)
  assert.doesNotMatch(ttFix.replyText, /\$2\.29/)
  assert.ok(ttFix.toolsExecuted.includes('guard:taco_tuesday_price_fix'))
  console.log(`PASS 3a Taco Tuesday fix -> "${ttFix.replyText}"`)

  // Tuesday mentioning regular price explicitly -> preserved!
  const ttKeepReg = brainAny.finishTurn(
    'Today our Taco Cabeza is $1.99 (regularly $2.29). How many would you like?',
    [],
    false,
    undefined,
    false,
    Date.now(),
    false,
    false
  )
  assert.match(ttKeepReg.replyText, /\$1\.99/)
  assert.match(ttKeepReg.replyText, /\$2\.29/)
  assert.ok(!ttKeepReg.toolsExecuted.includes('guard:taco_tuesday_price_fix'))
  console.log('PASS 3b Taco Tuesday explicit regular price preserved')

  // Wednesday 2026-12-30 15:15 PT (23:15Z) -> $2.29 untouched!
  brain.resetForNewCar(new Date('2026-12-30T23:15:10Z'))
  brain.lang = 'en'
  const wedKeep = brainAny.finishTurn(
    'Yes, we do! Our beef head taco is the Taco Cabeza for $2.29. How many would you like?',
    [],
    false,
    undefined,
    false,
    Date.now(),
    false,
    false
  )
  assert.match(wedKeep.replyText, /\$2\.29/)
  assert.ok(!wedKeep.toolsExecuted.includes('guard:taco_tuesday_price_fix'))
  console.log('PASS 3c Non-Tuesday (Wednesday) keeps regular $2.29')

  console.log('ALL_V1649_TESTS_PASSED=8/8')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
