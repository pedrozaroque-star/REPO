/**
 * @module services/kore-native/tests/v1643-no-proactive-condiments
 * @description Pruebas reales (`npx tsx`) que certifican la eliminación total de la oferta PROACTIVA
 *   de condimentos extras en Kore Drive-Thru (Tacos Gavilan, USD), conservando al 100%:
 *   1. Impulso de bebida y postre en ES y EN (cero menciones de condimentos).
 *   2. Cierre inmediato en 1 paso en ES y EN al decir `"Es todo."`, `"Solamente."`, `"That's it."`, `"That's all."`, `"no veces"`.
 *   3. Atención y confirmación honesta cuando el CLIENTE pide explícitamente salsa, chiles, cebolla,
 *      cilantro, limones, frijoles de la olla (`$0.00`) o `side of beans` (`$2.49`).
 *   4. Cierre limpio cuando el cliente dice `"No quiero condimentos."` / `"Sin condimentos, gracias."` / `"No condiments."`.
 *   5. Eliminación de `ask_close_cond_es/en` en `voice-synth.ts`, `upsell:close_condiments_1x` en `order-brain.ts`,
 *      frase proactiva retirada en `contextual-ear.ts`, y candado en `buildLearnedRulesSection` (`lib/drive-thru-kore.ts`)
 *      que bloquea reglas futuras proactivas sin borrar `005db69a` / `b511f3c3` / `7fd79deb`.
 *
 * @businessRules
 * - Tacos Gavilan (`USD`). Sin `v1.6.42` regressions. Sin mutaciones a Supabase.
 *
 * @dataFlow
 * - Instancia `KoreOrderBrain` real con caché SSD / menú real de tienda 6 (`LA Central` interno).
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { KoreOrderBrain } from '../engine/order-brain'
import { BARE_NO_DRINK_REPLY_RE } from '../engine/asr-normalizer'
import { buildContextualEarSpec } from '../engine/contextual-ear'
import { buildKoreSystemPrompt, buildLearnedRulesSection, type ActiveKoreLearnedRule } from '../../../lib/drive-thru-kore'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'

function seedItems(
  brain: KoreOrderBrain,
  items: Array<{ name: string; qty: number; cue: string }>,
  lang: 'es' | 'en'
): void {
  brain.resetForNewCar(new Date('2026-12-28T15:30:00-08:00'))
  brain.lang = lang
  brain.langLocked = true
  let st = createKoreOrderState()
  for (const it of items) {
    const res = applyKoreTool(
      st,
      brain.menu,
      'add_item',
      { item_name: it.name, quantity: it.qty },
      {
        lang,
        taxRatePct: brain.taxRatePct,
        sessionCustomerTurns: [it.cue],
        applyTacoTuesday: true,
        now: brain.getSessionNow(),
      }
    )
    assert.equal(res.result.ok, true, `Failed seeding ${it.name}: ${JSON.stringify(res.result)}`)
    st = res.state
  }
  brain.order = st
}

const PROACTIVE_CONDIMENT_RE =
  /(?:ya\s+lleva\s+sus\s+condimentos|already\s+comes\s+with\s+condiments|gusta\s+algo\s+extra|need\s+anything\s+extra|alg[uú]n\s+condimento\s+extra|any\s+extra\s+condiments)/i

async function main() {
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
  })
  await brain.init()

  // 1. Cierre directo ES (sin preguntar condimentos extras en órdenes chicas ni grandes)
  for (const closePhrase of ['Es todo.', 'Solamente.', 'Ya es todo, gracias.']) {
    seedItems(
      brain,
      [
        { name: 'Taco Asada', qty: 4, cue: 'cuatro tacos de asada' },
        { name: 'Medium Coke', qty: 1, cue: 'una coca mediana' },
      ],
      'es'
    )
    const r = await brain.processCustomerTurn(closePhrase)
    assert.equal(r.shouldCloseSession, true, `ES "${closePhrase}" debe cerrar directo: ${JSON.stringify(r)}`)
    assert.equal(r.order.status, 'confirmed')
    assert.doesNotMatch(r.replyText, PROACTIVE_CONDIMENT_RE)
    assert.ok(!r.toolsExecuted.some((t) => t.includes('close_condiments_1x')), `Unexpected tool: ${r.toolsExecuted}`)
  }
  console.log('PASS 1 Cierre directo ES en 1 paso sin oferta proactiva de condimentos')

  // 2. Cierre directo EN (incluyendo "no veces" mishear de "No, that's it.")
  for (const closePhrase of ["That's it.", "That's all.", "That'll be it.", 'no veces']) {
    seedItems(
      brain,
      [
        { name: 'Super Burrito Asada', qty: 2, cue: 'two super asada burritos' },
        { name: 'Medium Horchata', qty: 1, cue: 'one medium horchata' },
      ],
      'en'
    )
    const r = await brain.processCustomerTurn(closePhrase)
    assert.equal(r.shouldCloseSession, true, `EN "${closePhrase}" debe cerrar directo: ${JSON.stringify(r)}`)
    assert.equal(r.order.status, 'confirmed')
    assert.doesNotMatch(r.replyText, PROACTIVE_CONDIMENT_RE)
    assert.ok(!r.toolsExecuted.some((t) => t.includes('close_condiments_1x')), `Unexpected tool: ${r.toolsExecuted}`)
  }
  console.log('PASS 2 Cierre directo EN en 1 paso (incl. "no veces") sin oferta proactiva de condimentos')

  // 3. Impulso bebida + postre CONSERVADO en ES y EN (cero condimentos en el impulso)
  brain.resetForNewCar(new Date('2026-12-28T15:30:00-08:00'))
  brain.lang = 'es'
  const esDrinkDessert = await brain.processCustomerTurn('Quiero dos tacos de asada.')
  assert.match(esDrinkDessert.replyText, /bebida o postre/i)
  assert.doesNotMatch(esDrinkDessert.replyText, /condimento|salsa|lim[oó]n|extra/i)
  const esNoDrink = await brain.processCustomerTurn('No, gracias.')
  assert.equal(esNoDrink.shouldCloseSession, false, 'Rechazar bebida/postre no debe cerrar la orden')
  assert.doesNotMatch(esNoDrink.replyText, PROACTIVE_CONDIMENT_RE)
  const esDone = await brain.processCustomerTurn('Es todo.')
  assert.equal(esDone.shouldCloseSession, true)
  assert.doesNotMatch(esDone.replyText, PROACTIVE_CONDIMENT_RE)

  brain.resetForNewCar(new Date('2026-12-28T15:30:00-08:00'))
  brain.lang = 'en'
  const enDrinkDessert = await brain.processCustomerTurn('Can I get two asada tacos?')
  assert.match(enDrinkDessert.replyText, /drink or dessert/i)
  assert.doesNotMatch(enDrinkDessert.replyText, /condiment|salsa|lime|extra/i)
  const enWithDrink = await brain.processCustomerTurn('A medium Horchata.')
  assert.doesNotMatch(enWithDrink.replyText, /drink or dessert|condiment|salsa|lime|extra/i)
  const enDone = await brain.processCustomerTurn("That's all.")
  assert.equal(enDone.shouldCloseSession, true)
  assert.doesNotMatch(enDone.replyText, PROACTIVE_CONDIMENT_RE)

  // Caso con bebida ya en carrito -> debe ofrecer solo postre (sin condimentos)
  seedItems(
    brain,
    [
      { name: 'Taco Asada', qty: 2, cue: 'two asada tacos' },
      { name: 'Medium Horchata', qty: 1, cue: 'one medium horchata' },
    ],
    'en'
  )
  const enDessertOnly = await brain.processCustomerTurn('One medium Coke.')
  assert.match(enDessertOnly.replyText, /dessert/i)
  assert.doesNotMatch(enDessertOnly.replyText, /condiment|salsa|lime|extra/i)
  console.log('PASS 3 Impulso bebida+postre ES y EN intacto (0 condimentos)')

  // 4. Peticiones EXPLÍCITAS del cliente conservadas al 100% (ES y EN)
  seedItems(brain, [{ name: 'Taco Asada', qty: 3, cue: 'tres tacos de asada' }], 'es')
  const askSalsaColor = await brain.processCustomerTurn('salsa')
  assert.equal(askSalsaColor.usedFastPath, true)
  assert.match(askSalsaColor.replyText, /salsa verde o roja/i)
  const extraGreen = await brain.processCustomerTurn('extra salsa verde')
  assert.ok(extraGreen.order.lines.some((l) => l.name === 'Salsa Verde (Cortesía)' && l.unitPrice === 0 && /EXTRA/.test(l.notes || '')))
  const askChilesType = await brain.processCustomerTurn('chiles')
  assert.match(askChilesType.replyText, /chiles asados con cebolla o en vinagre/i)
  const beansOnion = await brain.processCustomerTurn('Frijoles extra y cebolla asada')
  assert.ok(beansOnion.order.lines.some((l) => l.name === 'Frijol de la Olla (Cortesía)' && l.unitPrice === 0))
  assert.ok(beansOnion.order.lines.some((l) => l.name === 'Cebolla Asada (Cortesía)' && l.unitPrice === 0 && /EXTRA/.test(l.notes || '')))
  const vegLimes = await brain.processCustomerTurn('limones y cebolla y cilantro')
  assert.ok(vegLimes.order.lines.some((l) => l.name === 'Limes (Cortesía)' && l.unitPrice === 0))
  assert.ok(vegLimes.order.lines.some((l) => l.name === 'Onions & Cilantro (Cortesía)' && l.unitPrice === 0))
  const closeAfterExtras = await brain.processCustomerTurn('Es todo.')
  assert.equal(closeAfterExtras.shouldCloseSession, true)
  assert.doesNotMatch(closeAfterExtras.replyText, PROACTIVE_CONDIMENT_RE)

  seedItems(brain, [{ name: 'Super Burrito Asada', qty: 1, cue: 'one super asada burrito' }], 'en')
  const enGreen = await brain.processCustomerTurn('extra green salsa on the side')
  assert.ok(enGreen.order.lines.some((l) => l.name === 'Salsa Verde (Cortesía)' && l.unitPrice === 0 && /EXTRA/.test(l.notes || '')))
  const enLimes = await brain.processCustomerTurn('limes and onions and cilantro')
  assert.ok(enLimes.order.lines.some((l) => l.name === 'Limes (Cortesía)' && l.unitPrice === 0))
  assert.ok(enLimes.order.lines.some((l) => l.name === 'Onions & Cilantro (Cortesía)' && l.unitPrice === 0))
  const enPaidBeans = await brain.processCustomerTurn('side of beans')
  assert.ok(enPaidBeans.order.lines.some((l) => l.name === 'Beans' && l.unitPrice > 0))
  console.log('PASS 4 Peticiones explícitas de salsa, chiles, cebolla, cilantro, limones y frijoles 100% intactas (ES y EN)')

  // 5. Rechazo limpio de condimentos ("No quiero condimentos." / "Sin condimentos, gracias." / "No condiments.")
  for (const rejectPhrase of ['No quiero condimentos.', 'Sin condimentos, gracias.', 'No condiments.']) {
    assert.equal(BARE_NO_DRINK_REPLY_RE.test(rejectPhrase), true, `Must match BARE_NO_DRINK_REPLY_RE: ${rejectPhrase}`)
  }
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('No quiero condimentos, quiero una coca.'), false)
  seedItems(brain, [{ name: 'Taco Asada', qty: 2, cue: 'dos tacos de asada' }], 'es')
  brain.history.push({ id: 'k-legacy', role: 'kore', text: '¿Alguna bebida?', final: true, at: new Date().toISOString(), lang: 'es' })
  const rRejectEs = await brain.processCustomerTurn('No quiero condimentos.')
  assert.doesNotMatch(rRejectEs.replyText, PROACTIVE_CONDIMENT_RE)
  const rCloseEs = await brain.processCustomerTurn('Es todo.')
  assert.equal(rCloseEs.shouldCloseSession, true)
  console.log('PASS 5 Rechazo limpio "No quiero condimentos." / "No condiments." sin bucles')

  // 6. Auditoría estática de voice-synth.ts, order-brain.ts, contextual-ear.ts y lib/drive-thru-kore.ts
  const voiceSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/voice-synth.ts'), 'utf8')
  assert.doesNotMatch(voiceSrc, /ask_close_cond_es|ask_close_cond_en/, 'ask_close_cond_* must be removed from voice-synth.ts')
  assert.match(voiceSrc, /ask_upsell_both_es/)
  assert.match(voiceSrc, /ask_upsell_drink_en/)
  assert.match(voiceSrc, /ask_upsell_dessert_es/)

  const brainSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/order-brain.ts'), 'utf8')
  assert.doesNotMatch(brainSrc, /upsell:close_condiments_1x/, 'Proactive upsell:close_condiments_1x must be removed')
  assert.match(brainSrc, /PROHIBIDO ofrecer o preguntar proactivamente por condimentos extras/)

  const closeEarSpec = buildContextualEarSpec({ kind: 'close_condiments' })
  assert.ok(closeEarSpec, 'close_condiments contextual ear spec must stay usable for closing states')
  assert.doesNotMatch(closeEarSpec.promptHint, PROACTIVE_CONDIMENT_RE)

  const legacyPrompt = buildKoreSystemPrompt({
    storeId: 6,
    lang: 'es',
    menu: brain.menu,
    knowledge: [],
    taxRatePct: brain.taxRatePct,
  })
  assert.doesNotMatch(legacyPrompt, /Only ask about extra condiments/i)
  assert.match(legacyPrompt, /NEVER proactively offer extra condiments/i)
  console.log('PASS 6 Fast-clips, order-brain, contextual-ear y prompt legacy libres de oferta proactiva')

  // 7. Guardrail buildLearnedRulesSection bloquea reglas futuras proactivas pero conserva anti-proactivas (005db69a / 7fd79deb)
  const sampleRules: ActiveKoreLearnedRule[] = [
    {
      id: 'bad-1',
      storeId: null,
      itemKind: 'learned_rule',
      trigger: 'Al cerrar',
      ruleEs: 'Al cerrar la orden, siempre ofrecer condimentos extras y preguntar ¿gusta algo extra?',
      ruleEn: 'At close, always offer extra condiments and ask need anything extra?',
      appliesToChannels: 'drive_thru_only',
      syncedKbId: null,
    },
    {
      id: '005db69a-59f8-43c7-bc91-fe3d5eccff34',
      storeId: null,
      itemKind: 'learned_rule',
      trigger: 'Condimentos Gratis',
      ruleEs: 'Jamás preguntes de oficio qué condimentos gratis desea el cliente en órdenes normales.',
      ruleEn: 'Never proactively ask which free condiments the customer wants on standard orders.',
      appliesToChannels: 'both',
      syncedKbId: null,
    },
    {
      id: '7fd79deb-3c1f-4fd6-9047-1a7b40d615f0',
      storeId: null,
      itemKind: 'doubt_for_owner',
      trigger: 'Solo bebidas',
      ruleEs: 'Si la orden solo contiene bebidas, no ofrecer condimentos ni mencionar que ya los lleva.',
      ruleEn: 'If the order only contains drinks, do not offer condiments.',
      appliesToChannels: 'both',
      syncedKbId: null,
    },
  ]
  const renderedRulesEs = buildLearnedRulesSection(sampleRules, 'es')
  const renderedRulesEn = buildLearnedRulesSection(sampleRules, 'en')
  assert.doesNotMatch(renderedRulesEs, /siempre ofrecer condimentos extras/i)
  assert.doesNotMatch(renderedRulesEn, /always offer extra condiments/i)
  assert.match(renderedRulesEs, /Jamás preguntes de oficio/)
  assert.match(renderedRulesEs, /no ofrecer condimentos/)
  assert.match(renderedRulesEn, /Never proactively ask/)
  console.log('PASS 7 Guardrail buildLearnedRulesSection bloquea proactivas y conserva 005db69a / 7fd79deb')

  console.log('ALL_V1643_NO_PROACTIVE_CONDIMENTS_TESTS_PASSED=7/7')
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
