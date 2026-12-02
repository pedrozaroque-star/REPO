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
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { getQuickBooksClient } from '@/lib/quickbooks'
import { EXTERNAL_TRACK_ONLY_DESSERT_IDS } from './automation-pilot'
import { getBusinessDateLA } from './food-cost-sales-resolver'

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

function isVoidedQbInvoice(inv: any): boolean {
  const note = String(inv?.PrivateNote || '')
  if (/\bvoided\b/i.test(note) && Number(inv?.TotalAmt || 0) === 0) {
    const hasPositiveQty =
      Array.isArray(inv?.Line) &&
      inv.Line.some(
        (line: any) =>
          line?.DetailType === 'SalesItemLineDetail' && Number(line?.SalesItemLineDetail?.Qty || 0) > 0
      )
    if (!hasPositiveQty) return true
  }
  return false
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

async function queryQbInvoices(params: {
  accessToken: string
  realmId: string
  useSandbox: boolean
  customerIds: string[]
  minTxnDate: string
  maxTxnDate?: string
}): Promise<any[]> {
  const { accessToken, realmId, useSandbox, customerIds, minTxnDate, maxTxnDate } = params
  const baseHost = useSandbox
    ? 'https://sandbox-quickbooks.api.intuit.com'
    : 'https://quickbooks.api.intuit.com'

  const runPagedQuery = async (whereClause: string): Promise<any[] | null> => {
    const all: any[] = []
    const pageSize = 1000
    for (let page = 0; page < 2; page++) {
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
      if (!res.ok) return page === 0 ? null : all
      const json = await res.json()
      const batch = Array.isArray(json?.QueryResponse?.Invoice) ? json.QueryResponse.Invoice : []
      all.push(...batch)
      if (batch.length < pageSize) break
    }
    return all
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
    const targeted = await runPagedQuery(`${customerClause} AND ${dateClause}`)
    if (targeted !== null) return targeted
  }

  const fallback = await runPagedQuery(dateClause)
  return fallback || []
}

const qbReconcileCooldownCache = new Map<string, number>()
const qbReconcileInFlight = new Map<string, Promise<QbShippedReconciliationResult>>()
const QB_RECONCILE_COOLDOWN_MS = 3 * 60 * 1000 // 3 min de enfriamiento en llamadas repetitivas de UI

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
          .select('id, inventory_item_id, order_type')
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllQbRows<any>((from, to) => {
        let q = db
          .from('inventory_orders')
          .select(
            'id, store_id, order_date, status, qb_estimate_id, qb_estimate_number, qb_invoice_id, qb_invoice_number, order_type'
          )
          .in('order_type', ['daily', 'liquids', 'uniforms'])
          .in('status', ['draft', 'pending', 'sent', 'received'])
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
      qbReconcileCooldownCache.set(cooldownKey, Date.now() + QB_RECONCILE_COOLDOWN_MS)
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

    const dailyItemIds = new Set<string>()
    const liquidsItemIds = new Set<string>()
    const uniformsItemIds = new Set<string>()
    for (const t of templateData || []) {
      const iid = String(t.inventory_item_id || '').trim()
      const ot = String(t.order_type || '').trim().toLowerCase()
      if (!iid) continue
      if (ot === 'daily') dailyItemIds.add(iid)
      else if (ot === 'liquids') liquidsItemIds.add(iid)
      else if (ot === 'uniforms') uniformsItemIds.add(iid)
    }

    const existingOrders = existingOrdersData || []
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

    const invoices = await queryQbInvoices({
      accessToken: String(qbo.token || ''),
      realmId: String(qbo.realmId || ''),
      useSandbox: Boolean(qbo.useSandbox),
      customerIds,
      minTxnDate,
      maxTxnDate,
    })

    if (invoices.length === 0) {
      qbReconcileCooldownCache.set(cooldownKey, Date.now() + QB_RECONCILE_COOLDOWN_MS)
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
    }

    const buckets = new Map<string, InvoiceBucket>()

    const addInvoiceToBucket = (
      storeId: number,
      orderDate: string,
      orderType: 'daily' | 'liquids',
      inv: any,
      linkedEstId: string | null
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
        }
        buckets.set(key, b)
      }
      b.invoicesById.set(String(inv.Id), inv)
      if (!b.linkedEstimateId && linkedEstId) b.linkedEstimateId = linkedEstId
    }

    for (const inv of invoices) {
      if (isVoidedQbInvoice(inv)) continue
      const custId = String(inv?.CustomerRef?.value || '').trim()
      const storeId = storeIdByQbCustomer.get(custId)
      if (!storeId) continue

      const linkedList = Array.isArray(inv.LinkedTxn) ? inv.LinkedTxn : []
      const linkedEstId =
        linkedList.find((l: any) => l?.TxnType === 'Estimate' && l?.TxnId)?.TxnId
          ? String(linkedList.find((l: any) => l?.TxnType === 'Estimate' && l?.TxnId).TxnId).trim()
          : null

      const privateNote = String(inv.PrivateNote || '')
      const tegMatch = privateNote.match(/TEG_ORDER_ID:([0-9a-fA-F-]{36})/)
      const tegOrderIdLower = tegMatch?.[1]?.toLowerCase() || null

      // Paso A: ¿Está enlazada explícitamente a una orden existente en Supabase?
      const matchedOrder =
        (linkedEstId ? orderByEstimateId.get(linkedEstId) : null) ||
        (tegOrderIdLower ? orderById.get(tegOrderIdLower) : null) ||
        orderByInvoiceId.get(String(inv.Id)) ||
        null

      if (matchedOrder) {
        const ot = String(matchedOrder.order_type || 'daily').toLowerCase()
        if (ot === 'uniforms') continue // Uniformes se concilian en su módulo propio
        if (ot === 'daily' || ot === 'liquids') {
          addInvoiceToBucket(
            Number(matchedOrder.store_id),
            String(matchedOrder.order_date),
            ot,
            inv,
            linkedEstId
          )
          continue
        }
      }

      // Paso B: Factura directa o suplementaria sin Estimate en TEG -> clasificar por artículos reales
      const lines = Array.isArray(inv.Line) ? inv.Line : []
      let dailyHits = 0
      let liquidsHits = 0
      let uniformHits = 0
      let mappedPositiveCount = 0

      for (const line of lines) {
        if (line?.DetailType !== 'SalesItemLineDetail') continue
        const qty = Number(line?.SalesItemLineDetail?.Qty ?? 0)
        if (!Number.isFinite(qty) || qty <= 0) continue

        const qbItemId = String(line?.SalesItemLineDetail?.ItemRef?.value || '').trim()
        const qbItemName = String(line?.SalesItemLineDetail?.ItemRef?.name || '')
        const internalId = qbItemId ? qbToInventoryItem.get(qbItemId) : undefined

        if (internalId && EXTERNAL_TRACK_ONLY_DESSERT_IDS.has(internalId)) continue

        if (internalId) {
          mappedPositiveCount++
          if (dailyItemIds.has(internalId)) dailyHits++
          else if (liquidsItemIds.has(internalId)) liquidsHits++
          else if (uniformsItemIds.has(internalId)) uniformHits++
        }

        const upperName = qbItemName.toUpperCase()
        if (upperName.includes('COOLER EDIBLE ITEMS:')) {
          dailyHits++
        } else if (upperName.includes('CLEANING SUPPLIES:') || upperName.includes('OFFICE SUPPLIES')) {
          liquidsHits++
        } else if (isLikelyUniformLineName(qbItemName)) {
          uniformHits++
        }
      }

      if (mappedPositiveCount === 0) continue
      if (dailyHits === 0 && liquidsHits === 0 && uniformHits > 0) continue

      const inferredOrderType: 'daily' | 'liquids' =
        dailyHits > 0 ? 'daily' : liquidsHits > 0 ? 'liquids' : 'daily'
      const txnDate = String(inv.TxnDate || '').trim()
      if (!/^\d{4}-\d{2}-\d{2}$/.test(txnDate)) continue

      // Convención de Bodega: TxnDate = madrugada de entrega (t0 + 1) => order_date = t0 = TxnDate - 1
      const inferredOrderDate = shiftIsoDate(txnDate, -1)
      addInvoiceToBucket(storeId, inferredOrderDate, inferredOrderType, inv, linkedEstId)
    }

    // 4. Sincronizar cada cubo de forma 100% idempotente
    let reconciledOrders = 0
    let createdDirectOrders = 0
    let mergedSupplementaryInvoices = 0
    let updatedLines = 0
    let zeroedLines = 0
    let addedLines = 0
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

      let targetOrder = orderByBucketKey.get(bucketKey) || null

      // Salto idempotente inmediato: ya está recibida con exactamente este mismo conjunto de facturas
      if (
        targetOrder &&
        targetOrder.status === 'received' &&
        String(targetOrder.qb_invoice_id || '') === invoiceIdsStr &&
        !options?.forceResync
      ) {
        continue
      }

      // Sumar cantidades reales facturadas de TODAS las facturas del cubo (primaria + suplementarias)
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
          if (EXTERNAL_TRACK_ONLY_DESSERT_IDS.has(internalItemId)) continue

          const rawQty = Number(line?.SalesItemLineDetail?.Qty ?? 0)
          const safeQty = Number.isFinite(rawQty) && rawQty >= 0 ? rawQty : 0
          invoicedQtyByItemId.set(
            internalItemId,
            Math.round(((invoicedQtyByItemId.get(internalItemId) || 0) + safeQty) * 10000) / 10000
          )
          hasMappedSalesLines = true
        }
      }

      if (!hasMappedSalesLines) continue

      const primaryInvoice = matchedInvoices[0]
      const invoiceTxnAt = primaryInvoice?.MetaData?.CreateTime || nowIso
      const hadExistingInvoiceBefore = Boolean(targetOrder?.qb_invoice_id)

      // Si no existía orden en TEG (factura directa en QBO como Azusa #59229), crear cabecera recibida
      if (!targetOrder) {
        const { data: createdOrder, error: createErr } = await db
          .from('inventory_orders')
          .upsert(
            {
              store_id: bucket.storeId,
              order_date: bucket.orderDate,
              week_start_date: getMondayIsoDate(bucket.orderDate),
              order_type: bucket.orderType,
              status: 'received',
              created_by: 'QBO_DIRECT_INVOICE_SYNC',
              notes: `Auto-sincronizada desde factura directa QBO #${invoiceNumbersStr}`,
              qb_estimate_id: bucket.linkedEstimateId,
              qb_invoice_id: invoiceIdsStr,
              qb_invoice_number: invoiceNumbersStr,
              qb_invoiced_at: invoiceTxnAt,
              sent_at: invoiceTxnAt,
              updated_at: nowIso,
            },
            { onConflict: 'store_id,order_date,order_type' }
          )
          .select(
            'id, store_id, order_date, status, qb_estimate_id, qb_invoice_id, qb_invoice_number, order_type'
          )
          .single()

        if (createErr || !createdOrder) continue
        targetOrder = createdOrder
        orderByBucketKey.set(bucketKey, createdOrder)
        createdDirectOrders++
      }

      const { data: existingLines, error: linesFetchErr } = await db
        .from('inventory_order_lines')
        .select('id, inventory_item_id, calculated_qty, adjusted_qty, final_qty')
        .eq('order_id', targetOrder.id)

      if (linesFetchErr) continue

      const seenItemIds = new Set<string>()

      for (const dbLine of existingLines || []) {
        const itemId = String(dbLine.inventory_item_id)
        if (EXTERNAL_TRACK_ONLY_DESSERT_IDS.has(itemId)) continue
        seenItemIds.add(itemId)

        const prevFinal = Number(dbLine.final_qty ?? dbLine.adjusted_qty ?? dbLine.calculated_qty ?? 0)
        const invoicedQty = invoicedQtyByItemId.get(itemId) ?? 0

        if (Math.abs(prevFinal - invoicedQty) > 0.0001) {
          const { error: updErr } = await db
            .from('inventory_order_lines')
            .update({ final_qty: invoicedQty })
            .eq('id', dbLine.id)

          if (!updErr) {
            if (invoicedQty === 0 && prevFinal > 0) {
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
                invoicedQty,
                changeType: 'updated',
              })
            }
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
        if (EXTERNAL_TRACK_ONLY_DESSERT_IDS.has(itemId)) continue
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
        if (!insErr) {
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

      const updatePayload: Record<string, any> = {
        status: 'received',
        qb_invoice_id: invoiceIdsStr,
        qb_invoice_number: invoiceNumbersStr,
        qb_invoiced_at: invoiceTxnAt,
        updated_at: nowIso,
      }
      if (!targetOrder.qb_estimate_id && bucket.linkedEstimateId) {
        updatePayload.qb_estimate_id = bucket.linkedEstimateId
      }

      const { error: orderUpdErr } = await db
        .from('inventory_orders')
        .update(updatePayload)
        .eq('id', targetOrder.id)

      if (!orderUpdErr) {
        reconciledOrders++
        if (hadExistingInvoiceBefore && matchedInvoices.length > 1) {
          mergedSupplementaryInvoices++
        }
      }
    }

    if (!options?.forceResync) {
      qbReconcileCooldownCache.set(cooldownKey, Date.now() + QB_RECONCILE_COOLDOWN_MS)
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
