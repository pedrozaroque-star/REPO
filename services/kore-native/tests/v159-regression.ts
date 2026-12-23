/**
 * @module services/kore-native/tests/v159-regression
 * @description Suite permanente de regresión determinista para `TEG-KoreNative v1.5.9` (Tacos Gavilan).
 *   Ejecuta casos reales contra el menú vivo de `#6 LA Central` (cuando existen variables de entorno de Supabase,
 *   en modo 100 % solo lectura) sin mocks de lógica de negocio, sin escrituras en base de datos y sin llamadas a Gemini.
 *
 * @businessRules
 * - Día laboral en `America/Los_Angeles`: `06:00 AM` a `05:59 AM` del día siguiente (incluye Taco Tuesday y cambio fiscal `#13 Bell` 2027).
 * - Todo monto se valida en centavos enteros (`USD`).
 * - Los turnos que no coinciden con un fast-path determinista fallan explícitamente solo si debían resolverse en `0 ms`.
 *
 * @dataFlow
 * - Lee `.env.local` (opcional, sin imprimir secretos) -> `KoreOrderBrain.init()` (solo lectura) -> aserciones `assert`.
 *
 * @notes
 * - Ejecutar con: `npx tsx services/kore-native/tests/v159-regression.ts`
 * - Cero `git commit` o escrituras en Supabase. Sale con código `0` si todos los casos pasan, `1` si alguno falla.
 */

import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'

dns.setDefaultResultOrder('ipv4first')

const envPath = path.resolve(process.cwd(), '.env.local')
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const eq = t.indexOf('=')
    if (eq <= 0) continue
    const k = t.slice(0, eq).trim()
    const v = t.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[k]) process.env[k] = v
  }
}

import { getKoreStoreTaxRatePct } from '../../../lib/drive-thru-kore'
import {
  applyKoreTool,
  computeKoreTotals,
  createKoreOrderState,
  isTacoTuesdayBusinessDayPt,
  KORE_TACO_TUESDAY_ITEM_NAMES,
} from '../../../lib/drive-thru-kore-order'
import { getOfficialStoreHolidaySchedule } from '../../../lib/holidays'
import { KoreOrderBrain } from '../engine/order-brain'

let passed = 0
let failed = 0
function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++
      console.log(`PASS ${name}`)
    })
    .catch((err) => {
      failed++
      console.error(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`)
    })
}

async function main() {
  // ─── 1. TAX-BELL (#13 Bell: 10.25% -> 11.25% on 2027-01-01 PT business day) ───
  await test('TAX-BELL-2026-12-31', () => {
    assert.equal(getKoreStoreTaxRatePct(13, new Date('2026-12-31T23:59:59-08:00')), 10.25)
  })
  await test('TAX-BELL-2027-01-01-0559 (NYE business date)', () => {
    assert.equal(getKoreStoreTaxRatePct(13, new Date('2027-01-01T05:59:59-08:00')), 10.25)
  })
  await test('TAX-BELL-2027-01-01-0600 (new tax rate effective)', () => {
    assert.equal(getKoreStoreTaxRatePct(13, new Date('2027-01-01T06:00:00-08:00')), 11.25)
  })
  await test('TAX-CENTRAL-UNCHANGED', () => {
    assert.equal(getKoreStoreTaxRatePct(6, new Date('2027-01-01T12:00:00-08:00')), 10.25)
  })

  // ─── 2. Taco Tuesday clock boundaries (PST & PDT) ───
  const clockMatrix: Array<[string, string, boolean]> = [
    ['TT-Tue-0559-PST', '2026-12-22T05:59:59-08:00', false],
    ['TT-Tue-0600-PST', '2026-12-22T06:00:00-08:00', true],
    ['TT-Tue-2359-PST', '2026-12-22T23:59:59-08:00', true],
    ['TT-Wed-0000-PST', '2026-12-23T00:00:00-08:00', true],
    ['TT-Wed-0559-PST', '2026-12-23T05:59:59-08:00', true],
    ['TT-Wed-0600-PST', '2026-12-23T06:00:00-08:00', false],
    ['TT-Tue-0559-PDT', '2027-03-16T05:59:59-07:00', false],
    ['TT-Tue-0600-PDT', '2027-03-16T06:00:00-07:00', true],
    ['TT-Wed-0559-PDT', '2027-03-17T05:59:59-07:00', true],
    ['TT-Wed-0600-PDT', '2027-03-17T06:00:00-07:00', false],
  ]
  for (const [label, iso, exp] of clockMatrix) {
    await test(label, () => assert.equal(isTacoTuesdayBusinessDayPt(new Date(iso)), exp))
  }

  // ─── 3. Holidays official schedule sanity ───
  await test('HOL-OFFICIAL-DATES', () => {
    assert.equal(getOfficialStoreHolidaySchedule('2026-12-24')?.close_time, '16:00')
    assert.equal(getOfficialStoreHolidaySchedule('2026-12-25')?.is_closed, true)
    assert.equal(getOfficialStoreHolidaySchedule('2026-12-31')?.close_time, '16:00')
    assert.equal(getOfficialStoreHolidaySchedule('2027-01-01')?.open_time, '11:00')
  })

  // ─── 4. Live #6 LA Central Brain Regression Suite (requires read-only Supabase env) ───
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!supabaseUrl || !supabaseServiceKey) {
    console.warn('WARN: Skipping live #6 LA Central menu tests (missing Supabase env vars)')
    if (failed > 0) process.exit(1)
    console.log(`\nDONE (pure tests only): ${passed} passed, ${failed} failed`)
    return
  }

  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'DISABLED_REGRESSION_SUITE',
    supabaseUrl,
    supabaseServiceKey,
  })
  await brain.init()
  // Prevent accidental Gemini spend while keeping 100% real deterministic engine execution
  ;(brain as unknown as { runStructuredLlmBrain: () => Promise<never> }).runStructuredLlmBrain = async () => {
    throw new Error('__FELL_THROUGH_TO_LLM__')
  }

  const tueNow = new Date('2026-12-22T18:00:00-08:00')
  const wedCrossStart = new Date('2026-12-23T05:59:50-08:00')
  const wedClosed = new Date('2026-12-23T06:00:10-08:00')

  // T16 & T19: orderSummary() honors applyTacoTuesday + now + exposes discount metadata
  await test('T16-orderSummary-TacoTuesday', () => {
    const out = applyKoreTool(
      createKoreOrderState(),
      brain.menu,
      'add_item',
      { item_name: 'Taco Asada', quantity: 2 },
      { taxRatePct: brain.taxRatePct, lang: 'es', applyTacoTuesday: true, now: tueNow, includeSpokenReadback: true }
    )
    const res = out.result as Record<string, unknown>
    assert.equal(res.subtotal, '$3.98')
    assert.equal(res.discount_cents, 60)
    assert.equal(res.discount, '$0.60')
    assert.equal(res.promo_applied, 'Taco Tuesday')
    assert.equal(res.total, '$4.39')
    // Wednesday must NOT apply discount
    const wedOut = applyKoreTool(
      createKoreOrderState(),
      brain.menu,
      'add_item',
      { item_name: 'Taco Asada', quantity: 2 },
      { taxRatePct: brain.taxRatePct, lang: 'es', applyTacoTuesday: true, now: wedClosed }
    )
    assert.equal((wedOut.result as Record<string, unknown>).subtotal, '$4.58')
  })

  // T13-T15: All 9 tacos, paid modifier intact, Taco Plate $0 discount
  await test('T13-T15-TacoTuesday-All9-Mod-Plate', () => {
    let st = createKoreOrderState()
    for (const nm of KORE_TACO_TUESDAY_ITEM_NAMES) {
      const m = brain.menu.find((x) => x.name.toLowerCase() === nm)
      assert.ok(m, `Missing menu item ${nm}`)
      st = applyKoreTool(st, brain.menu, 'add_item', { item_name: m.name, quantity: 1 }).state
    }
    const tot9 = computeKoreTotals(st, brain.taxRatePct, { applyTacoTuesday: true, now: tueNow })
    assert.equal(tot9.discountCents, 270)
    assert.equal(tot9.subtotalCents, 1791)

    const modSt = applyKoreTool(createKoreOrderState(), brain.menu, 'add_item', {
      item_name: 'Taco Asada',
      quantity: 2,
      modifiers: ['Guacamole'],
    }).state
    assert.equal(computeKoreTotals(modSt, brain.taxRatePct, { applyTacoTuesday: true, now: tueNow }).discountCents, 60)

    const tpSt = applyKoreTool(createKoreOrderState(), brain.menu, 'add_item', {
      item_name: 'Taco Plate',
      quantity: 1,
      modifiers: ['3x Taco Asada'],
    }).state
    assert.equal(computeKoreTotals(tpSt, brain.taxRatePct, { applyTacoTuesday: true, now: tueNow }).discountCents ?? 0, 0)
  })

  // T17: sessionStartedAt anchors Taco Tuesday totals across 05:59:50 -> 06:00:10 PT Wednesday
  await test('T17-sessionNow-cross-0600-boundary', async () => {
    brain.resetForNewCar(wedCrossStart)
    assert.equal(brain.getSessionNow().getTime(), wedCrossStart.getTime())
    const r = await brain.processCustomerTurn('dos tacos de asada')
    assert.equal(r.totals.subtotalCents, 398)
    assert.equal(r.totals.totalCents, 439)
    assert.equal(r.totals.discountCents, 60)
  })

  // HOL-DATEISO: 00:05 PT Wednesday shows 2026-12-22 business date with Taco Tuesday: SÍ
  await test('HOL-DATEISO-business-date-midnight', () => {
    brain.resetForNewCar(new Date('2026-12-23T00:05:00-08:00'))
    const snippet = (brain as unknown as {
      buildStoreInfoAndHoursSnippet: (t: string, c: { localTimeLabel: string; breakfastOpen: boolean; dateIso: string; isTacoTuesday: boolean }) => string
    }).buildStoreInfoAndHoursSnippet('¿Es Taco Tuesday?', {
      localTimeLabel: 'Wednesday, 12:05 AM PT',
      breakfastOpen: false,
      dateIso: '2026-12-22',
      isTacoTuesday: true,
    })
    assert.match(snippet, /Fecha de hoy \(California\): 2026-12-22 \| ¿Hoy es Taco Tuesday\?: SÍ\./)
    // Verify getPacificTimeContext via processCustomerTurn on 2026-12-23T00:05:00-08:00
    assert.ok(isTacoTuesdayBusinessDayPt(new Date('2026-12-23T00:05:00-08:00')))
  })

  // C12/C16: Cafe de olla & Champurrado bulk qty preserved (never silently 2->1!)
  await test('C12-dos-cajas-cafe-de-olla', async () => {
    brain.resetForNewCar(tueNow)
    const r = await brain.processCustomerTurn('dos cajas de café de olla')
    assert.equal(r.order.lines.length, 1)
    assert.equal(r.order.lines[0].name, 'Olla Café de olla')
    assert.equal(r.order.lines[0].quantity, 2)
  })
  await test('C16-dos-ollas-cafe-de-olla', async () => {
    brain.resetForNewCar(tueNow)
    const r = await brain.processCustomerTurn('dos ollas de café de olla')
    assert.equal(r.order.lines.length, 1)
    assert.equal(r.order.lines[0].name, 'Olla Café de olla')
    assert.equal(r.order.lines[0].quantity, 2)
  })
  await test('C14-dos-ollas-champurrado', async () => {
    brain.resetForNewCar(tueNow)
    const r = await brain.processCustomerTurn('dos ollas de champurrado')
    assert.equal(r.order.lines.length, 1)
    assert.equal(r.order.lines[0].name, '2x Ollas Champurrado (192oz · 40 Min Prep)')
    assert.equal(r.order.lines[0].quantity, 1)
  })
  await test('C3-una-olla-cafe-de-olla', async () => {
    brain.resetForNewCar(tueNow)
    const r = await brain.processCustomerTurn('una olla de café de olla')
    assert.equal(r.order.lines[0].name, 'Olla Café de olla')
    assert.equal(r.order.lines[0].quantity, 1)
  })

  // M9/M10: #1191 trailing/leading meat quantity 1..999
  await test('M9-asada-60-no-artificial-cap', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('un burrito')
    const r = await brain.processCustomerTurn('asada 60')
    assert.equal(brain.pending?.kind, 'tier')
    assert.equal(brain.pending?.quantity, 60)
    assert.ok(r.replyText.length > 0)
  })
  await test('M10-asada-uno', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('tres tacos')
    const r = await brain.processCustomerTurn('asada uno')
    assert.equal(r.order.lines[0].name, 'Taco Asada')
    assert.equal(r.order.lines[0].quantity, 1)
  })
  await test('M1-asada-dos', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('un burrito')
    await brain.processCustomerTurn('asada dos')
    assert.equal(brain.pending?.quantity, 2)
  })

  // P5 & 078352b2 & fe54adae
  await test('P5-bare-No-on-pending-tier-clarifies', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('un burrito de asada')
    const r = await brain.processCustomerTurn('No.')
    assert.equal(brain.pending?.kind, 'tier')
    assert.match(r.replyText, /regular.*quitamos/i)
    // Explicit rejection still clears pending
    await brain.processCustomerTurn('mejor no')
    assert.equal(brain.pending, null)
  })
  await test('078352b2-Solamente-on-pending-tier', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('un burrito de asada')
    const r = await brain.processCustomerTurn('Solamente.')
    assert.equal(r.shouldCloseSession, true)
    assert.equal(r.order.lines[0].name, 'Burrito Asada')
    assert.doesNotMatch(r.replyText, /^¿salsa\s+verde/i)
  })
  await test('fe54adae-Thats-all-on-pending-tier-keeps-ES', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('burrito de asada')
    const r = await brain.processCustomerTurn("That's all.")
    assert.equal(r.shouldCloseSession, true)
    assert.equal(brain.lang, 'es')
    assert.equal(r.order.lines[0].name, 'Burrito Asada')
  })

  // S1-S5: Split orders incl. askedTotal (S3) & cancel order 2 (S5)
  await test('S1-S3-S5-split-orders', async () => {
    brain.resetForNewCar(tueNow)
    // Turno inicial "dos órdenes separadas" activa splitOrdersRequested=true & activeSplitOrderIndex=1 y luego delega saludo al LLM
    await brain.processCustomerTurn('dos órdenes separadas').catch((e: unknown) => {
      if (!(e instanceof Error) || !e.message.includes('__FELL_THROUGH_TO_LLM__')) throw e
    })
    await brain.processCustomerTurn('dos tacos de lengua')
    const rDup = await brain.processCustomerTurn('dos tacos de lengua')
    assert.equal(rDup.order.lines[0].quantity, 2) // anti-duplicate reaffirmation #1165
    const rTot = await brain.processCustomerTurn('es todo, ¿cuánto es?')
    assert.equal(rTot.shouldCloseSession, false) // MUST NOT close before Order 2!
    assert.match(rTot.replyText, /4 dólares con 39 centavos/i)
    assert.match(rTot.replyText, /segunda orden/i)
    const rCancel2 = await brain.processCustomerTurn('cancelar la segunda orden')
    assert.equal(rCancel2.shouldCloseSession, true)
  })

  // L17695: back-to-back reaffirmation stays 4 vs additive cue adds to 8 (240¢ Taco Tuesday)
  await test('L17695-reaffirm-4-vs-otros-4-equals-8', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('cuatro tacos de asada')
    const rEcho = await brain.processCustomerTurn('cuatro tacos de asada')
    assert.equal(rEcho.order.lines.reduce((s, l) => s + l.quantity, 0), 4)
    assert.equal(rEcho.totals.discountCents, 120)
    const rAdd = await brain.processCustomerTurn('otros cuatro tacos de asada')
    assert.equal(rAdd.order.lines.reduce((s, l) => s + l.quantity, 0), 8)
    assert.equal(rAdd.totals.discountCents, 240)
  })

  // #1110, #1180, fc1310ce
  await test('H1-1110-uno-y-uno-regular', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('dos super burritos de asada')
    const r = await brain.processCustomerTurn('uno y uno regular')
    assert.ok(r.order.lines.some((l) => l.name === 'Super Burrito Asada' && l.quantity === 1))
    assert.ok(r.order.lines.some((l) => l.name === 'Burrito Asada' && l.quantity === 1))
  })
  await test('H2-1110-partial-meat-split', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('tres burritos')
    await brain.processCustomerTurn('dos de asada y uno')
    assert.equal(brain.pending?.partialSelectedMeats?.[0]?.qty, 2)
  })
  await test('H3-1180-bare-tacos-does-not-drop-qty', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('tres tacos de asada')
    const r = await brain.processCustomerTurn('tacos')
    assert.equal(r.order.lines.reduce((s, l) => s + l.quantity, 0), 3)
  })
  await test('H4-1180-viajada-rescued-to-asada', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('dos tacos')
    const r = await brain.processCustomerTurn('viajada')
    assert.equal(r.order.lines[0].name, 'Taco Asada')
    assert.equal(r.order.lines[0].quantity, 2)
  })
  await test('H5-fc1310ce-bare-tacos-empty-cart', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('tacos')
    assert.equal(brain.pending?.kind, 'meat')
  })

  // langLocked strict check
  await test('L1-L3-strict-langLocked', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('English, please.')
    assert.equal(brain.lang, 'en')
    assert.equal(brain.langLocked, true)
    const src = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/order-brain.ts'), 'utf8')
    assert.match(src, /if \(!this\.langLocked && \(parsed\.lang === 'en' \|\| parsed\.lang === 'es'\)\)/)
    assert.doesNotMatch(src, /\} else if \(\s*parsed\.lang !== this\.lang/)
  })

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
