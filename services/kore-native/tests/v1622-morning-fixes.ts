/**
 * @module services/kore-native/tests/v1622-morning-fixes
 * @description Pruebas reales v1.6.22 para los 6 fallos de campo detectados el 26 dic. 2026 (`#6 LA Central`):
 *   - `#382e37e8`: `Huevos Rancheros` jamás entra en bucle de `"¿Con tortillas de maíz o de harina?"` (`pending='egg_style'`).
 *   - `#ab7b2e23`: `"Dos, por favor."` tras `1x Champurrado To-Go Box (96oz)` actualiza a `qty=2` (`$55.78`).
 *   - `#ae29deb2`: `"Actually, sorry, can I change it to breakfast burrito?"` -> `"huevos con asada"` reemplaza `Burrito Asada` (`$9.19`).
 *   - `#9f274dbe`: `"Hello."` con carrito activo resume el pedido y bloquea duplicar `Burrito Cabeza` al repetirlo.
 *   - `#c52fa15a`: `"solo eso"` en carrito vacío responde en español (`lang='es'`).
 *   - `#3bf88727`: `update_item` con `modifiers: []` vacío NO borra `No Rice / No Beans` previos (inspección de código).
 * @dataFlow Supabase solo lectura (menú real #6) -> KoreOrderBrain -> asserts estrictos.
 * @notes No llama a Gemini ni escribe en DB. Ejecutar con `npx tsx services/kore-native/tests/v1622-morning-fixes.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(2[2-9]|[3-9]\d)$/)
  console.log('PASS 1 versión 1.6.22')

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  // 2. #382e37e8: pending='tortilla' en Huevos Rancheros -> "de maíz" pasa a 'egg_style' (JAMÁS repite tortillas!) -> "bien cocinados" agrega 2x Huevos Rancheros [Corn Tortilla, Well Done]
  brain.resetForNewCar(new Date('2026-12-26T09:20:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.pending = {
    kind: 'tortilla',
    rawDishName: 'Huevos Rancheros',
    quantity: 2,
    modifiers: [],
    askedAtMs: Date.now(),
  }
  const rCorn = await brain.processCustomerTurn('de maíz')
  assert.equal(brain.pending?.kind, 'egg_style', 'Debe avanzar a egg_style, no repetir tortilla')
  assert.match(rCorn.replyText, /c[oó]mo prefiere sus huevos/i)
  const rEgg = await brain.processCustomerTurn('bien cocinados')
  assert.equal(rEgg.order.lines.length, 1)
  assert.equal(rEgg.order.lines[0].name, 'Huevos Rancheros')
  assert.equal(rEgg.order.lines[0].quantity, 2)
  assert.ok(rEgg.order.lines[0].modifiers.some((m) => /corn tortilla/i.test(m.name)))
  assert.ok(rEgg.order.lines[0].modifiers.some((m) => /well done/i.test(m.name)))
  assert.equal(rEgg.order.lines[0].lineTotalCents, 2118)
  console.log('PASS 2 #382e37e8 Huevos Rancheros tortilla -> egg_style -> 2x [Corn Tortilla, Well Done] $21.18')

  // 3. #ab7b2e23: "Dos, por favor." tras 1x Champurrado To-Go Box (96oz) -> 2x ($55.78)
  brain.resetForNewCar(new Date('2026-12-26T10:00:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  const sBox = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Champurrado To-Go Box (96oz)', quantity: 1 },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['una olla de champurrado'], applyTacoTuesday: true, now: brain.getSessionNow() }
  )
  assert.equal(sBox.result.ok, true)
  brain.order = sBox.state
  const rDos = await brain.processCustomerTurn('Dos, por favor.')
  assert.equal(rDos.usedFastPath, true)
  assert.equal(rDos.order.lines.length, 1)
  assert.equal(rDos.order.lines[0].quantity, 2)
  assert.equal(rDos.order.lines[0].lineTotalCents, 5578)
  console.log('PASS 3 #ab7b2e23 "Dos, por favor." actualiza Champurrado To-Go Box a qty=2 ($55.78)')

  // 4. #ae29deb2: "Actually, sorry, can I change it to breakfast burrito?" -> "huevos con asada" reemplaza L1 sin duplicar
  brain.resetForNewCar(new Date('2026-12-26T08:21:30-08:00'))
  brain.lang = 'en'
  brain.langLocked = true
  const sBur = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Burrito Asada', quantity: 1 },
    { lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['regular asada burrito'], applyTacoTuesday: true, now: brain.getSessionNow() }
  )
  assert.equal(sBur.result.ok, true)
  brain.order = sBur.state
  const rAskBrk = await brain.processCustomerTurn('Actually, sorry, can I change it to breakfast burrito?')
  assert.equal(brain.pending?.kind, 'breakfast_burrito')
  assert.equal(brain.pending?.lineId, 'L1')
  assert.match(rAskBrk.replyText, /which breakfast burrito/i)
  const rBrkSwap = await brain.processCustomerTurn('huevos con asada')
  assert.equal(rBrkSwap.order.lines.length, 1, 'NO debe dejar Burrito Asada + Burrito Huevos con Asada duplicados')
  assert.equal(rBrkSwap.order.lines[0].name, 'Burrito Huevos con Asada')
  assert.equal(rBrkSwap.order.lines[0].lineTotalCents, 919)
  console.log('PASS 4 #ae29deb2 cambio a breakfast burrito reemplaza Burrito Asada ($9.19)')

  // 5. #9f274dbe: "Hello." con carrito activo resume el pedido y bloquea duplicar Burrito Cabeza al repetirlo
  brain.resetForNewCar(new Date('2026-12-26T09:06:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  const sCab = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Burrito Cabeza', quantity: 1 },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['burrito regular de cabeza'], applyTacoTuesday: true, now: brain.getSessionNow() }
  )
  assert.equal(sCab.result.ok, true)
  brain.order = sCab.state
  ;(brain as unknown as { sessionMeatTierByFamily: Map<string, string> }).sessionMeatTierByFamily.set('burrito', 'regular')
  const rHello = await brain.processCustomerTurn('Hello.')
  assert.match(rHello.replyText, /ya tengo anotado.*burrito regular de cabeza/i)
  const rDup = await brain.processCustomerTurn('burrito de cabeza')
  assert.equal(rDup.order.lines.length, 1, 'NO debe duplicar Burrito Cabeza tras Hello reassurance')
  assert.match(rDup.replyText, /ya tengo anotado.*otro igual/i)
  console.log('PASS 5 #9f274dbe "Hello." resume carrito y bloquea repetir Burrito Cabeza')

  // 6. #c52fa15a: "solo eso" en carrito vacío pregunta delivery vs pedido nuevo en español
  brain.resetForNewCar(new Date('2026-12-26T08:59:20-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  const rEmpty = await brain.processCustomerTurn('solo eso')
  assert.equal(rEmpty.usedFastPath, true)
  assert.match(rEmpty.replyText, /orden de delivery o desea hacer un pedido nuevo/i)
  console.log('PASS 6 #c52fa15a "solo eso" en carrito vacío responde en español')

  // 7. #3bf88727: código en order-brain.ts elimina args.modifiers incluso cuando viene vacío []
  const brainSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/order-brain.ts'), 'utf8')
  assert.match(brainSrc, /if \(Array\.isArray\(args\.modifiers\) && !explicitReplaceAllMods\)[\s\S]{0,200}delete args\.modifiers/)
  console.log('PASS 7 #3bf88727 guardia anti-wipe de modifiers: [] presente en order-brain.ts')

  console.log('ALL_V1622_TESTS_PASSED=7/7')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
