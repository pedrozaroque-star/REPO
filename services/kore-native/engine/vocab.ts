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

/** Lista base curada (92 términos reales, estrictamente <= 100) verificada contra #6 LA Central. */
export const CORE_TACOS_GAVILAN_VOCABULARY: readonly string[] = [
  'Tacos Gavilan',
  // Proteínas oficiales (8 carnes + milanesa; cero Tripa)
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
  // Números críticos en bocina exterior ("dos" vs "200")
  'dos',
  'tres',
  // Platillos principales (énfasis en homófonos HME)
  'taco',
  'tacos',
  'Taco Plate',
  'plato de asada',
  'plato de cabeza',
  'plato de lengua',
  'burrito',
  'burrito regular',
  'Super Burrito',
  'burrito pura carne',
  'pura carne',
  'meat only burrito',
  'quesadilla',
  'Super Quesadilla',
  'quesadilla de queso',
  'mulita',
  'mulitas',
  'Super Mulita',
  'sope',
  'sopes',
  'sope de asada',
  'sopes de asada',
  'sope al pastor',
  'sope de cabeza',
  'torta',
  'tortas',
  'Torta Cubana',
  'torta de milanesa',
  'torta de asada',
  'torta de pollo',
  'torta de lengua',
  'Super Nachos',
  // Bebidas reales y postres
  'champurrado',
  'champurrados',
  'café de olla',
  'café regular',
  'horchata',
  'jamaica',
  'tamarindo',
  'piña',
  'agua de piña',
  'Coca-Cola',
  'Diet Coke',
  'Sprite',
  'Fanta',
  'Lemonade',
  'Iced Tea',
  'flan',
  'cheesecake',
  // Modificadores, salsas y acompañamientos
  'frijoles de la olla',
  'frijoles enteros',
  'arroz',
  'cebolla asada',
  'chiles jalapeños',
  'pickled jalapeños',
  'salsa verde',
  'salsa roja',
  'cebolla y cilantro',
  'guacamole',
  'crema',
  'sour cream',
  'mayonesa',
  'queso fresco',
  'queso cotija',
  // Tamaños, estilos, exclusiones y cierre
  'regular',
  'super',
  'mediana',
  'grande',
  'medium',
  'large',
  'maíz',
  'harina',
  'aparte',
  'extra carne',
  'es todo',
  'sería todo',
  'solamente',
  "that's it",
  "that's all",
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
