/**
 * @module services/kore-native/engine/nachos-placement
 * @description Motor puro y flexible de colocación de ingredientes (`encima`/`adentro` vs `aparte` / *on the side*)
 *   para **Super Nachos**, **Burrito Regular** y **Super Burrito**:
 *   - Soporta CUALQUIER combinación de ingredientes aparte o adentro (crema, guacamole/aguacate, queso,
 *     frijoles, arroz en burritos, carne, totopos/chips en nachos, cebolla, cilantro, jalapeños,
 *     salsa verde, salsa roja, salsa genérica y limones).
 *   - Maneja cláusulas mixtas (`"el queso y la carne adentro, aguacate, crema y frijoles aparte"`),
 *     excepciones (`"todo aparte menos el queso"`), negaciones (`"sin crema, solo guacamole aparte"`,
 *     jamás confunde `"no, el queso adentro"` con `"sin queso"`), y notas no relacionadas
 *     (`En otro plato`, `Carne Dorada`, `Tortilla Dorada`, `Poco arroz`, etc.) sin borrarlas.
 *   - 1.er Super Nachos en el carro: pregunta *"¿La crema, el guacamole y el queso los prefiere encima o aparte?"*.
 *   - 2.º+ Super Nachos en el mismo carro: recuerda la elección previa y pregunta como humano:
 *     *"¿En estos también quiere el guacamole y los frijoles aparte?"*.
 *
 * @businessRules
 * - Módulo puro (nivel 0 del DAG).
 * - En **Super Nachos**, `cheese` (`queso`) se refleja en el modificador oficial Toast (`Queso on the side`
 *   vs `Queso on the chips`) — y cuando el cliente pide `totopos/chips aparte` sin pedir explícitamente
 *   `queso encima`, el queso va también `Queso on the side` para que los totopos lleguen secos.
 * - En **Burrito Regular** y **Super Burrito**, TODOS los ingredientes pedidos aparte (incluido `Queso aparte`,
 *   `Arroz aparte`, `Frijoles aparte`, `Crema aparte`, `Guacamole aparte`, `Carne aparte`, etc.) van en `notes`
 *   y JAMÁS se convierten en `No <Ingrediente>` (excluir ≠ poner aparte).
 * - En `Burrito Regular`, `cheese`, `sour_cream` y `guacamole` NO son ingredientes incluidos por defecto
 *   (son *add-ons* con cargo extra en Toast).
 * - `rice` nunca aplica a Nachos; `chips` nunca aplica a Burritos.
 *
 * @notes
 * - `v1.7.0`: tolera la confusión fonética ASR `"martes"` -> `"aparte"` en contexto de Super Nachos
 *   (excluyendo preguntas reales sobre Taco Tuesday / horarios del martes).
 * - `v1.7.6`: rescata homófonos fonéticos de `"encima"` (`"sí, mamá"`, `"empima"`, `"en cima"`, `"encina"`)
 *   solo cuando `isFollowUpPending === true` en `nachos`.
 * - `v1.8.3`: extiende soporte dinámico a cualquier combinación de ingredientes aparte/adentro para
 *   Super Nachos, Burrito Regular y Super Burrito, preservando 100% compatibilidad hacia atrás con las
 *   exportaciones históricas de Super Nachos.
 */

import { normalizeKoreText } from '../../../lib/drive-thru-kore-order'
import type {
  KoreLang,
  NachosTopping,
  PlacementIngredient,
  SessionNachosPlacement,
} from './types'

export type { NachosTopping, PlacementIngredient, SessionNachosPlacement }

export type PlacementDishKind = 'nachos' | 'burrito_regular' | 'burrito_super'

export interface ParsedDishPlacement {
  specified: boolean
  allOnTop: boolean
  allOnSide: boolean
  onSide: PlacementIngredient[]
  onTopOrInside: PlacementIngredient[]
  /** Ingredientes explícitamente excluidos ("sin crema", "no beans") — JAMÁS mover a `aparte` ni `adentro`. */
  excluded: PlacementIngredient[]
  /** Excepciones explícitas en frases tipo "todo aparte menos el queso". */
  exceptItems: PlacementIngredient[]
  /** Verdadero cuando el cliente respondió solo afirmación/negación ("sí", "igual", "same", "no"). */
  usedSameAsPrevious: boolean
}

export interface ParsedNachosPlacement {
  specified: boolean
  allOnTop: boolean
  allOnSide: boolean
  onSide: NachosTopping[]
  onTopOrInside?: NachosTopping[]
  excluded?: NachosTopping[]
  usedSameAsPrevious: boolean
}

/** Orden canónico de presentación en tickets de cocina y voz (natural y consistente). */
const CANONICAL_ORDER: readonly PlacementIngredient[] = [
  'chips',
  'meat',
  'rice',
  'beans',
  'cheese',
  'sour_cream',
  'guacamole',
  'onions',
  'cilantro',
  'jalapenos',
  'salsa_verde',
  'salsa_roja',
  'salsa',
  'limes',
]

const NACHOS_CORE_TOPPINGS: readonly PlacementIngredient[] = ['sour_cream', 'guacamole', 'cheese']
const BURRITO_SUPER_DEFAULT_ITEMS: readonly PlacementIngredient[] = [
  'rice',
  'beans',
  'cheese',
  'sour_cream',
  'guacamole',
]
const BURRITO_REGULAR_DEFAULT_ITEMS: readonly PlacementIngredient[] = ['rice', 'beans']

/** Ingredientes de burritos que NO son incluidos por defecto en `Burrito Regular` (son add-ons pagados). */
export const BURRITO_REGULAR_PAID_ADDONS: readonly PlacementIngredient[] = [
  'cheese',
  'sour_cream',
  'guacamole',
]

/** Ingredientes que YA van adentro/encima por defecto en cada tipo de platillo. */
export function getDishDefaultIncludedItems(dishKind: PlacementDishKind): readonly PlacementIngredient[] {
  if (dishKind === 'nachos') return NACHOS_CORE_TOPPINGS
  if (dishKind === 'burrito_super') return BURRITO_SUPER_DEFAULT_ITEMS
  return BURRITO_REGULAR_DEFAULT_ITEMS
}

function getAllowedItemsForDish(dishKind: PlacementDishKind): Set<PlacementIngredient> {
  const s = new Set<PlacementIngredient>(CANONICAL_ORDER)
  if (dishKind === 'nachos') {
    s.delete('rice')
  } else {
    s.delete('chips')
  }
  return s
}

function dedupeOrdered<T extends PlacementIngredient>(items: readonly T[]): T[] {
  const set = new Set<PlacementIngredient>(items)
  return CANONICAL_ORDER.filter((x) => set.has(x)) as T[]
}

function filterToNachos(items: readonly PlacementIngredient[]): NachosTopping[] {
  return dedupeOrdered(items).filter((x): x is NachosTopping => x !== 'rice')
}

function joinNaturalList(parts: string[], conj: 'y' | 'and'): string {
  if (parts.length <= 1) return parts[0] || ''
  if (parts.length === 2) return `${parts[0]} ${conj} ${parts[1]}`
  return `${parts.slice(0, -1).join(', ')} ${conj} ${parts[parts.length - 1]}`
}

const ITEM_META: Record<
  PlacementIngredient,
  {
    esArt: string
    esBare: string
    enBare: string
    noteEs: string
    re: RegExp
  }
> = {
  chips: {
    esArt: 'los totopos',
    esBare: 'totopos',
    enBare: 'chips',
    noteEs: 'totopos',
    re: /\b(?:totopos?|chips?|tortilla\s+chips?)\b/i,
  },
  meat: {
    esArt: 'la carne',
    esBare: 'carne',
    enBare: 'meat',
    noteEs: 'carne',
    re: /\b(?:carne|meat|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i,
  },
  rice: {
    esArt: 'el arroz',
    esBare: 'arroz',
    enBare: 'rice',
    noteEs: 'arroz',
    re: /\b(?:arroz|rice)\b/i,
  },
  beans: {
    esArt: 'los frijoles',
    esBare: 'frijoles',
    enBare: 'beans',
    noteEs: 'frijoles',
    re: /\b(?:frijoles?|frijol|beans?)\b/i,
  },
  cheese: {
    esArt: 'el queso',
    esBare: 'queso',
    enBare: 'cheese',
    noteEs: 'queso',
    re: /\b(?:nacho\s+cheese|monterey\s+jack|jack\s+cheese|queso\s+(?:amarillo|derretido|jack|nacho)|queso|cheese)\b/i,
  },
  sour_cream: {
    esArt: 'la crema',
    esBare: 'crema',
    enBare: 'sour cream',
    noteEs: 'crema',
    re: /\b(?:sour\s*cream|cream|crema(?:\s+agria)?)\b/i,
  },
  guacamole: {
    esArt: 'el guacamole',
    esBare: 'guacamole',
    enBare: 'guacamole',
    noteEs: 'guacamole',
    re: /\b(?:guacamole|guac|aguacate|avocado)\b/i,
  },
  onions: {
    esArt: 'la cebolla',
    esBare: 'cebolla',
    enBare: 'onions',
    noteEs: 'cebolla',
    re: /\b(?:cebollas?|onions?)\b/i,
  },
  cilantro: {
    esArt: 'el cilantro',
    esBare: 'cilantro',
    enBare: 'cilantro',
    noteEs: 'cilantro',
    re: /\bcilantro\b/i,
  },
  jalapenos: {
    esArt: 'los jalapeños',
    esBare: 'jalapeños',
    enBare: 'jalapeños',
    noteEs: 'jalapeños',
    re: /\b(?:jalape[ñn]os?(?:\s+en\s+vinagre|\s+asados?)?|pickled\s+jalape[ñn]os?|grilled\s+jalape[ñn]os?|chiles?\s+(?:en\s+vinagre|asados?|toreados?|curtidos?))\b/i,
  },
  salsa_verde: {
    esArt: 'la salsa verde',
    esBare: 'salsa verde',
    enBare: 'green salsa',
    noteEs: 'salsa verde',
    re: /\b(?:salsa\s+verde|green\s+salsa|chile\s+verde|verde)\b/i,
  },
  salsa_roja: {
    esArt: 'la salsa roja',
    esBare: 'salsa roja',
    enBare: 'red salsa',
    noteEs: 'salsa roja',
    re: /\b(?:salsa\s+roja|red\s+salsa|chile\s+rojo|roja)\b/i,
  },
  salsa: {
    esArt: 'la salsa',
    esBare: 'salsa',
    enBare: 'salsa',
    noteEs: 'salsa',
    re: /\b(?:salsas?|hot\s+sauce|chile)\b/i,
  },
  limes: {
    esArt: 'los limones',
    esBare: 'limones',
    enBare: 'limes',
    noteEs: 'limones',
    re: /\b(?:lim[oó]n(?:es)?|limes?)\b/i,
  },
}

/** Detecta el tipo de burrito para reglas de colocación (`burrito_super` vs `burrito_regular`). */
export function detectBurritoPlacementKind(itemName: string): 'burrito_regular' | 'burrito_super' | null {
  const clean = itemName.trim()
  if (/^(?:meat\s+only\s+)?super\s+burrito\b/i.test(clean)) return 'burrito_super'
  if (/^(?:meat\s+only\s+)?burrito\b/i.test(clean)) return 'burrito_regular'
  return null
}

/** Determina si una línea de Nachos requiere flujo de colocación (`Super Nachos`). */
export function isSuperNachosName(itemName: string): boolean {
  return /^super\s+nachos\b/i.test(itemName.trim())
}

/** Formatea una lista cualquiera de ingredientes con artículo natural en ES/EN. */
export function formatPlacementItemsSpoken(items: readonly PlacementIngredient[], lang: KoreLang): string {
  const ordered = dedupeOrdered(items)
  if (ordered.length === 0) return ''
  if (lang === 'en') {
    const labels = ordered.map((t) => ITEM_META[t].enBare)
    return `the ${joinNaturalList(labels, 'and')}`
  }
  const labels = ordered.map((t) => ITEM_META[t].esArt)
  return joinNaturalList(labels, 'y')
}

/** Formatea una lista de ingredientes de Nachos con artículo natural en ES/EN (wrapper compatible). */
export function formatNachosToppingsSpoken(items: readonly NachosTopping[], lang: KoreLang): string {
  return formatPlacementItemsSpoken(items, lang)
}

/** Pregunta inteligente para el 1.er Super Nachos vs 2.º+ (con memoria del carro). */
export function formatNachosPlacementQuestion(
  lang: KoreLang,
  previous: SessionNachosPlacement | null
): string {
  if (!previous) {
    return lang === 'en'
      ? 'Would you like the sour cream, guacamole, and cheese on top or on the side?'
      : '¿La crema, el guacamole y el queso los prefiere encima o aparte?'
  }
  if (previous.onSide.length === 0) {
    return lang === 'en'
      ? 'Would you like everything on top for these too?'
      : '¿En estos también quiere la crema, el guacamole y el queso encima?'
  }
  const spoken = formatNachosToppingsSpoken(previous.onSide, lang)
  return lang === 'en'
    ? `Would you like ${spoken} on the side for these too?`
    : `¿En estos también quiere ${spoken} aparte?`
}

function capitalizeFirst(s: string): string {
  if (!s) return ''
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function formatCompactListEs(items: readonly PlacementIngredient[]): string {
  const labels = dedupeOrdered(items).map((t) => ITEM_META[t].noteEs)
  if (labels.length === 0) return ''
  return capitalizeFirst(joinNaturalList(labels, 'y'))
}

/**
 * Construye las notas de cocina (`aparte` y `adentro`) para Nachos o Burritos:
 * - En `nachos`: excluye `cheese` de la nota `aparte` porque se maneja con el modificador oficial Toast
 *   `Queso on the side` vs `Queso on the chips`.
 * - En `burrito_regular` / `burrito_super`: `cheese` SÍ va en nota `Queso aparte`.
 * - Para `adentro` solo emite ingredientes opcionales (o cualquier ítem que no esté ya incluido por defecto)
 *   — en `burrito_regular` y `burrito_super`: cebolla, cilantro, jalapeños, salsas, limones (o los que el cliente
 *   explícitamente haya pedido adentro).
 */
export function buildPlacementNotes(
  onSide: readonly PlacementIngredient[],
  onTopOrInside: readonly PlacementIngredient[],
  dishKind: PlacementDishKind
): { sideNote: string; insideNote: string; combinedNote: string } {
  const allowed = getAllowedItemsForDish(dishKind)
  const cleanSide = dedupeOrdered(onSide).filter(
    (t) => allowed.has(t) && !(dishKind === 'nachos' && t === 'cheese')
  )
  const sideNote = cleanSide.length > 0 ? `${formatCompactListEs(cleanSide)} aparte` : ''

  // En `adentro` solo registramos nota explícita para ítems opcionales (no incluidos por defecto)
  const defaultIncluded = new Set<PlacementIngredient>(
    dishKind === 'nachos'
      ? ['chips', 'meat', 'beans', 'cheese', 'sour_cream', 'guacamole']
      : dishKind === 'burrito_super'
        ? ['meat', 'rice', 'beans', 'cheese', 'sour_cream', 'guacamole']
        : ['meat', 'rice', 'beans']
  )
  const explicitInside = dedupeOrdered(onTopOrInside).filter(
    (t) => allowed.has(t) && !defaultIncluded.has(t) && !cleanSide.includes(t)
  )
  const insideNote = explicitInside.length > 0 ? `${formatCompactListEs(explicitInside)} adentro` : ''

  const combinedNote = [sideNote, insideNote].filter(Boolean).join(' — ')
  return { sideNote, insideNote, combinedNote }
}

/**
 * Genera la nota compacta de cocina para Super Nachos (wrapper compatible).
 * Ej.: `['sour_cream', 'guacamole']` -> `'Crema y guacamole aparte'`;
 *      `['beans', 'sour_cream', 'guacamole']` -> `'Frijoles, crema y guacamole aparte'`;
 *      `['cheese']` -> `''` (`Queso` se maneja vía modifier oficial Toast).
 */
export function buildNachosSideNotes(onSide: readonly NachosTopping[]): string {
  return buildPlacementNotes(onSide, [], 'nachos').sideNote
}

/** Resuelve si el queso en Super Nachos debe ir `Queso on the side` o `Queso on the chips`. */
export function resolveNachosQuesoModifier(
  onSide: readonly PlacementIngredient[],
  onTopOrInside: readonly PlacementIngredient[]
): 'Queso on the side' | 'Queso on the chips' {
  if (onSide.includes('cheese')) return 'Queso on the side'
  if (onSide.includes('chips') && !onTopOrInside.includes('cheese')) return 'Queso on the side'
  return 'Queso on the chips'
}

function matchIngredientsInClause(clauseNorm: string, allowed: Set<PlacementIngredient>): PlacementIngredient[] {
  // Retirar frases posicionales "on the chips / en los totopos / sobre los chips" para NO confundir con pedir totopos aparte
  const scrubbed = clauseNorm
    .replace(/\b(?:on|over|in)\s+the\s+(?:chips|totopos?)\b/gi, ' ')
    .replace(/\b(?:en|sobre)\s+los?\s+(?:chips|totopos?)\b/gi, ' ')

  const found: PlacementIngredient[] = []
  const hasSpecificSalsaVerde = ITEM_META.salsa_verde.re.test(scrubbed)
  const hasSpecificSalsaRoja = ITEM_META.salsa_roja.re.test(scrubbed)

  // Permitir "verde" / "roja" sueltas únicamente si existe "salsa" / "chile" en el mismo texto de cláusula
  const hasSalsaWord = /\b(?:salsas?|hot\s+sauce|chiles?)\b/i.test(scrubbed)

  for (const key of CANONICAL_ORDER) {
    if (!allowed.has(key)) continue
    if (key === 'salsa') {
      if (!hasSpecificSalsaVerde && !hasSpecificSalsaRoja && ITEM_META.salsa.re.test(scrubbed)) {
        found.push('salsa')
      }
      continue
    }
    if (key === 'salsa_verde') {
      if (
        /\b(?:salsa\s+verde|green\s+salsa|chile\s+verde)\b/i.test(scrubbed) ||
        (hasSalsaWord && /\b(?:verde|green)\b/i.test(scrubbed))
      ) {
        found.push('salsa_verde')
      }
      continue
    }
    if (key === 'salsa_roja') {
      if (
        /\b(?:salsa\s+roja|red\s+salsa|chile\s+rojo)\b/i.test(scrubbed) ||
        (hasSalsaWord && /\b(?:roja|rojo|red)\b/i.test(scrubbed))
      ) {
        found.push('salsa_roja')
      }
      continue
    }
    // Evitar confundir carne nombrada en el nombre del platillo ("burrito de pollo con arroz aparte" -> solo `rice`, NO `meat`!)
    if (key === 'meat') {
      const meatScrubbed = scrubbed
        .replace(
          /\b(?:super\s+)?(?:nachos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|tacos?|platos?)\s+(?:de\s+|al\s+|con\s+|of\s+|with\s+)?(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/gi,
          ' '
        )
        .replace(
          /\b(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\s+(?:super\s+)?(?:nachos?|burritos?)\b/gi,
          ' '
        )
      if (/\b(?:carne|meat)\b/i.test(meatScrubbed)) {
        found.push('meat')
      }
      continue
    }
    if (ITEM_META[key].re.test(scrubbed)) {
      found.push(key)
    }
  }
  return found
}

const PLACEMENT_SIDE_WORD_RE =
  /\b(?:on\s+(?:the\s+)?side|aparte|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|side)\b/i
const PLACEMENT_TOP_WORD_RE =
  /\b(?:on\s+top|on\s+the\s+chips|over\s+the\s+chips|encima|arriba|adentro|por\s+dentro|dentro|inside|todo\s+junto|all\s+on\s+top|everything\s+on\s+top|together|junto)\b/i
const NEGATION_LEAD_RE = /^\s*(?:y\s+|and\s+|pero\s+|but\s+)?(?:sin|no|without|nada\s+de)\s+/i

const SPLIT_AFTER_PLACEMENT_RE =
  /\b(on\s+the\s+chips|over\s+the\s+chips|on\s+(?:the\s+)?side|all\s+on\s+(?:the\s+)?side|everything\s+on\s+(?:the\s+)?side|on\s+top|por\s+separado|a\s+un\s+lado|al\s+lado|por\s+dentro|todo\s+junto|aparte|separad[oa]s?|encima|arriba|adentro|dentro|inside|side)\b(?=\s+(?:y\s+|e\s+|and\s+|pero\s+|but\s+)?(?:lo\s+que\s+es\s+|las?\s+|los?\s+|el\s+|la\s+|the\s+|solo\s+|only\s+)?[a-záéíóúñ])/gi

function splitPlacementClauses(normText: string): string[] {
  const prepared = normText
    // Separar justo después de una palabra de ubicación cuando siguen más cláusulas
    .replace(SPLIT_AFTER_PLACEMENT_RE, '$1 | ')
    // Separar conectores de contraste
    .replace(/\s+(?:pero|but|mientras|while)\s+/gi, ' | ')
    // Puntuación natural
    .replace(/[,;.|]+/g, ' | ')
  return prepared
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Analizador universal y determinista de colocación de ingredientes para **Super Nachos**,
 * **Burrito Regular** y **Super Burrito**.
 */
export function parseDishPlacementFromText(
  text: string,
  dishKind: PlacementDishKind,
  previous: SessionNachosPlacement | null = null,
  isFollowUpPending = false
): ParsedDishPlacement {
  const empty: ParsedDishPlacement = {
    specified: false,
    allOnTop: false,
    allOnSide: false,
    onSide: [],
    onTopOrInside: [],
    excluded: [],
    exceptItems: [],
    usedSameAsPrevious: false,
  }
  const rawTrimmed = String(text || '').trim()
  if (!rawTrimmed) return empty
  // Preservar fronteras de cláusula (comas/punto y coma/puntos) ANTES de `normalizeKoreText` porque `normalizeKoreText` elimina puntuación
  // (ej. "no, el queso adentro" -> "no | el queso adentro" evitando confundir el marcador de corrección "no," con "sin queso"!).
  const rawSegmented = rawTrimmed
    .replace(/[,;.|!?]+/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim()
  const rawNorm = rawSegmented
    .split('|')
    .map((seg) => normalizeKoreText(seg))
    .filter(Boolean)
    .join(' | ')
  if (!rawNorm) return empty

  const isTuesdayScheduleOrPromoContext =
    /\b(?:tacos?|tuesday|especial(?:es)?|specials?|promoci[oó]n|descuento|horario|abren|cierran|abierto|cerrado|hours?|open|close|d[ií]a|day)\b/i.test(
      rawNorm
    )
  const baseNorm =
    dishKind === 'nachos' &&
    !isTuesdayScheduleOrPromoContext &&
    (isFollowUpPending ||
      /\b(?:nachos?|crema|sour\s*cream|guacamole|guac|aguacate|queso|cheese|frijol(?:es)?|beans?|carne|meat|todo)\b/i.test(
        rawNorm
      ))
      ? rawNorm.replace(/\bmartes\b/gi, 'aparte')
      : rawNorm

  // v1.7.6: rescatar homófonos fonéticos de "encima" solo en respuesta directa a pregunta de colocación de Nachos
  const normFlatForHomophone = baseNorm.replace(/\s*\|\s*/g, ' ').trim()
  const norm =
    dishKind === 'nachos' && isFollowUpPending
      ? /^(?:si\s+mama|empima|en\s+cima|en\s+sima|encina)$/i.test(normFlatForHomophone)
        ? 'encima'
        : baseNorm.replace(/\b(?:empima|en\s+cima|en\s+sima|encina)\b/gi, 'encima')
      : baseNorm

  const allowed = getAllowedItemsForDish(dishKind)
  const defaultToppings = getDishDefaultIncludedItems(dishKind)

  // "sí / igual / same" en seguimiento de Super Nachos
  const hasAnyWordSide = PLACEMENT_SIDE_WORD_RE.test(norm)
  const hasAnyWordTop = PLACEMENT_TOP_WORD_RE.test(norm)
  const anyItemInWhole = matchIngredientsInClause(norm, allowed)

  if (
    dishKind === 'nachos' &&
    isFollowUpPending &&
    previous &&
    anyItemInWhole.length === 0 &&
    !hasAnyWordTop &&
    !hasAnyWordSide &&
    /^(?:si|yes|yeah|yep|yup|claro|sure|igual|mismo|same|same\s+way|please|por\s+favor|asi|tambien|too)[.!,\s]*$/i.test(
      norm
    )
  ) {
    return {
      specified: true,
      allOnTop: previous.onSide.length === 0,
      allOnSide: previous.allOnSide,
      onSide: [...previous.onSide],
      onTopOrInside: [],
      excluded: [],
      exceptItems: [],
      usedSameAsPrevious: true,
    }
  }

  // "no / normal" en seguimiento de "¿también aparte?"
  if (
    dishKind === 'nachos' &&
    isFollowUpPending &&
    previous &&
    previous.onSide.length > 0 &&
    anyItemInWhole.length === 0 &&
    !hasAnyWordSide &&
    /^(?:no|nope|nah|no\s+gracias|no\s+thank\s+you|normal|regular)[.!,\s]*$/i.test(norm)
  ) {
    return {
      specified: true,
      allOnTop: true,
      allOnSide: false,
      onSide: [],
      onTopOrInside: [],
      excluded: [],
      exceptItems: [],
      usedSameAsPrevious: false,
    }
  }

  // Caso 1: "todo aparte menos/except/salvo X" (o "todo aparte, menos X" / "everything on the side except X")
  const allSideExceptMatch =
    /\b(?:all\s+on\s+(?:the\s+)?side|everything\s+on\s+(?:the\s+)?side|todo\s+(?:aparte|al\s+lado|por\s+separado)|tod[oa]s?\s+separad[oa]s?)(?:\s*\|\s*|\s+)(?:menos|excepto|except|salvo|sin\s+contar|leave)\s+(.+)$/i.exec(
      norm
    )
  if (allSideExceptMatch) {
    const exceptList = matchIngredientsInClause(allSideExceptMatch[1], allowed)
    const sideList = defaultToppings.filter((t) => !exceptList.includes(t))
    return {
      specified: true,
      allOnTop: false,
      allOnSide: false,
      onSide: dedupeOrdered(sideList),
      onTopOrInside: dedupeOrdered(exceptList),
      excluded: [],
      exceptItems: dedupeOrdered(exceptList),
      usedSameAsPrevious: false,
    }
  }

  // Caso 2: "todo adentro/encima menos/except/salvo X"
  const allTopExceptMatch =
    /\b(?:all\s+on\s+top|everything\s+on\s+top|todo\s+(?:encima|arriba|adentro|junto))(?:\s*\|\s*|\s+)(?:menos|excepto|except|salvo|sin\s+contar|just|only)\s+(.+)$/i.exec(
      norm
    )
  if (allTopExceptMatch) {
    const sideList = matchIngredientsInClause(allTopExceptMatch[1], allowed)
    const topList = defaultToppings.filter((t) => !sideList.includes(t))
    if (sideList.length > 0) {
      return {
        specified: true,
        allOnTop: false,
        allOnSide: false,
        onSide: dedupeOrdered(sideList),
        onTopOrInside: dedupeOrdered(topList),
        excluded: [],
        exceptItems: [],
        usedSameAsPrevious: false,
      }
    }
  }

  // Caso 3: cláusulas mixtas y listas separadas por comas ("el queso y la carne adentro, lo que es el aguacate, crema aparte")
  const rawClauses = splitPlacementClauses(norm)
  interface TaggedClause {
    text: string
    items: PlacementIngredient[]
    isNegated: boolean
    placement: 'side' | 'top' | null
  }
  const tagged: TaggedClause[] = rawClauses.map((c) => {
    const hasSide = PLACEMENT_SIDE_WORD_RE.test(c)
    const hasTop = PLACEMENT_TOP_WORD_RE.test(c)
    const isNeg = NEGATION_LEAD_RE.test(c) && !hasSide && !hasTop
    const items = matchIngredientsInClause(c, allowed)
    const placement: 'side' | 'top' | null =
      hasSide && !hasTop ? 'side' : hasTop && !hasSide ? 'top' : null
    return { text: c, items, isNegated: isNeg, placement }
  })

  // Manejar frases donde "sin X" y un ítem positivo viven en la misma cláusula ("sin crema con guacamole aparte"):
  // se extrae lo negado por regex local para jamás mandar un ingrediente excluido a `onSide`.
  const excludedSet = new Set<PlacementIngredient>()
  const onSideSet = new Set<PlacementIngredient>()
  const onTopSet = new Set<PlacementIngredient>()

  // Propagar ubicación hacia atrás a cláusulas vecinas sin ubicación explícita ni negación
  // ej.: ["el queso y la carne adentro", "lo que es el aguacate", "crema aparte"] -> aguacate hereda 'side'
  for (let i = tagged.length - 1; i >= 0; i--) {
    const cur = tagged[i]
    if (cur.placement !== null || cur.isNegated || cur.items.length === 0) continue
    // Buscar la siguiente cláusula con placement explícito sin cruzar otra ya resuelta ni una negación
    for (let j = i + 1; j < tagged.length; j++) {
      if (tagged[j].isNegated) break
      if (tagged[j].placement !== null) {
        cur.placement = tagged[j].placement
        break
      }
    }
  }

  for (const cl of tagged) {
    if (cl.items.length === 0) continue
    if (cl.isNegated) {
      for (const it of cl.items) excludedSet.add(it)
      continue
    }
    // Detectar negación parcial embebida antes de un ingrediente dentro de una cláusula con ubicación ("sin crema y guacamole aparte")
    const negPartRe = /\b(?:sin|no|without|nada\s+de)\s+(?:el\s+|la\s+|los\s+|las\s+|the\s+)?([^,;|]+?)(?=\s+(?:pero|but|solo|only|con|with|y\s+(?:la|el|los|las|the)\s+)|$)/gi
    const localNegItems = new Set<PlacementIngredient>()
    if (cl.placement !== null && /\b(?:sin|no|without|nada\s+de)\s+/i.test(cl.text)) {
      let mNeg: RegExpExecArray | null
      while ((mNeg = negPartRe.exec(cl.text)) !== null) {
        const segNorm = mNeg[1].trim()
        // Ignorar "no, el queso" ya que el split por coma ya lo separó; ignorar "no chips" si es "on the chips"
        for (const it of matchIngredientsInClause(segNorm, allowed)) {
          localNegItems.add(it)
          excludedSet.add(it)
        }
      }
    }
    if (cl.placement === 'side') {
      for (const it of cl.items) {
        if (!localNegItems.has(it)) onSideSet.add(it)
      }
    } else if (cl.placement === 'top') {
      for (const it of cl.items) {
        if (!localNegItems.has(it)) onTopSet.add(it)
      }
    }
  }

  // Asegurar que ningún excluido quede en onSide ni onTop
  for (const ex of excludedSet) {
    onSideSet.delete(ex)
    onTopSet.delete(ex)
  }

  if (onSideSet.size > 0 || onTopSet.size > 0) {
    const onSide = dedupeOrdered([...onSideSet])
    const onTopOrInside = dedupeOrdered([...onTopSet])
    const allCoreSide =
      dishKind === 'nachos' &&
      NACHOS_CORE_TOPPINGS.every((t) => onSideSet.has(t)) &&
      onTopOrInside.length === 0
    return {
      specified: true,
      allOnTop: onSide.length === 0 && onTopOrInside.length > 0,
      allOnSide: allCoreSide,
      onSide,
      onTopOrInside,
      excluded: dedupeOrdered([...excludedSet]),
      exceptItems: [],
      usedSameAsPrevious: false,
    }
  }

  // Caso 4: "todo aparte" / "on the side" sin ingredientes específicos
  const mentionsAllSide =
    /\b(?:all\s+on\s+(?:the\s+)?side|everything\s+on\s+(?:the\s+)?side|todo\s+aparte|tod[oa]s?\s+al\s+lado|todo\s+por\s+separado|tod[oa]s?\s+separad[oa]s?)\b/i.test(
      norm
    )
  if (mentionsAllSide || (hasAnyWordSide && anyItemInWhole.length === 0 && !hasAnyWordTop)) {
    const defaults = dedupeOrdered(defaultToppings.filter((t) => !excludedSet.has(t)))
    return {
      specified: true,
      allOnTop: false,
      allOnSide: true,
      onSide: defaults,
      onTopOrInside: [],
      excluded: dedupeOrdered([...excludedSet]),
      exceptItems: [],
      usedSameAsPrevious: false,
    }
  }

  // Caso 5: "todo encima" / "on top" / "on the chips" / "adentro" sin ingredientes específicos
  if (hasAnyWordTop && !hasAnyWordSide && anyItemInWhole.length === 0) {
    return {
      specified: true,
      allOnTop: true,
      allOnSide: false,
      onSide: [],
      onTopOrInside: [],
      excluded: dedupeOrdered([...excludedSet]),
      exceptItems: [],
      usedSameAsPrevious: false,
    }
  }

  // Caso 6: respuesta directa dentro de pending de Nachos ("todo normal" / "regular")
  if (
    dishKind === 'nachos' &&
    isFollowUpPending &&
    /^(?:normal|regular|todo|todo\s+normal|everything|all)[.!,\s]*$/i.test(norm)
  ) {
    return {
      specified: true,
      allOnTop: true,
      allOnSide: false,
      onSide: [],
      onTopOrInside: [],
      excluded: dedupeOrdered([...excludedSet]),
      exceptItems: [],
      usedSameAsPrevious: false,
    }
  }

  return empty
}

/** Analiza la respuesta del cliente sobre ingredientes en Super Nachos (wrapper compatible). */
export function parseNachosPlacementFromText(
  text: string,
  previous: SessionNachosPlacement | null = null,
  isFollowUpPending = false
): ParsedNachosPlacement {
  const res = parseDishPlacementFromText(text, 'nachos', previous, isFollowUpPending)
  return {
    specified: res.specified,
    allOnTop: res.allOnTop,
    allOnSide: res.allOnSide,
    onSide: filterToNachos(res.onSide),
    onTopOrInside: filterToNachos(res.onTopOrInside),
    excluded: filterToNachos(res.excluded),
    usedSameAsPrevious: res.usedSameAsPrevious,
  }
}

const KNOWN_PLACEMENT_CLAUSE_RE =
  /^(?:(?:totopos?|chips|carne|meat|arroz|rice|frijol(?:es)?|beans?|queso|cheese|crema|sour\s*cream|guacamole|guac|aguacate|cebollas?|onions?|cilantro|jalape[ñn]os?|salsa(?:\s+verde|\s+roja)?|green\s+salsa|red\s+salsa|lim[oó]n(?:es)?|limes?|todo|everything|all)(?:\s*(?:,|y|e|and)\s*|\s+)(?:(?:totopos?|chips|carne|meat|arroz|rice|frijol(?:es)?|beans?|queso|cheese|crema|sour\s*cream|guacamole|guac|aguacate|cebollas?|onions?|cilantro|jalape[ñn]os?|salsa(?:\s+verde|\s+roja)?|green\s+salsa|red\s+salsa|lim[oó]n(?:es)?|limes?)(?:\s*(?:,|y|e|and)\s*|\s+))*(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side|adentro|por\s+dentro|dentro|inside|encima|arriba|on\s+top)|(?:todo|everything|all)\s+(?:encima|arriba|on\s+top|aparte|on\s+(?:the\s+)?side)|encima|arriba|on\s+top|adentro|inside)$/i

function splitNoteSegmentsPreservingPlacementLists(rawNotes: string): string[] {
  return rawNotes
    .split(/\s*(?:—|;|\|)\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Extrae la colocación previa guardada en `notes` (+ `Queso on the side` en `modifiers` para Nachos)
 * separando las notas NO relacionadas (`En otro plato`, `Carne Dorada`, `Tortilla Dorada`, `Poco arroz`, etc.)
 * para que las actualizaciones JAMÁS borren notas del cliente.
 */
export function parseExistingPlacementFromNotes(
  notes: string | undefined,
  modifiers: ReadonlyArray<{ name: string }>,
  dishKind: PlacementDishKind
): { onSide: PlacementIngredient[]; onTopOrInside: PlacementIngredient[]; otherNotes: string[] } {
  const allowed = getAllowedItemsForDish(dishKind)
  const onSideSet = new Set<PlacementIngredient>()
  const onTopSet = new Set<PlacementIngredient>()
  const otherNotes: string[] = []

  if (dishKind === 'nachos') {
    for (const m of modifiers) {
      if (/^queso\s+on\s+the\s+side$/i.test(normalizeKoreText(m.name))) {
        onSideSet.add('cheese')
      }
    }
  }

  for (const seg of splitNoteSegmentsPreservingPlacementLists(notes || '')) {
    const segNorm = normalizeKoreText(seg)
    if (KNOWN_PLACEMENT_CLAUSE_RE.test(segNorm)) {
      if (/\b(?:aparte|al\s+lado|por\s+separado|on\s+(?:the\s+)?side)\s*$/i.test(segNorm)) {
        for (const it of matchIngredientsInClause(segNorm, allowed)) onSideSet.add(it)
        continue
      }
      if (/\b(?:adentro|por\s+dentro|dentro|inside|encima|arriba|on\s+top)\s*$/i.test(segNorm)) {
        for (const it of matchIngredientsInClause(segNorm, allowed)) onTopSet.add(it)
        continue
      }
    }
    otherNotes.push(seg)
  }

  return {
    onSide: dedupeOrdered([...onSideSet]),
    onTopOrInside: dedupeOrdered([...onTopSet]),
    otherNotes,
  }
}

/**
 * Fusiona nuevas notas de ubicación (`sideNote` / `insideNote`) con una línea existente sin borrar
 * notas no relacionadas (`En otro plato`, `Carne Dorada`, `Tortilla Dorada`, `Poco arroz`, etc.)
 * y sin duplicar cláusulas de ubicación previas.
 */
export function mergePlacementIntoNotes(
  existingNotes: string | undefined,
  nextSideNote: string,
  nextInsideNote: string
): string {
  const kept: string[] = []
  for (const seg of splitNoteSegmentsPreservingPlacementLists(existingNotes || '')) {
    const segNorm = normalizeKoreText(seg)
    if (KNOWN_PLACEMENT_CLAUSE_RE.test(segNorm)) continue
    kept.push(seg)
  }
  if (nextSideNote.trim()) kept.push(nextSideNote.trim())
  if (nextInsideNote.trim()) kept.push(nextInsideNote.trim())
  return kept.join(' — ')
}
