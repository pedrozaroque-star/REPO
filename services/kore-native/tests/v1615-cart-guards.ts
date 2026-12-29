/**
 * @module services/kore-native/tests/v1615-cart-guards
 * @description Regresión completa v1.6.15 del carrito, ASR, repartidor y readback nativo
 *   con el menú real de Los Ángeles (Central y Washington).
 * @businessRules
 * - Nunca cancelar por una transcripción ambigua ni duplicar un platillo al quitar crema.
 * - "frijoles extra" -> Frijol de la Olla (Cortesía) ($0.00); pedido pagado explícito ("side of beans" / "orden de frijoles") -> Beans ($2.49).
 * - Nombres hablados naturales sin "(Cortesía)" ni "Beans" en español/inglés.
 * @dataFlow Supabase solo lectura -> KoreOrderBrain -> applyKoreTool / processCustomerTurn / helpers puros -> assert.
 * @notes No llama a Gemini ni escribe en DB. Ejecutar con `npx tsx services/kore-native/tests/v1615-cart-guards.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState, normalizeKoreText } from '../../../lib/drive-thru-kore-order'
import { shouldBlockUnconfirmedCancelOrder } from '../../../lib/kore-shared-speech'
import { DONE_PHRASE_RE, extractDriverOrderFromText } from '../engine/asr-normalizer'
import { KoreOrderBrain } from '../engine/order-brain'
import { computeAdaptiveSilenceFlushMs } from '../engine/transcriber'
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(1[5-9]|[2-9]\d)$/)

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere el menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()
  assert.ok(brain.menu.length > 0, 'Menú real vacío')

  const seed = (items: Array<{ name: string; qty?: number }>, lang: 'es' | 'en') => {
    brain.resetForNewCar(new Date('2026-12-23T23:30:00-08:00'))
    brain.lang = lang
    let state = createKoreOrderState()
    for (const item of items) {
      const added = applyKoreTool(
        state,
        brain.menu,
        'add_item',
        { item_name: item.name, quantity: item.qty ?? 1 },
        { lang, taxRatePct: brain.taxRatePct, sessionCustomerTurns: [item.name], applyTacoTuesday: true, now: brain.getSessionNow() }
      )
      assert.equal(added.result.ok, true, `No se pudo sembrar ${item.name}`)
      state = added.state
    }
    brain.order = state
  }

  // 1. Cancelación ambigua bloqueada
  assert.equal(shouldBlockUnconfirmedCancelOrder('Yes, all over.', 'customer_cancelled'), true)
  assert.equal(shouldBlockUnconfirmedCancelOrder('Cancel my whole order.', 'customer_cancelled'), false)
  console.log('PASS 1 cancelación ambigua bloqueada')

  // 2. "No sour cream in the Super Burrito, please." actualiza línea existente sin duplicar
  seed([{ name: 'Super Burrito Asada' }], 'en')
  const noCream = await brain.processCustomerTurn('No sour cream in the Super Burrito, please.')
  assert.equal(noCream.order.lines.length, 1)
  assert.ok(noCream.order.lines[0].modifiers.some((m) => normalizeKoreText(m.name) === 'no sour cream'))
  assert.equal(noCream.shouldCloseSession, false)
  console.log('PASS 2 sin crema con "please" actualiza línea existente')

  // 3. qty === 2 pregunta alcance antes de modificar
  seed([{ name: 'Super Burrito Asada', qty: 2 }], 'en')
  const noCreamQty2 = await brain.processCustomerTurn('No sour cream in the Super Burrito')
  assert.match(noCreamQty2.replyText, /all 2, or just one/i)
  assert.equal(noCreamQty2.order.lines.length, 1)
  console.log('PASS 3 sin crema qty=2 pide alcance')

  // 4. v1.6.43: "Es todo" cierra directo (sin oferta proactiva de condimentos); petición explícita "salsa" -> pide color -> "extra salsa verde" -> SKU cortesía
  seed([{ name: 'Taco Asada', qty: 2 }], 'es')
  const closing = await brain.processCustomerTurn('Es todo')
  assert.equal(closing.shouldCloseSession, true)
  assert.doesNotMatch(closing.replyText, /condimentos.*extra/i)
  seed([{ name: 'Taco Asada', qty: 2 }], 'es')
  const salsa = await brain.processCustomerTurn('salsa')
  assert.match(salsa.replyText, /salsa verde o roja/i)
  assert.equal(salsa.order.lines.length, 1)
  const green = await brain.processCustomerTurn('extra salsa verde')
  assert.ok(green.order.lines.some((l) => l.name === 'Salsa Verde (Cortesía)' && /EXTRA/.test(l.notes || '')))
  assert.doesNotMatch(green.replyText, /cortes[ií]a/i)
  assert.match(green.replyText, /salsa verde/i)
  assert.equal(green.shouldCloseSession, false)
  console.log('PASS 4 extra salsa verde aparte con nombre natural')

  // 5. v1.6.43: "That's all" cierra directo; petición explícita de jalapeño asado extra -> Cebolla Asada (Cortesía) + habla natural
  seed([{ name: 'Super Burrito Asada', qty: 2 }], 'en')
  const closingEn = await brain.processCustomerTurn("That's all")
  assert.equal(closingEn.shouldCloseSession, true)
  assert.doesNotMatch(closingEn.replyText, /condiments.*extra/i)
  seed([{ name: 'Super Burrito Asada', qty: 2 }], 'en')
  const jalapeno = await brain.processCustomerTurn('extra grilled jalapeño on the side')
  assert.ok(jalapeno.order.lines.some((l) => l.name === 'Cebolla Asada (Cortesía)' && /EXTRA/.test(l.notes || '')))
  assert.doesNotMatch(jalapeno.replyText, /cortes[ií]a/i)
  assert.match(jalapeno.replyText, /grilled jalape/i)
  console.log('PASS 5 jalapeño asado aparte con nombre natural')

  // 6. "Frijoles extra y cebolla asada" -> Frijol de la Olla (Cortesía) $0.00 (NO Beans $2.49)
  seed([{ name: 'Taco Asada', qty: 2 }], 'es')
  const beans = await brain.processCustomerTurn('Frijoles extra y cebolla asada')
  const beanLine = beans.order.lines.find((l) => l.name === 'Frijol de la Olla (Cortesía)')
  assert.ok(beanLine, 'Debe agregar Frijol de la Olla (Cortesía)')
  assert.equal(beanLine.unitPrice, 0)
  assert.ok(!beans.order.lines.some((l) => l.name === 'Beans'), 'No debe cobrar Beans ($2.49) en frijoles extra')
  assert.ok(beans.order.lines.some((l) => l.name === 'Cebolla Asada (Cortesía)' && /EXTRA/.test(l.notes || '')))
  assert.doesNotMatch(beans.replyText, /cortes[ií]a|beans/i)
  assert.match(beans.replyText, /frijoles de la olla.*cebolla asada/i)
  console.log('PASS 6 frijoles extra = Frijol de la Olla (Cortesía) $0.00 + nombre natural')

  // 7. Pedido pagado explícito ("side of beans") -> Beans ($2.49)
  seed([{ name: 'Taco Asada', qty: 2 }], 'en')
  const paidBeans = await brain.processCustomerTurn('side of beans')
  assert.ok(paidBeans.order.lines.some((l) => l.name === 'Beans' && l.unitPrice > 0))
  console.log('PASS 7 side of beans explícito cobra Beans')

  // 8. Extras compuestos (limones + cebolla y cilantro)
  seed([{ name: 'Taco Asada', qty: 2 }], 'es')
  const comboExtras = await brain.processCustomerTurn('limones y cebolla y cilantro')
  assert.ok(comboExtras.order.lines.some((l) => l.name === 'Limes (Cortesía)'))
  assert.ok(comboExtras.order.lines.some((l) => l.name === 'Onions & Cilantro (Cortesía)'))
  assert.doesNotMatch(comboExtras.replyText, /cortes[ií]a/i)
  console.log('PASS 8 extras compuestos limones + cebolla y cilantro')

  // 9. Nombres compuestos de repartidor ("Joe and Alex", "Katia y Angie")
  assert.deepEqual(extractDriverOrderFromText("It's for Joe and Alex.", true), { customer_name: 'Joe and Alex' })
  assert.deepEqual(extractDriverOrderFromText('Para Katia y Angie.', true), { customer_name: 'Katia y Angie' })
  console.log('PASS 9 nombres compuestos de repartidor intactos')

  // 10. repeat_order 0 ms lee TODAS las líneas (#dfe17c46)
  seed([
    { name: 'Super Quesadilla Asada', qty: 1 },
    { name: 'Flan', qty: 2 },
    { name: 'Medium Horchata', qty: 1 },
  ], 'en')
  const rep = await brain.processCustomerTurn('Can you repeat my order?')
  assert.match(rep.replyText, /quesadilla/i)
  assert.match(rep.replyText, /flan/i)
  assert.match(rep.replyText, /horchata/i)
  assert.ok(rep.toolsExecuted.includes('fast_path:repeat_order'))
  console.log('PASS 10 repeat_order lee todas las líneas en 0 ms')

  // 11. "Indiana" -> Medium SOLO dentro de pending.kind === 'drink_size' (#6baa437d)
  seed([], 'es')
  brain.pending = { kind: 'drink_size', rawDishName: 'Horchata', qty: 1, notes: '', askedAtMs: Date.now() }
  const indiana = await brain.processCustomerTurn('Indiana')
  assert.ok(indiana.order.lines.some((l) => /Medium Horchata/i.test(l.name)), 'Indiana dentro de drink_size debe resolver a Medium')
  console.log('PASS 11 Indiana -> mediana dentro de drink_size')

  // 12. DONE_PHRASE_RE ampliado
  for (const phrase of [
    'Será todo.',
    'Solo eso.',
    'Ya solo eso, gracias.',
    'That should be all.',
    'That should be it.',
    "That's going to be everything.",
    'That is all.',
  ]) {
    assert.equal(DONE_PHRASE_RE.test(phrase), true, `DONE_PHRASE_RE debe reconocer: ${phrase}`)
  }
  console.log('PASS 12 DONE_PHRASE_RE ampliado')

  // 13. DANGLING_FINAL_COALESCE_MS / adaptive floor restaurado a 1550 ms
  assert.equal(computeAdaptiveSilenceFlushMs('Can I get a'), 1550)
  assert.equal(computeAdaptiveSilenceFlushMs('That would be it'), 650)
  console.log('PASS 13 coalesce dangling=1550 ms / short=650 ms')

  console.log('ALL_V1615_TESTS_PASSED=13/13')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
