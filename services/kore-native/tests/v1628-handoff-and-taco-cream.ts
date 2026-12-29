/**
 * @module services/kore-native/tests/v1628-handoff-and-taco-cream
 * @description Regresión `TEG-KoreNative v1.6.28` sobre el incidente en vivo `#b79b361d` (`5:58 PM PT`, `#6 LA Central`):
 *   - `"Let me get a representative."` / `"No, let me speak to somebody."` / `"Can I talk to a manager?"` -> handoff inmediato `0 ms`.
 *   - `"No cheese or cream, please."` y `"No, no, no. No sour cream."` sobre `2x Taco Pollo` -> respuesta honesta `0 ms` sin nota `"or cream"`.
 *   - Frustración `"no, no, no"` tras error previo -> handoff inmediato; umbral `consecutiveFailureTurns >= 2`.
 *   - `sanitizeSpokenReadbackLeaks` limpia `"with or cream"` residual en inglés.
 *   - Cero falsos positivos de `HUMAN_CASHIER_REQUEST_RE` en pedidos normales.
 * @dataFlow Supabase solo lectura (menú real #6) -> `KoreOrderBrain` / helpers -> asserts.
 * @notes Cero llamadas a Gemini y cero escrituras en DB. Ejecutar con `npx tsx services/kore-native/tests/v1628-handoff-and-taco-cream.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
import { BARE_NO_DRINK_REPLY_RE, HUMAN_CASHIER_REQUEST_RE } from '../engine/asr-normalizer'
import { KoreOrderBrain } from '../engine/order-brain'
import { sanitizeSpokenReadbackLeaks } from '../engine/spoken-formatter'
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(2[89]|[3-9]\d)$/)
  console.log('PASS 1 versión >= 1.6.28')

  // 2. HUMAN_CASHIER_REQUEST_RE ampliado sin falsos positivos
  for (const phrase of [
    'Let me get a representative.',
    'No, let me speak to somebody.',
    'Can I talk to a manager?',
    'Representative please.',
    'I need a team member.',
    'Quiero hablar con alguien.',
    'Pásame con un representante.',
    'Con el gerente, por favor.',
  ]) {
    assert.equal(HUMAN_CASHIER_REQUEST_RE.test(phrase), true, `Debe disparar handoff: ${phrase}`)
  }
  for (const benign of [
    'Can I get a burrito?',
    'I need two chicken tacos.',
    'No, thanks.',
    'One large horchata please.',
  ]) {
    assert.equal(HUMAN_CASHIER_REQUEST_RE.test(benign), false, `NO debe disparar handoff: ${benign}`)
  }
  console.log('PASS 2 HUMAN_CASHIER_REQUEST_RE ampliado (#b79b361d)')

  // 3. Sanitizer "with or cream"
  assert.equal(
    sanitizeSpokenReadbackLeaks('Got it, I updated that to 2 chicken tacos with or cream. Anything else?', 'en'),
    'Got it, I updated that to 2 chicken tacos. Anything else?'
  )
  console.log('PASS 3 sanitizer elimina "with or cream"')

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  // 4. "No cheese or cream, please." sobre 2x Taco Pollo -> 0 ms sin nota "or cream"
  brain.resetForNewCar(new Date('2026-12-26T17:58:00-08:00'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = applyKoreTool(
    createKoreOrderState(),
    brain.menu,
    'add_item',
    { item_name: 'Taco Pollo', quantity: 2 },
    { lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['two chicken tacos'], applyTacoTuesday: true, now: brain.getSessionNow() }
  ).state
  const rNoCream = await brain.processCustomerTurn('No cheese or cream, please.')
  assert.match(rNoCream.replyText, /don't come with cheese or sour cream/i)
  assert.equal(rNoCream.order.lines[0].notes || '', '')
  assert.ok(rNoCream.toolsExecuted.includes('fast:taco_no_cheese_or_cream_default'))

  const rNoNo = await brain.processCustomerTurn('No, no, no. No sour cream.')
  assert.match(rNoNo.replyText, /don't come with cheese or sour cream/i)
  assert.equal(rNoNo.order.lines[0].notes || '', '')

  // 5. "Let me get a representative." -> shouldHandoffToCashier = true en 0 ms
  const rHandoff = await brain.processCustomerTurn('Let me get a representative.')
  assert.equal(rHandoff.shouldHandoffToCashier, true)
  assert.equal(rHandoff.handoffReason, 'customer_requested_cashier')
  console.log('PASS 4 "No cheese or cream" en tacos y handoff inmediato por "representative" (#b79b361d)')

  // 6. Frustración "no, no, no" tras error previo -> handoff inmediato + umbral >= 2
  brain.resetForNewCar(new Date('2026-12-26T17:59:00-08:00'))
  brain.lang = 'en'
  brain.langLocked = true
  ;(brain as unknown as { sessionErrorOrCorrectionCount: number }).sessionErrorOrCorrectionCount = 1
  const rFrust = await brain.processCustomerTurn('No, no, no, forget it')
  assert.equal(rFrust.shouldHandoffToCashier, true)
  assert.equal(rFrust.handoffReason, 'customer_frustration')
  const brainSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/order-brain.ts'), 'utf8')
  assert.equal((brainSrc.match(/this\.consecutiveFailureTurns >= 2/g) || []).length, 2)
  assert.match(brainSrc, /guard:dropped_orphan_note/)
  console.log('PASS 5 handoff por frustración, umbral >= 2 y filtro de notas huérfanas')

  // 6. Regresiones de 6:13-6:19 PM (#647f8ce8, #395f1e56)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('No quiero condimentos.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('Sin condimentos, gracias.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('No condiments.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('No quiero condimentos, quiero una coca.'), false)
  const indexSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/index.ts'), 'utf8')
  const transSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/transcriber.ts'), 'utf8')
  assert.match(indexSrc, /const PENDING_NUDGE_RETRY_MS = 4_000/)
  assert.match(indexSrc, /const MAX_PENDING_NUDGE_DEFERRALS = 1/)
  assert.match(indexSrc, /const tierPron = isPluralTier \? \(isFemTier \? 'las' : 'los'\) : isFemTier \? 'la' : 'lo'/)
  assert.match(transSrc, /"Yes", "Regular", "Super", "Es todo"/)
  console.log('PASS 6 "No quiero condimentos." (#647f8ce8), género "la prefiere", nudge 14s y Dual-ear Regular/Super (#395f1e56)')

  console.log('ALL_V1628_TESTS_PASSED=6/6')
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
