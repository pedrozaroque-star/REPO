/**
 * @module services/kore-native/engine/nachos-placement
 * @description Flujo inteligente para **Super Nachos** (`crema`, `guacamole`, `queso` encima vs aparte / *on the side*):
 *   - 1.er Super Nachos en el carro: pregunta *"¿La crema, el guacamole y el queso los prefiere encima o aparte?"*.
 *   - 2.º+ Super Nachos en el mismo carro: recuerda la elección previa y pregunta como humano:
 *     *"¿En estos también quiere el guacamole aparte?"* / *"Would you like the sour cream and guacamole on the side for these too?"*.
 *
 * @businessRules
 * - Módulo puro (nivel 0 del DAG).
 * - Si el cliente ya especificó dónde van los toppings en el turno inicial, no vuelve a preguntar.
 * - Notas guardadas siempre compatibles con la localización bilingüe de `lib/drive-thru-kore-order.ts`.
 *
 * @notes
 * - `v1.7.0`: tolera la confusión fonética ASR `"martes"` -> `"aparte"` en contexto de Super Nachos
 *   (excluyendo preguntas reales sobre Taco Tuesday / horarios del martes).
 */

import { normalizeKoreText } from '../../../lib/drive-thru-kore-order'
import type { KoreLang, NachosTopping, SessionNachosPlacement } from './types'

export type { NachosTopping, SessionNachosPlacement }

export interface ParsedNachosPlacement {
  specified: boolean
  allOnTop: boolean
  allOnSide: boolean
  onSide: NachosTopping[]
  /** Verdadero cuando el cliente respondió solo afirmación/negación ("sí", "igual", "same", "no"). */
  usedSameAsPrevious: boolean
}

const ALL_TOPPINGS: readonly NachosTopping[] = ['sour_cream', 'guacamole', 'cheese']

function dedupeToppings(items: NachosTopping[]): NachosTopping[] {
  return ALL_TOPPINGS.filter((t) => items.includes(t))
}

function joinNaturalList(parts: string[], conj: 'y' | 'and'): string {
  if (parts.length <= 1) return parts[0] || ''
  if (parts.length === 2) return `${parts[0]} ${conj} ${parts[1]}`
  return `${parts.slice(0, -1).join(', ')} ${conj} ${parts[parts.length - 1]}`
}

/** Formatea una lista de ingredientes de Nachos con artículo natural en ES/EN. */
export function formatNachosToppingsSpoken(items: NachosTopping[], lang: KoreLang): string {
  const ordered = dedupeToppings(items)
  if (lang === 'en') {
    const labels = ordered.map((t) =>
      t === 'sour_cream' ? 'sour cream' : t === 'guacamole' ? 'guacamole' : 'cheese'
    )
    return `the ${joinNaturalList(labels, 'and')}`
  }
  const labels = ordered.map((t) =>
    t === 'sour_cream' ? 'la crema' : t === 'guacamole' ? 'el guacamole' : 'el queso'
  )
  return joinNaturalList(labels, 'y')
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

/** Genera la nota compacta de cocina para crema/guacamole aparte (`Queso` se maneja vía modifier oficial Toast). */
export function buildNachosSideNotes(onSide: NachosTopping[]): string {
  const nonCheese = dedupeToppings(onSide).filter((t) => t !== 'cheese')
  if (nonCheese.length === 0) return ''
  if (nonCheese.length === 2) return 'Crema y guacamole aparte'
  return nonCheese[0] === 'sour_cream' ? 'Crema aparte' : 'Guacamole aparte'
}

/** Analiza la respuesta del cliente sobre crema/guacamole/queso en Super Nachos. */
export function parseNachosPlacementFromText(
  text: string,
  previous: SessionNachosPlacement | null = null,
  isFollowUpPending = false
): ParsedNachosPlacement {
  const rawNorm = normalizeKoreText(text)
  if (!rawNorm) {
    return { specified: false, allOnTop: false, allOnSide: false, onSide: [], usedSameAsPrevious: false }
  }
  const isTuesdayScheduleOrPromoContext =
    /\b(?:tacos?|tuesday|especial(?:es)?|specials?|promoci[oó]n|descuento|horario|abren|cierran|abierto|cerrado|hours?|open|close|d[ií]a|day)\b/i.test(
      rawNorm
    )
  const baseNorm =
    !isTuesdayScheduleOrPromoContext &&
    (isFollowUpPending || /\b(?:nachos?|crema|sour\s*cream|guacamole|guac|aguacate|queso|cheese|todo)\b/i.test(rawNorm))
      ? rawNorm.replace(/\bmartes\b/gi, 'aparte')
      : rawNorm
  // v1.7.6 (252592c4 11:43 AM): cuando Kora acaba de preguntar "¿encima o aparte?", rescatar homófonos fonéticos reales de "encima" ("sí, mamá", "empima", "en cima", "en sima", "encina")
  const norm = isFollowUpPending
    ? baseNorm
        .replace(/^(?:si\s+mama|empima|en\s+cima|en\s+sima|encina)$/i, 'encima')
        .replace(/\b(?:empima|en\s+cima|en\s+sima|encina)\b/gi, 'encima')
    : baseNorm

  const mentionsTop =
    /\b(?:on\s+top|on\s+the\s+chips|encima|arriba|adentro|por\s+dentro|todo\s+junto|all\s+on\s+top|everything\s+on\s+top|together|junto)\b/i.test(
      norm
    )
  const mentionsSide =
    /\b(?:on\s+(?:the\s+)?side|aparte|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|side)\b/i.test(norm)
  const mentionsAllSide =
    /\b(?:all\s+on\s+(?:the\s+)?side|everything\s+on\s+(?:the\s+)?side|todo\s+aparte|tod[oa]s?\s+al\s+lado|todo\s+por\s+separado)\b/i.test(
      norm
    )
  const hasCream = /\b(?:sour\s*cream|cream|crema)\b/i.test(norm)
  const hasGuac = /\b(?:guacamole|guac|aguacate|avocado)\b/i.test(norm)
  const hasCheese = /\b(?:nacho\s+cheese|cheese|queso)\b/i.test(norm)
  const hasAnyItem = hasCream || hasGuac || hasCheese

  // "sí / igual / same" cuando el cerebro preguntó "¿En estos también quiere X aparte?"
  if (
    isFollowUpPending &&
    previous &&
    !hasAnyItem &&
    !mentionsTop &&
    !mentionsSide &&
    /^(?:si|yes|yeah|yep|yup|claro|sure|igual|mismo|same|same\s+way|please|por\s+favor|asi|tambien|too)[.!,\s]*$/i.test(
      norm
    )
  ) {
    return {
      specified: true,
      allOnTop: previous.onSide.length === 0,
      allOnSide: previous.allOnSide,
      onSide: [...previous.onSide],
      usedSameAsPrevious: true,
    }
  }

  // "no" en seguimiento de "¿también aparte?" o "normal"
  if (
    isFollowUpPending &&
    previous &&
    previous.onSide.length > 0 &&
    !hasAnyItem &&
    !mentionsSide &&
    /^(?:no|nope|nah|no\s+gracias|no\s+thank\s+you|normal|regular)[.!,\s]*$/i.test(norm)
  ) {
    return {
      specified: true,
      allOnTop: true,
      allOnSide: false,
      onSide: [],
      usedSameAsPrevious: false,
    }
  }

  // Respuesta mixta específica: ej. "solo guacamole aparte", "crema y guacamole aparte", "cheese on top, guac on the side",
  // "el queso y la carne adentro, aguacate y crema aparte" (Fix 4:24 PM bb7416ec)
  if (mentionsSide && hasAnyItem && !mentionsAllSide) {
    const gapBetween = '(?:\\s+(?:y|e|and|con|with|lo|la|el|the|carne|meat|totopos|chips)){0,4}'
    const topWords = '(?:encima|arriba|on\\s+top|on\\s+the\\s+chips|adentro|dentro|inside)'
    const creamOnTop = new RegExp(`\\b(?:crema|sour\\s*cream|cream)${gapBetween}\\s+${topWords}\\b`, 'i').test(norm)
    const guacOnTop = new RegExp(`\\b(?:guacamole|guac|aguacate|avocado)${gapBetween}\\s+${topWords}\\b`, 'i').test(norm)
    const cheeseOnTop = new RegExp(`\\b(?:queso|cheese)${gapBetween}\\s+${topWords}\\b`, 'i').test(norm)
    const picked: NachosTopping[] = []
    if (hasCream && !creamOnTop) {
      picked.push('sour_cream')
    }
    if (hasGuac && !guacOnTop) {
      picked.push('guacamole')
    }
    if (hasCheese && !cheeseOnTop) {
      picked.push('cheese')
    }
    if (picked.length > 0) {
      const deduped = dedupeToppings(picked)
      return {
        specified: true,
        allOnTop: false,
        allOnSide: deduped.length === 3,
        onSide: deduped,
        usedSameAsPrevious: false,
      }
    }
  }

  // "todo aparte" / "on the side" (sin item específico)
  if (mentionsAllSide || (mentionsSide && !hasAnyItem && !mentionsTop)) {
    return {
      specified: true,
      allOnTop: false,
      allOnSide: true,
      onSide: [...ALL_TOPPINGS],
      usedSameAsPrevious: false,
    }
  }

  // "todo encima" / "on top" / "on the chips" / "adentro"
  if (mentionsTop && !mentionsSide) {
    return {
      specified: true,
      allOnTop: true,
      allOnSide: false,
      onSide: [],
      usedSameAsPrevious: false,
    }
  }

  // Solo si ya estamos dentro del pending de nachos y dicen "todo normal" / "regular"
  if (isFollowUpPending && /^(?:normal|regular|todo|todo\s+normal|everything|all)[.!,\s]*$/i.test(norm)) {
    return {
      specified: true,
      allOnTop: true,
      allOnSide: false,
      onSide: [],
      usedSameAsPrevious: false,
    }
  }

  return { specified: false, allOnTop: false, allOnSide: false, onSide: [], usedSameAsPrevious: false }
}
