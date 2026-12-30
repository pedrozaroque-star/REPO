/**
 * @module services/kore-native/tests/v1651-audit-830pm-fixes
 * @description Suite determinista + pruebas reales con LLM (`npx tsx`) para `TEG-KoreNative v1.6.51`
 *   basada en los 5 hallazgos reales de la auditoría de las 8:30 PM (`2026-12-29`) en `#6 LA Central`:
 *   1) P0 `#1072` (`7bb3502f`): pedido aditivo con otra carne (`"No, that's okay, but can I get two al pastor?"`)
 *      convierte `update_item` en `add_item(2x Taco Pastor)` exacto y `ANTI_LIE(missing_claimed_item)` impide
 *      confirmar carnes ausentes del carrito (`$11.94` exacto con Taco Tuesday).
 *   2) P1 `#1080` (`ec10e772`): `"En otro plato, uno de asada y uno de buche."` y su recorte ASR
 *      `"plato uno de asada y uno de buche"` tras tacos sueltos se agregan como `Taco Asada` + `Taco Buche`
 *      con nota `'En otro plato'`, jamás `Plato Asada`/`Plato Buche`/`Taco Plate` ni pedir maíz/harina (`$9.95`).
 *   3) P1 Auto `#4` (`c1be2657`): `Contextual-ear(meat)` jamás reescribe `"ular"`/`"gular"`/`"uper"` a `"De pollo"`.
 *   4) P2 Auto `#8` (`d9659eea`): `formatKoreSpokenLineReadback` jamás lee `"green salsa with Cortesía"`.
 *   5) P2 Auto `#3` (`003b3ddf`): `shouldReverifyBareYesOnClosing` omite la re-verificación (~972 ms) tras
 *      `"¿Sería todo por hoy?"` / `"Is that everything?"`, pero la preserva tras `"Anything else?"` (`131428`).
 */

import dns from 'node:dns'
dns.setDefaultResultOrder('ipv4first')
import assert from 'node:assert/strict'
import path from 'node:path'
import '../engine/env'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import {
  isOutOfContextForActiveState,
  shouldReverifyBareYesOnClosing,
} from '../engine/contextual-ear'
import { KoreOrderBrain } from '../engine/order-brain'
import { isModifierOnlyTurn } from '../engine/modifier-extractor'
import {
  applyKoreTool,
  computeKoreTotals,
  createKoreOrderState,
  formatKoreSpokenLineReadback,
  formatKoreSpokenOrderReadback,
} from '../../../lib/drive-thru-kore-order'

type MockLlmAction = { tool: string; args?: Record<string, unknown> }

function makeMockBrainAi(responder: () => { lang?: 'es' | 'en'; actions?: MockLlmAction[]; reply?: string; clarify?: unknown }) {
  return {
    models: {
      generateContent: async () => {
        const payload = responder()
        return {
          text: JSON.stringify({
            lang: payload.lang ?? 'en',
            actions: payload.actions ?? [],
            reply: payload.reply ?? '',
            clarify: payload.clarify ?? null,
          }),
        }
      },
    },
  }
}

async function makeBrain(live = false): Promise<KoreOrderBrain> {
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: live ? process.env.GEMINI_API_KEY || '' : 'dummy-test-key',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://127.0.0.1:54321',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-test-key',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
    onLog: (m) => { if (live) console.log('[BRAIN_LOG]', m) },
  })
  await brain.init()
  return brain
}

async function runDeterministicTests() {
  const brain = await makeBrain(false)
  const menu = brain.menu
  const tuesdayAt = new Date('2026-12-30T04:31:17Z')

  console.log('=== [1] VERSION CHECK ===')
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:5[1-9]|[6-9]\d)$/)
  console.log(`PASS 1: KORE_NATIVE_ENGINE_VERSION = ${KORE_NATIVE_ENGINE_VERSION} (>= 1.6.51)`)

  console.log('=== [2] P2 #8 (d9659eea): NO "Cortesía" LITERAL IN READBACK ===')
  let st8 = createKoreOrderState()
  st8 = applyKoreTool(
    st8,
    menu,
    'add_item',
    { item_name: 'Burrito Pollo', quantity: 1, notes: 'Pocos frijoles' },
    { customerText: 'chicken burrito regular easy beans', applyTacoTuesday: true, now: tuesdayAt }
  ).state
  st8 = applyKoreTool(
    st8,
    menu,
    'add_item',
    { item_name: 'Salsa Verde (Cortesía)', quantity: 1, notes: 'Cortesía' },
    { customerText: 'green salsa', applyTacoTuesday: true, now: tuesdayAt }
  ).state
  const salsaLine = st8.lines.find((l) => /salsa verde/i.test(l.name))!
  assert.ok(salsaLine, 'Salsa Verde line missing')
  const rbEn = formatKoreSpokenLineReadback(salsaLine, 'en')
  const rbEs = formatKoreSpokenLineReadback(salsaLine, 'es')
  const fullEn = formatKoreSpokenOrderReadback(st8, { lang: 'en', includeTotal: false, fastSendoff: true }).fullConfirmScript
  assert.ok(!/cortes[ií]a/i.test(rbEn), `EN line readback leaked Cortesía: "${rbEn}"`)
  assert.ok(!/cortes[ií]a/i.test(rbEs), `ES line readback leaked Cortesía: "${rbEs}"`)
  assert.ok(!/cortes[ií]a/i.test(fullEn), `EN full recap leaked Cortesía: "${fullEn}"`)
  const salsaWithNote = { ...salsaLine, notes: 'Cortesía — En otro plato' }
  const rbNoteEn = formatKoreSpokenLineReadback(salsaWithNote, 'en')
  assert.ok(!/cortes[ií]a/i.test(rbNoteEn) && /separate plate|otro plato/i.test(rbNoteEn), `Expected plate note without Cortesía, got: "${rbNoteEn}"`)
  const burritoMetaNote = { ...st8.lines[0], notes: 'Cambio a burrito regular' }
  const rbMetaEs = formatKoreSpokenLineReadback(burritoMetaNote, 'es')
  assert.ok(!/cambio\s+a/i.test(rbMetaEs), `ES readback leaked meta-note: "${rbMetaEs}"`)
  console.log(`PASS 2: EN="${rbEn}" | ES="${rbEs}" | NOTE="${rbNoteEn}" | META_ES="${rbMetaEs}"`)

  console.log('=== [3] P1 #4 (c1be2657) + P2 #3 (003b3ddf): CONTEXTUAL-EAR GUARDS ===')
  for (const frag of ['ular', 'gular', 'egular', 'uper', 'diana', 'rande']) {
    assert.equal(isOutOfContextForActiveState(frag, { kind: 'meat', lastKoreText: '¿De qué carne?', lang: 'es' }), false)
    assert.equal(isOutOfContextForActiveState(frag, { kind: 'meat_and_tier', lastKoreText: '¿De qué carne?', lang: 'es' }), false)
  }
  assert.equal(isOutOfContextForActiveState('banana', { kind: 'meat', lastKoreText: '¿De qué carne?', lang: 'es' }), true)
  assert.equal(
    shouldReverifyBareYesOnClosing({ kind: 'open_menu', lastKoreText: '¿Sería todo por hoy?', lang: 'es', afterClosingPrompt: true }),
    false
  )
  assert.equal(
    shouldReverifyBareYesOnClosing({ kind: 'close_condiments', lastKoreText: 'Will that complete your order?', lang: 'en' }),
    false
  )
  assert.equal(
    shouldReverifyBareYesOnClosing({ kind: 'close_condiments', lastKoreText: 'Anything else?', lang: 'en' }),
    true
  )
  assert.equal(
    shouldReverifyBareYesOnClosing({ kind: 'open_menu', lastKoreText: '¿Algo más para su orden?', lang: 'es', afterClosingPrompt: true }),
    true
  )
  console.log('PASS 3: Tier fragments blocked in meat state + bare Yes skipped only on yes/no close prompts')

  console.log('=== [4] P0 #1072 (7bb3502f): isModifierOnlyTurn + ADDITIVE update_item -> add_item + ANTI_LIE ===')
  assert.equal(isModifierOnlyTurn("No, that's okay, but can I get two al pastor?"), false)
  assert.equal(isModifierOnlyTurn("No, thanks, give me two asada"), false)
  assert.equal(isModifierOnlyTurn("No, that's okay, no onions"), true)
  assert.equal(isModifierOnlyTurn('no crema'), true)
  assert.equal(isModifierOnlyTurn('sin cebolla y cilantro'), true)
  assert.equal(isModifierOnlyTurn('sin embargo dame dos de pastor'), false)
  {
    brain.resetForNewCar(tuesdayAt)
    await brain.processCustomerTurn('Yeah, can I have four chicken tacos?', 'en')
    assert.equal(brain.order.lines[0].name, 'Taco Pollo')
    assert.equal(brain.order.lines[0].quantity, 4)

    ;(brain as unknown as { ai: unknown }).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'update_item', args: { line_id: 'L1', quantity: 2 } }],
      reply: 'Got it, 2 al pastor tacos. Anything else?',
    }))
    const r2 = await brain.processCustomerTurn("No, that's okay, but can I get two al pastor?", 'en')
    assert.ok(r2.toolsExecuted.some((t) => t.startsWith('guard:additive_update_to_add')), `Expected guard:additive_update_to_add, got ${r2.toolsExecuted}`)
    assert.equal(brain.order.lines.find((l) => l.name === 'Taco Pollo')?.quantity, 4, `tools=${r2.toolsExecuted} lines=${JSON.stringify(brain.order.lines)}`)
    assert.equal(brain.order.lines.find((l) => l.name === 'Taco Pastor')?.quantity, 2, `tools=${r2.toolsExecuted} reply="${r2.replyText}" lines=${JSON.stringify(brain.order.lines)}`)
    assert.equal(computeKoreTotals(brain.order, brain.taxRatePct, { applyTacoTuesday: true, now: tuesdayAt }).subtotalCents, 1194)
    console.log(`PASS 4A: #1072 additive_update_to_add -> 4x Taco Pollo + 2x Taco Pastor = $11.94 | tools=[${r2.toolsExecuted.join(',')}]`)
  }
  {
    brain.resetForNewCar(tuesdayAt)
    await brain.processCustomerTurn('Yeah, can I have four chicken tacos?', 'en')
    ;(brain as unknown as { ai: unknown }).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [],
      reply: 'Got it, 2 al pastor tacos. Anything else?',
    }))
    const r2 = await brain.processCustomerTurn('Hmm, uh, can I also grab two al pastor somehow?', 'en')
    assert.ok(
      r2.toolsExecuted.some((t) => t.includes('anti_lie_cart_readback(missing_claimed_item(Pastor_taco))')),
      `Expected missing_claimed_item(Pastor_taco), got tools=${r2.toolsExecuted} reply="${r2.replyText}"`
    )
    assert.ok(!/al pastor/i.test(r2.replyText), `Reply MUST NOT confirm missing al pastor: "${r2.replyText}"`)
    console.log(`PASS 4B: #1072 ANTI_LIE caught phantom al pastor -> "${r2.replyText}"`)
  }

  console.log('=== [5] P1 #1080 (ec10e772): GUARDIA #672 PLATO <MEAT> + MULTI-MEAT + TRUNCATED "plato" ===')
  {
    brain.resetForNewCar(tuesdayAt)
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Taco Asada', quantity: 2 }, { customerText: 'dos tacos de asada', applyTacoTuesday: true, now: tuesdayAt }).state
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Taco Buche', quantity: 1 }, { customerText: 'uno de buche', applyTacoTuesday: true, now: tuesdayAt }).state
    assert.equal(brain.order.lines.reduce((s, l) => s + l.quantity, 0), 3)
    ;(brain as unknown as { ai: unknown }).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [
        { tool: 'add_item', args: { item_name: 'Plato Asada', quantity: 1, modifiers: [] } },
        { tool: 'add_item', args: { item_name: 'Plato Buche', quantity: 1, modifiers: [] } },
      ],
      reply: '¿Con tortillas de maíz o de harina?',
    }))
    const r2 = await brain.processCustomerTurn('plato uno de asada y uno de buche', 'es')
    assert.equal(r2.toolsExecuted.filter((t) => t.startsWith('guard:packaging_plate_to_taco')).length, 2, `Got tools=${r2.toolsExecuted}`)
    assert.ok(!brain.order.lines.some((l) => /plate|plato/i.test(l.name)))
    assert.equal(brain.order.lines.reduce((s, l) => s + l.quantity, 0), 5)
    assert.equal(computeKoreTotals(brain.order, brain.taxRatePct, { applyTacoTuesday: true, now: tuesdayAt }).subtotalCents, 995)
    assert.ok(brain.order.lines.some((l) => l.notes === 'En otro plato' && l.name === 'Taco Asada'))
    assert.ok(brain.order.lines.some((l) => l.notes === 'En otro plato' && l.name === 'Taco Buche'))
    assert.ok(!/ma[ií]z|harina|tortilla/i.test(r2.replyText), `Must NOT ask corn/flour: "${r2.replyText}"`)
    console.log(`PASS 5A: #1080 truncated "plato uno de asada y uno de buche" -> 5 tacos ($9.95) w/ "En otro plato"`)
  }
  {
    brain.resetForNewCar(tuesdayAt)
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Taco Asada', quantity: 2 }, { customerText: 'dos tacos de asada', applyTacoTuesday: true, now: tuesdayAt }).state
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Taco Buche', quantity: 1 }, { customerText: 'uno de buche', applyTacoTuesday: true, now: tuesdayAt }).state
    assert.equal(brain.order.lines.reduce((s, l) => s + l.quantity, 0), 3)
    ;(brain as unknown as { ai: unknown }).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [
        { tool: 'add_item', args: { item_name: 'Taco Plate', quantity: 1, modifiers: ['1x Taco Asada', '1x Taco Buche'] } },
      ],
      reply: 'Anotado.',
    }))
    const r2 = await brain.processCustomerTurn('En otro plato, uno de asada y uno de buche.', 'es')
    assert.equal(brain.order.lines.reduce((s, l) => s + l.quantity, 0), 5)
    assert.equal(computeKoreTotals(brain.order, brain.taxRatePct, { applyTacoTuesday: true, now: tuesdayAt }).subtotalCents, 995)
    assert.ok(!brain.order.lines.some((l) => /taco plate/i.test(l.name)))
    console.log(`PASS 5B: #1080 single Taco Plate split -> 5 tacos ($9.95), tools=[${r2.toolsExecuted.join(',')}]`)
  }
  {
    brain.resetForNewCar(tuesdayAt)
    ;(brain as unknown as { ai: unknown }).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [{ tool: 'add_item', args: { item_name: 'Plato Asada', quantity: 1, modifiers: [] } }],
      reply: '¿Con tortillas de maíz o de harina?',
    }))
    const r1 = await brain.processCustomerTurn('Quiero un plato de asada', 'es')
    assert.ok(!r1.toolsExecuted.some((t) => t.startsWith('guard:packaging_plate_to_taco')), `Got tools=${r1.toolsExecuted}`)
    assert.equal(brain.pending?.kind, 'tortilla')
    console.log('PASS 5C: Genuine "Quiero un plato de asada" stayed Plato Asada -> pending=tortilla')
  }

  console.log('=== [7] P1 #1100 (69ac92a2): split_line:fast GUARDS ===')
  // 7A: Stale L3 + repeated dish noun ("dos tacos de de asada y dos de buche") MUST NOT trigger split_line:fast
  {
    brain.resetForNewCar(new Date('2026-12-30T04:51:37Z'))
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Taco Asada', quantity: 4 }, { customerText: '4 tacos de asada', applyTacoTuesday: true, now: tuesdayAt }).state
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Large Jamaica', quantity: 1 }, { customerText: 'una jamaica grande', applyTacoTuesday: true, now: tuesdayAt }).state
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Taco Asada', quantity: 4 }, { customerText: '4 tacos de asada', applyTacoTuesday: true, now: tuesdayAt }).state
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Burrito Asada', quantity: 1 }, { customerText: 'burrito de asada regular', applyTacoTuesday: true, now: tuesdayAt }).state
    const lastId = brain.order.lines[brain.order.lines.length - 1].lineId
    ;(brain as unknown as { lastAddedLineId: string }).lastAddedLineId = lastId
    ;(brain as unknown as { ai: unknown }).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [
        { tool: 'add_item', args: { item_name: 'Taco Asada', quantity: 2, modifiers: [] } },
        { tool: 'add_item', args: { item_name: 'Taco Buche', quantity: 2, modifiers: [] } },
      ],
      reply: 'Anotado, 2 tacos de asada y 2 tacos de buche.',
    }))
    const r = await brain.processCustomerTurn('dos tacos de de asada y dos de buche', 'es')
    assert.ok(!r.toolsExecuted.some((t) => t.startsWith('split_line:fast')), `Must NOT split L3: ${r.toolsExecuted}`)
    assert.equal(brain.order.lines.filter((l) => l.name === 'Taco Asada').reduce((s, l) => s + l.quantity, 0), 10)
    assert.equal(brain.order.lines.filter((l) => l.name === 'Taco Buche').reduce((s, l) => s + l.quantity, 0), 2)
    console.log('PASS 7A: #1100 stale L3 + dish noun -> 10x Taco Asada + 2x Taco Buche (no split)')
  }
  // 7B: Even right after 4x Taco Asada, repeating "tacos" without split cue MUST add, NOT split!
  {
    brain.resetForNewCar(tuesdayAt)
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Taco Asada', quantity: 4 }, { customerText: '4 tacos de asada', applyTacoTuesday: true, now: tuesdayAt }).state
    ;(brain as unknown as { lastAddedLineId: string }).lastAddedLineId = brain.order.lines[0].lineId
    ;(brain as unknown as { ai: unknown }).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [
        { tool: 'add_item', args: { item_name: 'Taco Asada', quantity: 2, modifiers: [] } },
        { tool: 'add_item', args: { item_name: 'Taco Buche', quantity: 2, modifiers: [] } },
      ],
      reply: 'Anotado, 2 tacos de asada y 2 tacos de buche.',
    }))
    const r = await brain.processCustomerTurn('dos tacos de asada y dos de buche', 'es')
    assert.ok(!r.toolsExecuted.some((t) => t.startsWith('split_line:fast')), `Must NOT split L1: ${r.toolsExecuted}`)
    assert.equal(brain.order.lines.filter((l) => l.name === 'Taco Asada').reduce((s, l) => s + l.quantity, 0), 6)
    console.log('PASS 7B: #1100 dish noun repeated without split cue -> 6x Taco Asada + 2x Taco Buche')
  }
  // 7C: Legitimate d5166671 ("One asada, one cheese." right after 2x Mulita Asada) MUST still split in 0 ms!
  {
    brain.resetForNewCar(tuesdayAt)
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Mulita Asada', quantity: 2 }, { customerText: '2 mulitas asada regular', applyTacoTuesday: true, now: tuesdayAt }).state
    ;(brain as unknown as { lastAddedLineId: string }).lastAddedLineId = brain.order.lines[0].lineId
    const r = await brain.processCustomerTurn('One asada, one cheese.', 'en')
    assert.ok(r.toolsExecuted.some((t) => t.startsWith('split_line:fast')), `Expected split_line:fast on d5166671: ${r.toolsExecuted}`)
    assert.equal(brain.order.lines.find((l) => l.name === 'Mulita Asada')?.quantity, 1)
    assert.equal(brain.order.lines.find((l) => l.name === 'Mulita Queso')?.quantity, 1)
    console.log('PASS 7C: Legitimate d5166671 "One asada, one cheese." still splits in 0 ms')
  }
  // 7D: Legitimate explicit split on earlier line ("mejor dos de asada y dos de buche") MUST still split!
  {
    brain.resetForNewCar(tuesdayAt)
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Taco Asada', quantity: 4 }, { customerText: '4 tacos de asada', applyTacoTuesday: true, now: tuesdayAt }).state
    brain.order = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Burrito Asada', quantity: 1 }, { customerText: 'burrito de asada regular', applyTacoTuesday: true, now: tuesdayAt }).state
    ;(brain as unknown as { lastAddedLineId: string }).lastAddedLineId = brain.order.lines[1].lineId
    const r = await brain.processCustomerTurn('mejor dos de asada y dos de buche', 'es')
    assert.ok(r.toolsExecuted.some((t) => t.startsWith('split_line:fast')), `Expected split_line:fast on explicit cue: ${r.toolsExecuted}`)
    assert.equal(brain.order.lines.filter((l) => l.name === 'Taco Asada').reduce((s, l) => s + l.quantity, 0), 2)
    assert.equal(brain.order.lines.filter((l) => l.name === 'Taco Buche').reduce((s, l) => s + l.quantity, 0), 2)
    console.log('PASS 7D: Explicit split "mejor dos de asada y dos de buche" still splits cleanly')
  }
}

async function runLiveLlmTests() {
  if (!process.env.GEMINI_API_KEY) {
    console.log('SKIP live LLM tests (no GEMINI_API_KEY)')
    return
  }
  const brain = await makeBrain(true)
  const tuesdayAt = new Date('2026-12-30T04:31:17Z')
  console.log('=== [6] LIVE LLM REPLAY: #1072 & #1080 ===')
  // 6A: Live #1072
  {
    brain.resetForNewCar(tuesdayAt)
    await brain.processCustomerTurn('Yeah, can I have four chicken tacos?', 'en')
    const r2 = await brain.processCustomerTurn("No, that's okay, but can I get two al pastor?", 'en')
    assert.equal(brain.order.lines.find((l) => l.name === 'Taco Pollo')?.quantity, 4, JSON.stringify(brain.order.lines))
    assert.equal(brain.order.lines.find((l) => l.name === 'Taco Pastor')?.quantity, 2, JSON.stringify(brain.order.lines))
    assert.equal(computeKoreTotals(brain.order, brain.taxRatePct, { applyTacoTuesday: true, now: tuesdayAt }).subtotalCents, 1194)
    console.log(`PASS 6A LIVE #1072: $11.94 exact | tools=[${r2.toolsExecuted.join(',')}] | reply="${r2.replyText}"`)
  }
  // 6B: Live #1080 (ASR-truncated)
  {
    brain.resetForNewCar(tuesdayAt)
    await brain.processCustomerTurn('dos tacos de asada y uno de buche', 'es')
    const r2 = await brain.processCustomerTurn('plato uno de asada y uno de buche', 'es')
    console.log('DEBUG 6B:', { tools: r2.toolsExecuted, reply: r2.replyText, lines: brain.order.lines.map((l) => `${l.quantity}x ${l.name} (${l.notes || ''})`) })
    assert.ok(!brain.order.lines.some((l) => /plate|plato/i.test(l.name)), JSON.stringify(brain.order.lines))
    assert.equal(brain.order.lines.reduce((s, l) => s + l.quantity, 0), 5, JSON.stringify(brain.order.lines))
    assert.ok(brain.order.lines.some((l) => l.name === 'Taco Asada' && l.notes === 'En otro plato'), JSON.stringify(brain.order.lines))
    assert.ok(brain.order.lines.some((l) => l.name === 'Taco Buche' && l.notes === 'En otro plato'), JSON.stringify(brain.order.lines))
    assert.equal(computeKoreTotals(brain.order, brain.taxRatePct, { applyTacoTuesday: true, now: tuesdayAt }).subtotalCents, 995)
    assert.ok(!/ma[ií]z|harina/i.test(r2.replyText), r2.replyText)
    console.log(`PASS 6B LIVE #1080 (truncated): $9.95 exact | tools=[${r2.toolsExecuted.join(',')}] | reply="${r2.replyText}"`)
  }
  // 6C: Live #1080 (full phrase)
  {
    brain.resetForNewCar(tuesdayAt)
    await brain.processCustomerTurn('dos tacos de asada y uno de buche', 'es')
    const r2 = await brain.processCustomerTurn('En otro plato, uno de asada y uno de buche.', 'es')
    console.log('DEBUG 6C:', { tools: r2.toolsExecuted, reply: r2.replyText, lines: brain.order.lines.map((l) => `${l.quantity}x ${l.name} (${l.notes || ''})`) })
    assert.ok(!brain.order.lines.some((l) => /plate|plato/i.test(l.name)), JSON.stringify(brain.order.lines))
    assert.equal(brain.order.lines.reduce((s, l) => s + l.quantity, 0), 5, JSON.stringify(brain.order.lines))
    assert.ok(brain.order.lines.some((l) => l.name === 'Taco Asada' && l.notes === 'En otro plato'), JSON.stringify(brain.order.lines))
    assert.ok(brain.order.lines.some((l) => l.name === 'Taco Buche' && l.notes === 'En otro plato'), JSON.stringify(brain.order.lines))
    assert.equal(computeKoreTotals(brain.order, brain.taxRatePct, { applyTacoTuesday: true, now: tuesdayAt }).subtotalCents, 995)
    console.log(`PASS 6C LIVE #1080 (full): $9.95 exact | tools=[${r2.toolsExecuted.join(',')}] | reply="${r2.replyText}"`)
  }
  // 6D: Live #1100 exact full sequence -> MUST end at 10x Taco Asada ($58.40), NOT 6x ($50.44)!
  {
    brain.resetForNewCar(new Date('2026-12-30T04:51:37Z'))
    await brain.processCustomerTurn('¿Me das cuatro tacos de asada?', 'es')
    await brain.processCustomerTurn('una jamaica grande', 'es')
    await brain.processCustomerTurn('cuatro tacos de asada', 'es')
    await brain.processCustomerTurn('burrito de asada', 'es')
    await brain.processCustomerTurn('regular', 'es')
    const rSplit = await brain.processCustomerTurn('dos tacos de de asada y dos de buche', 'es')
    assert.ok(!rSplit.toolsExecuted.some((t) => t.startsWith('split_line:fast')), `MUST NOT split L3 on #1100: ${rSplit.toolsExecuted}`)
    await brain.processCustomerTurn('otro burrito de asada', 'es')
    await brain.processCustomerTurn('dos tacos de lengua', 'es')
    await brain.processCustomerTurn('dos tacos de buche', 'es')
    await brain.processCustomerTurn('horchata grande', 'es')
    const asadaTotal = brain.order.lines.filter((l) => l.name === 'Taco Asada').reduce((s, l) => s + l.quantity, 0)
    const bucheTotal = brain.order.lines.filter((l) => l.name === 'Taco Buche').reduce((s, l) => s + l.quantity, 0)
    const subCents = computeKoreTotals(brain.order, brain.taxRatePct, { applyTacoTuesday: true, now: new Date('2026-12-30T04:51:37Z') }).subtotalCents
    assert.equal(asadaTotal, 10, `LIVE #1100 Taco Asada != 10: ${JSON.stringify(brain.order.lines)}`)
    assert.equal(bucheTotal, 4, `LIVE #1100 Taco Buche != 4: ${JSON.stringify(brain.order.lines)}`)
    assert.equal(subCents, 5840, `LIVE #1100 subtotal != $58.40, got $${(subCents / 100).toFixed(2)}`)
    console.log(`PASS 6D LIVE #1100: 10x Taco Asada + 4x Taco Buche = $58.40 exact | rSplit tools=[${rSplit.toolsExecuted.join(',')}]`)
  }
}

async function main() {
  await runDeterministicTests()
  await runLiveLlmTests()
  console.log('\nALL_V1651_TESTS_PASSED')
}

main().catch((e) => {
  console.error('V1651_TEST_FAILED:', e)
  process.exit(1)
})
