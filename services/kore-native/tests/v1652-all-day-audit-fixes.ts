/**
 * @module services/kore-native/tests/v1652-all-day-audit-fixes
 * @description Suite determinista en runtime (`npx tsx`) para `TEG-KoreNative v1.6.52`
 *   cubriendo los 10 hallazgos reales de la auditoría del día completo `2026-12-29` en `#6 LA Central`:
 *   1) Versión `1.6.52`.
 *   2) `16:21:03 PT`: Horarios de HOY (`#6 LA Central` martes: DT `2:00 AM`, Comedor `1:00 AM`),
 *      festivo corto `"¿El 31 a qué horas van a cerrar?"` (`4:00 PM`), `"31 de diciembre"` (`4:00 PM`),
 *      `"primero de enero"` (`11:00 AM`), inglés, cero `"11 de la noche"`, cero `"¿Cuántos tacos...?"`,
 *      guardia negativa `"31 tacos"`, y fix TTS `"2.29 centavos" -> "2 dólares con 29 centavos"`.
 *   3) `23:27:21 PT`: Guardia anti-mentira `jack_cheese_added` + `missing_cheese_on_line` impide decir
 *      `"with jack cheese"` si `Burrito Asada` solo tiene `[No Rice]`.
 *   4) `22:42:49 PT`: Tamaño de bebida huérfano (`"so a medium"` / `"y una grande"`) pregunta qué bebida
 *      en lugar de silencio `18 s`, manteniendo retención silenciosa en `"let me get a"`.
 *   5) `18:11:54 PT`: `"No coffee."` ejecuta `remove_item` (jamás `"black coffee"`), conservando `"black"`/`"negro"`.
 *   6) `22:19:33 PT`: `"I did not say taco."` / `"No taco!"` quita `Taco Pastor` (jamás toca `Taco Plate`).
 *   7) `22:28:17 PT`: `"just one champurrado"` / `"not a box"` degrada `Champurrado To-Go Box` (`$27.89`) -> `Champurrado` (`$4.09`).
 *   8) `22:21:11 PT`: `register_driver_pickup` rechaza `"Sí"` / `"Hola"` y acepta `"Sarah"`.
 *   9) `22:48:06 PT`: `Splenda` en `FAST-PATH #2c`, guion natural Regular vs Olla, y cola `queuedCoffeeLineId` + snapshot.
 *   10) `85b4086f` + `22:23:55`: `no_guac` anti-lie y `Super Burrito Asada + Half Pollo + 2x Guacamole`.
 */

import dns from 'node:dns'
dns.setDefaultResultOrder('ipv4first')
import assert from 'node:assert/strict'
import path from 'node:path'
import '../engine/env'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { KoreOrderBrain } from '../engine/order-brain'
import { sanitizeKoreSpokenReply } from '../engine/spoken-formatter'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'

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

async function makeBrain(sessionNow = new Date('2026-12-30T00:21:03Z')): Promise<KoreOrderBrain> {
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://127.0.0.1:54321',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-test-key',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
    onLog: () => {},
  })
  await brain.init()
  // Inyectar horario real de #6 LA Central (martes 08:00–02:00) y festivos oficiales Dec 31 / Jan 1 para no depender de red
  ;(brain as any).store = {
    storeId: 6,
    name: '#6 LA Central',
    weeklyHours: [
      { day: 0, open: '08:00', close: '02:00' },
      { day: 1, open: '08:00', close: '02:00' },
      { day: 2, open: '08:00', close: '02:00' },
      { day: 3, open: '08:00', close: '02:00' },
      { day: 4, open: '08:00', close: '03:00' },
      { day: 5, open: '08:00', close: '04:00' },
      { day: 6, open: '08:00', close: '04:00' },
    ],
  }
  ;(brain as any).specialHoursRows = [
    { store_id: 6, event_date: '2026-12-31', holiday_name: 'Fin de Año (31 de diciembre)', is_closed: false, open_time: null, close_time: '16:00', notes_es: null, notes_en: null },
    { store_id: 6, event_date: '2027-01-01', holiday_name: 'Año Nuevo (1 de enero)', is_closed: false, open_time: '11:00', close_time: null, notes_es: null, notes_en: null },
  ]
  brain.resetForNewCar(sessionNow)
  return brain
}

async function run() {
  const tuesday421pmPt = new Date('2026-12-30T00:21:03Z') // Tue 2026-12-29 16:21:03 PST

  console.log('=== [1] VERSION ===')
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:5[2-9]|[6-9]\d)$/)
  console.log(`PASS 1: version = ${KORE_NATIVE_ENGINE_VERSION}`)

  console.log('=== [2] 16:21:03 PT: HOURS, HOLIDAYS (SHORT "el 31") & TTS CENTS ===')
  {
    const brain = await makeBrain(tuesday421pmPt)
    const rToday = await brain.processCustomerTurn('¿A qué hora van a cerrar hoy?', 'es')
    console.log('  today es:', rToday.replyText, rToday.toolsExecuted)
    assert.ok(rToday.toolsExecuted.includes('fast:today_hours'))
    assert.match(rToday.replyText, /2:00 AM/i)
    assert.match(rToday.replyText, /1:00 AM/i)
    assert.ok(!/11 de la noche|11:00 PM|cu[aá]ntos tacos/i.test(rToday.replyText))

    const r31Short = await brain.processCustomerTurn('¿El 31 a qué horas van a cerrar?', 'es')
    console.log('  31 short:', r31Short.replyText, r31Short.toolsExecuted)
    assert.ok(r31Short.toolsExecuted.includes('fast:holiday_hours(2026-12-31)'))
    assert.match(r31Short.replyText, /4:00 PM/i)
    assert.ok(!/repite su platillo|cu[aá]ntos tacos/i.test(r31Short.replyText))

    const r31Full = await brain.processCustomerTurn('¿El 31 de diciembre a qué hora cerrarán?', 'es')
    assert.match(r31Full.replyText, /4:00 PM/i)
    assert.ok(!/cu[aá]ntos tacos/i.test(r31Full.replyText))

    const rJan1 = await brain.processCustomerTurn('¿Y el primero de enero a qué hora abren?', 'es')
    console.log('  jan 1:', rJan1.replyText, rJan1.toolsExecuted)
    assert.ok(rJan1.toolsExecuted.includes('fast:holiday_hours(2027-01-01)'))
    assert.match(rJan1.replyText, /11:00 AM/i)
    assert.ok(!/cu[aá]ntos tacos/i.test(rJan1.replyText))

    const brainEn = await makeBrain(tuesday421pmPt)
    const rTodayEn = await brainEn.processCustomerTurn('What time do you close tonight?', 'en')
    console.log('  today en:', rTodayEn.replyText)
    assert.match(rTodayEn.replyText, /2:00 AM/i)
    assert.match(rTodayEn.replyText, /1:00 AM/i)

    // Negative guard: "31 tacos" must NOT trigger holiday hours
    ;(brainEn as any).ai = makeMockBrainAi(() => ({ lang: 'en', actions: [], reply: 'Which meat for your 31 tacos?' }))
    const r31Tacos = await brainEn.processCustomerTurn('Can I get 31 tacos?', 'en')
    assert.ok(!r31Tacos.toolsExecuted.some((t) => t.startsWith('fast:holiday_hours')))

    // TTS sanitizer: 2.29 centavos -> 2 dólares con 29 centavos
    assert.equal(
      sanitizeKoreSpokenReply('Precio regular 2.29 centavos.', 'es'),
      'Precio regular 2 dólares con 29 centavos.'
    )
    assert.equal(
      sanitizeKoreSpokenReply('Hoy $1.99 centavos.', 'es'),
      'Hoy 1 dólar con 99 centavos.'
    )
    assert.equal(
      sanitizeKoreSpokenReply('Regular 2.29 cents.', 'en'),
      'Regular 2 dollars and 29 cents.'
    )
    assert.equal(
      sanitizeKoreSpokenReply('Son 29 centavos.', 'es'),
      'Son 29 centavos.'
    )
  }
  console.log('PASS 2: hours, holidays, and TTS cents verified')

  console.log('=== [3] 23:27:21 PT: PHANTOM JACK CHEESE GUARD ===')
  {
    const brain = await makeBrain(new Date('2026-12-30T07:27:21Z'))
    let st = createKoreOrderState()
    st = applyKoreTool(
      st,
      brain.menu,
      'add_item',
      { item_name: 'Burrito Asada', quantity: 1, modifiers: ['No Rice'] },
      { customerText: 'regular asada burrito no rice', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    st = applyKoreTool(
      st,
      brain.menu,
      'add_item',
      { item_name: 'Quesadilla Queso', quantity: 1 },
      { customerText: 'cheese quesadilla', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    brain.order = st
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [],
      reply: 'Got it, no rice, with jack cheese and beans on your asada burrito. Anything else?',
    }))
    const resLie = await brain.processCustomerTurn('Can I just make it meat, cheese and beans, no rice?', 'en')
    console.log('  phantom cheese reply:', resLie.replyText, resLie.toolsExecuted)
    assert.ok(!/with\s+jack\s+cheese/i.test(resLie.replyText), `Must block phantom jack cheese lie: ${resLie.replyText}`)
    assert.ok(
      resLie.toolsExecuted.some((t) => /missing_cheese_on_line|jack_cheese_added|anti_lie/i.test(t)),
      `Expected anti-lie tool tag, got ${resLie.toolsExecuted}`
    )

    // Positive: Burrito Asada ACTUALLY has Jack Cheese
    let stOk = createKoreOrderState()
    stOk = applyKoreTool(
      stOk,
      brain.menu,
      'add_item',
      { item_name: 'Burrito Asada', quantity: 1, modifiers: ['No Rice', 'Jack Cheese'] },
      { customerText: 'regular asada burrito no rice add jack cheese', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    brain.order = stOk
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [],
      reply: 'Got it, no rice, with jack cheese on your asada burrito. Anything else?',
    }))
    const resOk = await brain.processCustomerTurn('Confirm my burrito', 'en')
    assert.match(resOk.replyText, /jack cheese/i)
  }
  console.log('PASS 3: phantom jack cheese lie blocked, real jack cheese allowed')

  console.log('=== [4] 22:42:49 PT: ORPHAN DRINK SIZE ("so a medium") ===')
  {
    const brain = await makeBrain()
    brain.order = applyKoreTool(
      createKoreOrderState(),
      brain.menu,
      'add_item',
      { item_name: 'Taco Pollo', quantity: 2 },
      { customerText: 'two chicken tacos', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    const rEn = await brain.processCustomerTurn('so a medium', 'en')
    console.log('  orphan en:', rEn.replyText, rEn.toolsExecuted)
    assert.ok(rEn.replyText.length > 0, 'Must NOT stay silent on "so a medium"')
    assert.match(rEn.replyText, /medium.*which drink/i)
    assert.ok(rEn.toolsExecuted.includes('clarify:orphan_drink_size(medium)'))

    const brainEs = await makeBrain()
    const rEs = await brainEs.processCustomerTurn('y una grande', 'es')
    console.log('  orphan es:', rEs.replyText, rEs.toolsExecuted)
    assert.match(rEs.replyText, /grande de qu[eé] bebida/i)

    // Plain hesitation without size MUST still hold silently
    const brainHold = await makeBrain()
    const rHold = await brainHold.processCustomerTurn('let me get a', 'en')
    assert.equal(rHold.replyText, '')
    assert.ok(rHold.toolsExecuted.includes('hold:open_filler_breath'))
  }
  console.log('PASS 4: orphan drink size clarified, plain filler still held')

  console.log('=== [5] 18:11:54 PT: "No coffee." REMOVES COFFEE ===')
  {
    const brain = await makeBrain()
    let st = applyKoreTool(
      createKoreOrderState(),
      brain.menu,
      'add_item',
      { item_name: 'Burrito Asada', quantity: 1 },
      { customerText: 'regular asada burrito', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    st = applyKoreTool(
      st,
      brain.menu,
      'add_item',
      { item_name: 'Coffee', quantity: 1 },
      { customerText: 'un café', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    brain.order = st
    const coffeeId = st.lines[1].lineId
    brain.pending = { kind: 'coffee_condiments', rawDishName: 'Coffee', quantity: 1, lineId: coffeeId, askedAtMs: Date.now() }
    const rRem = await brain.processCustomerTurn('No coffee.', 'en')
    console.log('  no coffee:', rRem.replyText, rRem.toolsExecuted, brain.order.lines.map((l) => l.name))
    assert.deepEqual(brain.order.lines.map((l) => l.name), ['Burrito Asada'])
    assert.ok(!/black coffee/i.test(rRem.replyText))
    assert.ok(rRem.toolsExecuted.some((t) => t.startsWith('remove_item:no_coffee')))

    // Positive plain coffee ("black") must still keep coffee
    const brainBlk = await makeBrain()
    ;(brainBlk as any).lang = 'en'
    ;(brainBlk as any).langLocked = true
    const stBlk = applyKoreTool(
      createKoreOrderState(),
      brainBlk.menu,
      'add_item',
      { item_name: 'Coffee', quantity: 1 },
      { customerText: 'one coffee', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    brainBlk.order = stBlk
    brainBlk.pending = { kind: 'coffee_condiments', rawDishName: 'Coffee', quantity: 1, lineId: stBlk.lines[0].lineId, askedAtMs: Date.now() }
    const rBlk = await brainBlk.processCustomerTurn('black', 'en')
    assert.equal(brainBlk.order.lines.length, 1)
    assert.match(rBlk.replyText, /black coffee/i)
  }
  console.log('PASS 5: "No coffee." removes, "black" keeps')

  console.log('=== [6] 22:19:33 PT: "I did not say taco." / "No taco!" ===')
  {
    const brain = await makeBrain()
    let st = applyKoreTool(createKoreOrderState(), brain.menu, 'add_item', { item_name: 'Taco Pastor', quantity: 1 }, { customerText: 'al pastor', applyTacoTuesday: true, now: tuesday421pmPt }).state
    st = applyKoreTool(st, brain.menu, 'add_item', { item_name: 'Rice', quantity: 1 }, { customerText: 'rice', applyTacoTuesday: true, now: tuesday421pmPt }).state
    st = applyKoreTool(st, brain.menu, 'add_item', { item_name: 'Sope Asada', quantity: 1 }, { customerText: 'asada sope', applyTacoTuesday: true, now: tuesday421pmPt }).state
    brain.order = st
    const r1 = await brain.processCustomerTurn('I did not say taco.', 'en')
    console.log('  no taco 1:', r1.replyText, r1.toolsExecuted, brain.order.lines.map((l) => l.name))
    assert.deepEqual(brain.order.lines.map((l) => l.name), ['Rice', 'Sope Asada'])

    const brain2 = await makeBrain()
    let st2 = applyKoreTool(createKoreOrderState(), brain2.menu, 'add_item', { item_name: 'Taco Pastor', quantity: 1 }, { customerText: 'al pastor', applyTacoTuesday: true, now: tuesday421pmPt }).state
    brain2.order = st2
    const r2 = await brain2.processCustomerTurn('No taco!', 'en')
    console.log('  no taco 2:', r2.replyText, r2.toolsExecuted)
    assert.equal(brain2.order.lines.length, 0)
  }
  console.log('PASS 6: explicit taco denials remove Taco line')

  console.log('=== [7] 22:28:17 PT: CHAMPURRADO BOX -> SINGLE CUP ===')
  {
    const brain = await makeBrain()
    brain.order = applyKoreTool(
      createKoreOrderState(),
      brain.menu,
      'add_item',
      { item_name: 'Champurrado To-Go Box (96oz)', quantity: 1 },
      { customerText: 'champurrado box', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    assert.equal(brain.order.lines[0].name, 'Champurrado To-Go Box (96oz)')
    const rDown = await brain.processCustomerTurn("That's it. It's just one champurrado.", 'en')
    console.log('  box downgrade:', rDown.replyText, rDown.toolsExecuted, brain.order.lines.map((l) => `${l.quantity}x ${l.name} ${l.basePriceCents}`))
    assert.equal(brain.order.lines.length, 1)
    assert.equal(brain.order.lines[0].name, 'Champurrado')
    assert.equal(brain.order.lines[0].basePriceCents, 409)
  }
  console.log('PASS 7: Champurrado box downgraded to single cup ($4.09)')

  console.log('=== [8] 22:21:11 PT: DRIVER PICKUP BLOCKS "Sí" ===')
  {
    const brain = await makeBrain()
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'register_driver_pickup', args: { platform: 'DoorDash', orders: [{ customer_name: 'Sí' }], confirm_pickup: true } }],
      reply: 'Got it, DoorDash pickup for Sí. Please pull forward to Window 2!',
    }))
    const rDrv = await brain.processCustomerTurn('DoorDash', 'en')
    console.log('  driver Sí:', rDrv.replyText, rDrv.toolsExecuted)
    assert.ok(rDrv.toolsExecuted.includes('register_driver_pickup:missing_customer_name'))
    assert.equal(brain.order.status, 'building')
    assert.ok(!/for\s+s[ií]/i.test(rDrv.replyText))

    const brainOk = await makeBrain()
    ;(brainOk as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [{ tool: 'register_driver_pickup', args: { platform: 'DoorDash', orders: [{ customer_name: 'Sarah' }], confirm_pickup: true } }],
      reply: 'Got it, DoorDash pickup for Sarah. Please pull forward to Window 2!',
    }))
    const rOk = await brainOk.processCustomerTurn('DoorDash for Sarah', 'en')
    assert.equal(brainOk.order.status, 'confirmed')
    assert.equal(brainOk.order.driverPickup?.orders?.[0]?.customerName, 'Sarah')
    console.log('  driver Sarah ok:', rOk.replyText)
  }
  console.log('PASS 8: driver pickup blocks "Sí", accepts "Sarah"')

  console.log('=== [9] 22:48:06 PT: COFFEE SPLENDA + QUEUED COFFEE ===')
  {
    const brain = await makeBrain()
    const st = applyKoreTool(
      createKoreOrderState(),
      brain.menu,
      'add_item',
      { item_name: 'Coffee', quantity: 1 },
      { customerText: 'coffee', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    brain.order = st
    brain.pending = { kind: 'coffee_condiments', rawDishName: 'Coffee', quantity: 1, lineId: st.lines[0].lineId, askedAtMs: Date.now() }
    const rSp = await brain.processCustomerTurn('2 creamers and 1 splenda', 'en')
    console.log('  splenda:', rSp.replyText, rSp.toolsExecuted, brain.order.lines[0].modifiers.map((m) => `${m.quantity}x ${m.name}`))
    assert.ok(brain.order.lines[0].modifiers.some((m) => /splenda/i.test(m.name) && m.quantity === 1))
    assert.ok(brain.order.lines[0].modifiers.some((m) => /coffee mate/i.test(m.name) && m.quantity === 2))

    // Mixed turn: "una piña y un café de olla" -> drink_size(Piña) first, then chains Café de olla!
    const brainQ = await makeBrain()
    ;(brainQ as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [{ tool: 'add_item', args: { item_name: 'Café de olla', quantity: 1 } }],
      reply: 'Muy bien, un café de olla. ¿La piña la prefiere mediana o grande?',
      clarify: { kind: 'drink_size', rawDishName: 'Piña', quantity: 1 },
    }))
    const rT1 = await brainQ.processCustomerTurn('una piña y un café de olla', 'es')
    console.log('  mixed T1:', rT1.replyText, rT1.toolsExecuted, 'pending=', brainQ.pending?.kind)
    assert.equal(brainQ.pending?.kind, 'drink_size')
    assert.ok(rT1.toolsExecuted.some((t) => t.startsWith('pending:queued_coffee(')))

    // Test snapshot round-trip preserves queuedCoffeeLineId
    const snap = brainQ.exportSnapshot()
    assert.ok(snap.queuedCoffeeLineId)
    const brainHydrated = await makeBrain()
    brainHydrated.hydrateSnapshot(snap)

    const rT2 = await brainHydrated.processCustomerTurn('mediana', 'es')
    console.log('  mixed T2:', rT2.replyText, rT2.toolsExecuted, 'pending=', brainHydrated.pending?.kind)
    assert.ok(brainHydrated.order.lines.some((l) => /medium\s+pi[ñn]a/i.test(l.name)))
    assert.equal(brainHydrated.pending?.kind, 'coffee_condiments')
    assert.match(rT2.replyText, /caf[eé]\s+de\s+la\s+olla.*solo\s+o\s+con\s+crema/i)
  }
  console.log('PASS 9: Splenda fast-path + queuedCoffeeLineId + snapshot verified')

  console.log('=== [10] NO_GUAC & HALF-MEAT SANITY ===')
  {
    const brain = await makeBrain()
    brain.order = applyKoreTool(
      createKoreOrderState(),
      brain.menu,
      'add_item',
      { item_name: 'Super Burrito Asada', quantity: 1 },
      { customerText: 'super asada burrito', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [],
      reply: 'Got it, super asada burrito with no guacamole. Anything else?',
    }))
    const rNoGuac = await brain.processCustomerTurn('no guacamole', 'en')
    console.log('  no guac guard:', rNoGuac.replyText, rNoGuac.toolsExecuted)
    assert.ok(!/with\s+no\s+guacamole/i.test(rNoGuac.replyText))

    const halfSt = applyKoreTool(
      createKoreOrderState(),
      brain.menu,
      'add_item',
      { item_name: 'Super Burrito Asada', quantity: 1, modifiers: ['Half Pollo', '2x Guacamole'] },
      { customerText: 'super burrito de asada y pollo con extra aguacate', applyTacoTuesday: true, now: tuesday421pmPt }
    ).state
    assert.equal(halfSt.lines[0].name, 'Super Burrito Asada')
    assert.ok(halfSt.lines[0].modifiers.some((m) => /half\s+pollo/i.test(m.name)))
  }
  console.log('PASS 10: no_guac guard & half-meat verified')

  console.log('\nALL 10 v1.6.52 REGRESSION GROUPS PASSED!')
}

run().catch((e) => {
  console.error('TEST FAILED:', e)
  process.exit(1)
})
