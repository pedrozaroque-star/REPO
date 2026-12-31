/**
 * @module services/kore-native/engine/sub-order-state
 * @description Máquina de estados determinista y utilidades puras para órdenes separadas (`1..4`,
 *   `expectedSubOrders` / `activeSubOrder`) en el motor nativo `TEG-KoreNative v1.6.0` (Tacos Gavilan).
 *
 * @businessRules
 * - Módulo puro sin estado global ni dependencias internas (nivel 0 del DAG acíclico).
 * - Soporta de `1` hasta `MAX_SUB_ORDERS = 4` órdenes separadas por vehículo (`1 -> 2 -> 3 -> 4`) usando
 *   el campo estructurado `line.subOrder` (`undefined` equivale a `1`) en lugar de contaminar `line.notes`
 *   con `[Orden 1]` / `[Orden 2]` (preservando al 100 % el anti-duplicado `#1165`).
 * - Exporta `NEXT_SUBORDER_RE` para que `services/kore-native/engine/index.ts` detecte `"otra orden"` /
 *   `"give me another order"` sin re-enviar a ventanilla incluso tras confirmar la Orden 1.
 * - Respeta `S3` (`v1.5.9`/`v1.6.0`): jamás cierra la sesión mientras `activeSubOrder < expectedSubOrders`;
 *   permite cancelar sub-órdenes posteriores vía `CANCEL_SPLIT_ORDER_2_RE`.
 * - En español mantiene trato formal (`usted`) y evita iniciar frases con `"Listo"` / `"Ok"` / `"Sale"`.
 *
 * @dataFlow
 * - Consumido por `order-brain.ts`, `fast-paths.ts` e `index.ts`.
 *
 * @notes
 * - Evolución `v1.6.0`: reemplaza el par booleano `[Orden 1]`/`[Orden 2]` por `expectedSubOrders`/`activeSubOrder` (`1..4`)
 *   manteniendo 100 % de retrocompatibilidad con `stripSplitTag` y etiquetas legacy en `line.notes`.
 * - `v1.6.38` (`P1-1`, `#213`): agrega *negative lookahead* `(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)` tras `ordenes`/`órdenes`/`orders`/`pedidos`
 *   para que frases de porciones/acompañamientos (`"dos órdenes de frijoles"`, `"una orden de arroz"`, `"two orders of tacos"`) jamás abran la Orden #2.
 * - `v1.7.0` (`§D.2`, `#153 #6`): `stripMenuPortionOrderPhrases` limpia porciones de menú con calificadores intermedios
 *   (`"dos órdenes chicas de frijoles"`, `"una orden más de arroz"`, `"una orden de tortillas"`, `"una orden de carne"`),
 *   frases de recolección (`"vengo por una orden"`) y `"por separado"` de salsas/ingredientes antes de evaluar sub-órdenes.
 */

import {
  computeKoreTotals,
  formatKoreSpokenUsdEs,
  formatKoreUsd,
  type KoreOrderLine,
  type KoreOrderState,
} from '../../../lib/drive-thru-kore-order'
import type { KoreLang } from './types'

export const MAX_SUB_ORDERS = 4

export type SubOrderNum = 1 | 2 | 3 | 4
export type SubOrderIndex = SubOrderNum | null

export interface SubOrderState {
  expectedSubOrders: SubOrderNum
  activeSubOrder: SubOrderNum
  /** Derivado retrocompatible (`expectedSubOrders >= 2`). */
  splitOrdersRequested: boolean
  /** Derivado retrocompatible (`activeSubOrder` cuando `expectedSubOrders >= 2`, si no `null`). */
  activeSplitOrderIndex: SubOrderIndex
}

export const SPLIT_ORDER_1_CUE_RE =
  /\b(?:(?:dos|2|two|tres|3|three|cuatro|4|four)\s+(?:[oó]rdenes|orders|pedidos)\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)(?:\s+separad[oa]s?|\s+por\s+separado)?|(?:separate|two|three|four)\s+orders?\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|[oó]rdenes\s+separadas\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|por\s+separado|primera\s+[oó]rden\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|first\s+order\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|[oó]rden\s*(?:#\s*)?(?:1|uno)\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|order\s*(?:#\s*)?(?:1|one)\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+))\b/i

/**
 * Detecta la intención explícita de pasar a otra / siguiente orden separada (`#1162/#1165`, `1->2->3->4`).
 * Se exporta para reutilizarlo también en `services/kore-native/engine/index.ts` (blindaje defensa-con-defensa).
 * Excluye explícitamente frases de cancelación (`"cancelar la segunda orden"`, `"no second order"`, `"solo la primera"`).
 */
export const NEXT_SUBORDER_RE =
  /^(?!.*\b(?:cancel(?:ar|a|e)?|ya\s+no\s+quiero|no\s+quiero\s+(?:la\s+|otra\s+)?(?:segunda|tercera|cuarta|otra)|skip|sin\s+la\s+(?:segunda|tercera|cuarta)|nada\s+(?:para|en)\s+la\s+(?:segunda|tercera|cuarta|orden\s+[234])|solo\s+la\s+primera|just\s+the\s+first|no\s+second(?:\s+order)?)\b).*\b(?:(?:en\s+)?(?:una\s+)?otra\s+[oó]rden\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)(?:\s+separada\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+))?|(?:una\s+)?[oó]rden\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)\s+(?:m[aá]s|nueva|aparte|separada)\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|(?:la\s+)?(?:segunda|tercera|cuarta)\s+[oó]rden\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|(?:la\s+)?siguiente\s+[oó]rden\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|[oó]rden\s*(?:#\s*)?(?:2|3|4|dos|tres|cuatro)\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|(?:another|one\s+more|new|next|second|third|fourth)\s+orders?\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|separate\s+orders?\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)(?:\s+(?:two|2|three|3|four|4))?|order\s*(?:#\s*)?(?:2|3|4|two|three|four)\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+))\b/i

export const SPLIT_ORDER_2_CUE_RE = NEXT_SUBORDER_RE

export const CANCEL_SPLIT_ORDER_2_RE =
  /\b(?:cancelar?\s+la\s+(?:segunda|tercera|cuarta|orden\s*[234])|cancelar?\s+(?:orden\s*[234])|nada\s+(?:para|en)\s+la\s+(?:segunda|tercera|cuarta|orden\s*[234])|ya\s+no\s+quiero\s+la\s+(?:segunda|tercera|cuarta|orden\s*[234])|cancel\s+(?:the\s+)?(?:second|third|fourth|order\s*[234])(?:\s+order)?|no\s+(?:second|third|fourth)\s+order|skip\s+(?:the\s+)?(?:second|third|fourth|order\s*[234])(?:\s+order)?|solo\s+la\s+primera(?:\s+orden)?|just\s+the\s+first(?:\s+order)?|only\s+(?:the\s+)?first\s+order)\b/i

export function clampSubOrderNum(value: unknown, fallback: SubOrderNum = 1): SubOrderNum {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const t = Math.trunc(n)
  if (t <= 1) return 1
  if (t >= MAX_SUB_ORDERS) return MAX_SUB_ORDERS
  return t as SubOrderNum
}

export function createSubOrderState(): SubOrderState {
  return {
    expectedSubOrders: 1,
    activeSubOrder: 1,
    splitOrdersRequested: false,
    activeSplitOrderIndex: null,
  }
}

export function makeSubOrderState(expected: number, active: number): SubOrderState {
  const safeActive = clampSubOrderNum(active, 1)
  const safeExpected = clampSubOrderNum(Math.max(expected, safeActive), 1)
  const splitOrdersRequested = safeExpected >= 2
  return {
    expectedSubOrders: safeExpected,
    activeSubOrder: safeActive,
    splitOrdersRequested,
    activeSplitOrderIndex: splitOrdersRequested ? safeActive : null,
  }
}

/**
 * Limpia frases donde "orden / órdenes / order / orders" o "por separado" se refieren a porciones de menú
 * ("una orden de arroz", "dos órdenes chicas de frijoles", "una orden de tortillas", "una orden de carne"),
 * recolección de pedidos ("vengo por una orden") o salsas/ingredientes aparte ("crema y guacamole por separado"),
 * evitando falsos positivos en `expectedSubOrders` (#153 #6, #174 #27).
 */
export function stripMenuPortionOrderPhrases(raw: string): string {
  return String(raw || '')
    .replace(
      /\b(?:vengo\s+por|recoger|recojo|levantar|traigo|tengo|para\s+recoger|picking\s+up|pick\s+up)\s+(?:una?\s+|la\s+|mi\s+|an?\s+|the\s+|my\s+)?(?:[oó]rden|pedido|order)\b/gi,
      ' '
    )
    .replace(
      /\b(?:(?:\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten|another|otr[ao]s?)\s+)?(?:[oó]rdenes|[oó]rden|orders?|pedidos?)(?:\s+(?:chica?s?|peque[ñn][ao]s?|mediana?s?|grandes?|m[aá]s|mas|extras?|aparte|adicional(?:es)?|regular(?:es)?|small|medium|large|more|side)){0,2}\s*,?\s*(?:de|del|of)\s+[a-záéíóúñ]+\b/gi,
      ' '
    )
    .replace(
      /\b(?:salsas?|crema|sour\s+cream|guacamole|guac|aguacate|queso|cheese|cebollas?|onions?|cilantro|limon(?:es)?|limes?|chiles?|jalape[ñn]os?|tortillas?|carnes?|arroz|rice|frijol(?:es)?|beans?|papas?|chips|todo|everything|all|toppings?|ingredientes?)\s+(?:en\s+[a-záéíóúñ]+\s+)?por\s+separado\b/gi,
      ' '
    )
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** Detecta si el cliente anunció explícitamente cuántas órdenes separadas va a hacer (`2..4`). */
export function detectRequestedSubOrderCount(rawNorm: string): SubOrderNum | null {
  const norm = stripMenuPortionOrderPhrases(rawNorm)
  if (!norm) return null
  if (/\b(?:cuatro|4|four)\s+(?:[oó]rdenes|orders|pedidos)\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)(?:\s+(?:separad[oa]s?|por\s+separado|separate))?\b/i.test(norm)) {
    return 4
  }
  if (/\b(?:tres|3|three)\s+(?:[oó]rdenes|orders|pedidos)\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)(?:\s+(?:separad[oa]s?|por\s+separado|separate))?\b/i.test(norm)) {
    return 3
  }
  if (/\b(?:dos|2|two)\s+(?:[oó]rdenes|orders|pedidos)\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)(?:\s+(?:separad[oa]s?|por\s+separado|separate))?\b/i.test(norm)) {
    return 2
  }
  if (/\b(?:[oó]rdenes\s+separadas\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|separate\s+orders\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|pedidos\s+separados\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)|por\s+separado)\b/i.test(norm)) {
    return 2
  }
  return null
}

function detectExplicitTargetSubOrder(rawNorm: string): SubOrderNum | null {
  const norm = stripMenuPortionOrderPhrases(rawNorm)
  if (!norm) return null
  if (/\b(?:cuarta\s+[oó]rden|fourth\s+order|[oó]rden\s*(?:#\s*)?(?:4|cuatro)|order\s*(?:#\s*)?(?:4|four))\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)/i.test(norm)) return 4
  if (/\b(?:tercera\s+[oó]rden|third\s+order|[oó]rden\s*(?:#\s*)?(?:3|tres)|order\s*(?:#\s*)?(?:3|three))\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)/i.test(norm)) return 3
  if (/\b(?:segunda\s+[oó]rden|second\s+order|[oó]rden\s*(?:#\s*)?(?:2|dos)|order\s*(?:#\s*)?(?:2|two))\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)/i.test(norm)) return 2
  if (/\b(?:primera\s+[oó]rden|first\s+order|[oó]rden\s*(?:#\s*)?(?:1|uno)|order\s*(?:#\s*)?(?:1|one))\b(?!\s+(?:de|del|of)\s+[a-záéíóúñ]+)/i.test(norm)) return 1
  return null
}

export function applySplitOrderCue(
  current: SubOrderState,
  rawNorm: string,
  orderStatus: KoreOrderState['status'],
  hasExistingLines = false
): { next: SubOrderState; justOpenedSecondSplitOrder: boolean; reopenOrder: boolean } {
  const norm = stripMenuPortionOrderPhrases(rawNorm)
  const curExpected = clampSubOrderNum(current.expectedSubOrders, current.splitOrdersRequested ? 2 : 1)
  const curActive = clampSubOrderNum(current.activeSubOrder, current.activeSplitOrderIndex ?? 1)

  if (CANCEL_SPLIT_ORDER_2_RE.test(norm)) {
    return {
      next: makeSubOrderState(curExpected, curActive),
      justOpenedSecondSplitOrder: false,
      reopenOrder: false,
    }
  }

  let nextExpected: SubOrderNum = curExpected
  let nextActive: SubOrderNum = curActive
  let justOpenedSecondSplitOrder = false
  let reopenOrder = false

  const requestedCount = detectRequestedSubOrderCount(norm)
  const explicitTarget = detectExplicitTargetSubOrder(norm)

  if (requestedCount !== null) {
    nextExpected = clampSubOrderNum(Math.max(curExpected, requestedCount), 2)
    nextActive = curExpected >= 2 ? curActive : 1
    if (orderStatus === 'confirmed') reopenOrder = true
  } else if (explicitTarget === 1 && curExpected >= 2) {
    nextActive = 1
  } else if (NEXT_SUBORDER_RE.test(norm)) {
    if (explicitTarget !== null && explicitTarget >= 2) {
      if (explicitTarget !== curActive) {
        justOpenedSecondSplitOrder = true
      }
      nextActive = explicitTarget
      nextExpected = clampSubOrderNum(Math.max(curExpected, explicitTarget), 2)
      if (orderStatus === 'confirmed') reopenOrder = true
    } else if (curActive < MAX_SUB_ORDERS) {
      // "otra orden" / "give me another order" / "next order"
      if (curExpected >= 2 && curActive < curExpected && hasExistingLines) {
        nextActive = clampSubOrderNum(curActive + 1, 2)
        justOpenedSecondSplitOrder = true
      } else if (hasExistingLines || orderStatus === 'confirmed') {
        nextActive = clampSubOrderNum(curActive + 1, 2)
        nextExpected = clampSubOrderNum(Math.max(curExpected, nextActive), 2)
        justOpenedSecondSplitOrder = true
        if (orderStatus === 'confirmed') reopenOrder = true
      } else {
        // Aún sin líneas en Orden 1: activar modo multi-orden sin dejar Orden 1 vacía
        nextExpected = clampSubOrderNum(Math.max(curExpected, 2), 2)
        nextActive = 1
      }
    }
  }

  return {
    next: makeSubOrderState(nextExpected, nextActive),
    justOpenedSecondSplitOrder,
    reopenOrder,
  }
}

export function parseLegacySubOrderFromNotes(notes?: string): SubOrderNum | null {
  const m = /\[Orden\s+([1-4])\]/i.exec(String(notes || '')) || /\b(?:orden|order)\s*#?\s*([1-4])\b/i.exec(String(notes || ''))
  return m ? clampSubOrderNum(m[1], 1) : null
}

export function getEffectiveLineSubOrder(line: Pick<KoreOrderLine, 'subOrder' | 'notes'>): SubOrderNum {
  if (Number.isInteger(line.subOrder) && (line.subOrder as number) >= 1 && (line.subOrder as number) <= MAX_SUB_ORDERS) {
    return line.subOrder as SubOrderNum
  }
  return parseLegacySubOrderFromNotes(line.notes) ?? 1
}

export function stripSplitTag(notes: string): string {
  return String(notes || '').replace(/\[Orden\s+[1-4]\]/gi, '').trim()
}

export function formatSplitNote(notes: string, index: SubOrderIndex): string {
  if (!index) return notes
  const tag = `[Orden ${index}]`
  const base = String(notes || '').trim()
  if (!base) return tag
  if (new RegExp(tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(base)) return base
  return `${base}; ${tag}`
}

export function getSubOrderLines(order: KoreOrderState, subOrder: number): KoreOrderState['lines'] {
  const target = clampSubOrderNum(subOrder, 1)
  return order.lines.filter((l) => getEffectiveLineSubOrder(l) === target)
}

export function getSplitOrder1Lines(order: KoreOrderState): KoreOrderState['lines'] {
  return getSubOrderLines(order, 1)
}

export function stampExistingLinesSubOrder1(lines: KoreOrderState['lines']): KoreOrderState['lines'] {
  let changed = false
  const next = lines.map((l) => {
    if (Number.isInteger(l.subOrder) && (l.subOrder as number) >= 1 && (l.subOrder as number) <= MAX_SUB_ORDERS) {
      return l
    }
    changed = true
    return { ...l, subOrder: getEffectiveLineSubOrder(l) }
  })
  return changed ? next : lines
}

function ordinalEs(n: SubOrderNum): string {
  if (n === 1) return 'primera'
  if (n === 2) return 'segunda'
  if (n === 3) return 'tercera'
  return 'cuarta'
}

function ordinalEn(n: SubOrderNum): string {
  if (n === 1) return 'first'
  if (n === 2) return 'second'
  if (n === 3) return 'third'
  return 'fourth'
}

export function buildNextSubOrderPromptReply(nextSubOrder: SubOrderNum, lang: KoreLang): string {
  return lang === 'en'
    ? `Sure! What would you like for your ${ordinalEn(nextSubOrder)} order?`
    : `Claro, ¿qué le gustaría para la ${ordinalEs(nextSubOrder)} orden?`
}

export function buildSubOrderTransitionReply(params: {
  order: KoreOrderState
  completedSubOrder: SubOrderNum
  nextSubOrder: SubOrderNum
  taxRatePct: number
  lang: KoreLang
  askedTotal: boolean
  sessionNow: Date
}): string {
  const nextOrdinalEs = ordinalEs(params.nextSubOrder)
  const completedOrdinalEs = ordinalEs(params.completedSubOrder)
  const nextOrdinalEn = ordinalEn(params.nextSubOrder)
  const completedOrdinalEn = ordinalEn(params.completedSubOrder)

  if (params.askedTotal) {
    const subLines = getSubOrderLines(params.order, params.completedSubOrder)
    const subTotals = computeKoreTotals({ ...params.order, lines: subLines }, params.taxRatePct, {
      applyTacoTuesday: true,
      now: params.sessionNow,
    })
    return params.lang === 'en'
      ? `Got it, the ${completedOrdinalEn} order with tax is ${formatKoreUsd(subTotals.totalCents)}. What would you like for your ${nextOrdinalEn} order?`
      : `Perfecto, la ${completedOrdinalEs} orden con impuesto es de ${formatKoreSpokenUsdEs(subTotals.totalCents)}. ¿Qué le gustaría para la ${nextOrdinalEs} orden?`
  }

  return params.lang === 'en'
    ? `Got it, order ${params.completedSubOrder} is set. What would you like for your ${nextOrdinalEn} order?`
    : `Perfecto, quedó la orden ${params.completedSubOrder}. ¿Qué le gustaría para la ${nextOrdinalEs} orden?`
}

export function buildSplitOrder1TransitionReply(params: {
  order: KoreOrderState
  taxRatePct: number
  lang: KoreLang
  askedTotal: boolean
  sessionNow: Date
}): string {
  return buildSubOrderTransitionReply({
    ...params,
    completedSubOrder: 1,
    nextSubOrder: 2,
  })
}

export function syncSplitOrderFromReply(current: SubOrderState, cleanReply: string): SubOrderState {
  const curExpected = clampSubOrderNum(current.expectedSubOrders, current.splitOrdersRequested ? 2 : 1)
  const curActive = clampSubOrderNum(current.activeSubOrder, current.activeSplitOrderIndex ?? 1)
  if (!current.splitOrdersRequested || curActive >= curExpected || !/\?/.test(cleanReply)) {
    return current
  }
  const nextTarget = clampSubOrderNum(curActive + 1, 2)
  const askRe =
    nextTarget === 2
      ? /\b(?:segunda\s+orden|second\s+order|orden\s+2|order\s+2)\b/i
      : nextTarget === 3
        ? /\b(?:tercera\s+orden|third\s+order|orden\s+3|order\s+3)\b/i
        : /\b(?:cuarta\s+orden|fourth\s+order|orden\s+4|order\s+4)\b/i
  if (askRe.test(cleanReply)) {
    return makeSubOrderState(curExpected, nextTarget)
  }
  return current
}
