/**
 * @module services/kore-native/tests/v1627-single-line-dedup-and-no
 * @description Regresión `TEG-KoreNative v1.6.27` sobre los casos reales de las `5:45–5:47 PM PT` (`#6 LA Central`):
 *   - `#88b4ba99`: 1 sola línea con modificaciones (`Burrito Asada [No Rice]`, `notes="Doble frijol"`) ya leída
 *     textualmente en el turno anterior -> NO repetir al decir `"Eso es todo."` (incluso tras `update_item`).
 *   - `#88b4ba99` control negativo: si Kora NO la leyó todavía o hay confusión previa -> SÍ lee readback.
 *   - `#a51fd138`: `"No, no, ya no. Gracias."` cierra directamente tras `Opción A`.
 *   - `MICRO_ACK_DELAY_MS = 1_600` presente en `index.ts`.
 * @dataFlow Supabase solo lectura (menú real #6) -> `buildConsolidatedConfirmScriptPure` / `KoreOrderBrain` -> asserts.
 * @notes Cero llamadas a Gemini y cero escrituras en DB. Ejecutar con `npx tsx services/kore-native/tests/v1627-single-line-dedup-and-no.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
import { BARE_NO_DRINK_REPLY_RE } from '../engine/asr-normalizer'
import { KoreOrderBrain } from '../engine/order-brain'
import { buildConsolidatedConfirmScriptPure } from '../engine/spoken-formatter'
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(2[7-9]|[3-9]\d)$/)
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION}`)

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  const burritoOrder = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Burrito Asada', quantity: 1, modifiers: ['No Rice'], notes: 'Doble frijol' },
    { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['burrito regular de asada sin arroz'], applyTacoTuesday: true, now: brain.getSessionNow() }
  ).state

  // 2. #88b4ba99: recién leída textualmente (aún con mods/notes y hadCorrectionOrEditInSession=true) -> NO repetir
  const fastAfterRead = buildConsolidatedConfirmScriptPure({
    order: burritoOrder,
    taxRatePct: brain.taxRatePct,
    lang: 'es',
    askedTotal: false,
    sessionNow: brain.getSessionNow(),
    turnStartLineIds: new Set(burritoOrder.lines.map((l) => l.lineId)),
    hadCorrectionOrEditInSession: true,
    hadConfusionOrRepeatInSession: false,
    sessionErrorOrCorrectionCount: 0,
    activeSplitOrderIndex: null,
    lastKoreReply: 'Con gusto, 1 burrito regular de asada con Doble frijol sin arroz. ¿Algo más?',
  })
  assert.equal(fastAfterRead.script, '¡Perfecto, muchas gracias, pase a la ventanilla por favor!')
  console.log('PASS 2 omite readback redundante en 1 línea recién leída (#88b4ba99)')

  // 3. Control negativo: si NO se leyó antes o hubo confusión -> SÍ lee readback
  const stillReadsNoPrior = buildConsolidatedConfirmScriptPure({
    order: burritoOrder,
    taxRatePct: brain.taxRatePct,
    lang: 'es',
    askedTotal: false,
    sessionNow: brain.getSessionNow(),
    turnStartLineIds: new Set(burritoOrder.lines.map((l) => l.lineId)),
    hadCorrectionOrEditInSession: true,
    hadConfusionOrRepeatInSession: false,
    sessionErrorOrCorrectionCount: 0,
    activeSplitOrderIndex: null,
    lastKoreReply: 'Ya lleva sus condimentos, ¿gusta algo extra?',
  })
  assert.match(stillReadsNoPrior.script, /burrito regular de asada/i)
  const stillReadsConfusion = buildConsolidatedConfirmScriptPure({
    order: burritoOrder,
    taxRatePct: brain.taxRatePct,
    lang: 'es',
    askedTotal: false,
    sessionNow: brain.getSessionNow(),
    turnStartLineIds: new Set(burritoOrder.lines.map((l) => l.lineId)),
    hadCorrectionOrEditInSession: true,
    hadConfusionOrRepeatInSession: true,
    sessionErrorOrCorrectionCount: 1,
    activeSplitOrderIndex: null,
    lastKoreReply: 'Con gusto, 1 burrito regular de asada con Doble frijol sin arroz. ¿Algo más?',
  })
  assert.match(stillReadsConfusion.script, /burrito regular de asada/i)
  console.log('PASS 3 conserva readback si no se leyó antes o hubo confusión')

  // 4. #a51fd138: "No, no, ya no. Gracias." cierra sin bucle tras Opción A
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('No, no, ya no. Gracias.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('Ya no, gracias.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('No, no, quiero una coca.'), false)
  brain.resetForNewCar(new Date('2026-12-26T17:45:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  let state = createKoreOrderState()
  for (const it of [{ name: 'Mulita Lengua', turn: 'mulita regular de lengua' }, { name: 'Medium Horchata', turn: 'horchata mediana' }]) {
    state = applyKoreTool(
      state,
      brain.menu,
      'add_item',
      { item_name: it.name, quantity: 1 },
      { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: [it.turn], applyTacoTuesday: true, now: brain.getSessionNow() }
    ).state
  }
  brain.order = state
  // v1.6.43: "Es todo, gracias." cierra directo sin ofrecer condimentos; compatibilidad legacy "No, no, ya no. Gracias." preservada.
  const rDirect = await brain.processCustomerTurn('Es todo, gracias.')
  assert.equal(rDirect.shouldCloseSession, true, 'v1.6.43: "Es todo, gracias." debe cerrar directamente')
  assert.doesNotMatch(rDirect.replyText, /condimentos/i)

  brain.resetForNewCar(new Date('2026-12-26T17:45:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.order = state
  brain.history.push({ id: 'k-legacy', role: 'kore', text: 'Ya lleva sus condimentos, ¿gusta algo extra?', final: true, at: new Date().toISOString(), lang: 'es' })
  const rNoNo = await brain.processCustomerTurn('No, no, ya no. Gracias.')
  assert.equal(rNoNo.shouldCloseSession, true, '"No, no, ya no. Gracias." debe cerrar directamente tras prompt legacy')
  console.log('PASS 4 cierre directo en "Es todo, gracias." + compatibilidad legacy "No, no, ya no. Gracias." (#a51fd138)')

  // 5. MICRO_ACK_DELAY_MS = 1_600
  const indexSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/index.ts'), 'utf8')
  assert.match(indexSrc, /const MICRO_ACK_DELAY_MS = 1_600/)
  console.log('PASS 5 MICRO_ACK_DELAY_MS = 1_600 en index.ts')

  console.log('ALL_V1627_TESTS_PASSED=5/5')
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
