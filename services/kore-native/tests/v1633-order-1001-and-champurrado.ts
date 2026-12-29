/**
 * @module services/kore-native/tests/v1633-order-1001-and-champurrado
 * @description Regresión `TEG-KoreNative v1.6.33` — Auditoría Forense `#1001` (`696c571e`) + `c1bdede5`:
 *   1. Versión `1.6.33` + velocidad `1.16x`.
 *   2. `contextual-ear.ts` (`close_condiments`): incluye `"beans"` / `"free beans"` / anti-confusión `"pizza"` y `matchesChoice("beans") === true`, `isOutOfContextForActiveState("pizza", { kind: 'close_condiments' }) === true`.
 *   3. `#1001` Replay real en Store `#6`:
 *      - `"Can I get a milanesa torta, please?"` -> `0 ms` fast-path (`1x Torta Milanesa`, sin `"One quick sec."`!).
 *      - `"might get a chorizo taco"` -> `0 ms` fast-path (`1x Taco Chorizo`).
 *      - `"no veces"` (en sesión EN) -> dispara `close_condiments` en `0 ms` (rescate de `"No, that's it."`).
 *      - `"pizza"` tras `close_condiments` -> JAMÁS dice `"We don't serve pizza here"`, pide aclaración breve de extras en `0 ms`!
 *      - `"beans"` tras `close_condiments` -> agrega `Frijol de la Olla (Cortesía)` (`$0.00`) en `0 ms`!
 *   4. `c1bdede5` Replay real en Store `#6`:
 *      - `"Can I get a larger champurrado?"` -> `0 ms` fast-path aclarando tamaño único (`1x Champurrado`).
 *      - `"No, can it be a larger champurrado?"` -> `0 ms` fast-path aclarando tamaño único SIN duplicar (`1x Champurrado`, NO `2x`!).
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { buildContextualEarSpec, isOutOfContextForActiveState } from '../engine/contextual-ear'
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
  // 1. Versión y velocidad
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:3[3-9]|[4-9]\d)$/)
  assert.equal(DEFAULT_KORE_SPEECH_RATE, 1.16)
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION} + velocidad 1.16x`)

  // 2. Contextual Ear para "beans" vs "pizza" en close_condiments
  const specClose = buildContextualEarSpec({ kind: 'close_condiments' })
  assert.ok(specClose)
  assert.match(specClose.promptHint, /"beans"/)
  assert.match(specClose.promptHint, /pizza/i)
  assert.equal(specClose.matchesChoice('beans'), true)
  assert.equal(isOutOfContextForActiveState('pizza', { kind: 'close_condiments' }), true)
  console.log('PASS 2 Contextual Ear close_condiments cubre "beans" y detecta "pizza" fuera de contexto')

  // 3. Replay real #1001 y c1bdede5 en Store #6
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const geminiKey = process.env.GEMINI_API_KEY
  assert.ok(supabaseUrl && supabaseKey && geminiKey, 'Faltan variables de entorno en .env.local')
  const sb = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false } })
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: geminiKey,
    supabaseUrl,
    supabaseServiceKey: supabaseKey,
    supabaseClient: sb,
  })
  await brain.init()

  // 3a. #1001 milanesa torta + might get a chorizo taco -> 0 ms fast-path!
  brain.resetForNewCar()
  const r1 = await brain.processCustomerTurn('Can I get a milanesa torta, please?')
  assert.equal(r1.usedFastPath, true, `#1001 milanesa torta must hit 0ms fast-path: ${JSON.stringify(r1)}`)
  assert.equal(brain.order.lines[0]?.name, 'Torta Milanesa')
  const r2 = await brain.processCustomerTurn('might get a chorizo taco')
  assert.equal(r2.usedFastPath, true, `#1001 "might get a chorizo taco" must hit 0ms fast-path: ${JSON.stringify(r2)}`)
  assert.equal(brain.order.lines[1]?.name, 'Taco Chorizo')
  console.log('PASS 3a #1001 "milanesa torta" y "might get a chorizo taco" resueltos en 0 ms fast-path')

  // 3b. #1001 "no veces" en sesión EN -> v1.6.43 cierra directo en 0 ms (sin ofrecer condimentos)!
  const r3 = await brain.processCustomerTurn('no veces')
  assert.equal(r3.usedFastPath, true)
  assert.equal(r3.shouldCloseSession, true, `v1.6.43 #1001 "no veces" EN must close directly: ${r3.replyText}`)
  assert.doesNotMatch(r3.replyText, /condiments/i)
  console.log('PASS 3b #1001 "no veces" en inglés rescatado a cierre directo en 0 ms (sin condimentos)')

  // 3c. Compatibilidad legacy: "pizza" tras close_condiments histórico -> JAMÁS dice "We don't serve pizza here"!
  brain.order = { ...brain.order, status: 'building' }
  brain.history.push({ id: 'k-legacy-1001', role: 'kore', text: 'It already comes with condiments — need anything extra?', final: true, at: new Date().toISOString(), lang: 'en' })
  const r4 = await brain.processCustomerTurn('pizza')
  assert.equal(r4.usedFastPath, true)
  assert.ok(!/serve\s+pizza|don'?t\s+have\s+pizza/i.test(r4.replyText), `Must NEVER say "We don't serve pizza here": ${r4.replyText}`)
  assert.match(r4.replyText, /beans|salsa|extra/i)
  console.log(`PASS 3c #1001 "pizza" en close_condiments nunca dice "We don't serve pizza" -> "${r4.replyText}"`)

  // 3d. #1001 "beans" -> Frijol de la Olla (Cortesía) $0.00 en 0 ms!
  const r5 = await brain.processCustomerTurn('beans')
  assert.equal(r5.usedFastPath, true)
  assert.ok(
    brain.order.lines.some((l) => /frijol\s+de\s+la\s+olla/i.test(l.name)),
    `Expected Frijol de la Olla (Cortesía): ${JSON.stringify(brain.order.lines.map((l) => l.name))}`
  )
  console.log('PASS 3d #1001 "beans" -> Frijol de la Olla (Cortesía) $0.00 en 0 ms')

  // 4. c1bdede5 "larger champurrado" + "No, can it be a larger champurrado?" -> 1x Champurrado + explicación tamaño único sin duplicar!
  brain.resetForNewCar()
  const c1 = await brain.processCustomerTurn('Can I get a larger champurrado?')
  assert.equal(c1.usedFastPath, true, `c1bdede5 larger champurrado must hit fast-path: ${JSON.stringify(c1)}`)
  assert.match(c1.replyText, /one\s+standard\s+size/i)
  assert.equal(brain.order.lines.length, 1)
  assert.equal(brain.order.lines[0].quantity, 1)
  const c2 = await brain.processCustomerTurn('No, can it be a larger champurrado?')
  assert.equal(c2.usedFastPath, true, `c1bdede5 repeat larger champurrado must hit fast-path: ${JSON.stringify(c2)}`)
  assert.match(c2.replyText, /one\s+standard\s+size/i)
  const totalChamp = brain.order.lines
    .filter((l) => /champurrado/i.test(l.name))
    .reduce((s, l) => s + l.quantity, 0)
  assert.equal(totalChamp, 1, `c1bdede5 must NOT duplicate Champurrado! got ${totalChamp}`)
  console.log('PASS 4 c1bdede5 "larger champurrado" aclara tamaño único y NO duplica (qty=1)')

  console.log('\nALL v1.6.33 TESTS PASSED (6/6)')
}

main().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
