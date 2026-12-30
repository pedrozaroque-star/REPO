/**
 * @module lib/discounts/toast-discount-engine
 * @description Motor puro y determinista (cero dependencias de DB, fetch o Node.js) para reconciliar,
 * deduplicar y auditar descuentos de Toast POS API v2 con precisión exacta en centavos enteros.
 * Fuente única de verdad compartida entre `/api/sync-discounts` y `/api/toast-order-detail` para que
 * la tabla histórica (`sales_discounts_log`) y el visor de recibos jamás vuelvan a discrepar.
 *
 * @businessRules
 * - **Aritmética en Centavos Enteros**: Toda suma, resta y tolerancia (`±5¢` por redondeo Toast) opera en
 *   centavos enteros (`Math.round(n * 100)`) evitando errores de punto flotante IEEE-754.
 * - **Pre-Discount Price (Toast v2)**: Prioriza `sel.preDiscountPrice` (total de línea antes de descuentos,
 *   alineado con `lib/toast-api.ts` y `lib/toast-accounting.ts`), luego `sel.receiptLinePrice * qty`, luego
 *   `sel.price`. Protege descuentos del 100% donde `sel.price === 0`.
 * - **Impuestos Incluidos y Gift Cards**: Si `sel.taxInclusion === 'INCLUDED'`, descuenta `sel.tax` tanto
 *   del bruto como del neto para igualar `check.amount`. Excluye `voided`, `deleted`, `deferred` y Gift Cards.
 * - **Filtros Anti-Anulación Toast v2**: Descarta descuentos con `voided`, `deleted`, `applied === false`,
 *   `state` en `('VOIDED','REMOVED','VOID')` o `processingState` en `('VOID','VOIDED','REMOVED')`.
 *   Lee el monto como `discountAmount ?? nonTaxDiscountAmount ?? amount`.
 * - **Reconciliación Combinada (Item + Check)**: Comparte un único `Set<string>` de GUIDs (`seenDiscGuids`)
 *   entre `selections[].appliedDiscounts` y `check.appliedDiscounts`. Valida primero descuentos a nivel
 *   platillo acotados al descuento real de esa línea, y luego descuentos a nivel cheque contra el presupuesto
 *   remanente (`totalRealDiscountCents - totalKeptItemCents`).
 * - **Regla Anti-Fantasma sin Falsos Negativos**: Solo suprime un duplicado de monto igual como
 *   `GHOST_DUPLICATE` cuando `Math.abs(amtCents - budgetCents) <= 5` (caso #141 West Covina `$9.93+$9.93`
 *   contra real `$9.93`). Dos descuentos distintos del mismo monto cuya suma SÍ cabe en el descuento real
 *   (ej. dos promos de `$5.00` sobre `$10.00` reales) se conservan y se marcan como doble descuento real.
 * - **Multi-Cheque y Reembolsos Parciales**: Mantiene `check_guid` para distinguir cheques divididos y no
 *   descarta reembolsos parciales (`PARTIAL`); solo excluye cheques totalmente anulados o totalmente reembolsados.
 *
 * @dataFlow
 * - Toast Order JSON -> `reconcileOrderDiscounts()` -> `OrderDiscountAudit` (devuelto por `/api/toast-order-detail`)
 * - `OrderDiscountAudit` -> `buildDiscountRowsFromAudit()` -> `NormalizedDiscountRow[]` (insertado en `sales_discounts_log` vía RPC atómica)
 *
 * @notes
 * - Casos históricos cubiertos: #940 Lynwood (doble descuento real HIGH), #849 Lynwood (HIGH),
 *   #285 West Covina (Taco Tuesday multi-item, NO doble), #141 West Covina (fantasma $9.93+$9.93),
 *   #1160 LA Central ($6.64+$4.84 sobrescrito), #696 Santa Ana ($1.20+$2.40 sobrescrito),
 *   #402 Hollywood (paridad exacta tabla ↔ modal), #228 Azusa (Loyalty+Promo MEDIUM).
 */

export type DoubleDiscountSeverity = 'HIGH' | 'MEDIUM' | 'LOW'
export type DiscountScope = 'CHECK' | 'ITEM'
export type SuppressionReason = 'GHOST_DUPLICATE' | 'SUPERSEDED' | 'VOIDED' | 'OVER_BUDGET'

export interface NormalizedDiscountRow {
  store_id: string
  store_name: string
  business_date: string
  discount_name: string
  discount_amount: number
  approver_name: string
  server_name: string
  order_id: string
  check_id: string
  check_guid: string | null
  discount_guid: string | null
  discount_scope: DiscountScope
  check_real_discount: number
  check_gross_subtotal: number
  opened_date: string | null
}

export interface AppliedDiscountDetail {
  guid: string | null
  name: string
  amount: number
  scope: DiscountScope
  itemName: string | null
  approverName: string | null
}

export interface SuppressedDiscount {
  guid: string | null
  name: string
  amount: number
  scope: DiscountScope
  reason: SuppressionReason
}

export interface CheckPaymentSummary {
  type: string
  amount: number
  tipAmount: number
  refundStatus: string
  refundAmount: number
}

export interface CheckDiscountAudit {
  checkGuid: string | null
  checkNumber: string | null
  grossSubtotal: number
  realDiscountTotal: number
  netSubtotal: number
  taxAmount: number
  tipAmount: number
  totalAmount: number
  refundTotal: number
  isDoubleDiscount: boolean
  severity: DoubleDiscountSeverity | null
  distinctTypes: string[]
  appliedDiscounts: AppliedDiscountDetail[]
  suppressedDiscounts: SuppressedDiscount[]
  payments: CheckPaymentSummary[]
  /** Metadatos internos de elegibilidad para sincronización (`sales_discounts_log`). */
  isVoidedOrUnpaid?: boolean
  isFullyRefunded?: boolean
}

export interface OrderDiscountAudit {
  storeId: string
  storeName: string
  businessDate: string | null
  serverName: string | null
  checks: CheckDiscountAudit[]
  totals: {
    grossSubtotal: number
    realDiscountTotal: number
    netSubtotal: number
    taxAmount: number
    tipAmount: number
    totalAmount: number
    refundTotal: number
  }
  isDoubleDiscount: boolean
}

export type ApproverResolver = (approverObj: any, fallbackName: string) => string

export interface ReconcileCheckOptions {
  resolveApprover?: ApproverResolver
  fallbackApproverName?: string
  orderDisplayNumber?: string | number | null
}

export interface ReconcileOrderMeta {
  storeId: string
  storeName: string
  businessDate?: string | null
  fallbackServerName?: string
  diningOptionsMap?: Record<string, string>
  employeeMap?: Map<string, string>
  resolveEmployeeName?: ApproverResolver
}

export interface BuildDiscountRowsMeta {
  orderId: string
  openedDate?: string | null
  businessDate: string
  storeId: string
  storeName: string
  defaultServerName?: string
}

const ROUNDING_TOLERANCE_CENTS = 5
const UNKNOWN_SERVER_LABEL = 'Caja / Sistema Automático'
const DEFAULT_FALLBACK_NAME = 'Autoservicio / Sistema'

export function toCents(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 100)
}

export function fromCents(cents: number): number {
  if (!Number.isFinite(cents)) return 0
  return Math.round(cents) / 100
}

function normalizeTextForMatch(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
}

function extractGuid(obj: any): string | null {
  if (!obj) return null
  if (typeof obj === 'string') {
    const clean = obj.trim()
    return clean || null
  }
  const candidate = obj.guid ?? obj.id ?? obj.v2EmployeeGuid ?? null
  if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate)
  return null
}

/**
 * Normaliza el nombre visible de un empleado Toast (prioridad unificada en todo el sistema):
 * `firstName + lastName` -> `chosenName` -> `name` limpio (filtrando `'Unknown Server'`).
 * Soporta filas de Supabase (`first_name`, `last_name`, `chosen_name`) y objetos de Toast API (`firstName`, `lastName`, `chosenName`).
 */
export function resolveToastEmployeeDisplayName(emp: any): string | null {
  if (!emp) return null
  if (typeof emp === 'string') {
    const clean = emp.trim()
    if (!clean || clean.toLowerCase() === 'unknown server') return null
    return clean
  }
  if (typeof emp !== 'object') return null

  const first = String(emp.firstName ?? emp.first_name ?? '').trim()
  const last = String(emp.lastName ?? emp.last_name ?? '').trim()
  const firstLast = `${first} ${last}`.replace(/\s+/g, ' ').trim()
  if (firstLast) return firstLast

  const chosen = String(emp.chosenName ?? emp.chosen_name ?? '').trim()
  if (chosen && chosen.toLowerCase() !== 'unknown server') return chosen

  const directName = String(emp.name ?? '').trim()
  if (directName && directName.toLowerCase() !== 'unknown server') return directName

  return null
}

/**
 * Construye un resolver reutilizable con mapa `toast_guid` / `v2_toast_guid` -> nombre visible.
 */
export function createEmployeeNameResolver(employeeMap?: Map<string, string>): ApproverResolver {
  return (obj: any, fallback: string): string => {
    if (!obj) return fallback
    if (typeof obj === 'string') {
      const clean = obj.trim()
      if (!clean) return fallback
      if (employeeMap?.has(clean)) return employeeMap.get(clean)!
      return clean.toLowerCase() === 'unknown server' ? UNKNOWN_SERVER_LABEL : clean
    }

    const candidates = [obj.guid, obj.v2EmployeeGuid, obj.id]
    if (employeeMap) {
      for (const id of candidates) {
        if (typeof id === 'string' && id.trim() && employeeMap.has(id.trim())) {
          return employeeMap.get(id.trim())!
        }
      }
    }

    const formatted = resolveToastEmployeeDisplayName(obj)
    if (formatted) return formatted

    if (typeof obj.name === 'string' && obj.name.trim().toLowerCase() === 'unknown server') {
      return UNKNOWN_SERVER_LABEL
    }

    return fallback
  }
}

/**
 * Clasifica la severidad de riesgo de un ticket con múltiples tipos distintos de descuento.
 * - `null`: menos de 2 tipos distintos (ej. Taco Tuesday aplicado a múltiples platillos #285).
 * - `'HIGH'`: combina privilegio interno (Employee/Staff/Comp/Manager) con otro descuento, o dos descuentos
 *   sensibles/lealtad (ej. First Responder + Cash Reward, Senior + First Responder, #940 Lynwood).
 * - `'MEDIUM'`: combina lealtad o descuento sensible con promo general (ej. #228 Azusa Cash Reward + Taco Tuesday).
 * - `'LOW'`: combina dos promociones generales de menú.
 */
export function classifyDoubleDiscountSeverity(names: readonly string[]): DoubleDiscountSeverity | null {
  const uniqueNorm = new Set<string>()
  for (const raw of names || []) {
    const norm = normalizeTextForMatch(raw)
    if (norm) uniqueNorm.add(norm)
  }
  if (uniqueNorm.size < 2) return null

  const SENSITIVE_STAFF_RE =
    /\b(employee|empleado|staff|team member|manager|comp|free|courtesy|cortesia|owner|dueno|remake|re-make|guest recovery|void)\b|(?<![0-9])100\s*%/
  const HIGH_EXPOSURE_RE =
    /\b(first responder|police|policia|fire|bombero|emt|paramedic|military|militar|veteran|senior|teacher|student|catering)\b|(?<![0-9])(25|50|75)\s*%/
  const LOYALTY_RE =
    /\b(cash reward|reward|loyalty|points|puntos|gift|birthday|app reward|coupon|cupon)\b/

  let staffCount = 0
  let highExposureCount = 0
  let loyaltyCount = 0
  let promoCount = 0

  for (const name of uniqueNorm) {
    if (SENSITIVE_STAFF_RE.test(name)) {
      staffCount++
    } else if (HIGH_EXPOSURE_RE.test(name)) {
      highExposureCount++
    } else if (LOYALTY_RE.test(name)) {
      loyaltyCount++
    } else {
      promoCount++
    }
  }

  if (staffCount >= 2) return 'HIGH'
  if (staffCount >= 1 && uniqueNorm.size >= 2) return 'HIGH'
  if (highExposureCount >= 2) return 'HIGH'
  if (highExposureCount >= 1 && loyaltyCount >= 1) return 'HIGH'
  if (loyaltyCount >= 1 && promoCount >= 1) return 'MEDIUM'
  if (highExposureCount >= 1 && promoCount >= 1) return 'MEDIUM'
  if (loyaltyCount >= 2) return 'MEDIUM'
  return 'LOW'
}

export function isVoidedToastDiscount(disc: any): boolean {
  if (!disc || typeof disc !== 'object') return true
  if (disc.voided === true || disc.deleted === true || disc.applied === false) return true
  const state = String(disc.state || '').trim().toUpperCase()
  if (state === 'VOIDED' || state === 'REMOVED' || state === 'VOID') return true
  const procState = String(disc.processingState || '').trim().toUpperCase()
  if (procState === 'VOID' || procState === 'VOIDED' || procState === 'REMOVED') return true
  return false
}

export function readToastDiscountAmountCents(disc: any): number {
  if (!disc || typeof disc !== 'object') return 0
  const raw = disc.discountAmount ?? disc.nonTaxDiscountAmount ?? disc.amount ?? 0
  return toCents(raw)
}

function readDiscountName(disc: any): string {
  const raw = String(disc?.name ?? disc?.discount?.name ?? '').trim()
  return raw || 'Unknown'
}

function isGiftCardSelection(sel: any): boolean {
  if (!sel || typeof sel !== 'object') return false
  if (sel.toastGiftCard || sel.giftCard) return true
  const combined = `${sel.item?.name || ''} ${sel.itemGroup?.name || ''} ${sel.displayName || ''}`.toLowerCase()
  return combined.includes('gift card') || combined.includes('add value')
}

function isSelectionInactive(sel: any): boolean {
  if (!sel || typeof sel !== 'object') return true
  if (sel.voided === true || sel.deleted === true || sel.deferred === true) return true
  const state = String(sel.state || '').trim().toUpperCase()
  return state === 'VOIDED' || state === 'REMOVED' || state === 'VOID'
}

function computeSelectionMoneyCents(sel: any): {
  qty: number
  grossLineCents: number
  finalLineCents: number
  itemRefundCents: number
} {
  const rawQty = Number(sel?.quantity)
  const qty = Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 1
  let finalLineCents = Math.max(0, toCents(sel?.price ?? 0))

  // Prioridad canónica Toast v2: preDiscountPrice (total línea) -> receiptLinePrice * qty -> price
  const hasPreDiscount =
    sel?.preDiscountPrice !== null &&
    sel?.preDiscountPrice !== undefined &&
    Number.isFinite(Number(sel.preDiscountPrice)) &&
    Number(sel.preDiscountPrice) > 0
  const hasReceiptLine =
    sel?.receiptLinePrice !== null &&
    sel?.receiptLinePrice !== undefined &&
    Number.isFinite(Number(sel.receiptLinePrice)) &&
    Number(sel.receiptLinePrice) > 0

  let grossLineCents: number
  if (hasPreDiscount) {
    grossLineCents = Math.max(0, toCents(sel.preDiscountPrice))
  } else if (hasReceiptLine) {
    grossLineCents = Math.max(0, Math.round(Number(sel.receiptLinePrice) * qty * 100))
  } else {
    grossLineCents = finalLineCents
  }

  // Asegurar que el bruto nunca sea menor al neto cobrado por anomalía de redondeo
  if (grossLineCents < finalLineCents) {
    grossLineCents = finalLineCents
  }

  // Alinear con impuestos incluidos (igual que lib/toast-api.ts y lib/toast-accounting.ts)
  if (String(sel?.taxInclusion || '').trim().toUpperCase() === 'INCLUDED') {
    const taxCents = Math.max(0, toCents(sel?.tax ?? 0))
    finalLineCents = Math.max(0, finalLineCents - taxCents)
    grossLineCents = Math.max(0, grossLineCents - taxCents)
  }

  const itemRefundCents = Math.max(0, toCents(sel?.refundDetails?.refundAmount ?? sel?.refundAmount ?? 0))

  return { qty, grossLineCents, finalLineCents, itemRefundCents }
}

interface DiscountCandidate {
  disc: any
  guid: string | null
  name: string
  amtCents: number
  voided: boolean
}

function normalizeDiscountCandidates(rawList: any): DiscountCandidate[] {
  if (!Array.isArray(rawList)) return []
  return rawList.map((disc: any) => ({
    disc,
    guid: extractGuid(disc),
    name: readDiscountName(disc),
    amtCents: readToastDiscountAmountCents(disc),
    voided: isVoidedToastDiscount(disc),
  }))
}

function sortCandidatesDeterministically(a: DiscountCandidate, b: DiscountCandidate): number {
  if (b.amtCents !== a.amtCents) return b.amtCents - a.amtCents
  const nameCmp = a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })
  if (nameCmp !== 0) return nameCmp
  return String(a.guid || '').localeCompare(String(b.guid || ''))
}

/**
 * Reconcilia de forma exacta y determinista todos los descuentos de un solo cheque de Toast POS.
 */
export function reconcileCheckDiscounts(
  check: any,
  options?: ReconcileCheckOptions
): CheckDiscountAudit {
  const fallbackApprover = options?.fallbackApproverName || DEFAULT_FALLBACK_NAME
  const resolveApprover = options?.resolveApprover || createEmployeeNameResolver()

  const checkGuid = extractGuid(check)
  const checkNumberRaw = check?.displayNumber ?? options?.orderDisplayNumber ?? checkGuid ?? null
  const checkNumber = checkNumberRaw !== null && checkNumberRaw !== undefined && String(checkNumberRaw).trim()
    ? String(checkNumberRaw).trim()
    : null

  const paymentStatus = String(check?.paymentStatus || '').trim().toUpperCase()
  const isClosedOrPaid = !paymentStatus || paymentStatus === 'CLOSED' || paymentStatus === 'PAID'
  const isVoidedOrUnpaid = Boolean(check?.voided || check?.deleted || !isClosedOrPaid)

  const paymentsRaw = Array.isArray(check?.payments) ? check.payments : []
  const payments: CheckPaymentSummary[] = []
  let tipTotalCents = 0
  let paymentRefundCents = 0
  let activePaymentCount = 0
  let fullyRefundedPaymentCount = 0

  for (const p of paymentsRaw) {
    if (!p || typeof p !== 'object') continue
    const pVoided = Boolean(p.voided || String(p.paymentStatus || '').trim().toUpperCase() === 'VOIDED')
    const pAmtCents = toCents(p.amount ?? 0)
    const pTipCents = toCents(p.tipAmount ?? 0)
    const pRefStatus = String(p.refundStatus || 'NONE').trim().toUpperCase() || 'NONE'
    const pRefCents = Math.max(0, toCents(p.refundAmount ?? 0))

    payments.push({
      type: String(p.type || p.displayName || p.paymentName || 'PAYMENT').trim(),
      amount: fromCents(pAmtCents),
      tipAmount: fromCents(pTipCents),
      refundStatus: pRefStatus,
      refundAmount: fromCents(pRefCents),
    })

    if (!pVoided) {
      activePaymentCount++
      tipTotalCents += pTipCents
      paymentRefundCents += pRefCents
      if (pRefStatus === 'FULL' || (pAmtCents > 0 && pRefCents >= pAmtCents - 1)) {
        fullyRefundedPaymentCount++
      }
    }
  }

  const selectionsRaw = Array.isArray(check?.selections) ? check.selections : []
  let grossSumCents = 0
  let itemNetSumCents = 0
  let itemRefundSumCents = 0

  const activeSelections: Array<{
    sel: any
    itemName: string | null
    grossLineCents: number
    finalLineCents: number
    itemRefundCents: number
    isFullyRefundedItem: boolean
  }> = []

  for (const sel of selectionsRaw) {
    if (isSelectionInactive(sel) || isGiftCardSelection(sel)) continue
    const money = computeSelectionMoneyCents(sel)
    grossSumCents += money.grossLineCents
    itemNetSumCents += money.finalLineCents
    itemRefundSumCents += money.itemRefundCents

    activeSelections.push({
      sel,
      itemName: String(sel?.displayName || sel?.item?.name || '').trim() || null,
      grossLineCents: money.grossLineCents,
      finalLineCents: money.finalLineCents,
      itemRefundCents: money.itemRefundCents,
      isFullyRefundedItem: money.finalLineCents > 0 && money.itemRefundCents >= money.finalLineCents - 1,
    })
  }

  const hasCheckAmount =
    check?.amount !== null && check?.amount !== undefined && Number.isFinite(Number(check.amount))
  const checkAmountCents = hasCheckAmount ? Math.max(0, toCents(check.amount)) : itemNetSumCents
  const netSubtotalCents = hasCheckAmount
    ? Math.min(itemNetSumCents, checkAmountCents)
    : itemNetSumCents

  // Si no hay selecciones pero el cheque trae amount y taxAmount, conservar neto reportado
  const effectiveNetSubtotalCents = activeSelections.length > 0 ? netSubtotalCents : checkAmountCents
  const totalRealDiscountCents = Math.max(0, grossSumCents - effectiveNetSubtotalCents)
  const taxCents = Math.max(0, toCents(check?.taxAmount ?? 0))
  const totalAmountCents =
    check?.totalAmount !== null && check?.totalAmount !== undefined && Number.isFinite(Number(check.totalAmount))
      ? Math.max(0, toCents(check.totalAmount))
      : effectiveNetSubtotalCents + taxCents + tipTotalCents

  const refundTotalCents = Math.max(itemRefundSumCents, paymentRefundCents)
  const isFullyRefunded =
    (activePaymentCount > 0 && fullyRefundedPaymentCount === activePaymentCount) ||
    (effectiveNetSubtotalCents + taxCents > 0 &&
      refundTotalCents >= effectiveNetSubtotalCents + taxCents - 1)

  const appliedDiscounts: AppliedDiscountDetail[] = []
  const suppressedDiscounts: SuppressedDiscount[] = []
  const seenDiscGuids = new Set<string>()
  let totalKeptCents = 0

  // PASS 1: Descuentos a nivel platillo (`sel.appliedDiscounts`) acotados al descuento real de esa línea
  for (const entry of activeSelections) {
    const candidates = normalizeDiscountCandidates(entry.sel?.appliedDiscounts)
    if (candidates.length === 0) continue

    const inferredItemDiscCents = Math.max(0, entry.grossLineCents - entry.finalLineCents)
    const activeCandidates: DiscountCandidate[] = []

    for (const c of candidates) {
      if (c.voided) {
        if (c.amtCents > 0) {
          suppressedDiscounts.push({ guid: c.guid, name: c.name, amount: fromCents(c.amtCents), scope: 'ITEM', reason: 'VOIDED' })
        }
        continue
      }
      if (c.amtCents <= 0) continue
      if (entry.isFullyRefundedItem) {
        suppressedDiscounts.push({ guid: c.guid, name: c.name, amount: fromCents(c.amtCents), scope: 'ITEM', reason: 'VOIDED' })
        continue
      }
      activeCandidates.push(c)
    }

    activeCandidates.sort(sortCandidatesDeterministically)

    let itemKeptCents = 0
    const seenItemAmts = new Set<number>()

    for (const c of activeCandidates) {
      if (c.guid && seenDiscGuids.has(c.guid)) {
        suppressedDiscounts.push({ guid: c.guid, name: c.name, amount: fromCents(c.amtCents), scope: 'ITEM', reason: 'GHOST_DUPLICATE' })
        continue
      }

      if (inferredItemDiscCents === 0 || totalRealDiscountCents === 0) {
        suppressedDiscounts.push({ guid: c.guid, name: c.name, amount: fromCents(c.amtCents), scope: 'ITEM', reason: 'OVER_BUDGET' })
        continue
      }

      if (
        itemKeptCents > 0 &&
        Math.abs(c.amtCents - inferredItemDiscCents) <= ROUNDING_TOLERANCE_CENTS &&
        seenItemAmts.has(c.amtCents)
      ) {
        suppressedDiscounts.push({ guid: c.guid, name: c.name, amount: fromCents(c.amtCents), scope: 'ITEM', reason: 'GHOST_DUPLICATE' })
        continue
      }

      const fitsItemBudget = itemKeptCents + c.amtCents <= inferredItemDiscCents + ROUNDING_TOLERANCE_CENTS
      const fitsGlobalBudget = totalKeptCents + c.amtCents <= totalRealDiscountCents + ROUNDING_TOLERANCE_CENTS

      if (fitsItemBudget && fitsGlobalBudget) {
        itemKeptCents += c.amtCents
        totalKeptCents += c.amtCents
        seenItemAmts.add(c.amtCents)
        if (c.guid) seenDiscGuids.add(c.guid)

        appliedDiscounts.push({
          guid: c.guid,
          name: c.name,
          amount: fromCents(c.amtCents),
          scope: 'ITEM',
          itemName: entry.itemName,
          approverName: resolveApprover(c.disc?.approver, fallbackApprover),
        })
      } else {
        suppressedDiscounts.push({
          guid: c.guid,
          name: c.name,
          amount: fromCents(c.amtCents),
          scope: 'ITEM',
          reason: itemKeptCents > 0 && c.amtCents <= inferredItemDiscCents + ROUNDING_TOLERANCE_CENTS ? 'SUPERSEDED' : 'OVER_BUDGET',
        })
      }
    }
  }

  // PASS 2: Descuentos a nivel cheque (`check.appliedDiscounts`) contra el presupuesto remanente
  const remainingBudgetCents = Math.max(0, totalRealDiscountCents - totalKeptCents)
  const checkCandidatesRaw = normalizeDiscountCandidates(check?.appliedDiscounts)
  const activeCheckCandidates: DiscountCandidate[] = []

  for (const c of checkCandidatesRaw) {
    if (c.voided) {
      if (c.amtCents > 0) {
        suppressedDiscounts.push({ guid: c.guid, name: c.name, amount: fromCents(c.amtCents), scope: 'CHECK', reason: 'VOIDED' })
      }
      continue
    }
    if (c.amtCents <= 0) continue
    activeCheckCandidates.push(c)
  }

  activeCheckCandidates.sort(sortCandidatesDeterministically)

  let checkKeptCents = 0
  const seenCheckAmts = new Set<number>()

  for (const c of activeCheckCandidates) {
    if (c.guid && seenDiscGuids.has(c.guid)) {
      suppressedDiscounts.push({ guid: c.guid, name: c.name, amount: fromCents(c.amtCents), scope: 'CHECK', reason: 'GHOST_DUPLICATE' })
      continue
    }

    if (remainingBudgetCents === 0) {
      suppressedDiscounts.push({
        guid: c.guid,
        name: c.name,
        amount: fromCents(c.amtCents),
        scope: 'CHECK',
        reason: totalKeptCents > 0 ? 'SUPERSEDED' : 'OVER_BUDGET',
      })
      continue
    }

    // Regla anti-fantasma (#141 West Covina: $9.93 + $9.93 cuando remainingBudget = $9.93).
    // NO suprime dos descuentos distintos de igual monto cuya suma sí cabe en el presupuesto (ej. $5 + $5 en $10).
    if (
      checkKeptCents > 0 &&
      Math.abs(c.amtCents - remainingBudgetCents) <= ROUNDING_TOLERANCE_CENTS &&
      seenCheckAmts.has(c.amtCents)
    ) {
      suppressedDiscounts.push({ guid: c.guid, name: c.name, amount: fromCents(c.amtCents), scope: 'CHECK', reason: 'GHOST_DUPLICATE' })
      continue
    }

    if (checkKeptCents + c.amtCents <= remainingBudgetCents + ROUNDING_TOLERANCE_CENTS) {
      checkKeptCents += c.amtCents
      totalKeptCents += c.amtCents
      seenCheckAmts.add(c.amtCents)
      if (c.guid) seenDiscGuids.add(c.guid)

      appliedDiscounts.push({
        guid: c.guid,
        name: c.name,
        amount: fromCents(c.amtCents),
        scope: 'CHECK',
        itemName: null,
        approverName: resolveApprover(c.disc?.approver, fallbackApprover),
      })
    } else {
      suppressedDiscounts.push({
        guid: c.guid,
        name: c.name,
        amount: fromCents(c.amtCents),
        scope: 'CHECK',
        reason: checkKeptCents > 0 && c.amtCents <= remainingBudgetCents + ROUNDING_TOLERANCE_CENTS ? 'SUPERSEDED' : 'OVER_BUDGET',
      })
    }
  }

  const distinctMap = new Map<string, string>()
  for (const d of appliedDiscounts) {
    const key = normalizeTextForMatch(d.name)
    if (key && !distinctMap.has(key)) distinctMap.set(key, d.name)
  }
  const distinctTypes = Array.from(distinctMap.values())
  const severity = classifyDoubleDiscountSeverity(distinctTypes)

  return {
    checkGuid,
    checkNumber,
    grossSubtotal: fromCents(grossSumCents),
    realDiscountTotal: fromCents(totalRealDiscountCents),
    netSubtotal: fromCents(effectiveNetSubtotalCents),
    taxAmount: fromCents(taxCents),
    tipAmount: fromCents(tipTotalCents),
    totalAmount: fromCents(totalAmountCents),
    refundTotal: fromCents(refundTotalCents),
    isDoubleDiscount: severity !== null,
    severity,
    distinctTypes,
    appliedDiscounts,
    suppressedDiscounts,
    payments,
    isVoidedOrUnpaid,
    isFullyRefunded,
  }
}

/**
 * Reconcilia una orden completa (1..N cheques) de Toast POS API v2.
 */
export function reconcileOrderDiscounts(
  order: any,
  meta: ReconcileOrderMeta
): OrderDiscountAudit {
  const resolver = meta.resolveEmployeeName || createEmployeeNameResolver(meta.employeeMap)

  let fallbackServerName = meta.fallbackServerName || 'Sistema Automático'
  if (order?.diningOption && meta.diningOptionsMap) {
    const optId = extractGuid(order.diningOption)
    if (optId && meta.diningOptionsMap[optId]) {
      fallbackServerName = `Integración: ${meta.diningOptionsMap[optId]}`
    }
  }

  const rawServerObj =
    order?.server ||
    order?.checks?.[0]?.server ||
    order?.checks?.[0]?.payments?.[0]?.server ||
    order?.creator
  const serverName = resolver(rawServerObj, fallbackServerName)

  const rawChecks = Array.isArray(order?.checks) ? order.checks : []
  const checks = rawChecks.map((check: any) =>
    reconcileCheckDiscounts(check, {
      resolveApprover: resolver,
      fallbackApproverName: serverName,
      orderDisplayNumber: order?.displayNumber ?? null,
    })
  )

  let grossCents = 0
  let discCents = 0
  let netCents = 0
  let taxCents = 0
  let tipCents = 0
  let totalCents = 0
  let refundCents = 0
  let anyDouble = false

  for (const c of checks) {
    if (c.isVoidedOrUnpaid) continue
    grossCents += toCents(c.grossSubtotal)
    discCents += toCents(c.realDiscountTotal)
    netCents += toCents(c.netSubtotal)
    taxCents += toCents(c.taxAmount)
    tipCents += toCents(c.tipAmount)
    totalCents += toCents(c.totalAmount)
    refundCents += toCents(c.refundTotal)
    if (c.isDoubleDiscount) anyDouble = true
  }

  let businessDate: string | null = meta.businessDate || null
  if (!businessDate && order?.businessDate) {
    const rawBd = String(order.businessDate).replace(/\D/g, '')
    if (rawBd.length === 8) {
      businessDate = `${rawBd.slice(0, 4)}-${rawBd.slice(4, 6)}-${rawBd.slice(6, 8)}`
    }
  }

  return {
    storeId: meta.storeId,
    storeName: meta.storeName,
    businessDate,
    serverName: serverName || null,
    checks,
    totals: {
      grossSubtotal: fromCents(grossCents),
      realDiscountTotal: fromCents(discCents),
      netSubtotal: fromCents(netCents),
      taxAmount: fromCents(taxCents),
      tipAmount: fromCents(tipCents),
      totalAmount: fromCents(totalCents),
      refundTotal: fromCents(refundCents),
    },
    isDoubleDiscount: anyDouble,
  }
}

/**
 * Convierte un `OrderDiscountAudit` reconciliado en filas listas para persistir en `sales_discounts_log`
 * vía la RPC atómica `replace_store_date_discounts`.
 */
export function buildDiscountRowsFromAudit(
  audit: OrderDiscountAudit,
  meta: BuildDiscountRowsMeta
): NormalizedDiscountRow[] {
  const rows: NormalizedDiscountRow[] = []
  const orderId = String(meta.orderId || 'N/A').trim() || 'N/A'
  const serverName = audit.serverName || meta.defaultServerName || DEFAULT_FALLBACK_NAME

  for (const check of audit.checks) {
    if (check.isVoidedOrUnpaid || check.isFullyRefunded) continue
    if (check.realDiscountTotal < 0.01) continue
    if (check.appliedDiscounts.length === 0) continue

    const checkId = String(check.checkNumber || check.checkGuid || 'N/A').trim() || 'N/A'

    for (const disc of check.appliedDiscounts) {
      if (disc.amount <= 0) continue
      rows.push({
        store_id: meta.storeId,
        store_name: meta.storeName,
        business_date: meta.businessDate,
        discount_name: disc.name,
        discount_amount: disc.amount,
        approver_name: disc.approverName || serverName,
        server_name: serverName,
        order_id: orderId,
        check_id: checkId,
        check_guid: check.checkGuid || null,
        discount_guid: disc.guid || null,
        discount_scope: disc.scope,
        check_real_discount: check.realDiscountTotal,
        check_gross_subtotal: check.grossSubtotal,
        opened_date: meta.openedDate || null,
      })
    }
  }

  return rows
}

/**
 * Helper de limpieza para remover campos internos (`isVoidedOrUnpaid`, `isFullyRefunded`)
 * antes de serializar `discountAudit` en la respuesta JSON de `/api/toast-order-detail`.
 */
export function stripInternalAuditFields(audit: OrderDiscountAudit): OrderDiscountAudit {
  return {
    ...audit,
    checks: audit.checks.map(({ isVoidedOrUnpaid: _v, isFullyRefunded: _r, ...rest }) => rest),
  }
}
