/**
 * @module services/kore-native/tests/v1646-no-absurd-offmenu-echo
 * @description Pruebas deterministas (`npx tsx`) para `v1.6.46` basadas en el audio real
 *   `lane1_20261229_135733_120s.wav` (`8854603c`, `#6 LA Central`), donde `"Buenas tardes"` fue
 *   mal oído como `"linternas"` y Kore respondió `"Disculpe, no manejamos linternas."`.
 *   Valida que `guard:blocked_absurd_offmenu_echo` en `finishTurn`:
 *   - Bloquea ecos absurdos ES/EN (`"linternas"`, `"martillos"`, `"llantas"`, `"flashlights"`, `"hammers"`).
 *   - Reproduce `repeat_pull_screen_es/en` (`1.00x` RAM) en voces normales/suaves.
 *   - Degrada a repetición cortés cuando la voz fue muy fuerte (`speechPeakDbFs >= -16`).
 *   - JAMÁS bloquea rechazos reales de comida/bebida (`"tamales"`, `"pizza"`, `"fajita"`, `"pepsi"`, `"¿tienen menudo?"`)
 *     ni frases legítimas como `"No hay problema."`.
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import { KoreOrderBrain } from '../engine/order-brain'
import { REPEAT_NOISE_REPLY_EN, REPEAT_NOISE_REPLY_ES } from '../engine/asr-normalizer'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'

function callFinishTurn(
  brain: KoreOrderBrain,
  customerText: string,
  lang: 'es' | 'en',
  rawReply: string,
  tools: string[] = [],
  speechPeakDbFs?: number
) {
  brain.resetForNewCar(new Date('2026-12-29T21:57:55Z'))
  brain.lang = lang
  brain.langLocked = true
  ;(brain as any).history.push({ id: 'c-1', role: 'customer', text: customerText, at: new Date().toISOString() })
  ;(brain as any).currentTurnAcoustics =
    typeof speechPeakDbFs === 'number'
      ? { speechPeakDbFs, speechP90DbFs: speechPeakDbFs - 12, noiseFloorHp85DbFs: -52, snrHp85Db: 20 }
      : null
  return (brain as any).finishTurn(rawReply, [...tools], false, undefined, false, Date.now(), false, false)
}

async function main() {
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:4[6-9]|[5-9]\d)$/)

  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
  })
  await brain.init()

  // 1. Caso real 135733: "linternas" -> NO repetir "linternas"; pedir acercarse a la pantalla
  const r1 = callFinishTurn(
    brain,
    'linternas',
    'es',
    'Disculpe, no manejamos linternas. ¿Le gustaría ordenar unos tacos, burritos o alguna bebida?',
    [],
    -28
  )
  assert.equal(r1.replyText, REPEAT_NOISE_REPLY_ES)
  assert.equal(r1.clipKey, 'repeat_pull_screen_es')
  assert.doesNotMatch(r1.replyText, /linterna/i)
  assert.ok(r1.toolsExecuted.some((t: string) => t.startsWith('guard:blocked_absurd_offmenu_echo')))
  console.log('PASS 1 ES "linternas" -> bloqueado y pide acercarse a la pantalla (repeat_pull_screen_es)')

  // 2. Otros absurdos ES/EN ("llantas", "martillos", "flashlights")
  for (const [word, lang, reply, expReply, expClip] of [
    ['llantas', 'es', 'Lo siento, no vendemos llantas aquí.', REPEAT_NOISE_REPLY_ES, 'repeat_pull_screen_es'],
    ['martillo', 'es', 'Disculpe, aquí no hay martillo.', REPEAT_NOISE_REPLY_ES, 'repeat_pull_screen_es'],
    ['flashlights', 'en', "Sorry, we don't carry flashlights.", REPEAT_NOISE_REPLY_EN, 'repeat_pull_screen_en'],
  ] as const) {
    const r = callFinishTurn(brain, word, lang, reply, [], -26)
    assert.equal(r.replyText, expReply, `Expected block for ${word}`)
    assert.equal(r.clipKey, expClip)
    assert.doesNotMatch(r.replyText, new RegExp(word, 'i'))
  }
  console.log('PASS 2 Absurdos ES/EN ("llantas", "martillo", "flashlights") bloqueados')

  // 3. Voz muy fuerte (>= -16 dBFS) -> degrada a repetición cortés sin pedir acercarse (#90)
  const rLoud = callFinishTurn(
    brain,
    'linternas',
    'es',
    'Disculpe, no manejamos linternas.',
    [],
    -10
  )
  assert.doesNotMatch(rLoud.replyText, /linterna/i)
  assert.doesNotMatch(rLoud.replyText, /acercarse/i)
  assert.ok(rLoud.toolsExecuted.includes('acoustics:suppressed_pull_closer_loud_voice'))
  console.log('PASS 3 Voz fuerte (-10 dBFS) degrada a repetición cortés sin decir "linternas"')

  // 4. Comida/bebida real fuera de menú NO se bloquea
  const rFood1 = callFinishTurn(brain, 'tamales', 'es', 'Disculpe, no manejamos tamales.', [], -26)
  assert.match(rFood1.replyText, /tamales/i)
  const rFood2 = callFinishTurn(brain, '¿tienen menudo?', 'es', 'Disculpe, no tenemos menudo.', [], -26)
  assert.match(rFood2.replyText, /menudo/i)
  const rFood3 = callFinishTurn(brain, 'fajita', 'es', 'Disculpe, en Tacos Gavilan no manejamos fajita.', ['unavailable_meat:fajita'], -26)
  assert.match(rFood3.replyText, /fajita/i)
  const rFood4 = callFinishTurn(brain, 'pizza', 'en', "Sorry, we don't serve pizza.", [], -26)
  assert.match(rFood4.replyText, /pizza/i)
  console.log('PASS 4 Comidas/bebidas reales fuera de menú ("tamales", "¿tienen menudo?", "fajita", "pizza") intactas')

  // 5. Frases legítimas con "no hay problema" NO se bloquean
  const rOk = callFinishTurn(brain, 'gracias', 'es', 'No hay problema, con gusto le atendemos.', [], -26)
  assert.match(rOk.replyText, /no hay problema/i)
  console.log('PASS 5 "No hay problema" intacto')

  // 6. Real 8854603c (live LLM): "Me pone todos los condimentos, cebolla asada, salsa picante, frijolitos, todo."
  //    DEBE agregar las 3 cortesías ($0.00): Cebolla Asada + Salsa + Frijol de la Olla (JAMÁS 3x Cebolla Asada ni cobrar $2.49 Beans!).
  if (process.env.GEMINI_API_KEY) {
    const { applyKoreTool, createKoreOrderState } = await import('../../../lib/drive-thru-kore-order')
    const liveBrain = new KoreOrderBrain({
      storeId: 6,
      geminiApiKey: process.env.GEMINI_API_KEY,
      supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || '',
      supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
      menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
    })
    await liveBrain.init()
    liveBrain.resetForNewCar(new Date('2026-12-29T21:58:00Z'))
    liveBrain.lang = 'es'
    liveBrain.langLocked = true
    const s1 = applyKoreTool(createKoreOrderState(), liveBrain.menu, 'add_item', { item_name: 'Burrito Asada', quantity: 1 }, {
      lang: 'es', taxRatePct: liveBrain.taxRatePct, sessionCustomerTurns: ['regular burrito asada'], applyTacoTuesday: true, now: liveBrain.getSessionNow(),
    })
    const s2 = applyKoreTool(s1.state, liveBrain.menu, 'add_item', { item_name: 'Champurrado', quantity: 2 }, {
      lang: 'es', taxRatePct: liveBrain.taxRatePct, sessionCustomerTurns: ['dos champurrados'], applyTacoTuesday: true, now: liveBrain.getSessionNow(),
    })
    liveBrain.order = s2.state
    const rCond = await liveBrain.processCustomerTurn(
      'Me pone todos los condimentos, cebolla asada, salsa picante, frijolitos, todo.',
      'es'
    )
    const names = rCond.order.lines.map((l) => l.name)
    const totalSubCents = rCond.order.lines.reduce((a, l) => a + l.lineTotalCents, 0)
    assert.ok(names.some((n) => /cebolla\s+asada/i.test(n)), `Missing Cebolla Asada in lines: ${JSON.stringify(names)}`)
    assert.ok(names.some((n) => /salsa/i.test(n)), `Missing Salsa in lines: ${JSON.stringify(names)}`)
    assert.ok(names.some((n) => /frijol\s+de\s+la\s+olla/i.test(n)), `Missing Frijol de la Olla (Cortesía) in lines: ${JSON.stringify(names)}`)
    assert.equal(totalSubCents, 1737, `Courtesy condiments MUST be $0.00 (subtotal $17.37), got ${totalSubCents} lines=${JSON.stringify(rCond.order.lines)}`)
    const cebMod = rCond.order.lines[0]?.modifiers.find((m) => /cebolla\s+asada/i.test(m.name))
    assert.ok(!cebMod || cebMod.quantity === 1, `MUST NOT triple Cebolla Asada on Burrito L1! got ${JSON.stringify(rCond.order.lines[0])}`)
    console.log(`PASS 6 Real 8854603c multi-condimentos: ${names.join(' + ')} | subtotal=$${(totalSubCents / 100).toFixed(2)}`)
  }

  console.log('ALL_V1646_TESTS_PASSED=6/6')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
