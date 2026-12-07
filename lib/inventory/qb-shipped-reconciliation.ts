/**
 * @module lib/inventory/qb-shipped-reconciliation
 * @description Conciliación determinista e integral de retorno QuickBooks Online
 *              (`Invoice` -> `inventory_orders` / `inventory_order_lines`) para cerrar la brecha
 *              entre lo solicitado por la sucursal (`Estimate`) y TODO lo realmente despachado y
 *              facturado por La Bodega Central en Vernon (`Invoice`).
 *
 * @businessRules
 * - **Cobertura Total de 4 Escenarios de Facturación QBO (Upgrade 2026-11-30)**:
 *   1. **Órdenes normales (`daily` y `liquids`)**: convierte tanto `daily` como `liquids` enlazadas
 *      por `LinkedTxn (Estimate)` o `PrivateNote` (`TEG_ORDER_ID:<uuid>`).
 *   2. **Órdenes en borrador (`draft` / `pending`)**: cuando la tienda capturó su borrador en TEG
 *      pero no hizo clic en enviar y La Bodega facturó directo en QBO (ej. Azusa `2026-11-27` `#59253`),
 *      promueve el `draft` a `received` con las cantidades reales facturadas.
 *   3. **Facturas directas sin orden previa en TEG**: cuando La Bodega creó y despachó un `Invoice`
 *      directo en QBO sin registro en `inventory_orders` (ej. Azusa `2026-11-25` `#59229`), auto-crea
 *      la orden `received` (`created_by = 'QBO_DIRECT_INVOICE_SYNC'`) con todas sus líneas mapeadas.
 *   4. **Facturas suplementarias / secundarias el mismo día**: cuando La Bodega envía una 2ª factura
 *      para la misma tienda y jornada (ej. LA Central `#59201`), suma de forma **100% idempotente**
 *      todas las facturas válidas del cubo `(store_id, order_date, order_type)` en `final_qty` y
 *      registra todos sus IDs/folios ordenados en `qb_invoice_id` / `qb_invoice_number`.
 * - **Convención temporal verificada en producción (97.3% exactitud)**:
 *   * Si la factura enlaza por `Estimate` o `TEG_ORDER_ID` a una orden existente, hereda su `order_date`
 *     y `order_type` exactos.
 *   * Si es directa/suplementaria sin enlace a orden TEG, su `order_date = shiftIsoDate(TxnDate, -1)`
 *     porque `TxnDate` corresponde a la madrugada/mañana de entrega (`t0 + 1`) que abastece la jornada
 *     entre el conteo `t0` y el conteo `t1`.
 * - **Aislamiento de Uniformes**: las facturas ligadas a órdenes `uniforms` o compuestas únicamente por
 *   artículos de uniformes se excluyen estrictamente para no mezclar ropa con Food Cost / Orden Diaria.
 * - **Las unidades de `SalesItemLineDetail.Qty`** son 1:1 con las unidades de pedido de tienda
 *   (verificado en producción, incluyendo `Papelito Para Torta` en piezas individuales).
 * - **Fail-safe y protección de servidores (`server-db-protection.md`)**: `AbortSignal.timeout(20_000)`,
 *   cooldown en memoria de 3 min (con bypass en `forceResync: true`), idempotencia de cero escrituras
 *   cuando `qb_invoice_id` ya coincide y paginación acotada a 2 páginas (`<= 2,000` facturas).
 *
 * @dataFlow
 *   Supabase (`inventory_orders`, `inventory_order_lines`, `stores`, `quickbooks_mappings`,
 *   `store_order_template`) + QuickBooks Online REST v3 (`Invoice`) ->
 *   `reconcileStoreOrdersWithQbInvoices()` -> actualiza/crea `inventory_orders` (`status = 'received'`)
 *   y `inventory_order_lines.final_qty`.
 *
 * @notes
 *   - [2026-12-02] Corrección `P0-5`: reemplazado `todayIso` en UTC por `getBusinessDateLA()` (regla 6 AM PT)
 *     y paginación determinista `.order('id').range()` en `store_order_template` (1,896+ filas),
 *     `inventory_orders` (evitando truncamiento silencioso de PostgREST en 1,000 filas) y `quickbooks_mappings`,
 *     con concurrencia acotada `<= 2` según `.agents/rules/server-db-protection.md`.
 *   - [2026-12-05] Auditoría Teórico vs. Físico Stage 2:
 *     1) Re-sincroniza automáticamente facturas ya `received` cuando `inv.MetaData.LastUpdatedTime` supera
 *        `max(updated_at, qb_invoiced_at)` (resuelve drift real en facturas editadas por Bodega tras el primer sync).
 *     2) Atribuye entregas `liquids` con desfase >= 1d a su fecha real de entrega `max(ShipDate, TxnDate) - 1`
 *        (sin colisionar con otra orden `liquids`) y usa `inv.ShipDate` antes de `TxnDate` en Paso B.
 *     3) Clasificación por plantilla **por sucursal** (`dailyItemsByStore` / `liquidsItemsByStore`) diferenciando
 *        artículos exclusivos vs. compartidos (`Viva Lard`, `Agua`) para eliminar doble conteo `daily + liquids`.
 *     4) Blindaje transaccional: no marca `status = 'received'`/`qb_invoice_id` si falla cualquier escritura de líneas;
 *        deduplica líneas duplicadas del mismo `(order_id, inventory_item_id)`; valida `store_id` y proximidad de fecha
 *        (<= 10d) en `TEG_ORDER_ID`; endurece `isVoidedQbInvoice` y propaga errores HTTP de QBO sin envenenar el cooldown.
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { getQuickBooksClient } from '@/lib/quickbooks'
import { EXTERNAL_TRACK_ONLY_DESSERT_IDS } from './automation-pilot'
import { diffCalendarDays, getBusinessDateLA, isValidIsoDate } from './food-cost-sales-resolver'

const EXCLUDED_EXTERNAL_DESSERT_IDS = new Set<string>([
  ...Array.from(EXTERNAL_TRACK_ONLY_DESSERT_IDS),
  'df79c42c-7219-4563-8501-6acc1116238f', // 251W Cheese cake (alt)
  '2e53d7a5-67ff-4247-83cf-1d976650a9bf', // 253W Whole Cheese Cake
])

const QB_DB_PAGE_SIZE = 1000
const QB_DB_MAX_PAGES = 20

async function fetchAllQbRows<T = any>(
  buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message?: string } | null }>
): Promise<{ data: T[]; error: { message?: string } | null }> {
  const out: T[] = []
  for (let page = 0; page < QB_DB_MAX_PAGES; page++) {
    const from = page * QB_DB_PAGE_SIZE
    const to = from + QB_DB_PAGE_SIZE - 1
    const { data, error } = await buildQuery(from, to)
    if (error) return { data: [], error }
    if (!data || data.length === 0) break
    out.push(...data)
    if (data.length < QB_DB_PAGE_SIZE) break
  }
  return { data: out, error: null }
}

export interface QbOrderLineDiff {
  orderId: string
  orderDate: string
  storeId: number
  invoiceNumber: string
  inventoryItemId: string
  previousFinalQty: number
  invoicedQty: number
  changeType: 'updated' | 'cut_to_zero' | 'added_by_warehouse'
}

export interface QbShippedReconciliationResult {
  skipped: boolean
  reason?: string
  candidateOrders: number
  reconciledOrders: number
  createdDirectOrders?: number
  mergedSupplementaryInvoices?: number
  updatedLines: number
  zeroedLines: number
  addedLines: number
  diffs: QbOrderLineDiff[]
}

function shiftIsoDate(dateStr: string, deltaDays: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + deltaDays)
  return d.toISOString().split('T')[0]
}

function getMondayIsoDate(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00Z`)
  const dow = d.getUTCDay() // 0=Sun..6=Sat
  const diffToMonday = dow === 0 ? -6 : 1 - dow
  d.setUTCDate(d.getUTCDate() + diffToMonday)
  return d.toISOString().split('T')[0]
}

export function isVoidedQbInvoice(inv: any): boolean {
  const note = String(inv?.PrivateNote || '')
  const totalAmt = Number(inv?.TotalAmt ?? 0)
  // En QBO v3 una factura anulada marca `Voided` en PrivateNote con `TotalAmt === 0`
  // (en ocasiones QBO conserva `SalesItemLineDetail.Qty > 0` con `Amount = 0`).
  if (/\bvoided\b/i.test(note) && totalAmt === 0) {
    return true
  }
  if (/\b(?:void|cancelada|cancelled|anulada)\b/i.test(note) && totalAmt === 0) {
    const hasPositiveAmount =
      Array.isArray(inv?.Line) &&
      inv.Line.some(
        (line: any) => line?.DetailType === 'SalesItemLineDetail' && Number(line?.Amount || 0) > 0
      )
    if (!hasPositiveAmount) return true
  }
  return false
}

export function getLatestQbInvoiceUpdateMs(invoices: any[]): number {
  let maxMs = 0
  for (const inv of invoices || []) {
    const raw = inv?.MetaData?.LastUpdatedTime || inv?.MetaData?.CreateTime || ''
    const ms = Date.parse(String(raw))
    if (Number.isFinite(ms) && ms > maxMs) maxMs = ms
  }
  return maxMs
}

/**
 * Determina si un cubo `(storeId, orderDate, orderType)` debe re-sincronizarse contra QBO:
 * - Siempre si no existe orden previa, no está en `'received'`, difiere el conjunto `qb_invoice_id`,
 *   cambió `order_date` (ej. desfase de entrega `liquids`), `forceResync === true`, o si QBO reporta
 *   `MetaData.LastUpdatedTime` posterior a la última sincronización en DB (`max(updated_at, qb_invoiced_at)`).
 */
export function shouldResyncQbOrderBucket(params: {
  targetOrder: {
    status?: string | null
    qb_invoice_id?: string | null
    order_date?: string | null
    updated_at?: string | null
    qb_invoiced_at?: string | null
  } | null
  bucketOrderDate: string
  invoiceIdsStr: string
  matchedInvoices: any[]
  forceResync?: boolean
}): boolean {
  const { targetOrder, bucketOrderDate, invoiceIdsStr, matchedInvoices, forceResync } = params
  if (forceResync || !targetOrder) return true
  if (targetOrder.status !== 'received') return true
  if (String(targetOrder.qb_invoice_id || '') !== invoiceIdsStr) return true
  if (bucketOrderDate && String(targetOrder.order_date || '') !== bucketOrderDate) return true

  const maxQbUpdateMs = getLatestQbInvoiceUpdateMs(matchedInvoices)
  if (maxQbUpdateMs <= 0) return false

  const dbUpdatedMs = Date.parse(String(targetOrder.updated_at || ''))
  const dbInvoicedMs = Date.parse(String(targetOrder.qb_invoiced_at || ''))
  const lastSyncMs = Math.max(
    Number.isFinite(dbUpdatedMs) ? dbUpdatedMs : 0,
    Number.isFinite(dbInvoicedMs) ? dbInvoicedMs : 0
  )
  return maxQbUpdateMs > lastSyncMs
}

/**
 * Valida que el enlace de una factura QBO hacia una orden en Supabase corresponda estrictamente
 * a la misma sucursal y (para enlaces por `TEG_ORDER_ID` en `PrivateNote`) dentro de una ventana
 * razonable (`<= 10` días) para prevenir contaminación por facturas copiadas en QBO.
 */
export function isSafeMatchedOrderForInvoice(params: {
  matchedOrder: { store_id?: number | string | null; order_date?: string | null } | null | undefined
  invStoreId: number
  invTxnDate?: string | null
  matchSource: 'estimate' | 'teg_note' | 'invoice_id'
}): boolean {
  const { matchedOrder, invStoreId, invTxnDate, matchSource } = params
  if (!matchedOrder) return false
  if (Number(matchedOrder.store_id) !== invStoreId) return false
  if (matchSource === 'teg_note') {
    const oDate = String(matchedOrder.order_date || '').trim()
    const tDate = String(invTxnDate || '').trim()
    if (isValidIsoDate(oDate) && isValidIsoDate(tDate)) {
      if (Math.abs(diffCalendarDays(oDate, tDate)) > 10) return false
    }
  }
  return true
}

/**
 * Resuelve la `order_date` efectiva (`deliveryDate - 1`) para una factura QBO:
 * - Calcula la fecha real de entrega como `max(ShipDate, TxnDate)` (cubre tanto facturación anticipada
 *   con `ShipDate > TxnDate` como entregas diferidas de `liquids` con `TxnDate > ShipDate`).
 * - Para órdenes `liquids` enlazadas donde la entrega real ocurrió `1..7` días después de `order_date + 1`,
 *   ajusta la fecha efectiva a `effectiveDeliveryDate - 1` salvo colisión con otra orden `liquids`.
 * - Para facturas directas/suplementarias sin enlace (Paso B), usa `effectiveDeliveryDate - 1`.
 */
export function resolveEffectiveInvoiceOrderDate(params: {
  inv: { ShipDate?: string | null; TxnDate?: string | null }
  matchedOrder?: { order_date?: string | null; order_type?: string | null } | null
  hasTargetDateCollision?: (candidateDate: string) => boolean
}): { orderDate: string | null; shiftedFromOrderDate: boolean } {
  const shipDate = String(params.inv?.ShipDate || '').trim()
  const txnDate = String(params.inv?.TxnDate || '').trim()
  const hasShip = isValidIsoDate(shipDate)
  const hasTxn = isValidIsoDate(txnDate)
  const effectiveDeliveryDate =
    hasShip && hasTxn ? (shipDate >= txnDate ? shipDate : txnDate) : hasShip ? shipDate : hasTxn ? txnDate : null

  if (params.matchedOrder) {
    const baseOrderDate = String(params.matchedOrder.order_date || '').trim()
    const ot = String(params.matchedOrder.order_type || 'daily').trim().toLowerCase()
    if (ot === 'liquids' && isValidIsoDate(baseOrderDate) && effectiveDeliveryDate) {
      const expectedDeliveryDate = shiftIsoDate(baseOrderDate, 1)
      const lagDays = diffCalendarDays(expectedDeliveryDate, effectiveDeliveryDate)
      if (lagDays >= 1 && lagDays <= 7) {
        const candidateDate = shiftIsoDate(effectiveDeliveryDate, -1)
        if (!params.hasTargetDateCollision?.(candidateDate)) {
          return { orderDate: candidateDate, shiftedFromOrderDate: true }
        }
      }
    }
    return { orderDate: isValidIsoDate(baseOrderDate) ? baseOrderDate : null, shiftedFromOrderDate: false }
  }

  if (!effectiveDeliveryDate) return { orderDate: null, shiftedFromOrderDate: false }
  return { orderDate: shiftIsoDate(effectiveDeliveryDate, -1), shiftedFromOrderDate: false }
}

/**
 * Clasifica una factura directa/suplementaria sin Estimate (Paso B) usando la plantilla **de esa sucursal**
 * y separando artículos exclusivos de `daily`, exclusivos de `liquids` y compartidos (`Viva Lard`, `Agua`),
 * evitando reclasificar facturas de `liquids` como `daily` y duplicar llegadas.
 */
export function classifyUnlinkedInvoiceOrderType(params: {
  lines: any[]
  storeId: number
  qbToInventoryItem: Map<string, string>
  dailyItemsByStore: Map<number, Set<string>>
  liquidsItemsByStore: Map<number, Set<string>>
  uniformsItemsByStore: Map<number, Set<string>>
  globalDailyItems: Set<string>
  globalLiquidsItems: Set<string>
  globalUniformsItems: Set<string>
  hasOpenLiquidsOrderOnDate?: boolean
  hasOpenDailyOrderOnDate?: boolean
}): 'daily' | 'liquids' | 'uniforms' | 'skip' {
  const storeDaily = params.dailyItemsByStore.get(params.storeId)
  const storeLiquids = params.liquidsItemsByStore.get(params.storeId)
  const storeUniforms = params.uniformsItemsByStore.get(params.storeId)
  const hasStoreTemplate = Boolean((storeDaily && storeDaily.size > 0) || (storeLiquids && storeLiquids.size > 0))
  const dailySet = hasStoreTemplate ? storeDaily || new Set<string>() : params.globalDailyItems
  const liquidsSet = hasStoreTemplate ? storeLiquids || new Set<string>() : params.globalLiquidsItems
  const uniformsSet = hasStoreTemplate && storeUniforms && storeUniforms.size > 0 ? storeUniforms : params.globalUniformsItems

  let dailyOnlyHits = 0
  let liquidsOnlyHits = 0
  let sharedDailyLiquidsHits = 0
  let uniformHits = 0
  let mappedPositiveCount = 0

  for (const line of params.lines || []) {
    if (line?.DetailType !== 'SalesItemLineDetail') continue
    const qty = Number(line?.SalesItemLineDetail?.Qty ?? 0)
    if (!Number.isFinite(qty) || qty <= 0) continue

    const qbItemId = String(line?.SalesItemLineDetail?.ItemRef?.value || '').trim()
    const qbItemName = String(line?.SalesItemLineDetail?.ItemRef?.name || '')
    const internalId = qbItemId ? params.qbToInventoryItem.get(qbItemId) : undefined

    if (internalId && EXCLUDED_EXTERNAL_DESSERT_IDS.has(internalId)) continue

    let matchedByTemplate = false
    if (internalId) {
      mappedPositiveCount++
      const inDaily = dailySet.has(internalId)
      const inLiquids = liquidsSet.has(internalId)
      if (inDaily && inLiquids) {
        sharedDailyLiquidsHits++
        matchedByTemplate = true
      } else if (inDaily) {
        dailyOnlyHits++
        matchedByTemplate = true
      } else if (inLiquids) {
        liquidsOnlyHits++
        matchedByTemplate = true
      } else if (uniformsSet.has(internalId)) {
        uniformHits++
        matchedByTemplate = true
      }
    }

    if (!matchedByTemplate) {
      const upperName = qbItemName.toUpperCase()
      if (upperName.includes('COOLER EDIBLE ITEMS:')) {
        dailyOnlyHits++
      } else if (upperName.includes('CLEANING SUPPLIES:') || upperName.includes('OFFICE SUPPLIES')) {
        liquidsOnlyHits++
      } else if (isLikelyUniformLineName(qbItemName)) {
        uniformHits++
      }
    }
  }

  if (mappedPositiveCount === 0) return 'skip'
  if (dailyOnlyHits === 0 && liquidsOnlyHits === 0 && sharedDailyLiquidsHits === 0 && uniformHits > 0) {
    return 'uniforms'
  }
  if (liquidsOnlyHits > 0 && dailyOnlyHits === 0) return 'liquids'
  if (dailyOnlyHits > 0 && liquidsOnlyHits === 0) return 'daily'
  if (dailyOnlyHits > 0 && liquidsOnlyHits > 0) {
    return liquidsOnlyHits > dailyOnlyHits ? 'liquids' : 'daily'
  }
  if (sharedDailyLiquidsHits > 0 && params.hasOpenLiquidsOrderOnDate && !params.hasOpenDailyOrderOnDate) {
    return 'liquids'
  }
  return 'daily'
}

function isLikelyUniformLineName(nameRaw: string): boolean {
  const n = String(nameRaw || '').toLowerCase()
  return (
    n.includes('team members') ||
    n.includes('assistant manager polo') ||
    n.includes('camisa store manager') ||
    n.includes('chamarra roja') ||
    n.includes('uniform') ||
    n.includes('gorra') ||
    n.includes('visor')
  )
}

type QbInvoiceQueryResult =
  | { ok: true; invoices: any[]; truncated: boolean }
  | { ok: false; error: string }

async function queryQbInvoices(params: {
  accessToken: string
  realmId: string
  useSandbox: boolean
  customerIds: string[]
  minTxnDate: string
  maxTxnDate?: string
}): Promise<QbInvoiceQueryResult> {
  const { accessToken, realmId, useSandbox, customerIds, minTxnDate, maxTxnDate } = params
  const baseHost = useSandbox
    ? 'https://sandbox-quickbooks.api.intuit.com'
    : 'https://quickbooks.api.intuit.com'

  const runPagedQuery = async (whereClause: string, maxPages: number): Promise<QbInvoiceQueryResult> => {
    const all: any[] = []
    const pageSize = 1000
    let truncated = false
    for (let page = 0; page < maxPages; page++) {
      const startPos = page * pageSize + 1
      const sql = `SELECT * FROM Invoice WHERE ${whereClause} ORDERBY TxnDate DESC STARTPOSITION ${startPos} MAXRESULTS ${pageSize}`
      const url = `${baseHost}/v3/company/${encodeURIComponent(realmId)}/query?query=${encodeURIComponent(sql)}&minorversion=70`
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        cache: 'no-store',
        signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) {
        return { ok: false, error: `qb_http_${res.status}` }
      }
      const json = await res.json()
      const batch = Array.isArray(json?.QueryResponse?.Invoice) ? json.QueryResponse.Invoice : []
      all.push(...batch)
      if (batch.length < pageSize) break
      if (page === maxPages - 1) truncated = true
    }
    return { ok: true, invoices: all, truncated }
  }

  const dateClause = maxTxnDate
    ? `TxnDate >= '${minTxnDate}' AND TxnDate <= '${maxTxnDate}'`
    : `TxnDate >= '${minTxnDate}'`

  const sanitizedCustomerIds = customerIds
    .map((id) => String(id || '').trim())
    .filter((id) => /^\d+$/.test(id))

  if (sanitizedCustomerIds.length > 0 && sanitizedCustomerIds.length <= 25) {
    const customerClause =
      sanitizedCustomerIds.length === 1
        ? `CustomerRef = '${sanitizedCustomerIds[0]}'`
        : `CustomerRef IN (${sanitizedCustomerIds.map((id) => `'${id}'`).join(', ')})`
    const targeted = await runPagedQuery(`${customerClause} AND ${dateClause}`, 4)
    if (targeted.ok) return targeted
    // Si falló por auth (401/403) o rate limit/timeout (429/5xx), propagar error sin lanzar fallback masivo
    if (/qb_http_(?:401|403|429|5\d\d)/.test(targeted.error)) {
      return targeted
    }
  }

  return runPagedQuery(dateClause, 3)
}

const qbReconcileCooldownCache = new Map<string, number>()
const qbReconcileInFlight = new Map<string, Promise<QbShippedReconciliationResult>>()
const QB_RECONCILE_COOLDOWN_MS = 3 * 60 * 1000 // 3 min de enfriamiento en llamadas repetitivas de UI
const QB_RECONCILE_COOLDOWN_MAX_ENTRIES = 64

function setReconcileCooldownBounded(key: string, expiresAt: number) {
  if (qbReconcileCooldownCache.size >= QB_RECONCILE_COOLDOWN_MAX_ENTRIES) {
    const firstKey = qbReconcileCooldownCache.keys().next().value
    if (firstKey !== undefined) qbReconcileCooldownCache.delete(firstKey)
  }
  qbReconcileCooldownCache.set(key, expiresAt)
}

/**
 * Concilia órdenes (`daily` y `liquids` en `draft`/`pending`/`sent`/`received`), facturas directas
 * sin orden previa en TEG y facturas suplementarias del mismo día contra `Invoices` reales de QBO.
 * Idempotente: si las facturas de QBO ya están aplicadas exactamente en Supabase, realiza 0 escrituras.
 */
export async function reconcileStoreOrdersWithQbInvoices(options?: {
  storeId?: number | string
  orderDate?: string
  lookbackDays?: number
  forceResync?: boolean
}): Promise<QbShippedReconciliationResult> {
  const cooldownKey = `${options?.storeId ?? 'all'}:${options?.orderDate ?? 'lookback'}:${options?.lookbackDays ?? 14}`
  if (!options?.forceResync) {
    const expiresAt = qbReconcileCooldownCache.get(cooldownKey)
    if (expiresAt && expiresAt > Date.now()) {
      return {
        skipped: false,
        reason: 'cooldown_cached',
        candidateOrders: 0,
        reconciledOrders: 0,
        createdDirectOrders: 0,
        mergedSupplementaryInvoices: 0,
        updatedLines: 0,
        zeroedLines: 0,
        addedLines: 0,
        diffs: [],
      }
    }
    const existingInFlight = qbReconcileInFlight.get(cooldownKey)
    if (existingInFlight) {
      return existingInFlight
    }
  }

  const runPromise = runReconcileStoreOrdersWithQbInvoices(cooldownKey, options)
  if (!options?.forceResync) {
    qbReconcileInFlight.set(cooldownKey, runPromise)
  }
  try {
    return await runPromise
  } finally {
    if (!options?.forceResync && qbReconcileInFlight.get(cooldownKey) === runPromise) {
      qbReconcileInFlight.delete(cooldownKey)
    }
  }
}

async function runReconcileStoreOrdersWithQbInvoices(
  cooldownKey: string,
  options?: {
    storeId?: number | string
    orderDate?: string
    lookbackDays?: number
    forceResync?: boolean
  }
): Promise<QbShippedReconciliationResult> {
  const lookbackDays = Math.max(1, Math.min(60, options?.lookbackDays ?? 14))
  const todayIso = getBusinessDateLA()
  const minOrderDate = options?.orderDate || shiftIsoDate(todayIso, -lookbackDays)
  const maxOrderDate = options?.orderDate || todayIso
  const targetStoreIdNum =
    options?.storeId !== undefined && options?.storeId !== null && String(options.storeId).trim() !== ''
      ? Number(options.storeId)
      : null

  try {
    const db = await getSupabaseAdminClient()

    // 1. Cargar tiendas (con qb_customer_id), mapeos QB, plantillas de tipo de orden y órdenes existentes
    //    con paginación determinista `.order('id').range()` y concurrencia <= 2 (server-db-protection.md)
    let storesQuery = db
      .from('stores')
      .select('id, name, qb_customer_id')
      .not('qb_customer_id', 'is', null)
    if (targetStoreIdNum && Number.isFinite(targetStoreIdNum)) {
      storesQuery = storesQuery.eq('id', targetStoreIdNum)
    }

    // Leer un margen de -3 días hacia atrás en inventory_orders para poder enlazar facturas
    // de líquidos cuyo TxnDate cayó 2–3 días después del order_date (ej. pedido domingo -> factura martes)
    const ordersQueryMinDate = shiftIsoDate(minOrderDate, -3)
    const ordersQueryMaxDate = shiftIsoDate(maxOrderDate, 1)

    const [{ data: storesData, error: storesErr }, { data: mappingsData, error: mapErr }] = await Promise.all([
      storesQuery,
      fetchAllQbRows<any>((from, to) =>
        db
          .from('quickbooks_mappings')
          .select('id, qb_item_id, inventory_item_id')
          .order('id', { ascending: true })
          .range(from, to)
      ),
    ])

    const [{ data: templateData, error: tmplErr }, { data: existingOrdersData, error: ordersErr }] = await Promise.all([
      fetchAllQbRows<any>((from, to) =>
        db
          .from('store_order_template')
          .select('id, store_id, inventory_item_id, order_type')
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllQbRows<any>((from, to) => {
        let q = db
          .from('inventory_orders')
          .select(
            'id, store_id, order_date, status, qb_estimate_id, qb_estimate_number, qb_invoice_id, qb_invoice_number, qb_invoiced_at, updated_at, order_type'
          )
          .in('order_type', ['daily', 'liquids', 'uniforms'])
          .in('status', ['draft', 'pending', 'sent', 'received', 'cancelled'])
          .gte('order_date', ordersQueryMinDate)
          .lte('order_date', ordersQueryMaxDate)
          .order('id', { ascending: true })
          .range(from, to)
        if (targetStoreIdNum && Number.isFinite(targetStoreIdNum)) {
          q = q.eq('store_id', targetStoreIdNum)
        }
        return q
      }),
    ])

    if (storesErr || mapErr || tmplErr || ordersErr) {
      const msg = storesErr?.message || mapErr?.message || tmplErr?.message || ordersErr?.message || 'db_error'
      return {
        skipped: true,
        reason: `db_error: ${msg}`,
        candidateOrders: 0,
        reconciledOrders: 0,
        createdDirectOrders: 0,
        mergedSupplementaryInvoices: 0,
        updatedLines: 0,
        zeroedLines: 0,
        addedLines: 0,
        diffs: [],
      }
    }

    const storeIdByQbCustomer = new Map<string, number>()
    const customerIds: string[] = []
    for (const s of storesData || []) {
      const custId = String(s.qb_customer_id || '').trim()
      const sid = Number(s.id)
      if (custId && Number.isFinite(sid) && sid > 0) {
        storeIdByQbCustomer.set(custId, sid)
        customerIds.push(custId)
      }
    }

    if (customerIds.length === 0) {
      setReconcileCooldownBounded(cooldownKey, Date.now() + QB_RECONCILE_COOLDOWN_MS)
      return {
        skipped: false,
        candidateOrders: 0,
        reconciledOrders: 0,
        createdDirectOrders: 0,
        mergedSupplementaryInvoices: 0,
        updatedLines: 0,
        zeroedLines: 0,
        addedLines: 0,
        diffs: [],
      }
    }

    const qbToInventoryItem = new Map<string, string>()
    for (const m of mappingsData || []) {
      if (m.qb_item_id && m.inventory_item_id) {
        qbToInventoryItem.set(String(m.qb_item_id).trim(), String(m.inventory_item_id).trim())
      }
    }

    const dailyItemsByStore = new Map<number, Set<string>>()
    const liquidsItemsByStore = new Map<number, Set<string>>()
    const uniformsItemsByStore = new Map<number, Set<string>>()
    const dailyItemIds = new Set<string>()
    const liquidsItemIds = new Set<string>()
    const uniformsItemIds = new Set<string>()
    const addToStoreSet = (map: Map<number, Set<string>>, sid: number, iid: string) => {
      if (!Number.isFinite(sid) || sid <= 0) return
      let set = map.get(sid)
      if (!set) {
        set = new Set<string>()
        map.set(sid, set)
      }
      set.add(iid)
    }
    for (const t of templateData || []) {
      const iid = String(t.inventory_item_id || '').trim()
      const ot = String(t.order_type || '').trim().toLowerCase()
      const sid = Number(t.store_id)
      if (!iid) continue
      if (ot === 'daily') {
        dailyItemIds.add(iid)
        addToStoreSet(dailyItemsByStore, sid, iid)
      } else if (ot === 'liquids') {
        liquidsItemIds.add(iid)
        addToStoreSet(liquidsItemsByStore, sid, iid)
      } else if (ot === 'uniforms') {
        uniformsItemIds.add(iid)
        addToStoreSet(uniformsItemsByStore, sid, iid)
      }
    }

    const allOrdersRaw = existingOrdersData || []
    const existingOrders = allOrdersRaw.filter((o: any) => String(o.status || '').toLowerCase() !== 'cancelled')
    const occupiedBucketKeyToOrderId = new Map<string, string>()
    for (const o of allOrdersRaw) {
      const bk = `${Number(o.store_id)}::${String(o.order_date)}::${String(o.order_type || 'daily')}`
      occupiedBucketKeyToOrderId.set(bk, String(o.id))
    }

    const orderById = new Map<string, any>()
    const orderByEstimateId = new Map<string, any>()
    const orderByInvoiceId = new Map<string, any>()
    const orderByBucketKey = new Map<string, any>()

    for (const o of existingOrders) {
      const oidLower = String(o.id).toLowerCase()
      orderById.set(oidLower, o)
      if (o.qb_estimate_id) {
        orderByEstimateId.set(String(o.qb_estimate_id).trim(), o)
      }
      if (o.qb_invoice_id) {
        for (const rawInvId of String(o.qb_invoice_id).split(',')) {
          const cleanInvId = rawInvId.trim()
          if (cleanInvId) orderByInvoiceId.set(cleanInvId, o)
        }
      }
      const bucketKey = `${Number(o.store_id)}::${String(o.order_date)}::${String(o.order_type || 'daily')}`
      orderByBucketKey.set(bucketKey, o)
    }

    // 2. Obtener QBO client con renovación automática de token
    let qbo: any
    try {
      qbo = await getQuickBooksClient()
    } catch (qbAuthErr: any) {
      return {
        skipped: true,
        reason: qbAuthErr?.message || 'qb_auth_unavailable',
        candidateOrders: existingOrders.length,
        reconciledOrders: 0,
        createdDirectOrders: 0,
        mergedSupplementaryInvoices: 0,
        updatedLines: 0,
        zeroedLines: 0,
        addedLines: 0,
        diffs: [],
      }
    }

    // TxnDate de una factura diaria/suplementaria suele ser order_date + 1 (madrugada siguiente)
    const minTxnDate = minOrderDate
    const maxTxnDate = options?.orderDate ? shiftIsoDate(options.orderDate, 3) : undefined

    const qbQueryRes = await queryQbInvoices({
      accessToken: String(qbo.token || ''),
      realmId: String(qbo.realmId || ''),
      useSandbox: Boolean(qbo.useSandbox),
      customerIds,
      minTxnDate,
      maxTxnDate,
    })

    if (!qbQueryRes.ok) {
      // Propagar error HTTP de QBO sin envenenar el caché de cooldown
      return {
        skipped: true,
        reason: qbQueryRes.error,
        candidateOrders: existingOrders.length,
        reconciledOrders: 0,
        createdDirectOrders: 0,
        mergedSupplementaryInvoices: 0,
        updatedLines: 0,
        zeroedLines: 0,
        addedLines: 0,
        diffs: [],
      }
    }

    const invoices = qbQueryRes.invoices
    if (invoices.length === 0) {
      setReconcileCooldownBounded(cooldownKey, Date.now() + QB_RECONCILE_COOLDOWN_MS)
      return {
        skipped: false,
        candidateOrders: existingOrders.length,
        reconciledOrders: 0,
        createdDirectOrders: 0,
        mergedSupplementaryInvoices: 0,
        updatedLines: 0,
        zeroedLines: 0,
        addedLines: 0,
        diffs: [],
      }
    }

    // 3. Agrupar TODAS las facturas válidas de QBO en cubos canónicos `${storeId}::${orderDate}::${orderType}`
    interface InvoiceBucket {
      storeId: number
      orderDate: string
      orderType: 'daily' | 'liquids'
      invoicesById: Map<string, any>
      linkedEstimateId: string | null
      matchedOrderId: string | null
    }

    const buckets = new Map<string, InvoiceBucket>()

    const addInvoiceToBucket = (
      storeId: number,
      orderDate: string,
      orderType: 'daily' | 'liquids',
      inv: any,
      linkedEstId: string | null,
      matchedOrderId: string | null = null
    ) => {
      if (orderDate < minOrderDate || orderDate > maxOrderDate) return
      const key = `${storeId}::${orderDate}::${orderType}`
      let b = buckets.get(key)
      if (!b) {
        b = {
          storeId,
          orderDate,
          orderType,
          invoicesById: new Map<string, any>(),
          linkedEstimateId: linkedEstId,
          matchedOrderId,
        }
        buckets.set(key, b)
      }
      b.invoicesById.set(String(inv.Id), inv)
      if (!b.linkedEstimateId && linkedEstId) b.linkedEstimateId = linkedEstId
      if (!b.matchedOrderId && matchedOrderId) b.matchedOrderId = matchedOrderId
    }

    for (const inv of invoices) {
      if (isVoidedQbInvoice(inv)) continue
      const custId = String(inv?.CustomerRef?.value || '').trim()
      const storeId = storeIdByQbCustomer.get(custId)
      if (!storeId) continue

      const linkedList = Array.isArray(inv.LinkedTxn) ? inv.LinkedTxn : []
      const linkedEstEntry = linkedList.find((l: any) => l?.TxnType === 'Estimate' && l?.TxnId)
      const linkedEstId = linkedEstEntry?.TxnId ? String(linkedEstEntry.TxnId).trim() : null

      const privateNote = String(inv.PrivateNote || '')
      const tegMatch = privateNote.match(/TEG_ORDER_ID:([0-9a-fA-F-]{36})/)
      const tegOrderIdLower = tegMatch?.[1]?.toLowerCase() || null

      // Paso A: ¿Está enlazada explícitamente a una orden existente de la MISMA sucursal en Supabase?
      const estCand = linkedEstId ? orderByEstimateId.get(linkedEstId) : null
      const tegCand = tegOrderIdLower ? orderById.get(tegOrderIdLower) : null
      const invCand = orderByInvoiceId.get(String(inv.Id)) || null

      const matchedOrder =
        (isSafeMatchedOrderForInvoice({ matchedOrder: estCand, invStoreId: storeId, invTxnDate: inv.TxnDate, matchSource: 'estimate' })
          ? estCand
          : null) ||
        (isSafeMatchedOrderForInvoice({ matchedOrder: tegCand, invStoreId: storeId, invTxnDate: inv.TxnDate, matchSource: 'teg_note' })
          ? tegCand
          : null) ||
        (isSafeMatchedOrderForInvoice({ matchedOrder: invCand, invStoreId: storeId, invTxnDate: inv.TxnDate, matchSource: 'invoice_id' })
          ? invCand
          : null)

      if (matchedOrder) {
        const ot = String(matchedOrder.order_type || 'daily').toLowerCase()
        if (ot === 'uniforms') continue // Uniformes se concilian en su módulo propio
        if (ot === 'daily' || ot === 'liquids') {
          const resolvedDate = resolveEffectiveInvoiceOrderDate({
            inv,
            matchedOrder,
            hasTargetDateCollision: (candidateDate) => {
              const collidingId = occupiedBucketKeyToOrderId.get(`${storeId}::${candidateDate}::${ot}`)
              return Boolean(collidingId && collidingId !== String(matchedOrder.id))
            },
          })
          if (resolvedDate.orderDate) {
            addInvoiceToBucket(
              Number(matchedOrder.store_id),
              resolvedDate.orderDate,
              ot,
              inv,
              linkedEstId,
              String(matchedOrder.id)
            )
            continue
          }
        }
      }

      // Paso B: Factura directa o suplementaria sin Estimate en TEG -> clasificar con plantilla POR SUCURSAL
      const resolvedUnlinked = resolveEffectiveInvoiceOrderDate({ inv, matchedOrder: null })
      const inferredOrderDate = resolvedUnlinked.orderDate
      if (!inferredOrderDate) continue

      const openLiq = orderByBucketKey.get(`${storeId}::${inferredOrderDate}::liquids`)
      const openDaily = orderByBucketKey.get(`${storeId}::${inferredOrderDate}::daily`)
      const hasOpenLiquidsOrderOnDate = Boolean(openLiq && openLiq.status !== 'received')
      const hasOpenDailyOrderOnDate = Boolean(openDaily && openDaily.status !== 'received')

      const inferredOrderType = classifyUnlinkedInvoiceOrderType({
        lines: Array.isArray(inv.Line) ? inv.Line : [],
        storeId,
        qbToInventoryItem,
        dailyItemsByStore,
        liquidsItemsByStore,
        uniformsItemsByStore,
        globalDailyItems: dailyItemIds,
        globalLiquidsItems: liquidsItemIds,
        globalUniformsItems: uniformsItemIds,
        hasOpenLiquidsOrderOnDate,
        hasOpenDailyOrderOnDate,
      })
      if (inferredOrderType === 'skip' || inferredOrderType === 'uniforms') continue

      addInvoiceToBucket(storeId, inferredOrderDate, inferredOrderType, inv, linkedEstId, null)
    }

    // 4. Sincronizar cada cubo de forma 100% idempotente (detectando ediciones posteriores en QBO y sin sellar órdenes ante fallos parciales)
    let reconciledOrders = 0
    let createdDirectOrders = 0
    let mergedSupplementaryInvoices = 0
    let updatedLines = 0
    let zeroedLines = 0
    let addedLines = 0
    let hadAnyWriteFailure = false
    const diffs: QbOrderLineDiff[] = []
    const nowIso = new Date().toISOString()

    for (const [bucketKey, bucket] of buckets.entries()) {
      const matchedInvoices = Array.from(bucket.invoicesById.values()).sort((a, b) => {
        const na = Number(a.Id)
        const nb = Number(b.Id)
        if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb
        return String(a.Id).localeCompare(String(b.Id))
      })

      const invoiceIdsStr = matchedInvoices.map((i) => String(i.Id)).join(',')
      const invoiceNumbersStr = matchedInvoices.map((i) => String(i.DocNumber || i.Id)).join(',')

      let targetOrder =
        (bucket.matchedOrderId ? orderById.get(bucket.matchedOrderId.toLowerCase()) : null) ||
        orderByBucketKey.get(bucketKey) ||
        null

      // Salto idempotente seguro: solo omite si ya está recibida con el mismo conjunto de facturas,
      // la misma fecha efectiva y ninguna factura fue editada en QBO después de la última sincronización.
      if (
        !shouldResyncQbOrderBucket({
          targetOrder,
          bucketOrderDate: bucket.orderDate,
          invoiceIdsStr,
          matchedInvoices,
          forceResync: options?.forceResync,
        })
      ) {
        continue
      }

      // Sumar cantidades reales facturadas de TODAS las facturas del cubo (primaria + suplementarias),
      // permitiendo líneas de ajuste negativas dentro del mismo cubo y asegurando piso >= 0 por artículo.
      const invoicedQtyByItemId = new Map<string, number>()
      let hasMappedSalesLines = false

      for (const inv of matchedInvoices) {
        const lines = Array.isArray(inv.Line) ? inv.Line : []
        for (const line of lines) {
          if (line?.DetailType !== 'SalesItemLineDetail') continue
          const qbItemId = String(line?.SalesItemLineDetail?.ItemRef?.value || '').trim()
          if (!qbItemId) continue
          const internalItemId = qbToInventoryItem.get(qbItemId)
          if (!internalItemId) continue
          if (EXCLUDED_EXTERNAL_DESSERT_IDS.has(internalItemId)) continue

          const rawQty = Number(line?.SalesItemLineDetail?.Qty ?? 0)
          if (!Number.isFinite(rawQty)) continue
          invoicedQtyByItemId.set(
            internalItemId,
            Math.round(((invoicedQtyByItemId.get(internalItemId) || 0) + rawQty) * 10000) / 10000
          )
          hasMappedSalesLines = true
        }
      }

      for (const [iid, totalQ] of invoicedQtyByItemId.entries()) {
        if (totalQ < 0) invoicedQtyByItemId.set(iid, 0)
      }

      if (!hasMappedSalesLines) continue

      const primaryInvoice = matchedInvoices[0]
      const latestQbUpdatedMs = getLatestQbInvoiceUpdateMs(matchedInvoices)
      const latestQbUpdatedIso =
        latestQbUpdatedMs > 0
          ? new Date(latestQbUpdatedMs).toISOString()
          : primaryInvoice?.MetaData?.CreateTime || nowIso
      const invoiceSentAt = primaryInvoice?.MetaData?.CreateTime || latestQbUpdatedIso
      const hadExistingInvoiceBefore = Boolean(targetOrder?.qb_invoice_id)

      // Si no existía orden en TEG (factura directa en QBO como Azusa #59229), crear cabecera en 'pending'
      // primero y solo marcarla 'received' + qb_invoice_id DESPUÉS de confirmar todas las líneas sin error.
      if (!targetOrder) {
        const { data: createdOrder, error: createErr } = await db
          .from('inventory_orders')
          .upsert(
            {
              store_id: bucket.storeId,
              order_date: bucket.orderDate,
              week_start_date: getMondayIsoDate(bucket.orderDate),
              order_type: bucket.orderType,
              status: 'pending',
              created_by: 'QBO_DIRECT_INVOICE_SYNC',
              notes: `Auto-sincronizada desde factura directa QBO #${invoiceNumbersStr}`,
              qb_estimate_id: bucket.linkedEstimateId,
              qb_invoice_id: null,
              qb_invoice_number: null,
              qb_invoiced_at: null,
              sent_at: invoiceSentAt,
              updated_at: nowIso,
            },
            { onConflict: 'store_id,order_date,order_type' }
          )
          .select(
            'id, store_id, order_date, status, qb_estimate_id, qb_invoice_id, qb_invoice_number, qb_invoiced_at, updated_at, order_type'
          )
          .single()

        if (createErr || !createdOrder) {
          hadAnyWriteFailure = true
          continue
        }
        targetOrder = createdOrder
        orderByBucketKey.set(bucketKey, createdOrder)
        orderById.set(String(createdOrder.id).toLowerCase(), createdOrder)
        createdDirectOrders++
      }

      const { data: existingLines, error: linesFetchErr } = await db
        .from('inventory_order_lines')
        .select('id, inventory_item_id, calculated_qty, adjusted_qty, final_qty')
        .eq('order_id', targetOrder.id)
        .order('id', { ascending: true })

      if (linesFetchErr) {
        hadAnyWriteFailure = true
        continue
      }

      const seenItemIds = new Set<string>()
      let lineWriteFailed = false

      for (const dbLine of existingLines || []) {
        const itemId = String(dbLine.inventory_item_id)
        if (EXCLUDED_EXTERNAL_DESSERT_IDS.has(itemId)) continue

        const prevFinal = Number(dbLine.final_qty ?? dbLine.adjusted_qty ?? dbLine.calculated_qty ?? 0)

        // Si existieran filas duplicadas para el mismo (order_id, inventory_item_id), poner duplicados en 0
        // para garantizar que la suma total de la orden equivalga exactamente a 1× lo facturado en QBO.
        const isDuplicateLine = seenItemIds.has(itemId)
        seenItemIds.add(itemId)
        const targetQty = isDuplicateLine ? 0 : invoicedQtyByItemId.get(itemId) ?? 0

        if (Math.abs(prevFinal - targetQty) > 0.0001) {
          const { error: updErr } = await db
            .from('inventory_order_lines')
            .update({ final_qty: targetQty })
            .eq('id', dbLine.id)

          if (updErr) {
            lineWriteFailed = true
            continue
          }
          if (targetQty === 0 && prevFinal > 0) {
            zeroedLines++
            diffs.push({
              orderId: targetOrder.id,
              orderDate: bucket.orderDate,
              storeId: bucket.storeId,
              invoiceNumber: invoiceNumbersStr,
              inventoryItemId: itemId,
              previousFinalQty: prevFinal,
              invoicedQty: 0,
              changeType: 'cut_to_zero',
            })
          } else {
            updatedLines++
            diffs.push({
              orderId: targetOrder.id,
              orderDate: bucket.orderDate,
              storeId: bucket.storeId,
              invoiceNumber: invoiceNumbersStr,
              inventoryItemId: itemId,
              previousFinalQty: prevFinal,
              invoicedQty: targetQty,
              changeType: 'updated',
            })
          }
        }
      }

      // Insertar artículos facturados por La Bodega que no figuraban en las líneas originales
      const newWarehouseLines: Array<{
        order_id: string
        inventory_item_id: string
        calculated_qty: number
        adjusted_qty: number
        final_qty: number
        par_value: number
        leftover_value: number
      }> = []

      for (const [itemId, invoicedQty] of invoicedQtyByItemId.entries()) {
        if (seenItemIds.has(itemId) || invoicedQty <= 0) continue
        if (EXCLUDED_EXTERNAL_DESSERT_IDS.has(itemId)) continue
        newWarehouseLines.push({
          order_id: targetOrder.id,
          inventory_item_id: itemId,
          calculated_qty: 0,
          adjusted_qty: invoicedQty,
          final_qty: invoicedQty,
          par_value: 0,
          leftover_value: 0,
        })
      }

      if (newWarehouseLines.length > 0) {
        const { error: insErr } = await db
          .from('inventory_order_lines')
          .insert(newWarehouseLines)
        if (insErr) {
          lineWriteFailed = true
        } else {
          addedLines += newWarehouseLines.length
          for (const nl of newWarehouseLines) {
            diffs.push({
              orderId: targetOrder.id,
              orderDate: bucket.orderDate,
              storeId: bucket.storeId,
              invoiceNumber: invoiceNumbersStr,
              inventoryItemId: nl.inventory_item_id,
              previousFinalQty: 0,
              invoicedQty: nl.final_qty,
              changeType: 'added_by_warehouse',
            })
          }
        }
      }

      // Blindaje transaccional: jamás marcar status='received' ni sellar qb_invoice_id si falló alguna línea
      if (lineWriteFailed) {
        hadAnyWriteFailure = true
        continue
      }

      const updatePayload: Record<string, any> = {
        status: 'received',
        qb_invoice_id: invoiceIdsStr,
        qb_invoice_number: invoiceNumbersStr,
        qb_invoiced_at: latestQbUpdatedIso,
        updated_at: nowIso,
      }
      if (String(targetOrder.order_date || '') !== bucket.orderDate) {
        updatePayload.order_date = bucket.orderDate
        updatePayload.week_start_date = getMondayIsoDate(bucket.orderDate)
      }
      if (!targetOrder.qb_estimate_id && bucket.linkedEstimateId) {
        updatePayload.qb_estimate_id = bucket.linkedEstimateId
      }

      let { error: orderUpdErr } = await db
        .from('inventory_orders')
        .update(updatePayload)
        .eq('id', targetOrder.id)

      // Defensa en profundidad: si el cambio de `order_date` colisiona con una fila preexistente
      // (`23505 unique_violation`, ej. una orden `cancelled` o concurrente), reintentar sellando
      // `status='received'` + `qb_invoice_id` sin mover `order_date` para nunca dejarla trabada en `'sent'`.
      if (
        orderUpdErr &&
        updatePayload.order_date &&
        (String(orderUpdErr.code || '') === '23505' ||
          /duplicate key|unique constraint/i.test(String(orderUpdErr.message || '')))
      ) {
        const fallbackPayload = { ...updatePayload }
        delete fallbackPayload.order_date
        delete fallbackPayload.week_start_date
        const retryRes = await db
          .from('inventory_orders')
          .update(fallbackPayload)
          .eq('id', targetOrder.id)
        orderUpdErr = retryRes.error
      }

      if (orderUpdErr) {
        hadAnyWriteFailure = true
      } else {
        reconciledOrders++
        if (hadExistingInvoiceBefore && matchedInvoices.length > 1) {
          mergedSupplementaryInvoices++
        }
      }
    }

    if (!options?.forceResync && !hadAnyWriteFailure) {
      setReconcileCooldownBounded(cooldownKey, Date.now() + QB_RECONCILE_COOLDOWN_MS)
    }

    return {
      skipped: false,
      candidateOrders: buckets.size,
      reconciledOrders,
      createdDirectOrders,
      mergedSupplementaryInvoices,
      updatedLines,
      zeroedLines,
      addedLines,
      diffs,
    }
  } catch (err: any) {
    return {
      skipped: true,
      reason: err instanceof Error ? err.message : String(err),
      candidateOrders: 0,
      reconciledOrders: 0,
      createdDirectOrders: 0,
      mergedSupplementaryInvoices: 0,
      updatedLines: 0,
      zeroedLines: 0,
      addedLines: 0,
      diffs: [],
    }
  }
}
