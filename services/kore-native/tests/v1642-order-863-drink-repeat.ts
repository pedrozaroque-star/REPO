/**
 * @module services/kore-native/tests/v1642-order-863-drink-repeat
 * @description Verifica los fixes forenses de la orden `#863` (`#6 LA Central`, `2026-12-28 19:14 PT`):
 *   1. Reproducción exacta `"2x Large Horchata"` -> `"una horchata"` -> `"grande pero un solo"`:
 *      actualiza `L2` a `1x Large Horchata` (`$4.09`), jamás suma `2 + 1 = 3` (`$12.27`).
 *   2. Caso directo sin `lineId` (si `pending='drink_size'` normal tiene `2x Large Horchata` en el carrito)
 *      y variante EN `"large, just one"` + frase en 1 turno `"solo una horchata grande"`.
 *   3. Repeticiones legítimas: `"otra"`, `"otra horchata grande"`, diferente tamaño `"una horchata mediana"`
 *      y `"déjalo así"` funcionan sin fricción; bebidas masculinas (`Tamarindo`) usan `otro` / `uno solo`.
 *   4. Candado `confirm_order` con `pending` activo de `meat` (`2x Mulita` + `"No, es todo."`) e inferencia
 *      `pending='meat'` cuando el LLM pregunta `"¿de qué carne le gustaría sus dos mulitas?"` con `tools=[]`.
 *
 * @businessRules
 * - Solo lectura contra `#6 LA Central` en Supabase (`ipv4first`). Cero mutaciones en producción.
 */

import '../engine/env'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import { createClient } from '@supabase/supabase-js'
import { applyKoreTool } from '../../../lib/drive-thru-kore-order'
import { shouldReopenConfirmedOrder } from '../engine/index'
import { KoreOrderBrain } from '../engine/order-brain'

dns.setDefaultResultOrder('ipv4first')

async function makeBrain(): Promise<KoreOrderBrain> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || ''
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  const geminiKey = process.env.GEMINI_API_KEY || (process.env.GEMINI_API_KEYS || '').split(',')[0].trim()
  assert.ok(supabaseUrl && supabaseKey && geminiKey, 'Faltan variables de entorno en .env.local')
  const sb = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: geminiKey,
    supabaseUrl,
    supabaseServiceKey: supabaseKey,
    supabaseClient: sb,
  })
  await brain.init()
  return brain
}

function seedTwoLargeHorchatas(brain: KoreOrderBrain): string {
  const out = applyKoreTool(
    brain.order,
    (brain as unknown as { menu: Parameters<typeof applyKoreTool>[1] }).menu,
    'add_item',
    { item_name: 'Large Horchata', quantity: 2 },
    { lang: 'es', latestCustomerText: 'dos horchatas grandes' }
  )
  assert.ok(out.result.ok)
  brain.order = out.state
  const line = brain.order.lines[brain.order.lines.length - 1]
  const internals = brain as unknown as { lastAddedLineId: string; lastAddedAtMs: number; lang: 'es' | 'en' }
  internals.lang = 'es'
  internals.lastAddedLineId = line.lineId
  internals.lastAddedAtMs = Date.now()
  return line.lineId
}

async function run(): Promise<void> {
  const brain = await makeBrain()

  // PASS 1 — Exact #863 flow: 2x Large Horchata -> "una horchata" -> "grande pero un solo"
  const lId1 = seedTwoLargeHorchatas(brain)
  const rRep = await brain.processCustomerTurn('una horchata')
  assert.equal(brain.pending?.kind, 'drink_size')
  assert.equal(brain.pending?.lineId, lId1)
  assert.equal(rRep.order.lines.find((l) => l.lineId === lId1)?.quantity, 2, 'No debe sumar antes de aclarar')
  assert.match(rRep.replyText, /Ya lleva 2 Horchata grandes.*otra.*una sola/i)
  const rFix = await brain.processCustomerTurn('grande pero un solo')
  assert.equal(brain.pending, null)
  const hLines1 = rFix.order.lines.filter((l) => /horchata/i.test(l.name))
  assert.equal(hLines1.length, 1)
  assert.equal(hLines1[0].name, 'Large Horchata')
  assert.equal(hLines1[0].quantity, 1, 'Debe quedar exactamente 1 Large Horchata, NO 3!')
  assert.match(rFix.replyText, /en total/i)
  assert.ok(rFix.toolsExecuted.includes('guard:drink_size_single_total_replace'))
  console.log('PASS 1 — Exact #863: 2x -> "una horchata" -> "grande pero un solo" => 1x Large Horchata')

  // PASS 2 — Case B (no lineId on pending) + EN "large, just one" + single-turn "solo una horchata grande"
  brain.resetForNewCar()
  seedTwoLargeHorchatas(brain)
  brain.pending = { kind: 'drink_size', rawDishName: 'Horchata', quantity: 1, notes: '', askedAtMs: Date.now() }
  const rCaseB = await brain.processCustomerTurn('grande pero un solo')
  assert.equal(rCaseB.order.lines.filter((l) => /horchata/i.test(l.name)).reduce((s, l) => s + l.quantity, 0), 1)
  assert.ok(rCaseB.toolsExecuted.includes('guard:drink_size_single_total_replace'))

  brain.resetForNewCar()
  seedTwoLargeHorchatas(brain)
  ;(brain as unknown as { lang: 'es' | 'en' }).lang = 'en'
  brain.pending = { kind: 'drink_size', rawDishName: 'Horchata', quantity: 1, notes: '', askedAtMs: Date.now() }
  const rEn = await brain.processCustomerTurn('large, just one')
  assert.equal(rEn.order.lines.filter((l) => /horchata/i.test(l.name)).reduce((s, l) => s + l.quantity, 0), 1)
  assert.match(rEn.replyText, /updated that to 1 large Horchata total/i)

  brain.resetForNewCar()
  seedTwoLargeHorchatas(brain)
  const r1Turn = await brain.processCustomerTurn('solo una horchata grande')
  assert.equal(r1Turn.order.lines.filter((l) => /horchata/i.test(l.name)).reduce((s, l) => s + l.quantity, 0), 1)
  assert.ok(r1Turn.toolsExecuted.includes('guard:fast_path_drink_single_total_replace'))
  console.log('PASS 2 — Case B (no lineId), EN "large, just one", and 1-turn "solo una horchata grande"')

  // PASS 3 — Legitimate repeats ("otra", different size "mediana", "déjalo así", masculine Tamarindo)
  brain.resetForNewCar()
  await brain.processCustomerTurn('una horchata grande')
  const rAskRep = await brain.processCustomerTurn('una horchata')
  assert.equal(brain.pending?.kind, 'drink_size')
  assert.ok(brain.pending?.lineId)
  const rAddAnother = await brain.processCustomerTurn('sí, otra')
  assert.equal(rAddAnother.order.lines.filter((l) => /Large Horchata/i.test(l.name)).reduce((s, l) => s + l.quantity, 0), 2)

  brain.resetForNewCar()
  await brain.processCustomerTurn('una horchata grande')
  const rDiffSize = await brain.processCustomerTurn('una horchata mediana')
  assert.equal(brain.pending, null, 'Tamaño distinto NO debe disparar guardia de repetición')
  assert.equal(rDiffSize.order.lines.some((l) => l.name === 'Large Horchata' && l.quantity === 1), true)
  assert.equal(rDiffSize.order.lines.some((l) => l.name === 'Medium Horchata' && l.quantity === 1), true)

  brain.resetForNewCar()
  await brain.processCustomerTurn('una horchata grande')
  await brain.processCustomerTurn('una horchata')
  const rKeep = await brain.processCustomerTurn('déjalo así')
  assert.equal(brain.pending, null)
  assert.equal(rKeep.order.lines.filter((l) => /Large Horchata/i.test(l.name)).reduce((s, l) => s + l.quantity, 0), 1)

  brain.resetForNewCar()
  await brain.processCustomerTurn('dos tamarindos grandes')
  const rMasc = await brain.processCustomerTurn('un tamarindo')
  assert.match(rMasc.replyText, /otro aparte o dejarlo en uno solo/i)
  console.log('PASS 3 — Legitimate repeats ("otra", diff size, "déjalo así", masculine Tamarindo)')

  // PASS 4 — Confirm-order guard when pending='meat' (2x Mulita + "No, es todo.") via deterministic mocked LLM response
  brain.resetForNewCar()
  seedTwoLargeHorchatas(brain)
  brain.pending = { kind: 'meat', rawDishName: 'Mulita', quantity: 2, askedAtMs: Date.now() }
  const aiModels = (brain as unknown as { ai: { models: { generateContent: (...args: unknown[]) => Promise<{ text: string }> } } }).ai.models
  const origGen = aiModels.generateContent.bind(aiModels)
  aiModels.generateContent = async () => ({
    text: JSON.stringify({
      reply: 'Perfecto, gracias.',
      actions: [{ tool: 'confirm_order', args: {} }],
    }),
  })
  try {
    const rBlock = await brain.processCustomerTurn('No, es todo.')
    assert.equal(rBlock.shouldCloseSession, false, 'NO debe cerrar con 2 mulitas pendientes de carne')
    assert.equal(brain.pending?.kind, 'meat')
    assert.equal(brain.pending?.confirmAfterResolve, true)
    assert.match(rBlock.replyText, /Antes de cerrar.*dos mulitas/i)
    assert.ok(rBlock.toolsExecuted.includes('confirm_order:blocked_unresolved_meat'))

    const rExplicitReject = await brain.processCustomerTurn('olvídalo, es todo')
    assert.ok(!rExplicitReject.toolsExecuted.includes('confirm_order:blocked_unresolved_meat'))
  } finally {
    aiModels.generateContent = origGen
  }
  console.log('PASS 4 — confirm_order blocked with pending 2x Mulita meat (and allowed on explicit reject)')

  // PASS 5 — LLM reply fallback infers pending='meat' (2x Mulita) when tools=[] and clarify omitted
  brain.resetForNewCar()
  seedTwoLargeHorchatas(brain)
  aiModels.generateContent = async () => ({
    text: JSON.stringify({
      reply: 'Claro, ¿de qué carne le gustaría sus dos mulitas?',
      actions: [],
    }),
  })
  try {
    const rInfer = await brain.processCustomerTurn('Sí, a dos bolitas.')
    assert.equal(brain.pending?.kind, 'meat')
    assert.equal(brain.pending?.rawDishName, 'Mulita')
    assert.equal(brain.pending?.quantity, 2)
    assert.ok(rInfer.toolsExecuted.includes('pending:inferred_meat_from_reply(2x Mulita)'))
  } finally {
    aiModels.generateContent = origGen
  }
  console.log('PASS 5 — LLM reply meat-pending fallback (2x Mulita when tools=[] and clarify omitted)')

  // PASS 6 — #966 Post-confirm DefenseInDepth: early real ingredient (<=10s) reopens; >10s or off-menu stays ignored
  assert.equal(shouldReopenConfirmedOrder({ text: 'guacamole', elapsedMs: 5_000 }), 'reopen_edit')
  assert.equal(shouldReopenConfirmedOrder({ text: 'light guacamole', elapsedMs: 4_000 }), 'reopen_edit')
  assert.equal(shouldReopenConfirmedOrder({ text: 'poca crema', elapsedMs: 8_000 }), 'reopen_edit')
  assert.equal(shouldReopenConfirmedOrder({ text: 'guacamole', elapsedMs: 12_000 }), 'ignore')
  assert.equal(shouldReopenConfirmedOrder({ text: 'And the coconut water', elapsedMs: 3_500 }), 'ignore')
  assert.equal(shouldReopenConfirmedOrder({ text: 'un burrito al pastor', elapsedMs: 5_000, existingLineNames: ['Burrito Pastor'] }), 'ignore')
  console.log('PASS 6 — #966 Post-confirm early ingredient (<=10s) reopens without relaxing >10s/off-menu guards')

  // PASS 7 — #972 Sub-order 2 empty: "la segunda" / "the second one" responds naturally in 0ms
  brain.resetForNewCar()
  ;(brain as unknown as { lang: 'es' | 'en' }).lang = 'en'
  await brain.processCustomerTurn('one large horchata')
  await brain.processCustomerTurn('Can I make a separate order?')
  const rSegEn = await brain.processCustomerTurn('la segunda')
  assert.equal(rSegEn.usedFastPath, true)
  assert.ok(rSegEn.toolsExecuted.includes('split_order:confirm_active_2'))
  assert.match(rSegEn.replyText, /second order/i)
  ;(brain as unknown as { lang: 'es' | 'en' }).lang = 'es'
  const rSegEs = await brain.processCustomerTurn('la segunda')
  assert.equal(rSegEs.usedFastPath, true)
  assert.match(rSegEs.replyText, /segunda orden/i)
  console.log('PASS 7 — #972 Sub-order 2 "la segunda" fast-path in EN/ES')

  console.log('\nALL v1.6.42 ORDER #863/#966/#972 TESTS PASSED (7/7)!')
}

run().catch((e) => {
  console.error('FAIL v1642:', e)
  process.exit(1)
})
