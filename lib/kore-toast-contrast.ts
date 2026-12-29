/**
 * @module lib/kore-toast-contrast
 * @description Motor puro, determinista e isomórfico de conciliación forense entre sesiones de voz
 *   de "Kore Drive-Thru" y tickets reales de Toast POS para Tacos Gavilan.
 *   Empareja por `store_id`, `business_date` (`America/Los_Angeles` `06:00 AM–05:59 AM PT`), ventana
 *   temporal estricta y similitud ponderada de ítems/monto/número de check, rechazando falsos empates
 *   entre carros pegados. Calcula `diff_json` estructurado y clasifica la causa raíz exacta.
 *
 * @businessRules
 * - **Día laboral oficial Tacos Gavilan**: `America/Los_Angeles` de `06:00:00 AM` a `05:59:59 AM` del
 *   día siguiente; el turno PM inicia a las `17:00` (`5:00 PM PT`). Respeta cambios PST/PDT sin deriva UTC.
 * - **Protocolo Toast API (alineado 100% con `lib/toast-api.ts:880-945`)**: los subtotales de Toast se
 *   calculan exclusivamente sobre `selections` no anuladas ni diferidas (salvo Gift Cards):
 *   `itemPrice = sel.price - (taxInclusion === 'INCLUDED' ? sel.tax : 0)` (ya trae descuentos de ítem,
 *   evitando doble descuento!), menos `check.appliedDiscounts[].amount`, menos
 *   `sel.refundDetails?.refundAmount` (fallback `sel.refund?.refundAmount`), menos `unlinkedRefundDollars`,
 *   en centavos enteros USD (jamás `"pesos"` ni `"MXN"` ni totales de cabecera).
 * - **Anti-falsos empates (back-to-back cars)**:
 *   * Asignación global por puntuación descendente (no primero-que-llega).
 *   * Rechaza como `ambiguous_rejected` cuando dos candidatos compiten dentro de un margen estrecho
 *     (`< ambiguityMargin`) y cercanía temporal (`< ambiguityWindowMs`) con carritos indistinguibles.
 * - **Causas raíz (`ReconciliationRootCause`)**: `audio_snr_low`, `asr_phonetic_miss`, `cart_logic_bug`,
 *   `modifier_scope_miss`, `policy_gap`, `cashier_override_or_upsell`, `unmatched_toast`, `exact_match`.
 * - **Aritmética segura**: ninguna división produce `NaN`, `Infinity` ni `0/0`.
 * - **Sucursales LA #5, #6, #7**: usa `formatCustomerStoreName` para etiquetas de cara al cliente cuando
 *   aplica; mantiene `store_id` numérico internamente.
 *
 * @dataFlow
 * - `app/api/drive-thru/kore/reconciliation/route.ts` / CLI / tests -> `reconcileKoreSessionsWithToast()`
 *   -> `ReconciliationResult[]` + `summarizeReconciliations()` -> persistencia aditiva opcional en
 *   `public.kore_toast_reconciliations` y entrada a `lib/kore-self-learning-pipeline.ts`.
 *
 * @notes
 * - Módulo 100% puro sin dependencias de Node/Supabase/red (seguro en navegador, servidor y tests `tsx`).
 * - `Intl.DateTimeFormat` en Node/ICU puede devolver hora `'24'` en medianoche con `h23`; se normaliza a `0`.
 * - `Tripa` está descontinuada permanentemente en Tacos Gavilan: si aparece en un ticket/petición se
 *   clasifica como `policy_gap` sin tratarla como proteína activa.
 */

import { formatCustomerStoreName } from './customer-store-names'

export const KORE_CONTRAST_VERSION = '1.0.0'
export const PACIFIC_TIMEZONE = 'America/Los_Angeles'
export const BUSINESS_DAY_START_HOUR_PT = 6
export const PM_SHIFT_START_HOUR_PT = 17

export type ReconciliationMatchStatus =
  | 'exact_match'
  | 'partial_match'
  | 'unmatched_kore'
  | 'unmatched_toast'
  | 'ambiguous_rejected'
  | 'empty_turn'

export type ReconciliationRootCause =
  | 'audio_snr_low'
  | 'asr_phonetic_miss'
  | 'cart_logic_bug'
  | 'modifier_scope_miss'
  | 'policy_gap'
  | 'cashier_override_or_upsell'
  | 'unmatched_toast'
  | 'exact_match'

export type ShiftPeriodPt = 'AM' | 'PM'

export interface KoreContrastLine {
  name: string
  quantity: number
  unitPriceCents?: number
  totalPriceCents?: number
  modifiers?: string[]
  notes?: string | null
  meat?: string | null
}

export interface AudioQualityMetricsInput {
  sampleRateHz?: number | null
  channels?: number | null
  durationMs?: number | null
  peakDbFs?: number | null
  rmsDbFs?: number | null
  noiseFloorDbFs?: number | null
  clippingPct?: number | null
  snrDb?: number | null
  hum60HzDb?: number | null
  hum120HzDb?: number | null
  hum180HzDb?: number | null
  tone666_7HzDb?: number | null
  dcOffset?: number | null
  echoSuspect?: boolean
  truncated?: boolean
}

export interface AudioQualityEvaluation {
  softVoice: boolean
  clipped: boolean
  noisy: boolean
  echoSuspect: boolean
  truncated: boolean
  hum60Detected: boolean
  tone666_7Detected: boolean
  flags: string[]
  hasSevereAudioIssue: boolean
}

export interface KoreContrastSession {
  id: string
  storeId: number
  businessDate?: string
  lane?: 1 | 2 | null
  startedAt: string
  endedAt?: string | null
  lang?: 'es' | 'en' | null
  outcome?: string | null
  model?: string | null
  engineVersion?: string | null
  subtotalCents: number
  lines: KoreContrastLine[]
  audioPath?: string | null
  audioSha256?: string | null
  primaryTranscript?: string | null
  dualEarTranscript?: string | null
  checkNumberHint?: string | null
  cashierIntervention?: boolean
  audioQuality?: AudioQualityMetricsInput | null
}

export interface ToastContrastSelection {
  displayName: string
  quantity?: number
  /** `sel.price` en Toast API v2 ya incluye descuentos a nivel ítem. */
  price?: number
  /** `sel.preDiscountPrice` opcional (solo para auditoría de descuentos de ítem). */
  preDiscountPrice?: number
  tax?: number
  taxInclusion?: string
  deferred?: boolean
  toastGiftCard?: boolean
  voided?: boolean
  /** Fallback heredado solo cuando no viene `refundDetails`. */
  refundDetails?: { refundAmount?: number; taxRefundAmount?: number } | null
  refund?: { refundAmount?: number } | null
  /** Descuentos de ítem opcionales; NO se restan otra vez de `sel.price` (evita doble descuento). */
  appliedDiscounts?: Array<{ amount?: number; discountAmount?: number }>
  modifiers?: Array<{ displayName?: string; name?: string; voided?: boolean }> | string[]
}

export interface ToastContrastOrder {
  guid: string
  storeId: number
  businessDate?: string
  checkNumber: string
  diningOptionName: string
  openedAt: string
  closedAt: string
  voided?: boolean
  /** Descuentos a nivel de check (`check.appliedDiscounts[].amount`). */
  checkAppliedDiscounts?: Array<{ amount?: number; discountAmount?: number }>
  unlinkedRefundDollars?: number
  /** Selecciones crudas de Toast para aplicar la fórmula exacta Net Sales. */
  selections?: ToastContrastSelection[]
  /** Si el caller ya calculó el subtotal con `computeToastCheckNetCents`, se acepta como fallback. */
  subtotalCents?: number
}

export interface NormalizedOrderLine {
  rawName: string
  canonicalDishKey: string
  family: string
  meat: string | null
  tier: 'regular' | 'super' | null
  size: 'medium' | 'large' | 'box96' | null
  quantity: number
  unitPriceCents: number
  modifiers: string[]
  notes: string
}

export interface ReconciliationItemDiff {
  rawName: string
  canonicalDishKey: string
  quantity: number
  unitPriceCents?: number
  modifiers?: string[]
}

export interface WrongMeatDiff {
  family: string
  quantity: number
  koreMeat: string
  toastMeat: string
  koreItemName: string
  toastItemName: string
}

export interface QuantityMismatchDiff {
  canonicalDishKey: string
  koreQty: number
  toastQty: number
  itemName: string
}

export interface ModifierDiff {
  canonicalDishKey: string
  itemName: string
  missingModifiers: string[]
  extraModifiers: string[]
}

export interface ReconciliationDiff {
  missingItems: ReconciliationItemDiff[]
  extraItems: ReconciliationItemDiff[]
  wrongMeatItems: WrongMeatDiff[]
  quantityMismatches: QuantityMismatchDiff[]
  modifierDiffs: ModifierDiff[]
  priceDeltaCents: number | null
  priceDeltaUsd: string | null
  itemMatchRate: number
  policyFlags: string[]
  asrEvidence: string[]
}

export interface ReconciliationOptions {
  /** Ventana máxima antes de `session.endedAt` para aceptar un cierre Toast (default `-120_000 ms`). */
  minWindowOffsetMs?: number
  /** Ventana máxima después de `session.endedAt` para aceptar un cierre Toast (default `+900_000 ms` = 15 min). */
  maxWindowOffsetMs?: number
  /** Confianza mínima ponderada para aceptar un empate (default `0.58`). */
  minMatchConfidence?: number
  /** Margen mínimo sobre el 2.º competidor cuando ambos están cerca en tiempo (default `0.06`). */
  ambiguityMargin?: number
  /** Ventana en ms para considerar que dos tickets/sesiones son carros pegados ambiguos (default `120_000 ms`). */
  ambiguityTimeGapMs?: number
}

export interface ReconciliationResult {
  storeId: number
  customerStoreLabel: string
  businessDate: string
  koreSessionId: string | null
  lane: 1 | 2 | null
  sessionStartedAt: string | null
  sessionEndedAt: string | null
  audioPath: string | null
  audioSha256: string | null
  primaryTranscript: string | null
  dualEarTranscript: string | null
  koreOutcome: string | null
  koreSubtotalCents: number
  koreTicketSnapshot: { lines: NormalizedOrderLine[]; subtotalCents: number; itemCount: number }
  toastOrderGuid: string | null
  toastCheckNumber: string | null
  toastDiningOption: string | null
  toastOpenedAt: string | null
  toastClosedAt: string | null
  toastSubtotalCents: number | null
  toastTicketSnapshot: { lines: NormalizedOrderLine[]; subtotalCents: number; itemCount: number } | null
  subtotalDeltaCents: number | null
  diff: ReconciliationDiff
  matchStatus: ReconciliationMatchStatus
  matchConfidence: number
  timeDeltaMs: number | null
  rootCause: ReconciliationRootCause
  rootCauseReason: string
  engineVersion: string | null
  audioEvaluation: AudioQualityEvaluation | null
}

export interface ReconciliationSummary {
  totalRecords: number
  matchedSessions: number
  exactMatches: number
  partialMatches: number
  ambiguousRejected: number
  unmatchedKore: number
  unmatchedToast: number
  emptyTurns: number
  exactMatchRatePct: number
  matchCoveragePct: number
  avgConfidence: number
  totalAbsDeltaCents: number
  totalAbsDeltaUsd: string
  byRootCause: Record<ReconciliationRootCause, number>
}

// ---------------------------------------------------------------------------
// Utilidades numéricas seguras (cero 0/0, NaN, Infinity)
// ---------------------------------------------------------------------------

export function safeRatio(numerator: number, denominator: number, fallback = 0): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return fallback
  }
  const value = numerator / denominator
  if (!Number.isFinite(value)) return fallback
  return value
}

export function safeRatePct(numerator: number, denominator: number, decimals = 1): number {
  const ratio = safeRatio(numerator, denominator, 0)
  const clamped = Math.min(1, Math.max(0, ratio))
  const factor = 10 ** Math.max(0, Math.min(4, Math.trunc(decimals)))
  return Math.round(clamped * 100 * factor) / factor
}

export function formatUsdFromCents(cents: number | null | undefined): string {
  const safe = Number.isFinite(Number(cents)) ? Math.trunc(Number(cents)) : 0
  const sign = safe < 0 ? '-' : ''
  const abs = Math.abs(safe)
  return `${sign}$${(abs / 100).toFixed(2)} USD`
}

// ---------------------------------------------------------------------------
// Fecha laboral America/Los_Angeles (06:00 AM–05:59:59 AM PT, turno PM 17:00)
// ---------------------------------------------------------------------------

interface PacificClockParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const ptFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: PACIFIC_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

export function getPacificClockParts(input: Date | string | number): PacificClockParts {
  const dt = input instanceof Date ? input : new Date(input)
  if (!Number.isFinite(dt.getTime())) {
    throw new RangeError(`Fecha inválida para America/Los_Angeles: ${String(input)}`)
  }
  const parts = ptFormatter.formatToParts(dt)
  const map: Record<string, number> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value)
  }
  const rawHour = map.hour ?? 0
  return {
    year: map.year ?? 1970,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: rawHour === 24 ? 0 : rawHour,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  }
}

export function getPacificBusinessDateFromTimestamp(input: Date | string | number): string {
  const p = getPacificClockParts(input)
  const baseUtc = new Date(Date.UTC(p.year, p.month - 1, p.day))
  if (p.hour < BUSINESS_DAY_START_HOUR_PT) {
    baseUtc.setUTCDate(baseUtc.getUTCDate() - 1)
  }
  return baseUtc.toISOString().slice(0, 10)
}

export function getPacificShiftPeriod(input: Date | string | number): ShiftPeriodPt {
  const p = getPacificClockParts(input)
  // Día laboral: 06:00–16:59 => AM; 17:00–05:59 => PM
  if (p.hour >= BUSINESS_DAY_START_HOUR_PT && p.hour < PM_SHIFT_START_HOUR_PT) {
    return 'AM'
  }
  return 'PM'
}

export function pacificLocalToUtcIso(
  dateStr: string,
  hour: number,
  minute = 0,
  second = 0
): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new RangeError(`businessDate inválido (esperado YYYY-MM-DD): ${dateStr}`)
  }
  const [y, m, d] = dateStr.split('-').map(Number)
  let guess = Date.UTC(y, m - 1, d, hour + 8, minute, second)
  for (let i = 0; i < 4; i++) {
    const p = getPacificClockParts(guess)
    const shownUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const wantedUtc = Date.UTC(y, m - 1, d, hour, minute, second)
    const diff = wantedUtc - shownUtc
    if (diff === 0) break
    guess += diff
  }
  return new Date(guess).toISOString()
}

export function ptBusinessDayToUtcRange(businessDate: string): {
  startIso: string
  endIso: string
  pmShiftStartIso: string
} {
  const [y, m, d] = businessDate.split('-').map(Number)
  const nextUtc = new Date(Date.UTC(y, m - 1, d + 1))
  const nextDate = nextUtc.toISOString().slice(0, 10)
  return {
    startIso: pacificLocalToUtcIso(businessDate, BUSINESS_DAY_START_HOUR_PT, 0, 0),
    pmShiftStartIso: pacificLocalToUtcIso(businessDate, PM_SHIFT_START_HOUR_PT, 0, 0),
    endIso: pacificLocalToUtcIso(nextDate, BUSINESS_DAY_START_HOUR_PT, 0, 0),
  }
}

// ---------------------------------------------------------------------------
// Normalización de texto y alias de menú (sin acentos, bilingüe ES/EN)
// ---------------------------------------------------------------------------

export function normalizeContrastText(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s.&/-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const MEAT_ALIAS_RULES: Array<{ canonical: string; re: RegExp }> = [
  { canonical: 'asada', re: /\b(?:carne\s+asada|asada|ah\s+sada|azad[ao]|steak|beef)\b/ },
  { canonical: 'pastor', re: /\b(?:al\s+pastor|pastor|adobada|pasta|pastore)\b/ },
  { canonical: 'pollo', re: /\b(?:pollo|chicken|poyo|chiken)\b/ },
  { canonical: 'cabeza', re: /\b(?:cabeza|head\s+meat|cabesa)\b/ },
  { canonical: 'lengua', re: /\b(?:lengua|tongue|lengwa)\b/ },
  { canonical: 'buche', re: /\b(?:buche|booche|buchee)\b/ },
  { canonical: 'chorizo', re: /\b(?:chorizo|choriso)\b/ },
  { canonical: 'carnitas', re: /\b(?:carnitas|carnita|pork)\b/ },
  { canonical: 'milanesa', re: /\b(?:milanesa|milanessa)\b/ },
  { canonical: 'cubana', re: /\b(?:cubana)\b/ },
  { canonical: 'jamon', re: /\b(?:jamon|ham)\b/ },
  { canonical: 'salchicha', re: /\b(?:salchicha|sausage)\b/ },
  { canonical: 'queso', re: /\b(?:de\s+queso|cheese\s+(?:sope|quesadilla)|queso)\b/ },
  { canonical: 'vegetariano', re: /\b(?:vegetarian[oa]?|veggie)\b/ },
  { canonical: 'frijol', re: /\b(?:bean\s+and\s+cheese|frijol(?:es)?)\b/ },
]

const FAMILY_ALIAS_RULES: Array<{ canonical: string; re: RegExp }> = [
  { canonical: 'taco_plate', re: /\b(?:taco\s*plate|plato\s+de\s+tacos?|orden\s+de\s+(?:3|tres)\s+tacos?)\b/ },
  { canonical: 'super_nachos', re: /\b(?:super\s+nachos?|nachos?)\b/ },
  { canonical: 'burrito', re: /\b(?:burritos?|burros?)\b/ },
  { canonical: 'quesadilla', re: /\b(?:quesadillas?|kesadiyas?|quesadias?)\b/ },
  { canonical: 'mulita', re: /\b(?:mulitas?|molitas?|molidas?)\b/ },
  { canonical: 'torta', re: /\b(?:tortas?|sandwiches?)\b/ },
  { canonical: 'sope', re: /\b(?:sopes?|sope)\b/ },
  { canonical: 'plato', re: /\b(?:platos?|plate|combo\s+plate)\b/ },
  { canonical: 'taco', re: /\b(?:tacos?)\b/ },
  { canonical: 'horchata', re: /\b(?:horchatas?|huaraches?|orchatas?|rice\s+water)\b/ },
  { canonical: 'jamaica', re: /\b(?:jamaicas?|har\s*my\s*ka|ha\s*my\s*ka|ja\s*my\s*ka|hibiscus)\b/ },
  { canonical: 'pina', re: /\b(?:pina|pineapple)\b/ },
  { canonical: 'tamarindo', re: /\b(?:tamarindo|tamarind)\b/ },
  { canonical: 'limonada', re: /\b(?:limonada|lemonade)\b/ },
  { canonical: 'champurrado', re: /\b(?:champurrado|chaporrado|san\s*purrado)\b/ },
  { canonical: 'cafe_de_olla', re: /\b(?:cafe\s+de\s+(?:la\s+)?olla|mexican\s+coffee)\b/ },
  { canonical: 'coffee', re: /\b(?:regular\s+coffee|cafe\s+regular|coffee|cafe)\b/ },
  { canonical: 'coke', re: /\b(?:coca\s*cola|coca|coke|mexican\s+coke)\b/ },
  { canonical: 'sprite', re: /\b(?:sprite)\b/ },
  { canonical: 'fanta', re: /\b(?:fanta)\b/ },
  { canonical: 'jarritos', re: /\b(?:jarritos?)\b/ },
  { canonical: 'water', re: /\b(?:bottled\s+water|agua\s+de\s+botella|agua\s+embotellada|water)\b/ },
  { canonical: 'frijol_cortesia', re: /\b(?:frijol(?:es)?\s+de\s+la\s+olla|frasquitos?\s+de\s+frijol(?:es)?|vasitos?\s+de\s+frijol(?:es)?)\b/ },
  { canonical: 'cebolla_asada', re: /\b(?:cebolla\s+asada|grilled\s+onions?)\b/ },
  { canonical: 'flan', re: /\b(?:flan)\b/ },
  { canonical: 'cheesecake', re: /\b(?:cheesecake|pay\s+de\s+queso)\b/ },
]

const MODIFIER_CANONICAL_MAP: Array<{ canonical: string; re: RegExp }> = [
  { canonical: 'no_rice', re: /^(?:no|sin)\s+(?:rice|arroz)$/ },
  { canonical: 'no_beans', re: /^(?:no|sin)\s+(?:beans?|frijol(?:es)?)$/ },
  { canonical: 'no_onions', re: /^(?:no|sin)\s+(?:onions?|cebolla)$/ },
  { canonical: 'no_cilantro', re: /^(?:no|sin)\s+cilantro$/ },
  { canonical: 'no_lettuce', re: /^(?:no|sin)\s+(?:lettuce|lechuga)$/ },
  { canonical: 'no_tomato', re: /^(?:no|sin)\s+(?:tomato|tomate|jitomate)$/ },
  { canonical: 'no_cheese', re: /^(?:no|sin)\s+(?:cheese|queso)$/ },
  { canonical: 'no_sour_cream', re: /^(?:no|sin)\s+(?:sour\s*cream|crema)$/ },
  { canonical: 'no_guacamole', re: /^(?:no|sin)\s+(?:guacamole|aguacate|guac)$/ },
  { canonical: 'no_mayo', re: /^(?:no|sin)\s+(?:mayo|mayonesa)$/ },
  { canonical: 'con_lechuga', re: /^(?:(?:con|with|add)\s+)?(?:lechuga|lettuce)(?:\s+(?:arriba|adentro|on\s+top))?$/ },
  { canonical: 'lechuga_aparte', re: /^(?:lechuga\s+aparte|lettuce\s+on\s+the\s+side)$/ },
  { canonical: 'onions_cilantro', re: /^(?:onions?\s*(?:&|and|y)\s*cilantro|cebolla\s*(?:&|and|y)\s*cilantro|verdura)$/ },
  { canonical: 'con_cebolla', re: /^(?:con\s+cebolla|only\s+onions?)$/ },
  { canonical: 'con_cilantro', re: /^(?:con\s+cilantro|only\s+cilantro)$/ },
  { canonical: 'salsa_verde', re: /^(?:salsa\s+verde|green\s+salsa)$/ },
  { canonical: 'salsa_roja', re: /^(?:salsa\s+roja|red\s+salsa)$/ },
  { canonical: 'pickled_jalapenos', re: /^(?:pickled\s+jalapenos?|jalapenos?(?:\s+en\s+vinagre)?|chiles?\s+(?:curtidos?|en\s+vinagre))$/ },
  { canonical: 'limes', re: /^(?:limes?|limon(?:es)?)$/ },
  { canonical: 'guacamole', re: /^(?:(?:con|with|add|extra)\s+)?(?:guacamole|aguacate|guac)$/ },
  { canonical: 'sour_cream', re: /^(?:(?:con|with|add|extra)\s+)?(?:sour\s*cream|crema)$/ },
  { canonical: 'jack_cheese', re: /^(?:(?:con|with|add|extra)\s+)?(?:jack\s+)?(?:cheese|queso)$/ },
  { canonical: 'double_meat', re: /^(?:double\s+meat|doble\s+carne|extra\s+(?:meat|carne|asada|pastor|pollo))$/ },
  { canonical: 'queso_on_chips', re: /^(?:queso\s+on\s+the\s+chips|cheese\s+on\s+the\s+chips)$/ },
  { canonical: 'queso_on_side', re: /^(?:queso\s+on\s+the\s+side|queso\s+aparte|cheese\s+on\s+the\s+side)$/ },
  { canonical: 'corn_tortillas', re: /^(?:corn\s+tortillas?|tortillas?\s+de\s+maiz)$/ },
  { canonical: 'flour_tortillas', re: /^(?:flour\s+tortillas?|tortillas?\s+de\s+harina)$/ },
  { canonical: 'partido_en_dos', re: /^(?:partido\s+en\s+dos|partido\s+por\s+la\s+mitad|cut\s+in\s+half)$/ },
]

const POLICY_GAP_ITEM_RE =
  /\b(?:tripa|tripas|dr\.?\s*pepper|pepsi|churros?|birria|suadero|panza|menudo|pozole|tamal(?:es)?|french\s+fries|papas\s+fritas|pastel(?:es)?\s+de\s+cumpleanos|birthday\s+cake|orange\s+juice|jugo\s+de\s+naranja|apple\s+juice|ebt|calfresh|champurrado\s+(?:medium|large|small|mediano|grande)|cafe\s+de\s+olla\s+(?:medium|large|small|mediano|grande)|condiment(?:o|os)?\s+extra\s+proactiv)\b/

export function canonicalizeModifierName(raw: unknown): string {
  const norm = normalizeContrastText(raw).replace(/\s+/g, ' ').trim()
  if (!norm) return ''
  for (const rule of MODIFIER_CANONICAL_MAP) {
    if (rule.re.test(norm)) return rule.canonical
  }
  return norm.replace(/\s+/g, '_')
}

export function detectNormalizedMeat(normText: string): string | null {
  for (const rule of MEAT_ALIAS_RULES) {
    if (rule.re.test(normText)) return rule.canonical
  }
  return null
}

export function detectNormalizedFamily(normText: string): string {
  for (const rule of FAMILY_ALIAS_RULES) {
    if (rule.re.test(normText)) return rule.canonical
  }
  return normText.split(' ').slice(0, 3).join('_') || 'unknown_item'
}

export function normalizeOrderLine(line: KoreContrastLine): NormalizedOrderLine {
  const rawName = String(line.name || '').trim()
  const norm = normalizeContrastText(rawName)
  const family = detectNormalizedFamily(norm)
  const isBeverageOrDessert = new Set([
    'horchata', 'jamaica', 'pina', 'tamarindo', 'limonada', 'champurrado', 'cafe_de_olla',
    'coffee', 'coke', 'sprite', 'fanta', 'jarritos', 'water', 'flan', 'cheesecake',
    'frijol_cortesia', 'cebolla_asada',
  ]).has(family)
  const explicitMeat = line.meat ? normalizeContrastText(line.meat) : null
  const meat = isBeverageOrDessert ? null : (explicitMeat ? detectNormalizedMeat(explicitMeat) || explicitMeat : detectNormalizedMeat(norm))

  let tier: 'regular' | 'super' | null = null
  if (family === 'burrito' || family === 'quesadilla' || family === 'mulita') {
    if (/\b(?:super|supreme|supremo)\b/.test(norm)) tier = 'super'
    else tier = 'regular'
  }

  let size: 'medium' | 'large' | 'box96' | null = null
  if (isBeverageOrDessert && family !== 'flan' && family !== 'cheesecake') {
    if (/\b(?:96\s*oz|box|caja|olla|galon|gallon)\b/.test(norm)) size = 'box96'
    else if (/\b(?:large|grande|32\s*oz|lrg)\b/.test(norm)) size = 'large'
    else if (/\b(?:medium|mediano|mediana|22\s*oz|regular|chica|small|med)\b/.test(norm)) size = 'medium'
  }

  const keyParts = [family]
  if (tier) keyParts.push(tier)
  if (size) keyParts.push(size)
  if (meat) keyParts.push(meat)

  const qtyRaw = Number(line.quantity)
  const quantity = Number.isFinite(qtyRaw) && qtyRaw > 0 ? Math.max(1, Math.round(qtyRaw)) : 1
  const unitCentsRaw = Number(line.unitPriceCents)
  const unitPriceCents = Number.isFinite(unitCentsRaw) && unitCentsRaw >= 0 ? Math.round(unitCentsRaw) : 0

  const modifiers = Array.from(
    new Set(
      (Array.isArray(line.modifiers) ? line.modifiers : [])
        .map((m) => canonicalizeModifierName(m))
        .filter(Boolean)
    )
  ).sort()

  return {
    rawName,
    canonicalDishKey: keyParts.join(':'),
    family,
    meat,
    tier,
    size,
    quantity,
    unitPriceCents,
    modifiers,
    notes: normalizeContrastText(line.notes || ''),
  }
}

// ---------------------------------------------------------------------------
// Fórmula oficial Toast API por selecciones (en centavos enteros USD)
// ---------------------------------------------------------------------------

/**
 * Calcula Net Sales exacto de un check de Toast POS alineado con `lib/toast-api.ts:880-945`:
 * - Omite ítems `voided` y `deferred` (salvo Gift Cards).
 * - Si `sel.taxInclusion === 'INCLUDED'`, descuenta `sel.tax` de `sel.price`.
 * - NO vuelve a restar `sel.appliedDiscounts` porque `sel.price` en Toast v2 ya es neto de descuento de ítem.
 * - Resta descuentos de check (`checkAppliedDiscounts[].amount`), reembolsos por ítem
 *   (`sel.refundDetails?.refundAmount`, fallback `sel.refund?.refundAmount`) y `unlinkedRefundDollars`.
 */
export function computeToastCheckNetCents(
  selections: ToastContrastSelection[] | undefined,
  unlinkedRefundDollars = 0,
  checkAppliedDiscounts?: Array<{ amount?: number; discountAmount?: number }>
): number {
  let checkItemNetDollars = 0
  let checkItemRefundDollars = 0
  if (Array.isArray(selections)) {
    for (const sel of selections) {
      if (!sel || sel.voided) continue
      const isGiftCard =
        Boolean(sel.toastGiftCard) || /gift\s*card/i.test(String(sel.displayName || ''))
      if (sel.deferred && !isGiftCard) continue
      if (isGiftCard) continue // Gift card load no es Net Sales

      const rawPrice = Number(sel.price)
      let itemPrice = Number.isFinite(rawPrice) ? rawPrice : 0
      if (sel.taxInclusion === 'INCLUDED') {
        const taxAmt = Number(sel.tax)
        if (Number.isFinite(taxAmt)) itemPrice -= taxAmt
      }
      const rawRefund = sel.refundDetails?.refundAmount ?? sel.refund?.refundAmount
      const safeRefund = Number.isFinite(Number(rawRefund)) ? Number(rawRefund) : 0
      checkItemNetDollars += itemPrice
      checkItemRefundDollars += safeRefund
    }
  }
  const checkLevelDiscounts = Array.isArray(checkAppliedDiscounts)
    ? checkAppliedDiscounts.reduce((sum, d) => {
        const amt = Number(d?.amount ?? d?.discountAmount)
        return sum + (Number.isFinite(amt) ? amt : 0)
      }, 0)
    : 0
  const safeUnlinked = Number.isFinite(Number(unlinkedRefundDollars)) ? Number(unlinkedRefundDollars) : 0
  const netDollars = checkItemNetDollars - checkLevelDiscounts - checkItemRefundDollars - safeUnlinked
  const cents = Math.round(netDollars * 100)
  return Number.isFinite(cents) ? Math.max(0, cents) : 0
}

function normalizeToastLines(order: ToastContrastOrder): NormalizedOrderLine[] {
  if (!Array.isArray(order.selections)) return []
  const out: NormalizedOrderLine[] = []
  for (const sel of order.selections) {
    if (!sel || sel.voided) continue
    const modsRaw: string[] = []
    if (Array.isArray(sel.modifiers)) {
      for (const m of sel.modifiers) {
        if (typeof m === 'string') {
          modsRaw.push(m)
        } else if (m && !m.voided) {
          modsRaw.push(String(m.displayName || m.name || ''))
        }
      }
    }
    const price = Number(sel.price)
    const qty = Number(sel.quantity)
    const safeQty = Number.isFinite(qty) && qty > 0 ? Math.round(qty) : 1
    const unitPriceCents = Number.isFinite(price) && price >= 0 ? Math.round((price / safeQty) * 100) : 0
    out.push(
      normalizeOrderLine({
        name: sel.displayName,
        quantity: safeQty,
        unitPriceCents,
        modifiers: modsRaw,
      })
    )
  }
  return out
}

// ---------------------------------------------------------------------------
// Evaluación determinista de calidad de audio
// ---------------------------------------------------------------------------

export function evaluateAudioQualityFlags(
  metrics: AudioQualityMetricsInput | null | undefined
): AudioQualityEvaluation | null {
  if (!metrics) return null
  const num = (v: number | null | undefined): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null

  const peakDbFs = num(metrics.peakDbFs)
  const rmsDbFs = num(metrics.rmsDbFs)
  const noiseFloorDbFs = num(metrics.noiseFloorDbFs)
  const clippingPct = num(metrics.clippingPct)
  const snrDb = num(metrics.snrDb)
  const hum60 = num(metrics.hum60HzDb)
  const hum120 = num(metrics.hum120HzDb)
  const hum180 = num(metrics.hum180HzDb)
  const tone666 = num(metrics.tone666_7HzDb)
  const durationMs = num(metrics.durationMs)

  const softVoice =
    (rmsDbFs !== null && rmsDbFs <= -32) || (peakDbFs !== null && peakDbFs <= -20)
  const clipped =
    (clippingPct !== null && clippingPct >= 1.5) || (peakDbFs !== null && peakDbFs >= -0.2)
  const noisy =
    (snrDb !== null && snrDb < 10) || (noiseFloorDbFs !== null && noiseFloorDbFs >= -35)
  const echoSuspect = metrics.echoSuspect === true
  const truncated =
    metrics.truncated === true || (durationMs !== null && durationMs > 0 && durationMs < 1_500)
  const hum60Detected =
    (hum60 !== null && hum60 >= -45) ||
    (hum120 !== null && hum120 >= -48) ||
    (hum180 !== null && hum180 >= -50)
  const tone666_7Detected = tone666 !== null && tone666 >= -42

  const flags: string[] = []
  if (softVoice) flags.push('soft_voice')
  if (clipped) flags.push('clipped')
  if (noisy) flags.push('noisy')
  if (echoSuspect) flags.push('echo_suspect')
  if (truncated) flags.push('truncated')
  if (hum60Detected) flags.push('hum_60_120_180hz')
  if (tone666_7Detected) flags.push('tone_666_7hz_hme')

  const hasSevereAudioIssue =
    (snrDb !== null && snrDb < 10) ||
    (clippingPct !== null && clippingPct >= 1.5) ||
    softVoice ||
    echoSuspect ||
    truncated

  return {
    softVoice,
    clipped,
    noisy,
    echoSuspect,
    truncated,
    hum60Detected,
    tone666_7Detected,
    flags,
    hasSevereAudioIssue,
  }
}

// ---------------------------------------------------------------------------
// Distancia de Levenshtein + similitud de ítems y cálculo de diff estructurado
// ---------------------------------------------------------------------------

function levenshteinDistance(a: string, b: string): number {
  const s = a
  const t = b
  if (s === t) return 0
  if (!s.length) return t.length
  if (!t.length) return s.length
  const prev = new Array<number>(t.length + 1)
  const curr = new Array<number>(t.length + 1)
  for (let j = 0; j <= t.length; j++) prev[j] = j
  for (let i = 1; i <= s.length; i++) {
    curr[0] = i
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= t.length; j++) prev[j] = curr[j]
  }
  return prev[t.length]
}

function arePhoneticallyClose(a: string, b: string): boolean {
  const na = normalizeContrastText(a)
  const nb = normalizeContrastText(b)
  if (!na || !nb || na === nb) return false
  const dist = levenshteinDistance(na, nb)
  const maxLen = Math.max(na.length, nb.length)
  return dist <= 2 || safeRatio(maxLen - dist, maxLen, 0) >= 0.65
}

function aggregateByKey(lines: NormalizedOrderLine[]): Map<string, NormalizedOrderLine> {
  const map = new Map<string, NormalizedOrderLine>()
  for (const l of lines) {
    const prev = map.get(l.canonicalDishKey)
    if (!prev) {
      map.set(l.canonicalDishKey, { ...l, modifiers: [...l.modifiers] })
    } else {
      prev.quantity += l.quantity
      prev.modifiers = Array.from(new Set([...prev.modifiers, ...l.modifiers])).sort()
      prev.notes = [prev.notes, l.notes].filter(Boolean).join(' | ')
    }
  }
  return map
}

export function computeOrderItemSimilarity(
  koreLines: NormalizedOrderLine[],
  toastLines: NormalizedOrderLine[]
): number {
  const totalK = koreLines.reduce((s, l) => s + l.quantity, 0)
  const totalT = toastLines.reduce((s, l) => s + l.quantity, 0)
  if (totalK === 0 && totalT === 0) return 1
  if (totalK === 0 || totalT === 0) return 0

  const kMap = aggregateByKey(koreLines)
  const tMap = aggregateByKey(toastLines)
  let exactOverlap = 0
  let partialFamilyOverlap = 0

  const remainingK = new Map<string, number>()
  const remainingT = new Map<string, number>()

  for (const [key, kl] of kMap.entries()) {
    const tl = tMap.get(key)
    if (tl) {
      const matched = Math.min(kl.quantity, tl.quantity)
      exactOverlap += matched
      if (kl.quantity > matched) remainingK.set(key, kl.quantity - matched)
    } else {
      remainingK.set(key, kl.quantity)
    }
  }
  for (const [key, tl] of tMap.entries()) {
    const kl = kMap.get(key)
    const diff = tl.quantity - (kl ? Math.min(kl.quantity, tl.quantity) : 0)
    if (diff > 0) remainingT.set(key, diff)
  }

  // Crédito parcial (0.45) para misma familia con carne distinta (ej. taco:asada vs taco:pastor)
  for (const [kKey, kQty] of Array.from(remainingK.entries())) {
    const kFam = kMap.get(kKey)!.family
    let left = kQty
    for (const [tKey, tQty] of Array.from(remainingT.entries())) {
      if (left <= 0 || tQty <= 0) continue
      if (tMap.get(tKey)!.family === kFam) {
        const pair = Math.min(left, tQty)
        partialFamilyOverlap += pair
        left -= pair
        remainingT.set(tKey, tQty - pair)
      }
    }
    remainingK.set(kKey, left)
  }

  const weighted = exactOverlap + partialFamilyOverlap * 0.45
  return Math.min(1, safeRatio(2 * weighted, totalK + totalT, 0))
}

function detectPolicyGapFlags(
  session: KoreContrastSession,
  koreLines: NormalizedOrderLine[],
  toastLines: NormalizedOrderLine[]
): string[] {
  const flags = new Set<string>()
  const texts = [
    session.primaryTranscript || '',
    session.dualEarTranscript || '',
    ...koreLines.map((l) => `${l.rawName} ${l.notes}`),
    ...toastLines.map((l) => l.rawName),
  ]
  for (const txt of texts) {
    const norm = normalizeContrastText(txt)
    if (!norm) continue
    if (POLICY_GAP_ITEM_RE.test(norm)) {
      const m = POLICY_GAP_ITEM_RE.exec(norm)
      if (m?.[0]) flags.add(`policy_term:${m[0].replace(/\s+/g, '_')}`)
    }
    if (/\b(?:desayuno|breakfast|huevos?)\b/.test(norm) && session.startedAt) {
      try {
        const p = getPacificClockParts(session.startedAt)
        const mins = p.hour * 60 + p.minute
        if (mins >= 14 * 60 || mins < 6 * 60) {
          flags.add('breakfast_outside_hours_pt')
        }
      } catch {
        // Ignorar timestamp inválido
      }
    }
    if (/\b(?:extra\s+condiment|condimentos?\s+extras?|offer\s+extra\s+salsa|quiere\s+salsa\s+extra)\b/.test(norm)) {
      flags.add('proactive_condiment_policy_conflict')
    }
  }
  return Array.from(flags)
}

// Helper interno para comparar nombres fonéticamente (incluye clave canónica)
function itemLabelForPhonetic(item: ReconciliationItemDiff): string {
  return `${item.rawName} ${item.canonicalDishKey.replace(/[:_]/g, ' ')}`
}

export function computeStructuredDiff(
  koreLines: NormalizedOrderLine[],
  toastLines: NormalizedOrderLine[],
  koreSubtotalCents: number,
  toastSubtotalCents: number | null,
  session: KoreContrastSession
): ReconciliationDiff {
  const kMap = aggregateByKey(koreLines)
  const tMap = aggregateByKey(toastLines)

  const missingItems: ReconciliationItemDiff[] = []
  const extraItems: ReconciliationItemDiff[] = []
  const wrongMeatItems: WrongMeatDiff[] = []
  const quantityMismatches: QuantityMismatchDiff[] = []
  const modifierDiffs: ModifierDiff[] = []
  const unmatchedK: NormalizedOrderLine[] = []
  const unmatchedT: NormalizedOrderLine[] = []

  for (const [key, kl] of kMap.entries()) {
    const tl = tMap.get(key)
    if (!tl) {
      unmatchedK.push(kl)
      continue
    }
    if (kl.quantity !== tl.quantity) {
      quantityMismatches.push({
        canonicalDishKey: key,
        koreQty: kl.quantity,
        toastQty: tl.quantity,
        itemName: tl.rawName || kl.rawName,
      })
    }
    const kMods = new Set(kl.modifiers)
    const tMods = new Set(tl.modifiers)
    const missingModifiers = tl.modifiers.filter((m) => !kMods.has(m))
    const extraModifiers = kl.modifiers.filter((m) => !tMods.has(m))
    if (missingModifiers.length > 0 || extraModifiers.length > 0) {
      modifierDiffs.push({
        canonicalDishKey: key,
        itemName: tl.rawName || kl.rawName,
        missingModifiers,
        extraModifiers,
      })
    }
  }
  for (const [key, tl] of tMap.entries()) {
    if (!kMap.has(key)) unmatchedT.push(tl)
  }

  const usedT = new Set<number>()
  for (const kl of unmatchedK) {
    const candidateIdx = unmatchedT.findIndex(
      (tl, idx) => !usedT.has(idx) && tl.family === kl.family && tl.meat !== kl.meat && kl.meat && tl.meat
    )
    if (candidateIdx >= 0) {
      usedT.add(candidateIdx)
      const tl = unmatchedT[candidateIdx]
      wrongMeatItems.push({
        family: kl.family,
        quantity: Math.min(kl.quantity, tl.quantity),
        koreMeat: kl.meat!,
        toastMeat: tl.meat!,
        koreItemName: kl.rawName,
        toastItemName: tl.rawName,
      })
      if (kl.quantity > tl.quantity) {
        extraItems.push({
          rawName: kl.rawName,
          canonicalDishKey: kl.canonicalDishKey,
          quantity: kl.quantity - tl.quantity,
          unitPriceCents: kl.unitPriceCents,
          modifiers: kl.modifiers,
        })
      } else if (tl.quantity > kl.quantity) {
        missingItems.push({
          rawName: tl.rawName,
          canonicalDishKey: tl.canonicalDishKey,
          quantity: tl.quantity - kl.quantity,
          unitPriceCents: tl.unitPriceCents,
          modifiers: tl.modifiers,
        })
      }
    } else {
      extraItems.push({
        rawName: kl.rawName,
        canonicalDishKey: kl.canonicalDishKey,
        quantity: kl.quantity,
        unitPriceCents: kl.unitPriceCents,
        modifiers: kl.modifiers,
      })
    }
  }
  unmatchedT.forEach((tl, idx) => {
    if (!usedT.has(idx)) {
      missingItems.push({
        rawName: tl.rawName,
        canonicalDishKey: tl.canonicalDishKey,
        quantity: tl.quantity,
        unitPriceCents: tl.unitPriceCents,
        modifiers: tl.modifiers,
      })
    }
  })

  const asrEvidence: string[] = []
  const primaryNorm = normalizeContrastText(session.primaryTranscript || '')
  const dualNorm = normalizeContrastText(session.dualEarTranscript || '')
  if (primaryNorm && dualNorm && primaryNorm !== dualNorm) {
    const toastTokens = toastLines
      .flatMap((l) => [l.family.replace(/_/g, ' '), l.meat || ''])
      .filter((tok) => tok.length >= 4)
    for (const tok of Array.from(new Set(toastTokens))) {
      if (dualNorm.includes(tok) && !primaryNorm.includes(tok)) {
        asrEvidence.push(`dual_ear_rescued:${tok}`)
      }
    }
    if (asrEvidence.length === 0 && !arePhoneticallyClose(primaryNorm, dualNorm)) {
      asrEvidence.push('primary_vs_dual_ear_diverged')
    }
  }
  for (const wm of wrongMeatItems) {
    if (arePhoneticallyClose(wm.koreMeat, wm.toastMeat)) {
      asrEvidence.push(`phonetic_meat:${wm.koreMeat}->${wm.toastMeat}`)
    }
  }
  for (const ex of extraItems) {
    for (const ms of missingItems) {
      if (arePhoneticallyClose(ex.rawName, ms.rawName) || arePhoneticallyClose(itemLabelForPhonetic(ex), itemLabelForPhonetic(ms))) {
        asrEvidence.push(`phonetic_item:${ex.rawName}->${ms.rawName}`)
      }
    }
  }

  const priceDeltaCents =
    toastSubtotalCents === null ? null : Math.trunc(koreSubtotalCents) - Math.trunc(toastSubtotalCents)
  const itemMatchRate = computeOrderItemSimilarity(koreLines, toastLines)
  const policyFlags = detectPolicyGapFlags(session, koreLines, toastLines)

  return {
    missingItems,
    extraItems,
    wrongMeatItems,
    quantityMismatches,
    modifierDiffs,
    priceDeltaCents,
    priceDeltaUsd: priceDeltaCents === null ? null : formatUsdFromCents(priceDeltaCents),
    itemMatchRate: Math.round(itemMatchRate * 10_000) / 10_000,
    policyFlags,
    asrEvidence,
  }
}

// ---------------------------------------------------------------------------
// Clasificación determinista de causa raíz (8 categorías exactas)
// ---------------------------------------------------------------------------

export function classifyRootCause(params: {
  matchStatus: ReconciliationMatchStatus
  diff: ReconciliationDiff
  audioEvaluation: AudioQualityEvaluation | null
  session: KoreContrastSession | null
}): { rootCause: ReconciliationRootCause; reason: string } {
  const { matchStatus, diff, audioEvaluation, session } = params

  if (matchStatus === 'unmatched_toast') {
    return {
      rootCause: 'unmatched_toast',
      reason: 'Ticket Drive-Thru real en Toast POS sin sesión Kore emparejada en la ventana temporal.',
    }
  }

  const hasLineDiffs =
    diff.missingItems.length > 0 ||
    diff.extraItems.length > 0 ||
    diff.wrongMeatItems.length > 0 ||
    diff.quantityMismatches.length > 0
  const hasModifierDiffs = diff.modifierDiffs.length > 0
  const hasPriceDelta = diff.priceDeltaCents !== null && diff.priceDeltaCents !== 0

  // 1) Brecha de política (tiene prioridad si el turno tocó ítems prohibidos/descontinuados/horarios/condimentos proactivos)
  if (diff.policyFlags.length > 0 && (hasLineDiffs || hasPriceDelta || matchStatus !== 'exact_match')) {
    return {
      rootCause: 'policy_gap',
      reason: `Política involucrada: ${diff.policyFlags.join(', ')}.`,
    }
  }

  // 2) Empate exacto sin discrepancias
  if (matchStatus === 'exact_match' && !hasLineDiffs && !hasModifierDiffs && !hasPriceDelta) {
    return {
      rootCause: 'exact_match',
      reason: 'Coincidencia exacta de ítems, carnes, cantidades, modificadores y subtotal USD.',
    }
  }

  // 3) Audio degradado (SNR bajo, voz muy baja, clipping severo, eco o truncado)
  if (audioEvaluation?.hasSevereAudioIssue) {
    return {
      rootCause: 'audio_snr_low',
      reason: `Calidad de audio comprometida: ${audioEvaluation.flags.join(', ')}.`,
    }
  }

  // 4) Error fonético / ASR (divergencia Primary vs Dual-Ear o cercanía fonética entre platillos/carnes)
  if (diff.asrEvidence.length > 0) {
    return {
      rootCause: 'asr_phonetic_miss',
      reason: `Evidencia ASR/fonética detectada: ${diff.asrEvidence.slice(0, 4).join(', ')}.`,
    }
  }

  // 5) Alcance de modificadores (platillos base, carnes y cantidades coinciden; solo difieren modificadores)
  if (!hasLineDiffs && hasModifierDiffs) {
    return {
      rootCause: 'modifier_scope_miss',
      reason: `Diferencia exclusiva de modificadores en ${diff.modifierDiffs.length} línea(s).`,
    }
  }

  // 6) Intervención/upsell de cajera en ventanilla o orden pagada sin cierre verbal
  const onlyMissingExtras =
    diff.missingItems.length > 0 &&
    diff.extraItems.length === 0 &&
    diff.wrongMeatItems.length === 0 &&
    diff.quantityMismatches.length === 0
  if (
    session?.cashierIntervention ||
    (matchStatus === 'partial_match' && session?.outcome && session.outcome !== 'confirmed') ||
    (onlyMissingExtras && diff.itemMatchRate >= 0.5)
  ) {
    return {
      rootCause: 'cashier_override_or_upsell',
      reason: session?.cashierIntervention
        ? 'Cajera intervino manualmente en ventanilla/headset modificando el ticket.'
        : 'Ticket real en Toast incluye adiciones de ventanilla o pago sin cierre verbal en Kore.',
    }
  }

  // 7) Fallback estructural: bug de lógica de carrito (cantidades, duplicados, carne distinta con audio limpio o delta USD)
  return {
    rootCause: 'cart_logic_bug',
    reason:
      matchStatus === 'unmatched_kore'
        ? 'Sesión Kore con carrito no encontrada en Toast dentro de la ventana temporal.'
        : 'Discrepancia estructural de carrito/precio con audio limpio y sin evidencia fonética ASR.',
  }
}

// ---------------------------------------------------------------------------
// Emparejamiento determinista global + anti-falsos empates
// ---------------------------------------------------------------------------

interface CandidatePair {
  sessionIdx: number
  toastIdx: number
  score: number
  timeDeltaMs: number
  itemSim: number
  amountScore: number
  timeScore: number
  checkNumberMatch: boolean
}

function scorePair(
  session: KoreContrastSession,
  koreLines: NormalizedOrderLine[],
  toastOrder: ToastContrastOrder,
  toastLines: NormalizedOrderLine[],
  toastSubtotalCents: number,
  opts: Required<ReconciliationOptions>
): CandidatePair | null {
  if (session.storeId !== toastOrder.storeId) return null
  const sBiz = session.businessDate || getPacificBusinessDateFromTimestamp(session.startedAt)
  const tBiz = toastOrder.businessDate || getPacificBusinessDateFromTimestamp(toastOrder.closedAt || toastOrder.openedAt)
  if (sBiz !== tBiz) return null

  const sEndMs = Date.parse(session.endedAt || session.startedAt)
  const tClosedMs = Date.parse(toastOrder.closedAt || toastOrder.openedAt)
  if (!Number.isFinite(sEndMs) || !Number.isFinite(tClosedMs)) return null

  const timeDeltaMs = tClosedMs - sEndMs
  if (timeDeltaMs < opts.minWindowOffsetMs || timeDeltaMs > opts.maxWindowOffsetMs) {
    return null
  }

  const itemSim = computeOrderItemSimilarity(koreLines, toastLines)
  const absDelta = Math.abs(Math.trunc(session.subtotalCents) - toastSubtotalCents)
  // Monto: exacto = 1.0, decae linealmente hasta 0 en $25.00 USD (2500 cents)
  const amountScore = absDelta === 0 ? 1 : Math.max(0, 1 - safeRatio(absDelta, 2500, 1))
  // Peso temporal realista para evitar que un carro con error de carne robe un ticket 10+ min después.
  // Si el cierre ocurrió a <= 4 min => 1.0..0.9; de 4..15 min decae fuertemente; además si no hay hint de check
  // y la diferencia temporal supera 8 min con orden distinto, no debe superar un empate cercano.
  const absTime = Math.max(0, timeDeltaMs)
  const timeScore =
    absTime <= 240_000
      ? 1 - safeRatio(absTime, 240_000, 0) * 0.1
      : Math.max(0, 0.9 * (1 - safeRatio(absTime - 240_000, Math.max(1, opts.maxWindowOffsetMs - 240_000), 1)) ** 2)

  const hint = (session.checkNumberHint || '').trim()
  const chk = String(toastOrder.checkNumber || '').trim()
  const hasHint = hint.length > 0 && chk.length > 0
  const checkNumberMatch = hasHint && hint === chk

  // Si hay hint de checkNumber y coincide, peso 0.10; si no hay hint, re-normaliza sobre 0.90 (sin 0/0)
  const rawScore = hasHint
    ? itemSim * 0.40 + amountScore * 0.20 + timeScore * 0.30 + (checkNumberMatch ? 0.10 : 0)
    : safeRatio(itemSim * 0.40 + amountScore * 0.20 + timeScore * 0.30, 0.9, 0)

  const score = Math.round(Math.min(1, Math.max(0, rawScore)) * 10_000) / 10_000
  if (score < opts.minMatchConfidence) return null

  return {
    sessionIdx: -1, // lo completa el caller
    toastIdx: -1,
    score,
    timeDeltaMs,
    itemSim,
    amountScore,
    timeScore,
    checkNumberMatch,
  }
}

export function reconcileKoreSessionsWithToast(
  sessions: KoreContrastSession[],
  toastOrders: ToastContrastOrder[],
  options?: ReconciliationOptions
): ReconciliationResult[] {
  const opts: Required<ReconciliationOptions> = {
    minWindowOffsetMs: options?.minWindowOffsetMs ?? -120_000,
    maxWindowOffsetMs: options?.maxWindowOffsetMs ?? 15 * 60_000,
    minMatchConfidence: options?.minMatchConfidence ?? 0.58,
    ambiguityMargin: options?.ambiguityMargin ?? 0.06,
    ambiguityTimeGapMs: options?.ambiguityTimeGapMs ?? 120_000,
  }

  const activeToast = toastOrders.filter((t) => !t.voided && /drive\s*thru/i.test(t.diningOptionName || ''))
  const normSessions = sessions.map((s) => {
    const biz = s.businessDate || getPacificBusinessDateFromTimestamp(s.startedAt)
    const lines = (s.lines || []).map(normalizeOrderLine)
    const subtotalCents = Number.isFinite(Number(s.subtotalCents))
      ? Math.max(0, Math.round(Number(s.subtotalCents)))
      : 0
    return { raw: s, businessDate: biz, lines, subtotalCents }
  })

  const normToast = activeToast.map((t) => {
    const biz = t.businessDate || getPacificBusinessDateFromTimestamp(t.closedAt || t.openedAt)
    const lines = normalizeToastLines(t)
    const computedCents =
      Array.isArray(t.selections) && t.selections.length > 0
        ? computeToastCheckNetCents(t.selections, t.unlinkedRefundDollars, t.checkAppliedDiscounts)
        : Number.isFinite(Number(t.subtotalCents))
          ? Math.max(0, Math.round(Number(t.subtotalCents)))
          : 0
    return { raw: t, businessDate: biz, lines, subtotalCents: computedCents }
  })

  const allPairs: CandidatePair[] = []
  for (let si = 0; si < normSessions.length; si++) {
    const s = normSessions[si]
    if (s.subtotalCents <= 0 && s.lines.length === 0) continue
    for (let ti = 0; ti < normToast.length; ti++) {
      const t = normToast[ti]
      const scored = scorePair(s.raw, s.lines, t.raw, t.lines, t.subtotalCents, opts)
      if (!scored) continue
      allPairs.push({ ...scored, sessionIdx: si, toastIdx: ti })
    }
  }

  // Detectar empates ambiguos (carros pegados casi idénticos sin diferencia clara de score o tiempo)
  const pairsBySession = new Map<number, CandidatePair[]>()
  const pairsByToast = new Map<number, CandidatePair[]>()
  for (const p of allPairs) {
    const sl = pairsBySession.get(p.sessionIdx) || []
    sl.push(p)
    pairsBySession.set(p.sessionIdx, sl)
    const tl = pairsByToast.get(p.toastIdx) || []
    tl.push(p)
    pairsByToast.set(p.toastIdx, tl)
  }

  const ambiguousSessions = new Set<number>()
  for (const [si, list] of pairsBySession.entries()) {
    if (list.length < 2) continue
    list.sort((a, b) => b.score - a.score)
    const top = list[0]
    const second = list[1]
    const scoreGap = top.score - second.score
    const timeGap = Math.abs(top.timeDeltaMs - second.timeDeltaMs)
    if (
      !top.checkNumberMatch &&
      scoreGap < opts.ambiguityMargin &&
      timeGap < opts.ambiguityTimeGapMs
    ) {
      ambiguousSessions.add(si)
    }
  }
  for (const [, list] of pairsByToast.entries()) {
    if (list.length < 2) continue
    list.sort((a, b) => b.score - a.score)
    const top = list[0]
    const second = list[1]
    const scoreGap = top.score - second.score
    const timeGap = Math.abs(top.timeDeltaMs - second.timeDeltaMs)
    if (
      !top.checkNumberMatch &&
      scoreGap < opts.ambiguityMargin &&
      timeGap < opts.ambiguityTimeGapMs
    ) {
      ambiguousSessions.add(top.sessionIdx)
      ambiguousSessions.add(second.sessionIdx)
    }
  }

  // Asignación global óptima greedy por score descendente (desempate por cercanía temporal)
  allPairs.sort((a, b) => b.score - a.score || Math.abs(a.timeDeltaMs) - Math.abs(b.timeDeltaMs))
  const usedSessions = new Set<number>()
  const usedToast = new Set<number>()
  const matchedPairBySession = new Map<number, CandidatePair>()

  for (const p of allPairs) {
    if (ambiguousSessions.has(p.sessionIdx)) continue
    if (usedSessions.has(p.sessionIdx) || usedToast.has(p.toastIdx)) continue
    usedSessions.add(p.sessionIdx)
    usedToast.add(p.toastIdx)
    matchedPairBySession.set(p.sessionIdx, p)
  }

  const results: ReconciliationResult[] = []

  for (let si = 0; si < normSessions.length; si++) {
    const s = normSessions[si]
    const audioEval = evaluateAudioQualityFlags(s.raw.audioQuality)
    const itemCountK = s.lines.reduce((sum, l) => sum + l.quantity, 0)
    const storeLabel = formatCustomerStoreName(s.raw.storeId, 'es')

    if (s.subtotalCents <= 0 && s.lines.length === 0) {
      const emptyDiff = computeStructuredDiff([], [], 0, null, s.raw)
      const root = classifyRootCause({
        matchStatus: 'empty_turn',
        diff: emptyDiff,
        audioEvaluation: audioEval,
        session: s.raw,
      })
      results.push({
        storeId: s.raw.storeId,
        customerStoreLabel: storeLabel,
        businessDate: s.businessDate,
        koreSessionId: s.raw.id,
        lane: s.raw.lane ?? null,
        sessionStartedAt: s.raw.startedAt,
        sessionEndedAt: s.raw.endedAt ?? s.raw.startedAt,
        audioPath: s.raw.audioPath ?? null,
        audioSha256: s.raw.audioSha256 ?? null,
        primaryTranscript: s.raw.primaryTranscript ?? null,
        dualEarTranscript: s.raw.dualEarTranscript ?? null,
        koreOutcome: s.raw.outcome ?? null,
        koreSubtotalCents: 0,
        koreTicketSnapshot: { lines: [], subtotalCents: 0, itemCount: 0 },
        toastOrderGuid: null,
        toastCheckNumber: null,
        toastDiningOption: null,
        toastOpenedAt: null,
        toastClosedAt: null,
        toastSubtotalCents: null,
        toastTicketSnapshot: null,
        subtotalDeltaCents: null,
        diff: emptyDiff,
        matchStatus: 'empty_turn',
        matchConfidence: 0,
        timeDeltaMs: null,
        rootCause: audioEval?.hasSevereAudioIssue ? 'audio_snr_low' : root.rootCause,
        rootCauseReason: audioEval?.hasSevereAudioIssue
          ? root.reason
          : 'Turno vacío ($0.00 USD, sin platillos registrados en Kore).',
        engineVersion: s.raw.engineVersion ?? s.raw.model ?? null,
        audioEvaluation: audioEval,
      })
      continue
    }

    if (ambiguousSessions.has(si)) {
      const ambDiff = computeStructuredDiff(s.lines, [], s.subtotalCents, null, s.raw)
      results.push({
        storeId: s.raw.storeId,
        customerStoreLabel: storeLabel,
        businessDate: s.businessDate,
        koreSessionId: s.raw.id,
        lane: s.raw.lane ?? null,
        sessionStartedAt: s.raw.startedAt,
        sessionEndedAt: s.raw.endedAt ?? s.raw.startedAt,
        audioPath: s.raw.audioPath ?? null,
        audioSha256: s.raw.audioSha256 ?? null,
        primaryTranscript: s.raw.primaryTranscript ?? null,
        dualEarTranscript: s.raw.dualEarTranscript ?? null,
        koreOutcome: s.raw.outcome ?? null,
        koreSubtotalCents: s.subtotalCents,
        koreTicketSnapshot: { lines: s.lines, subtotalCents: s.subtotalCents, itemCount: itemCountK },
        toastOrderGuid: null,
        toastCheckNumber: null,
        toastDiningOption: null,
        toastOpenedAt: null,
        toastClosedAt: null,
        toastSubtotalCents: null,
        toastTicketSnapshot: null,
        subtotalDeltaCents: null,
        diff: ambDiff,
        matchStatus: 'ambiguous_rejected',
        matchConfidence: 0,
        timeDeltaMs: null,
        rootCause: audioEval?.hasSevereAudioIssue ? 'audio_snr_low' : 'cart_logic_bug',
        rootCauseReason:
          'Empate ambiguo rechazado: dos o más carros/tickets consecutivos resultaron estadísticamente indistinguibles.',
        engineVersion: s.raw.engineVersion ?? s.raw.model ?? null,
        audioEvaluation: audioEval,
      })
      continue
    }

    const match = matchedPairBySession.get(si)
    if (!match) {
      const unmDiff = computeStructuredDiff(s.lines, [], s.subtotalCents, null, s.raw)
      const root = classifyRootCause({
        matchStatus: 'unmatched_kore',
        diff: unmDiff,
        audioEvaluation: audioEval,
        session: s.raw,
      })
      results.push({
        storeId: s.raw.storeId,
        customerStoreLabel: storeLabel,
        businessDate: s.businessDate,
        koreSessionId: s.raw.id,
        lane: s.raw.lane ?? null,
        sessionStartedAt: s.raw.startedAt,
        sessionEndedAt: s.raw.endedAt ?? s.raw.startedAt,
        audioPath: s.raw.audioPath ?? null,
        audioSha256: s.raw.audioSha256 ?? null,
        primaryTranscript: s.raw.primaryTranscript ?? null,
        dualEarTranscript: s.raw.dualEarTranscript ?? null,
        koreOutcome: s.raw.outcome ?? null,
        koreSubtotalCents: s.subtotalCents,
        koreTicketSnapshot: { lines: s.lines, subtotalCents: s.subtotalCents, itemCount: itemCountK },
        toastOrderGuid: null,
        toastCheckNumber: null,
        toastDiningOption: null,
        toastOpenedAt: null,
        toastClosedAt: null,
        toastSubtotalCents: null,
        toastTicketSnapshot: null,
        subtotalDeltaCents: null,
        diff: unmDiff,
        matchStatus: 'unmatched_kore',
        matchConfidence: 0,
        timeDeltaMs: null,
        rootCause: root.rootCause,
        rootCauseReason: root.reason,
        engineVersion: s.raw.engineVersion ?? s.raw.model ?? null,
        audioEvaluation: audioEval,
      })
      continue
    }

    const t = normToast[match.toastIdx]
    const itemCountT = t.lines.reduce((sum, l) => sum + l.quantity, 0)
    const diff = computeStructuredDiff(s.lines, t.lines, s.subtotalCents, t.subtotalCents, s.raw)
    const isExact =
      diff.missingItems.length === 0 &&
      diff.extraItems.length === 0 &&
      diff.wrongMeatItems.length === 0 &&
      diff.quantityMismatches.length === 0 &&
      diff.modifierDiffs.length === 0 &&
      (diff.priceDeltaCents === 0 || diff.priceDeltaCents === null)

    const matchStatus: ReconciliationMatchStatus = isExact ? 'exact_match' : 'partial_match'
    const root = classifyRootCause({
      matchStatus,
      diff,
      audioEvaluation: audioEval,
      session: s.raw,
    })

    results.push({
      storeId: s.raw.storeId,
      customerStoreLabel: storeLabel,
      businessDate: s.businessDate,
      koreSessionId: s.raw.id,
      lane: s.raw.lane ?? null,
      sessionStartedAt: s.raw.startedAt,
      sessionEndedAt: s.raw.endedAt ?? s.raw.startedAt,
      audioPath: s.raw.audioPath ?? null,
      audioSha256: s.raw.audioSha256 ?? null,
      primaryTranscript: s.raw.primaryTranscript ?? null,
      dualEarTranscript: s.raw.dualEarTranscript ?? null,
      koreOutcome: s.raw.outcome ?? null,
      koreSubtotalCents: s.subtotalCents,
      koreTicketSnapshot: { lines: s.lines, subtotalCents: s.subtotalCents, itemCount: itemCountK },
      toastOrderGuid: t.raw.guid,
      toastCheckNumber: t.raw.checkNumber,
      toastDiningOption: t.raw.diningOptionName,
      toastOpenedAt: t.raw.openedAt,
      toastClosedAt: t.raw.closedAt,
      toastSubtotalCents: t.subtotalCents,
      toastTicketSnapshot: { lines: t.lines, subtotalCents: t.subtotalCents, itemCount: itemCountT },
      subtotalDeltaCents: s.subtotalCents - t.subtotalCents,
      diff,
      matchStatus,
      matchConfidence: match.score,
      timeDeltaMs: match.timeDeltaMs,
      rootCause: root.rootCause,
      rootCauseReason: root.reason,
      engineVersion: s.raw.engineVersion ?? s.raw.model ?? null,
      audioEvaluation: audioEval,
    })
  }

  // Registrar tickets Toast Drive-Thru huérfanos (`unmatched_toast`)
  for (let ti = 0; ti < normToast.length; ti++) {
    if (usedToast.has(ti)) continue
    const t = normToast[ti]
    const itemCountT = t.lines.reduce((sum, l) => sum + l.quantity, 0)
    const fakeSession: KoreContrastSession = {
      id: '',
      storeId: t.raw.storeId,
      startedAt: t.raw.openedAt || t.raw.closedAt,
      subtotalCents: 0,
      lines: [],
    }
    const diff = computeStructuredDiff([], t.lines, 0, t.subtotalCents, fakeSession)
    results.push({
      storeId: t.raw.storeId,
      customerStoreLabel: formatCustomerStoreName(t.raw.storeId, 'es'),
      businessDate: t.businessDate,
      koreSessionId: null,
      lane: null,
      sessionStartedAt: null,
      sessionEndedAt: null,
      audioPath: null,
      audioSha256: null,
      primaryTranscript: null,
      dualEarTranscript: null,
      koreOutcome: null,
      koreSubtotalCents: 0,
      koreTicketSnapshot: { lines: [], subtotalCents: 0, itemCount: 0 },
      toastOrderGuid: t.raw.guid,
      toastCheckNumber: t.raw.checkNumber,
      toastDiningOption: t.raw.diningOptionName,
      toastOpenedAt: t.raw.openedAt,
      toastClosedAt: t.raw.closedAt,
      toastSubtotalCents: t.subtotalCents,
      toastTicketSnapshot: { lines: t.lines, subtotalCents: t.subtotalCents, itemCount: itemCountT },
      subtotalDeltaCents: null,
      diff,
      matchStatus: 'unmatched_toast',
      matchConfidence: 0,
      timeDeltaMs: null,
      rootCause: 'unmatched_toast',
      rootCauseReason: 'Ticket Drive-Thru real en Toast POS sin sesión Kore emparejada en la ventana temporal.',
      engineVersion: null,
      audioEvaluation: null,
    })
  }

  return results
}

export function summarizeReconciliations(results: ReconciliationResult[]): ReconciliationSummary {
  const byRootCause: Record<ReconciliationRootCause, number> = {
    audio_snr_low: 0,
    asr_phonetic_miss: 0,
    cart_logic_bug: 0,
    modifier_scope_miss: 0,
    policy_gap: 0,
    cashier_override_or_upsell: 0,
    unmatched_toast: 0,
    exact_match: 0,
  }

  let matchedSessions = 0
  let exactMatches = 0
  let partialMatches = 0
  let ambiguousRejected = 0
  let unmatchedKore = 0
  let unmatchedToast = 0
  let emptyTurns = 0
  let confSum = 0
  let totalAbsDeltaCents = 0

  for (const r of results) {
    byRootCause[r.rootCause] = (byRootCause[r.rootCause] || 0) + 1
    if (r.matchStatus === 'exact_match') {
      exactMatches += 1
      matchedSessions += 1
      confSum += r.matchConfidence
    } else if (r.matchStatus === 'partial_match') {
      partialMatches += 1
      matchedSessions += 1
      confSum += r.matchConfidence
    } else if (r.matchStatus === 'ambiguous_rejected') {
      ambiguousRejected += 1
    } else if (r.matchStatus === 'unmatched_kore') {
      unmatchedKore += 1
    } else if (r.matchStatus === 'unmatched_toast') {
      unmatchedToast += 1
    } else if (r.matchStatus === 'empty_turn') {
      emptyTurns += 1
    }
    if (r.subtotalDeltaCents !== null && Number.isFinite(r.subtotalDeltaCents)) {
      totalAbsDeltaCents += Math.abs(Math.trunc(r.subtotalDeltaCents))
    }
  }

  const eligibleSessions = matchedSessions + ambiguousRejected + unmatchedKore
  return {
    totalRecords: results.length,
    matchedSessions,
    exactMatches,
    partialMatches,
    ambiguousRejected,
    unmatchedKore,
    unmatchedToast,
    emptyTurns,
    exactMatchRatePct: safeRatePct(exactMatches, matchedSessions, 1),
    matchCoveragePct: safeRatePct(matchedSessions, eligibleSessions, 1),
    avgConfidence: Math.round(safeRatio(confSum, matchedSessions, 0) * 10_000) / 10_000,
    totalAbsDeltaCents,
    totalAbsDeltaUsd: formatUsdFromCents(totalAbsDeltaCents),
    byRootCause,
  }
}
