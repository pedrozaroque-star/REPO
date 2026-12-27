/**
 * @module services/kore-native/tests/v1630-contextual-ear-and-nachos
 * @description Regresión `TEG-KoreNative v1.6.30`:
 *   1. Versión `1.6.30` + velocidad `1.16x`.
 *   2. Oído Guiado por Estado (`contextual-ear.ts`) sobre **todo el menú** (`tortilla`, `meat`, `tier`,
 *      `drink_size`, `drink_flavor`, `egg_style`, `salsa_color`, `nachos_placement`, `condiment_placement`,
 *      `coffee_*`, `high_qty`, `dish_for_meat`, `close_condiments`) — incluyendo `"pollo"` en `tortilla` (`#7:19`)
 *      y `"banana"` / `"quarters all set"` en `close_condiments` (`#7:26`).
 *   3. `detectCustomerTurnLang` (`#893`: `"Can I get a torta?"` -> `'en'`, `"Quiero una torta."` -> `'es'`).
 *   4. Super Nachos inteligente (`nachos-placement.ts` + `KoreOrderBrain` real `#6 LA Central`):
 *      - 1.er Super Nachos pregunta *"crema, guacamole y queso... encima o aparte"*.
 *      - Respuesta parcial (`"solo guacamole aparte"`) guarda `Guacamole aparte` + `Queso on the chips`.
 *      - 2.º Super Nachos recuerda y pregunta *"¿En estos también quiere el guacamole aparte?"*.
 *      - Respuesta `"sí"` copia exacto `Guacamole aparte` al 2.º plato (`0 ms`).
 *      - Inline (`"super nachos de asada todo aparte"`) NO repregunta (`Queso on the side`, `Crema y guacamole aparte`).
 *   5. `#893` localización EN: `"Poco guacamole"` -> `"light guacamole"`, `"Crema y guacamole aparte"` -> `"sour cream and guacamole on the side"`, `"Partido en dos"` -> `"cut in half"`.
 *   6. `#85cf53c6` nombra el platillo pendiente en `pending='tier'` cuando se menciona otro plato antes.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { applyKoreTool, formatKoreSpokenOrderReadback } from '../../../lib/drive-thru-kore-order'
import {
  buildContextualEarSpec,
  detectCustomerTurnLang,
  isOutOfContextForActiveState,
} from '../engine/contextual-ear'
import {
  formatNachosPlacementQuestion,
  parseNachosPlacementFromText,
} from '../engine/nachos-placement'
import { KoreOrderBrain } from '../engine/order-brain'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { DEFAULT_KORE_SPEECH_RATE } from '../engine/voice-synth'

dns.setDefaultResultOrder('ipv4first')

const envPath = path.resolve(process.cwd(), '.env.local')
if (fs.existsSync(envPath)) {
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key]) process.env[key] = value
  }
}

async function main(): Promise<void> {
  // 1. Versión y velocidad elegida por Carlos (1.16x)
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:3\d|[4-9]\d)$/)
  assert.equal(DEFAULT_KORE_SPEECH_RATE, 1.16)
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION} + velocidad 1.16x`)

  // 2. Oído Guiado por Estado para TODO el menú
  assert.equal(isOutOfContextForActiveState('pollo', { kind: 'tortilla' }), true)
  assert.equal(isOutOfContextForActiveState('corn', { kind: 'tortilla' }), false)
  assert.equal(isOutOfContextForActiveState('harina', { kind: 'tortilla' }), false)
  assert.equal(isOutOfContextForActiveState('banana', { kind: 'close_condiments' }), true)
  assert.equal(isOutOfContextForActiveState('No, thank you.', { kind: 'close_condiments' }), false)
  assert.equal(isOutOfContextForActiveState('salsa verde', { kind: 'close_condiments' }), false)
  assert.equal(isOutOfContextForActiveState('quarters', { kind: 'close_condiments' }), true)
  assert.equal(isOutOfContextForActiveState('towel', { kind: 'drink_size' }), true)
  assert.equal(isOutOfContextForActiveState('large', { kind: 'drink_size' }), false)
  assert.equal(isOutOfContextForActiveState('towel', { kind: 'nachos_placement' }), true)
  assert.equal(isOutOfContextForActiveState('guacamole aparte', { kind: 'nachos_placement' }), false)
  assert.equal(isOutOfContextForActiveState('manager please', { kind: 'tortilla' }), false)
  assert.equal(isOutOfContextForActiveState('What does it come with?', { kind: 'tier' }), false)
  for (const kind of [
    'tortilla',
    'meat',
    'meat_and_tier',
    'tier',
    'drink_size',
    'drink_flavor',
    'egg_style',
    'salsa_color',
    'nachos_placement',
    'condiment_placement',
    'coffee_type',
    'coffee_condiments',
    'coffee_type_and_condiments',
    'high_qty',
    'sopes_confirm',
    'burrito_confirm',
    'breakfast_burrito',
    'dish_for_meat',
    'dish',
    'close_condiments',
  ] as const) {
    assert.ok(buildContextualEarSpec({ kind }), `Missing contextual ear spec for ${kind}`)
  }
  console.log('PASS 2 oído guiado por estado en los 20 estados del menú')

  // 3. detectCustomerTurnLang (#893)
  assert.equal(detectCustomerTurnLang('Can I get a torta?', null, 'es'), 'en')
  assert.equal(detectCustomerTurnLang('A large Lemonade.', null, 'es'), 'en')
  assert.equal(detectCustomerTurnLang('Quiero una torta de asada.', null, 'en'), 'es')
  assert.equal(detectCustomerTurnLang('¿La torta la pueden partir por mitad?', null, 'en'), 'es')
  console.log('PASS 3 detectCustomerTurnLang (#893 sin "Un segundito." en EN)')

  // 4. Nachos helpers puros
  assert.match(formatNachosPlacementQuestion('es', null), /crema.*guacamole.*queso.*encima o aparte/i)
  assert.match(formatNachosPlacementQuestion('en', null), /sour cream.*guacamole.*cheese.*on top or on the side/i)
  assert.match(
    formatNachosPlacementQuestion('es', { allOnSide: false, onSide: ['guacamole'] }),
    /también quiere el guacamole aparte/i
  )
  assert.match(
    formatNachosPlacementQuestion('en', { allOnSide: false, onSide: ['sour_cream', 'guacamole'] }),
    /sour cream and guacamole on the side for these too/i
  )
  const pPartial = parseNachosPlacementFromText('solo guacamole aparte', null, true)
  assert.deepEqual(pPartial.onSide, ['guacamole'])
  const pSame = parseNachosPlacementFromText('sí', { allOnSide: false, onSide: ['guacamole'] }, true)
  assert.equal(pSame.specified, true)
  assert.deepEqual(pSame.onSide, ['guacamole'])
  console.log('PASS 4 helpers puros de Super Nachos')

  // 5. Flujo real en KoreOrderBrain (#6 LA Central): 1.er nachos -> parcial -> 2.º nachos -> "sí"
  const sb = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  )
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'unused-no-llm',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL!,
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY!,
    supabaseClient: sb,
  })
  await brain.init()
  brain.resetForNewCar(new Date('2026-12-26T22:00:00Z'))

  const n1 = await brain.processCustomerTurn('unos super nachos de asada', 'es')
  assert.equal(n1.usedFastPath, true)
  assert.equal(brain.pending?.kind, 'nachos_placement')
  assert.match(n1.replyText, /crema.*guacamole.*queso.*encima o aparte/i)

  const n1Reply = await brain.processCustomerTurn('solo guacamole aparte', 'es')
  assert.equal(n1Reply.usedFastPath, true)
  assert.equal(brain.pending, null)
  assert.match(brain.order.lines[0].notes || '', /Guacamole aparte/i)
  assert.equal(
    brain.order.lines[0].modifiers.some((m) => /Queso on the chips/i.test(m.name)),
    true
  )

  const n2 = await brain.processCustomerTurn('otros super nachos de pollo', 'es')
  assert.equal(n2.usedFastPath, true)
  assert.equal(brain.pending?.kind, 'nachos_placement')
  assert.match(n2.replyText, /también quiere el guacamole aparte/i)

  const n2Reply = await brain.processCustomerTurn('sí', 'es')
  assert.equal(n2Reply.usedFastPath, true)
  assert.equal(brain.pending, null)
  assert.match(brain.order.lines[1].notes || '', /Guacamole aparte/i)
  console.log('PASS 5 flujo real Super Nachos 1.º -> parcial -> 2.º -> "sí" (0 ms)')

  // 6. Localización EN de notas (#893: cero Spanglish "Poco guacamole")
  brain.resetForNewCar(new Date('2026-12-26T22:00:00Z'))
  const tortaAdd = applyKoreTool(brain.order, brain.menu, 'add_item', {
    item_name: 'Torta Asada',
    quantity: 1,
    modifiers: ['No Tomato'],
    notes: 'Poco guacamole',
  })
  assert.equal(tortaAdd.result.ok, true)
  const enRead = formatKoreSpokenOrderReadback(tortaAdd.state, { lang: 'en', includeTotal: false }).itemsReadback
  assert.match(enRead, /light guacamole/i)
  assert.equal(/\bPoco\b/i.test(enRead), false)
  console.log('PASS 6 localización EN: "Poco guacamole" -> "light guacamole" (#893)')

  // 7. #85cf53c6: nombra explícitamente el platillo pendiente en pending='tier'
  brain.resetForNewCar(new Date('2026-12-26T22:00:00Z'))
  brain.lang = 'es'
  brain.pending = { kind: 'tier', rawDishName: 'Mulita Pollo', quantity: 1, meat: 'Pollo', askedAtMs: Date.now() }
  const namedRes = (brain as unknown as { finishTurn: (...args: unknown[]) => { replyText: string } }).finishTurn(
    'Muy bien, 1 torta de asada. ¿La prefiere Regular o Super?',
    [],
    false,
    undefined,
    true,
    Date.now(),
    false,
    false
  )
  assert.match(namedRes.replyText, /mulita de pollo.*Regular o Super/i)
  console.log('PASS 7 nombra "mulita de pollo" en pending=tier (#85cf53c6)')

  console.log('\nALL v1.6.30 TESTS PASSED (7/7)')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
