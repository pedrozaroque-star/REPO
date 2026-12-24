/**
 * @module services/kore-native/tests/v1618-live-fixes
 * @description Pruebas reales v1.6.18 para los hallazgos del análisis de las 11:30 AM PT (`#6 LA Central`):
 *   - `#634fcd2c`: `"No, eso es todo, gracias."` reconocido como cierre legítimo (exento del filtro `words >= 4` en Dual-ear).
 *   - `#4d615bd0`: `"inside the frijoles"` / `"un side de frijoles"` -> `Frijol de la Olla (Cortesía)` `$0.00` (cero nota `"Inside"`).
 *   - `#687d44cc`: `"vana"` tras pedir carne de Torta -> `Torta Cubana` (`$9.69`).
 *   - `#3cc5bbc9` / `#634fcd2c`: `"10 tacos de cabeza con una tortilla"` y `"cuatro tacos de cabeza, una sola tortilla"` NO cobran `Tortilla de Maiz` (`$1.59`).
 * @dataFlow Supabase solo lectura (menú real #6) -> KoreOrderBrain -> asserts estrictos.
 * @notes No llama a Gemini ni escribe en DB. Ejecutar con `npx tsx services/kore-native/tests/v1618-live-fixes.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
import { BARE_NO_DRINK_REPLY_RE, DONE_PHRASE_RE, THANKS_ONLY_RE } from '../engine/asr-normalizer'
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(1[89]|[2-9]\d)$/)
  const phrase = 'No, eso es todo, gracias.'
  const exempt = DONE_PHRASE_RE.test(phrase) || THANKS_ONLY_RE.test(phrase) || BARE_NO_DRINK_REPLY_RE.test(phrase)
  assert.equal(exempt, true, `"${phrase}" debe quedar exenta en Dual-ear`)
  console.log('PASS 1 versión 1.6.18 + cierre Dual-ear exento')

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  const seed = (items: Array<{ name: string; qty: number }>, lang: 'es' | 'en') => {
    brain.resetForNewCar(new Date('2026-12-24T10:30:00-08:00'))
    brain.lang = lang
    let state = createKoreOrderState()
    for (const item of items) {
      const res = applyKoreTool(
        state,
        brain.menu,
        'add_item',
        { item_name: item.name, quantity: item.qty },
        { lang, taxRatePct: brain.taxRatePct, sessionCustomerTurns: [item.name], applyTacoTuesday: true, now: brain.getSessionNow() }
      )
      assert.equal(res.result.ok, true, `No se pudo sembrar ${item.name}`)
      state = res.state
    }
    brain.order = state
  }

  // 2. "inside the frijoles" y "un side de frijoles" -> Frijol de la Olla (Cortesía) $0.00 sin tocar la quesadilla
  seed([{ name: 'Quesadilla Queso', qty: 1 }, { name: 'Champurrado', qty: 3 }], 'es')
  const insideBeans = await brain.processCustomerTurn('inside the frijoles')
  assert.equal(insideBeans.usedFastPath, true)
  assert.ok(insideBeans.order.lines.some((l) => l.name === 'Frijol de la Olla (Cortesía)' && l.unitPrice === 0))
  assert.ok(!/inside/i.test(insideBeans.order.lines[0].notes || ''), 'Jamás poner nota Inside en Quesadilla')
  assert.doesNotMatch(insideBeans.replyText, /inside/i)
  console.log('PASS 2 "inside the frijoles" -> Frijol de la Olla (Cortesía) $0.00 sin nota Inside')

  seed([{ name: 'Quesadilla Queso', qty: 1 }], 'es')
  const sideFrijoles = await brain.processCustomerTurn('un side de frijoles')
  assert.ok(sideFrijoles.order.lines.some((l) => l.name === 'Frijol de la Olla (Cortesía)' && l.unitPrice === 0))
  console.log('PASS 3 "un side de frijoles" -> Frijol de la Olla (Cortesía) $0.00')

  // 4. "vana" en pending de carne para Torta -> Torta Cubana!
  seed([], 'es')
  brain.pending = { kind: 'meat', rawDishName: 'Torta', quantity: 1, modifiers: [], notes: '', askedAtMs: Date.now() }
  const cubana = await brain.processCustomerTurn('vana')
  assert.ok(cubana.order.lines.some((l) => l.name === 'Torta Cubana' && l.unitPrice === 9.69))
  console.log('PASS 4 "vana" -> Torta Cubana ($9.69)')

  // 5. "10 tacos de cabeza con una tortilla" -> 10x Taco Cabeza con nota, SIN Tortilla de Maiz ($1.59)!
  seed([], 'es')
  const tacos10 = await brain.processCustomerTurn('10 tacos de cabeza con una tortilla')
  assert.equal(tacos10.usedFastPath, true)
  assert.equal(tacos10.order.lines.length, 1, 'No debe agregar Tortilla de Maiz aparte')
  assert.equal(tacos10.order.lines[0].name, 'Taco Cabeza')
  assert.equal(tacos10.order.lines[0].quantity, 10)
  assert.match(tacos10.order.lines[0].notes || '', /una sola tortilla/i)
  console.log('PASS 5 "10 tacos de cabeza con una tortilla" sin cobro extra $1.59')

  // 6. "cuatro tacos de cabeza, una sola tortilla" -> 4x Taco Cabeza con nota, $9.16!
  seed([], 'es')
  const tacos4 = await brain.processCustomerTurn('cuatro tacos de cabeza, una sola tortilla')
  assert.equal(tacos4.usedFastPath, true)
  assert.equal(tacos4.order.lines.length, 1)
  assert.equal(tacos4.order.lines[0].lineTotalCents, 916)
  assert.match(tacos4.order.lines[0].notes || '', /una sola tortilla/i)
  console.log('PASS 6 "cuatro tacos de cabeza, una sola tortilla" = $9.16 exacto')

  console.log('ALL_V1618_TESTS_PASSED=6/6')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
