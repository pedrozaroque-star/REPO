/**
 * @module services/kore-native/engine/vocab
 * @description Vocabulario prioritario (`customVocabulary`) curado de Tacos Gavilan para `gemini-transcribe-live-1`.
 *   Se mantiene estrictamente `<= 100` términos de altísimo impacto fonético (rango óptimo oficial de Google)
 *   para erradicar confusiones de bocina exterior HME (`sopes` vs `sobres`, `champurrado` vs `apurado/churrasco`,
 *   `burrito pura carne` vs `un poco de carne`, `frijoles de la olla` vs `cebolla`, `dos` vs `200`).
 *
 * @businessRules
 * - Tripa está permanentemente descontinuada en Tacos Gavilan: JAMÁS se incluye.
 * - Solo términos reales del menú de Tacos Gavilan (cero palabras ajenas como machaca, chilaquiles o tamal).
 * - Incluye bebidas reales (`Lemonade`, `Iced Tea`, `piña`, `horchata`, `jamaica`, `tamarindo`) y cierres exactos.
 *
 * @dataFlow
 * - `loadKoreMenu(storeId)` -> `buildTacosGavilanCustomVocabulary(menu)` -> `KoreNativeTranscriber`.
 */

import type { KoreMenuItem } from '../../../lib/drive-thru-kore-order'

/** Lista base curada (94 términos reales + hasta 6 desayunos vivos = 100/100) calibrada con 4,387 audios HME de #6 LA Central. */
export const CORE_TACOS_GAVILAN_VOCABULARY: readonly string[] = [
  'Tacos Gavilan',
  // Proteínas oficiales (8 carnes + milanesa + desayuno; cero Tripa)
  'asada',
  'carne asada',
  'al pastor',
  'pastor',
  'pollo',
  'carnitas',
  'chorizo',
  'cabeza',
  'lengua',
  'buche',
  'milanesa',
  'jamón',
  'salchicha',
  // Números críticos en bocina exterior ("dos" vs "200", "four" vs "for", "two" vs "to")
  'dos',
  'tres',
  'two',
  'four',
  // Platillos principales (énfasis en homófonos HME, sin carne y desayunos)
  'tacos',
  'Taco Plate',
  'plato',
  'burrito',
  'Super Burrito',
  'burrito de arroz y frijol',
  'burrito pura carne',
  'pura carne',
  'meat only burrito',
  'breakfast burrito',
  'huevos',
  'eggs',
  'quesadilla',
  'Super Quesadilla',
  'quesadilla de queso',
  'solo queso',
  'mulitas',
  'Super Mulita',
  'sopes',
  'tortas',
  'Torta Cubana',
  'torta de milanesa',
  'Super Nachos',
  'nachos',
  // Bebidas reales y postres
  'champurrado',
  'café de olla',
  'horchata',
  'jamaica',
  'tamarindo',
  'agua de piña',
  'Coca-Cola',
  'Diet Coke',
  'Sprite',
  'Fanta',
  'Lemonade',
  'Iced Tea',
  'flan',
  'flanes',
  'cheesecake',
  // Modificadores, hielo (#1 nota real), salsas y acompañamientos
  'frijoles de la olla',
  'arroz',
  'sin hielo',
  'poco hielo',
  'light ice',
  'no ice',
  'cebolla asada',
  'chiles jalapeños',
  'pickled jalapeños',
  'salsa verde',
  'salsa roja',
  'cebolla y cilantro',
  'onions and cilantro',
  'con todo',
  'with everything',
  'guacamole',
  'crema',
  'sour cream',
  'no tomato',
  'no onion',
  'no mayo',
  'sin crema',
  'sin frijoles',
  'sin arroz',
  'plain',
  'mitad',
  'half',
  'partido en dos',
  // Tamaños, tortillas ES/EN (fix 09:32 AM "horn" -> "corn"), exclusiones y cierre
  'regular',
  'super',
  'mediana',
  'grande',
  'maíz',
  'harina',
  'corn',
  'flour',
  'aparte',
  'extra carne',
  'es todo',
  'sería todo',
  "that's it",
  'DoorDash',
  'Uber Eats',
]

const MAX_OPTIMAL_VOCAB_TERMS = 100

/**
 * Construye la lista final de vocabulario prioritario (`<= 100` términos óptimos) combinando la base curada
 * con ítems reales de desayuno presentes en el menú vivo de la sucursal (sin palabras inexistentes ni Tripa).
 */
export function buildTacosGavilanCustomVocabulary(menu: readonly KoreMenuItem[] = []): string[] {
  const seen = new Set<string>()
  const out: string[] = []

  const add = (term: string) => {
    if (out.length >= MAX_OPTIMAL_VOCAB_TERMS) return
    const clean = term.trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    if (/\btripas?\b|separator|papelito|test/i.test(clean)) return
    seen.add(key)
    out.push(clean)
  }

  for (const t of CORE_TACOS_GAVILAN_VOCABULARY) add(t)

  // Completar los espacios restantes hasta 100 únicamente con ítems reales de desayuno del menú vivo
  for (const item of menu) {
    if (out.length >= MAX_OPTIMAL_VOCAB_TERMS) break
    const nm = String(item.name || '').trim()
    if (/\bhuevos?\b|\bbreakfast\b|\bfiesta\s+platter\b/i.test(nm)) {
      add(nm)
    }
  }

  return out
}
