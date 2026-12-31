/**
 * @module services/kore-native/tests/v1656-silence-latency-and-closing-upsell
 * @description Suite determinista en runtime (`npx tsx`) para `TEG-KoreNative v1.6.56`
 *   (Tacos Gavilan `#6 LA Central` Torre 1):
 *   - T1: Versión `1.6.56`, caps `MAX_CONTINUOUS_VAD_MS=6800` / `SHORT_ANSWER_MAX_CONTINUOUS_VAD_MS=4200` (`#730`),
 *     `sustainedNoisySpeechPass` (`2:29:51 PM` `"una botella de agua"` `5520ms, 0.0116, 9.3dB`),
 *     2º prompt en cierre `[NO_SPEECH]` (`#16` `"Sí."`), `speech_unheard` en `[NO_SPEECH]` sostenido (`#7`/`#18`),
 *     y `index.ts` `CART_IDLE_NUDGE_MS=10_000` / `forcing prompt` en carrito no vacío.
 *   - T2 (Opción A): `"Cuatro burritos de asada, no crema."` -> directo `4x Super Burrito Asada [No Sour Cream]`;
 *     `"Cuatro burritos regulares de asada, no crema."` -> respeta Regular.
 *   - T3 (Bebida/postre al final): Durante la orden NO pregunta `"¿Alguna bebida o postre?"`; al decir `"Es todo."`
 *     ofrece `ask_upsell_both_es`, `"Sí"` pregunta cuál, `"No, gracias"` cierra; con bebida ya agregada ofrece solo postre.
 *   - T4 (`#11`): En `pending='meat'` de `Super Quesadilla`, `"Actually, can I get a regular one and can I get carne asada?"`
 *     agrega `1x Quesadilla Asada` (Regular `$9.19`, NO Super `$10.59`).
 *   - T5 (`#2`): En `pending='meat'` de `Super Nachos`, `"with Asada? And can you put the guacamole on the side?"`
 *     agrega `Super Nachos Asada` con `Guacamole aparte` sin tocar `Super Burrito Carnitas`.
 *   - T6 (`#3/#5`): Guardia de split parcial restaura el remanente `1x` cuando LLM reduce `2x -> 1x` en `"in one of them no tomato"`.
 *   - T7 (`#19`, `#685`, `#2`, `#6`): Bloquea cierre falso `"About all of it."`, responde honesto `"Are you a"` / `0 ms` seguimiento
 *     ingredientes, separa `inside` vs `on the side`, acepta `"Give me 1 second."` y limpia `& —` en `notes`.
 */

import dns from 'node:dns'
dns.setDefaultResultOrder('ipv4first')
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../engine/env'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { MAX_CONTINUOUS_VAD_MS, SHORT_ANSWER_MAX_CONTINUOUS_VAD_MS } from '../engine/transcriber'
import { inferSuperFromExcludedSuperOnlyMod } from '../engine/modifier-extractor'
import { KoreOrderBrain } from '../engine/order-brain'

function makeMockAi(
  fn: (lastUser?: string) => { lang?: 'es' | 'en'; actions?: Array<{ tool: string; args?: Record<string, unknown> }>; reply?: string; clarify?: unknown }
) {
  return {
    models: {
      generateContent: async () => {
        const p = fn()
        return {
          text: JSON.stringify({
            lang: p.lang ?? 'es',
            actions: p.actions ?? [],
            reply: p.reply ?? '',
            clarify: p.clarify ?? null,
          }),
        }
      },
    },
  }
}

async function makeBrain(
  llm?: () => { lang?: 'es' | 'en'; actions?: Array<{ tool: string; args?: Record<string, unknown> }>; reply?: string; clarify?: unknown }
): Promise<KoreOrderBrain> {
  const b = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: 'http://127.0.0.1:9',
    supabaseServiceKey: 'dummy-test-key',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
    onLog: () => {},
  })
  await b.init()
  b.resetForNewCar(new Date('2026-12-30T22:35:00Z'))
  ;(b as unknown as { ai: unknown }).ai = makeMockAi(llm || (() => ({ lang: 'es', actions: [], reply: 'MOCK_LLM' })))
  return b
}

async function main() {
  // T1: versión + VAD caps + Dual-Ear noisy sustained + closing 2nd prompt + ice-breaker force emit
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.5[6-9]\b/)
  assert.equal(MAX_CONTINUOUS_VAD_MS, 6_800)
  assert.equal(SHORT_ANSWER_MAX_CONTINUOUS_VAD_MS, 4_200)
  const trSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/transcriber.ts'), 'utf8')
  assert.match(trSrc, /sustainedNoisySpeechPass[\s\S]*snrHp85Db >= 7\.5[\s\S]*peakVoiceRms >= 0\.009/)
  assert.match(trSrc, /closingUnheardCountInCar >= 2/)
  assert.match(trSrc, /\[NO_SPEECH\] sustained real voice -> emitting speech_unheard/)
  assert.match(trSrc, /horchata.*jamaica.*bottled water/i)
  const idxSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/index.ts'), 'utf8')
  assert.match(idxSrc, /CART_IDLE_NUDGE_MS\s*=\s*10_000/)
  assert.match(idxSrc, /CART_IDLE_RETRY_MS\s*=\s*4_000/)
  assert.match(idxSrc, /Pending silence recovery forcing emit after/)
  console.log('PASS T1: version 1.6.56 + VAD caps (#730) + Dual-Ear noisy gate + zero-silence nudges')

  // T2: Opción A — "burrito / quesadilla / mulita sin crema / sin aguacate" -> Super directo
  assert.equal(inferSuperFromExcludedSuperOnlyMod('Burrito Asada', ['No Sour Cream'], 'cuatro burritos de asada no crema'), true)
  assert.equal(inferSuperFromExcludedSuperOnlyMod('Burrito Asada', ['No Sour Cream'], 'burrito regular de asada no crema'), false)
  assert.equal(inferSuperFromExcludedSuperOnlyMod('Quesadilla Asada', ['No Guacamole'], 'quesadilla de asada sin aguacate'), true)
  assert.equal(inferSuperFromExcludedSuperOnlyMod('Burrito Rice/Beans', ['No Sour Cream'], 'burrito de frijol y arroz sin crema'), false)
  const b2 = await makeBrain()
  const r2 = await b2.processCustomerTurn('Cuatro burritos de asada, no crema.', 'es')
  assert.equal(b2.pending, null, 'Opción A NO debe preguntar Regular o Super cuando dicen no crema')
  assert.equal(b2.order.lines.length, 1)
  assert.equal(b2.order.lines[0].name, 'Super Burrito Asada')
  assert.equal(b2.order.lines[0].quantity, 4)
  assert.ok(b2.order.lines[0].modifiers.some((m) => /no sour cream/i.test(m.name)), 'Debe conservar No Sour Cream')
  assert.doesNotMatch(r2.replyText, /regular o super/i)
  const b2reg = await makeBrain()
  await b2reg.processCustomerTurn('Un burrito regular de asada, sin crema.', 'es')
  assert.equal(b2reg.order.lines[0].name, 'Burrito Asada', 'Regular explícito DEBE respetarse')
  console.log('PASS T2 (Opción A): sin crema -> Super directo + regular explícito respetado')

  // T3: Bebida y postre al último (solo al decir "es todo")
  const b3 = await makeBrain()
  const r3a = await b3.processCustomerTurn('una torta de asada', 'es')
  assert.doesNotMatch(r3a.replyText, /bebida|postre|drink|dessert/i, 'A mitad de la orden NO debe ofrecer bebida/postre')
  const r3b = await b3.processCustomerTurn('Es todo.', 'es')
  assert.equal(r3b.shouldCloseSession, false, 'Debe ofrecer bebida/postre antes de cerrar')
  assert.match(r3b.replyText, /bebida o postre/i)
  const r3c = await b3.processCustomerTurn('No, gracias.', 'es')
  assert.equal(r3c.shouldCloseSession, true, 'Tras decir No gracias debe cerrar inmediatamente')
  // Verificar "Sí" tras oferta final
  const b3y = await makeBrain()
  await b3y.processCustomerTurn('una torta de asada', 'es')
  await b3y.processCustomerTurn('Es todo.', 'es')
  const r3y = await b3y.processCustomerTurn('Sí.', 'es')
  assert.equal(r3y.shouldCloseSession, false)
  assert.match(r3y.replyText, /qu[eé] bebida o postre/i)
  // Con bebida ya agregada solo ofrece postre
  const b3d = await makeBrain()
  await b3d.processCustomerTurn('una torta de asada', 'es')
  const r3d1 = await b3d.processCustomerTurn('una coca grande', 'es')
  assert.doesNotMatch(r3d1.replyText, /postre/i)
  const r3d2 = await b3d.processCustomerTurn('Es todo.', 'es')
  assert.equal(r3d2.shouldCloseSession, false)
  assert.match(r3d2.replyText, /postre/i)
  assert.doesNotMatch(r3d2.replyText, /bebida/i)
  console.log('PASS T3: drink/dessert offered ONLY at closing (both / dessert-only / Yes / No)')

  // T4 (#11): override super -> regular dentro de pending='meat'
  const b4 = await makeBrain()
  b4.lang = 'en'
  b4.langLocked = true
  b4.pending = { kind: 'meat', rawDishName: 'Super Quesadilla', quantity: 1, tier: 'super', modifiers: [], notes: '', askedAtMs: Date.now() }
  const r4 = await b4.processCustomerTurn('Actually, can I get a regular one and can I get carne asada?', 'en')
  assert.equal(b4.order.lines[0].name, 'Quesadilla Asada', `Esperaba Regular Quesadilla Asada, obtuve ${b4.order.lines[0].name}`)
  assert.match(r4.replyText, /regular/i)
  console.log('PASS T4 (#11): tier override super->regular in pending=meat')

  // T5 (#2): Super Nachos meat + guacamole on the side no toca Burrito Carnitas
  const b5 = await makeBrain()
  b5.lang = 'en'
  b5.langLocked = true
  await b5.processCustomerTurn('one super carnitas burrito', 'en')
  const burId = b5.order.lines[0].lineId
  b5.pending = { kind: 'meat', rawDishName: 'Super Nachos', quantity: 1, modifiers: [], notes: '', askedAtMs: Date.now() }
  await b5.processCustomerTurn('with Asada? And can you put the guacamole on the side?', 'en')
  assert.equal(b5.order.lines.find((l) => l.lineId === burId)?.notes || '', '', 'No debe tocar notas de Super Burrito Carnitas')
  const nachos = b5.order.lines.find((l) => /super nachos asada/i.test(l.name))
  assert.ok(nachos, 'Debe agregar Super Nachos Asada en 0 ms')
  assert.match(nachos!.notes || '', /guacamole aparte/i)
  console.log('PASS T5 (#2): Super Nachos Asada + Guacamole aparte isolated from Carnitas Burrito')

  // T6 (#3/#5): Partial-split guard restaura remanente 2x -> 1x+1x
  const b6 = await makeBrain(() => ({
    lang: 'en',
    actions: [
      { tool: 'update_item', args: { line_id: 'L1', quantity: 1, add_modifiers: ['No Tomato', 'No Guacamole'] } },
    ],
    reply: 'Perfect, 1 asada torta without guacamole or tomato. Anything else?',
    clarify: null,
  }))
  b6.lang = 'en'
  b6.langLocked = true
  await b6.processCustomerTurn('two asada tortas', 'en')
  assert.equal(b6.order.lines[0].quantity, 2)
  await b6.processCustomerTurn('Yes, in one of them no tomato and no avocado sauce.', 'en')
  const totalTortas = b6.order.lines.filter((l) => /torta asada/i.test(l.name)).reduce((s, l) => s + l.quantity, 0)
  assert.equal(totalTortas, 2, `Split parcial NO debe borrar torta (total=${totalTortas})`)
  console.log('PASS T6 (#3/#5): partial-split remainder guard preserves 2x -> 1x+1x')

  // T7 (#19, #685, #2, #6)
  const b7 = await makeBrain(() => ({
    lang: 'en',
    actions: [{ tool: 'confirm_order', args: {} }],
    reply: 'All set!',
    clarify: null,
  }))
  b7.lang = 'en'
  b7.langLocked = true
  await b7.processCustomerTurn('one super asada mulita', 'en')
  const r7close = await b7.processCustomerTurn('About all of it.', 'en')
  assert.equal(r7close.shouldCloseSession, false, '#19 "About all of it." JAMÁS debe cerrar en falso')
  assert.match(r7close.replyText, /bottle of water/i)

  const b7id = await makeBrain()
  b7id.lang = 'en'
  b7id.langLocked = true
  await b7id.processCustomerTurn('one regular asada burrito', 'en')
  const r7id = await b7id.processCustomerTurn('Are you a', 'en')
  assert.match(r7id.replyText, /^Yes, I'm the AI assistant/i)
  const r7ing = await b7id.processCustomerTurn("It doesn't have anything else in there?", 'en')
  assert.match(r7ing.replyText, /rice.*beans/i)
  const r7wait = await b7id.processCustomerTurn('Give me 1 second.', 'en')
  assert.match(r7wait.replyText, /Take your time/i)

  const b7sep = await makeBrain(() => ({
    lang: 'en',
    actions: [{ tool: 'update_item', args: { line_id: 'L1', add_modifiers: ['Onions & Cilantro', 'Salsa Verde'], notes: '& — Inside' } }],
    reply: 'Updated!',
    clarify: null,
  }))
  b7sep.lang = 'en'
  b7sep.langLocked = true
  await b7sep.processCustomerTurn('one regular asada burrito', 'en')
  await b7sep.processCustomerTurn('I want the cilantro and the onions inside. Yes. I will take green sauce on the side.', 'en')
  assert.match(b7sep.order.lines[0].notes || '', /Salsa Verde aparte/i)
  assert.doesNotMatch(b7sep.order.lines[0].notes || '', /^&/, 'sanitizeNotes debe limpiar & inicial')
  console.log('PASS T7 (#19/#685/#2/#6): About all of it guard, AI answer, 0ms ingredient followup, 1 second wait, salsa on side, clean notes')

  // T8 (#794): Plato recipe, "en vez de la ensalada" (interno "papelito", nunca dicho al cliente) & post_guard meat mismatch
  const menu = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'), 'utf8')).menu
  const { matchUnavailableNonMenuFast } = await import('../engine/asr-normalizer')
  assert.match(trSrc, /cleanMidSpeechPass/, 'transcriber.ts debe incluir cleanMidSpeechPass (#794)')
  const { applyKoreTool, formatKoreSpokenOrderReadback } = await import('../../../lib/drive-thru-kore-order')
  assert.equal(
    matchUnavailableNonMenuFast('En vez de la ensalada, ¿le puede echar extra frijol?', 'es', menu),
    null,
    '#794 no debe rechazar "en vez de la ensalada"'
  )
  assert.equal(
    matchUnavailableNonMenuFast('¿Me puede quitar la ensalada?', 'es', menu, { hasSaladDishInCart: true }),
    null,
    '#794 con Plato en carrito no debe rechazar ensalada'
  )
  assert.match(
    matchUnavailableNonMenuFast('Quiero una ensalada César', 'es', menu) || '',
    /no manejamos ensalada/i,
    'Ensalada standalone sin Plato sigue rechazándose'
  )

  const b8 = await makeBrain()
  const r8p = await b8.processCustomerTurn('¿Qué lleva el plato?', 'es')
  assert.match(r8p.replyText, /ensalada de lechuga y tomate/i)
  assert.match(r8p.replyText, /guacamole/i)
  assert.doesNotMatch(r8p.replyText, /papelito/i, 'JAMÁS decir papelito al cliente')
  const r8m = await b8.processCustomerTurn('¿Qué lleva el plato de milanesa?', 'es')
  assert.match(r8m.replyText, /ensalada de lechuga y tomate/i)
  assert.doesNotMatch(r8m.replyText, /guacamole/i, 'Plato Milanesa no lleva guacamole')
  assert.doesNotMatch(r8m.replyText, /papelito/i, 'JAMÁS decir papelito al cliente')

  // Direct applyKoreTool check on Plato Pollo: "En vez de la ensalada" + "Extra frijol" -> $10.59, $0.00 extra
  const pInit = applyKoreTool(
    { status: 'building', version: 1, lines: [] } as any,
    menu,
    'add_item',
    { item_name: 'Plato Pollo', quantity: 1, modifiers: ['Corn Tortilla', 'En vez de la ensalada', 'Extra frijol'] },
    { customerText: 'Plato pollo maiz en vez de la ensalada extra frijol' }
  )
  assert.equal((pInit.result as any).ok, true)
  const pLine = pInit.state.lines[0]
  assert.equal(pLine.lineTotalCents, 1059, 'Plato Pollo con swap ensalada -> extra frijol debe costar $10.59')
  assert.ok(pLine.modifiers.some((m) => /no lettuce/i.test(m.name)), 'Debe aplicar No Lettuce nativo')
  assert.match(pLine.notes || '', /extra frijol/i, 'Debe guardar Extra frijol en notes')

  // post_guard meat mismatch: con L1 Burrito Asada + L2 Plato Pollo, "de asada no cebolla no cilantro salsa" NO debe mutar Plato Pollo
  const b8g = await makeBrain(() => ({
    lang: 'es',
    actions: [],
    reply: 'Entendido, sin cebolla ni cilantro.',
    clarify: null,
  }))
  b8g.lang = 'es'
  b8g.langLocked = true
  await b8g.processCustomerTurn('un burrito regular de asada', 'es')
  const addedPollo = applyKoreTool(
    b8g.order,
    menu,
    'add_item',
    { item_name: 'Plato Pollo', quantity: 1, modifiers: ['Corn Tortilla'] },
    { customerText: 'un plato de pollo con tortillas de maiz' }
  )
  b8g.order = addedPollo.state
  await b8g.processCustomerTurn('de asada no cebolla no cilantro salsa', 'es')
  const polloLine = b8g.order.lines.find((l) => /plato pollo/i.test(l.name))!
  assert.ok(
    !polloLine.modifiers.some((m) => /no onion|no cilantro/i.test(m.name)),
    'post_guard NO debe mutar Plato Pollo cuando el cliente dijo "de asada"'
  )
  console.log('PASS T8 (#794): Plato recipe (no papelito), en vez de la ensalada swap $0.00, post_guard meat mismatch blocked')

  // T9 (#865): Mixed half-and-half aguas frescas/drinks ($0.00) + block silent singular dish_family_swap
  const b9swap = await makeBrain(() => ({ lang: 'en', actions: [], reply: 'Got it.', clarify: null }))
  b9swap.lang = 'en'
  b9swap.langLocked = true
  await b9swap.processCustomerTurn('asada torta', 'en')
  const r9q = await b9swap.processCustomerTurn('quesadilla', 'en')
  assert.ok(
    !r9q.toolsExecuted.some((t) => t.includes('dish_family_swap')),
    '#865 "quesadilla" singular sin cue NO debe sobrescribir Torta Asada'
  )
  assert.ok(b9swap.order.lines.some((l) => /torta asada/i.test(l.name)), 'Torta Asada debe seguir intacta')

  const b9en = await makeBrain()
  b9en.lang = 'en'
  b9en.langLocked = true
  const r9pj = await b9en.processCustomerTurn('Can I have a large drink, but I want half piña and half jamaica?', 'en')
  assert.equal(r9pj.usedFastPath, true)
  assert.equal(b9en.order.lines[0].name, 'Large Piña')
  assert.equal(b9en.order.lines[0].lineTotalCents, 409, 'Mixed large drink cuesta $4.09 (no $8.18)')
  assert.equal(b9en.order.lines[0].notes, 'Mitad Piña / Mitad Jamaica')
  assert.match(r9pj.replyText, /half pineapple and half jamaica/i)

  const b9tj = await makeBrain()
  b9tj.lang = 'en'
  b9tj.langLocked = true
  const r9tj = await b9tj.processCustomerTurn('and a large Can I have a large drink, but I want half tea and half jamaica?', 'en')
  assert.equal(r9tj.usedFastPath, true)
  assert.equal(b9tj.order.lines[0].name, 'Large Iced Tea')
  assert.equal(b9tj.order.lines[0].lineTotalCents, 409)
  assert.match(r9tj.replyText, /half iced tea and half jamaica/i)

  const b9es = await makeBrain()
  b9es.lang = 'es'
  b9es.langLocked = true
  const r9es = await b9es.processCustomerTurn('Dame un agua grande mitad horchata y mitad jamaica', 'es')
  assert.equal(r9es.usedFastPath, true)
  assert.equal(b9es.order.lines[0].name, 'Large Horchata')
  assert.equal(b9es.order.lines[0].lineTotalCents, 409)
  assert.match(r9es.replyText, /mitad horchata y mitad jamaica/i)

  const b9nosz = await makeBrain()
  b9nosz.lang = 'en'
  b9nosz.langLocked = true
  const r9ns1 = await b9nosz.processCustomerTurn('Can I have a drink, half jamaica and half piña?', 'en')
  assert.equal(b9nosz.pending?.kind, 'drink_size')
  assert.match(r9ns1.replyText, /medium or large/i)
  const r9ns2 = await b9nosz.processCustomerTurn('Large', 'en')
  assert.equal(b9nosz.order.lines[0].name, 'Large Jamaica')
  assert.equal(b9nosz.order.lines[0].lineTotalCents, 409)
  assert.equal(b9nosz.order.lines[0].notes, 'Mitad Jamaica / Mitad Piña')
  assert.match(r9ns2.replyText, /half jamaica and half pineapple/i)

  const b9ap = await makeBrain()
  b9ap.lang = 'en'
  b9ap.langLocked = true
  await b9ap.processCustomerTurn('One medium Arnold Palmer', 'en')
  assert.equal(b9ap.order.lines[0].name, 'Medium Iced Tea')
  assert.equal(b9ap.order.lines[0].lineTotalCents, 359)
  assert.equal(b9ap.order.lines[0].notes, 'Mitad Iced Tea / Mitad Lemonade')
  assert.match(
    formatKoreSpokenOrderReadback(b9ap.order, { lang: 'en', includeTotal: false }).itemsReadback,
    /half iced tea and half lemonade/i
  )
  console.log('PASS T9 (#865): mixed half-and-half aguas frescas ($0.00, ES/EN, size clarify, Arnold Palmer) + singular dish_family_swap blocked')

  // T10 (#900 6:56 PM PT): Post-confirm reopening on "Quiero ordenar otra cosa." and "Quería una quesadilla de asada."
  const { shouldReopenConfirmedOrder } = await import('../engine/index')
  assert.equal(
    shouldReopenConfirmedOrder({
      text: 'Quiero ordenar otra cosa.',
      elapsedMs: 3_000,
      existingLineNames: ['Super Quesadilla Pastor'],
      menu,
    }),
    'reopen_edit',
    '#900 debe reabrir inmediatamente ante "Quiero ordenar otra cosa."'
  )
  assert.equal(
    shouldReopenConfirmedOrder({
      text: 'Quería una quesadilla de asada.',
      elapsedMs: 8_000,
      existingLineNames: ['Super Quesadilla Pastor'],
      menu,
    }),
    'reopen_edit',
    '#900 debe reabrir ante "Quería una quesadilla de asada."'
  )
  assert.equal(
    shouldReopenConfirmedOrder({
      text: 'I want to order something else.',
      elapsedMs: 4_000,
      existingLineNames: ['Burrito Asada'],
      menu,
    }),
    'reopen_edit'
  )
  console.log('PASS T10 (#900): post-confirm reopen works for "Quiero ordenar otra cosa." / "Quería..." / EN equivalent')

  console.log('\nALL_V1656_TESTS_PASSED')
}
main().catch((e) => {
  console.error(e)
  process.exit(1)
})
