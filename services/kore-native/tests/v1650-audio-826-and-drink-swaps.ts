/**
 * @module services/kore-native/tests/v1650-audio-826-and-drink-swaps
 * @description Suite exhaustiva y determinista en runtime (`npx tsx`) para `TEG-KoreNative v1.6.50`
 *   (cubriendo `#826` `b17aac0a`, `d1861063`, `f5fb7577`, `00af7a23`, `822d83df`, y TODOS los hallazgos
 *   de auditoría adversarial `#37`, `#38` y `#39` corregidos en `#45` y `#46`):
 *   - Runtime real de `KoreNativeTranscriber` con `rescueAi.models.generateContent` simulado (cero regex de código fuente):
 *     `fromRescue=true`, `open_menu + afterClosingPrompt: true`, `"That's it."`, acentos/NFD (`"sí"`, `"piña"`, `"Pin\u0303a"`,
 *     `"un café"`, `"nomás"`), umbral `64_000 B`, `shouldSkipPrimedStateList`, `shouldBlockBareYesRewriteToMenuItem`,
 *     `DUAL_EAR_RESCUE_PROMPT_BASE`, `DRINK_OR_DESSERT_OK_RE` y `code zero` positivo/negativo.
 *   - Pruebas deterministas de `KoreOrderBrain` con LLM `flatActions` simulado:
 *     queja pura `0 ms` (`#826`, `d1861063`, `"Eso no pedí."`, `"No, era eso."`), los 9 casos de gramática ES,
 *     todos los falsos positivos de `#38` (`pending`, `confirmed`, TTL `>30s`, multi-ítem, `T-2` resuelto,
 *     `"I'm not that hungry today"`, `blocked_no_cue` sin `add_item`), `swap_rescue` rankeado/anti-colisión,
 *     `switch_followup_rescue` (mismo sabor `Medium->Large`, `replaceLineId` diferido atómico, rollback sin ensuciar
 *     `hadCorrectionOrEditInSession`, 2 bebidas sin borrado ciego), `isDrinkLineObj` (`category='Drinks'`),
 *     `toolAddItem` con `{ item_name: '', name: ... }`, `isRecapTurn` con `args.name`, `canAutoConfirmOnDeparture()`,
 *     y `6e` determinista + live LLM estricto (si `GEMINI_API_KEY` está presente).
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  KoreNativeTranscriber,
  CLEAN_UNPRIMED_DRINK_REVERIFY_MIN_BYTES,
  shouldSkipPrimedStateList,
  normalizeContextualEarCandidate,
  shouldUseCleanUnprimedReverifyPrompt,
  shouldBlockBareYesRewriteToMenuItem,
} from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION, type ActiveEarExpectation, type KoreOrderState } from '../engine/types'
import {
  buildContextualEarSpec,
  CLOSING_FOLLOWUP_PROMPT_RE,
  isStrictClosingBareYesExpectation,
  resolveContextualEarSpecForReverify,
} from '../engine/contextual-ear'
import { normalizeAsrOrderPhrases } from '../engine/asr-normalizer'
import { applyKoreTool, computeKoreTotals, createKoreOrderState } from '../../../lib/drive-thru-kore-order'

type MockLlmAction = { tool: string; args?: Record<string, unknown> }

function makeMockBrainAi(responder: () => { lang?: 'es' | 'en'; actions?: MockLlmAction[]; reply?: string; clarify?: unknown }) {
  let calls = 0
  return {
    getCalls: () => calls,
    ai: {
      models: {
        generateContent: async () => {
          calls += 1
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
    },
  }
}

function addItem(
  state: KoreOrderState,
  brain: KoreOrderBrain,
  itemName: string,
  quantity = 1,
  lang: 'es' | 'en' = 'en',
  turnText?: string
): KoreOrderState {
  const out = applyKoreTool(
    state,
    brain.menu,
    'add_item',
    { item_name: itemName, quantity },
    {
      lang,
      taxRatePct: brain.taxRatePct,
      sessionCustomerTurns: [turnText || itemName.toLowerCase()],
      applyTacoTuesday: true,
      now: brain.getSessionNow(),
    }
  )
  assert.equal(out.result.ok, true, `Failed to add fixture item "${itemName}": ${JSON.stringify(out.result)}`)
  return out.state
}

async function waitForMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20))
}

async function runTranscriberRuntimeTests(): Promise<void> {
  // 1A. Pure helper & contextual-ear guards (#39 / #45)
  assert.equal(CLEAN_UNPRIMED_DRINK_REVERIFY_MIN_BYTES, 64_000)
  assert.equal(shouldUseCleanUnprimedReverifyPrompt('drink_or_dessert', 48_000), false)
  assert.equal(shouldUseCleanUnprimedReverifyPrompt('drink_or_dessert', 63_999), false)
  assert.equal(shouldUseCleanUnprimedReverifyPrompt('drink_or_dessert', 64_000), true)
  assert.equal(shouldUseCleanUnprimedReverifyPrompt('tortilla', 80_000), false)

  assert.equal(shouldSkipPrimedStateList('drink_or_dessert', 1_500), true)
  assert.equal(shouldSkipPrimedStateList('tortilla', 1_500), false)
  assert.equal(shouldSkipPrimedStateList('close_condiments', 1_500), false)
  assert.equal(shouldSkipPrimedStateList('salsa_color', 1_500), false)
  assert.equal(shouldSkipPrimedStateList('drink_size', 1_500), false)

  assert.equal(shouldBlockBareYesRewriteToMenuItem('Sí', 'drink_or_dessert', 'un Café de olla'), true)
  assert.equal(shouldBlockBareYesRewriteToMenuItem('Yes', 'drink_or_dessert', 'a large horchata'), true)
  assert.equal(shouldBlockBareYesRewriteToMenuItem('Yes', 'drink_or_dessert', 'Yes, please'), false)
  assert.equal(shouldBlockBareYesRewriteToMenuItem('Sí', 'drink_or_dessert', 'Sí, por favor'), false)
  assert.equal(shouldBlockBareYesRewriteToMenuItem('Sí', 'drink_or_dessert', 'Es todo'), false)
  assert.equal(shouldBlockBareYesRewriteToMenuItem('Yes', 'drink_or_dessert', "That's it"), false)
  assert.equal(shouldBlockBareYesRewriteToMenuItem('Sí', 'drink_or_dessert', 'No gracias'), false)
  assert.equal(shouldBlockBareYesRewriteToMenuItem('Yes', 'close_condiments', 'un Café de olla'), false)

  const drinkSpec = buildContextualEarSpec({ kind: 'drink_or_dessert' })
  assert.ok(drinkSpec)
  assert.doesNotMatch(drinkSpec.promptHint, /un champurrado/i, 'Priming example must be removed from drink_or_dessert')
  for (const okToken of ['sí', 'piña', 'Pin\u0303a', 'un café', 'nomás', 'zero', 'horchatas', 'jamaicas', 'tamarindos', 'aguas', 'cokes', 'cocas', 'sodas', 'cafes', 'champurrados']) {
    const norm = normalizeContextualEarCandidate(okToken)
    assert.equal(drinkSpec.matchesChoice(norm), true, `Expected drink_or_dessert to accept "${okToken}" (norm="${norm}")`)
  }
  assert.equal(CLOSING_FOLLOWUP_PROMPT_RE.test('Any drink or dessert?'), false)
  assert.equal(CLOSING_FOLLOWUP_PROMPT_RE.test('Anything else?'), true)
  assert.equal(CLOSING_FOLLOWUP_PROMPT_RE.test('¿Algo más?'), true)

  const openAfterClosing: ActiveEarExpectation = { kind: 'open_menu', afterClosingPrompt: true }
  assert.equal(isStrictClosingBareYesExpectation(openAfterClosing), true)
  const resolvedCloseSpec = resolveContextualEarSpecForReverify(openAfterClosing, 'Anything else?')
  assert.ok(resolvedCloseSpec)
  assert.equal(resolvedCloseSpec.stateLabel, 'close_condiments')
  assert.equal(resolvedCloseSpec.matchesChoice(normalizeContextualEarCandidate("That's it.")), true)

  // `code zero` positive & negative normalizations (#39 / #45)
  assert.match(normalizeAsrOrderPhrases("I'll take the medium code zero"), /Coke Zero/i)
  assert.match(normalizeAsrOrderPhrases('one code zero 2 tacos'), /Coke Zero/i)
  assert.match(normalizeAsrOrderPhrases('one code zero two tacos'), /Coke Zero/i)
  for (const neg of ['code zero 123', 'code zero 4', 'code zero A1B', 'zip code zero nine zero one two', 'order code zero', 'error code zero']) {
    assert.doesNotMatch(normalizeAsrOrderPhrases(neg), /Coke Zero/i, `Negative "${neg}" MUST NOT rewrite to Coke Zero`)
  }

  // 1B. Live runtime tests on real KoreNativeTranscriber with stubbed rescueAi
  const makeTranscriber = (replyFn: (req: { contents: unknown[]; config: Record<string, unknown> }) => string) => {
    const calls: Array<{ contents: unknown[]; config: Record<string, unknown> }> = []
    const finals: string[] = []
    const tr = new KoreNativeTranscriber({
      apiKey: 'dummy-test-key',
      lane: 1,
      storeId: 6,
      onLog: () => {},
    })
    ;(tr as any).rescueAi = {
      models: {
        generateContent: async (req: { contents: unknown[]; config: Record<string, unknown> }) => {
          calls.push(req)
          return { text: replyFn(req) }
        },
      },
    }
    tr.on('final', (ev: { text: string }) => finals.push(ev.text))
    return { tr, calls, finals }
  }

  // 1B-i: fromRescue=true MUST skip 2nd rescue call even on open_menu + afterClosingPrompt + bare "Yes"
  {
    const { tr, calls, finals } = makeTranscriber(() => 'un Café de olla')
    ;(tr as any).activeExpectation = { kind: 'open_menu', afterClosingPrompt: true }
    ;(tr as any).lastAssistantPrompt = 'Anything else?'
    ;(tr as any).lastFinalRawPcm = Buffer.alloc(16_000)
    ;(tr as any).handleFinalWithSemanticCoalesce('Yes', 'en', true)
    await waitForMicrotasks()
    assert.equal(calls.length, 0, 'fromRescue=true MUST NOT trigger a second rescue call')
    assert.deepEqual(finals, ['Yes'])
  }

  // 1B-ii: open_menu + afterClosingPrompt: true + bare "Yes" DOES call rescue via close_condiments & accepts "That's it."
  {
    const { tr, calls, finals } = makeTranscriber(() => "That's it.")
    ;(tr as any).activeExpectation = { kind: 'open_menu', afterClosingPrompt: true }
    ;(tr as any).lastAssistantPrompt = 'Anything else?'
    ;(tr as any).lastFinalRawPcm = Buffer.alloc(16_000)
    ;(tr as any).handleFinalWithSemanticCoalesce('Yes', 'en', false)
    await waitForMicrotasks()
    assert.equal(calls.length, 1, 'open_menu + afterClosingPrompt + bare Yes MUST reverify via close_condiments')
    assert.deepEqual(finals, ["That's it."])
  }

  // 1B-iii: drink_or_dessert + "Any drink or dessert?" + bare "Yes" MUST NOT trigger suspiciousBareYesOnClosing
  {
    const { tr, calls, finals } = makeTranscriber(() => 'un Café de olla')
    ;(tr as any).activeExpectation = { kind: 'drink_or_dessert', afterClosingPrompt: false }
    ;(tr as any).lastAssistantPrompt = 'Any drink or dessert?'
    ;(tr as any).lastFinalRawPcm = Buffer.alloc(70_000)
    ;(tr as any).handleFinalWithSemanticCoalesce('Yes', 'en', false)
    await waitForMicrotasks()
    assert.equal(calls.length, 0, 'drink_or_dessert bare Yes MUST NOT trigger closing reverify')
    assert.deepEqual(finals, ['Yes'])
  }

  // 1B-iv: reverifyContextualFinal accepts accented & NFD rescues ("sí", "piña", "Pin\u0303a", "un café", "nomás")
  for (const accented of ['sí', 'piña', 'Pin\u0303a', 'un café', 'nomás']) {
    const { tr, calls, finals } = makeTranscriber(() => accented)
    await (tr as any).reverifyContextualFinal(0, 'pino', 'es', Buffer.alloc(68_000), { kind: 'drink_or_dessert' }, Date.now())
    assert.equal(calls.length, 1)
    assert.equal(finals[0], accented, `Expected accented rescue "${accented}" to be accepted`)
    const promptStr = String(calls[0].contents[1] || '')
    assert.match(promptStr, /"har-my-ka"=Jamaica; Coke Zero\/Diet Coke exist/)
    assert.doesNotMatch(promptStr, /un champurrado/i)
    assert.equal(calls[0].config.maxOutputTokens, 48)
  }

  // 1B-v: < 64_000 bytes uses primed spec prompt (maxOutputTokens=28), >= 64_000 uses clean unprimed prompt (48)
  {
    const { tr, calls } = makeTranscriber(() => 'piña')
    await (tr as any).reverifyContextualFinal(0, 'pino', 'es', Buffer.alloc(48_000), { kind: 'drink_or_dessert' }, Date.now())
    assert.equal(calls.length, 1)
    assert.equal(calls[0].config.maxOutputTokens, 28, '48_000 bytes MUST stay below clean-unprimed threshold 64_000')
  }

  // 1B-vi: reverifyContextualFinal blocks bare "Sí" -> "un Café de olla" on drink_or_dessert, allows "Sí, por favor"
  {
    const blocked = makeTranscriber(() => 'un Café de olla')
    await (blocked.tr as any).reverifyContextualFinal(0, 'Sí', 'es', Buffer.alloc(68_000), { kind: 'drink_or_dessert' }, Date.now())
    assert.deepEqual(blocked.finals, ['Sí'], 'Bare Sí MUST NOT rewrite to un Café de olla')

    const allowed = makeTranscriber(() => 'Sí, por favor')
    await (allowed.tr as any).reverifyContextualFinal(0, 'Sí', 'es', Buffer.alloc(68_000), { kind: 'drink_or_dessert' }, Date.now())
    assert.deepEqual(allowed.finals, ['Sí, por favor'], 'Bare Sí -> Sí, por favor MUST be allowed')
  }

  // 1B-vii: DUAL_EAR_RESCUE_PROMPT_BASE in runtime includes sodas, water & Café de olla
  {
    const { tr, calls } = makeTranscriber(() => 'medium Coke Zero')
    await (tr as any).reverifyUnderTranscribedFinal(0, 'zero', 'en', Buffer.alloc(32_000), 42, Date.now())
    assert.equal(calls.length, 1)
    const rescuePrompt = String(calls[0].contents[1] || '')
    for (const term of ['Coke', 'Diet Coke', 'Coke Zero', 'Sprite', 'Fanta', 'Lemonade', 'Iced Tea', 'Water', 'Café de olla']) {
      assert.ok(rescuePrompt.includes(term), `DUAL_EAR_RESCUE_PROMPT_BASE missing "${term}"`)
    }
  }

  console.log('PASS 1 Transcriber + Contextual-Ear + AsrNormalizer runtime suite (all #39/#45 checks)')
}

async function runDeterministicBrainTests(brain: KoreOrderBrain): Promise<void> {
  // 2A. #826 pure complaint 0ms in coffee_condiments + d1861063 + ES variants + 9 ES grammar cases
  brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = addItem(addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en'), brain, 'Café de olla', 1, 'en')
  ;(brain as any).lastAddedLineId = brain.order.lines[1].lineId
  ;(brain as any).lastAddedAtMs = Date.now()
  brain.pending = {
    kind: 'coffee_condiments',
    lineId: brain.order.lines[1].lineId,
    rawDishName: 'Café de olla',
    quantity: 1,
    askedAtMs: Date.now(),
  }
  const r826 = await brain.processCustomerTurn("No, that's not what I asked for.", 'en')
  assert.equal(r826.usedFastPath, true)
  assert.equal(r826.order.lines.length, 1)
  assert.equal(r826.order.lines[0].name, 'Super Burrito Asada')
  assert.equal(brain.pending, null)
  assert.ok(r826.toolsExecuted.some((t) => t.startsWith('remove_item:wrong_item_complaint')))
  assert.match(r826.replyText, /removed/i)

  // d1861063
  brain.resetForNewCar(new Date('2026-12-30T01:03:42Z'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = addItem(addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en'), brain, 'Torta Milanesa', 1, 'en')
  ;(brain as any).lastAddedLineId = brain.order.lines[1].lineId
  ;(brain as any).lastAddedAtMs = Date.now()
  const rD = await brain.processCustomerTurn('No, not that.', 'en')
  assert.equal(rD.usedFastPath, true)
  assert.deepEqual(rD.order.lines.map((l) => l.name), ['Super Burrito Asada'])

  // ES complaint "No, eso no pedí." & "No, era eso." + ALL 9 grammar cases
  const esGrammarCases: Array<{ item: string; qty: number; phrase: string; expectedPhrase: RegExp; turnText?: string }> = [
    { item: 'Café de olla', qty: 1, phrase: 'No, eso no pedí.', expectedPhrase: /ya quit[eé] el caf[eé] de olla/i },
    { item: 'Medium Horchata', qty: 1, phrase: 'No, era eso.', expectedPhrase: /ya quit[eé] la horchata mediana/i },
    { item: 'Large Jamaica', qty: 1, phrase: 'No, eso no pedí.', expectedPhrase: /ya quit[eé] la jamaica grande/i },
    { item: 'Medium Piña', qty: 1, phrase: 'No, eso no pedí.', expectedPhrase: /ya quit[eé] el agua de piña mediana/i },
    { item: 'Medium Coke', qty: 1, phrase: 'No, eso no pedí.', expectedPhrase: /ya quit[eé] la coca mediana/i },
    { item: 'Water Cup (Cortesía)', qty: 1, phrase: 'No, eso no pedí.', expectedPhrase: /ya quit[eé] el vaso de agua/i },
    { item: 'Quesadilla Asada', qty: 2, phrase: 'No, eso no pedí.', expectedPhrase: /ya quit[eé] las 2 quesadillas regulares de asada/i, turnText: '2 regular quesadilla asada' },
    { item: 'Taco Asada', qty: 3, phrase: 'No, eso no pedí.', expectedPhrase: /ya quit[eé] los 3 tacos de asada/i },
    { item: 'Torta Milanesa', qty: 1, phrase: 'No, eso no pedí.', expectedPhrase: /ya quit[eé] la torta de milanesa/i },
  ]
  for (const gc of esGrammarCases) {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'es'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, gc.item, gc.qty, 'es', gc.turnText)
    ;(brain as any).lastAddedLineId = brain.order.lines[0].lineId
    ;(brain as any).lastAddedAtMs = Date.now()
    const res = await brain.processCustomerTurn(gc.phrase, 'es')
    assert.equal(res.usedFastPath, true, `Grammar case "${gc.item}" must use 0ms fast-path`)
    assert.equal(res.order.lines.length, 0, `Grammar case "${gc.item}" must remove line`)
    assert.match(res.replyText, gc.expectedPhrase, `Grammar mismatch for "${gc.item}": got "${res.replyText}"`)
  }
  console.log('PASS 2A Pure complaint 0ms (#826, d1861063, "No, era eso.") + 9/9 ES grammar cases')

  // 2B. ALL #38 false positives on PURE_WRONG_ITEM_COMPLAINT_RE
  const stubNoop = makeMockBrainAi(() => ({ lang: 'en', actions: [], reply: 'Got it, what would you like?' }))
  ;(brain as any).ai = stubNoop.ai

  for (const pendingKind of ['salsa_color', 'meat', 'tortilla', 'tier', 'nachos_placement', 'drink_size', 'condiment_placement'] as const) {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en')
    ;(brain as any).lastAddedLineId = brain.order.lines[0].lineId
    ;(brain as any).lastAddedAtMs = Date.now()
    brain.pending = {
      kind: pendingKind,
      lineId: brain.order.lines[0].lineId,
      rawDishName: 'Taco Asada',
      quantity: 1,
      askedAtMs: Date.now(),
    } as any
    const res = await brain.processCustomerTurn('No, not that.', 'en')
    assert.equal(res.order.lines.length, 1, `Pending "${pendingKind}" MUST NOT delete valid item`)
    assert.ok(!res.toolsExecuted.some((t) => t.startsWith('remove_item:wrong_item_complaint')))
  }

  // Confirmed order MUST NOT reopen or delete
  brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en')
  brain.order.status = 'confirmed'
  ;(brain as any).lastAddedLineId = brain.order.lines[0].lineId
  ;(brain as any).lastAddedAtMs = Date.now()
  const rConfirmed = await brain.processCustomerTurn('No, not that.', 'en')
  assert.equal(rConfirmed.order.lines.length, 1)
  assert.equal(rConfirmed.order.status, 'confirmed')

  // Stale lastAddedAtMs (> 30s) MUST NOT delete
  brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en')
  ;(brain as any).lastAddedLineId = brain.order.lines[0].lineId
  ;(brain as any).lastAddedAtMs = Date.now() - 120_000
  const rStale = await brain.processCustomerTurn('Wrong item.', 'en')
  assert.equal(rStale.order.lines.length, 1)
  assert.ok(!rStale.toolsExecuted.some((t) => t.startsWith('remove_item:wrong_item_complaint')))

  // Multi-item last turn (lastTurnAddedLineIds.size === 2) MUST NOT delete
  brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = addItem(addItem(createKoreOrderState(), brain, 'Taco Asada', 2, 'en'), brain, 'Medium Coke', 1, 'en')
  ;(brain as any).lastAddedLineId = brain.order.lines[1].lineId
  ;(brain as any).lastAddedAtMs = Date.now()
  ;(brain as any).lastTurnAddedLineIds = new Set([brain.order.lines[0].lineId, brain.order.lines[1].lineId])
  ;(brain as any).lastTurnAddedAtMs = Date.now()
  const rMulti = await brain.processCustomerTurn('No, not that.', 'en')
  assert.equal(rMulti.order.lines.length, 2)
  assert.ok(!rMulti.toolsExecuted.some((t) => t.startsWith('remove_item:wrong_item_complaint')))
  console.log('PASS 2B All #38 complaint false positives blocked (7 pending states, confirmed, stale >30s, multi-item)')

  // 2C. hadRecentComplaintOrSwitchCue false positives A, B, C (#38)
  // A: T-2 resolved complaint, T-1 unrelated food, T0 drink + hallucinated remove_item(Burrito Asada)
  {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Burrito Asada', 1, 'en', 'regular burrito asada')
    const bId = brain.order.lines[0].lineId
    brain.history.push(
      { id: 'c1', role: 'customer', text: 'Wait, wrong drink earlier', final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k1', role: 'kore', text: 'No problem, I fixed it. Anything else?', final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'c2', role: 'customer', text: 'Add a taco pastor with no onions', final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k2', role: 'kore', text: 'Added 1 al pastor taco with no onions. Anything else?', final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [
        { tool: 'remove_item', args: { line_id: bId } },
        { tool: 'add_item', args: { item_name: 'Medium Horchata', quantity: 1, notes: 'Light ice' } },
      ],
      reply: 'Added medium horchata.',
    })).ai
    const res = await brain.processCustomerTurn('Hmm, yeah let me get a medium horchata with light ice please.', 'en')
    assert.ok(res.toolsExecuted.some((t) => t.startsWith('remove_item:blocked_cross_cat')), `Expected blocked_cross_cat, got ${res.toolsExecuted}`)
    assert.ok(res.order.lines.some((l) => l.lineId === bId))
  }

  // B: "I'm not that hungry today, just one burrito." -> unanchored "not that" MUST NOT bypass blocked_cross_cat
  {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en')
    const bId = brain.order.lines[0].lineId
    brain.history.push(
      { id: 'c1', role: 'customer', text: "I'm not that hungry today, just one burrito.", final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k1', role: 'kore', text: 'Got it, 1 super asada burrito. Anything else?', final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [
        { tool: 'remove_item', args: { line_id: bId } },
        { tool: 'add_item', args: { item_name: 'Medium Coke', quantity: 1, notes: 'Light ice' } },
      ],
      reply: 'Added medium coke.',
    })).ai
    const res = await brain.processCustomerTurn('Hmm, yeah let me get a medium coke with light ice.', 'en')
    assert.ok(res.toolsExecuted.some((t) => t.startsWith('remove_item:blocked_cross_cat')))
    assert.ok(res.order.lines.some((l) => l.lineId === bId))
  }

  // C: FAQ without add_item after T-2 complaint MUST hit blocked_no_cue
  {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en')
    const bId = brain.order.lines[0].lineId
    brain.history.push(
      { id: 'c1', role: 'customer', text: "Wait, that's not what I ordered.", final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k1', role: 'kore', text: 'What did you actually want instead?', final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'remove_item', args: { line_id: bId } }],
      reply: 'Our flan is a single-serving custard.',
    })).ai
    const res = await brain.processCustomerTurn('And what comes on the flan?', 'en')
    assert.ok(res.toolsExecuted.some((t) => t.startsWith('remove_item:blocked_no_cue')), `Expected blocked_no_cue, got ${res.toolsExecuted}`)
    assert.ok(res.order.lines.some((l) => l.lineId === bId))
  }
  console.log('PASS 2C hadRecentComplaintOrSwitchCue false positives A/B/C blocked')

  // 2D. Deterministic swap_rescue tests (positive + collisions + stopwords + update_item skip)
  {
    // f5fb7577 positive
    brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Burrito Asada', 2, 'en', '2 regular burritos asada'), brain, 'Large Horchata', 1, 'en')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Large Jamaica', quantity: 1 } }],
      reply: 'Swapped to a large jamaica.',
    })).ai
    const res = await brain.processCustomerTurn('Oh, can you remove an horchata in place of a jamaica?', 'en')
    assert.ok(res.toolsExecuted.some((t) => t.startsWith('remove_item:swap_rescue')))
    assert.deepEqual(res.order.lines.map((l) => l.name), ['Burrito Asada', 'Large Jamaica'])
  }

  // coke vs coke zero (MUST NOT remove Coke Zero)
  {
    brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Medium Coke', 1, 'en'), brain, 'Medium Coke Zero', 1, 'en')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Medium Sprite', quantity: 1 } }],
      reply: 'Swapped coke for sprite.',
    })).ai
    const res = await brain.processCustomerTurn('Remove the coke, give me a medium sprite.', 'en')
    assert.ok(res.order.lines.some((l) => l.name === 'Medium Coke Zero'), 'MUST preserve Medium Coke Zero')
    assert.ok(!res.order.lines.some((l) => l.name === 'Medium Coke'), 'MUST remove Medium Coke')
    assert.ok(res.order.lines.some((l) => l.name === 'Medium Sprite'))
  }

  // coke vs diet coke (MUST NOT remove Diet Coke)
  {
    brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Medium Coke', 1, 'en'), brain, 'Medium Diet Coke', 1, 'en')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Medium Sprite', quantity: 1 } }],
      reply: 'Swapped coke for sprite.',
    })).ai
    const res = await brain.processCustomerTurn('Remove the coke, give me a medium sprite.', 'en')
    assert.ok(res.order.lines.some((l) => l.name === 'Medium Diet Coke'), 'MUST preserve Medium Diet Coke')
    assert.ok(!res.order.lines.some((l) => l.name === 'Medium Coke'), 'MUST remove Medium Coke')
  }

  // torta milanesa vs torta asada
  {
    brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Torta Asada', 1, 'en'), brain, 'Torta Milanesa', 1, 'en')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Taco Pastor', quantity: 1 } }],
      reply: 'Swapped torta milanesa for taco pastor.',
    })).ai
    const res = await brain.processCustomerTurn('Remove the torta milanesa, give me a taco pastor.', 'en')
    assert.ok(res.order.lines.some((l) => l.name === 'Torta Asada'), 'MUST preserve Torta Asada')
    assert.ok(!res.order.lines.some((l) => l.name === 'Torta Milanesa'), 'MUST remove Torta Milanesa')
  }

  // burrito pollo vs burrito asada
  {
    brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Burrito Asada', 1, 'en', 'regular burrito asada'), brain, 'Burrito Pollo', 1, 'en', 'regular burrito pollo')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Sope Asada', quantity: 1 } }],
      reply: 'Swapped burrito pollo for sope asada.',
    })).ai
    const res = await brain.processCustomerTurn('Remove the burrito pollo, give me a sope asada.', 'en')
    assert.ok(res.order.lines.some((l) => l.name === 'Burrito Asada'), 'MUST preserve Burrito Asada')
    assert.ok(!res.order.lines.some((l) => l.name === 'Burrito Pollo'), 'MUST remove Burrito Pollo')
  }

  // "replace the meat, give me a taco pollo." vs Meat Only Burrito Asada -> stopword 'meat' MUST NOT trigger removal
  {
    brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Meat Only Burrito Asada', 1, 'en')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Taco Pollo', quantity: 1 } }],
      reply: 'Added taco pollo.',
    })).ai
    const res = await brain.processCustomerTurn('Replace the meat, give me a taco pollo.', 'en')
    assert.ok(!res.toolsExecuted.some((t) => t.startsWith('remove_item:swap_rescue')), `Stopword meat MUST NOT trigger swap_rescue: ${res.toolsExecuted}`)
    assert.ok(res.order.lines.some((l) => l.name === 'Meat Only Burrito Asada'))
  }

  // update_item already present -> MUST NOT inject swap_rescue remove_item
  {
    brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Medium Horchata', 1, 'en')
    const hId = brain.order.lines[0].lineId
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [
        { tool: 'update_item', args: { line_id: hId, item_name: 'Large Jamaica', quantity: 1 } },
        { tool: 'add_item', args: { item_name: 'Taco Asada', quantity: 1 } },
      ],
      reply: 'Updated to large jamaica and added asada taco.',
    })).ai
    const res = await brain.processCustomerTurn('Change the horchata to a large jamaica and add an asada taco.', 'en')
    assert.ok(!res.toolsExecuted.some((t) => t.startsWith('remove_item:swap_rescue')), `MUST skip swap_rescue when update_item already targets ${hId}`)
    assert.deepEqual(res.order.lines.map((l) => l.name), ['Large Jamaica', 'Taco Asada'])
  }
  console.log('PASS 2D Deterministic swap_rescue (f5fb7577, coke/zero/diet, torta, burrito, meat stopword, update_item skip)')

  // 2E. Deterministic switch_followup_rescue
  // 2E-i: Same-base Medium Coke -> "Large Coke." rewrites to update_item (zero duplicate, bypasses FAST-PATH #6)
  {
    brain.resetForNewCar(new Date('2026-12-30T01:01:45Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Taco Asada', 1, 'en'), brain, 'Medium Coke', 1, 'en')
    brain.history.push(
      { id: 'c1', role: 'customer', text: 'Can I switch my drink?', final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k1', role: 'kore', text: 'Sure, what would you like to switch it to?', final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Large Coke', quantity: 1 } }],
      reply: 'Switched to a large coke.',
    })).ai
    const res = await brain.processCustomerTurn('Large Coke.', 'en')
    assert.ok(res.toolsExecuted.some((t) => t.startsWith('guard:switch_followup_size_update')), `Expected size update rewrite, got ${res.toolsExecuted}`)
    assert.deepEqual(res.order.lines.map((l) => l.name), ['Taco Asada', 'Large Coke'])
  }

  // 2E-ii: Unsized replacement "Coke Zero." defers replaceLineId -> "Large." replaces atomically
  {
    brain.resetForNewCar(new Date('2026-12-30T01:01:45Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Taco Asada', 1, 'en'), brain, 'Medium Coke', 1, 'en')
    const cokeId = brain.order.lines[1].lineId
    brain.history.push(
      { id: 'c1', role: 'customer', text: 'Can I switch my drink?', final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k1', role: 'kore', text: 'Sure, what would you like to switch it to?', final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Coke Zero', quantity: 1 } }],
      reply: 'Medium or large Coke Zero?',
    })).ai
    const t1 = await brain.processCustomerTurn('Coke Zero.', 'en')
    assert.ok(t1.toolsExecuted.some((t) => t.startsWith(`switch_followup_deferred(${cokeId})`)), `Expected deferred replaceLineId, got ${t1.toolsExecuted}`)
    assert.ok(t1.order.lines.some((l) => l.lineId === cokeId), 'Medium Coke MUST remain until size chosen')
    assert.equal(brain.pending?.kind, 'drink_size')
    assert.equal(brain.pending?.replaceLineId, cokeId)
    const t2 = await brain.processCustomerTurn('Large.', 'en')
    assert.deepEqual(t2.order.lines.map((l) => l.name), ['Taco Asada', 'Large Coke Zero'])
  }

  // 2E-iii: Rollback safety leaves hadCorrectionOrEditInSession unchanged (false) when add_item hits clarify_drink_size
  {
    brain.resetForNewCar(new Date('2026-12-30T01:01:45Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Medium Coke', 1, 'en')
    const cokeId = brain.order.lines[0].lineId
    assert.equal((brain as any).hadCorrectionOrEditInSession, false)
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [
        { tool: 'remove_item', args: { line_id: cokeId } },
        { tool: 'add_item', args: { item_name: 'Horchata', quantity: 1 } },
      ],
      reply: 'Medium or large horchata?',
    })).ai
    const rb = await brain.processCustomerTurn('Switch the coke to horchata.', 'en')
    assert.ok(rb.toolsExecuted.some((t) => t === 'rollback_atomic_replace'), `Expected rollback_atomic_replace, got ${rb.toolsExecuted}`)
    assert.equal((brain as any).hadCorrectionOrEditInSession, false, 'Rollback MUST NOT leave hadCorrectionOrEditInSession=true')
    assert.equal(brain.pending?.replaceLineId, cokeId)
  }

  // 2E-iv: 2 different drinks in cart -> MUST NOT auto-remove via switch_followup_rescue
  {
    brain.resetForNewCar(new Date('2026-12-30T01:01:45Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Medium Coke', 1, 'en'), brain, 'Large Horchata', 1, 'en')
    brain.history.push(
      { id: 'c1', role: 'customer', text: 'Can I switch my drink?', final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k1', role: 'kore', text: 'Sure, what would you like to switch it to?', final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Large Tamarindo', quantity: 1 } }],
      reply: 'Which drink should I replace with large tamarindo?',
    })).ai
    const r2 = await brain.processCustomerTurn('a large tamarindo', 'en')
    assert.ok(!r2.toolsExecuted.some((t) => t.startsWith('remove_item:switch_followup_rescue')))
    assert.equal(r2.order.lines.length, 3)
  }
  console.log('PASS 2E Deterministic switch_followup_rescue (same-base size, deferred replaceLineId, rollback flag, 2-drink safety)')

  // 2F. isDrinkLineObj (category='Drinks' alias), toolAddItem (|| vs ??), isRecapTurn (args.name), canAutoConfirmOnDeparture()
  {
    // category='Drinks' alias treated as drink in blocked_cross_cat
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = createKoreOrderState()
    brain.order.lines.push({
      lineId: 'L_ALIAS',
      name: 'Hibiscus',
      category: 'Drinks',
      unitPriceCents: 379,
      quantity: 1,
      modifiers: [],
      notes: '',
    })
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [
        { tool: 'remove_item', args: { line_id: 'L_ALIAS' } },
        { tool: 'add_item', args: { item_name: 'Taco Asada', quantity: 1 } },
      ],
      reply: 'Added taco asada.',
    })).ai
    const resAlias = await brain.processCustomerTurn('Hmm, yeah let me get one asada taco with no onions please.', 'en')
    assert.ok(resAlias.toolsExecuted.some((t) => t.startsWith('remove_item:blocked_cross_cat')), `Expected category=Drinks alias to hit blocked_cross_cat, got ${resAlias.toolsExecuted}`)
    assert.ok(resAlias.order.lines.some((l) => l.lineId === 'L_ALIAS'))

    // toolAddItem with { item_name: '', name: 'Medium Coke Zero' }
    const addAlias = applyKoreTool(
      createKoreOrderState(),
      brain.menu,
      'add_item',
      { item_name: '', name: 'Medium Coke Zero', quantity: 1 },
      { lang: 'en', taxRatePct: brain.taxRatePct, sessionCustomerTurns: ['medium coke zero'], applyTacoTuesday: true, now: brain.getSessionNow() }
    )
    assert.equal(addAlias.result.ok, true)
    assert.equal(addAlias.state.lines[0].name, 'Medium Coke Zero')

    // isRecapTurn with args.name
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Burrito Asada', 1, 'en', 'regular burrito asada'), brain, 'Taco Pastor', 2, 'en')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [
        { tool: 'add_item', args: { item_name: '', name: 'Burrito Asada', quantity: 1 } },
        { tool: 'add_item', args: { item_name: '', name: 'Taco Pastor', quantity: 2 } },
      ],
      reply: 'Got it, 1 asada burrito and 2 al pastor tacos.',
    })).ai
    const resRecap = await brain.processCustomerTurn('So that is one asada burrito and two al pastor tacos', 'en')
    assert.equal(resRecap.order.lines.length, 2, 'Recap with args.name MUST NOT duplicate lines')
    assert.equal(resRecap.order.lines[0].quantity, 1)
    assert.equal(resRecap.order.lines[1].quantity, 2)

    // canAutoConfirmOnDeparture() blocks when sessionErrorOrCorrectionCount > 0
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.order = addItem(createKoreOrderState(), brain, 'Taco Asada', 2, 'en')
    brain.history.push({ id: 'k-close', role: 'kore', text: 'Anything else?', final: true, at: new Date().toISOString(), lang: 'en' })
    assert.equal(brain.canAutoConfirmOnDeparture(), true, 'Clean session after Anything else? may auto-confirm')
    ;(brain as any).sessionErrorOrCorrectionCount = 1
    assert.equal(brain.canAutoConfirmOnDeparture(), false, 'Session with error/correction MUST NOT auto-confirm on departure')
  }
  console.log('PASS 2F isDrinkLineObj alias, toolAddItem ||, isRecapTurn args.name & canAutoConfirmOnDeparture()')

  // 2G. Deterministic 6e (#826 Turn 4 -> Turn 5 atomic Coke Zero replace without subject inversion)
  {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en'), brain, 'Café de olla', 1, 'en')
    const cafeId = brain.order.lines[1].lineId
    ;(brain as any).lastAddedLineId = cafeId
    ;(brain as any).lastAddedAtMs = Date.now()
    brain.history.push(
      { id: 'c-comp', role: 'customer', text: "No, that's not what I asked for.", final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k-comp', role: 'kore', text: "I'm sorry about that! What did you actually want instead?", final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [{ tool: 'add_item', args: { item_name: 'Coke Zero', quantity: 1 } }],
      reply: '¿La Coke Zero la prefiere mediana o grande?',
    })).ai
    const t4 = await brain.processCustomerTurn('Hola, este agarró la Coke Zero.', 'es')
    assert.doesNotMatch(t4.replyText, /en lugar de la coca zero|instead of.*coke zero/i, `Subject inversion detected: "${t4.replyText}"`)
    assert.equal(brain.pending?.kind, 'drink_size')
    assert.equal(brain.pending?.replaceLineId, cafeId)
    const t5 = await brain.processCustomerTurn('Mediana.', 'es')
    assert.deepEqual(t5.order.lines.map((l) => l.name), ['Super Burrito Asada', 'Medium Coke Zero'])
  }
  console.log('PASS 2G Deterministic #826 Turn 4 -> Turn 5 atomic Coke Zero replacement')

  // 2H. Deterministic actions:[] + parsed.clarify(drink_size) (#48 / #50 regression guard)
  // C1: complaint followup sets pending.replaceLineId & replaces atomically on Turn 5
  {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en'), brain, 'Café de olla', 1, 'en')
    const cafeId = brain.order.lines[1].lineId
    ;(brain as any).lastAddedLineId = cafeId
    ;(brain as any).lastAddedAtMs = Date.now()
    brain.history.push(
      { id: 'c-comp', role: 'customer', text: "No, that's not what I asked for.", final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k-comp', role: 'kore', text: "I'm sorry about that! What did you actually want instead?", final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [],
      reply: '¿La Coke Zero la prefiere mediana o grande?',
      clarify: { kind: 'drink_size', rawDishName: 'Coke Zero', quantity: 1 },
    })).ai
    const t4 = await brain.processCustomerTurn('Hola, este agarró la Coke Zero.', 'es')
    assert.ok(t4.toolsExecuted.includes(`switch_followup_deferred(${cafeId})`), `Expected deferred clarify replace, got ${t4.toolsExecuted}`)
    assert.equal(brain.pending?.kind, 'drink_size')
    assert.equal(brain.pending?.replaceLineId, cafeId)
    const t5 = await brain.processCustomerTurn('Medium.', 'en')
    assert.deepEqual(t5.order.lines.map((l) => l.name), ['Super Burrito Asada', 'Medium Coke Zero'])
  }
  // C2: priorAskedSwitchDrink + actions:[] + clarify(drink_size) sets replaceLineId & replaces atomically
  {
    brain.resetForNewCar(new Date('2026-12-30T01:01:45Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Medium Coke', 1, 'en')
    const cokeId = brain.order.lines[0].lineId
    brain.history.push(
      { id: 'c-sw', role: 'customer', text: 'Can I switch my drink?', final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k-sw', role: 'kore', text: 'Sure, what would you like to switch it to?', final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [],
      reply: 'Medium or large tamarindo?',
      clarify: { kind: 'drink_size', rawDishName: 'Tamarindo', quantity: 1 },
    })).ai
    const t1 = await brain.processCustomerTurn('tamarindo', 'en')
    assert.equal(brain.pending?.kind, 'drink_size')
    assert.equal(brain.pending?.replaceLineId, cokeId)
    const t2 = await brain.processCustomerTurn('Large.', 'en')
    assert.deepEqual(t2.order.lines.map((l) => l.name), ['Large Tamarindo'])
  }
  // C3/C4/C5: 2 ambiguous drinks, stale lastAddedAtMs (>30s), or null lastAddedLineId MUST leave replaceLineId undefined
  for (const scenario of [
    { name: '2-drinks', lines: ['Medium Coke', 'Large Horchata'], lastIdx: 0, ageMs: 1_000, isSwitch: false },
    { name: 'stale-30s', lines: ['Café de olla'], lastIdx: 0, ageMs: 45_000, isSwitch: false },
    { name: 'null-last', lines: ['Café de olla'], lastIdx: -1, ageMs: 1_000, isSwitch: false },
  ]) {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    let st = createKoreOrderState()
    for (const nm of scenario.lines) st = addItem(st, brain, nm, 1, 'en')
    brain.order = st
    ;(brain as any).lastAddedLineId = scenario.lastIdx >= 0 ? st.lines[scenario.lastIdx].lineId : null
    ;(brain as any).lastAddedAtMs = Date.now() - scenario.ageMs
    brain.history.push(
      { id: 'c-c', role: 'customer', text: "No, that's not what I asked for.", final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k-c', role: 'kore', text: "I'm sorry about that! What did you actually want instead?", final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [],
      reply: 'Medium or large Coke Zero?',
      clarify: { kind: 'drink_size', rawDishName: 'Coke Zero', quantity: 1 },
    })).ai
    await brain.processCustomerTurn('Coke Zero', 'en')
    assert.equal(brain.pending?.kind, 'drink_size', `${scenario.name} should create drink_size pending`)
    assert.equal(brain.pending?.replaceLineId, undefined, `${scenario.name} MUST keep replaceLineId undefined`)
  }
  console.log('PASS 2H Deterministic actions:[] + parsed.clarify(drink_size) (C1-C5)')

  // 2I. Round 2 surgical fixes (#57/#58/#59): partial swap_rescue + quítame, keepOldDrinkCue, qty>=2 switch safety, Lemonade ES feminine
  // 2I-1a: [3x Taco Asada] + "Remove one taco asada and add a taco pastor." -> 2x Taco Asada + 1x Taco Pastor
  {
    brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Taco Asada', 3, 'en')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Taco Pastor', quantity: 1 } }],
      reply: 'Removed one asada taco and added an al pastor taco.',
    })).ai
    const r = await brain.processCustomerTurn('Remove one taco asada and add a taco pastor.', 'en')
    assert.ok(r.toolsExecuted.some((t) => /^remove_item:swap_rescue\([^)]+:1\)$/.test(t)), `Expected partial swap_rescue(:1), got ${r.toolsExecuted}`)
    assert.deepEqual(
      r.order.lines.map((l) => `${l.quantity}x ${l.name}`),
      ['2x Taco Asada', '1x Taco Pastor']
    )
  }
  // 2I-1b: [2x Large Horchata] + "Can you remove 1 horchata in place of a large jamaica?" -> 1x Large Horchata + 1x Large Jamaica
  {
    brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Large Horchata', 2, 'en')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Large Jamaica', quantity: 1 } }],
      reply: 'Swapped one large horchata for a large jamaica.',
    })).ai
    const r = await brain.processCustomerTurn('Can you remove 1 horchata in place of a large jamaica?', 'en')
    assert.ok(r.toolsExecuted.some((t) => /^remove_item:swap_rescue\([^)]+:1\)$/.test(t)), `Expected partial swap_rescue(:1), got ${r.toolsExecuted}`)
    assert.deepEqual(
      r.order.lines.map((l) => `${l.quantity}x ${l.name}`),
      ['1x Large Horchata', '1x Large Jamaica']
    )
  }
  // 2I-1c: [2x Large Horchata] + "Quítame una horchata y ponme una jamaica grande." -> 1x Large Horchata + 1x Large Jamaica
  {
    brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
    brain.lang = 'es'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Large Horchata', 2, 'es')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [{ tool: 'add_item', args: { item_name: 'Large Jamaica', quantity: 1 } }],
      reply: 'Quité una horchata y agregué una jamaica grande.',
    })).ai
    const r = await brain.processCustomerTurn('Quítame una horchata y ponme una jamaica grande.', 'es')
    assert.ok(r.toolsExecuted.some((t) => /^remove_item:swap_rescue\([^)]+:1\)$/.test(t)), `Expected accented quítame partial swap_rescue(:1), got ${r.toolsExecuted}`)
    assert.deepEqual(
      r.order.lines.map((l) => `${l.quantity}x ${l.name}`),
      ['1x Large Horchata', '1x Large Jamaica']
    )
  }
  // 2I-2a/2b: keepOldDrinkCue skips remove_item:switch_pending_replace on both LLM & fast paths
  {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Café de olla', 1, 'en')
    const cafeId = brain.order.lines[0].lineId
    brain.pending = { kind: 'drink_size', rawDishName: 'Coke Zero', quantity: 1, replaceLineId: cafeId, askedAtMs: Date.now() }
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Large Coke Zero', quantity: 1 } }],
      reply: 'Keeping the coffee and adding a large Coke Zero.',
    })).ai
    const rLlm = await brain.processCustomerTurn('Actually keep the coffee too, and make the Coke Zero large.', 'en')
    assert.deepEqual(rLlm.order.lines.map((l) => l.name), ['Café de olla', 'Large Coke Zero'])

    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Café de olla', 1, 'en')
    const cafeId2 = brain.order.lines[0].lineId
    brain.pending = { kind: 'drink_size', rawDishName: 'Coke Zero', quantity: 1, replaceLineId: cafeId2, askedAtMs: Date.now() }
    const rFast = await brain.processCustomerTurn('Actually keep it too, make it large.', 'en')
    assert.deepEqual(rFast.order.lines.map((l) => l.name), ['Café de olla', 'Large Coke Zero'])
  }
  // 2I-3a/3b/3c: qty >= 2 drinks are NOT silently resized/deleted by switch_followup_rescue or clarify(drink_size)
  {
    brain.resetForNewCar(new Date('2026-12-30T01:01:45Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Medium Coke', 2, 'en')
    brain.history.push(
      { id: 'c-s2', role: 'customer', text: 'Can I switch my drink?', final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k-s2', role: 'kore', text: 'Sure, what would you like to switch it to?', final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Large Coke', quantity: 1 } }],
      reply: 'Would you like to change both medium cokes or just one?',
    })).ai
    const rResize = await brain.processCustomerTurn('Oh, the coke has to be large.', 'en')
    assert.ok(!rResize.toolsExecuted.some((t) => t.startsWith('guard:switch_followup_size_update')))
    assert.equal(rResize.order.lines[0].name, 'Medium Coke')
    assert.equal(rResize.order.lines[0].quantity, 2)

    brain.resetForNewCar(new Date('2026-12-30T01:01:45Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Medium Coke', 2, 'en')
    brain.history.push(
      { id: 'c-s3', role: 'customer', text: 'Can I switch my drink?', final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k-s3', role: 'kore', text: 'Sure, what would you like to switch it to?', final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'add_item', args: { item_name: 'Large Tamarindo', quantity: 1 } }],
      reply: 'Should I replace one or both medium cokes?',
    })).ai
    const rRepl = await brain.processCustomerTurn('Oh, the tamarindo has to be large.', 'en')
    assert.ok(!rRepl.toolsExecuted.some((t) => t.startsWith('remove_item:switch_followup_rescue')))
    assert.equal(rRepl.order.lines[0].name, 'Medium Coke')
    assert.equal(rRepl.order.lines[0].quantity, 2)

    brain.resetForNewCar(new Date('2026-12-30T01:01:45Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Medium Coke', 2, 'en')
    brain.history.push(
      { id: 'c-s4', role: 'customer', text: 'Can I switch my drink?', final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k-s4', role: 'kore', text: 'Sure, what would you like to switch it to?', final: true, at: new Date().toISOString(), lang: 'en' }
    )
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [],
      reply: 'Medium or large tamarindo?',
      clarify: { kind: 'drink_size', rawDishName: 'Tamarindo', quantity: 1 },
    })).ai
    await brain.processCustomerTurn('tamarindo', 'en')
    assert.equal(brain.pending?.kind, 'drink_size')
    assert.equal(brain.pending?.replaceLineId, undefined, 'qty=2 MUST NOT auto-bind pending.replaceLineId')
  }
  // 2I-4: Lemonade ES feminine agreement (1x & 2x)
  for (const lc of [
    { qty: 1, re: /ya quit[eé] la lemonade grande/i },
    { qty: 2, re: /ya quit[eé] las 2 lemonade grandes/i },
  ]) {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'es'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Large Lemonade', lc.qty, 'es')
    ;(brain as any).lastAddedLineId = brain.order.lines[0].lineId
    ;(brain as any).lastAddedAtMs = Date.now()
    const rLem = await brain.processCustomerTurn('No, eso no pedí.', 'es')
    assert.equal(rLem.usedFastPath, true)
    assert.match(rLem.replyText, lc.re, `Lemonade ES mismatch: "${rLem.replyText}"`)
  }
  console.log('PASS 2I Round 2 surgical fixes (partial swap_rescue + quítame, keepOldDrinkCue, qty>=2 safety, Lemonade ES feminine)')

  // 2J. #879 (cbc229d1) deterministic fixes: 0ms verify_item_in_cart, Super<->Regular SKU switch in update_item, ANTI_LIE(tier_mismatch)
  const build879Cart = (): KoreOrderState => {
    let st = createKoreOrderState()
    st = addItem(st, brain, 'Super Burrito Pollo', 1, 'es')
    st = addItem(st, brain, 'Super Burrito Asada', 1, 'es')
    st = addItem(st, brain, 'Quesadilla Pollo', 1, 'es', 'regular quesadilla de pollo')
    st = addItem(st, brain, 'Taco Pollo', 2, 'es')
    st = addItem(st, brain, 'Mulita Pollo', 1, 'es', 'regular mulita de pollo')
    return st
  }
  const cartSubtotalCents = (st: KoreOrderState): number =>
    computeKoreTotals(st, brain.taxRatePct, { applyTacoTuesday: true, now: brain.getSessionNow() }).subtotalCents

  // 2J-1: Turn A Super -> Regular without item_name + strips bogus remove_modifiers ($41.34 -> $38.84) + Turn B stuttered verify 0ms
  {
    brain.resetForNewCar(new Date('2026-12-30T02:33:24Z'))
    brain.lang = 'es'
    brain.langLocked = true
    brain.order = build879Cart()
    assert.equal(cartSubtotalCents(brain.order), 4134, 'Initial #879 cart subtotal should be $41.34')
    const l1Id = brain.order.lines[0].lineId
    const l2Id = brain.order.lines[1].lineId
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [
        {
          tool: 'update_item',
          args: { line_id: l1Id, remove_modifiers: ['Jack Cheese', 'Guacamole', 'Sour Cream'] },
        },
      ],
      reply: 'Claro, cambiado a burrito regular de pollo. ¿Algo más?',
    })).ai
    const tA = await brain.processCustomerTurn('¿Me puede cambiar el super burrito de pollo y ser regular?', 'es')
    assert.equal(tA.order.lines[0].name, 'Burrito Pollo')
    assert.equal(tA.order.lines[1].name, 'Super Burrito Asada')
    assert.equal(cartSubtotalCents(tA.order), 3884, 'Post-Turn-A #879 subtotal must equal Toast real $38.84')
    assert.ok(tA.toolsExecuted.some((t) => t.startsWith('update_item:downgrade_regular(')))

    // Turn B: stuttered verification without '?' -> 0ms honest confirm, ZERO update_item
    const tB = await brain.processCustomerTurn('Me me agarró el Super Burrito de asada.', 'es')
    assert.equal(tB.usedFastPath, true)
    assert.ok(tB.toolsExecuted.some((t) => t === `fast_path:verify_item_in_cart(${l2Id})`), `Expected 0ms verify fast-path, got ${tB.toolsExecuted}`)
    assert.match(tB.replyText, /s[ií],?\s+tengo\s+.*super\s+burrito\s+de\s+asada.*anotado/i)
    assert.equal(tB.order.lines[1].name, 'Super Burrito Asada')
  }
  // 2J-2: Tier mismatch verify replies honestly without mutating cart
  {
    brain.resetForNewCar(new Date('2026-12-30T02:33:52Z'))
    brain.lang = 'es'
    brain.langLocked = true
    brain.order = build879Cart()
    const tMis = await brain.processCustomerTurn('¿Me agarró el burrito regular de asada?', 'es')
    assert.equal(tMis.usedFastPath, true)
    assert.match(tMis.replyText, /super\s+burrito\s+de\s+asada/i)
    assert.match(tMis.replyText, /regular/i)
    assert.equal(tMis.order.lines[1].name, 'Super Burrito Asada')
  }
  // 2J-3: EN verify ("Did you get my chicken quesadilla?")
  {
    brain.resetForNewCar(new Date('2026-12-30T02:33:52Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = build879Cart()
    const tEn = await brain.processCustomerTurn('Did you get my chicken quesadilla?', 'en')
    assert.equal(tEn.usedFastPath, true)
    assert.ok(tEn.toolsExecuted.some((t) => t.startsWith('fast_path:verify_item_in_cart(')))
    assert.match(tEn.replyText, /yes,\s+i\s+have\s+.*quesadilla.*on\s+your\s+order/i)
  }
  // 2J-4: #826 non-collision ("Hola, este agarró la Coke Zero." NOT intercepted by verify fast-path)
  {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en'), brain, 'Café de olla', 1, 'en')
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [],
      reply: '¿La Coke Zero la prefiere mediana o grande?',
      clarify: { kind: 'drink_size', rawDishName: 'Coke Zero', quantity: 1 },
    })).ai
    const tNc = await brain.processCustomerTurn('Hola, este agarró la Coke Zero.', 'es')
    assert.ok(!tNc.toolsExecuted.some((t) => t.startsWith('fast_path:verify_item_in_cart(')))
  }
  // 2J-5: Regular -> Super SKU switch in update_item + qty=2 protection
  {
    brain.resetForNewCar(new Date('2026-12-30T02:33:24Z'))
    brain.lang = 'es'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Burrito Pollo', 1, 'es', 'regular burrito de pollo')
    const lId = brain.order.lines[0].lineId
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [{ tool: 'update_item', args: { line_id: lId } }],
      reply: 'Listo, cambiado a super burrito de pollo.',
    })).ai
    const tUp = await brain.processCustomerTurn('Cámbiame el burrito de pollo a super.', 'es')
    assert.equal(tUp.order.lines[0].name, 'Super Burrito Pollo')

    brain.resetForNewCar(new Date('2026-12-30T02:33:24Z'))
    brain.lang = 'es'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Super Burrito Pollo', 2, 'es')
    const l2 = brain.order.lines[0].lineId
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [{ tool: 'update_item', args: { line_id: l2 } }],
      reply: '¿Quiere cambiar los dos o solo uno?',
    })).ai
    const tQty = await brain.processCustomerTurn('Cámbiame el super burrito de pollo a regular.', 'es')
    assert.equal(tQty.order.lines[0].name, 'Super Burrito Pollo', 'qty=2 MUST NOT silently flip both lines')
    assert.equal(tQty.order.lines[0].quantity, 2)
  }
  // 2J-6: ANTI_LIE(tier_mismatch) catches lied "corregido a burrito regular de asada" and keeps honest multi-item readback (not noise sermon)
  {
    brain.resetForNewCar(new Date('2026-12-30T02:33:52Z'))
    brain.lang = 'es'
    brain.langLocked = true
    brain.order = build879Cart()
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [],
      reply: 'Claro, corregido a burrito regular de asada. ¿Algo más?',
    })).ai
    const tLie = await brain.processCustomerTurn('Bueno pues está bien así.', 'es')
    assert.ok(tLie.toolsExecuted.some((t) => t === 'guard:anti_lie_cart_readback(tier_mismatch)'), `Expected ANTI_LIE(tier_mismatch), got ${tLie.toolsExecuted}`)
    assert.match(tLie.replyText, /super\s+burrito\s+de\s+asada/i)
    assert.doesNotMatch(tLie.replyText, /acercarse\s+a\s+la\s+pantalla|closer\s+to\s+the\s+screen/i)
  }
  // 2J-7: Multi-item verification questions MUST delegate to LLM (never falsely confirm missing 2nd item)
  for (const mv of [
    { item: 'Taco Pollo', qty: 2, lang: 'es' as const, phrase: '¿me agarró la orden de tacos y un refresco?' },
    { item: 'Burrito Pollo', qty: 1, lang: 'es' as const, phrase: '¿me agarró el burrito de pollo y la horchata?', turnText: 'regular burrito de pollo' },
    { item: 'Taco Pollo', qty: 2, lang: 'en' as const, phrase: 'did you get my tacos and the coke?' },
  ]) {
    brain.resetForNewCar(new Date('2026-12-30T02:33:52Z'))
    brain.lang = mv.lang
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, mv.item, mv.qty, mv.lang, mv.turnText)
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: mv.lang,
      actions: [],
      reply: mv.lang === 'es' ? 'Solo tengo el primero anotado.' : 'I only have the first item on your order.',
    })).ai
    const rMv = await brain.processCustomerTurn(mv.phrase, mv.lang)
    assert.ok(
      !rMv.toolsExecuted.some((t) => t.startsWith('fast_path:verify_item_in_cart(')),
      `Multi-item verify "${mv.phrase}" MUST delegate to LLM`
    )
    assert.equal(rMv.usedFastPath, false)
  }
  // 2J-8: Downgrade Super -> Regular strips Super-only extras ("regular sin queso") while keeping "No Rice" ("regular sin arroz")
  {
    brain.resetForNewCar(new Date('2026-12-30T02:33:24Z'))
    brain.lang = 'es'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Super Burrito Pollo', 1, 'es')
    const lId = brain.order.lines[0].lineId
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [{ tool: 'update_item', args: { line_id: lId, remove_modifiers: ['Jack Cheese'] } }],
      reply: 'Listo, cambiado a burrito regular de pollo.',
    })).ai
    const rQueso = await brain.processCustomerTurn('Cámbiame el super burrito de pollo a regular sin queso.', 'es')
    assert.equal(rQueso.order.lines[0].name, 'Burrito Pollo')

    brain.resetForNewCar(new Date('2026-12-30T02:33:24Z'))
    brain.lang = 'es'
    brain.langLocked = true
    brain.order = addItem(createKoreOrderState(), brain, 'Super Burrito Pollo', 1, 'es')
    const lId2 = brain.order.lines[0].lineId
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [{ tool: 'update_item', args: { line_id: lId2, remove_modifiers: ['Jack Cheese'], add_modifiers: ['No Rice'] } }],
      reply: 'Listo, cambiado a burrito regular de pollo sin arroz.',
    })).ai
    const rArroz = await brain.processCustomerTurn('Cámbiame el super burrito de pollo a regular sin arroz.', 'es')
    assert.equal(rArroz.order.lines[0].name, 'Burrito Pollo')
    assert.ok(rArroz.order.lines[0].modifiers.some((m) => /no\s+rice|sin\s+arroz/i.test(m.name)), `Expected No Rice modifier, got ${JSON.stringify(rArroz.order.lines[0].modifiers)}`)
  }
  console.log('PASS 2J #879 (cbc229d1) deterministic fixes ($41.34->$38.84, 0ms verify, mismatch, EN, #826 non-collision, qty=2 guard, ANTI_LIE, multi-item verify, regular sin queso/arroz)')
}

async function runLiveLlmTests(): Promise<void> {
  if (!process.env.GEMINI_API_KEY) {
    console.log('SKIPPED live LLM tests (no GEMINI_API_KEY; deterministic suite above already passed 100%)')
    return
  }
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: process.env.GEMINI_API_KEY,
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
  })
  await brain.init()

  // 6a. f5fb7577: "Oh, can you remove an horchata in place of a jamaica?"
  brain.resetForNewCar(new Date('2026-12-30T01:30:35Z'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = addItem(addItem(createKoreOrderState(), brain, 'Burrito Asada', 2, 'en', '2 regular burritos asada'), brain, 'Large Horchata', 1, 'en')
  const rSwap = await brain.processCustomerTurn('Oh, can you remove an horchata in place of a jamaica?', 'en')
  const swapNames = rSwap.order.lines.map((l) => l.name)
  assert.ok(!swapNames.some((n) => /horchata/i.test(n)), `Horchata MUST be removed! lines=${JSON.stringify(swapNames)}`)
  assert.ok(swapNames.some((n) => /jamaica/i.test(n)), `Jamaica MUST be added! lines=${JSON.stringify(swapNames)}`)
  console.log(`PASS 6a live f5fb7577 -> ${swapNames.join(', ')} | tools=${rSwap.toolsExecuted.join(',')}`)

  // 6b. 00af7a23: 1 drink + "Sure, what would you like to switch it to?" -> "Oh, the tamarindo have to be large."
  brain.resetForNewCar(new Date('2026-12-30T01:01:45Z'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = addItem(addItem(createKoreOrderState(), brain, 'Taco Asada', 1, 'en'), brain, 'Medium Coke', 1, 'en')
  brain.history.push(
    { id: 'c-prev', role: 'customer', text: 'Can I switch my drink?', final: true, at: new Date().toISOString(), lang: 'en' },
    { id: 'k-prev', role: 'kore', text: 'Sure, what would you like to switch it to?', final: true, at: new Date().toISOString(), lang: 'en' }
  )
  const rSw = await brain.processCustomerTurn('Oh, the tamarindo have to be large.', 'en')
  const swNames = rSw.order.lines.map((l) => l.name)
  assert.ok(!swNames.some((n) => /coke/i.test(n)), `Medium Coke MUST be removed! lines=${JSON.stringify(swNames)}`)
  assert.ok(swNames.some((n) => /large\s+tamarindo/i.test(n)), `Large Tamarindo MUST be added! lines=${JSON.stringify(swNames)}`)
  console.log(`PASS 6b live 00af7a23 -> ${swNames.join(', ')} | tools=${rSw.toolsExecuted.join(',')}`)

  // 6d. #826 compound complaint -> Super Burrito Asada + Medium Coke Zero (0 Café de olla)
  brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
  brain.lang = 'en'
  brain.langLocked = true
  brain.order = addItem(addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en'), brain, 'Café de olla', 1, 'en')
  ;(brain as any).lastAddedLineId = brain.order.lines[1].lineId
  ;(brain as any).lastAddedAtMs = Date.now()
  const rComp = await brain.processCustomerTurn("No, that's not what I asked for, I asked for a medium Coke Zero.", 'en')
  const compNames = rComp.order.lines.map((l) => l.name)
  assert.ok(!rComp.toolsExecuted.some((t) => t.startsWith('remove_item:wrong_item_complaint')))
  assert.ok(!rComp.toolsExecuted.some((t) => t.startsWith('remove_item:blocked_cross_cat')))
  assert.ok(!compNames.some((n) => /caf[eé]/i.test(n)), `Café de olla MUST be replaced! lines=${JSON.stringify(compNames)}`)
  assert.ok(compNames.some((n) => /medium\s+coke\s+zero/i.test(n)), `Medium Coke Zero MUST be added! lines=${JSON.stringify(compNames)}`)
  console.log(`PASS 6d live #826 compound -> ${compNames.join(', ')} | tools=${rComp.toolsExecuted.join(',')}`)

  // 6e. STRICT live #826 Turn 4 -> Turn 5 for BOTH phrasing variants
  for (const variant of ['Hola, este agarró la Coke Zero.', '¿Agarró la Coke Zero?']) {
    brain.resetForNewCar(new Date('2026-12-30T01:56:40Z'))
    brain.lang = 'en'
    brain.langLocked = true
    brain.order = addItem(addItem(createKoreOrderState(), brain, 'Super Burrito Asada', 1, 'en'), brain, 'Café de olla', 1, 'en')
    const cafeId = brain.order.lines[1].lineId
    ;(brain as any).lastAddedLineId = cafeId
    ;(brain as any).lastAddedAtMs = Date.now()
    brain.history.push(
      { id: 'c-comp', role: 'customer', text: "No, that's not what I asked for.", final: true, at: new Date().toISOString(), lang: 'en' },
      { id: 'k-comp', role: 'kore', text: "I'm sorry about that! What did you actually want instead?", final: true, at: new Date().toISOString(), lang: 'en' }
    )
    const rT4 = await brain.processCustomerTurn(variant, 'es')
    assert.ok(!rT4.toolsExecuted.some((t) => t.startsWith('remove_item:blocked_cross_cat')), `MUST NOT block cross-cat for "${variant}"`)
    assert.doesNotMatch(rT4.replyText, /en lugar de la coca zero|instead of (?:the )?coke zero/i, `Subject inversion in "${variant}": "${rT4.replyText}"`)
    if (brain.pending?.kind === 'drink_size') {
      assert.equal(brain.pending.replaceLineId, cafeId, `Expected pending.replaceLineId=${cafeId} for "${variant}", got ${JSON.stringify(brain.pending)}`)
      const rT5 = await brain.processCustomerTurn('Medium.', 'en')
      assert.deepEqual(
        rT5.order.lines.map((l) => l.name),
        ['Super Burrito Asada', 'Medium Coke Zero'],
        `Turn 5 atomic replace failed for "${variant}": ${JSON.stringify(rT5.order.lines.map((l) => l.name))}`
      )
      console.log(`PASS 6e live "${variant}" -> T4 drink_size(replaceLineId=${cafeId}) -> T5 ${rT5.order.lines.map((l) => l.name).join(', ')}`)
    } else {
      const names = rT4.order.lines.map((l) => l.name)
      assert.ok(!names.some((n) => /caf[eé]/i.test(n)), `Café de olla MUST be gone for "${variant}": ${JSON.stringify(names)}`)
      assert.ok(names.some((n) => /coke\s+zero/i.test(n)), `Coke Zero MUST be in cart for "${variant}": ${JSON.stringify(names)}`)
      console.log(`PASS 6e live "${variant}" -> T4 direct ${names.join(', ')} | reply="${rT4.replyText}"`)
    }
  }

  // 6f. Live #879 (cbc229d1) replay: $41.34 -> $38.84 USD, L1=Burrito Pollo, L2=Super Burrito Asada, 0 lies
  {
    brain.resetForNewCar(new Date('2026-12-30T02:33:24Z'))
    brain.lang = 'es'
    brain.langLocked = true
    let st = createKoreOrderState()
    st = addItem(st, brain, 'Super Burrito Pollo', 1, 'es')
    st = addItem(st, brain, 'Super Burrito Asada', 1, 'es')
    st = addItem(st, brain, 'Quesadilla Pollo', 1, 'es', 'regular quesadilla de pollo')
    st = addItem(st, brain, 'Taco Pollo', 2, 'es')
    st = addItem(st, brain, 'Mulita Pollo', 1, 'es', 'regular mulita de pollo')
    brain.order = st
    const tA = await brain.processCustomerTurn('¿Me puede cambiar el super burrito de pollo y ser regular?', 'es')
    assert.ok(tA.order.lines.some((l) => l.name === 'Burrito Pollo' && l.quantity === 1), `Missing Burrito Pollo: ${JSON.stringify(tA.order.lines)}`)
    assert.ok(tA.order.lines.some((l) => l.name === 'Super Burrito Asada' && l.quantity === 1), `Missing Super Burrito Asada: ${JSON.stringify(tA.order.lines)}`)
    const subA = computeKoreTotals(tA.order, brain.taxRatePct, { applyTacoTuesday: true, now: brain.getSessionNow() }).subtotalCents
    assert.equal(subA, 3884, `Expected Toast real #879 subtotal $38.84, got $${(subA / 100).toFixed(2)}`)
    const tB = await brain.processCustomerTurn('Me me agarró el Super Burrito de asada.', 'es')
    assert.equal(tB.usedFastPath, true)
    assert.ok(tB.toolsExecuted.some((t) => t.startsWith('fast_path:verify_item_in_cart(')))
    assert.ok(tB.order.lines.some((l) => l.name === 'Super Burrito Asada' && l.quantity === 1))
    assert.doesNotMatch(tB.replyText, /burrito\s+regular\s+de\s+asada/i)
    console.log(`PASS 6f live #879 replay -> subtotal=$${(subA / 100).toFixed(2)} | T2="${tB.replyText}"`)
  }
}

async function main() {
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:5\d|[6-9]\d)$/)

  await runTranscriberRuntimeTests()

  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://127.0.0.1:54321',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-test-key',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
  })
  await brain.init()

  await runDeterministicBrainTests(brain)

  // 822d83df baseline sanity check (does not depend on LLM key if fast-path)
  brain.resetForNewCar(new Date('2026-12-30T00:55:28Z'))
  brain.lang = 'es'
  brain.langLocked = true
  ;(brain as any).ai = makeMockBrainAi(() => ({
    lang: 'es',
    actions: [{ tool: 'add_item', args: { item_name: 'Torta Asada', quantity: 1 } }],
    reply: 'Agregué una torta de asada.',
  })).ai
  const rTorta = await brain.processCustomerTurn('una torta de asada', 'es')
  assert.deepEqual(rTorta.order.lines.map((l) => l.name), ['Torta Asada'])
  console.log('PASS 3 822d83df baseline "una torta de asada" -> Torta Asada')

  await runLiveLlmTests()

  console.log('ALL_V1650_TESTS_PASSED')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
