/**
 * @module v1629-agility-voice-and-fixes
 * @description Regresión `TEG-KoreNative v1.6.29`: agilidad (endpointing `650/950/1450/1550 ms`), voz natural `1.00x`,
 *   preguntas de ingredientes `0 ms` (`#57372bcc`), candado anti-cierre en preguntas (`"¿No le están poniendo qué, perdón?"`),
 *   `spanishFraming` ampliado, cola `queuedDrink` (`#f3e64ac4` `"burrito y una jamaica"`) y tope `qty` en exclusiones `$0.00`
 *   de `update_item` (`#bca34d41`).
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { applyKoreTool, createKoreOrderState } from '../../../lib/drive-thru-kore-order'
import { CUSTOMER_QUESTION_RE, DONE_PHRASE_RE } from '../engine/asr-normalizer'
import { KoreOrderBrain } from '../engine/order-brain'
import { computeAdaptiveSilenceFlushMs } from '../engine/transcriber'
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
  // 1. Versión y velocidad elegida por Carlos (1.16x + estilo cálido)
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(29|[3-9]\d)$/)
  assert.equal(DEFAULT_KORE_SPEECH_RATE, 1.16)
  console.log('PASS 1 versión >= 1.6.29 + velocidad 1.16x')

  // 2. Endpointing adaptativo de 4 niveles
  assert.equal(computeAdaptiveSilenceFlushMs('Es todo'), 650)
  assert.equal(computeAdaptiveSilenceFlushMs('mediana'), 650)
  assert.equal(computeAdaptiveSilenceFlushMs('three tacos asada'), 950)
  assert.equal(computeAdaptiveSilenceFlushMs('torta de pollo sin chile'), 950)
  assert.equal(computeAdaptiveSilenceFlushMs('large jamaica water'), 950)
  assert.equal(computeAdaptiveSilenceFlushMs('I think maybe'), 1450)
  assert.equal(computeAdaptiveSilenceFlushMs('I will get the mulita or the'), 1550)
  assert.equal(computeAdaptiveSilenceFlushMs('una torta de'), 1550)
  console.log('PASS 2 endpointing adaptativo (650/950/1450/1550 ms)')

  // 3. Pregunta de ingredientes y anti-cierre en preguntas (#57372bcc)
  assert.equal(CUSTOMER_QUESTION_RE.test('What does it have in it?'), true)
  assert.equal(CUSTOMER_QUESTION_RE.test('¿No le están poniendo qué, perdón?'), true)
  assert.equal(DONE_PHRASE_RE.test('¿No le están poniendo qué, perdón?'), false)
  assert.equal(DONE_PHRASE_RE.test('Es todo, ¿cuánto sería?'), true)
  console.log('PASS 3 regex de preguntas y guardia anti-cierre')

  // Cargar menú real #6 LA Central UNA sola vez (protección ci_small)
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
  const menu = brain.menu

  // 4. Cap de exclusiones $0.00 en update_item (#bca34d41: 1x Torta Asada nunca debe tener quantity: 2 en No Cheese/No Guacamole)
  let order = createKoreOrderState()
  const addTorta = applyKoreTool(order, menu, 'add_item', { item_name: 'Torta Asada', quantity: 1 })
  assert.equal(addTorta.result.ok, true)
  order = addTorta.state
  const tortaId = order.lines[0].lineId
  const u1 = applyKoreTool(order, menu, 'update_item', {
    line_id: tortaId,
    add_modifiers: ['No Cheese', 'No Guacamole', 'Sin Salsa', 'No Onion'],
  })
  assert.equal(u1.result.ok, true)
  order = u1.state
  const u2 = applyKoreTool(order, menu, 'update_item', {
    line_id: tortaId,
    add_modifiers: ['No Cheese', 'No Guacamole', 'Sin Salsa', 'No Onion', 'No Cilantro'],
  })
  assert.equal(u2.result.ok, true)
  order = u2.state
  for (const mod of order.lines[0].modifiers) {
    assert.equal(mod.quantity, 1, `Expected qty=1 for ${mod.name} on 1x Torta Asada, got ${mod.quantity}`)
  }
  console.log('PASS 4 exclusiones $0.00 capadas a quantity=1 en 1x Torta Asada (#bca34d41)')

  // 5. FAST-PATH #1e5 ingredientes 0 ms (#57372bcc)
  brain.resetForNewCar(new Date('2026-12-26T22:00:00Z'))
  brain.lang = 'en'
  brain.langLocked = true
  const addQ = applyKoreTool(brain.order, menu, 'add_item', { item_name: 'Quesadilla Asada', quantity: 1 })
  assert.equal(addQ.result.ok, true)
  brain.order = addQ.state
  const ingTurn = await brain.processCustomerTurn('What does it have in it?', 'en')
  assert.equal(ingTurn.usedFastPath, true)
  assert.match(ingTurn.replyText, /Monterey Jack/i)
  assert.equal(ingTurn.shouldCloseSession, false)
  assert.equal(/outside noise|missed that/i.test(ingTurn.replyText), false)
  console.log('PASS 5 fast-path 0 ms ingredientes de quesadilla (#57372bcc)')

  // 6. spanishFraming cambia limpio a español en preguntas largas (#57372bcc)
  brain.resetForNewCar(new Date('2026-12-26T22:00:00Z'))
  brain.lang = 'en'
  brain.langLocked = true
  ;(brain as unknown as { updateLanguageLock: (t: string, h?: 'es' | 'en') => void }).updateLanguageLock(
    'Correcto. Una pregunta, ¿la torta la pueden partir por mitad, por favor?',
    'es'
  )
  assert.equal(brain.lang, 'es')
  console.log('PASS 6 spanishFraming cambia a español en pregunta larga (#57372bcc)')

  // 7. queuedDrink retiene Jamaica durante pending='tier' y pregunta mediana/grande (#f3e64ac4)
  brain.resetForNewCar(new Date('2026-12-26T22:00:00Z'))
  brain.lang = 'es'
  brain.history.push({ id: 'c1', role: 'customer', text: 'un burrito de Gavilán y una jamaica', final: true, at: new Date().toISOString(), lang: 'es' })
  brain.pending = { kind: 'tier', rawDishName: 'Burrito Asada', quantity: 1, meat: 'Asada', askedAtMs: Date.now() }
  ;(brain as unknown as { finishTurn: (...args: unknown[]) => unknown }).finishTurn(
    '¿Lo prefiere Regular o Super?',
    [],
    false,
    undefined,
    true,
    Date.now(),
    false,
    false
  )
  const t2 = await brain.processCustomerTurn('regular', 'es')
  assert.equal(brain.pending?.kind, 'drink_size')
  assert.equal(brain.pending?.rawDishName, 'Jamaica')
  assert.match(t2.replyText, /mediana o grande/i)
  const t3 = await brain.processCustomerTurn('mediana', 'es')
  assert.equal(t3.usedFastPath, true)
  assert.equal(brain.order.lines.some((l) => /Medium Jamaica/i.test(l.name)), true)
  console.log('PASS 7 queuedDrink retiene Jamaica y resuelve Medium Jamaica en 0 ms (#f3e64ac4)')

  console.log('\nALL v1.6.29 TESTS PASSED (7/7)')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
