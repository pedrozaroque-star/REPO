/**
 * @module services/kore-native/tests/v1617-phantom-and-courtesy
 * @description Pruebas reales v1.6.17 para los hallazgos P0 de la auditoría en vivo de Torre 1 (`#6 LA Central`):
 *   - Carro #3 (`a10f2696`): `"cuatro"` suelto jamás clona `4x Taco Pastor` (`+$9.16`).
 *   - Carro #3 (`a10f2696`): `"frijol y salsa verde"` a media orden agrega `Frijol de la Olla (Cortesía)` (`$0.00`) + `Salsa Verde (Cortesía)` (`$0.00`) de forma honesta.
 *   - Carro #2 (`422593f2`): `"Solamente, eso está bien."` cierra por fast-path `0 ms`.
 * @dataFlow Supabase solo lectura (menú real #6) -> KoreOrderBrain -> asserts estrictos.
 * @notes No llama a Gemini ni escribe en DB. Ejecutar con `npx tsx services/kore-native/tests/v1617-phantom-and-courtesy.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
import { BARE_NUMBER_ONLY_RE, DONE_PHRASE_RE } from '../engine/asr-normalizer'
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(1[7-9]|[2-9]\d)$/)
  assert.equal(BARE_NUMBER_ONLY_RE.test('cuatro'), true)
  assert.equal(BARE_NUMBER_ONLY_RE.test('dos tacos'), false)
  assert.equal(DONE_PHRASE_RE.test('Solamente, eso está bien.'), true)
  assert.equal(DONE_PHRASE_RE.test('Solo eso, está bien.'), true)
  console.log('PASS 1 versión 1.6.17 + regex BARE_NUMBER_ONLY_RE y DONE_PHRASE_RE')

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  const seed = (items: Array<{ name: string; qty: number }>, lang: 'es' | 'en') => {
    brain.resetForNewCar(new Date('2026-12-24T09:35:00-08:00'))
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

  // 2. Carro #3: "cuatro" suelto sin pending NO agrega 4x Taco Pastor (+$9.16)!
  seed([
    { name: 'Taco Asada', qty: 4 },
    { name: 'Champurrado', qty: 2 },
    { name: 'Taco Pastor', qty: 2 },
  ], 'es')
  brain.history.push({ id: 'k1', role: 'kore', text: 'Muy bien, 2 tacos al pastor. ¿Algo más?', final: true, at: new Date().toISOString() })
  const phantom = await brain.processCustomerTurn('cuatro')
  assert.equal(phantom.usedFastPath, true)
  assert.equal(phantom.order.lines.length, 3, 'No debe clonar una cuarta línea Taco Pastor')
  assert.equal(phantom.order.lines.reduce((a, l) => a + l.lineTotalCents, 0), 2192, 'Subtotal debe permanecer $21.92')
  assert.match(phantom.replyText, /cuatro de qu[eé] platillo/i)
  console.log('PASS 2 "cuatro" suelto bloqueado en 0 ms (carrito intacto $21.92)')

  // 3. Carro #3: "frijol y salsa verde" a media orden agrega Frijol de la Olla (Cortesía) $0.00 + Salsa Verde (Cortesía) $0.00!
  seed([{ name: 'Taco Pastor', qty: 2 }], 'es')
  brain.history.push({ id: 'k2', role: 'kore', text: 'Muy bien, 2 tacos al pastor. ¿Algo más?', final: true, at: new Date().toISOString() })
  const midCourtesy = await brain.processCustomerTurn('frijol y salsa verde')
  assert.equal(midCourtesy.usedFastPath, true)
  const frijolLine = midCourtesy.order.lines.find((l) => l.name === 'Frijol de la Olla (Cortesía)')
  const salsaLine = midCourtesy.order.lines.find((l) => l.name === 'Salsa Verde (Cortesía)')
  assert.ok(frijolLine && frijolLine.unitPrice === 0, 'Debe agregar Frijol de la Olla (Cortesía) $0.00')
  assert.ok(salsaLine && salsaLine.unitPrice === 0, 'Debe agregar Salsa Verde (Cortesía) $0.00')
  assert.doesNotMatch(midCourtesy.replyText, /cortes[ií]a/i)
  assert.match(midCourtesy.replyText, /frijoles de la olla.*salsa verde/i)
  console.log('PASS 3 "frijol y salsa verde" a media orden agrega cortesías $0.00 con habla natural')

  // 4. Número suelto SÍ pasa si Kore preguntó cantidad ("¿Cuántas cremas...?")
  seed([{ name: 'Café de olla', qty: 1 }], 'es')
  brain.history.push({ id: 'k3', role: 'kore', text: '¿Cuántas cremas y sobres de azúcar va a querer?', final: true, at: new Date().toISOString() })
  const bareAfterCount = await brain.processCustomerTurn('dos')
  assert.ok(!bareAfterCount.toolsExecuted.some((t) => t.startsWith('guard:bare_number_needs_item')), 'No debe bloquear número cuando Kore preguntó cantidad')
  console.log('PASS 4 número suelto NO se bloquea cuando Kore preguntó cantidad')

  // 5. "Solamente, eso está bien." cierra por fast-path (Carro #2)
  seed([{ name: 'Champurrado', qty: 2 }], 'es')
  const close2 = await brain.processCustomerTurn('Solamente, eso está bien.')
  assert.equal(close2.usedFastPath, true)
  assert.equal(close2.shouldCloseSession, true)
  console.log('PASS 5 "Solamente, eso está bien." cierra por fast-path')

  // 6. Cláusula mixta "2 tacos de asada y salsa verde" NO es secuestrada por el parser de cortesías
  seed([{ name: 'Champurrado', qty: 1 }], 'es')
  const mixed = await brain.processCustomerTurn('2 tacos de asada y salsa verde')
  assert.ok(!mixed.toolsExecuted.some((t) => t.startsWith('extra:added')), 'No debe tratar platillos pagados como cortesía')
  console.log('PASS 6 cláusula mixta con platillo NO se secuestra')

  console.log('ALL_V1617_TESTS_PASSED=6/6')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
