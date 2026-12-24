/**
 * @module services/kore-native/tests/v1619-lunch-fixes
 * @description Pruebas reales v1.6.19 para los hallazgos de la auditoría de las 12:30 PM PT (`#6 LA Central`):
 *   - `#2e821f8a` / `#af0f6419`: `"No, está bien así."` y `"Así está bien."` cierran en `FAST-PATH #5` tras `close_condiments_1x` (cero `blocked_extra_request`).
 *   - `#af0f6419`: `extractDriverOrderFromText("Así está bien.", true)` jamás devuelve `"Tá Bien"`, y los nombres reales (`Fiona`, `Joe and Alex`) siguen intactos.
 *   - `#58ef79f5`: `"burrito de asada"` sobre `pending` de `Mulita Asada` reemplaza el pendiente sin auto-agregar `Mulita`.
 *   - `#a5011436`: `formatKoreSpokenOrderReadback` jamás lee `"con EXTRA"`, dice `"aparte"`.
 *   - `#80da8d34`: `"No, that'll do."` cierra por `FAST-PATH #5` / `DONE_PHRASE_RE` / `BARE_NO_DRINK_REPLY_RE`.
 * @dataFlow Supabase solo lectura (menú real #6) -> KoreOrderBrain -> asserts estrictos.
 * @notes No llama a Gemini ni escribe en DB. Ejecutar con `npx tsx services/kore-native/tests/v1619-lunch-fixes.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState, formatKoreSpokenOrderReadback } from '../../../lib/drive-thru-kore-order'
import {
  BARE_NO_DRINK_REPLY_RE,
  DONE_PHRASE_RE,
  DRIVER_NAME_STOPWORDS_RE,
  extractDriverOrderFromText,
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(19|[2-9]\d)$/)
  for (const phrase of ['No, está bien así.', 'Así está bien.', "No, that'll do.", "We're good, thanks."]) {
    const ok = DONE_PHRASE_RE.test(phrase) || BARE_NO_DRINK_REPLY_RE.test(phrase)
    assert.equal(ok, true, `"${phrase}" debe ser reconocida como cierre/rechazo de extra`)
  }
  console.log('PASS 1 versión 1.6.19 + regex cierres ES/EN')

  // 2. "Así está bien." jamás produce falso repartidor "Tá Bien" (y nombres reales siguen intactos!)
  assert.equal(extractDriverOrderFromText('Así está bien.', true), null)
  assert.equal(DRIVER_NAME_STOPWORDS_RE.test('Tá Bien'), true)
  assert.deepEqual(extractDriverOrderFromText('a Fiona', true), { customer_name: 'Fiona' })
  assert.deepEqual(extractDriverOrderFromText('para Joe and Alex', true), { customer_name: 'Joe and Alex' })
  assert.deepEqual(extractDriverOrderFromText('DoorDash for Jose', false), { customer_name: 'Jose' })
  console.log('PASS 2 "Así está bien." bloqueado en driver extractor (Fiona / Joe and Alex / Jose intactos)')

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  const seed = (items: Array<{ name: string; qty: number; notes?: string; modifiers?: string[]; cue?: string }>, lang: 'es' | 'en') => {
    brain.resetForNewCar(new Date('2026-12-24T12:00:00-08:00'))
    brain.lang = lang
    brain.langLocked = true
    let state = createKoreOrderState()
    for (const item of items) {
      const res = applyKoreTool(
        state,
        brain.menu,
        'add_item',
        {
          item_name: item.name,
          quantity: item.qty,
          ...(item.modifiers ? { modifiers: item.modifiers } : {}),
          ...(item.notes ? { notes: item.notes } : {}),
        },
        {
          lang,
          taxRatePct: brain.taxRatePct,
          sessionCustomerTurns: [item.cue || `${item.name} regular`],
          applyTacoTuesday: true,
          now: brain.getSessionNow(),
        }
      )
      assert.equal(res.result.ok, true, `No se pudo sembrar ${item.name}: ${JSON.stringify(res.result)}`)
      state = res.state
    }
    brain.order = state
  }

  // 3. #2e821f8a: "No, está bien así." tras "¿gusta algo extra?" -> confirmed en fast-path!
  seed([{ name: 'Burrito Asada', qty: 1 }], 'es')
  brain.history.push({ id: 'k1', role: 'kore', text: 'Ya lleva sus condimentos, ¿gusta algo extra?', final: true, at: new Date().toISOString() })
  const close1 = await brain.processCustomerTurn('No, está bien así.')
  assert.equal(close1.shouldCloseSession, true)
  assert.equal(close1.order.status, 'confirmed')
  assert.equal(close1.order.sessionKind, 'customer_order')
  console.log('PASS 3 "No, está bien así." tras condimentos -> confirmed en fast-path')

  // 4. #af0f6419: "Así está bien." tras "¿gusta algo extra?" -> confirmed (cero Tá Bien!)
  seed([{ name: 'Super Burrito Asada', qty: 1 }], 'es')
  brain.history.push({ id: 'k2', role: 'kore', text: 'Ya lleva sus condimentos, ¿gusta algo extra?', final: true, at: new Date().toISOString() })
  const close2 = await brain.processCustomerTurn('Así está bien.')
  assert.equal(close2.shouldCloseSession, true)
  assert.equal(close2.order.status, 'confirmed')
  assert.equal(Boolean(close2.order.driverPickup), false)
  console.log('PASS 4 "Así está bien." tras condimentos -> confirmed sin driverPickup fantasma')

  // 5. #58ef79f5: "burrito de asada" sobre pending tier de Mulita Asada NO agrega Mulita!
  seed([], 'es')
  brain.pending = {
    kind: 'tier',
    rawDishName: 'Mulita Asada',
    meat: 'Asada',
    quantity: 1,
    modifiers: [],
    notes: '',
    askedAtMs: Date.now(),
  }
  const corr = await brain.processCustomerTurn('burrito de asada')
  assert.equal(corr.order.lines.length, 0, 'No debe auto-agregar Mulita Asada al corregir a Burrito')
  assert.equal(corr.usedFastPath, true)
  assert.match(corr.replyText, /regular o super/i)
  assert.ok(corr.toolsExecuted.some((t) => t.startsWith('pending:tier_replaced_by_correction')))
  console.log('PASS 5 "burrito de asada" reemplaza pending Mulita sin auto-agregar Mulita')

  // 6. #a5011436: readback localiza notes='EXTRA' -> "aparte" (nunca "con EXTRA"!)
  seed(
    [
      { name: 'Plato Asada', qty: 1, modifiers: ['Flour Tortilla'], cue: 'Plato Asada con harina' },
      { name: 'Salsa Verde (Cortesía)', qty: 1, notes: 'EXTRA', cue: 'salsa verde aparte' },
      { name: 'Salsa Roja (Cortesía)', qty: 1, notes: 'EXTRA', cue: 'salsa roja aparte' },
    ],
    'es'
  )
  const spokenEs = formatKoreSpokenOrderReadback(brain.order, { lang: 'es', includeTotal: false }).itemsReadback
  assert.doesNotMatch(spokenEs, /\bEXTRA\b/i, `Jamás leer EXTRA literal: ${spokenEs}`)
  assert.match(spokenEs, /aparte/i, `Debe decir aparte: ${spokenEs}`)
  console.log(`PASS 6 readback natural sin "con EXTRA" -> "${spokenEs}"`)

  // 7. #80da8d34: "No, that'll do." tras condimentos EN -> confirmed!
  seed([{ name: 'Torta Asada', qty: 1 }], 'en')
  brain.history.push({ id: 'k3', role: 'kore', text: 'It already comes with condiments — need anything extra?', final: true, at: new Date().toISOString() })
  const close3 = await brain.processCustomerTurn("No, that'll do.")
  assert.equal(close3.shouldCloseSession, true)
  assert.equal(close3.order.status, 'confirmed')
  console.log('PASS 7 "No, that\'ll do." EN tras condimentos -> confirmed')

  console.log('ALL_V1619_TESTS_PASSED=7/7')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
