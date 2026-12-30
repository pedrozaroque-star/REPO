/**
 * @module lib/ventas-orders-utils
 * @description Utilidades puras compartidas entre `GET /api/ventas/orders`, `components/sales/DailyOrdersList.tsx`
 *   y las simulaciones automatizadas para normalizar, ordenar y formatear las **Órdenes del Día** de Toast POS
 *   en el módulo **Ventas** de **Tacos Gavilan**.
 *
 * @businessRules
 * - Excluye órdenes anuladas/eliminadas (`voided === true || deleted === true`) y cheques anulados/eliminados.
 * - Calcula el total de cada orden en centavos enteros (`USD`) usando la misma regla de `reconcileOrderDiscounts`
 *   (`lib/discounts/toast-discount-engine.ts`): prioriza `check.totalAmount` y, si falta, suma `amount + taxAmount + tips`,
 *   de modo que el monto listado coincida al centavo con el ticket abierto en `ReceiptDetailModal`.
 * - Mapea el nombre de `diningOption` dinámicamente con `diningOptionsMap` (nunca GUIDs hardcodeados).
 * - Orden por defecto: `openedAt` descendente (fecha y hora más recientes arriba).
 * - El ordenamiento por `# Orden` es numérico natural (`#102 > #99 > #9`), y la fecha/hora siempre se muestra
 *   en zona horaria `America/Los_Angeles` (formato `MM/DD/YYYY` + `hh:mm AM/PM`).
 *
 * @dataFlow
 * - Toast `/orders/v2/ordersBulk` -> `extractDailyOrdersFromToast()` -> `sortDailyOrders()` -> UI `DailyOrdersList`.
 */

export interface VentasDailyOrderItem {
  orderGuid: string
  orderNumber: string
  openedAt: string | null
  diningOption: string
  total: number
  hasRefund: boolean
  checkCount: number
  checkGuid: string | null
}

export type VentasOrderSortKey = 'openedAt' | 'orderNumber' | 'diningOption' | 'total'
export type VentasOrderSortDirection = 'asc' | 'desc'

interface ToastRawPayment {
  tipAmount?: number | string | null
  refundStatus?: string | null
  refund?: {
    refundAmount?: number | string | null
  } | null
}

interface ToastRawCheck {
  guid?: string | null
  displayNumber?: string | number | null
  voided?: boolean | null
  deleted?: boolean | null
  amount?: number | string | null
  taxAmount?: number | string | null
  totalAmount?: number | string | null
  diningOption?: { guid?: string | null; name?: string | null } | null
  payments?: ToastRawPayment[] | null
}

export interface ToastRawBulkOrder {
  guid?: string | null
  id?: string | null
  displayNumber?: string | number | null
  openedDate?: string | null
  createdDate?: string | null
  voided?: boolean | null
  deleted?: boolean | null
  diningOption?: { guid?: string | null; name?: string | null } | null
  checks?: ToastRawCheck[] | null
}

function toCents(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 100)
}

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso || typeof iso !== 'string') return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function normalizeOrderNumber(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value).trim()
}

const naturalNumberCollator = new Intl.Collator('en-US', {
  numeric: true,
  sensitivity: 'base',
})

const alphaCollator = new Intl.Collator('en-US', {
  sensitivity: 'base',
})

const laDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  month: '2-digit',
  day: '2-digit',
  year: 'numeric',
})

const laTimeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
})

function compareOrderNumbers(a: string, b: string): number {
  const cleanA = a.trim()
  const cleanB = b.trim()
  if (!cleanA && !cleanB) return 0
  if (!cleanA) return 1
  if (!cleanB) return -1
  const digitsOnlyA = /^\d+$/.test(cleanA)
  const digitsOnlyB = /^\d+$/.test(cleanB)
  if (digitsOnlyA && digitsOnlyB) {
    const numA = Number(cleanA)
    const numB = Number(cleanB)
    if (Number.isFinite(numA) && Number.isFinite(numB) && numA !== numB) {
      return numA - numB
    }
  }
  return naturalNumberCollator.compare(cleanA, cleanB)
}

/**
 * Compara dos órdenes según la llave y dirección indicadas.
 * Los valores vacíos o fechas inválidas siempre se envían al final para mantener limpia la lectura.
 */
export function compareDailyOrders(
  a: VentasDailyOrderItem,
  b: VentasDailyOrderItem,
  key: VentasOrderSortKey,
  direction: VentasOrderSortDirection
): number {
  const mult = direction === 'asc' ? 1 : -1

  if (key === 'openedAt') {
    const msA = parseTimestampMs(a.openedAt)
    const msB = parseTimestampMs(b.openedAt)
    if (msA === null && msB === null) return compareOrderNumbers(a.orderNumber, b.orderNumber) * mult
    if (msA === null) return 1
    if (msB === null) return -1
    if (msA !== msB) return (msA - msB) * mult
    return compareOrderNumbers(a.orderNumber, b.orderNumber) * mult
  }

  if (key === 'orderNumber') {
    const hasA = Boolean(a.orderNumber.trim())
    const hasB = Boolean(b.orderNumber.trim())
    if (!hasA && !hasB) return 0
    if (!hasA) return 1
    if (!hasB) return -1
    const cmp = compareOrderNumbers(a.orderNumber, b.orderNumber)
    if (cmp !== 0) return cmp * mult
    const msA = parseTimestampMs(a.openedAt) ?? 0
    const msB = parseTimestampMs(b.openedAt) ?? 0
    return (msB - msA)
  }

  if (key === 'diningOption') {
    const strA = a.diningOption.trim()
    const strB = b.diningOption.trim()
    if (!strA && !strB) {
      return (parseTimestampMs(b.openedAt) ?? 0) - (parseTimestampMs(a.openedAt) ?? 0)
    }
    if (!strA) return 1
    if (!strB) return -1
    const cmp = alphaCollator.compare(strA, strB)
    if (cmp !== 0) return cmp * mult
    return (parseTimestampMs(b.openedAt) ?? 0) - (parseTimestampMs(a.openedAt) ?? 0)
  }

  // total
  if (a.total !== b.total) return (a.total - b.total) * mult
  return (parseTimestampMs(b.openedAt) ?? 0) - (parseTimestampMs(a.openedAt) ?? 0)
}

export function sortDailyOrders(
  orders: readonly VentasDailyOrderItem[],
  key: VentasOrderSortKey = 'openedAt',
  direction: VentasOrderSortDirection = 'desc'
): VentasDailyOrderItem[] {
  return [...orders].sort((a, b) => compareDailyOrders(a, b, key, direction))
}

/**
 * Normaliza la respuesta cruda de Toast `/orders/v2/ordersBulk` en filas ligeras para la lista diaria.
 */
export function extractDailyOrdersFromToast(
  rawOrders: readonly ToastRawBulkOrder[],
  diningOptionsMap: Record<string, string>
): VentasDailyOrderItem[] {
  const result: VentasDailyOrderItem[] = []
  const seenGuids = new Set<string>()

  for (const order of rawOrders) {
    if (!order || order.voided === true || order.deleted === true) continue
    const orderGuid = String(order.guid || order.id || '').trim()
    if (!orderGuid || seenGuids.has(orderGuid.toLowerCase())) continue

    const rawChecks = Array.isArray(order.checks) ? order.checks : []
    const activeChecks = rawChecks.filter((c) => c && c.voided !== true && c.deleted !== true)
    if (rawChecks.length > 0 && activeChecks.length === 0) continue

    let totalCents = 0
    let hasRefund = false
    for (const check of activeChecks) {
      const payments = Array.isArray(check.payments) ? check.payments : []
      let tipCents = 0
      for (const p of payments) {
        if (!p) continue
        tipCents += Math.max(0, toCents(p.tipAmount ?? 0))
        const refStatus = String(p.refundStatus || '').trim().toUpperCase()
        const refAmtCents = toCents(p.refund?.refundAmount ?? 0)
        if ((refStatus && refStatus !== 'NONE') || refAmtCents > 0) {
          hasRefund = true
        }
      }

      if (check.totalAmount !== null && check.totalAmount !== undefined && Number.isFinite(Number(check.totalAmount))) {
        totalCents += Math.max(0, toCents(check.totalAmount))
      } else {
        const amountCents = Math.max(0, toCents(check.amount ?? 0))
        const taxCents = Math.max(0, toCents(check.taxAmount ?? 0))
        totalCents += amountCents + taxCents + tipCents
      }
    }

    const diningGuid = String(
      order.diningOption?.guid || activeChecks.find((c) => c.diningOption?.guid)?.diningOption?.guid || ''
    ).trim()
    const mappedDining = diningGuid ? (diningOptionsMap[diningGuid] || '').trim() : ''
    const fallbackDiningName = String(
      order.diningOption?.name || activeChecks.find((c) => c.diningOption?.name)?.diningOption?.name || ''
    ).trim()

    const orderNumber =
      normalizeOrderNumber(order.displayNumber) ||
      normalizeOrderNumber(activeChecks.find((c) => c.displayNumber !== null && c.displayNumber !== undefined)?.displayNumber) ||
      ''

    const openedAt =
      (typeof order.openedDate === 'string' && order.openedDate.trim()) ||
      (typeof order.createdDate === 'string' && order.createdDate.trim()) ||
      null

    const firstCheckGuid = activeChecks.find((c) => c.guid)?.guid
    seenGuids.add(orderGuid.toLowerCase())

    result.push({
      orderGuid,
      orderNumber,
      openedAt,
      diningOption: mappedDining || fallbackDiningName,
      total: Number((totalCents / 100).toFixed(2)),
      hasRefund,
      checkCount: activeChecks.length,
      checkGuid: firstCheckGuid ? String(firstCheckGuid).trim() : null,
    })
  }

  return sortDailyOrders(result, 'openedAt', 'desc')
}

/**
 * Formatea una fecha ISO de Toast estrictamente en `America/Los_Angeles` (`MM/DD/YYYY` + `h:mm AM/PM`).
 */
export function formatOrderDateTimeLA(isoString: string | null | undefined): {
  date: string
  time: string
  full: string
} {
  const ms = parseTimestampMs(isoString)
  if (ms === null) return { date: '—', time: '', full: '—' }
  const dt = new Date(ms)
  const date = laDateFormatter.format(dt)
  const time = laTimeFormatter.format(dt)
  return {
    date,
    time,
    full: `${date} ${time} PT`,
  }
}
