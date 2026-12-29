/**
 * @module services/kore-native/tests/v1624-humanization
 * @description Pruebas reales v1.6.24 (`24.1–24.5` humanización conversacional, `#6 LA Central`):
 *   - 24.1 Anti-repetición de últimos 3 `acks`/`tails` (cero repetición consecutiva en SKUs top).
 *   - 24.1 Concordancia estricta género/número (`#397a07a4` `"cuatro tamarindos"` -> `"¿Los prefiere medianos o grandes?"`,
 *     `"dos quesadillas"` -> `"¿Las prefiere Regular o Super?"`).
 *   - 24.2 `Opción A` inteligente: omite freno en carrito de 1 ítem `< $12.00 USD`, sí pregunta en carrito `>= 2` ítems / `>= $12`.
 *   - 24.2 `canUseFastSendoff` estricto: `6` tacos (`>= 6` piezas) SIEMPRE llevan readback completo en el cierre.
 *   - 24.3 Idioma `sticky` reforzado (`"dos chaparrados"` / `"asada burrito"` no voltean ES<->EN) + sanitizador pre-TTS
 *     (`"un agua de jamaica mediana. ¿Mediana o grande?"` `#bf8dae35`, `"On the side"` -> `"aparte"`, `"super burriito"`).
 *   - 24.4 Espera silenciosa en la 1ª pausa de respiración (`"Let me get a"` `S07` -> `replyText === ''`), responde en la 2ª.
 * @dataFlow Supabase solo lectura (menú real #6) -> KoreOrderBrain -> asserts estrictos.
 * @notes No llama a Gemini ni escribe en DB. Ejecutar con `npx tsx services/kore-native/tests/v1624-humanization.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  buildConsolidatedConfirmScriptPure,
  formatDrinkSizeQuestion,
  formatRegularOrSuperQuestion,
  sanitizeSpokenReadbackLeaks,
} from '../engine/spoken-formatter'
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(2[4-9]|[3-9]\d)$/)
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION}`)

  // 2. B19 concordancia género y número (#397a07a4 + 36 sesiones Dec 23 AM)
  assert.equal(formatDrinkSizeQuestion('Tamarindo', 4, 'es'), '¿Los prefiere medianos o grandes?')
  assert.equal(formatDrinkSizeQuestion('Tamarindo', 1, 'es'), '¿Lo prefiere mediano o grande?')
  assert.equal(formatDrinkSizeQuestion('Jamaica', 2, 'es'), '¿Las prefiere medianas o grandes?')
  assert.equal(formatDrinkSizeQuestion('Horchata', 1, 'es'), '¿La prefiere mediana o grande?')
  assert.equal(formatDrinkSizeQuestion('Horchata', 2, 'en'), 'Medium or large for those?')
  assert.equal(formatRegularOrSuperQuestion('Quesadilla Asada', 1, 'es'), '¿La prefiere Regular o Super?')
  assert.equal(formatRegularOrSuperQuestion('Quesadilla Asada', 2, 'es'), '¿Las prefiere Regular o Super?')
  assert.equal(formatRegularOrSuperQuestion('Mulita Pastor', 1, 'es'), '¿La prefiere Regular o Super?')
  assert.equal(formatRegularOrSuperQuestion('Burrito Asada', 2, 'es'), '¿Los prefiere Regular o Super?')
  assert.equal(formatRegularOrSuperQuestion('Burrito Asada', 1, 'es'), '¿Lo prefiere Regular o Super?')
  assert.equal(formatRegularOrSuperQuestion('Burrito Asada', 2, 'en'), 'Would you like those Regular or Super?')
  console.log('PASS 2 B19 concordancia estricta de género y número')

  // 3. 24.3 sanitizador pre-TTS + #bf8dae35
  assert.equal(
    sanitizeSpokenReadbackLeaks('Muy bien, un agua de jamaica mediana. ¿Mediana o grande?', 'es'),
    'Muy bien, un agua de jamaica. ¿Mediana o grande?'
  )
  assert.equal(
    sanitizeSpokenReadbackLeaks('1 plato de asada con On the side y super burriito', 'es'),
    '1 plato de asada aparte y super burrito'
  )
  assert.equal(
    sanitizeSpokenReadbackLeaks('1 burrito without onion or tomate', 'en'),
    '1 burrito without onion or tomato'
  )
  console.log('PASS 3 sanitizador ES/EN pre-TTS + #bf8dae35')

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  // 4. 24.1 anti-repetición de acuses y colas en 4 ítems top consecutivos
  brain.resetForNewCar(new Date('2026-12-26T15:00:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  const bPriv = brain as unknown as {
    ackForLines: (lines: ReadonlyArray<{ name: string; modifiers: unknown[]; notes?: string }>, lang: 'es' | 'en') => string
    nextTailPrompt: () => string
  }
  const acks = ['Taco Asada', 'Taco Pastor', 'Taco Pollo', 'Taco Asada'].map((n) =>
    bPriv.ackForLines([{ name: n, modifiers: [] }], 'es')
  )
  for (let i = 1; i < acks.length; i++) {
    assert.notEqual(acks[i], acks[i - 1], `No debe repetir acuse consecutivo: ${acks.join(',')}`)
  }
  brain.askedDrinkPrompt = true
  brain.askedDessertPrompt = true
  const tails = [bPriv.nextTailPrompt(), bPriv.nextTailPrompt(), bPriv.nextTailPrompt(), bPriv.nextTailPrompt()]
  for (let i = 1; i < tails.length; i++) {
    assert.notEqual(tails[i], tails[i - 1], `No debe repetir tail consecutivo: ${tails.join(',')}`)
  }
  console.log(`PASS 4 anti-repetición acks=[${acks.join(', ')}] tails=[${tails.join(', ')}]`)

  // 5. 24.2 Opción A inteligente: carrito 1 ítem < $12 cierra directo; carrito >= 2 ítems SÍ pregunta
  brain.resetForNewCar(new Date('2026-12-26T15:05:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.order = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Burrito Asada', quantity: 1 },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['burrito regular de asada'], applyTacoTuesday: true, now: brain.getSessionNow() }
  ).state
  const rTiny = await brain.processCustomerTurn('Es todo.')
  assert.equal(rTiny.shouldCloseSession, true, '1 burrito ($9.19) debe cerrar sin fricción Opción A')
  assert.equal(rTiny.order.status, 'confirmed')

  brain.resetForNewCar(new Date('2026-12-26T15:06:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.order = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Taco Asada', quantity: 5 },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['cinco tacos de asada'], applyTacoTuesday: true, now: brain.getSessionNow() }
  ).state
  const rBig = await brain.processCustomerTurn('Es todo.')
  // v1.6.43: regla del dueño elimina la oferta proactiva de condimentos extras también en 5+ tacos.
  assert.equal(rBig.shouldCloseSession, true, 'v1.6.43: 5 tacos + "Es todo." debe cerrar en 1 paso sin ofrecer condimentos')
  assert.equal(rBig.order.status, 'confirmed')
  assert.doesNotMatch(rBig.replyText, /condimentos/i)
  console.log('PASS 5 v1.6.43 cierre directo en 1 paso sin oferta proactiva de condimentos (1 burrito y 5 tacos)')

  // 6. 24.2 canUseFastSendoff estricto (actualizado por regla v1.6.25): 6 tacos + 3 bebidas (excede <=2 bebidas) SIEMPRE leen readback
  let sixTacoThreeDrinkOrder = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Taco Asada', quantity: 6 },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['seis tacos de asada'], applyTacoTuesday: true, now: brain.getSessionNow() }
  ).state
  sixTacoThreeDrinkOrder = applyKoreTool(
    sixTacoThreeDrinkOrder,
    brain.menu,
    'add_item',
    { item_name: 'Medium Coke', quantity: 3 },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['tres cocas medianas'], applyTacoTuesday: true, now: brain.getSessionNow() }
  ).state
  const confScript = buildConsolidatedConfirmScriptPure({
    order: sixTacoThreeDrinkOrder,
    lang: 'es',
    taxRatePct: brain.taxRatePct,
    askedTotal: false,
    sessionNow: brain.getSessionNow(),
    turnStartLineIds: new Set(),
    activeSplitOrderIndex: null,
    hadCorrectionOrEditInSession: false,
    hadConfusionOrRepeatInSession: false,
    sessionErrorOrCorrectionCount: 0,
  })
  assert.match(confScript.script, /6 tacos de asada/i, '6 tacos + 3 bebidas debe leer readback completo')
  console.log('PASS 6 readback obligatorio en 6+ piezas fuera de tacos+<=2 bebidas')

  // 7. 24.3 idioma sticky reforzado: frases cortas / Spanglish con platillos no voltean idioma
  brain.resetForNewCar(new Date('2026-12-26T15:10:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  ;(brain as unknown as { updateLanguageLock: (t: string, h?: 'es' | 'en' | null) => void }).updateLanguageLock('asada burrito please', 'en')
  assert.equal(brain.lang, 'es', '3 palabras con platillo mexicano NO deben voltear ES->EN')
  console.log('PASS 7 idioma sticky protegido contra Spanglish corto')

  // 8. 24.4 S07 espera silenciosa en 1ª pausa de respiración ("Let me get a")
  brain.resetForNewCar(new Date('2026-12-26T15:15:00-08:00'))
  brain.lang = 'en'
  brain.langLocked = true
  const rHold = await brain.processCustomerTurn('Let me get a')
  assert.equal(rHold.replyText, '', '1ª pausa de respiración debe mantenerse en silencio')
  assert.ok(rHold.toolsExecuted.includes('hold:open_filler_breath'))
  const rPrompt = await brain.processCustomerTurn('Let me get a')
  assert.match(rPrompt.replyText, /listening/i, '2ª pausa seguida (<4s) sí contesta gentilmente')
  console.log('PASS 8 S07 espera silenciosa respirable en "Let me get a"')

  // 9. Source sanity: eco acumulado presente y upsell:close_condiments_1x retirado (v1.6.43)
  const brainSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/order-brain.ts'), 'utf8')
  assert.match(brainSrc, /ya van \$\{totalForSku\} en total/)
  assert.doesNotMatch(brainSrc, /upsell:close_condiments_1x/)
  console.log('PASS 9 eco acumulado presente y oferta proactiva de condimentos retirada en order-brain.ts')

  console.log('ALL_V1624_TESTS_PASSED=9/9')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
