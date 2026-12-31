/**
 * @module services/kore-native/tests/v1657-unprimed-ear-ice-and-thanks
 * @description Suite determinista en runtime (`npx tsx`) para `TEG-KoreNative v1.6.57`
 *   cubriendo los 3 abandonos reales de `v1.6.56` (`24c66411`, `a596feb6`, `d7823306`):
 *   - T1: Versión `1.6.57`, `shouldUseCleanUnprimedReverifyPrompt` activo para `dish`, `dish_for_meat`,
 *     `nachos_placement` (y `drink_or_dessert >= 64_000`), intacto `false` en `tortilla`.
 *   - T2 (`24c66411`): `reverifyContextualFinal` usa prompt neutro sin lista en `dish` y `nachos_placement`,
 *     rechaza `"No, not"` / `"carnitas"` y emite el texto original sin alucinar `"Super Nachos"` / `"aparte"`.
 *   - T3 (`24c66411` + `cleanMidSpeechPass`): `hello_reassure_with_cart` omite el tope VAD de `4.2 s`;
 *     `cleanMidSpeechPass` permite `peakVoiceRms >= 0.0105` cuando `snrHp85Db >= 14.0`.
 *   - T4 (`a596feb6`): `"no hielo"` durante `pending.kind === 'drink_size'` (`Jamaica`) guarda `'Sin hielo'`
 *     en `pending.notes` y mantiene `drink_size` abierto; `"mediana"` agrega `1x Medium Jamaica [Sin hielo]`
 *     sin tocar `Super Nachos Cabeza`.
 *   - T5 (`a596feb6`): si el LLM intenta `update_item` con `{ notes: 'Sin hielo' }` sobre `Super Nachos Cabeza`
 *     mientras existe `drink_size` pendiente (o bebida fría en carrito), el guard bloquea `{Sin hielo}` en comida
 *     y lo redirige a la bebida.
 *   - T6 (`a596feb6`): recap demostrativo `"Ese champurrado, los nachos de cabeza y"` responde lectura real
 *     sin preguntar `"¿qué más agrega?"`; eco suelto post-`remove_item` (`"Champurrado"`) y post-recap
 *     (`"sí. Nachos de cabeza."`) piden confirmación antes de duplicar; pero `"Otro champurrado"` y
 *     `"Dame un champurrado"` sí agregan normalmente.
 *   - T7 (`d7823306`): doble `"Thank you. Thank you."` -> `"Thank you."` omite la oferta de bebida/postre
 *     y confirma la orden directo; `"Es todo."` (1ª vez) sigue ofreciendo bebida/postre una sola vez.
 *   - T8 (`index.ts`): copy limpio en `drink_prompt` (sin `"solo la comida está bien"`).
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  KoreNativeTranscriber,
  shouldUseCleanUnprimedReverifyPrompt,
} from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'

function makeMockAi(handler: (prompt: string) => unknown) {
  return {
    models: {
      generateContent: async (req: { contents: unknown }) => {
        const out = handler(String(req?.contents || ''))
        return { text: typeof out === 'string' ? out : JSON.stringify(out) }
      },
    },
  }
}

async function makeBrain(llm?: (prompt: string) => unknown) {
  const b = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: 'https://dummy.supabase.co',
    supabaseServiceKey: 'dummy-test-key',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
    onLog: () => {},
  })
  await b.init()
  b.resetForNewCar(new Date('2026-12-31T03:24:00Z'))
  ;(b as unknown as { ai: unknown }).ai = makeMockAi(llm || (() => ({ lang: 'es', actions: [], reply: 'MOCK_LLM' })))
  return b
}

async function waitForMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25))
}

async function main() {
  // T1: versión + shouldUseCleanUnprimedReverifyPrompt
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:5[7-9]|[6-9]\d)\b/)
  assert.equal(shouldUseCleanUnprimedReverifyPrompt('dish', 8_000), true)
  assert.equal(shouldUseCleanUnprimedReverifyPrompt('dish_for_meat', 8_000), true)
  assert.equal(shouldUseCleanUnprimedReverifyPrompt('nachos_placement', 8_000), true)
  assert.equal(shouldUseCleanUnprimedReverifyPrompt('drink_or_dessert', 64_000), true)
  assert.equal(shouldUseCleanUnprimedReverifyPrompt('drink_or_dessert', 48_000), false)
  assert.equal(shouldUseCleanUnprimedReverifyPrompt('tortilla', 80_000), false)
  console.log('PASS T1: version 1.6.57 + unprimed reverify flags')

  // T2 (24c66411): reverifyContextualFinal usa prompt neutro sin lista en dish & nachos_placement
  const runReverify = async (origText: string, mockModelOut: string, expKind: 'dish' | 'nachos_placement') => {
    const prompts: string[] = []
    const finals: string[] = []
    const tr = new KoreNativeTranscriber({
      apiKey: 'dummy-test-key',
      lane: 1,
      storeId: 6,
      onLog: () => {},
    })
    ;(tr as any).rescueAi = {
      models: {
        generateContent: async (req: { contents: unknown[] }) => {
          prompts.push(String(req.contents[1] || ''))
          return { text: mockModelOut }
        },
      },
    }
    tr.on('final', (ev: { text: string }) => finals.push(ev.text))
    await (tr as any).reverifyContextualFinal(0, origText, 'en', Buffer.alloc(24_000), { kind: expKind }, Date.now())
    await waitForMicrotasks()
    return { prompts, finals }
  }
  const rvDish = await runReverify('No, not', 'No, not', 'dish')
  assert.equal(rvDish.prompts.length, 1)
  assert.doesNotMatch(rvDish.prompts[0], /Context: The customer was just asked/i, 'dish reverify debe ser sin lista sesgada')
  assert.deepEqual(rvDish.finals, ['No, not'])

  const rvNachos = await runReverify('carnitas', 'carnitas', 'nachos_placement')
  assert.equal(rvNachos.prompts.length, 1)
  assert.doesNotMatch(rvNachos.prompts[0], /Context: The customer was just asked/i, 'nachos_placement reverify debe ser sin lista sesgada')
  assert.deepEqual(rvNachos.finals, ['carnitas'])
  console.log('PASS T2 (24c66411): unprimed dish & nachos_placement preserve literal speech')

  // T3 (24c66411 + cleanMidSpeechPass)
  const trSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/transcriber.ts'), 'utf8')
  assert.match(trSrc, /isHelloReassurePrompt\s*=\s*\/\(\?:i\\s\+still\\s\+have\\b\|ya\\s\+tengo\\s\+anotado\\s\*:\)\/i/)
  assert.match(trSrc, /turnAcousticsSnap\.snrHp85Db >= 14\.0 && peakVoiceRms >= 0\.0105/)
  console.log('PASS T3: hello_reassure skips 4.2s VAD cap + cleanMidSpeechPass 0.0105 @ SNR>=14dB')

  // T4 (a596feb6): "no hielo" durante drink_size (Jamaica) guarda nota en pending y nunca toca Super Nachos Cabeza
  const b4 = await makeBrain(() => ({
    lang: 'es',
    actions: [{ tool: 'add_item', args: { item_name: 'Jamaica', quantity: 1 } }],
    reply: '¿La prefiere mediana o grande?',
  }))
  await b4.processCustomerTurn('Dame unos nachos de cabeza.', 'es')
  await b4.processCustomerTurn('aparte', 'es')
  await b4.processCustomerTurn('una agua de jamaica', 'es')
  assert.equal(b4.pending?.kind, 'drink_size')
  const r4Ice = await b4.processCustomerTurn('no hielo', 'es')
  assert.equal(b4.pending?.kind, 'drink_size', 'drink_size debe seguir abierto tras "no hielo"')
  assert.match(b4.pending?.notes || '', /Sin hielo/i, 'pending.notes debe guardar Sin hielo')
  assert.doesNotMatch(b4.order.lines[0].notes || '', /hielo/i, 'Super Nachos Cabeza JAMÁS debe recibir Sin hielo')
  assert.match(r4Ice.replyText, /mediana o grande/i)
  const r4Med = await b4.processCustomerTurn('mediana', 'es')
  assert.equal(b4.pending, null)
  const jamLine = b4.order.lines.find((l) => /jamaica/i.test(l.name))
  assert.ok(jamLine, 'Medium Jamaica debe agregarse al carrito')
  assert.match(jamLine!.name, /Medium Jamaica/i)
  assert.match(jamLine!.notes || '', /Sin hielo/i)
  assert.doesNotMatch(b4.order.lines[0].notes || '', /hielo/i)
  assert.match(r4Med.replyText, /jamaica/i)
  console.log('PASS T4 (a596feb6): "no hielo" saved on pending drink_size -> Medium Jamaica [Sin hielo]')

  // T5 (a596feb6): LLM intenta update_item con { notes: 'Sin hielo' } sobre Super Nachos Cabeza -> bloqueado y redirigido a pending drink_size
  const b5 = await makeBrain(() => ({
    lang: 'es',
    actions: [{ tool: 'update_item', args: { line_id: 'L1', notes: 'Sin hielo' } }],
    reply: 'Anotado, 1 super nachos de cabeza sin hielo.',
  }))
  await b5.processCustomerTurn('Dame unos nachos de cabeza.', 'es')
  await b5.processCustomerTurn('aparte', 'es')
  b5.pending = { kind: 'drink_size', rawDishName: 'Jamaica', quantity: 1, notes: '', askedAtMs: Date.now() }
  const r5 = await b5.processCustomerTurn('sin hielo por favor en esa', 'es')
  assert.doesNotMatch(b5.order.lines[0].notes || '', /hielo/i, 'Guard debe impedir {Sin hielo} en comida')
  assert.equal(b5.pending?.kind, 'drink_size')
  assert.match(b5.pending?.notes || '', /Sin hielo/i)
  assert.ok(r5.toolsExecuted.some((t) => t.startsWith('guard:blocked_ice_on_food')), `Expected ice guard, got ${r5.toolsExecuted}`)
  assert.match(r5.replyText, /mediana o grande/i)
  console.log('PASS T5 (a596feb6): LLM ice-on-food update_item blocked & redirected to pending drink')

  // T6 (a596feb6): recap demostrativo + eco post-remove_item + eco post-recap no duplican; pedidos explícitos sí agregan
  let removeTurn = true
  const b6 = await makeBrain(() =>
    removeTurn
      ? {
          lang: 'es',
          actions: [{ tool: 'remove_item', args: { line_id: b6.order.lines.find((l) => /taco/i.test(l.name))?.lineId } }],
          reply: 'Muy bien, quito el taco de asada. ¿Algo más?',
        }
      : { lang: 'es', actions: [], reply: '¿Y qué más?' }
  )
  await b6.processCustomerTurn('Dame unos nachos de cabeza.', 'es')
  await b6.processCustomerTurn('aparte', 'es')
  await b6.processCustomerTurn('un champurrado', 'es')
  await b6.processCustomerTurn('un taco de asada', 'es')
  await b6.processCustomerTurn('No, tacos de asada no.', 'es')
  removeTurn = false
  const r6Echo1 = await b6.processCustomerTurn('Champurrado', 'es')
  assert.ok(r6Echo1.toolsExecuted.some((t) => t.startsWith('guard:confirm_possible_dup_recap')), `Expected dup guard after remove, got ${r6Echo1.toolsExecuted}`)
  assert.equal(b6.order.lines.filter((l) => /champurrado/i.test(l.name)).reduce((s, l) => s + l.quantity, 0), 1)
  const r6Recap = await b6.processCustomerTurn('Ese champurrado, los nachos de cabeza y', 'es')
  assert.ok(r6Recap.toolsExecuted.includes('guard:recap_already_in_cart'), `Expected recap guard, got ${r6Recap.toolsExecuted}`)
  assert.match(r6Recap.replyText, /ya tengo anotado/i)
  const r6Echo2 = await b6.processCustomerTurn('sí. Nachos de cabeza.', 'es')
  assert.ok(r6Echo2.toolsExecuted.some((t) => t.startsWith('guard:confirm_possible_dup_recap')), `Expected dup guard after recap, got ${r6Echo2.toolsExecuted}`)
  assert.equal(b6.order.lines.filter((l) => /nachos/i.test(l.name)).reduce((s, l) => s + l.quantity, 0), 1)
  // Pedido explícito adicional SÍ agrega
  await b6.processCustomerTurn('otro champurrado', 'es')
  assert.equal(b6.order.lines.filter((l) => /champurrado/i.test(l.name)).reduce((s, l) => s + l.quantity, 0), 2)
  console.log('PASS T6 (a596feb6): recap & post-remove echo guards prevent duplicates while allowing "otro champurrado"')

  // T7 (d7823306): "Thank you. Thank you." -> "Thank you." cierra directo sin ofrecer bebida/postre tardío
  const b7 = await makeBrain(() => ({
    lang: 'en',
    actions: [],
    reply: "You're very welcome! Is everything complete, or would you like to add anything else?",
  }))
  await b7.processCustomerTurn('Can I get two asada tacos, por favor?', 'en')
  await b7.processCustomerTurn('Thank you. Thank you.', 'en')
  const r7Close = await b7.processCustomerTurn('Thank you.', 'en')
  assert.equal(r7Close.shouldCloseSession, true, `Repeated Thank you MUST close instead of offering upsell, got reply="${r7Close.replyText}"`)
  assert.equal(b7.order.status, 'confirmed')
  assert.doesNotMatch(r7Close.replyText, /any drink or dessert/i)
  // 1ra vez "That's it." sí sigue ofreciendo bebida/postre
  const b7b = await makeBrain()
  await b7b.processCustomerTurn('two asada tacos', 'en')
  const r7b = await b7b.processCustomerTurn("That's it.", 'en')
  assert.equal(r7b.shouldCloseSession, false)
  assert.match(r7b.replyText, /any drink or dessert/i)
  console.log('PASS T7 (d7823306): repeated "Thank you." closes straight to window; single "That\'s it." still upsells once')

  // T8: drink_prompt copy limpio en index.ts
  const idxSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/index.ts'), 'utf8')
  assert.doesNotMatch(idxSrc, /solo la comida está bien|is just the food all right/i)
  assert.match(idxSrc, /bebida o postre, o sería todo para mandarla a la ventanilla/i)
  console.log('PASS T8: clean drink_prompt wording in index.ts')

  console.log('\nALL v1.6.57 TESTS PASSED (8/8)!')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
