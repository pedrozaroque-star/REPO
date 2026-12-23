/**
 * @module services/kore-native/engine/sub-order-state
 * @description Estado y utilidades puras para órdenes separadas (`[Orden 1]` / `[Orden 2]`)
 *   en el motor nativo `TEG-KoreNative` (Tacos Gavilan).
 *
 * @businessRules
 * - Módulo puro sin estado global ni dependencias internas (nivel 0 del DAG).
 * - Respeta `S3` (`v1.5.9`): jamás cierra toda la sesión antes de Orden 2 aunque el cliente pregunte el total de Orden 1;
 *   permite cancelar explícitamente Orden 2 (`CANCEL_SPLIT_ORDER_2_RE`).
 * - `stripSplitTag` evita que `[Orden 1]` desactive `fast_reaffirm_same_qty` (`#1165`).
 *
 * @dataFlow
 * - Consumido por `order-brain.ts` y `fast-paths.ts`.
 *
 * @notes
 * - Extraído de `order-brain.ts` (`v1.5.9` Parte B) manteniendo comportamiento idéntico.
 */

import {
  computeKoreTotals,
  formatKoreSpokenUsdEs,
  formatKoreUsd,
  type KoreOrderState,
} from '../../../lib/drive-thru-kore-order'
import type { KoreLang } from './types'

export type SubOrderIndex = 1 | 2 | null

export interface SubOrderState {
  splitOrdersRequested: boolean
  activeSplitOrderIndex: SubOrderIndex
}

export const SPLIT_ORDER_1_CUE_RE =
  /\b(?:dos\s+ordenes\s+separadas|ordenes\s+separadas|two\s+separate\s+orders|separate\s+orders|primera\s+orden|first\s+order)\b/i

export const SPLIT_ORDER_2_CUE_RE =
  /\b(?:segunda\s+orden|second\s+order|en\s+otra\s+orden|otra\s+orden(?:\s+separada)?|another\s+order|one\s+more\s+order|new\s+order|next\s+order|separate\s+order\s+(?:two|2)|la\s+otra\s+orden)\b/i

export const CANCEL_SPLIT_ORDER_2_RE =
  /\b(?:cancelar?\s+la\s+segunda|nada\s+(?:para|en)\s+la\s+(?:segunda|orden\s+2)|cancel\s+(?:the\s+)?second\s+order|no\s+second\s+order|skip\s+(?:the\s+)?second\s+order|solo\s+la\s+primera(?:\s+orden)?|just\s+the\s+first\s+order)\b/i

export function createSubOrderState(): SubOrderState {
  return { splitOrdersRequested: false, activeSplitOrderIndex: null }
}

export function applySplitOrderCue(
  current: SubOrderState,
  norm: string,
  orderStatus: KoreOrderState['status']
): { next: SubOrderState; justOpenedSecondSplitOrder: boolean; reopenOrder: boolean } {
  let splitOrdersRequested = current.splitOrdersRequested
  let activeSplitOrderIndex = current.activeSplitOrderIndex
  let justOpenedSecondSplitOrder = false
  let reopenOrder = false

  if (SPLIT_ORDER_1_CUE_RE.test(norm)) {
    splitOrdersRequested = true
    activeSplitOrderIndex = 1
  } else if (SPLIT_ORDER_2_CUE_RE.test(norm)) {
    if (activeSplitOrderIndex !== 2) justOpenedSecondSplitOrder = true
    splitOrdersRequested = true
    activeSplitOrderIndex = 2
    if (orderStatus === 'confirmed') reopenOrder = true
  }

  return {
    next: { splitOrdersRequested, activeSplitOrderIndex },
    justOpenedSecondSplitOrder,
    reopenOrder,
  }
}

export function stripSplitTag(notes: string): string {
  return notes.replace(/\[Orden\s+[12]\]/gi, '').trim()
}

export function formatSplitNote(notes: string, index: SubOrderIndex): string {
  if (!index) return notes
  const tag = `[Orden ${index}]`
  const base = String(notes || '').trim()
  if (!base) return tag
  if (new RegExp(tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(base)) return base
  return `${base}; ${tag}`
}

export function getSplitOrder1Lines(order: KoreOrderState): KoreOrderState['lines'] {
  return order.lines.filter(
    (l) => /\[Orden\s+1\]/i.test(l.notes || '') || !/\[Orden\s+2\]/i.test(l.notes || '')
  )
}

export function buildSplitOrder1TransitionReply(params: {
  order: KoreOrderState
  taxRatePct: number
  lang: KoreLang
  askedTotal: boolean
  sessionNow: Date
}): string {
  if (params.askedTotal) {
    const order1Lines = getSplitOrder1Lines(params.order)
    const t1Totals = computeKoreTotals({ ...params.order, lines: order1Lines }, params.taxRatePct, {
      applyTacoTuesday: true,
      now: params.sessionNow,
    })
    return params.lang === 'en'
      ? `Got it, the first order with tax is ${formatKoreUsd(t1Totals.totalCents)}. What would you like for your second order?`
      : `Perfecto, la primera orden con impuesto es de ${formatKoreSpokenUsdEs(t1Totals.totalCents)}. ¿Qué le gustaría para la segunda orden?`
  }
  return params.lang === 'en'
    ? 'Got it for the first order! What would you like for your second order?'
    : 'Perfecto para la primera orden. ¿Qué le gustaría para la segunda orden?'
}

export function syncSplitOrderFromReply(current: SubOrderState, cleanReply: string): SubOrderState {
  if (
    current.splitOrdersRequested &&
    current.activeSplitOrderIndex === 1 &&
    /\b(?:segunda\s+orden|second\s+order)\b/i.test(cleanReply) &&
    /\?/.test(cleanReply)
  ) {
    return { ...current, activeSplitOrderIndex: 2 }
  }
  return current
}
