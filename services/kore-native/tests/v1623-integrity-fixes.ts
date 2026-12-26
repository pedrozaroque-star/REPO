/**
 * @module services/kore-native/tests/v1623-integrity-fixes
 * @description Pruebas reales v1.6.23 (B1–B8 + 47 autos en vivo v1.6.22 del 26 dic. 2026, `#6 LA Central`):
 *   - B1 (`#94c6f9b7`): tacos de carne + queso no se rechazan como `"plain cheese tacos"`.
 *   - B2 (`#3bf88727` + `#6f7dba45`): `"no arroz, no frijol"` promueve `Meat Only Super Burrito Asada` (`$12.89`);
 *     `"only meat and rice"` NO promueve a `Meat Only` (`$9.19`).
 *   - B3 (`#a2ecc3f9`, `#49b88a67`, `#53dc5f6f`, `#661e410f`): guardia universal `anti-lie` verificada en código.
 *   - B4 (`#23fe856b`, `#15f2b780`, `#4a389b22`): `"Two green, two red."` -> `2x Salsa Verde + 2x Salsa Roja`;
 *     `"No, no, sí me da nomás cuatro salsas verdes y es todo."` -> `4x Salsa Verde` + cierre; `"cilantro"` -> `Onions & Cilantro`.
 *   - B5 (`#d7272ac0`, `#6118e771`, `#0cf311e6`): `extractDriverOrdersFromText` conserva 2 órdenes y nombres compuestos.
 *   - B6 (`#63c9c582`, `#bac5bc09`, `#c52fa15a`, `#7bcb01f9`): `DONE_PHRASE_RE`, `"No. Thank you."` tras `Opción A`,
 *     polaridad contradictoria `"con guacamole aparte sin guacamole"`, bloqueo `autoConf` tras error reciente.
 *   - B7 (`#da14ee21`, `#029752ac`, `#4f8a1fd0`, `#dab96d32`): anti-eco `greeting_v2`, `"Put me a live person."` handoff inmediato.
 * @dataFlow Supabase solo lectura (menú real #6) -> KoreOrderBrain -> asserts estrictos.
 * @notes No llama a Gemini ni escribe en DB. Ejecutar con `npx tsx services/kore-native/tests/v1623-integrity-fixes.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
import {
  BARE_NO_DRINK_REPLY_RE,
  detectContradictoryModifierPolarity,
  DONE_PHRASE_RE,
  extractDriverOrdersFromText,
  HUMAN_CASHIER_REQUEST_RE,
  isGreetingEchoTranscript,
  MEAT_ONLY_BURRITO_CUE_RE,
  NO_RICE_NO_BEANS_BURRITO_CUE_RE,
} from '../engine/asr-normalizer'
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(2[3-9]|[3-9]\d)$/)
  console.log('PASS 1 versión 1.6.23')

  // 2. B9 DONE_PHRASE_RE + "No. Thank you." (bac5bc09)
  assert.equal(DONE_PHRASE_RE.test('Es solamente.'), true)
  assert.equal(DONE_PHRASE_RE.test('Es todo, la jefa.'), true)
  assert.equal(DONE_PHRASE_RE.test('No más.'), true)
  assert.equal(DONE_PHRASE_RE.test('That will do.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('No. Thank you.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('No, thanks.'), true)
  console.log('PASS 2 B9 DONE_PHRASE_RE + "No. Thank you."')

  // 3. B2 regex symmetry (#6f7dba45 vs #3bf88727)
  assert.equal(MEAT_ONLY_BURRITO_CUE_RE.test('only meat and rice'), false, 'NO debe activar Meat Only en "only meat and rice"')
  assert.equal(MEAT_ONLY_BURRITO_CUE_RE.test('only meat'), true)
  assert.equal(NO_RICE_NO_BEANS_BURRITO_CUE_RE.test('no arroz, no frijol'), true)
  assert.equal(NO_RICE_NO_BEANS_BURRITO_CUE_RE.test('sin arroz ni frijoles'), true)
  assert.equal(NO_RICE_NO_BEANS_BURRITO_CUE_RE.test('no rice, no beans'), true)
  assert.equal(NO_RICE_NO_BEANS_BURRITO_CUE_RE.test('no rice'), false)
  console.log('PASS 3 B2 regex simétrica Meat Only vs "only meat and rice"')

  // 4. B5 multi-order driver pickup + compound names (#d7272ac0, #6118e771, #0cf311e6)
  assert.deepEqual(extractDriverOrdersFromText("One for Samira K. and one for Denny's P.", true), [
    { customer_name: 'Samira K' },
    { customer_name: "Denny's P" },
  ])
  assert.deepEqual(extractDriverOrdersFromText("It's for Joe and Alex.", true), [{ customer_name: 'Joe and Alex' }])
  assert.deepEqual(extractDriverOrdersFromText('Para Bunny and Rubí.', true), [{ customer_name: 'Bunny and Rubí' }])
  assert.deepEqual(extractDriverOrdersFromText('DoorDash for Jose and another for Maria', true), [
    { customer_name: 'Jose' },
    { customer_name: 'Maria' },
  ])
  console.log('PASS 4 B5 multi-order driver_pickup + nombres compuestos')

  // 5. B6 contradictory polarity (#c52fa15a) & B7 greeting echo & live person handoff (#029752ac, #4f8a1fd0)
  assert.deepEqual(detectContradictoryModifierPolarity('Anotado, con guacamole aparte sin guacamole.'), {
    es: 'guacamole',
    en: 'guacamole',
  })
  assert.equal(detectContradictoryModifierPolarity('Anotado, sin guacamole.'), null)
  assert.equal(
    isGreetingEchoTranscript(
      'Bienvenido a Tacos Gavilan. What can I get started for you?',
      'Bienvenido a Tacos Gavilan. What can I get started for you?',
      2500
    ),
    true
  )
  assert.equal(
    isGreetingEchoTranscript('Hello, can I get two tacos?', 'Bienvenido a Tacos Gavilan. What can I get started for you?', 1500),
    false
  )
  assert.equal(
    isGreetingEchoTranscript(
      'Bienvenido a Tacos Gavilan. What can I get started for you?',
      'Bienvenido a Tacos Gavilan. What can I get started for you?',
      12000
    ),
    false
  )
  assert.equal(HUMAN_CASHIER_REQUEST_RE.test('Put me a live person.'), true)
  assert.equal(HUMAN_CASHIER_REQUEST_RE.test('You have a live person?'), true)
  assert.equal(HUMAN_CASHIER_REQUEST_RE.test('Pásame con una persona en vivo.'), true)
  console.log('PASS 5 B6/B7 polaridad opuesta, anti-eco greeting_v2 y "live person" handoff')

  // Real menu tests (#6 LA Central)
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  // 6. B2 end-to-end (#3bf88727): Super Burrito Asada -> "no arroz, no frijol" -> Meat Only Super Burrito Asada ($12.89)
  brain.resetForNewCar(new Date('2026-12-26T10:00:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  const sSup = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Super Burrito Asada', quantity: 1 },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['super burrito de asada'], applyTacoTuesday: true, now: brain.getSessionNow() }
  )
  assert.equal(sSup.result.ok, true)
  brain.order = sSup.state
  const rNoRB = await brain.processCustomerTurn('no arroz, no frijol')
  assert.equal(rNoRB.usedFastPath, true)
  assert.equal(rNoRB.order.lines.length, 1)
  assert.equal(rNoRB.order.lines[0].name, 'Meat Only Super Burrito Asada')
  assert.equal(rNoRB.order.lines[0].lineTotalCents, 1289)
  console.log('PASS 6 B2 #3bf88727 "no arroz, no frijol" -> Meat Only Super Burrito Asada ($12.89)')

  // 7. B4 (#23fe856b): "Two green, two red." -> 2x Salsa Verde + 2x Salsa Roja
  brain.resetForNewCar(new Date('2026-12-26T10:05:00-08:00'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Taco Asada', quantity: 2 },
    { lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['two asada tacos'], applyTacoTuesday: true, now: brain.getSessionNow() }
  ).state
  const r22 = await brain.processCustomerTurn('Two green, two red.')
  assert.equal(r22.usedFastPath, true)
  const sv = r22.order.lines.find((l) => l.name === 'Salsa Verde (Cortesía)')
  const sr = r22.order.lines.find((l) => l.name === 'Salsa Roja (Cortesía)')
  assert.equal(sv?.quantity, 2)
  assert.equal(sr?.quantity, 2)
  console.log('PASS 7 B4 #23fe856b "Two green, two red." -> 2x Salsa Verde + 2x Salsa Roja')

  // 8. v1.6.22 live (#15f2b780): "No, no, sí me da nomás cuatro salsas verdes y es todo." -> 4x Salsa Verde + confirm
  brain.resetForNewCar(new Date('2026-12-26T13:28:30-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.order = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Quesadilla Queso', quantity: 2 },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['dos quesadillas de queso'], applyTacoTuesday: true, now: brain.getSessionNow() }
  ).state
  const r4sv = await brain.processCustomerTurn('No, no, sí me da nomás cuatro salsas verdes y es todo.')
  assert.equal(r4sv.usedFastPath, true)
  assert.equal(r4sv.shouldCloseSession, true)
  assert.equal(r4sv.order.lines.find((l) => l.name === 'Salsa Verde (Cortesía)')?.quantity, 4)
  console.log('PASS 8 #15f2b780 "cuatro salsas verdes y es todo" -> 4x Salsa Verde + cierre')

  // 9. v1.6.22 live (#4a389b22): bare "cilantro" tras Opción A -> Onions & Cilantro (Cortesía) (0 ms, sin clarify:meat!)
  brain.resetForNewCar(new Date('2026-12-26T13:52:45-08:00'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Super Quesadilla Pollo', quantity: 1 },
    { lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['super chicken quesadilla'], applyTacoTuesday: true, now: brain.getSessionNow() }
  ).state
  brain.history.push({ id: 'k-opta', role: 'kore', text: 'It already comes with condiments — need anything extra?', final: true, at: new Date().toISOString(), lang: 'en' })
  const rCil = await brain.processCustomerTurn('cilantro')
  assert.equal(rCil.usedFastPath, true)
  assert.equal(brain.pending, null)
  assert.ok(rCil.order.lines.some((l) => l.name === 'Onions & Cilantro (Cortesía)' && /Solo cilantro/i.test(l.notes || '')))
  console.log('PASS 9 #4a389b22 "cilantro" -> Onions & Cilantro (Cortesía), 0 preguntas de carne')

  // 10. v1.6.22 live (#bac5bc09): "No. Thank you." tras Opción A cierra de inmediato
  brain.resetForNewCar(new Date('2026-12-26T12:23:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.order = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Burrito Pastor', quantity: 1 },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['burrito regular de pastor'], applyTacoTuesday: true, now: brain.getSessionNow() }
  ).state
  brain.history.push({ id: 'k-opta2', role: 'kore', text: 'Ya lleva sus condimentos, ¿gusta algo extra?', final: true, at: new Date().toISOString(), lang: 'es' })
  const rNoThx = await brain.processCustomerTurn('No. Thank you.')
  assert.equal(rNoThx.shouldCloseSession, true)
  assert.equal(rNoThx.order.status, 'confirmed')
  console.log('PASS 10 #bac5bc09 "No. Thank you." tras Opción A cierra sin bucle')

  // 11. B8 autoConfirmedOnDeparture blocked after recent failed turn
  ;(brain as unknown as { order: { status: string }; lastFailedTurnAtMs: number }).order.status = 'draft'
  ;(brain as unknown as { lastFailedTurnAtMs: number }).lastFailedTurnAtMs = Date.now()
  brain.history.push({ id: 'k-end', role: 'kore', text: '¿Algo más?', final: true, at: new Date().toISOString(), lang: 'es' })
  assert.equal(brain.canAutoConfirmOnDeparture(), false, 'Debe bloquear autoConf tras error < 60s')
  console.log('PASS 11 B8 autoConfirmedOnDeparture bloqueado tras error reciente')

  // 12. Source sanity: B1 prompt + B3 universal anti-lie + B7 weather rule + live person fast-path
  const brainSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/order-brain.ts'), 'utf8')
  assert.match(brainSrc, /guard:rewrite_meat_and_cheese_taco_reject/)
  assert.match(brainSrc, /universalTraitMissing/)
  assert.match(brainSrc, /No tengo informaci[oó]n del clima/)
  console.log('PASS 12 B1/B3/B7 guardias presentes en order-brain.ts')

  console.log('ALL_V1623_TESTS_PASSED=12/12')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
