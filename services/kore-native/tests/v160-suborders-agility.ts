/**
 * @module services/kore-native/tests/v160-suborders-agility
 * @description Suite permanente de regresión determinista para `TEG-KoreNative v1.6.0` (Tacos Gavilan):
 *   sub-órdenes deterministas `expectedSubOrders`/`activeSubOrder` (`1..4`, sin `[Orden N]` en `line.notes`),
 *   reafirmación anti-duplicado `#1165`, cancelación de Orden 2+ (`cancelSplitOrder2`), strip Spanglish `#1160`,
 *   modo ágil `fast_sendoff` (`<= 3` líneas / `<= 6` piezas), contrato `NEXT_SUBORDER_RE`,
 *   `startNextSubOrderFromOutside`, `consolidateIdenticalOrderLines`, `rebuildKoreOrderFromMenu` y flag
 *   conservador `KORE_AUTO_DEFAULT_REGULAR` (default `false`).
 *
 * @businessRules
 * - Ejecuta contra el menú vivo de `#6 LA Central` en modo 100 % solo lectura (0 escrituras DB, 0 gasto Gemini).
 * - Todo monto se valida en centavos enteros (`USD`). Día laboral PT `06:00 AM–05:59 AM`.
 * - Cero `[Orden 1]` / `[Orden 2]` en `line.notes`; la pertenencia vive únicamente en `line.subOrder`.
 *
 * @dataFlow
 * - `.env.local` (opcional) -> `KoreOrderBrain.init()` (solo lectura) + utilidades puras -> `node:assert/strict`.
 *
 * @notes
 * - Ejecutar con: `npx tsx services/kore-native/tests/v160-suborders-agility.ts`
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

import {
  applyKoreTool,
  consolidateIdenticalOrderLines,
  createKoreOrderState,
  rebuildKoreOrderFromMenu,
} from '../../../lib/drive-thru-kore-order'
import { KoreOrderBrain } from '../engine/order-brain'
import { buildConsolidatedConfirmScriptPure } from '../engine/spoken-formatter'
import { NEXT_SUBORDER_RE } from '../engine/sub-order-state'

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
  // ─── 1. NEXT_SUBORDER_RE contract (reused by index.ts) ───
  await test('NEXT_SUBORDER_RE-positives-and-negatives', () => {
    const positives = [
      'otra orden',
      'en otra orden',
      'una orden más',
      'Give me another order, please.',
      'another order',
      'one more order',
      'next order',
      'segunda orden',
      'tercera orden',
      'cuarta orden',
      'orden 2',
      'order 3',
      'en otra orden separada',
      'separate order two',
      'No, dame otra orden',
    ]
    for (const s of positives) {
      assert.equal(NEXT_SUBORDER_RE.test(s), true, `Expected NEXT_SUBORDER_RE to match: "${s}"`)
    }
    const negatives = [
      'otro burrito',
      'una orden de guacamole',
      'una orden de tacos',
      'cancelar la segunda orden',
      'no second order',
      'solo la primera orden',
      'just the first order',
      'ya no quiero la segunda',
      'skip the second order',
      'dos tacos de asada',
      'tengo una orden de doordash',
      'es todo gracias',
    ]
    for (const s of negatives) {
      assert.equal(NEXT_SUBORDER_RE.test(s), false, `Expected NEXT_SUBORDER_RE NOT to match: "${s}"`)
    }
  })

  // ─── 2. Default state & env flag guard ───
  await test('STATE-defaults-and-autoDefaultRegular-flag', () => {
    const st = createKoreOrderState()
    assert.equal(st.expectedSubOrders, 1)
    assert.equal(st.activeSubOrder, 1)
    assert.equal(process.env.KORE_AUTO_DEFAULT_REGULAR === '1', false)
  })

  // ─── 3. Live #6 LA Central deterministic tests ───
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!supabaseUrl || !supabaseServiceKey) {
    console.warn('WARN: Skipping live #6 LA Central tests (missing Supabase env vars)')
    if (failed > 0) process.exit(1)
    console.log(`\nDONE (pure tests only): ${passed} passed, ${failed} failed`)
    return
  }

  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'DISABLED_V160_REGRESSION',
    supabaseUrl,
    supabaseServiceKey,
  })
  await brain.init()
  ;(brain as unknown as { runStructuredLlmBrain: () => Promise<never> }).runStructuredLlmBrain = async () => {
    throw new Error('__FELL_THROUGH_TO_LLM__')
  }
  const tueNow = new Date('2026-12-22T18:00:00-08:00')

  // Consolidate invariant: NEVER merge Orden 1 and Orden 2
  await test('CONSOLIDATE-never-merges-different-subOrders', () => {
    let st = createKoreOrderState()
    st.expectedSubOrders = 2
    st.activeSubOrder = 1
    st = applyKoreTool(st, brain.menu, 'add_item', { item_name: 'Taco Asada', quantity: 2 }).state
    st.activeSubOrder = 2
    st = applyKoreTool(st, brain.menu, 'add_item', { item_name: 'Taco Asada', quantity: 2 }).state
    assert.equal(st.lines.length, 2)
    assert.equal(st.lines[0].subOrder, 1)
    assert.equal(st.lines[1].subOrder, 2)
    assert.equal(st.lines[0].notes, undefined)
    assert.equal(st.lines[1].notes, undefined)
    const consolidated = consolidateIdenticalOrderLines(st)
    assert.equal(consolidated.lines.length, 2, 'Orden 1 and Orden 2 must NEVER merge!')

    // Same subOrder DOES merge
    st.activeSubOrder = 2
    st = applyKoreTool(st, brain.menu, 'add_item', { item_name: 'Taco Asada', quantity: 1 }).state
    const consolidatedSame = consolidateIdenticalOrderLines(st)
    assert.equal(consolidatedSame.lines.length, 2)
    assert.equal(consolidatedSame.lines.find((l) => l.subOrder === 1)?.quantity, 2)
    assert.equal(consolidatedSame.lines.find((l) => l.subOrder === 2)?.quantity, 3)

    // Undefined subOrder equals 1 and must NOT merge with subOrder 2
    const legacyState = createKoreOrderState()
    const l1 = { ...st.lines[0] }
    delete l1.subOrder
    const l2 = { ...st.lines[1], lineId: 'L2', subOrder: 2 }
    const consLegacy = consolidateIdenticalOrderLines({ ...legacyState, lines: [l1, l2] })
    assert.equal(consLegacy.lines.length, 2)
  })

  // rebuildKoreOrderFromMenu preserves & validates subOrder / expectedSubOrders / activeSubOrder
  await test('REBUILD-preserves-and-validates-subOrder-fields', () => {
    let st = createKoreOrderState()
    st.expectedSubOrders = 3
    st.activeSubOrder = 1
    st = applyKoreTool(st, brain.menu, 'add_item', { item_name: 'Taco Asada', quantity: 2 }).state
    st.activeSubOrder = 2
    st = applyKoreTool(st, brain.menu, 'add_item', { item_name: 'Champurrado', quantity: 1 }).state
    const rebuilt = rebuildKoreOrderFromMenu(st, brain.menu)
    assert.equal(rebuilt.errors.length, 0)
    assert.equal(rebuilt.state?.expectedSubOrders, 3)
    assert.equal(rebuilt.state?.activeSubOrder, 2)
    assert.equal(rebuilt.state?.lines[0].subOrder, 1)
    assert.equal(rebuilt.state?.lines[1].subOrder, 2)

    const bad = rebuildKoreOrderFromMenu(
      { ...st, lines: [{ ...st.lines[0], subOrder: 5 }] },
      brain.menu
    )
    assert.ok(bad.errors.some((e) => e.includes('invalid subOrder')))
  })

  // end_session deterministic block when expectedSubOrders=2 & activeSubOrder=1
  await test('END_SESSION-blocks-premature-close-when-subOrder-pending', () => {
    let st = createKoreOrderState()
    st.expectedSubOrders = 2
    st.activeSubOrder = 1
    st = applyKoreTool(st, brain.menu, 'add_item', { item_name: 'Taco Asada', quantity: 2 }).state
    const blocked = applyKoreTool(st, brain.menu, 'end_session', { reason: 'done' }, { lang: 'es' })
    assert.equal((blocked.result as Record<string, unknown>).ok, false)
    assert.equal((blocked.result as Record<string, unknown>).error_code, 'pending_second_separate_order')
  })

  // #1162 + #1165: 2 separate orders, Burrito/Quesadilla in Order 1, "Eso." advances to Order 2,
  // "Give me another order" never re-sends to window, 4 Buche + 2 Lengua in Order 2, "Sí, dos tacos de lengua" NO dup!
  await test('1162-1165-two-separate-orders-clean-notes-and-reaffirm', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('dos órdenes separadas').catch((e: unknown) => {
      if (!(e instanceof Error) || !e.message.includes('__FELL_THROUGH_TO_LLM__')) throw e
    })
    assert.equal(brain.order.expectedSubOrders, 2)
    assert.equal(brain.order.activeSubOrder, 1)

    await brain.processCustomerTurn('un burrito de asada')
    await brain.processCustomerTurn('regular')
    await brain.processCustomerTurn('una quesadilla de pollo')
    await brain.processCustomerTurn('regular')
    assert.equal(brain.order.lines.length, 2)
    for (const l of brain.order.lines) {
      assert.equal(l.subOrder, 1)
      assert.doesNotMatch(l.notes || '', /\[Orden/i)
    }

    const rAdv = await brain.processCustomerTurn('Eso.')
    assert.equal(rAdv.shouldCloseSession, false, '"Eso." must advance to Order 2 without closing!')
    assert.equal(brain.order.activeSubOrder, 2)
    assert.match(rAdv.replyText, /orden 1/i)
    assert.match(rAdv.replyText, /segunda orden/i)

    // Repeat "Give me another order" while already on Order 2 must NOT jump to Order 3 or send to window
    const rConfirmAgain = await brain.processCustomerTurn('cuatro tacos de buche')
    assert.equal(rConfirmAgain.order.lines[2].subOrder, 2)
    assert.equal(rConfirmAgain.order.lines[2].quantity, 4)

    const rLengua = await brain.processCustomerTurn('dos tacos de lengua')
    assert.equal(rLengua.order.lines[3].subOrder, 2)
    assert.equal(rLengua.order.lines[3].quantity, 2)

    const rReaffirm = await brain.processCustomerTurn('Sí, dos tacos de lengua')
    assert.equal(rReaffirm.order.lines[3].quantity, 2, '#1165 reaffirmation must NOT duplicate!')
    assert.ok(rReaffirm.toolsExecuted.some((t) => t.startsWith('add_item:fast_reaffirm_same_qty')))
    for (const l of rReaffirm.order.lines) {
      assert.doesNotMatch(l.notes || '', /\[Orden/i)
    }

    const rDone = await brain.processCustomerTurn('Es todo.')
    assert.equal(rDone.shouldCloseSession, true)
    assert.equal(rDone.order.lines.length, 4)
    assert.deepEqual(
      rDone.order.lines.map((l) => l.subOrder),
      [1, 1, 2, 2]
    )
    // Never uses bare fast_sendoff on split orders
    assert.doesNotMatch(rDone.replyText, /^¡Perfecto, muchas gracias, pase a la ventanilla por favor!$/)
  })

  // Confirmed Order 1 -> "Give me another order, please." reopens cleanly without re-sending to window
  await test('CONFIRMED-give-me-another-order-never-resends', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('two asada tacos')
    const r1 = await brain.processCustomerTurn("That's it.")
    assert.equal(r1.shouldCloseSession, true)
    assert.equal(brain.order.status, 'confirmed')

    const rReopen = await brain.processCustomerTurn('Give me another order, please.')
    assert.equal(rReopen.shouldCloseSession, false)
    assert.equal(brain.order.status, 'building')
    assert.equal(brain.order.expectedSubOrders, 2)
    assert.equal(brain.order.activeSubOrder, 2)
    assert.equal(brain.order.lines[0].subOrder, 1)
    assert.doesNotMatch(rReopen.replyText, /window|ventanilla/i)

    // Ordering the exact same 2 asada tacos in Order 2 MUST add a new line, NOT reaffirm Order 1!
    const r2 = await brain.processCustomerTurn('two asada tacos')
    assert.equal(r2.order.lines.length, 2)
    assert.equal(r2.order.lines[0].subOrder, 1)
    assert.equal(r2.order.lines[1].subOrder, 2)
    assert.equal(consolidateIdenticalOrderLines(r2.order).lines.length, 2)
  })

  // startNextSubOrderFromOutside contract test
  await test('EXTERNAL-startNextSubOrderFromOutside-reopens-confirmed', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('dos tacos de asada')
    await brain.processCustomerTurn('es todo')
    assert.equal(brain.order.status, 'confirmed')
    assert.equal(brain.startNextSubOrderFromOutside('otra orden'), true)
    assert.equal(brain.order.status, 'building')
    assert.equal(brain.order.expectedSubOrders, 2)
    assert.equal(brain.order.activeSubOrder, 2)
    assert.equal(brain.order.lines[0].subOrder, 1)
    assert.equal(brain.startNextSubOrderFromOutside('dos tacos de asada'), false)
  })

  // cancelSplitOrder2 MUST purge already-added Order 2 lines
  await test('CANCEL-SPLIT-ORDER-2-purges-order-2-lines', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('dos órdenes separadas').catch((e: unknown) => {
      if (!(e instanceof Error) || !e.message.includes('__FELL_THROUGH_TO_LLM__')) throw e
    })
    await brain.processCustomerTurn('dos tacos de asada')
    await brain.processCustomerTurn('es todo')
    assert.equal(brain.order.activeSubOrder, 2)
    await brain.processCustomerTurn('tres tacos de pollo')
    assert.equal(brain.order.lines.length, 2)
    assert.equal(brain.order.lines[1].subOrder, 2)

    const rCancel = await brain.processCustomerTurn('cancelar la segunda orden')
    assert.equal(rCancel.shouldCloseSession, true)
    assert.equal(rCancel.order.lines.length, 1)
    assert.equal(rCancel.order.lines[0].name, 'Taco Asada')
    assert.equal(rCancel.order.expectedSubOrders, 1)
    assert.equal(rCancel.order.activeSubOrder, 1)
  })

  // 3 separate orders: 1 -> 2 -> 3
  await test('THREE-SEPARATE-ORDERS-1-2-3-and-cancel-3', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('tres órdenes separadas').catch((e: unknown) => {
      if (!(e instanceof Error) || !e.message.includes('__FELL_THROUGH_TO_LLM__')) throw e
    })
    assert.equal(brain.order.expectedSubOrders, 3)
    assert.equal(brain.order.activeSubOrder, 1)
    await brain.processCustomerTurn('un champurrado')
    const rTo2 = await brain.processCustomerTurn('es todo')
    assert.equal(rTo2.shouldCloseSession, false)
    assert.equal(brain.order.activeSubOrder, 2)
    await brain.processCustomerTurn('dos tacos de asada')
    const rTo3 = await brain.processCustomerTurn('eso')
    assert.equal(rTo3.shouldCloseSession, false)
    assert.equal(brain.order.activeSubOrder, 3)
    await brain.processCustomerTurn('una horchata mediana')
    assert.deepEqual(brain.order.lines.map((l) => l.subOrder), [1, 2, 3])
    const rFinal = await brain.processCustomerTurn('es todo')
    assert.equal(rFinal.shouldCloseSession, true)
    assert.equal(rFinal.order.lines.length, 3)

    // Cancel 3rd keeps 1 & 2
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('tres órdenes separadas').catch((e: unknown) => {
      if (!(e instanceof Error) || !e.message.includes('__FELL_THROUGH_TO_LLM__')) throw e
    })
    await brain.processCustomerTurn('un champurrado')
    await brain.processCustomerTurn('es todo')
    await brain.processCustomerTurn('dos tacos de asada')
    await brain.processCustomerTurn('es todo')
    await brain.processCustomerTurn('tres tacos de pollo')
    const rC3 = await brain.processCustomerTurn('cancelar la tercera orden')
    assert.equal(rC3.shouldCloseSession, true)
    assert.equal(rC3.order.lines.length, 2)
    assert.deepEqual(rC3.order.lines.map((l) => l.subOrder), [1, 2])
  })

  // pending-resolver alsoDone inside Order 1 advances to Order 2 instead of closing
  await test('PENDING-RESOLVER-alsoDone-advances-subOrder', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('dos órdenes separadas').catch((e: unknown) => {
      if (!(e instanceof Error) || !e.message.includes('__FELL_THROUGH_TO_LLM__')) throw e
    })
    await brain.processCustomerTurn('una horchata')
    assert.equal(brain.pending?.kind, 'drink_size')
    const r = await brain.processCustomerTurn('mediana, es todo')
    assert.equal(r.shouldCloseSession, false)
    assert.equal(brain.order.activeSubOrder, 2)
    assert.equal(brain.order.lines[0].subOrder, 1)
    assert.match(r.replyText, /segunda orden/i)
  })

  // #1160 Spanglish fast-path strip (0 ms)
  await test('1160-spanglish-puedo-agarrar-fast-path', async () => {
    const cases: Array<[string, string, number]> = [
      ['Hola, ¿puedo agarrar un champurrado?', 'Champurrado', 1],
      ['¿Puedo ordenar dos tacos de asada?', 'Taco Asada', 2],
      ['Puedo llevar una horchata mediana', 'Medium Horchata', 1],
      ['Puedo tener un burrito de frijoles', 'Burrito Rice/Beans', 1],
      ['Puedo tomar dos sopes de asada', 'Sope Asada', 2],
    ]
    for (const [text, expectedName, expectedQty] of cases) {
      brain.resetForNewCar(tueNow)
      const r = await brain.processCustomerTurn(text)
      assert.equal(r.usedFastPath, true, `Expected fast-path for "${text}"`)
      assert.equal(r.order.lines.length, 1, `Expected 1 line for "${text}"`)
      assert.equal(r.order.lines[0].name, expectedName)
      assert.equal(r.order.lines[0].quantity, expectedQty)
    }
  })

  // fast_sendoff agility: <= 3 lines / <= 6 pieces clean
  await test('FAST-SENDOFF-3-lines-6-pieces-boundary', () => {
    const build = (items: Array<[string, number]>, extra?: { expectedSubOrders?: number }) => {
      let st = createKoreOrderState()
      if (extra?.expectedSubOrders) st.expectedSubOrders = extra.expectedSubOrders
      for (const [nm, qty] of items) {
        st = applyKoreTool(st, brain.menu, 'add_item', { item_name: nm, quantity: qty }).state
      }
      return buildConsolidatedConfirmScriptPure({
        order: st,
        taxRatePct: brain.taxRatePct,
        lang: 'es',
        askedTotal: false,
        sessionNow: tueNow,
        turnStartLineIds: new Set(st.lines.map((l) => l.lineId)),
        hadCorrectionOrEditInSession: false,
        hadConfusionOrRepeatInSession: false,
        activeSplitOrderIndex: null,
      }).script
    }

    const bareEs = '¡Perfecto, muchas gracias, pase a la ventanilla por favor!'
    assert.equal(build([['Champurrado', 1], ['Taco Asada', 1], ['Medium Horchata', 1]]), bareEs)
    assert.equal(build([['Taco Asada', 2], ['Taco Pastor', 2], ['Champurrado', 2]]), bareEs)
    // v1.6.25 fast-sendoff allows tacos (<=15) + <=2 drinks; 3 drinks triggers full readback
    assert.notEqual(build([['Taco Asada', 3], ['Taco Pastor', 2], ['Champurrado', 3]]), bareEs)
    // 4 non-taco-fast lines (includes a Burrito so matchesTacosFastRule is false) -> full readback
    assert.notEqual(build([['Burrito Asada', 1], ['Taco Pastor', 1], ['Champurrado', 1], ['Medium Horchata', 1]]), bareEs)
    // Multi-sub-order -> full readback
    assert.notEqual(build([['Taco Asada', 1], ['Champurrado', 1]], { expectedSubOrders: 2 }), bareEs)
  })

  // autoDefaultRegular conservative default=false vs flag=true
  await test('AUTO-DEFAULT-REGULAR-conservative-false-and-flag-true', async () => {
    brain.resetForNewCar(tueNow)
    assert.equal(brain.autoDefaultRegular, false)
    const rAsk = await brain.processCustomerTurn('un burrito de asada')
    assert.equal(brain.pending?.kind, 'tier')
    assert.match(rAsk.replyText, /regular o super/i)

    const prevFlag = process.env.KORE_AUTO_DEFAULT_REGULAR
    process.env.KORE_AUTO_DEFAULT_REGULAR = '1'
    try {
      const brainAuto = new KoreOrderBrain({
        storeId: 6,
        geminiApiKey: 'DISABLED_V160_REGRESSION',
        supabaseUrl,
        supabaseServiceKey,
      })
      await brainAuto.init()
      ;(brainAuto as unknown as { runStructuredLlmBrain: () => Promise<never> }).runStructuredLlmBrain = async () => {
        throw new Error('__FELL_THROUGH_TO_LLM__')
      }
      brainAuto.resetForNewCar(tueNow)
      assert.equal(brainAuto.autoDefaultRegular, true)
      const rAuto = await brainAuto.processCustomerTurn('un burrito de asada')
      assert.equal(brainAuto.pending, null)
      assert.equal(rAuto.order.lines[0].name, 'Burrito Asada')
    } finally {
      if (prevFlag === undefined) delete process.env.KORE_AUTO_DEFAULT_REGULAR
      else process.env.KORE_AUTO_DEFAULT_REGULAR = prevFlag
    }
  })

  // refreshOutOfStockIfNeeded uses getSessionNow()
  await test('STATIC-refreshOutOfStock-uses-getSessionNow', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/order-brain.ts'), 'utf8')
    assert.match(src, /const today = getPacificBusinessDate\(this\.getSessionNow\(\)\)/)
    assert.doesNotMatch(src, /args\.notes = appendNoteUnique\(args\.notes, `\[Orden/)
  })

  // ─── v1.6.1 Bug real 514af61e (08:42 PT): "de harina" sobre Burrito / Taco / Sope / Plato / Huevos Rancheros ───
  await test('514af61e-burrito-huevos-mexicana-champurrado-de-harina-0ms', async () => {
    brain.resetForNewCar(tueNow)
    brain.order = applyKoreTool(brain.order, brain.menu, 'add_item', {
      item_name: 'Burrito Huevos Mexicana',
      quantity: 1,
    }).state
    brain.order = applyKoreTool(brain.order, brain.menu, 'add_item', {
      item_name: 'Champurrado',
      quantity: 3,
    }).state
    const r = await brain.processCustomerTurn('de harina')
    assert.equal(r.usedFastPath, true)
    assert.equal(brain.pending, null)
    assert.match(r.replyText, /burritos ya van en tortilla de harina/i)
    assert.doesNotMatch(r.replyText, /ma[ií]z o de harina/i)
  })

  await test('514af61e-burrito-asada-harina-y-maiz-0ms', async () => {
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('un burrito de asada')
    await brain.processCustomerTurn('regular')
    const rFlour = await brain.processCustomerTurn('de harina')
    assert.equal(rFlour.usedFastPath, true)
    assert.equal(brain.pending, null)
    assert.match(rFlour.replyText, /burritos ya van en tortilla de harina/i)

    const rCorn = await brain.processCustomerTurn('de maíz')
    assert.equal(rCorn.usedFastPath, true)
    assert.equal(brain.pending, null)
    assert.match(rCorn.replyText, /solo se preparan en tortilla de harina/i)

    // English mirror
    brain.resetForNewCar(tueNow)
    await brain.processCustomerTurn('Can I get a regular asada burrito, please?')
    const rEn = await brain.processCustomerTurn('flour')
    assert.equal(rEn.usedFastPath, true)
    assert.equal(brain.pending, null)
    assert.match(rEn.replyText, /burritos already come in a flour tortilla/i)
  })

  await test('514af61e-buildSafeReplyFromToolError-real-modifierGroups', () => {
    const callErr = (
      code: string,
      msg: string,
      rawItem: string,
      args: Record<string, unknown>,
      customerText: string
    ) =>
      (
        brain as unknown as {
          buildSafeReplyFromToolError: (
            c: string,
            m: string,
            r: string,
            a: Record<string, unknown>,
            t: string
          ) => string
        }
      ).buildSafeReplyFromToolError(code, msg, rawItem, args, customerText)

    // Burrito Huevos Mexicana (update_item with rawItem='') + invalid_modifiers "Flour Tortilla"
    brain.resetForNewCar(tueNow)
    brain.order = applyKoreTool(brain.order, brain.menu, 'add_item', {
      item_name: 'Burrito Huevos Mexicana',
      quantity: 1,
    }).state
    const rBurr = callErr(
      'invalid_modifiers',
      'Modifier "Flour Tortilla" is not available on this item.',
      '',
      { line_id: 'L1', add_modifiers: ['Flour Tortilla'] },
      'de harina'
    )
    assert.equal(brain.pending, null)
    assert.match(rBurr, /burritos ya van en tortilla de harina/i)
    assert.doesNotMatch(rBurr, /ma[ií]z o de harina/i)

    // Taco Asada + flour
    brain.resetForNewCar(tueNow)
    brain.order = applyKoreTool(brain.order, brain.menu, 'add_item', { item_name: 'Taco Asada', quantity: 2 }).state
    const rTaco = callErr(
      'invalid_modifiers',
      'Modifier "Flour Tortilla" is not valid.',
      '',
      { line_id: 'L1' },
      'de harina'
    )
    assert.equal(brain.pending, null)
    assert.match(rTaco, /tacos solo van en tortilla de ma[ií]z/i)

    // Sope Asada + flour
    brain.resetForNewCar(tueNow)
    brain.order = applyKoreTool(brain.order, brain.menu, 'add_item', { item_name: 'Sope Asada', quantity: 1 }).state
    const rSope = callErr(
      'invalid_modifiers',
      'Modifier "Flour Tortilla" is not valid.',
      '',
      { line_id: 'L1' },
      'de harina'
    )
    assert.equal(brain.pending, null)
    assert.match(rSope, /sopes solo van en masa de ma[ií]z/i)

    // Plato Asada WITHOUT tortilla yet -> DOES ask Corn or Flour with real lineId='L1'
    brain.resetForNewCar(tueNow)
    const rawPlato = applyKoreTool(brain.order, brain.menu, 'add_item', {
      item_name: 'Plato Asada',
      quantity: 1,
    })
    assert.equal(rawPlato.result.ok, false)
    // Put a synthetic unsatisfied Plato line to simulate incomplete_order_items on an existing Plato line
    brain.order = {
      ...brain.order,
      lines: [
        {
          lineId: 'L1',
          itemGuid: brain.menu.find((m) => m.name === 'Plato Asada')!.guid,
          name: 'Plato Asada',
          category: 'Platos',
          quantity: 1,
          basePrice: 13.99,
          basePriceCents: 1399,
          unitPrice: 13.99,
          unitPriceCents: 1399,
          modifiers: [],
          lineTotal: 13.99,
          lineTotalCents: 1399,
        },
      ],
    }
    const rPlatoAsk = callErr(
      'incomplete_order_items',
      'Missing tortilla choice (corn or flour) for Plato Asada.',
      '',
      {},
      ''
    )
    assert.equal(brain.pending?.kind, 'tortilla')
    assert.equal(brain.pending?.rawDishName, 'Plato Asada')
    assert.equal(brain.pending?.lineId, 'L1')
    assert.match(rPlatoAsk, /ma[ií]z o de harina/i)

    // Plato Asada WITH Corn Tortilla ALREADY satisfied -> must NOT re-ask tortillas!
    brain.resetForNewCar(tueNow)
    const platoDoneOut = applyKoreTool(brain.order, brain.menu, 'add_item', {
      item_name: 'Plato Asada',
      quantity: 1,
      modifiers: ['Corn Tortilla'],
    })
    assert.equal(platoDoneOut.result.ok, true)
    brain.order = platoDoneOut.state
    const rPlatoDone = callErr(
      'invalid_modifiers',
      'Invalid modifier "extra tortilla" on Plato Asada.',
      '',
      { line_id: 'L1' },
      'de maíz'
    )
    assert.equal(brain.pending, null)
    assert.doesNotMatch(rPlatoDone, /ma[ií]z o de harina/i)

    // Stale pending='tortilla' on a Burrito inside pending-resolver MUST clear pending safely
    brain.resetForNewCar(tueNow)
    brain.order = applyKoreTool(brain.order, brain.menu, 'add_item', {
      item_name: 'Burrito Huevos Mexicana',
      quantity: 1,
    }).state
    brain.pending = {
      kind: 'tortilla',
      rawDishName: 'Burrito Huevos Mexicana',
      quantity: 1,
      lineId: 'L1',
      askedAtMs: Date.now(),
    }
  })

  await test('514af61e-plato-y-huevos-rancheros-aplican-tortilla-maiz-0ms', async () => {
    brain.resetForNewCar(tueNow)
    const platoItem = brain.menu.find((m) => m.name === 'Plato Asada')!
    brain.order = {
      ...brain.order,
      lines: [
        {
          lineId: 'L1',
          itemGuid: platoItem.guid,
          name: platoItem.name,
          category: platoItem.category,
          quantity: 1,
          basePrice: platoItem.price,
          basePriceCents: Math.round(platoItem.price * 100),
          unitPrice: platoItem.price,
          unitPriceCents: Math.round(platoItem.price * 100),
          modifiers: [],
          lineTotal: platoItem.price,
          lineTotalCents: Math.round(platoItem.price * 100),
        },
      ],
    }
    const rP = await brain.processCustomerTurn('de maíz')
    assert.equal(rP.usedFastPath, true)
    assert.ok(rP.order.lines[0].modifiers.some((m) => m.name === 'Corn Tortilla'))

    // Stale pending='tortilla' on Burrito cleared cleanly via pending-resolver
    brain.resetForNewCar(tueNow)
    brain.order = applyKoreTool(brain.order, brain.menu, 'add_item', {
      item_name: 'Burrito Huevos Mexicana',
      quantity: 1,
    }).state
    brain.pending = {
      kind: 'tortilla',
      rawDishName: 'Burrito Huevos Mexicana',
      quantity: 1,
      lineId: 'L1',
      askedAtMs: Date.now(),
    }
    const rGuard = await brain.processCustomerTurn('de harina')
    assert.equal(brain.pending, null)
    assert.match(rGuard.replyText, /burritos ya van en tortilla de harina/i)
    assert.ok(rGuard.toolsExecuted.includes('guard:tortilla_pending_on_burrito'))
  })

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
