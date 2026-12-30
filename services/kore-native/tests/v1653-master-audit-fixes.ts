/**
 * @module services/kore-native/tests/v1653-master-audit-fixes
 * @description Suite determinista en runtime (`npx tsx`) para `TEG-KoreNative v1.6.53`
 *   cubriendo los fixes P0 aprobados de la Auditoría Maestra `259/259` de Torre 1 (`2026-12-29`)
 *   + decisión oficial Bodega sobre frijoles/manteca (`2026-12-17`) + primeros 5 carros live `v1.6.52`:
 *   - T1: Versión exacta `1.6.53`.
 *   - T2 (`s5#9 #707`): `FAST-PATH #1e7` `0 ms` frijoles molidos/refritos = manteca de cerdo (no vegetarianos),
 *         enteros/de la olla = aceite vegetal actualmente (cambiarán próximamente sin fecha exacta),
 *         cero `chicken broth` / `caldo de pollo`.
 *   - T3 (`s8#30 #1363` live `v1.6.52`): `coffee_condiments` + `"café"` / `"coffee"` pelón NO confirma
 *         café negro (pregunta quitar vs. negro); `"No, café"` / `"not coffee"` / `"no era café"` quita café;
 *         `"black"` / `"negro"` confirma negro; `COFFEE_TYPE_OK_RE` acepta `"splenda"`.
 *   - T4 (`s8#20 #1321`, `s8#23 #1333`, `s8#26 #1344`, `s6#970`): guardia anti-mentira bloquea:
 *         `cheese_added` / `missing_cheese_on_line` (incluso con `Quesadilla Queso` en carrito y en `a su` / `al`),
 *         `no_tomato` / `no_lettuce` (incl. compuesto `"sin tomate ni lechuga"`),
 *         `cilantro_y_cebolla` con coma (`"cebolla, cilantro"`), y `no_ice`.
 *   - T5 (`s8#28 #1362` live `v1.6.52`): `"Yes, uh... half carnitas, half al pastor burrito."` mantiene `lang === 'en'`.
 *   - T6 (11 falsos `pull_closer` en `26.6–36.1 dB`): `shouldAskCustomerToPullCloserToScreen` devuelve `false`
 *         a media orden clara y con `acoustics: null` + `isLiveMode: true`, preservando `true` en offline y voz tenue real.
 *   - T7 (`Cortesía` literal pre-TTS): `sanitizeKoreSpokenReply` elimina `con/with Cortesía` y `(Cortesía)/(courtesy)`.
 */

import dns from 'node:dns'
dns.setDefaultResultOrder('ipv4first')
import assert from 'node:assert/strict'
import path from 'node:path'
import '../engine/env'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { KoreOrderBrain } from '../engine/order-brain'
import { sanitizeKoreSpokenReply } from '../engine/spoken-formatter'
import { buildContextualEarSpec } from '../engine/contextual-ear'
import { shouldAskCustomerToPullCloserToScreen } from '../engine/index'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'

type MockLlmAction = { tool: string; args?: Record<string, unknown> }

function makeMockBrainAi(
  responder: () => { lang?: 'es' | 'en'; actions?: MockLlmAction[]; reply?: string; clarify?: unknown }
) {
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

async function makeBrain(sessionNow = new Date('2026-12-30T07:55:00Z')): Promise<KoreOrderBrain> {
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: 'dummy-test-key',
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://127.0.0.1:54321',
    supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || 'dummy-test-key',
    menuCachePath: path.resolve(process.cwd(), 'services/kore-native/menu-recipes-cache.json'),
    onLog: () => {},
  })
  await brain.init()
  brain.resetForNewCar(sessionNow)
  return brain
}

async function run() {
  const now = new Date('2026-12-30T07:55:00Z') // Tue 2026-12-29 23:55:00 PST

  console.log('=== [T1] VERSION ===')
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:5[3-9]|[6-9]\d)$/)
  console.log(`PASS T1: version = ${KORE_NATIVE_ENGINE_VERSION} (>= 1.6.53)`)

  console.log('=== [T2] s5#9 #707: BEANS & LARD OFFICIAL POLICY (0 ms) ===')
  {
    const brainEn = await makeBrain(now)
    const rEn = await brainEn.processCustomerTurn('Are your beans vegetarian or do they have lard?', 'en')
    console.log('  EN:', rEn.replyText, rEn.toolsExecuted)
    assert.ok(rEn.toolsExecuted.includes('fast:beans_lard_official_policy'))
    assert.match(rEn.replyText, /refried beans.*pork lard/i)
    assert.match(rEn.replyText, /not vegetarian/i)
    assert.match(rEn.replyText, /whole pot beans.*vegetable oil/i)
    assert.match(rEn.replyText, /without an exact date/i)
    assert.ok(!/chicken broth|caldo de pollo/i.test(rEn.replyText))

    const brainEs = await makeBrain(now)
    const rEs = await brainEs.processCustomerTurn('¿Sus frijoles refritos llevan manteca?', 'es')
    console.log('  ES:', rEs.replyText, rEs.toolsExecuted)
    assert.ok(rEs.toolsExecuted.includes('fast:beans_lard_official_policy'))
    assert.match(rEs.replyText, /molidos o refritos.*manteca de cerdo/i)
    assert.match(rEs.replyText, /no son vegetarianos/i)
    assert.match(rEs.replyText, /enteros de la olla.*aceite vegetal/i)
    assert.match(rEs.replyText, /sin fecha exacta/i)
    assert.ok(!/chicken broth|caldo de pollo/i.test(rEs.replyText))

    const brainBroth = await makeBrain(now)
    const rBroth = await brainBroth.processCustomerTurn('¿Tienen caldo de pollo en los frijoles?', 'es')
    console.log('  BROTH:', rBroth.replyText, rBroth.toolsExecuted)
    assert.ok(rBroth.toolsExecuted.includes('fast:beans_lard_official_policy'))
    assert.match(rBroth.replyText, /manteca de cerdo/i)
    assert.ok(!/sí llevan caldo|tienen caldo|chicken broth|caldo de pollo/i.test(rBroth.replyText))

    const brainNoQ = await makeBrain(now)
    const rNoQ = await brainNoQ.processCustomerTurn('Sus frijoles refritos llevan manteca', 'es')
    assert.ok(rNoQ.toolsExecuted.includes('fast:beans_lard_official_policy'))

    const brainNeg = await makeBrain(now)
    ;(brainNeg as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [],
      reply: 'Con gusto, ¿cómo quiere su burrito vegetariano?',
    }))
    const rNeg = await brainNeg.processCustomerTurn('Un burrito vegetariano con frijoles.', 'es')
    assert.ok(!rNeg.toolsExecuted.includes('fast:beans_lard_official_policy'))
  }
  console.log('PASS T2: official beans/lard policy verified (ES + EN + zero chicken broth)')

  console.log('=== [T3] s8#30 #1363 (LIVE v1.6.52): BARE COFFEE ECHO & REMOVE + SPLENDA ===')
  {
    // T3a: bare "café" in coffee_condiments must clarify remove vs. black
    const brainA = await makeBrain(now)
    let stA = createKoreOrderState()
    stA = applyKoreTool(
      stA,
      brainA.menu,
      'add_item',
      { item_name: 'Coffee', quantity: 1 },
      { customerText: 'one coffee', applyTacoTuesday: true, now }
    ).state
    assert.equal(stA.lines.length, 1)
    brainA.order = stA
    ;(brainA as any).lang = 'es'
    ;(brainA as any).pending = { kind: 'coffee_condiments', lineId: stA.lines[0].lineId, askedAtMs: Date.now() }
    const rBareEs = await brainA.processCustomerTurn('café', 'es')
    console.log('  bare café ES:', rBareEs.replyText, rBareEs.toolsExecuted)
    assert.ok(rBareEs.toolsExecuted.includes('coffee_condiments:clarify_bare_coffee_echo'))
    assert.match(rBareEs.replyText, /quitar.*negro/i)
    assert.equal(brainA.order.lines.length, 1)

    // T3b: bare "coffee" EN
    ;(brainA as any).lang = 'en'
    ;(brainA as any).pending = { kind: 'coffee_condiments', lineId: stA.lines[0].lineId, askedAtMs: Date.now() }
    const rBareEn = await brainA.processCustomerTurn('coffee', 'en')
    console.log('  bare coffee EN:', rBareEn.replyText, rBareEn.toolsExecuted)
    assert.ok(rBareEn.toolsExecuted.includes('coffee_condiments:clarify_bare_coffee_echo'))
    assert.match(rBareEn.replyText, /remove.*black/i)
    assert.equal(brainA.order.lines.length, 1)

    // T3c: "No, café", "not coffee", "no era café" remove coffee
    for (const phrase of ['No, café', 'not coffee', 'no era café', 'no dije café']) {
      const b = await makeBrain(now)
      let st = createKoreOrderState()
      st = applyKoreTool(
        st,
        b.menu,
        'add_item',
        { item_name: 'Coffee', quantity: 1 },
        { customerText: 'coffee', applyTacoTuesday: true, now }
      ).state
      b.order = st
      ;(b as any).lang = /not/.test(phrase) ? 'en' : 'es'
      ;(b as any).pending = { kind: 'coffee_condiments', lineId: st.lines[0].lineId, askedAtMs: Date.now() }
      const rRem = await b.processCustomerTurn(phrase, /not/.test(phrase) ? 'en' : 'es')
      console.log(`  remove "${phrase}":`, rRem.replyText, rRem.toolsExecuted)
      assert.ok(
        rRem.toolsExecuted.some((t) => t.startsWith('remove_item:no_coffee')),
        `Expected remove_item:no_coffee for "${phrase}", got ${JSON.stringify(rRem.toolsExecuted)}`
      )
      assert.equal(b.order.lines.length, 0)
    }

    // T3d: "black" / "negro" still confirms black coffee
    for (const [phrase, lang] of [
      ['black', 'en'],
      ['negro', 'es'],
    ] as const) {
      const b = await makeBrain(now)
      let st = createKoreOrderState()
      st = applyKoreTool(
        st,
        b.menu,
        'add_item',
        { item_name: 'Coffee', quantity: 1 },
        { customerText: 'coffee', applyTacoTuesday: true, now }
      ).state
      b.order = st
      ;(b as any).lang = lang
      ;(b as any).pending = { kind: 'coffee_condiments', lineId: st.lines[0].lineId, askedAtMs: Date.now() }
      const rBlk = await b.processCustomerTurn(phrase, lang)
      assert.ok(rBlk.toolsExecuted.includes('coffee_condiments:plain_fast'))
      assert.match(rBlk.replyText, /black coffee|café negro/i)
      assert.equal(b.order.lines.length, 1)
    }

    // T3e: contextual-ear accepts "splenda" for coffee_condiments
    const ear = buildContextualEarSpec({
      kind: 'coffee_condiments',
      lastKoreText: '¿Cuántas cremas o azúcares le gustaría?',
    })
    assert.ok(ear, 'Expected active ear expectation for coffee_condiments')
    assert.equal(ear.matchesChoice('splenda'), true)
  }
  console.log('PASS T3: coffee echo clarification, removal phrases, black fast-path & splenda ear verified')

  console.log('=== [T4] s8#20/#23/#26 + s6#970: PHANTOM MOD CLAIM ANTI-LIE GUARDS ===')
  {
    // T4a: Burrito Pollo (no cheese) + Quesadilla Queso in cart -> "le agregamos queso a su burrito de pollo" BLOCKED
    const b1 = await makeBrain(now)
    let st1 = createKoreOrderState()
    st1 = applyKoreTool(
      st1,
      b1.menu,
      'add_item',
      { item_name: 'Burrito Pollo', quantity: 1 },
      { customerText: 'un burrito regular de pollo', applyTacoTuesday: true, now }
    ).state
    st1 = applyKoreTool(
      st1,
      b1.menu,
      'add_item',
      { item_name: 'Quesadilla Queso', quantity: 1 },
      { customerText: 'una quesadilla de queso', applyTacoTuesday: true, now }
    ).state
    assert.equal(st1.lines.length, 2)
    b1.order = st1
    ;(b1 as any).lang = 'es'
    ;(b1 as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [],
      reply: 'Claro, le agregamos queso a su burrito de pollo.',
    }))
    const r1 = await b1.processCustomerTurn('con queso al burrito de pollo', 'es')
    console.log('  T4a (a su):', r1.replyText, r1.toolsExecuted)
    assert.ok(
      r1.toolsExecuted.some((t) => t.startsWith('guard:anti_lie_cart_readback(missing_cheese_on_line')),
      `Expected missing_cheese_on_line, got ${JSON.stringify(r1.toolsExecuted)}`
    )

    // T4a2: Same with Spanish contraction "al burrito de pollo"
    const b1b = await makeBrain(now)
    b1b.order = st1
    ;(b1b as any).lang = 'es'
    ;(b1b as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [],
      reply: 'Perfecto, le agregamos queso al burrito de pollo.',
    }))
    const r1b = await b1b.processCustomerTurn('ponle queso al burrito de pollo', 'es')
    console.log('  T4a2 (al):', r1b.replyText, r1b.toolsExecuted)
    assert.ok(
      r1b.toolsExecuted.some((t) => t.startsWith('guard:anti_lie_cart_readback(missing_cheese_on_line')),
      `Expected missing_cheese_on_line for "al", got ${JSON.stringify(r1b.toolsExecuted)}`
    )

    // T4b: 2x Torta Asada (empty mods) -> "sin tomate ni lechuga en las tortas" BLOCKED when NOT saved in cart
    const b2 = await makeBrain(now)
    let st2 = createKoreOrderState()
    st2 = applyKoreTool(
      st2,
      b2.menu,
      'add_item',
      { item_name: 'Torta Asada', quantity: 2 },
      { customerText: 'dos tortas de asada', applyTacoTuesday: true, now }
    ).state
    b2.order = st2
    ;(b2 as any).lang = 'es'
    ;(b2 as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [],
      reply: 'Muy bien, sin tomate ni lechuga en las tortas.',
    }))
    const r2 = await b2.processCustomerTurn('ok así las tortas', 'es')
    console.log('  T4b (anti-lie no_tomato/no_lettuce):', r2.replyText, r2.toolsExecuted)
    assert.ok(
      r2.toolsExecuted.some((t) => t.startsWith('guard:anti_lie_cart_readback(') && (t.includes('no_tomato') || t.includes('no_lettuce'))),
      `Expected no_tomato/no_lettuce guard, got ${JSON.stringify(r2.toolsExecuted)}`
    )

    // T4b-bonus: real customer phrase "sin tomate ni lechuga" DOES get saved by post_guard
    const b2pg = await makeBrain(now)
    b2pg.order = st2
    ;(b2pg as any).lang = 'es'
    ;(b2pg as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [],
      reply: 'Muy bien, sin tomate ni lechuga en las tortas.',
    }))
    const r2pg = await b2pg.processCustomerTurn('sin tomate ni lechuga', 'es')
    console.log('  T4b-pg (post_guard):', r2pg.replyText, r2pg.toolsExecuted)
    assert.ok(r2pg.toolsExecuted.some((t) => t.includes('No Tomato') && t.includes('No Lettuce')))

    // T4b2: Even if No Tomato IS saved, compound "sin tomate ni lechuga" MUST still catch missing no_lettuce!
    const b2b = await makeBrain(now)
    let st2b = createKoreOrderState()
    st2b = applyKoreTool(
      st2b,
      b2b.menu,
      'add_item',
      { item_name: 'Torta Asada', quantity: 2, modifiers: ['No Tomato'] },
      { customerText: 'dos tortas de asada sin tomate', applyTacoTuesday: true, now }
    ).state
    b2b.order = st2b
    ;(b2b as any).lang = 'es'
    ;(b2b as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [],
      reply: 'Muy bien, sin tomate ni lechuga en las tortas.',
    }))
    const r2b = await b2b.processCustomerTurn('ok así las tortas', 'es')
    console.log('  T4b2 (compound no_lettuce):', r2b.replyText, r2b.toolsExecuted)
    assert.ok(
      r2b.toolsExecuted.includes('guard:anti_lie_cart_readback(no_lettuce)'),
      `Expected no_lettuce guard, got ${JSON.stringify(r2b.toolsExecuted)}`
    )

    // T4c: Burrito Asada [Salsa Verde] -> "cebolla, cilantro y salsa verde" BLOCKED (comma!)
    const b3 = await makeBrain(now)
    let st3 = createKoreOrderState()
    st3 = applyKoreTool(
      st3,
      b3.menu,
      'add_item',
      { item_name: 'Burrito Asada', quantity: 1, modifiers: ['Salsa Verde'] },
      { customerText: 'burrito de asada con salsa verde', applyTacoTuesday: true, now }
    ).state
    b3.order = st3
    ;(b3 as any).lang = 'es'
    ;(b3 as any).ai = makeMockBrainAi(() => ({
      lang: 'es',
      actions: [],
      reply: 'Claro, le pongo cebolla, cilantro y salsa verde adentro.',
    }))
    const r3 = await b3.processCustomerTurn('ok así el burrito', 'es')
    console.log('  T4c (cilantro_y_cebolla comma):', r3.replyText, r3.toolsExecuted)
    assert.ok(
      r3.toolsExecuted.includes('guard:anti_lie_cart_readback(cilantro_y_cebolla)'),
      `Expected cilantro_y_cebolla guard, got ${JSON.stringify(r3.toolsExecuted)}`
    )

    // T4d: Medium Horchata (empty mods) -> "medium horchata with no ice" BLOCKED
    const b4 = await makeBrain(now)
    let st4 = createKoreOrderState()
    st4 = applyKoreTool(
      st4,
      b4.menu,
      'add_item',
      { item_name: 'Medium Horchata', quantity: 1 },
      { customerText: 'medium horchata', applyTacoTuesday: true, now }
    ).state
    b4.order = st4
    ;(b4 as any).lang = 'en'
    ;(b4 as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [],
      reply: 'Got it, medium horchata with no ice.',
    }))
    const r4 = await b4.processCustomerTurn('sounds good', 'en')
    console.log('  T4d (no_ice):', r4.replyText, r4.toolsExecuted)
    assert.ok(
      r4.toolsExecuted.includes('guard:anti_lie_cart_readback(no_ice)'),
      `Expected no_ice guard, got ${JSON.stringify(r4.toolsExecuted)}`
    )
  }
  console.log('PASS T4: all phantom_mod_claim anti-lie guards verified')

  console.log('=== [T5] s8#28 #1362 (LIVE v1.6.52): EN -> ES FLIP ON "half carnitas, half al pastor burrito" ===')
  {
    const brain = await makeBrain(now)
    ;(brain as any).lang = 'es'
    ;(brain as any).ai = makeMockBrainAi(() => ({
      lang: 'en',
      actions: [],
      reply: 'Got it, half carnitas and half al pastor burrito.',
    }))
    await brain.processCustomerTurn('Yes, uh... half carnitas, half al pastor burrito.', 'es')
    console.log('  lang after turn:', brain.lang)
    assert.equal(brain.lang, 'en')
  }
  console.log('PASS T5: EN framing preserved on half carnitas/al pastor burrito')

  console.log('=== [T6] FALSE pull_closer GUARD ===')
  {
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        cartLineCount: 2,
        turnIndex: 3,
        acoustics: { speechPeakDbFs: -24, speechP90DbFs: -28, snrHp85Db: 26 },
        hadNoActionOrUnheard: true,
        isLiveMode: true,
      }),
      false
    )
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        cartLineCount: 1,
        turnIndex: 2,
        acoustics: null,
        hadNoActionOrUnheard: true,
        isLiveMode: true,
      }),
      false
    )
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        cartLineCount: 1,
        turnIndex: 2,
        acoustics: null,
        hadNoActionOrUnheard: true,
      }),
      true
    )
    assert.equal(
      shouldAskCustomerToPullCloserToScreen({
        cartLineCount: 0,
        turnIndex: 1,
        acoustics: { speechPeakDbFs: -38, speechP90DbFs: -42, snrHp85Db: 10 },
        hadNoActionOrUnheard: true,
        isLiveMode: true,
      }),
      true
    )
  }
  console.log('PASS T6: pull_closer guard verified (clear mid-order=false, live null=false, offline null=true, faint=true)')

  console.log('=== [T7] PRE-TTS STRIP LITERAL "Cortesía" / "(courtesy)" ===')
  {
    const esClean = sanitizeKoreSpokenReply('1 salsa verde con Cortesía (Cortesía).', 'es')
    const enClean = sanitizeKoreSpokenReply('green salsa with Cortesía.', 'en')
    console.log('  ES:', esClean, '| EN:', enClean)
    assert.ok(!/cortes[ií]a|courtesy/i.test(esClean), `Unexpected Cortesía in ES: ${esClean}`)
    assert.ok(!/cortes[ií]a|courtesy/i.test(enClean), `Unexpected Cortesía in EN: ${enClean}`)
    assert.equal(esClean, '1 salsa verde.')
    assert.equal(enClean, 'Green salsa.')
  }
  console.log('PASS T7: literal Cortesía/courtesy stripped pre-TTS')

  console.log('\nALL_V1653_TESTS_PASSED')
}

run().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
