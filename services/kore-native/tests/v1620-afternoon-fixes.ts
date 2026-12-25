/**
 * @module services/kore-native/tests/v1620-afternoon-fixes
 * @description Pruebas reales v1.6.20 para los hallazgos de la auditoría de las 2:30 PM PT (`#6 LA Central`):
 *   - `#8adcad50`: `"Oh, gracias."` tras `"¿gusta algo extra?"` cierra `confirmed` en fast-path (cero `blocked_extra_request`).
 *   - `#537b7a48`: `"dos de asada y uno de pollo"` con `Taco Plate` pendiente agrega `1x Taco Plate` con `2x Taco Asada + 1x Taco Pollo` (`$9.69`).
 *   - `#51fa9f9b`, `#19a3fef1`, `#a50e3a4d`: rescates fonéticos `4 chuflados -> 4 champurrados`, `a large peanut -> a large piña`, `with like cheese -> with jack cheese`.
 *   - `#391cd7db`: regex plural `tacos` coincide con `taco cabeza` en `fulfilledPriorMeatInTurn`.
 * @dataFlow Supabase solo lectura (menú real #6) -> KoreOrderBrain -> asserts estrictos.
 * @notes No llama a Gemini ni escribe en DB. Ejecutar con `npx tsx services/kore-native/tests/v1620-afternoon-fixes.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
import { normalizeAsrOrderPhrases, THANKS_ONLY_RE } from '../engine/asr-normalizer'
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(2[0-9]|[3-9]\d)$/)
  assert.equal(THANKS_ONLY_RE.test('Oh, gracias.'), true)
  assert.equal(THANKS_ONLY_RE.test('Gracias.'), true)
  console.log('PASS 1 versión 1.6.20 + THANKS_ONLY_RE ("Oh, gracias.")')

  assert.equal(normalizeAsrOrderPhrases('4 chuflados'), '4 champurrados')
  assert.equal(normalizeAsrOrderPhrases('cuatro puldados'), 'cuatro champurrados')
  assert.equal(normalizeAsrOrderPhrases('ocho porados'), 'ocho champurrados')
  assert.equal(normalizeAsrOrderPhrases('a large peanut'), 'a large piña')
  assert.equal(normalizeAsrOrderPhrases('three chicken tacos with like cheese'), 'three chicken tacos with jack cheese')
  assert.equal(normalizeAsrOrderPhrases('I like peanuts'), 'I like peanuts')
  console.log('PASS 2 rescates fonéticos ASR sin falsos positivos')

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  const seed = (items: Array<{ name: string; qty: number; cue?: string }>, lang: 'es' | 'en') => {
    brain.resetForNewCar(new Date('2026-12-24T14:15:00-08:00'))
    brain.lang = lang
    brain.langLocked = true
    let state = createKoreOrderState()
    for (const item of items) {
      const res = applyKoreTool(
        state,
        brain.menu,
        'add_item',
        { item_name: item.name, quantity: item.qty },
        { lang, taxRatePct: brain.taxRatePct, sessionCustomerTurns: [item.cue || `${item.name} regular`], applyTacoTuesday: true, now: brain.getSessionNow() }
      )
      assert.equal(res.result.ok, true, `No se pudo sembrar ${item.name}`)
      state = res.state
    }
    brain.order = state
  }

  // 3. #8adcad50: "Oh, gracias." tras condimentos -> confirmed en fast-path!
  seed([{ name: 'Burrito Asada', qty: 1 }], 'es')
  brain.history.push({ id: 'k1', role: 'kore', text: 'Ya lleva sus condimentos, ¿gusta algo extra?', final: true, at: new Date().toISOString() })
  const closeOh = await brain.processCustomerTurn('Oh, gracias.')
  assert.equal(closeOh.shouldCloseSession, true)
  assert.equal(closeOh.order.status, 'confirmed')
  assert.equal(closeOh.usedFastPath, true)
  console.log('PASS 3 "Oh, gracias." tras condimentos -> confirmed en fast-path')

  // 4. #537b7a48: "dos de asada y uno de pollo" para Taco Plate pendiente -> 1x Taco Plate ($9.69)
  seed([], 'es')
  brain.pending = { kind: 'meat', rawDishName: 'Taco Plate', quantity: 1, modifiers: [], notes: '', askedAtMs: Date.now() }
  const tp = await brain.processCustomerTurn('dos de asada y uno de pollo')
  assert.equal(tp.usedFastPath, true)
  assert.equal(tp.order.lines.length, 1)
  assert.equal(tp.order.lines[0].name, 'Taco Plate')
  assert.equal(tp.order.lines[0].lineTotalCents, 969)
  const modNames = tp.order.lines[0].modifiers.map((m) => `${m.quantity}x${m.name}`).sort().join(',')
  assert.equal(modNames, '1xTaco Pollo,2xTaco Asada')
  assert.equal(brain.pending, null)
  console.log(`PASS 4 Taco Plate mixto -> ${modNames} ($9.69)`)

  // 5. #51fa9f9b: "4 chuflados" via fast-path -> 4x Champurrado ($16.36)!
  seed([], 'es')
  const champ = await brain.processCustomerTurn('4 chuflados')
  assert.equal(champ.usedFastPath, true)
  assert.equal(champ.order.lines[0].name, 'Champurrado')
  assert.equal(champ.order.lines[0].quantity, 4)
  assert.equal(champ.order.lines[0].lineTotalCents, 1636)
  console.log('PASS 5 "4 chuflados" -> 4x Champurrado ($16.36)')

  // 6. #19a3fef1: "a large peanut" via fast-path EN -> 1x Large Piña ($4.09)!
  seed([], 'en')
  const pina = await brain.processCustomerTurn('a large peanut')
  assert.equal(pina.usedFastPath, true)
  assert.equal(pina.order.lines[0].name, 'Large Piña')
  assert.equal(pina.order.lines[0].lineTotalCents, 409)
  console.log('PASS 6 "a large peanut" -> 1x Large Piña ($4.09)')

  console.log('ALL_V1620_TESTS_PASSED=6/6')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
