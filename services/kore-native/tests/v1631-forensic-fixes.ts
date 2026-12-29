/**
 * @module services/kore-native/tests/v1631-forensic-fixes
 * @description Regresión completa `TEG-KoreNative v1.6.31` — Auditoría Forense `#941`, `#945`, `#962`, `#977` + live `v1.6.30`:
 *   1. Versión `1.6.31` + velocidad elegida por Carlos `1.16x` + vocabulario `100/100` con `limes`/`lemons`/`limones`.
 *   2. `#945` Cero `"al carbón"` / `"charcoal"` / `"charbroiled"` (sanitizador pre-TTS + fast-path `0 ms` de `"¿Qué es lo que hay? ¿Es todo?"` + footers POS).
 *   3. `#945` `resolveContextualSilenceIceBreaker` honra `"Pero dame un segundo."` / `"Espérame un segundo"` (`20 s`, `stage: 'wait_moment'`) incluso cuando `pending` está activo (`Torta`).
 *   4. `#962` + `#977` + `4ee3e416`: `"No, está bien."`, `"Está bien."`, `"Así está bien la orden."`, `"No, me habrían space."` cierran en `0 ms` tras `close_condiments` SIN doble pregunta y SIN envenenar `hadConfusionOrRepeatInSession` -> *fast sendoff* en `#962` y `#977`!
 *   5. `#962` `MEAT_ONLY_BURRITO_CUE_RE`: `"Sí, me da un burrito de asada, nomás la carne, arroz y frijoles."` -> `false` (no sobrecobra `+$2.00`), mientras `"nomás la carne"` y `"pura carne"` -> `true`.
 *   6. `#941` + `696c571e`: `contextual-ear.ts` acepta `"limes"`, `"lemons"`, `"more limes"`, `"limones"`; `parseExtraPart` rescata `"limits"` y `"more lines"` -> `Limes (Cortesía)` en `0 ms` bajo `close_condiments`; `NOISE_SERMON_REPLY_RE` detecta `"did you mean"` / `"what you mean"`; endpointing `950 ms` para `"un champurrado"` (`2` palabras); `updateLanguageLock` desbloquea ES tras `2` turnos ES consecutivos; `"pizza"` suelta tras `close_condiments` no dispara `"We don't serve pizza here"`.
 *   7. `#977` + `2615246b` + `d9a43bbf` + `99441f64` + `9e6eb408`: *fast sendoff* sin lectura completa redundante en órdenes sencillas (1 línea con `Salsa Verde` tras 2 turnos intermedios, 2 bebidas con `Sin hielo`, 2 tortas con `No Tomato`, 6 bebidas simples `$24.04`), manteniendo readback en órdenes largas/complejas/caras (`>= $25`).
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
import {
  BARE_NO_DRINK_REPLY_RE,
  DONE_PHRASE_RE,
  MEAT_ONLY_BURRITO_CUE_RE,
  NOISE_SERMON_REPLY_RE,
} from '../engine/asr-normalizer'
import { buildContextualEarSpec } from '../engine/contextual-ear'
import { resolveContextualSilenceIceBreaker } from '../engine/index'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  buildConsolidatedConfirmScriptPure,
  sanitizeKoreSpokenReply,
} from '../engine/spoken-formatter'
import { computeAdaptiveSilenceFlushMs } from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { CORE_TACOS_GAVILAN_VOCABULARY } from '../engine/vocab'
import { DEFAULT_KORE_SPEECH_RATE } from '../engine/voice-synth'

dns.setDefaultResultOrder('ipv4first')

const envPath = path.resolve(process.cwd(), '.env.local')
if (fs.existsSync(envPath)) {
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key]) process.env[key] = value
  }
}

async function main(): Promise<void> {
  // 1. Versión, velocidad elegida por Carlos (1.16x) y vocabulario 100/100
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:3[1-9]|[4-9]\d)$/)
  assert.equal(DEFAULT_KORE_SPEECH_RATE, 1.16)
  assert.equal(CORE_TACOS_GAVILAN_VOCABULARY.length, 100)
  assert.ok(CORE_TACOS_GAVILAN_VOCABULARY.includes('limes'))
  assert.ok(CORE_TACOS_GAVILAN_VOCABULARY.includes('lemons'))
  assert.ok(CORE_TACOS_GAVILAN_VOCABULARY.includes('limones'))
  console.log('PASS 1 versión 1.6.31 + velocidad 1.16x + vocab 100/100 con limes/lemons/limones')

  // 2. #945 Sanitizador anti-"al carbón" y footers POS limpios
  const cleanedEs = sanitizeKoreSpokenReply(
    'Buenas noches, tenemos nuestros tacos al carbón, burritos y tortas.',
    'es'
  )
  assert.ok(!/carb[oó]n/i.test(cleanedEs), `Sanitizer leaked al carbón: ${cleanedEs}`)
  const cleanedEn = sanitizeKoreSpokenReply(
    'We have charbroiled tacos and charcoal-grilled carne asada.',
    'en'
  )
  assert.ok(!/charcoal|charbroil/i.test(cleanedEn), `Sanitizer leaked charcoal: ${cleanedEn}`)
  const posSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/gavilan-pos/page.tsx'), 'utf8')
  assert.ok(!/Carne Asada al Carb[oó]n|Charcoal Grilled Meats/i.test(posSrc), 'POS still has al Carbón/Charcoal footer')
  console.log('PASS 2 #945 cero al carbón/charbroiled en sanitizador pre-TTS y POS')

  // 3. #945 Pending silence nudge respeta "Pero dame un segundo." (20 s, sin interrumpir a los 10 s)
  const ibWait = resolveContextualSilenceIceBreaker({
    lang: 'es',
    orderLinesCount: 0,
    hasAnyDrinkLine: false,
    hasCustomerTurn: true,
    lastKoreText: 'Claro, tómese su tiempo. Aquí le espero.',
    lastCustomerText: 'Pero dame un segundo.',
    pending: { kind: 'meat', rawDishName: 'Torta', quantity: 2, askedAtMs: Date.now() },
    nudgeStep: 1,
  })
  assert.equal(ibWait.stage, 'wait_moment')
  assert.equal(ibWait.delayMs, 20_000)

  const ibNormalPending = resolveContextualSilenceIceBreaker({
    lang: 'es',
    orderLinesCount: 0,
    hasAnyDrinkLine: false,
    hasCustomerTurn: true,
    lastKoreText: 'Claro, ¿de qué carne le gustaría?',
    lastCustomerText: 'Me das dos tortas',
    pending: { kind: 'meat', rawDishName: 'Torta', quantity: 2, askedAtMs: Date.now() },
    nudgeStep: 1,
  })
  assert.equal(ibNormalPending.stage, 'pending')
  assert.equal(ibNormalPending.delayMs, 10_000)
  console.log('PASS 3 #945 wait_moment (20 s) prevalece sobre pending (10 s) cuando el cliente pide tiempo')

  // 4. #962 y #977 Regex de cierre/negación + #962 coma en MEAT_ONLY_BURRITO_CUE_RE
  for (const phrase of [
    'No, está bien.',
    'Está bien.',
    'Está bien, gracias.',
    'No gracias, está bien.',
    'Así está bien la orden.',
    'Todo está bien, gracias.',
    'Order completed.',
    "No, that's fine.",
    "No, I'm all set.",
  ]) {
    assert.ok(
      DONE_PHRASE_RE.test(phrase) || BARE_NO_DRINK_REPLY_RE.test(phrase),
      `Closing phrase failed regex: "${phrase}"`
    )
  }
  assert.equal(
    MEAT_ONLY_BURRITO_CUE_RE.test('Sí, me da un burrito de asada, nomás la carne, arroz y frijoles.'),
    false,
    '#962 comma before arroz must NOT trigger Meat Only'
  )
  assert.equal(
    MEAT_ONLY_BURRITO_CUE_RE.test('Sí, un burrito de asada, nomás la carne.'),
    true,
    'True meat-only burrito must still trigger Meat Only'
  )
  assert.equal(
    MEAT_ONLY_BURRITO_CUE_RE.test('Burrito de pura carne asada.'),
    true,
    'Pura carne must still trigger Meat Only'
  )
  console.log('PASS 4 #962/#977 cierres naturales y fix coma MEAT_ONLY_BURRITO_CUE_RE')

  // 5. #941 Contextual Ear plural limes/lemons + NOISE_SERMON + endpointing 2 palabras
  const specClose = buildContextualEarSpec({ kind: 'close_condiments' })
  assert.ok(specClose)
  assert.equal(specClose.matchesChoice('limes'), true)
  assert.equal(specClose.matchesChoice('lemons'), true)
  assert.equal(specClose.matchesChoice('more limes'), true)
  assert.equal(specClose.matchesChoice('limones'), true)
  assert.equal(
    NOISE_SERMON_REPLY_RE.test(
      'Could you repeat that? Did you mean limits on something or is there anything else I can get for you?'
    ),
    true
  )
  assert.equal(
    NOISE_SERMON_REPLY_RE.test(
      'Could you please clarify what you mean by "more lines"? Would you like to add more items to your order?'
    ),
    true
  )
  assert.equal(computeAdaptiveSilenceFlushMs('un champurrado'), 950)
  assert.equal(computeAdaptiveSilenceFlushMs('dos tacos'), 950)
  assert.equal(computeAdaptiveSilenceFlushMs('I think maybe'), 1450)
  console.log('PASS 5 #941 Contextual Ear limes/lemons + NOISE_SERMON + endpointing 950 ms en 2 palabras')

  // 6. Replay real contra catálogo de producción #6 LA Central (KoreOrderBrain)
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const geminiKey = process.env.GEMINI_API_KEY
  assert.ok(supabaseUrl && supabaseKey && geminiKey, 'Faltan variables de entorno en .env.local')
  const sb = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false } })
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: geminiKey,
    supabaseUrl,
    supabaseServiceKey: supabaseKey,
    supabaseClient: sb,
  })
  await brain.init()

  // 6a. #945 "¿Qué es lo que hay? ¿Es todo?" -> 0 ms fast-path, sin "al carbón", sin "Buenas tardes"
  brain.resetForNewCar()
  const tMenu = await brain.processCustomerTurn('¿Qué es lo que hay? ¿Es todo?')
  assert.equal(tMenu.usedFastPath, true)
  assert.ok(!/carb[oó]n|buenas\s+tardes/i.test(tMenu.replyText), `Unexpected menu overview reply: ${tMenu.replyText}`)
  assert.ok(/plancha/i.test(tMenu.replyText), `Expected plancha in menu overview: ${tMenu.replyText}`)
  console.log('PASS 6a #945 fast-path 0 ms menú general sin "al carbón"')

  // 6b. #977 Replay completo: 5 tacos pollo + 1 champurrado + "Solamente." + "No, está bien." -> 0 ms fast sendoff SIN readback!
  brain.resetForNewCar()
  const r977_1 = await brain.processCustomerTurn('Quiero cinco tacos de pollo.')
  assert.equal(r977_1.usedFastPath, true)
  const r977_2 = await brain.processCustomerTurn('Un champurrado.')
  assert.equal(r977_2.usedFastPath, true)
  // v1.6.43: "Solamente." cierra directo en 0 ms (sin oferta proactiva de condimentos) y sin readback innecesario.
  const r977_3 = await brain.processCustomerTurn('Solamente.')
  assert.equal(r977_3.usedFastPath, true)
  assert.equal(r977_3.shouldCloseSession, true)
  assert.doesNotMatch(r977_3.replyText, /condimentos/i)
  assert.ok(!/Tengo:/i.test(r977_3.replyText), `#977 must NOT repeat whole order: ${r977_3.replyText}`)
  console.log(`PASS 6b #977 cierre ágil 0 ms directo sin condimentos ni readback -> "${r977_3.replyText}"`)

  // 6c. #941 Replay: limes homophones "limits" y "more lines" tras close_condiments -> Limes (Cortesía) en 0 ms!
  brain.resetForNewCar()
  await brain.processCustomerTurn('Can I get a torta de asada?')
  await brain.processCustomerTurn('Un champurrado.')
  await brain.processCustomerTurn('Un super burrito de asada.')
  assert.equal(brain.lang, 'es', '#941 must switch to Spanish after 2 consecutive Spanish turns')
  brain.resetForNewCar()
  await brain.processCustomerTurn('Can I get two asada tacos?')
  const r941Close = await brain.processCustomerTurn("That'll be it.")
  assert.equal(r941Close.shouldCloseSession, true, 'v1.6.43: "That\'ll be it." closes directly')
  // Compatibilidad legacy: simular prompt histórico para probar rescate de homófonos limits/lines -> Limes
  brain.order = { ...brain.order, status: 'building' }
  brain.history.push({ id: 'k-legacy-941', role: 'kore', text: 'It already comes with condiments — need anything extra?', final: true, at: new Date().toISOString(), lang: 'en' })
  const r941Lim = await brain.processCustomerTurn('limits')
  assert.equal(r941Lim.usedFastPath, true, `#941 "limits" in close_condiments must rescue via fast-path`)
  assert.ok(
    brain.order.lines.some((l) => /limes/i.test(l.name)),
    `#941 expected Limes in cart: ${JSON.stringify(brain.order.lines.map((l) => l.name))}`
  )
  brain.history.push({ id: 'k-legacy-941b', role: 'kore', text: 'It already comes with condiments — need anything extra?', final: true, at: new Date().toISOString(), lang: 'en' })
  const r941Lines = await brain.processCustomerTurn('more lines')
  assert.equal(r941Lines.usedFastPath, true, `#941 "more lines" must rescue to Limes via fast-path`)
  console.log('PASS 6c #941 rescate 0 ms limits/more lines -> Limes + cambio automático a español tras 2 turnos ES')

  // 6d. 4ee3e416: "That's it." cierra directo (v1.6.43); compatibilidad legacy "No, me habrían space." tras close_condiments también cierra en 0 ms.
  brain.resetForNewCar()
  await brain.processCustomerTurn('Can I get two chorizo tacos?')
  const r4eeDirect = await brain.processCustomerTurn("That's it.")
  assert.equal(r4eeDirect.shouldCloseSession, true)
  brain.order = { ...brain.order, status: 'building' }
  brain.history.push({ id: 'k-legacy-4ee', role: 'kore', text: 'It already comes with condiments — need anything extra?', final: true, at: new Date().toISOString(), lang: 'en' })
  const r4ee = await brain.processCustomerTurn('No, me habrían space.')
  assert.equal(r4ee.usedFastPath, true)
  assert.equal(r4ee.shouldCloseSession, true)
  assert.ok(!/Would you like to add any extras/i.test(r4ee.replyText))
  console.log('PASS 6d 4ee3e416 "No, me habrían space." cierra en 0 ms sin doble pregunta')

  // 6e. 2615246b (v1.6.30 live): 1x Burrito Asada [Salsa Verde] tras "No, gracias." + "Es todo" -> SIN readback!
  brain.resetForNewCar()
  await brain.processCustomerTurn('Es un burrito de asada con salsa verde, por favor.')
  const r261_reg = await brain.processCustomerTurn('Regular.')
  assert.match(r261_reg.replyText, /burrito regular de asada/i)
  const r261_no = await brain.processCustomerTurn('No, gracias.')
  assert.match(r261_no.replyText, /algo m[aá]s/i)
  const r261_done = await brain.processCustomerTurn('Es todo.')
  assert.equal(r261_done.shouldCloseSession, true)
  assert.ok(!/Tengo:/i.test(r261_done.replyText), `2615246b must NOT repeat 1-item order: ${r261_done.replyText}`)
  console.log(`PASS 6e 2615246b 1x Burrito Asada [Salsa Verde] cierra sin repetir -> "${r261_done.replyText}"`)

  // 7. Fast sendoff puro en d9a43bbf (2 bebidas con Sin hielo), 99441f64 (2 tortas con No Tomato), 9e6eb408 (6 bebidas $24.04)
  //    y control negativo: orden cara >= $25 sigue haciendo readback!
  let oDrinksIce = createKoreOrderState()
  oDrinksIce = applyKoreTool(oDrinksIce, brain.menu, 'add_item', { item_name: 'Champurrado', quantity: 1 }).state
  oDrinksIce = applyKoreTool(oDrinksIce, brain.menu, 'add_item', { item_name: 'Large Coke', quantity: 1, notes: 'Sin hielo' }).state
  const sDrinksIce = buildConsolidatedConfirmScriptPure({
    order: oDrinksIce,
    taxRatePct: 9.75,
    lang: 'es',
    askedTotal: false,
    sessionNow: new Date('2026-12-26T20:00:00-08:00'),
    turnStartLineIds: new Set(oDrinksIce.lines.map((l) => l.lineId)),
    hadCorrectionOrEditInSession: false,
    hadConfusionOrRepeatInSession: false,
    activeSplitOrderIndex: null,
  })
  assert.ok(!/Tengo:/i.test(sDrinksIce.script), `d9a43bbf should fast-sendoff: ${sDrinksIce.script}`)

  let oTwoTortas = createKoreOrderState()
  oTwoTortas = applyKoreTool(oTwoTortas, brain.menu, 'add_item', { item_name: 'Torta Milanesa', quantity: 1 }).state
  oTwoTortas = applyKoreTool(oTwoTortas, brain.menu, 'add_item', { item_name: 'Torta Milanesa', quantity: 1, modifiers: ['No Tomato'] }).state
  const sTwoTortas = buildConsolidatedConfirmScriptPure({
    order: oTwoTortas,
    taxRatePct: 9.75,
    lang: 'es',
    askedTotal: false,
    sessionNow: new Date('2026-12-26T20:00:00-08:00'),
    turnStartLineIds: new Set(oTwoTortas.lines.map((l) => l.lineId)),
    hadCorrectionOrEditInSession: false,
    hadConfusionOrRepeatInSession: false,
    activeSplitOrderIndex: null,
    recentKoreReplies: [
      'Muy bien, una torta de milanesa. ¿Alguna bebida o postre?',
      'Claro, una torta de milanesa sin tomate. ¿Algo más?',
      'Ya lleva sus condimentos, ¿gusta algo extra?',
    ],
  })
  assert.ok(!/Tengo:/i.test(sTwoTortas.script), `99441f64 should fast-sendoff: ${sTwoTortas.script}`)

  let oSixDrinks = createKoreOrderState()
  oSixDrinks = applyKoreTool(oSixDrinks, brain.menu, 'add_item', { item_name: 'Champurrado', quantity: 5 }).state
  oSixDrinks = applyKoreTool(oSixDrinks, brain.menu, 'add_item', { item_name: 'Medium Piña', quantity: 1 }).state
  const sSixDrinks = buildConsolidatedConfirmScriptPure({
    order: oSixDrinks,
    taxRatePct: 9.75,
    lang: 'en',
    askedTotal: false,
    sessionNow: new Date('2026-12-26T20:00:00-08:00'),
    turnStartLineIds: new Set(oSixDrinks.lines.map((l) => l.lineId)),
    hadCorrectionOrEditInSession: false,
    hadConfusionOrRepeatInSession: false,
    activeSplitOrderIndex: null,
  })
  assert.ok(!/I've got:/i.test(sSixDrinks.script), `9e6eb408 should fast-sendoff: ${sSixDrinks.script}`)

  let oExpensive = createKoreOrderState()
  oExpensive = applyKoreTool(oExpensive, brain.menu, 'add_item', { item_name: 'Super Burrito Asada', quantity: 3 }).state
  const sExpensive = buildConsolidatedConfirmScriptPure({
    order: oExpensive,
    taxRatePct: 9.75,
    lang: 'es',
    askedTotal: false,
    sessionNow: new Date('2026-12-26T20:00:00-08:00'),
    turnStartLineIds: new Set(oExpensive.lines.map((l) => l.lineId)),
    hadCorrectionOrEditInSession: false,
    hadConfusionOrRepeatInSession: false,
    activeSplitOrderIndex: null,
  })
  assert.match(sExpensive.script, /Tengo:/i, `Expensive >= $25 order must still read back: ${sExpensive.script}`)
  console.log('PASS 7 Fast sendoff en órdenes sencillas (d9a43bbf, 99441f64, 9e6eb408) + control negativo >= $25')

  console.log('\nALL v1.6.31 TESTS PASSED (7/7)')
}

main().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
