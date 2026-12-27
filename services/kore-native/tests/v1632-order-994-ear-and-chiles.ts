/**
 * @module services/kore-native/tests/v1632-order-994-ear-and-chiles
 * @description Regresión `TEG-KoreNative v1.6.32` — Auditoría Forense Orden `#994`:
 *   1. Versión `1.6.32` + velocidad `1.16x`.
 *   2. `shouldRescueUnderTranscribedStub`: dispara en `"chiles"` / `"y cebolla"` cuando hubo `>= 40` bloques
 *      (`>= 1.6 s`) de voz activa, y NO dispara en turnos cortos normales (`< 40` bloques), frases completas
 *      (`>= 3` palabras) ni cierres (`"Es todo"`, `"No, gracias."`).
 *   3. `normalizeAsrOrderPhrases`: colapsa `"tacos de pollo cuatro tacos de pollo"` -> `"cuatro tacos de pollo"`.
 *   4. Replay real contra catálogo de sucursal `#6 LA Central` (`KoreOrderBrain`):
 *      - `"tacos de pollo cuatro tacos de pollo"` -> `0 ms` fast-path (`4x Taco Pollo`)!
 *      - `"chiles"` -> `0 ms` fast-path `"¿Chiles asados con cebolla o en vinagre?"` (JAMÁS `"en su platillo"`, sin tocar tacos).
 *      - `"chile asado, por favor. Es todo."` -> agrega `Cebolla Asada (Cortesía)` y cierra orden en `0 ms`!
 *      - `"chile serrano"` -> agrega `Cebolla Asada (Cortesía)` en `0 ms`!
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { normalizeAsrOrderPhrases } from '../engine/asr-normalizer'
import { KoreOrderBrain } from '../engine/order-brain'
import { shouldRescueUnderTranscribedStub } from '../engine/transcriber'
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
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:3[2-9]|[4-9]\d)$/)
  assert.equal(DEFAULT_KORE_SPEECH_RATE, 1.16)
  console.log('PASS 1 versión 1.6.32 + velocidad 1.16x')

  // 2. Rescate de sub-transcripción (#994 Turno 3: 4+ s de voz -> "chiles")
  assert.equal(shouldRescueUnderTranscribedStub('chiles', 85), true)
  assert.equal(shouldRescueUnderTranscribedStub('y cebolla', 55), true)
  assert.equal(shouldRescueUnderTranscribedStub('chiles', 15), false, 'Short normal turn must NOT trigger rescue')
  assert.equal(shouldRescueUnderTranscribedStub('cuatro tacos de pollo', 60), false, 'Full 4-word turn must NOT trigger rescue')
  assert.equal(shouldRescueUnderTranscribedStub('Es todo.', 45), false, 'Closing phrase must NOT trigger rescue')
  assert.equal(shouldRescueUnderTranscribedStub('No, gracias.', 45), false, 'Decline phrase must NOT trigger rescue')
  console.log('PASS 2 shouldRescueUnderTranscribedStub calibrado (0 ms en turnos normales, rescate en stubs largos)')

  // 3. Colapso de repetición en #994
  assert.equal(
    normalizeAsrOrderPhrases('tacos de pollo cuatro tacos de pollo'),
    'cuatro tacos de pollo'
  )
  console.log('PASS 3 normalizeAsrOrderPhrases colapsa "tacos de pollo cuatro tacos de pollo"')

  // 4. Replay real contra catálogo de sucursal #6 LA Central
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

  // 4a. "tacos de pollo cuatro tacos de pollo" -> 0 ms fast-path 4x Taco Pollo
  brain.resetForNewCar()
  const t1 = await brain.processCustomerTurn('tacos de pollo cuatro tacos de pollo')
  assert.equal(t1.usedFastPath, true, `Expected 0ms fast-path for #994 tacos: ${JSON.stringify(t1)}`)
  assert.equal(brain.order.lines.length, 1)
  assert.equal(brain.order.lines[0].name, 'Taco Pollo')
  assert.equal(brain.order.lines[0].quantity, 4)
  console.log(`PASS 4a #994 "tacos de pollo cuatro tacos de pollo" -> 0 ms fast-path (${brain.order.lines[0].quantity}x ${brain.order.lines[0].name})`)

  // 4b. "chiles" -> 0 ms fast-path "¿Chiles asados con cebolla o en vinagre?", JAMÁS "en su platillo"
  const t2 = await brain.processCustomerTurn('chiles')
  assert.equal(t2.usedFastPath, true, `Expected 0ms fast-path for bare "chiles": ${JSON.stringify(t2)}`)
  assert.ok(!/platillo/i.test(t2.replyText), `Must NEVER ask "en su platillo" for chiles: ${t2.replyText}`)
  assert.match(t2.replyText, /asados.*vinagre/i)
  assert.equal(brain.order.lines[0].modifiers.length, 0, 'Must NOT mutate tacos line for bare chiles')
  console.log(`PASS 4b #994 "chiles" -> 0 ms sin "en su platillo" ("${t2.replyText}")`)

  // 4c. "chile asado, por favor. Es todo." -> Cebolla Asada (Cortesía) + cierre en 0 ms
  const t3 = await brain.processCustomerTurn('chile asado, por favor. Es todo.')
  assert.equal(t3.usedFastPath, true, `Expected 0ms fast-path for "chile asado, por favor. Es todo.": ${JSON.stringify(t3)}`)
  assert.ok(
    brain.order.lines.some((l) => /cebolla\s+asada/i.test(l.name)),
    `Expected Cebolla Asada in cart: ${JSON.stringify(brain.order.lines.map((l) => l.name))}`
  )
  assert.equal(t3.shouldCloseSession, true)
  console.log('PASS 4c #994 "chile asado, por favor. Es todo." -> Cebolla Asada (Cortesía) + cierre 0 ms')

  // 4d. "chile serrano" -> Cebolla Asada (Cortesía) en 0 ms
  brain.resetForNewCar()
  await brain.processCustomerTurn('Cuatro tacos de pollo.')
  const t4 = await brain.processCustomerTurn('chile serrano')
  assert.equal(t4.usedFastPath, true)
  assert.ok(brain.order.lines.some((l) => /cebolla\s+asada/i.test(l.name)))
  console.log('PASS 4d #994 "chile serrano" -> Cebolla Asada (Cortesía) 0 ms')

  console.log('\nALL v1.6.32 TESTS PASSED (5/5)')
}

main().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
