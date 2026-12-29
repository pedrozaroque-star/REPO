/**
 * @module services/kore-native/tests/v1641-spanish-gender-agreement
 * @description Verifica concordancia estricta de género y número en español para quesadilla(s),
 *   mulita(s), torta(s), órdenes y bebidas en `drive-thru-kore-order`, `spoken-formatter`,
 *   `voice-synth`, `fast-paths`, `pending-resolver`, `order-brain` e `index.ts`.
 *
 * @businessRules
 * - En español, `quesadilla`, `mulita`, `torta`, `Horchata`, `Jamaica`, `Coca`, `Sprite`, `Fanta`,
 *   `limonada`, `soda`, `orden`, `caja`, `botella` y `bebida` son femeninos (`una`, `la/las`, `mediana/s`,
 *   `partida/s`). `agua` en singular lleva artículo `un` + adjetivo femenino (`un agua de piña mediana`).
 * - `matchPrewarmedClipKey` jamás debe cruzar `la`↔`lo` ni `las`↔`los` ni `mediana`↔`mediano`.
 *
 * @dataFlow
 * - Pruebas puras + simulación en solo lectura contra catálogo vivo `#6 LA Central` en Supabase.
 */

import '../engine/env'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import { createClient } from '@supabase/supabase-js'
import {
  formatKoreSpokenLineReadback,
  formatKoreSpokenOrderReadback,
  type KoreOrderLine,
  type KoreOrderState,
} from '../../../lib/drive-thru-kore-order'
import { KoreOrderBrain } from '../engine/order-brain'
import {
  formatDrinkSizeQuestion,
  formatRegularOrSuperQuestion,
  matchPrewarmedClipKey,
  pickDrinkSizeClipKey,
  pickTierClipKey,
  sanitizeKoreSpokenReply,
} from '../engine/spoken-formatter'
import { PREWARMED_CLIPS } from '../engine/voice-synth'

dns.setDefaultResultOrder('ipv4first')

function makeLine(name: string, quantity = 1, modifiers: Array<{ name: string; groupName?: string; quantity?: number }> = [], notes = ''): KoreOrderLine {
  return {
    lineId: 'L1',
    itemGuid: `guid:${name}`,
    name,
    quantity,
    unitPrice: 5,
    basePrice: 5,
    lineTotal: 5 * quantity,
    notes,
    modifiers: modifiers.map((m, i) => ({
      guid: `m${i}`,
      name: m.name,
      groupName: m.groupName || 'Modifiers',
      groupGuid: 'g1',
      price: 0,
      quantity: m.quantity || 1,
    })),
  }
}

function makeOrder(lines: KoreOrderLine[]): KoreOrderState {
  return { status: 'open', sessionKind: 'customer_order', lines }
}

async function main() {
  // PASS 1 — Exact clipKey routing (zero la/lo cross-contamination!)
  const clipCases: Array<{ text: string; key: string }> = [
    { text: '¿Lo prefiere Regular o Super?', key: 'ask_tier_es' },
    { text: '¿La prefiere Regular o Super?', key: 'ask_tier_f_es' },
    { text: '¿Los prefiere Regular o Super?', key: 'ask_tier_plural_es' },
    { text: '¿Las prefiere Regular o Super?', key: 'ask_tier_plural_f_es' },
    { text: 'Would you like that Regular or Super?', key: 'ask_tier_en' },
    { text: 'Would you like those Regular or Super?', key: 'ask_tier_plural_en' },
    { text: '¿La prefiere mediana o grande?', key: 'ask_size_es' },
    { text: '¿Lo prefiere mediano o grande?', key: 'ask_size_m_es' },
    { text: '¿Las prefiere medianas o grandes?', key: 'ask_size_plural_f_es' },
    { text: '¿Los prefiere medianos o grandes?', key: 'ask_size_plural_m_es' },
    { text: 'Medium or Large?', key: 'ask_size_en' },
    { text: 'Medium or large for those?', key: 'ask_size_plural_en' },
  ]
  for (const c of clipCases) {
    const matched = matchPrewarmedClipKey(c.text)
    assert.equal(matched, c.key, `"${c.text}" must map to ${c.key}, got ${matched}`)
    assert.equal(PREWARMED_CLIPS[c.key], c.text, `PREWARMED_CLIPS[${c.key}] must match exact text "${c.text}"`)
  }
  assert.equal(pickTierClipKey('Quesadilla Asada', 1, 'es'), 'ask_tier_f_es')
  assert.equal(pickTierClipKey('Quesadilla Asada', 2, 'es'), 'ask_tier_plural_f_es')
  assert.equal(pickTierClipKey('Mulita Pastor', 1, 'es'), 'ask_tier_f_es')
  assert.equal(pickTierClipKey('Mulita Pastor', 3, 'es'), 'ask_tier_plural_f_es')
  assert.equal(pickTierClipKey('Burrito Asada', 1, 'es'), 'ask_tier_es')
  assert.equal(pickTierClipKey('Burrito Asada', 2, 'es'), 'ask_tier_plural_es')
  assert.equal(pickDrinkSizeClipKey('Horchata', 1, 'es'), 'ask_size_es')
  assert.equal(pickDrinkSizeClipKey('Horchata', 2, 'es'), 'ask_size_plural_f_es')
  assert.equal(pickDrinkSizeClipKey('Jamaica', 1, 'es'), 'ask_size_es')
  assert.equal(pickDrinkSizeClipKey('Tamarindo', 1, 'es'), 'ask_size_m_es')
  assert.equal(pickDrinkSizeClipKey('Tamarindo', 4, 'es'), 'ask_size_plural_m_es')
  assert.equal(formatDrinkSizeQuestion('Sprite', 1, 'es'), '¿La prefiere mediana o grande?')
  assert.equal(formatRegularOrSuperQuestion('Quesadilla Asada', 1, 'es'), '¿La prefiere Regular o Super?')
  assert.equal(formatRegularOrSuperQuestion('Mulita Asada', 2, 'es'), '¿Las prefiere Regular o Super?')
  console.log('PASS 1 — matchPrewarmedClipKey + PREWARMED_CLIPS exact gender/number alignment')

  // PASS 2 — Prewarmed acks never say "1 <feminine>"
  for (const k of [
    'ack_1_torta_asada_es',
    'ack_1_torta_pollo_es',
    'ack_1_horch_med_es',
    'ack_1_horch_lg_es',
    'ack_1_mul_asada_es',
    'ack_1_ques_asada_es',
  ]) {
    assert.ok(!/\b1\s+/.test(PREWARMED_CLIPS[k]), `${k} still has numeric "1 ": ${PREWARMED_CLIPS[k]}`)
    assert.ok(/\buna\s+/i.test(PREWARMED_CLIPS[k]), `${k} must use "una ": ${PREWARMED_CLIPS[k]}`)
  }
  console.log('PASS 2 — PREWARMED_CLIPS feminine acks use "una"')

  // PASS 3 — Spoken readback formatter (singular/plural quesadilla, mulita, torta, drinks, sides, prep modifiers)
  assert.equal(formatKoreSpokenLineReadback(makeLine('Quesadilla Asada', 1), 'es'), 'una quesadilla regular de asada')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Quesadilla Asada', 2), 'es'), '2 quesadillas regulares de asada')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Super Quesadilla Pollo', 1), 'es'), 'una super quesadilla de pollo')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Quesadilla Queso', 1), 'es'), 'una quesadilla de queso')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Mulita Pastor', 1), 'es'), 'una mulita regular al pastor')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Mulita Pastor', 2), 'es'), '2 mulitas regulares al pastor')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Super Mulita Asada', 1), 'es'), 'una super mulita de asada')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Torta Asada', 1), 'es'), 'una torta de asada')
  assert.equal(
    formatKoreSpokenLineReadback(makeLine('Quesadilla Asada', 1, [{ name: 'Partido en dos' }]), 'es'),
    'una quesadilla regular de asada partida en dos'
  )
  assert.equal(
    formatKoreSpokenLineReadback(makeLine('Mulita Asada', 2, [{ name: 'Partido en dos' }]), 'es'),
    '2 mulitas regulares de asada partidas en dos'
  )
  assert.equal(
    formatKoreSpokenLineReadback(makeLine('Burrito Asada', 1, [{ name: 'Partido en dos' }]), 'es'),
    '1 burrito regular de asada partido en dos'
  )
  assert.equal(
    formatKoreSpokenLineReadback(makeLine('Quesadilla Asada', 1, [{ name: 'Half Pastor', groupName: 'Half Meat' }]), 'es'),
    'una quesadilla regular mitad asada y mitad pastor'
  )
  assert.equal(formatKoreSpokenLineReadback(makeLine('Medium Horchata', 1), 'es'), 'una Horchata mediana')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Medium Horchata', 2), 'es'), '2 Horchata medianas')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Large Jamaica', 1), 'es'), 'una Jamaica grande')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Medium Coke', 1), 'es'), 'una Coca mediana')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Medium Sprite', 1), 'es'), 'una Sprite mediana')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Large Fanta', 1), 'es'), 'una Fanta grande')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Medium Piña', 1), 'es'), 'un agua de piña mediana')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Medium Piña', 2), 'es'), '2 aguas de piña medianas')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Medium Tamarindo', 1), 'es'), '1 Tamarindo mediano')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Bottled Water', 1), 'es'), 'un agua embotellada')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Beans', 1), 'es'), 'una orden de frijoles')
  // English stays untouched
  assert.equal(formatKoreSpokenLineReadback(makeLine('Quesadilla Asada', 1), 'en'), '1 regular asada quesadilla')
  assert.equal(formatKoreSpokenLineReadback(makeLine('Medium Horchata', 1), 'en'), '1 medium Horchata')
  console.log('PASS 3 — formatKoreSpokenLineReadback exact ES/EN grammar')

  // PASS 4 — Full order readback + pre-TTS sanitizer safety net
  assert.equal(
    formatKoreSpokenOrderReadback(makeOrder([makeLine('Quesadilla Asada', 1), makeLine('Medium Horchata', 1)]), { lang: 'es', includeTotal: false }).itemsReadback,
    'una quesadilla regular de asada; y una Horchata mediana'
  )
  assert.equal(sanitizeKoreSpokenReply('Claro, 1 quesadilla regular de pollo.', 'es'), 'Claro, una quesadilla regular de pollo.')
  assert.equal(sanitizeKoreSpokenReply('Anotado, un Horchata mediana.', 'es'), 'Anotado, una Horchata mediana.')
  assert.equal(sanitizeKoreSpokenReply('Anotado, 1 Sprite mediana.', 'es'), 'Anotado, una Sprite mediana.')
  assert.equal(sanitizeKoreSpokenReply('Con gusto, 1 orden de frijoles.', 'es'), 'Con gusto, una orden de frijoles.')
  assert.equal(sanitizeKoreSpokenReply('Perfecto, 1 agua embotellada.', 'es'), 'Perfecto, un agua embotellada.')
  assert.equal(sanitizeKoreSpokenReply('Muy bien, 1 taco de asada.', 'es'), 'Muy bien, 1 taco de asada.')
  assert.equal(sanitizeKoreSpokenReply('Muy bien, 1 burrito regular de asada.', 'es'), 'Muy bien, 1 burrito regular de asada.')
  assert.equal(sanitizeKoreSpokenReply('Muy bien, 1 Tamarindo mediano.', 'es'), 'Muy bien, 1 Tamarindo mediano.')
  console.log('PASS 4 — sanitizeKoreSpokenReply ES gender safety net')

  // PASS 5 — Live #6 LA Central KoreOrderBrain fast-path simulation (read-only)
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || ''
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  const geminiKey = process.env.GEMINI_API_KEY || (process.env.GEMINI_API_KEYS || '').split(',')[0].trim()
  assert.ok(supabaseUrl && supabaseKey && geminiKey, 'Faltan variables de entorno en .env.local')
  const sb = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: geminiKey,
    supabaseUrl,
    supabaseServiceKey: supabaseKey,
    supabaseClient: sb,
  })
  await brain.init()

  brain.resetForNewCar()
  const rQ1 = await brain.processCustomerTurn('una quesadilla de asada')
  assert.equal(rQ1.replyText, '¿Su quesadilla de asada la prefiere Regular o Super?', `Q1 reply: ${rQ1.replyText}`)
  assert.equal(rQ1.clipKey, undefined, `Q1 clipKey must be cleared when named_pending_tier_dish rewrites reply, got ${rQ1.clipKey}`)
  const rQ2 = await brain.processCustomerTurn('regular')
  assert.ok(/una quesadilla regular de asada/i.test(rQ2.replyText), `Q2 reply: ${rQ2.replyText}`)

  brain.resetForNewCar()
  const rM1 = await brain.processCustomerTurn('dos mulitas de pastor')
  assert.equal(rM1.replyText, '¿Sus mulitas de pastor las prefiere Regular o Super?', `M1 reply: ${rM1.replyText}`)
  assert.equal(rM1.clipKey, undefined, `M1 clipKey must be cleared when named_pending_tier_dish rewrites reply, got ${rM1.clipKey}`)
  const rM2 = await brain.processCustomerTurn('regular')
  assert.ok(/2 mulitas regulares al pastor/i.test(rM2.replyText), `M2 reply: ${rM2.replyText}`)

  brain.resetForNewCar()
  const rH1 = await brain.processCustomerTurn('una horchata')
  assert.equal(rH1.replyText, '¿La prefiere mediana o grande?', `H1 reply: ${rH1.replyText}`)
  assert.equal(rH1.clipKey, 'ask_size_es', `H1 clipKey: ${rH1.clipKey}`)
  const rH2 = await brain.processCustomerTurn('mediana')
  assert.ok(/una horchata mediana/i.test(rH2.replyText), `H2 reply: ${rH2.replyText}`)

  brain.resetForNewCar()
  const rT1 = await brain.processCustomerTurn('un tamarindo')
  assert.equal(rT1.replyText, '¿Lo prefiere mediano o grande?', `T1 reply: ${rT1.replyText}`)
  assert.equal(rT1.clipKey, 'ask_size_m_es', `T1 clipKey: ${rT1.clipKey}`)

  brain.resetForNewCar()
  const rH3 = await brain.processCustomerTurn('dos jamaicas')
  assert.equal(rH3.replyText, '¿Las prefiere medianas o grandes?', `H3 reply: ${rH3.replyText}`)
  assert.equal(rH3.clipKey, 'ask_size_plural_f_es', `H3 clipKey: ${rH3.clipKey}`)

  brain.resetForNewCar()
  const rS1 = await brain.processCustomerTurn('una sprite')
  assert.equal(rS1.replyText, '¿La prefiere mediana o grande?', `S1 reply: ${rS1.replyText}`)
  assert.equal(rS1.clipKey, 'ask_size_es', `S1 clipKey: ${rS1.clipKey}`)
  const rS2 = await brain.processCustomerTurn('mediana')
  assert.ok(/una sprite mediana/i.test(rS2.replyText), `S2 reply: ${rS2.replyText}`)

  console.log('PASS 5 — Live #6 LA Central KoreOrderBrain fast-paths (quesadilla, mulitas, horchata, tamarindo, jamaicas, sprite)')
  console.log('ALL v1641-spanish-gender-agreement CHECKS PASSED (5/5)')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
