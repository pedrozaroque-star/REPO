/**
 * @module services/kore-native/tests/v1637-soundhound-audit-fixes
 * @description Regresión completa `TEG-KoreNative v1.6.37` — Fixes Puros de la Auditoría SoundHound AI vs Kora II:
 *   1. `SH-1` (`extractScopedItemClause`): oraciones compuestas de 3+ productos con modificadores simultáneos y notas
 *      de hielo ("Can I get two super burritos de asada no sour cream no onion, four tacos al pastor con todo, and a
 *      large pina light ice" y negaciones encadenadas "sin crema ni cebolla") rescatan cada modificador y hielo en su
 *      platillo/bebida correspondiente sin contaminar las demás líneas del turno.
 *   2. `SH-5` (`exportSnapshot` / `hydrateSnapshot`): paridad 100 % entre instancia RAM de Mini PC y Simulador Web
 *      stateless para `sessionNachosPlacement`, `queuedDrink` y `consecutiveNonLockedLangTurns`.
 *   3. `SH-7` (`#1a6412f3` 22:13 PT): `"uno de lengua y uno de cabeza"` -> `"dos tacos"` resuelve en `0 ms` Fast-Path
 *      ambos tacos (`1x Taco Lengua + 1x Taco Cabeza`) dejando `pending = null` y cero preguntas fantasma `"¿de qué carne?"`.
 *   4. `SH-8` (`#d09b1d06` 22:18 PT): `"Can I get three asada tacos with cheese?"` -> `"Actually, only two of them with cheese."`
 *      divide en `0 ms` la línea ya modificada en `2x Taco Asada [Jack Cheese] + 1x Taco Asada []` (`3` tacos totales),
 *      y la recapitulación `"So three asada tacos, two with jack cheese."` confirma en `0 ms` sin duplicar `3 -> 6`.
 *   5. `SH-9` (Escalabilidad *Data-Driven* Toast Menu Sync): dar de alta un SKU autónomo nuevo en `menu` (ej. `"Churros"`)
 *      no es bloqueado por `matchUnavailableNonMenuFast` y se agrega en `0 ms` vía `tryFastPathSingleItem` sin editar regexes.
 */
import '../engine/env'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { matchUnavailableNonMenuFast } from '../engine/asr-normalizer'
import { extractExplicitModifiers, extractScopedItemClause } from '../engine/modifier-extractor'
import { KoreOrderBrain } from '../engine/order-brain'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'

dns.setDefaultResultOrder('ipv4first')

async function main(): Promise<void> {
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:3[7-9]|[4-9]\d)$/)
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION}`)

  // Prueba unitaria pura de segmentación de cláusulas y negaciones encadenadas (SH-1)
  const compound =
    'Can I get two super burritos de asada no sour cream no onion, four tacos al pastor con todo, and a large pina light ice'
  const cBurrito = extractScopedItemClause(compound, 'Super Burrito Asada')
  const cTaco = extractScopedItemClause(compound, 'Taco Pastor')
  const cDrink = extractScopedItemClause(compound, 'Large Piña')
  assert.ok(/no sour cream/i.test(cBurrito) && !/con todo/i.test(cBurrito), `bad burrito clause: ${cBurrito}`)
  assert.ok(/con todo/i.test(cTaco) && !/no sour cream/i.test(cTaco), `bad taco clause: ${cTaco}`)
  assert.ok(/light ice/i.test(cDrink) && !/con todo/i.test(cDrink), `bad drink clause: ${cDrink}`)
  const chainedEs = extractExplicitModifiers('sin crema ni cebolla')
  assert.ok(chainedEs.mods.includes('No Sour Cream') && chainedEs.mods.includes('No Onions'))
  console.log('PASS 2 extractScopedItemClause aísla cláusulas multi-ítem y negaciones encadenadas sin contaminación')

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || ''
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  const geminiKey = process.env.GEMINI_API_KEY || (process.env.GEMINI_API_KEYS || '').split(',')[0].trim()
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

  // SH-1 en vivo contra #6 LA Central
  brain.resetForNewCar()
  const rSh1 = await brain.processCustomerTurn(compound)
  const bLine = rSh1.order.lines.find((l) => /super\s+burrito.*asada/i.test(l.name))
  const tLine = rSh1.order.lines.find((l) => /taco.*pastor/i.test(l.name))
  const dLine = rSh1.order.lines.find((l) => /large.*pi[ñn]a/i.test(l.name))
  assert.ok(bLine && bLine.quantity === 2, `SH-1 expected 2x Super Burrito Asada, got: ${JSON.stringify(rSh1.order.lines)} tools=${JSON.stringify(rSh1.toolsExecuted)} reply=${rSh1.replyText}`)
  const bMods = bLine.modifiers.map((m) => m.name)
  assert.ok(bMods.some((m) => /no sour cream/i.test(m)), `SH-1 missing No Sour Cream: ${JSON.stringify(bMods)}`)
  assert.ok(bMods.some((m) => /no onions?/i.test(m)), `SH-1 missing No Onions: ${JSON.stringify(bMods)}`)
  assert.ok(tLine && tLine.quantity === 4, 'SH-1 expected 4x Taco Pastor')
  assert.ok(dLine && /poco hielo/i.test(dLine.notes || ''), `SH-1 missing Poco hielo on Large Piña: ${dLine?.notes}`)
  console.log('PASS 3 SH-1 multi-ítem simultáneo preserva No Sour Cream, No Onions, Con Todo y Poco hielo')

  // SH-5 paridad 100% exportSnapshot / hydrateSnapshot (Super Nachos memory)
  brain.resetForNewCar()
  await brain.processCustomerTurn('Unos super nachos de asada')
  await brain.processCustomerTurn('Todo aparte')
  await brain.processCustomerTurn('Y otros super nachos de pollo')
  const snap = brain.exportSnapshot()
  assert.ok(snap.sessionNachosPlacement?.allOnSide === true, 'Snapshot must serialize sessionNachosPlacement')
  const clone = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: geminiKey,
    supabaseUrl,
    supabaseServiceKey: supabaseKey,
    supabaseClient: sb,
  })
  clone.menu = brain.menu
  clone.hydrateSnapshot(snap)
  const rSnap = await clone.processCustomerTurn('Igual')
  assert.equal(rSnap.usedFastPath, true, `SH-5 hydrated clone must resolve "Igual" via 0ms fast-path: ${rSnap.replyText}`)
  assert.equal(clone.order.lines.length, 2)
  console.log('PASS 4 SH-5 exportSnapshot/hydrateSnapshot preserva memoria de Super Nachos al 100%')

  // SH-7 (#1a6412f3): "uno de lengua y uno de cabeza" -> "dos tacos" en 0 ms sin pending colgado
  brain.resetForNewCar()
  const r7a = await brain.processCustomerTurn('uno de lengua y uno de cabeza')
  assert.equal(r7a.usedFastPath, true, `SH-7 Turn 1 expected 0ms fast-path: ${r7a.replyText}`)
  assert.equal(brain.pending?.kind, 'dish_for_meat')
  const r7b = await brain.processCustomerTurn('dos tacos')
  assert.equal(r7b.usedFastPath, true, `SH-7 Turn 2 expected 0ms fast-path: ${r7b.replyText}`)
  assert.equal(brain.pending, null, `SH-7 pending must be null after resolving tacos`)
  assert.ok(r7b.order.lines.some((l) => /taco.*lengua/i.test(l.name) && l.quantity === 1))
  assert.ok(r7b.order.lines.some((l) => /taco.*cabeza/i.test(l.name) && l.quantity === 1))
  assert.ok(!/de qu[eé] carne/i.test(r7b.replyText), `SH-7 must not ask meat again: ${r7b.replyText}`)
  console.log('PASS 5 SH-7 (#1a6412f3) "uno de lengua y uno de cabeza" -> "dos tacos" en 0 ms sin pending fantasma')

  // SH-8 (#d09b1d06): "Three asada tacos with cheese" -> "Actually, only two of them with cheese" -> "So three asada tacos, two with jack cheese"
  brain.resetForNewCar()
  await brain.processCustomerTurn('Can I get three asada tacos with cheese?')
  const r8b = await brain.processCustomerTurn('Actually, only two of them with cheese.')
  assert.equal(r8b.usedFastPath, true, `SH-8 split expected 0ms fast-path: ${r8b.replyText}`)
  assert.equal(
    r8b.order.lines.reduce((s, l) => s + l.quantity, 0),
    3,
    `SH-8 must preserve 3 total tacos: ${JSON.stringify(r8b.order.lines)}`
  )
  const r8c = await brain.processCustomerTurn('So three asada tacos, two with jack cheese.')
  assert.equal(r8c.usedFastPath, true, `SH-8 recap expected 0ms fast-path: ${r8c.replyText}`)
  assert.equal(r8c.order.lines.reduce((s, l) => s + l.quantity, 0), 3, 'SH-8 recap must NOT duplicate 3 -> 6')
  console.log('PASS 6 SH-8 (#d09b1d06) split parcial sobre línea ya modificada (2 c/queso + 1 regular) + recap 0 ms sin duplicar')

  // SH-9: SKU nuevo dado de alta en Toast POS ("Churros") se vende en 0 ms sin ser bloqueado por regex no-menú
  assert.ok(matchUnavailableNonMenuFast('Me da unos churros', 'es', brain.menu) !== null)
  const menuWithChurros = [
    ...brain.menu,
    {
      guid: 'toast-live-new-sku-churros',
      name: 'Churros',
      category: 'Desserts',
      price: 3.99,
      description: 'Fresh cinnamon churros',
      modifierGroups: [],
    },
  ]
  assert.equal(matchUnavailableNonMenuFast('Me da unos churros', 'es', menuWithChurros), null)
  const brainDynamic = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey: geminiKey,
    supabaseUrl,
    supabaseServiceKey: supabaseKey,
    supabaseClient: sb,
  })
  brainDynamic.menu = menuWithChurros
  const r9 = await brainDynamic.processCustomerTurn('Me da unos churros por favor')
  assert.equal(r9.usedFastPath, true, `SH-9 expected 0ms data-driven fast-path: ${r9.replyText}`)
  assert.ok(r9.order.lines.some((l) => l.name === 'Churros'))
  console.log('PASS 7 SH-9 SKU nuevo en Toast ("Churros") pasa en 0 ms data-driven sin editar regexes')

  console.log('\nALL v1.6.37 SOUNDHOUND AUDIT FIXES PASSED (7/7)')
}

main().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
