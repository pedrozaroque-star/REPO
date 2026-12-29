/**
 * @module services/kore-native/tests/v1648-audio-150155-qty-guard
 * @description Pruebas deterministas (`npx tsx`) para `v1.6.48` basadas en los audios reales
 *   `lane1_20261229_150155_46s.wav` (`a526c20d`) y `lane1_20261229_150247_39s.wav` (`f9dbe124`):
 *   1. `"four"` suelto con `4x Taco Asada` ya en carrito confirma `4 asada tacos` (jamás pregunta `"four of which item?"`).
 *   2. `"asada tacos?"` sin número explícito con `4x Taco Asada` NO baja a `1x` (preserva `$7.96` Taco Tuesday!).
 *   3. `"only one asada taco"` / `"just 1 asada taco"` SÍ baja `4 -> 1` explícitamente.
 *   4. Notas `"En plato separado"` se leen `"en plato separado"` (jamás `"con En plato separado"`).
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import { KoreOrderBrain } from '../engine/order-brain'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { applyKoreTool, createKoreOrderState, formatKoreSpokenOrderReadback } from '../../../lib/drive-thru-kore-order'

async function main() {
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:4[89]|[5-9]\d)$/)

  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
  })
  await brain.init()

  // 1 & 2. Replay exacto de 150155 (a526c20d)
  brain.resetForNewCar(new Date('2026-12-29T23:01:56Z'))
  brain.lang = 'en'
  brain.langLocked = true

  const t1 = await brain.processCustomerTurn('Hi, can I get four asada tacos?', 'en')
  assert.equal(t1.order.lines.length, 1)
  assert.equal(t1.order.lines[0].quantity, 4)
  console.log('PASS 1 T1 "four asada tacos" -> 4x Taco Asada')

  const t2 = await brain.processCustomerTurn('four', 'en')
  assert.equal(t2.usedFastPath, true)
  assert.doesNotMatch(t2.replyText, /which item would you like/i)
  assert.match(t2.replyText, /4\s+asada\s+tacos/i)
  assert.equal(t2.order.lines[0].quantity, 4)
  assert.ok(t2.toolsExecuted.some((x) => x.startsWith('guard:bare_number_matches_existing_qty')))
  console.log('PASS 2 T2 "four" confirma 4x Taco Asada sin preguntar "which item?"')

  const t3 = await brain.processCustomerTurn('asada tacos?', 'en')
  assert.equal(t3.usedFastPath, true)
  assert.equal(t3.order.lines[0].quantity, 4, 'Implicit repeat MUST NOT downgrade 4 -> 1!')
  assert.match(t3.replyText, /4\s+asada\s+tacos/i)
  assert.ok(t3.toolsExecuted.some((x) => x.startsWith('guard:blocked_implicit_qty_downgrade')))
  console.log('PASS 3 T3 "asada tacos?" preserva 4x Taco Asada (bloqueado downgrade 4->1)')

  // 3. Downgrade explícito ("1 asada taco") SÍ se permite (no bloqueado por guard:blocked_implicit_qty_downgrade)
  const t4 = await brain.processCustomerTurn('1 asada taco', 'en')
  assert.equal(t4.usedFastPath, true)
  assert.equal(t4.order.lines[0].quantity, 1, 'Explicit "1 asada taco" MUST allow downgrade 4 -> 1')
  console.log('PASS 4 Downgrade explícito "1 asada taco" actualiza 4 -> 1')

  // 4. 150247 (f9dbe124): "En plato separado" sin "con En..."
  const st = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Taco Pastor', quantity: 2, notes: 'En plato separado' },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['dos tacos al pastor en plato separado'], applyTacoTuesday: true, now: brain.getSessionNow() }
  )
  assert.equal(st.result.ok, true)
  const spokenEs = formatKoreSpokenOrderReadback(st.state, { lang: 'es', includeTotal: false }).itemsReadback
  assert.doesNotMatch(spokenEs, /con\s+en\s+plato/i, `Got redundant "con En plato": ${spokenEs}`)
  assert.match(spokenEs, /en\s+plato\s+separado/i)
  console.log(`PASS 5 150247 ES readback limpio = "${spokenEs}"`)

  console.log('ALL_V1648_TESTS_PASSED=5/5')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
