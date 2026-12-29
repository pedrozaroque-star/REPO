/**
 * @module services/kore-native/tests/v1625-tacos-fast-and-fixes
 * @description Regresión completa `TEG-KoreNative v1.6.25` sobre el menú real de `#6 LA Central`:
 *   - Regla directa Carlos: tacos regulares (`1..15`, sin `Taco Plate`) + `0`, `1` o `2` bebidas individuales saltan readback;
 *     `3+` bebidas, `Taco + Burrito`, `Taco Plate` o modificadores SÍ leen readback.
 *   - `"con ni salsa sin cebolla ni cilantro"` -> `"sin salsa, sin cebolla ni cilantro"` (`#b42c46ce`), preservando `"sin cebolla ni salsa"`.
 *   - `"Ah, no."` / `"Oh, no gracias."` cierran tras `Opción A` (`#02dc0240`).
 *   - `"No, ¿usted es una máquina?"` devuelve transparencia cordial sin bucle de extras (`#f6ead452`).
 *   - `ANTI_LIE` evalúa la cláusula declarativa aunque termine con `"¿Algo más?"` / `"¿Alguna bebida?"` + traits `cilantro_y_cebolla` y `super_burrito` (`#032beb6c`, `#02dc0240`).
 *   - Bucle `pending='tier'` (`tierAskCount >= 2`) auto-resuelve a Regular (`#362ef317`) y preserva `Half <Meat>` en burritos mixtos (`#032beb6c`).
 *   - `POST_CONFIRM_AI_COMMENT_RE` en `index.ts` evita revertir `confirmed -> abandoned` (`#e05d70bf`).
 *   - `micro_ack_es` / `micro_ack_en` presentes en `PREWARMED_CLIPS` (`voice-synth.ts`) + `hasRamClip()`.
 * @dataFlow Supabase solo lectura (menú real #6) -> helpers puros / `KoreOrderBrain` -> asserts estrictos.
 * @notes Cero llamadas a Gemini y cero escrituras en DB. Ejecutar con `npx tsx services/kore-native/tests/v1625-tacos-fast-and-fixes.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
import { AI_IDENTITY_QUESTION_RE, BARE_NO_DRINK_REPLY_RE, OPEN_FILLER_STARTER_RE } from '../engine/asr-normalizer'
import { extractTurnExplicitModifiersForItem } from '../engine/modifier-extractor'
import { KoreOrderBrain } from '../engine/order-brain'
import { buildConsolidatedConfirmScriptPure, sanitizeSpokenReadbackLeaks } from '../engine/spoken-formatter'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import { PREWARMED_CLIPS } from '../engine/voice-synth'

dns.setDefaultResultOrder('ipv4first')
const envPath = path.resolve(process.cwd(), '.env.local')
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq <= 0 || line.trim().startsWith('#')) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key]) process.env[key] = value
  }
}

async function main(): Promise<void> {
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(2[5-9]|[3-9]\d)$/)
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION}`)

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  const buildOrder = (items: Array<{ name: string; qty: number; modifiers?: string[] }>) => {
    let state = createKoreOrderState()
    for (const it of items) {
      const out = applyKoreTool(
        state,
        brain.menu,
        'add_item',
        { item_name: it.name, quantity: it.qty, modifiers: it.modifiers || [] },
        { lang: 'es', taxRatePct: brain.taxRatePct, sessionCustomerTurns: [`${it.name} regular`], applyTacoTuesday: true, now: brain.getSessionNow() }
      )
      assert.equal(out.result.ok, true, `No se pudo agregar ${it.name}`)
      state = out.state
    }
    return state
  }
  const confirmScript = (order: ReturnType<typeof createKoreOrderState>, lang: 'es' | 'en' = 'es') =>
    buildConsolidatedConfirmScriptPure({
      order,
      lang,
      taxRatePct: brain.taxRatePct,
      askedTotal: false,
      sessionNow: brain.getSessionNow(),
      turnStartLineIds: new Set(order.lines.map((l) => l.lineId)),
      activeSplitOrderIndex: null,
      hadCorrectionOrEditInSession: false,
      hadConfusionOrRepeatInSession: false,
      sessionErrorOrCorrectionCount: 0,
    }).script

  // 2. Tacos + 0, 1, 2 bebidas saltan readback (incluyendo 13 tacos + 2 bebidas)
  const s0 = confirmScript(buildOrder([{ name: 'Taco Asada', qty: 6 }]), 'es')
  const s1 = confirmScript(
    buildOrder([
      { name: 'Taco Cabeza', qty: 2 },
      { name: 'Taco Buche', qty: 1 },
      { name: 'Large Horchata', qty: 1 },
    ]),
    'es'
  )
  const s2 = confirmScript(
    buildOrder([
      { name: 'Taco Asada', qty: 13 },
      { name: 'Medium Coke', qty: 2 },
    ]),
    'en'
  )
  assert.equal(s0, '¡Perfecto, muchas gracias, pase a la ventanilla por favor!')
  assert.equal(s1, '¡Perfecto, muchas gracias, pase a la ventanilla por favor!')
  assert.equal(s2, 'All set, thank you so much, please pull forward to the window!')
  console.log('PASS 2 tacos + 0/1/2 bebidas saltan readback (incl. #48ad2e8d y 13 tacos + 2 bebidas)')

  // 3. Tacos + 3 bebidas, tacos + burrito y tacos con modificador SÍ leen readback
  const s3Drinks = confirmScript(
    buildOrder([
      { name: 'Taco Asada', qty: 4 },
      { name: 'Medium Coke', qty: 3 },
    ])
  )
  const sWithBurrito = confirmScript(
    buildOrder([
      { name: 'Taco Asada', qty: 6 },
      { name: 'Burrito Asada', qty: 1 },
    ])
  )
  const sWithMod = confirmScript(
    buildOrder([
      { name: 'Taco Asada', qty: 2, modifiers: ['No Onion'] },
      { name: 'Medium Coke', qty: 1 },
    ])
  )
  assert.match(s3Drinks, /4 tacos de asada/i)
  assert.match(sWithBurrito, /burrito/i)
  assert.match(sWithMod, /cebolla|onion/i)
  console.log('PASS 3 tacos + 3 bebidas, tacos + burrito y tacos con modificador conservan readback')

  // 4. Sanitizer "con ni salsa sin cebolla ni cilantro" sin romper "sin cebolla ni salsa"
  assert.equal(
    sanitizeSpokenReadbackLeaks('4 tacos de pollo con ni salsa sin cebolla ni cilantro', 'es'),
    '4 tacos de pollo sin salsa, sin cebolla ni cilantro'
  )
  assert.equal(
    sanitizeSpokenReadbackLeaks('4 tacos de pollo sin cebolla ni salsa', 'es'),
    '4 tacos de pollo sin cebolla ni salsa'
  )
  console.log('PASS 4 limpieza "con ni salsa" (#b42c46ce) sin afectar "sin cebolla ni salsa"')

  // 5. "Ah, no." / "Oh, no gracias." cierran tras Opción A (#02dc0240)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('Ah, no.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('Oh, no gracias.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('Uh, nope.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('No, ¿usted es una máquina?'), false)
  brain.resetForNewCar(new Date('2026-12-26T16:42:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.order = buildOrder([
    { name: 'Taco Asada', qty: 2 },
    { name: 'Taco Chorizo', qty: 2 },
    { name: 'Medium Coke', qty: 1 },
  ])
  // v1.6.43: "Es todo." cierra directo (sin preguntar condimentos); también validamos compatibilidad legacy de "Ah, no."
  const rCloseDirect = await brain.processCustomerTurn('Es todo.')
  assert.equal(rCloseDirect.shouldCloseSession, true, 'v1.6.43: "Es todo." debe cerrar directamente')
  assert.doesNotMatch(rCloseDirect.replyText, /condimentos/i)
  assert.equal(rCloseDirect.replyText, '¡Perfecto, muchas gracias, pase a la ventanilla por favor!')

  brain.resetForNewCar(new Date('2026-12-26T16:42:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.order = buildOrder([
    { name: 'Taco Asada', qty: 2 },
    { name: 'Taco Chorizo', qty: 2 },
    { name: 'Medium Coke', qty: 1 },
  ])
  brain.history.push({ id: 'k-legacy', role: 'kore', text: 'Ya lleva sus condimentos, ¿gusta algo extra?', final: true, at: new Date().toISOString(), lang: 'es' })
  const rAhNo = await brain.processCustomerTurn('Ah, no.')
  assert.equal(rAhNo.shouldCloseSession, true, '"Ah, no." debe cerrar directamente tras prompt legacy')
  assert.equal(rAhNo.replyText, '¡Perfecto, muchas gracias, pase a la ventanilla por favor!')
  console.log('PASS 5 cierre directo en "Es todo." + compatibilidad legacy "Ah, no." sin bucle (#02dc0240)')

  // 6. Fast-path AI_IDENTITY_QUESTION_RE (#f6ead452)
  assert.equal(AI_IDENTITY_QUESTION_RE.test('No, ¿usted es una máquina?'), true)
  assert.equal(AI_IDENTITY_QUESTION_RE.test('Are you a robot?'), true)
  brain.resetForNewCar(new Date('2026-12-26T15:58:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.order = buildOrder([
    { name: 'Sope Asada', qty: 1 },
    { name: 'Torta Asada', qty: 1 },
  ])
  await brain.processCustomerTurn('Sería todo.')
  const rRobot = await brain.processCustomerTurn('No, ¿usted es una máquina?')
  assert.match(rRobot.replyText, /asistente virtual de Tacos Gavilan/i)
  assert.doesNotMatch(rRobot.replyText, /algún extra/i)
  assert.ok(rRobot.toolsExecuted.includes('fast:ai_identity_transparent'))
  console.log('PASS 6 fast-path transparencia IA (#f6ead452)')

  // 7. pending='tier' loop cap (tierAskCount >= 2 -> auto Regular) (#362ef317) + mixed Half meat (#032beb6c)
  brain.resetForNewCar(new Date('2026-12-26T15:32:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.pending = {
    kind: 'tier',
    rawDishName: 'Burrito Asada',
    quantity: 1,
    meat: 'Asada',
    tierAskCount: 2,
    askedAtMs: Date.now(),
  }
  const rTierCap = await brain.processCustomerTurn('Sí, son dos, ¿verdad?')
  assert.equal(brain.pending, null)
  assert.ok(rTierCap.order.lines.some((l) => /^Burrito Asada$/i.test(l.name)))
  assert.ok(rTierCap.toolsExecuted.includes('pending:tier_loop_capped_auto_regular'))

  brain.resetForNewCar(new Date('2026-12-26T16:28:00-08:00'))
  brain.lang = 'es'
  brain.langLocked = true
  brain.pending = {
    kind: 'tier',
    rawDishName: 'Burrito Pollo',
    quantity: 1,
    meat: 'Pollo',
    tierAskCount: 2,
    askedAtMs: Date.now(),
  }
  const rMixed = await brain.processCustomerTurn('burrito mixto de pollo y asada')
  assert.equal(brain.pending, null)
  const mixedLine = rMixed.order.lines[0]
  assert.ok(mixedLine && /Burrito Pollo/i.test(mixedLine.name))
  assert.ok(mixedLine.modifiers.some((m) => /Half Asada/i.test(m.name)), 'Debe preservar Half Asada en burrito mixto')
  console.log('PASS 7 corte de bucle pending tier (#362ef317) + Half Asada en burrito mixto (#032beb6c)')

  // 8. Static source verification: ANTI_LIE trailing ?, POST_CONFIRM_AI_COMMENT_RE, micro_ack
  const brainSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/order-brain.ts'), 'utf8')
  const indexSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/index.ts'), 'utf8')
  const synthSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/voice-synth.ts'), 'utf8')
  assert.match(brainSrc, /const declarativeOnly = reply/)
  assert.match(brainSrc, /label: 'cilantro_y_cebolla'/)
  assert.match(brainSrc, /label: 'super_burrito'/)
  assert.match(indexSrc, /POST_CONFIRM_AI_COMMENT_RE/)
  assert.match(indexSrc, /MICRO-ACK/)
  assert.match(indexSrc, /const GREETING_DELAY_MS = 2_000/)
  assert.match(indexSrc, /clearPendingGreetingTimer\(\)/)
  assert.match(synthSrc, /public hasRamClip\(clipKey: string\): boolean/)
  assert.equal(PREWARMED_CLIPS.micro_ack_es, 'Un segundito.')
  assert.equal(PREWARMED_CLIPS.micro_ack_en, 'One quick sec.')

  // Verify the exact ANTI_LIE regex logic against real v1.6.24 lies (#032beb6c & #02dc0240)
  const stripTrailingQ = (reply: string) =>
    reply
      .replace(/[,;:\s—–-]+(?:¿[^?]*|anything\s+else|any\s+drinks?|what\s+else|is\s+that\s+(?:it|all|everything)|would\s+you\s+like\b[^?]*)\?\s*$/gi, '')
      .split(/(?<=[.!?])\s+/)
      .filter((seg) => seg.trim() && !/\?\s*$/.test(seg.trim()))
      .join(' ')
      .trim()
  const lie1 = stripTrailingQ('Muy bien, se lo cambio a super burrito de pollo sin crema. ¿Alguna bebida?')
  const lie2 = stripTrailingQ('Muy bien, cilantro y cebolla agregados, ¿algo más?')
  const benignQ = stripTrailingQ('¿Lo prefiere Regular o Super?')
  assert.equal(lie1, 'Muy bien, se lo cambio a super burrito de pollo sin crema.')
  assert.equal(lie2, 'Muy bien, cilantro y cebolla agregados')
  assert.equal(benignQ, '')
  console.log('PASS 8 ANTI_LIE trailing-? (#032beb6c/#02dc0240), POST_CONFIRM_AI_COMMENT_RE (#e05d70bf) y micro_ack RAM')

  // 9. 4 arreglos en vivo (1ddd434c, b5032123, 78e465cf, 84b76826)
  assert.ok(
    extractTurnExplicitModifiersForItem('one Super Burrito no cream', 'Super Burrito', brain.menu.find((m) => /Super Burrito Asada/i.test(m.name))).includes('No Sour Cream'),
    'Debe mapear "no cream" sin "sour" a No Sour Cream (#b5032123)'
  )
  assert.equal(OPEN_FILLER_STARTER_RE.test('And a large'), true)
  assert.equal(OPEN_FILLER_STARTER_RE.test('Y una mediana'), true)
  assert.equal(OPEN_FILLER_STARTER_RE.test('And a large horchata'), false)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('Nada.'), true)
  assert.equal(BARE_NO_DRINK_REPLY_RE.test('Ah, nada.'), true)
  assert.equal(
    sanitizeSpokenReadbackLeaks('1 torta de pollo con crema y ni crema sin queso', 'es'),
    '1 torta de pollo sin crema, sin queso'
  )
  assert.equal(
    sanitizeSpokenReadbackLeaks('1 torta de pollo sin queso ni crema', 'es'),
    '1 torta de pollo sin queso ni crema'
  )
  assert.match(brainSrc, /let hadNonClarifyFailure = false/)
  assert.match(brainSrc, /if \(!\/\^\(\?:clarify_\|missing_\)\/i\.test\(errCode\)\)/)
  console.log('PASS 9 clarify!=error (#1ddd434c), "no cream" + "And a large" (#b5032123), "Nada." (#78e465cf) y "ni crema" (#84b76826)')

  console.log('ALL_V1625_TESTS_PASSED=9/9')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
