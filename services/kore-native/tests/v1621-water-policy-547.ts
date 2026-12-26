/**
 * @module services/kore-native/tests/v1621-water-policy-547
 * @description Pruebas reales v1.6.21 para la orden `#547` (`191d90b4`) y la política oficial de agua/hielo:
 *   - `Bottled Water` (`$1.19 USD`) permanece como producto de venta distinto a `Courtesy Water Bottle (Cortesía)` (`$0.00`).
 *   - Drive-Thru: `cup of water`, `complimentary foam cup`, `cup of ice`, `vaso de agua con hielo` y `botellita de agua de cortesía`
 *     se agregan directo en fast-path (`$0.00`), jamás cobran `Bottled Water`.
 *   - `"Oh, that's it."` queda exento en `DONE_PHRASE_RE` para `Dual-ear` post-unmute.
 * @dataFlow Supabase solo lectura (menú real #6) -> KoreOrderBrain -> asserts estrictos.
 * @notes No llama a Gemini ni escribe en DB. Ejecutar con `npx tsx services/kore-native/tests/v1621-water-policy-547.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState, formatKoreSpokenOrderReadback } from '../../../lib/drive-thru-kore-order'
import { BARE_NO_DRINK_REPLY_RE, DONE_PHRASE_RE } from '../engine/asr-normalizer'
import { KoreOrderBrain } from '../engine/order-brain'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'

dns.setDefaultResultOrder('ipv4first')
const envPath = path.resolve(process.cwd(), '.env.local')
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq <= 0 || line.trim().startsWith('#')) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key]) process.env[key] = value
  }
}

async function main(): Promise<void> {
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(2[1-9]|[3-9]\d)$/)
  assert.equal(DONE_PHRASE_RE.test("Oh, that's it."), true)
  console.log('PASS 1 versión 1.6.21 + "Oh, that\'s it." reconocido')

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  // 2. "Can I get a cup of water?" -> Water Cup (Cortesía) $0.00 (JAMÁS Bottled Water $1.19!)
  brain.resetForNewCar(new Date('2026-12-24T15:28:00-08:00'))
  brain.lang = 'en'
  brain.langLocked = true
  const rCup = await brain.processCustomerTurn('Can I get a cup of water?')
  assert.equal(rCup.usedFastPath, true)
  assert.equal(rCup.order.lines[0].itemGuid, 'courtesy:item:water_cup')
  assert.equal(rCup.order.lines[0].lineTotalCents, 0)
  console.log('PASS 2 "Can I get a cup of water?" -> Water Cup (Cortesía) $0.00')

  // 3. "A complimentary foam cup." (#547 exact ASR!) -> Water Cup (Cortesía) $0.00
  brain.resetForNewCar(new Date('2026-12-24T15:28:00-08:00'))
  brain.lang = 'en'
  brain.langLocked = true
  const rFoam = await brain.processCustomerTurn('A complimentary foam cup.')
  assert.equal(rFoam.usedFastPath, true)
  assert.equal(rFoam.order.lines[0].itemGuid, 'courtesy:item:water_cup')
  assert.equal(rFoam.order.lines[0].lineTotalCents, 0)
  console.log('PASS 3 "A complimentary foam cup." -> Water Cup (Cortesía) $0.00')

  // 4. "un vaso de agua con hielo" -> Water Cup (Cortesía) $0.00 + nota 'Con hielo y agua'
  brain.resetForNewCar(new Date('2026-12-24T15:28:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  const rIceW = await brain.processCustomerTurn('un vaso de agua con hielo')
  assert.equal(rIceW.usedFastPath, true)
  assert.equal(rIceW.order.lines[0].itemGuid, 'courtesy:item:water_cup')
  assert.equal(rIceW.order.lines[0].lineTotalCents, 0)
  assert.match(rIceW.order.lines[0].notes || '', /hielo/i)
  console.log('PASS 4 "un vaso de agua con hielo" -> Water Cup $0.00 + nota Con hielo y agua')

  // 5. "un vaso con hielo" -> Ice Cup (Cortesía) $0.00
  brain.resetForNewCar(new Date('2026-12-24T15:28:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  const rIce = await brain.processCustomerTurn('un vaso con hielo')
  assert.equal(rIce.usedFastPath, true)
  assert.equal(rIce.order.lines[0].itemGuid, 'courtesy:item:ice_cup')
  assert.equal(rIce.order.lines[0].lineTotalCents, 0)
  console.log('PASS 5 "un vaso con hielo" -> Ice Cup (Cortesía) $0.00')

  // 6. "una botellita de agua de cortesía" -> Courtesy Water Bottle (Cortesía) $0.00
  brain.resetForNewCar(new Date('2026-12-24T15:28:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  const rBotFree = await brain.processCustomerTurn('una botellita de agua de cortesía')
  assert.equal(rBotFree.usedFastPath, true)
  assert.equal(rBotFree.order.lines[0].itemGuid, 'courtesy:item:water_bottle')
  assert.equal(rBotFree.order.lines[0].lineTotalCents, 0)
  const spokenEs = formatKoreSpokenOrderReadback(rBotFree.order, { lang: 'es', includeTotal: false }).itemsReadback
  assert.match(spokenEs, /botellita de agua de cortesía/i)
  console.log(`PASS 6 "una botellita de agua de cortesía" -> $0.00 ("${spokenEs}")`)

  // 7. Bottled Water de venta sigue costando $1.19 USD (JAMÁS confundida con botellita de cortesía!)
  const paidRes = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Bottled Water', quantity: 1 },
    { lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['one bottled water'], applyTacoTuesday: true, now: new Date('2026-12-24T15:28:00-08:00') }
  )
  assert.equal(paidRes.result.ok, true)
  assert.equal(paidRes.state.lines[0].name, 'Bottled Water')
  assert.equal(paidRes.state.lines[0].lineTotalCents, 119)
  console.log('PASS 7 Bottled Water de venta permanece en $1.19 USD')

  // 8. #b695a5d5: "Está bien, así." y "Todo es todo." cierran directo tras pregunta de condimentos
  assert.equal(DONE_PHRASE_RE.test('Está bien, así.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('Está bien, así.'), true)
  assert.equal(DONE_PHRASE_RE.test('Todo es todo.'), true)
  brain.resetForNewCar(new Date('2026-12-24T15:06:30-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  const sB6 = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Super Burrito Asada', quantity: 2 },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['dos super burritos de asada'], applyTacoTuesday: true, now: brain.getSessionNow() }
  )
  assert.equal(sB6.result.ok, true)
  brain.order = sB6.state
  await brain.processCustomerTurn('Es todo.')
  const closeB6 = await brain.processCustomerTurn('Está bien, así.')
  assert.equal(closeB6.shouldCloseSession, true, '"Está bien, así." debe confirmar y cerrar la orden')
  assert.equal(closeB6.closeReason, 'order_confirmed')
  console.log('PASS 8 #b695a5d5 "Está bien, así." + "Todo es todo." confirman cierre')

  // 9. #66924f0c: Champurrado ($4.09) -> "Um, the big size, the 96 oz." reemplaza atómicamente por To-Go Box ($27.89)
  brain.resetForNewCar(new Date('2026-12-24T15:58:32-08:00'))
  brain.lang = 'en'
  brain.langLocked = true
  const rCupChamp = await brain.processCustomerTurn('champurrado')
  assert.equal(rCupChamp.order.lines.length, 1)
  assert.equal(rCupChamp.order.lines[0].lineTotalCents, 409)
  const rBoxChamp = await brain.processCustomerTurn('Um, the big size, the 96 oz.')
  assert.equal(rBoxChamp.order.lines.length, 1, 'NO debe dejar vaso + caja duplicados ($31.98)')
  assert.equal(rBoxChamp.order.lines[0].name, 'Champurrado To-Go Box (96oz)')
  assert.equal(rBoxChamp.order.lines[0].lineTotalCents, 2789)
  console.log('PASS 9 #66924f0c Champurrado -> "the big size, the 96 oz." reemplaza a $27.89 sin duplicar')

  // 10. #c64ed7e5: "Una mediana y una small chica." en ES no habla Spanglish ni apila 3 líneas
  brain.resetForNewCar(new Date('2026-12-24T12:36:30-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.pending = { kind: 'drink_size', rawDishName: 'Jamaica', quantity: 1, notes: '', askedAtMs: Date.now() }
  const rMedSmall = await brain.processCustomerTurn('Una mediana y una small chica.')
  assert.equal(rMedSmall.order.lines.length, 0, 'Debe aclarar antes de agregar')
  assert.match(rMedSmall.replyText, /más chica que manejamos es mediana.*dos jamaica medianas/i)
  assert.doesNotMatch(rMedSmall.replyText, /would you like|what would you/i)
  assert.equal(brain.pending?.quantity, 2)
  console.log('PASS 10 #c64ed7e5 "Una mediana y una small chica." aclara en ES sin Spanglish y qty=2')

  // 11. #00d14580: "baby beans to the side" -> Frijol de la Olla (Cortesía) $0.00 en fast-path
  brain.resetForNewCar(new Date('2026-12-24T12:52:00-08:00'))
  brain.lang = 'en'
  brain.langLocked = true
  const s00d = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Super Burrito Asada', quantity: 1 },
    { lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['asada super burrito'], applyTacoTuesday: true, now: brain.getSessionNow() }
  )
  assert.equal(s00d.result.ok, true)
  brain.order = s00d.state
  await brain.processCustomerTurn("No, that's it.")
  const rSideBeans = await brain.processCustomerTurn('baby beans to the side')
  assert.ok(rSideBeans.order.lines.some((l) => l.name === 'Frijol de la Olla (Cortesía)' && l.lineTotalCents === 0))
  assert.doesNotMatch(rSideBeans.replyText, /would you like it on the side/i)
  console.log('PASS 11 #00d14580 "baby beans to the side" -> Frijol de la Olla (Cortesía) $0.00')

  console.log('ALL_V1621_TESTS_PASSED=11/11')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
