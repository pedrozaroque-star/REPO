/**
 * @module services/kore-native/tests/v1626-stutter-and-guard-fixes
 * @description Regresión completa `TEG-KoreNative v1.6.26` sobre los casos reales de las `5:20–5:25 PM PT` (`#6 LA Central`):
 *   - `#060b3d5f`: tartamudeo `"Dos órdenes de dos órdenes de dos platos de lengua."` -> `"dos platos de lengua"`,
 *     bloqueo de `add_item` en `"En ese plato no..."` y limpieza genérica `"y ni tomate sin queso ni tomate"` -> `"sin queso ni tomate"`.
 *   - `#05286c8b`: tartamudeo `"Can I Can I"`, no auto-agregar `1x Regular` viejo al reformular misma familia/carne en `pending='tier'`,
 *     y `guacamole_added` presente en `ANTI_LIE`.
 *   - `#4e6abf23`: cierre repetido `"Es todo. Es todo."` y `"That's it. That's it."` en `DONE_PHRASE_RE`.
 * @dataFlow Helpers puros + inspección de fuente (`0` llamadas a Gemini, `0` escrituras en DB).
 * @notes Ejecutar con `npx tsx services/kore-native/tests/v1626-stutter-and-guard-fixes.ts`.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DONE_PHRASE_RE, normalizeAsrOrderPhrases } from '../engine/asr-normalizer'
import { sanitizeSpokenReadbackLeaks } from '../engine/spoken-formatter'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'

function main(): void {
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(2[6-9]|[3-9]\d)$/)
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION}`)

  // 2. #060b3d5f / #05286c8b: colapso de tartamudeos sin romper cantidades distintas
  assert.equal(
    normalizeAsrOrderPhrases('Dos órdenes de dos órdenes de dos platos de lengua.'),
    'Dos platos de lengua.'
  )
  assert.equal(
    normalizeAsrOrderPhrases('Can I Can I get two steak burritos with just meat and guacamole?'),
    'Can I get two steak burritos with just meat and guacamole?'
  )
  assert.equal(
    normalizeAsrOrderPhrases('otro otro plato de lengua'),
    'otro plato de lengua'
  )
  assert.equal(
    normalizeAsrOrderPhrases('dos órdenes de tres tacos de asada'),
    'dos órdenes de tres tacos de asada'
  )
  console.log('PASS 2 colapso de tartamudeos sin tocar "dos órdenes de tres tacos"')

  // 3. #4e6abf23: cierres repetidos
  assert.equal(DONE_PHRASE_RE.test('Es todo. Es todo.'), true)
  assert.equal(DONE_PHRASE_RE.test("That's it. That's it."), true)
  assert.equal(DONE_PHRASE_RE.test('Es todo, gracias. Es todo.'), true)
  assert.equal(DONE_PHRASE_RE.test('Es todo y una coca'), false)
  console.log('PASS 3 cierres repetidos ("Es todo. Es todo.")')

  // 4. #060b3d5f + #b42c46ce + #84b76826: limpieza genérica "ni <ingrediente>"
  assert.equal(
    sanitizeSpokenReadbackLeaks(
      '1 plato de lengua con tortillas de maíz y ni tomate sin queso ni tomate',
      'es'
    ),
    '1 plato de lengua con tortillas de maíz sin queso ni tomate'
  )
  assert.equal(
    sanitizeSpokenReadbackLeaks('4 tacos de pollo con ni salsa sin cebolla ni cilantro', 'es'),
    '4 tacos de pollo sin salsa, sin cebolla ni cilantro'
  )
  assert.equal(
    sanitizeSpokenReadbackLeaks('1 torta de pollo con crema y ni crema sin queso', 'es'),
    '1 torta de pollo sin crema, sin queso'
  )
  assert.equal(
    sanitizeSpokenReadbackLeaks('1 plato de lengua sin queso ni tomate', 'es'),
    '1 plato de lengua sin queso ni tomate'
  )
  console.log('PASS 4 limpieza genérica "ni <ingrediente>" preservando frases válidas')

  // 5. #060b3d5f + #05286c8b: guardias en order-brain.ts
  const brainSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/kore-native/engine/order-brain.ts'), 'utf8')
  assert.match(brainSrc, /add_item:blocked_existing_item_ref/)
  assert.match(brainSrc, /isSameDishTierReformulation/)
  assert.match(brainSrc, /label: 'guacamole_added'/)
  console.log('PASS 5 guardias anti-duplicación y guacamole_added en order-brain.ts')

  console.log('ALL_V1626_TESTS_PASSED=5/5')
}

main()
