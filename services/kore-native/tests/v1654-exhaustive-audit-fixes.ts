/**
 * @module services/kore-native/tests/v1654-exhaustive-audit-fixes
 * @description Suite determinista en runtime (`npx tsx`) para `TEG-KoreNative v1.6.54`,
 *   reproduciendo y certificando TODOS los fallos P0/P1 de la auditoría exhaustiva
 *   `2026-12-30` (`#6 LA Central` Torre 1, `08:05–11:12 AM PT`):
 *   - T1: Versión `1.6.54` y `vocab.ts` balanceado (sin `'Tacos Gavilan'` en slot #1, `Regular Burrito` + `regular` vs `Super Burrito` + `super`, números y cierres).
 *   - T2 (`#17`, `asr-normalizer.ts` & `contextual-ear.ts`): `"Representative."`, `"Is there anyone here representative?"`, negaciones, `AI_IDENTITY`, `"Asada, no pastor"`, `"carnitas on the side"`, `"I came for tacos"`, `"Yes, those are horchatas"`, `ANY_DRINK_LINE_RE` plurales, `CONFIRM_YES_RE` acentos, `ADDITIVE_QTY_CUE_RE`, `isGreetingEchoTranscript("Gavilan")`, `contextual-ear` `tier` clipped protection & `coffee` `\b`.
 *   - T3 (`#19` `11:07 AM`): `"no cheese"` en `Burrito Pastor` regular -> `0 ms` `fast:no_cheese_by_default`, cero bucle `anti_lie_cart_readback`.
 *   - T4 (`#15` `11:00 AM`): `"una de regular"` reemplaza `1x Super Mulita Asada` -> `1x Mulita Asada` (cero duplicado), y `inferBurritoTierFromRecipe` respeta `"Regular"` explícito.
 *   - T5 (`#16` `11:03 AM`): `"Por favor la lengua por favor."` -> `dish_for_meat(Lengua)` -> `"de un burro"` conserva `Lengua` (cero `blocked_hallucinated_meat`).
 *   - T6 (`#12` `10:21 AM`): `"dos dos"` actualiza `L4` (`1x Taco Pollo` -> `2x`) en vez de confirmar `L2` (`2x Champurrado`), y `"los tacos de pollo"` no dispara `fast_reaffirm_same_qty`.
 *   - T7 (`#5/#6` `09:28`/`09:48 AM`): `"un burrito de asada"` + `"un burrito con queso"` (sin señal de corrección) NO dispara `tier_replaced_by_correction`.
 *   - T8 (`#2/#10` `09:15`/`10:12 AM`): carne suelta `"asada"` jamás emite eco fantasma sin platillo ni inventa `Torta Asada`.
 *   - T9 (`08:41 AM`): modificadores `"con queso adentro y cilantro y cebolla"` se preservan en `pending` durante pregunta `Regular/Super`.
 *   - T10 (`#4/#13` `09:25`/`10:29 AM`): readback sin `y Preparados`, sin `con Solo`, notas separadas por coma, agrupación `"todo con condimentos y salsa aparte"`, café plural y `"No. Solo."`.
 */

import dns from 'node:dns'
dns.setDefaultResultOrder('ipv4first')
import assert from 'node:assert/strict'
import path from 'node:path'
import '../engine/env'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { CORE_TACOS_GAVILAN_VOCABULARY, buildTacosGavilanCustomVocabulary } from '../engine/vocab'
import {
  HUMAN_CASHIER_REQUEST_RE,
  AI_IDENTITY_QUESTION_RE,
  normalizeAsrOrderPhrases,
  isGreetingEchoTranscript,
  ANY_DRINK_LINE_RE,
  CONFIRM_YES_RE,
  ADDITIVE_QTY_CUE_RE,
  BARE_NO_DRINK_REPLY_RE,
} from '../engine/asr-normalizer'
import { buildContextualEarSpec, isOutOfContextForActiveState } from '../engine/contextual-ear'
import { inferBurritoTierFromRecipe } from '../engine/modifier-extractor'
import { sanitizeSpokenReadbackLeaks } from '../engine/spoken-formatter'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  createKoreOrderState,
  detectKoreCashierVerbalTakeoverCue,
  formatKoreSpokenOrderReadback,
} from '../../../lib/drive-thru-kore-order'

function makeMockBrainAi(
  responder: () => { lang?: 'es' | 'en'; actions?: Array<{ tool: string; args?: Record<string, unknown> }>; reply?: string; clarify?: unknown }
) {
  return {
    models: {
      generateContent: async () => {
        const p = responder()
        return {
          text: JSON.stringify({
            lang: p.lang ?? 'en',
            actions: p.actions ?? [],
            reply: p.reply ?? '',
            clarify: p.clarify ?? null,
          }),
        }
      },
    },
  }
}

async function makeBrain(llm?: () => { lang?: 'es' | 'en'; actions?: Array<{ tool: string; args?: Record<string, unknown> }>; reply?: string; clarify?: unknown }): Promise<KoreOrderBrain> {
  const b = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: 'http://127.0.0.1:9',
    supabaseServiceKey: 'dummy-test-key',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
    onLog: () => {},
  })
  await b.init()
  b.resetForNewCar(new Date('2026-12-30T19:00:00Z'))
  ;(b as any).ai = makeMockBrainAi(llm || (() => ({ lang: 'es', actions: [], reply: 'MOCK_LLM' })))
  return b
}

async function run() {
  console.log('=== [T1] VERSION & VOCAB.TS ===')
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:5[4-9]|[6-9]\d)$/)
  assert.ok(CORE_TACOS_GAVILAN_VOCABULARY.length <= 100)
  assert.ok(!CORE_TACOS_GAVILAN_VOCABULARY.includes('Tacos Gavilan'), 'Tacos Gavilan must not bias customVocab')
  assert.ok(CORE_TACOS_GAVILAN_VOCABULARY.includes('Regular Burrito'))
  assert.ok(CORE_TACOS_GAVILAN_VOCABULARY.includes('Super Burrito'))
  assert.ok(CORE_TACOS_GAVILAN_VOCABULARY.includes('one') && CORE_TACOS_GAVILAN_VOCABULARY.includes('uno'))
  const built = buildTacosGavilanCustomVocabulary([])
  assert.ok(built.length <= 100)
  console.log(`PASS T1: v1.6.54 & vocab balanced (${CORE_TACOS_GAVILAN_VOCABULARY.length}/100)`)

  console.log('=== [T2] #17 ASR-NORMALIZER & CONTEXTUAL-EAR ===')
  assert.equal(HUMAN_CASHIER_REQUEST_RE.test('Representative.'), true)
  assert.equal(HUMAN_CASHIER_REQUEST_RE.test('Is there anyone here representative?'), true)
  assert.equal(HUMAN_CASHIER_REQUEST_RE.test("I don't need a manager"), false)
  assert.equal(HUMAN_CASHIER_REQUEST_RE.test('vengo con alguien'), false)
  assert.equal(AI_IDENTITY_QUESTION_RE.test('¿Estoy hablando con un robot?'), true)
  assert.equal(isGreetingEchoTranscript('Gavilan', 'Bienvenido a Tacos Gavilan. What can I get started for you?', 3000), true)
  assert.equal(normalizeAsrOrderPhrases('Asada, no pastor'), 'Asada, no pastor')
  assert.equal(normalizeAsrOrderPhrases('carnitas on the side'), 'carnitas on the side')
  assert.equal(normalizeAsrOrderPhrases('I came for tacos'), 'I came for tacos')
  assert.equal(normalizeAsrOrderPhrases('Yes, those are horchatas'), 'Yes, those are horchatas')
  assert.equal(normalizeAsrOrderPhrases('solo 8 te grande'), 'una horchata grande')
  assert.equal(ANY_DRINK_LINE_RE.test('dos horchatas'), true)
  assert.equal(ANY_DRINK_LINE_RE.test('two cokes'), true)
  assert.equal(CONFIRM_YES_RE.test('Sí, por favor'), true)
  assert.equal(ADDITIVE_QTY_CUE_RE.test('Es todo, nada más'), false)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('No. Solo.'), true)
  assert.equal(isOutOfContextForActiveState('ular', { kind: 'tier', lang: 'es' }), false)
  assert.equal(isOutOfContextForActiveState('guacamole', { kind: 'close_condiments', lang: 'en' }), false)
  assert.equal(buildContextualEarSpec({ kind: 'coffee_condiments', lang: 'en' })?.matchesChoice('done'), false)
  assert.equal(detectKoreCashierVerbalTakeoverCue('Okay, tiene una quesadilla', { allowCashierQuestions: true, allowShortCashierPrompts: true }), true)
  assert.equal(detectKoreCashierVerbalTakeoverCue('I got it', { allowCashierQuestions: true, allowShortCashierPrompts: true }), true)
  console.log('PASS T2: ASR normalizer, contextual-ear & cashier verbal cue')

  console.log('=== [T3] #19 "no cheese" ON REGULAR BURRITO PASTOR ===')
  const b19 = await makeBrain()
  await b19.processCustomerTurn('Yeah, can I get a regular al pastor burrito?', 'en')
  const r19 = await b19.processCustomerTurn('no cheese', 'en')
  assert.ok(r19.toolsExecuted.some((t) => t.startsWith('fast:no_cheese_by_default(')), `got tools=${JSON.stringify(r19.toolsExecuted)}`)
  assert.ok(!r19.toolsExecuted.some((t) => t.includes('anti_lie')))
  assert.match(r19.replyText, /doesn't come with cheese/i)
  console.log('PASS T3: #19 0ms no_cheese_by_default')

  console.log('=== [T4] #15 "una de regular" REPLACES SUPER MULITA & inferBurritoTierFromRecipe ===')
  const b15 = await makeBrain()
  await b15.processCustomerTurn('una mulita de asada', 'es')
  await b15.processCustomerTurn('super', 'es')
  assert.equal(b15.order.lines.length, 1)
  assert.equal(b15.order.lines[0].name, 'Super Mulita Asada')
  await b15.processCustomerTurn('una de regular', 'es')
  assert.equal(b15.order.lines.length, 1, `Expected 1 line, got: ${b15.order.lines.map((l) => l.name)}`)
  assert.equal(b15.order.lines[0].name, 'Mulita Asada')
  const infReg = inferBurritoTierFromRecipe('Burrito Asada', [], 'Regular with guacamole and sour cream', 1)
  assert.equal(infReg.tier, 'regular')
  assert.deepEqual(infReg.extraMods, ['Guacamole', 'Sour Cream'])
  console.log('PASS T4: #15 tier replacement (no duplicate) & Regular respected')

  console.log('=== [T5] #16 "Por favor la lengua por favor." -> "de un burro" ===')
  const b16 = await makeBrain()
  const r16a = await b16.processCustomerTurn('Por favor la lengua por favor.', 'es')
  assert.equal(b16.pending?.kind, 'dish_for_meat')
  assert.equal(b16.pending?.meat, 'Lengua')
  const r16b = await b16.processCustomerTurn('de un burro', 'es')
  assert.equal(b16.pending?.kind, 'tier', `got pending=${JSON.stringify(b16.pending)} reply="${r16b.replyText}"`)
  assert.equal(b16.pending?.meat, 'Lengua')
  assert.ok(!r16b.toolsExecuted.some((t) => t.includes('blocked_hallucinated_meat')))
  console.log('PASS T5: #16 dish_for_meat preserves Lengua across "de un burro"')

  console.log('=== [T6] #12 "dos dos" UPDATES L4 & "los tacos de pollo" NOT REAFFIRMED AS 1x ===')
  const b12 = await makeBrain()
  await b12.processCustomerTurn('Hola, ¿me das dos tacos de asada?', 'es')
  await b12.processCustomerTurn('Dos champurrados.', 'es')
  await b12.processCustomerTurn('Y una quesadilla de asada.', 'es')
  await b12.processCustomerTurn('Regular.', 'es')
  await b12.processCustomerTurn('tacos de pollo', 'es')
  const r12 = await b12.processCustomerTurn('dos dos', 'es')
  assert.ok(r12.toolsExecuted.some((t) => t.startsWith('update_item:bare_num_last_line(')), `got tools=${JSON.stringify(r12.toolsExecuted)}`)
  const polloLine = b12.order.lines.find((l) => /taco pollo/i.test(l.name))
  assert.equal(polloLine?.quantity, 2)
  const b12b = await makeBrain()
  await b12b.processCustomerTurn('tacos de pollo', 'es')
  const r12b = await b12b.processCustomerTurn('los tacos de pollo', 'es')
  assert.ok(!r12b.toolsExecuted.some((t) => t.includes('fast_reaffirm_same_qty')))
  console.log('PASS T6: #12 bare number updates L4 & unnumbered plural never reaffirms 1x')

  console.log('=== [T7] #5/#6 NO DESTRUCTIVE tier_replaced_by_correction WITHOUT CORRECTION CUE ===')
  const b5 = await makeBrain()
  await b5.processCustomerTurn('un burrito de asada', 'es')
  const r5 = await b5.processCustomerTurn('un burrito con queso', 'es')
  assert.ok(!r5.toolsExecuted.some((t) => t.includes('tier_replaced_by_correction')))
  console.log('PASS T7: #5/#6 burrito pending preserved without explicit correction cue')

  console.log('=== [T8] #2/#10 BARE MEAT NO PHANTOM ACK & NO DISH INVENTION ===')
  const b2 = await makeBrain()
  await b2.processCustomerTurn('can I get a regular asada burrito?', 'en')
  const r2 = await b2.processCustomerTurn('asada', 'en')
  assert.ok(r2.toolsExecuted.some((t) => t.startsWith('guard:bare_meat_clarify_dish(')), `got tools=${JSON.stringify(r2.toolsExecuted)}`)
  assert.ok(!/^sure thing, asada/i.test(r2.replyText))
  const b10 = await makeBrain(() => ({
    lang: 'en',
    actions: [{ tool: 'add_item', args: { item_name: 'Torta Asada', quantity: 1 } }],
    reply: 'Got it, 1 asada torta.',
  }))
  await b10.processCustomerTurn('can I get a medium horchata?', 'en')
  const r10 = await b10.processCustomerTurn('asada', 'en')
  assert.ok(!b10.order.lines.some((l) => /torta/i.test(l.name)), `Should not invent Torta Asada! lines=${b10.order.lines.map((l) => l.name)}`)
  console.log('PASS T8: #2 no phantom echo & #10 no invented Torta Asada')

  console.log('=== [T9] 08:41 MODIFIERS PRESERVED DURING Regular/Super ===')
  const b0841 = await makeBrain()
  await b0841.processCustomerTurn('¿Me da un burrito de asada, por favor?', 'es')
  await b0841.processCustomerTurn('Va a ser con queso adentro y cilantro y cebolla.', 'es')
  assert.ok(b0841.pending?.modifiers?.includes('Jack Cheese'), `pending=${JSON.stringify(b0841.pending)}`)
  assert.ok(b0841.pending?.modifiers?.includes('Onions & Cilantro'), `pending=${JSON.stringify(b0841.pending)}`)
  console.log('PASS T9: 08:41 inline mods saved on pending tier')

  console.log('=== [T10] #4/#13 READBACK CLEANUP, GROUPING & PLURAL COFFEE ===')
  const ord: any = {
    ...createKoreOrderState(),
    lines: [
      { lineId: 'L1', itemGuid: 'g1', name: 'Super Nachos', quantity: 1, basePrice: 12.99, basePriceCents: 1299, unitPrice: 12.99, unitPriceCents: 1299, lineTotal: 12.99, lineTotalCents: 1299, category: 'Nachos', modifiers: [], notes: 'Preparados, Condimentos y salsa aparte' },
      { lineId: 'L2', itemGuid: 'g2', name: 'Torta Asada', quantity: 1, basePrice: 9.69, basePriceCents: 969, unitPrice: 9.69, unitPriceCents: 969, lineTotal: 9.69, lineTotalCents: 969, category: 'Tortas', modifiers: [], notes: 'Condimentos y salsa aparte' },
    ],
  }
  const rb = formatKoreSpokenOrderReadback(ord, { lang: 'es', includeTotal: false }).itemsReadback
  assert.ok(!/Preparados/i.test(rb), `Preparados leaked: ${rb}`)
  assert.ok(!/Condimentos y salsa aparte.*Condimentos y salsa aparte/i.test(rb), `repeated side note not grouped: ${rb}`)
  assert.ok(/todo con condimentos y salsa aparte/i.test(rb), `expected grouped suffix, got: ${rb}`)
  const ordSolo: any = {
    ...createKoreOrderState(),
    lines: [
      { lineId: 'L1', itemGuid: 'g2', name: 'Torta Asada', quantity: 1, basePrice: 9.69, basePriceCents: 969, unitPrice: 9.69, unitPriceCents: 969, lineTotal: 9.69, lineTotalCents: 969, category: 'Tortas', modifiers: [], notes: 'Solo' },
    ],
  }
  const rbSolo = formatKoreSpokenOrderReadback(ordSolo, { lang: 'es', includeTotal: false }).itemsReadback
  assert.ok(!/con\s+Solo\b/i.test(rbSolo), `con Solo leaked: ${rbSolo}`)
  assert.equal(sanitizeSpokenReadbackLeaks('1 burrito con Solo.', 'es'), '1 burrito sin condimentos.')
  const bCoffee = await makeBrain()
  const rCof = await bCoffee.processCustomerTurn('tres cafés', 'es')
  assert.equal(bCoffee.pending?.kind, 'coffee_type')
  assert.equal(bCoffee.pending?.quantity, 3)
  assert.match(rCof.replyText, /los prefiere/i)
  console.log('PASS T10: #4/#13 readback clean & grouped + plural coffee')

  console.log('\nALL_V1654_TESTS_PASSED')
}

run().catch((err) => {
  console.error('V1654_TEST_FAILED:', err)
  process.exit(1)
})
