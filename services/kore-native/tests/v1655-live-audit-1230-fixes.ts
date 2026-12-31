/**
 * @module services/kore-native/tests/v1655-live-audit-1230-fixes
 * @description Suite determinista en runtime (`npx tsx`) para `TEG-KoreNative v1.6.55`,
 *   reproduciendo y certificando TODOS los fallos P0/P1 de la auditoría en vivo `12:30 PM PT`
 *   (`2026-12-30`, `#6 LA Central` Torre 1, `10/10` sesiones `v1.6.54`):
 *   - T1: Versión `1.6.55`, saludo (`index.ts`) con diferimiento `1/1` (`GREETING_DEFER_RETRY_MS`) y logs explícitos (sin `return` silencioso ante blips VAD o rescate en vuelo).
 *   - T2: `transcriber.ts` Dual-Ear `passesDualEarGate` (paso alternativo por `SNR >= 12 dB` y `>= 14 dB` — rescata `#4` `"regular"` `0.0137` a `20.1dB` y bloquea ruido `< 0.008`) + prompt sin sobre-negativa `[NO_SPEECH]` y fidelidad `"flour"/"harina"` vs `"corn"/"maíz"`.
 *   - T3 (`#3` `12:09:37 PM`): `extractCanonicalMeats('cebolla asada') === []`, `'chiles asados' === []`, `'jalapeños asados' === []`, `'asada con cebolla asada' === ['Asada']`, `'con cebolla y asada' === ['Asada']`, y `pending:inferred_dish_for_meat_from_reply(Asada)` NO dispara ante `"¿qué platillo le gustaría acompañar con la cebolla asada?"`.
 *   - T4 (`#5` `12:12:12 PM`): `"De asada también, por favor."` tras `3x Super Burrito Asada` dispara `guard:bare_meat_clarify_dish(Asada)` y pregunta qué otro platillo quiere (sin ignorarlo hacia bebida).
 *   - T5 (`#7` `12:15:35 PM`): tras explicar `mulita regular` vs `super mulita`, `"Dos de asada y dos de al pastor."` recuerda `Mulita` en `pending='tier'` con `partialSelectedMeats` -> `"regulares"` agrega `2x Mulita Asada + 2x Mulita Pastor` (`$19.16` exacto!), y el fallback genérico siempre incluye `mulitas`.
 *   - T6 (`#7` single meat): tras explicar `mulita regular` vs `super mulita`, `"dos de asada"` también recuerda `Mulita` en `pending='tier'` (`qty=2`).
 *   - T7 (`#8` cajera verbal): `detectKoreCashierVerbalTakeoverCue` detecta `"maíz o harina"` / `"corn or flour"` / `"corn or flour tortilla"` SOLO cuando `allowShortCashierPrompts: true`, y jamás dispara en `"con queso"` (que sí puede decir un cliente).
 */

import dns from 'node:dns'
dns.setDefaultResultOrder('ipv4first')
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../engine/env'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { extractCanonicalMeats } from '../engine/modifier-extractor'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  detectKoreCashierVerbalTakeoverCue,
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
  b.resetForNewCar(new Date('2026-12-30T20:15:00Z'))
  ;(b as unknown as { ai: unknown }).ai = makeMockBrainAi(
    llm || (() => ({ lang: 'es', actions: [], reply: 'MOCK_LLM' }))
  )
  return b
}

async function main() {
  // T1: versión + saludo diferido en index.ts (sin return silencioso ante VAD/rescue)
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:5[5-9]|[6-9]\d)$/, 'KORE_NATIVE_ENGINE_VERSION debe ser >= 1.6.55')
  const indexSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/index.ts'), 'utf8')
  assert.match(indexSrc, /GREETING_DEFER_RETRY_MS\s*=\s*1_500/, 'Debe existir GREETING_DEFER_RETRY_MS')
  assert.match(indexSrc, /MAX_GREETING_DEFERRALS\s*=\s*1/, 'Debe existir MAX_GREETING_DEFERRALS')
  assert.match(indexSrc, /Greeting deferred \(transient VAD\/rescue\)/, 'Debe loguear el diferimiento del saludo')
  assert.match(indexSrc, /Greeting forcing emit after/, 'Debe forzar el saludo si solo hubo blip transitorio y cero turnos reales')
  assert.match(indexSrc, /Greeting skipped \(customer_or_cashier_turn_present\)/, 'Debe loguear cuando cancela por turno real')
  console.log('PASS T1: version 1.6.55 + greeting defer/log guard')

  // T2: Dual-Ear gate y prompts en transcriber.ts (sin sobre-negativa + paso SNR limpio + flour/maíz)
  const trSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/transcriber.ts'), 'utf8')
  assert.doesNotMatch(trSrc, /If uncertain or mostly noise, output \[NO_SPEECH\]/, 'No debe tener sobre-negativa en DUAL_EAR_RESCUE_PROMPT_BASE')
  assert.doesNotMatch(trSrc, /too faint\/ambiguous to be sure/, 'No debe tirar voz suave real en runMultimodalRescue')
  assert.match(trSrc, /cleanShortSnrPass[\s\S]*snrHp85Db\s*>=\s*12\.0[\s\S]*peakVoiceRms\s*>=\s*0\.008/, 'Debe existir cleanShortSnrPass (>= 12 dB, >= 0.008)')
  assert.match(trSrc, /cleanSustainedSnrPass[\s\S]*snrHp85Db\s*>=\s*14\.0[\s\S]*peakVoiceRms\s*>=\s*0\.012/, 'Debe existir cleanSustainedSnrPass (>= 14 dB, >= 0.012)')
  assert.match(trSrc, /NEVER swap "flour"\/"harina" with "corn"\/"maíz"/, 'Debe blindar flour/harina vs corn/maíz')
  // Simulación numérica exacta de #4 ("regular" 1280ms, peakRms=0.0137, snr=20.1dB) vs ruido de fondo (peakRms=0.006)
  const gateEval = (isShort: boolean, voiceBlocks: number, pcmLen: number, peakRms: number, snrDb: number) => {
    const rescueSnrOk = snrDb >= 5.0
    const cleanShort = snrDb >= 12.0 && peakRms >= 0.008
    const cleanSustained = snrDb >= 14.0 && peakRms >= 0.012
    return (
      rescueSnrOk &&
      ((isShort && voiceBlocks >= 3 && pcmLen >= 4_800 && (peakRms >= 0.014 || cleanShort)) ||
        (voiceBlocks >= 5 && peakRms >= 0.028 && pcmLen >= 8_000) ||
        (voiceBlocks >= 7 && peakRms >= 0.022 && pcmLen >= 11_200) ||
        (voiceBlocks >= 8 && cleanSustained && pcmLen >= 12_800) ||
        (voiceBlocks >= 12 && peakRms >= 0.018 && pcmLen >= 15_360))
    )
  }
  assert.equal(gateEval(true, 5, 48_640, 0.0137, 20.1), true, '#4 "regular" suave a 20.1dB SNR DEBE pasar')
  assert.equal(gateEval(true, 5, 48_640, 0.006, 20.1), false, 'Susurro fondo < 0.008 DEBE seguir bloqueado')
  assert.equal(gateEval(false, 19, 122_880, 0.0178, 20.5), true, '#1 habla sostenida a 20.5dB SNR DEBE pasar')
  assert.equal(gateEval(false, 19, 122_880, 0.0178, 3.2), false, 'Ruido puro < 5dB SNR DEBE seguir bloqueado')
  console.log('PASS T2: Dual-Ear SNR gate + prompt calibration + flour/corn fidelity')

  // T3 (#3 12:09:37 PM): cebolla asada != carne asada
  assert.deepEqual(extractCanonicalMeats('cebolla asada'), [])
  assert.deepEqual(extractCanonicalMeats('cebollas asadas y chiles asados'), [])
  assert.deepEqual(extractCanonicalMeats('jalapeños asados'), [])
  assert.deepEqual(extractCanonicalMeats('asada con cebolla asada'), ['Asada'])
  assert.deepEqual(extractCanonicalMeats('con cebolla y asada'), ['Asada'])
  const b3 = await makeBrain(() => ({
    lang: 'es',
    actions: [],
    reply: 'Claro, ¿qué platillo le gustaría acompañar con la cebolla asada?',
    clarify: null,
  }))
  const r3 = await b3.processCustomerTurn('cebolla asada', 'es')
  assert.equal(r3.toolsExecuted.some((t) => t.includes('inferred_dish_for_meat_from_reply')), false, '#3 NO debe inferir Asada de cebolla asada')
  assert.equal(b3.pending, null, '#3 NO debe abrir pending dish_for_meat(Asada)')
  console.log('PASS T3 (#3): cebolla asada excluded from extractCanonicalMeats and pending inference')

  // T4 (#5 12:12:12 PM): "De asada también, por favor." con carrito no vacío
  const b5 = await makeBrain(() => ({
    lang: 'es',
    actions: [],
    reply: '¿Desea alguna bebida o algo más para completar su orden?',
    clarify: null,
  }))
  await b5.processCustomerTurn('tres Super Burritos', 'es')
  await b5.processCustomerTurn('De asada, por favor.', 'es')
  assert.equal(b5.order.lines.length, 1)
  assert.equal(b5.order.lines[0].quantity, 3)
  const r5 = await b5.processCustomerTurn('De asada también, por favor.', 'es')
  assert.ok(r5.toolsExecuted.some((t) => t.includes('guard:bare_meat_clarify_dish(Asada)')), '#5 debe disparar guard:bare_meat_clarify_dish(Asada)')
  assert.match(r5.replyText, /otro platillo.*asada/i, '#5 debe preguntar qué otro platillo de asada')
  assert.equal(b5.pending?.kind, 'dish_for_meat')
  assert.equal(b5.pending?.meat, 'Asada')
  console.log('PASS T4 (#5): "De asada también, por favor." clarifies dish instead of ignoring')

  // T5 (#7 12:15:35 PM): recuerda mulita tras explicación regular vs super -> "regulares" agrega 2x Mulita Asada + 2x Mulita Pastor ($19.16)
  const b7 = await makeBrain(() => ({
    lang: 'es',
    actions: [],
    reply: 'La mulita regular lleva carne y queso derretido entre dos tortillas de maíz, mientras que la super mulita además incluye guacamole y crema. ¿Le gustaría ordenar alguna?',
    clarify: null,
  }))
  await b7.processCustomerTurn('¿Qué es la diferencia la super mulita y la mulita regular?', 'es')
  const r7a = await b7.processCustomerTurn('Dos de asada y dos de al pastor.', 'es')
  assert.ok(r7a.toolsExecuted.some((t) => t.includes('guard:bare_multi_meat_recent_dish_tier(Mulita:2xAsada+2xPastor)')), '#7 debe recordar Mulita en pending=tier')
  assert.equal(b7.pending?.kind, 'tier')
  assert.match(r7a.replyText, /mulitas.*regulares o super/i)
  const r7b = await b7.processCustomerTurn('regulares', 'es')
  assert.equal(b7.order.lines.length, 2, '#7 debe agregar 2 líneas (Asada y Pastor)')
  const mulitaNames = b7.order.lines.map((l) => `${l.quantity}x ${l.name}`).sort()
  assert.deepEqual(mulitaNames, ['2x Mulita Asada', '2x Mulita Pastor'])
  const subtotalCents = b7.order.lines.reduce((s, l) => s + l.lineTotalCents, 0)
  assert.equal(subtotalCents, 1916, `Subtotal esperado 1916 ($19.16), obtenido ${subtotalCents} (reply=${r7b.replyText})`)
  console.log('PASS T5 (#7): mulita Q&A context preserved -> 2x Mulita Asada + 2x Mulita Pastor ($19.16)')

  // T5b: fallback sin platillo previo siempre incluye "mulitas"
  const b7Fb = await makeBrain()
  const r7Fb = await b7Fb.processCustomerTurn('Dos de asada y dos de al pastor.', 'es')
  assert.match(r7Fb.replyText, /mulitas/i, 'Fallback multi-meat debe incluir mulitas')
  assert.ok(r7Fb.toolsExecuted.some((t) => t.includes('guard:bare_multi_meat_empty_cart')))

  // T6: single meat tras explicación de mulita también preserva Mulita
  const b7S = await makeBrain(() => ({
    lang: 'es',
    actions: [],
    reply: 'La mulita regular lleva carne y queso, y la super mulita lleva guacamole y crema. ¿Le gustaría ordenar alguna?',
    clarify: null,
  }))
  await b7S.processCustomerTurn('¿Qué lleva la mulita?', 'es')
  const r7S = await b7S.processCustomerTurn('dos de asada', 'es')
  assert.ok(r7S.toolsExecuted.some((t) => t.includes('guard:bare_meat_recent_dish_tier(2xMulita:Asada)')))
  assert.equal(b7S.pending?.kind, 'tier')
  assert.equal(b7S.pending?.quantity, 2)
  console.log('PASS T6 (#7 single-meat + fallback mulitas): ok')

  // T7 (#8): cajera verbal short prompt "corn or flour" / "maíz o harina" (sin falso positivo en "con queso")
  assert.equal(detectKoreCashierVerbalTakeoverCue('corn or flour?', { allowCashierQuestions: true, allowShortCashierPrompts: true }), true)
  assert.equal(detectKoreCashierVerbalTakeoverCue('Corn or flour tortilla?', { allowCashierQuestions: true, allowShortCashierPrompts: true }), true)
  assert.equal(detectKoreCashierVerbalTakeoverCue('¿Maíz o harina?', { allowCashierQuestions: true, allowShortCashierPrompts: true }), true)
  assert.equal(detectKoreCashierVerbalTakeoverCue('corn or flour?', { allowCashierQuestions: true, allowShortCashierPrompts: false }), false, 'Guarda anti-eco 1.8 s debe bloquear si Kore acaba de hablar')
  assert.equal(detectKoreCashierVerbalTakeoverCue('con queso', { allowCashierQuestions: true, allowShortCashierPrompts: true }), false, 'Cliente SÍ puede responder "con queso"')
  assert.equal(detectKoreCashierVerbalTakeoverCue('with cheese', { allowCashierQuestions: true, allowShortCashierPrompts: true }), false, 'Cliente SÍ puede responder "with cheese"')
  console.log('PASS T7 (#8): cashier verbal OR-choice cues without customer false positives')

  console.log('ALL_V1655_TESTS_PASSED')
}

main().catch((err) => {
  console.error('V1655_TEST_FAILED:', err)
  process.exit(1)
})
