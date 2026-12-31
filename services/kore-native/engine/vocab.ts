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
 *
 * @notes
 * - `v1.7.0` (`§C.2`): incluye explícitamente `'frijolitos'`, `'frijoles de la olla'`, `'orden de tortillas'`,
 *   `'galón'`, `'Coke Zero'`, `'Torta Cubana'`, `'Super Nachos'`, `'champurrado'` dentro del tope estricto `<= 100`
 *   términos, con bloqueo determinista de `tripa`, `papelito`, `separator` y `'Tacos Gavilan'` (anti-eco de saludo).
 */

import type { KoreMenuItem } from '../../../lib/drive-thru-kore-order'

/** Lista base curada (100/100 términos reales óptimos) calibrada con audios HME de #6 LA Central. */
export const CORE_TACOS_GAVILAN_VOCABULARY: readonly string[] = [
  // Proteínas oficiales (8 carnes + milanesa + desayuno; cero Tripa; cero 'Tacos Gavilan' en slot #1 para evitar eco "Gavilan")
  'asada',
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
  // Números críticos ES/EN en bocina exterior
  'uno',
  'una',
  'dos',
  'tres',
  'cuatro',
  'cinco',
  'one',
  'two',
  'three',
  'four',
  'five',
  // Platillos principales (balance estricto Regular vs Super)
  'tacos',
  'plato',
  'burrito',
  'Regular Burrito',
  'Super Burrito',
  'pura carne',
  'no meat',
  'breakfast burrito',
  'huevos',
  'a la mexicana',
  'quesadilla',
  'hibiscus',
  'solo queso',
  'mulita',
  'sope',
  'tortas',
  'Torta Cubana',
  'Super Nachos',
  // Bebidas reales y postres
  'champurrado',
  'café de olla',
  'horchata',
  'jamaica',
  'tamarindo',
  'agua de piña',
  'piña',
  'Coca-Cola',
  'Diet Coke',
  'Coke Zero',
  'Sprite',
  'Fanta',
  'Lemonade',
  'Iced Tea',
  'flan',
  'cheesecake',
  // Modificadores, hielo, salsas y acompañamientos
  'arroz',
  'frijoles',
  'frijolitos',
  'frijoles de la olla',
  'orden de tortillas',
  'galón',
  'sin hielo',
  'poco hielo',
  'light ice',
  'no ice',
  'cebolla asada',
  'chiles jalapeños',
  'salsa verde',
  'salsa roja',
  'onions and cilantro',
  'con todo',
  'guacamole',
  'sour cream',
  'no tomato',
  'sin crema',
  'sin frijoles',
  'sin arroz',
  'limes',
  'partido en dos',
  'sin ensalada',
  'mitad y mitad',
  // Tamaños, tortillas ES/EN, exclusiones y cierres (balance Regular/Super)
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
  'sí',
  'es todo',
  'sería todo',
  "that's it",
  "that's all",
  "that'll be all",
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
    if (/\btripas?\b|separator|papelito|\btest\b|tacos\s+gavil[aá]n/i.test(clean)) return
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
