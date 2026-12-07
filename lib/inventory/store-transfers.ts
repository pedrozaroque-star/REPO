/**
 * @module lib/inventory/store-transfers
 * @description Gestión y agregación determinista de Traspasos / Traslados de mercancía entre
 *              sucursales (`public.inventory_store_transfers`) en Tacos Gavilan.
 *
 * @businessRules
 * - Cuando una sucursal A traslada/presta bolsas, cajas o unidades de mercancía a una sucursal B
 *   durante el día laboral `transfer_date` (`06:00 AM` a `05:59 AM` LA):
 *     * Para la sucursal que ENTREGA (`from_store_id`), el disponible físico disminuye en `-quantity`.
 *     * Para la sucursal que RECIBE (`to_store_id`), el disponible físico aumenta en `+quantity`.
 * - Únicamente los traslados con `status = 'confirmed'` impactan los cálculos oficiales de:
 *     1. Orden Diaria (`app/inventory/orders/actions.ts` — sobrante sugerido telescópico).
 *     2. Balance de Masas Histórico (`lib/inventory/historical-mass-balance.ts`).
 *     3. Toast Vendido vs. Sobrantes (`lib/inventory/toast-meat-sold-resolver.ts` y `/api/inventory/meat-analysis`).
 *     4. Reporte Teórico vs. Físico (`lib/inventory/executive-theoretical-vs-physical.ts`).
 *     5. Alertas Ejecutivas de Porciones y Sobrantes (`lib/inventory/portion-control-alerts.ts`).
 * - Valuación contable inter-sucursal: cada línea guarda `unit_cost_usd` (Costo Tienda en USD),
 *   normalizando `Papelito Para Torta` (`fb83420e-8c32-4e85-a29d-e74de2055807`) a costo por pieza (`cost / qpu`).
 * - Convención temporal exacta: un traslado con `transfer_date = D` ocurre físicamente durante la
 *   jornada comercial `D` (después del conteo de cierre de `D - 1` y antes del conteo de cierre de `D`),
 *   por lo que en cualquier tramo telescópico entre conteos `(t0, t1]` se suman los traslados con
 *   `t0 < transfer_date <= t1` (`[t0 + 1 .. t1]`).
 *
 * @dataFlow
 * - `public.inventory_store_transfers` -> `fetchConfirmedStoreTransfers()` ->
 *   `buildStoreItemDateNetTransferMap()` -> Motores de Orden Diaria, Sobrantes, TVF y Alertas.
 *
 * @notes
 * - Incluye paginación `.range()` determinista (`order('transfer_date'), order('id')`) anti-límite de 1,000 filas.
 * - [2026-11-30] Extendido con campos aditivos de vale multi-producto (`transferGroupId`, `folioCode`,
 *   `reason`, `carrierName`, `unitCostUsd`, `rejectionReason`) conservando 100% retrocompatibilidad.
 * - [2026-12-05] Guardia estricta contra `storeIds`/`itemIds` inválidos (`[NaN]`, vacíos) que antes
 *   eliminaban el filtro SQL y escaneaban todas las sucursales; agregado `fetchPendingStoreTransfersSummary()`
 *   (solo columnas escalares, paginado) para alertar en TVF sobre traslados pendientes sin confirmar.
 */

import crypto from 'crypto'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { PAPELITO_TORTA_ITEM_ID } from '@/lib/inventory/food-cost-item-scope'

export type StoreTransferStatus = 'pending' | 'confirmed' | 'rejected'
export type StoreTransferReason = 'emergency' | 'loan' | 'rebalance' | 'other'

export const VALID_TRANSFER_REASONS: readonly StoreTransferReason[] = [
  'emergency',
  'loan',
  'rebalance',
  'other',
] as const

export interface StoreTransferRecord {
  id: string
  transferGroupId: string
  folioCode: string | null
  transferDate: string
  fromStoreId: number
  toStoreId: number
  inventoryItemId: string
  quantity: number
  unitCostUsd: number | null
  reason: StoreTransferReason
  carrierName: string | null
  status: StoreTransferStatus
  notes: string | null
  rejectionReason: string | null
  createdByUserId: number | null
  createdByName: string | null
  confirmedByUserId: number | null
  confirmedByName: string | null
  confirmedAt: string | null
  createdAt: string
}

export interface NetStoreTransferBucket {
  netQty: number
  inQty: number
  outQty: number
  transferTags: string[]
}

const PAGE_SIZE = 1000

/**
 * Calcula el costo unitario oficial de Tienda (USD) para valuar un traslado de inventario,
 * aplicando la normalización canónica por pieza para `Papelito Para Torta`.
 */
export function computeTransferUnitCostUsd(params: {
  itemId: string
  purchaseUnitCost: number | string | null | undefined
  quantityPerUnit?: number | string | null | undefined
}): number {
  const rawCost = Number(params.purchaseUnitCost)
  if (!Number.isFinite(rawCost) || rawCost <= 0) return 0
  if (params.itemId === PAPELITO_TORTA_ITEM_ID) {
    const qpu = Number(params.quantityPerUnit || 60)
    const divisor = Number.isFinite(qpu) && qpu >= 10 ? qpu : 60
    return Math.round((rawCost / divisor) * 10000) / 10000
  }
  return Math.round(rawCost * 10000) / 10000
}

/**
 * Genera un folio legible único para un vale multi-producto de traslado (ej. `TR-261130-A4F9`).
 */
export function generateTransferFolioCode(transferDateIso: string): string {
  const compactDate = String(transferDateIso || '')
    .replace(/-/g, '')
    .slice(2, 8)
  const datePart = /^\d{6}$/.test(compactDate) ? compactDate : '000000'
  const randomPart = crypto.randomBytes(2).toString('hex').toUpperCase()
  return `TR-${datePart}-${randomPart}`
}

export function normalizeTransferReason(raw: unknown): StoreTransferReason {
  const val = String(raw || '').trim().toLowerCase()
  if (val === 'emergency' || val === 'loan' || val === 'rebalance' || val === 'other') {
    return val
  }
  return 'loan'
}

export async function fetchConfirmedStoreTransfers(params: {
  supabase?: any
  storeIds?: number[]
  itemIds?: string[]
  minDate: string
  maxDate: string
}): Promise<StoreTransferRecord[]> {
  const { storeIds, itemIds, minDate, maxDate } = params
  if (!minDate || !maxDate || minDate > maxDate) return []
  if (storeIds && storeIds.length === 0) return []
  if (itemIds && itemIds.length === 0) return []

  const db = params.supabase || (await getSupabaseAdminClient())
  const storeSet = storeIds ? new Set(storeIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)) : null
  if (storeSet && storeSet.size === 0) return []
  const cleanedItemIds = itemIds ? Array.from(new Set(itemIds.map((id) => String(id || '').trim()).filter(Boolean))) : null
  if (cleanedItemIds && cleanedItemIds.length === 0) return []
  const storeFilterCsv =
    storeSet && storeSet.size > 0 ? Array.from(storeSet).join(',') : null

  const rows: any[] = []
  let from = 0
  const MAX_PAGES = 20
  let pageCount = 0
  while (pageCount < MAX_PAGES) {
    pageCount += 1
    const to = from + PAGE_SIZE - 1
    let query = db
      .from('inventory_store_transfers')
      .select(
        'id, transfer_group_id, folio_code, transfer_date, from_store_id, to_store_id, inventory_item_id, quantity, unit_cost_usd, reason, carrier_name, status, notes, rejection_reason, created_by_user_id, created_by_name, confirmed_by_user_id, confirmed_by_name, confirmed_at, created_at'
      )
      .eq('status', 'confirmed')
      .gte('transfer_date', minDate)
      .lte('transfer_date', maxDate)
      .order('transfer_date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to)

    if (cleanedItemIds && cleanedItemIds.length > 0 && cleanedItemIds.length <= 200) {
      query = query.in('inventory_item_id', cleanedItemIds)
    }
    if (storeFilterCsv) {
      query = query.or(`from_store_id.in.(${storeFilterCsv}),to_store_id.in.(${storeFilterCsv})`)
    }

    const { data, error } = await query
    if (error) {
      if (String(error.code || '') === '42P01') return []
      throw new Error(`Error consultando inventory_store_transfers: ${error.message}`)
    }
    const batch = data || []
    rows.push(...batch)
    if (batch.length < PAGE_SIZE) break
    from += PAGE_SIZE
  }

  const itemSet = cleanedItemIds && cleanedItemIds.length > 200 ? new Set(cleanedItemIds) : null
  const mapped: StoreTransferRecord[] = []
  for (const r of rows) {
    const qty = Number(r.quantity)
    const fromId = Number(r.from_store_id)
    const toId = Number(r.to_store_id)
    const itemId = String(r.inventory_item_id)
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(fromId) || !Number.isFinite(toId)) {
      continue
    }
    if (storeSet && !storeSet.has(fromId) && !storeSet.has(toId)) {
      continue
    }
    if (itemSet && !itemSet.has(itemId)) {
      continue
    }
    const rawUnitCost = r.unit_cost_usd !== null && r.unit_cost_usd !== undefined ? Number(r.unit_cost_usd) : null
    mapped.push({
      id: String(r.id),
      transferGroupId: String(r.transfer_group_id || r.id),
      folioCode: r.folio_code ? String(r.folio_code) : null,
      transferDate: String(r.transfer_date),
      fromStoreId: fromId,
      toStoreId: toId,
      inventoryItemId: itemId,
      quantity: qty,
      unitCostUsd: rawUnitCost !== null && Number.isFinite(rawUnitCost) ? rawUnitCost : null,
      reason: normalizeTransferReason(r.reason),
      carrierName: r.carrier_name ? String(r.carrier_name) : null,
      status: (r.status as StoreTransferStatus) || 'confirmed',
      notes: r.notes ? String(r.notes) : null,
      rejectionReason: r.rejection_reason ? String(r.rejection_reason) : null,
      createdByUserId:
        r.created_by_user_id !== null && r.created_by_user_id !== undefined ? Number(r.created_by_user_id) : null,
      createdByName: r.created_by_name ? String(r.created_by_name) : null,
      confirmedByUserId:
        r.confirmed_by_user_id !== null && r.confirmed_by_user_id !== undefined ? Number(r.confirmed_by_user_id) : null,
      confirmedByName: r.confirmed_by_name ? String(r.confirmed_by_name) : null,
      confirmedAt: r.confirmed_at ? String(r.confirmed_at) : null,
      createdAt: String(r.created_at || ''),
    })
  }

  return mapped
}

/**
 * Construye un mapa indexado por `${storeId}::${inventoryItemId}::${transferDate}` con el flujo
 * neto (`+recibido - entregado`) y etiquetas legibles para trazabilidad en Orden Diaria / TVF / Sobrantes.
 */
export function buildStoreItemDateNetTransferMap(
  transfers: StoreTransferRecord[],
  allowedStoreIds?: Set<number>
): Map<string, NetStoreTransferBucket> {
  const map = new Map<string, NetStoreTransferBucket>()

  const applyDelta = (storeId: number, itemId: string, dateStr: string, delta: number, tag: string) => {
    if (allowedStoreIds && !allowedStoreIds.has(storeId)) return
    const key = `${storeId}::${itemId}::${dateStr}`
    const cur = map.get(key) || { netQty: 0, inQty: 0, outQty: 0, transferTags: [] }
    cur.netQty = Math.round((cur.netQty + delta) * 10000) / 10000
    if (delta > 0) cur.inQty = Math.round((cur.inQty + delta) * 10000) / 10000
    if (delta < 0) cur.outQty = Math.round((cur.outQty + Math.abs(delta)) * 10000) / 10000
    if (!cur.transferTags.includes(tag)) cur.transferTags.push(tag)
    map.set(key, cur)
  }

  for (const t of transfers) {
    const qtyFmt = Number.isInteger(t.quantity) ? String(t.quantity) : t.quantity.toFixed(2)
    const folioPrefix = t.folioCode ? `[${t.folioCode}] ` : ''
    applyDelta(
      t.fromStoreId,
      t.inventoryItemId,
      t.transferDate,
      -t.quantity,
      `${folioPrefix}Traslado -> #${t.toStoreId} (-${qtyFmt})`
    )
    applyDelta(
      t.toStoreId,
      t.inventoryItemId,
      t.transferDate,
      t.quantity,
      `${folioPrefix}Traslado <- #${t.fromStoreId} (+${qtyFmt})`
    )
  }

  return map
}

export interface PendingStoreTransferItem {
  id: string
  transferGroupId: string
  folioCode: string | null
  transferDate: string
  fromStoreId: number
  toStoreId: number
  inventoryItemId: string
  quantity: number
  createdByName: string | null
}

export interface PendingStoreTransfersSummary {
  totalCount: number
  affectedStoreIds: number[]
  affectedItemIds: string[]
  countByStoreId: Record<number, number>
  items: PendingStoreTransferItem[]
}

/**
 * Consulta en modo solo-lectura (columnas escalares explícitas, sin `SELECT *`) los traslados
 * en estado `'pending'` dentro de `[minDate, maxDate]` para que TVF y reportes puedan advertir
 * que existen préstamos inter-sucursal sin confirmar que podrían explicar faltantes o consumos negativos.
 */
export async function fetchPendingStoreTransfersSummary(params: {
  supabase?: any
  storeIds?: number[]
  itemIds?: string[]
  minDate: string
  maxDate: string
}): Promise<PendingStoreTransfersSummary> {
  const empty: PendingStoreTransfersSummary = {
    totalCount: 0,
    affectedStoreIds: [],
    affectedItemIds: [],
    countByStoreId: {},
    items: [],
  }
  const { storeIds, itemIds, minDate, maxDate } = params
  if (!minDate || !maxDate || minDate > maxDate) return empty
  if (storeIds && storeIds.length === 0) return empty
  if (itemIds && itemIds.length === 0) return empty

  const storeSet = storeIds ? new Set(storeIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)) : null
  if (storeSet && storeSet.size === 0) return empty
  const cleanedItemIds = itemIds ? Array.from(new Set(itemIds.map((id) => String(id || '').trim()).filter(Boolean))) : null
  if (cleanedItemIds && cleanedItemIds.length === 0) return empty

  const db = params.supabase || (await getSupabaseAdminClient())
  const storeFilterCsv = storeSet && storeSet.size > 0 ? Array.from(storeSet).join(',') : null

  const rows: any[] = []
  let from = 0
  const MAX_PAGES = 10
  for (let page = 0; page < MAX_PAGES; page++) {
    const to = from + PAGE_SIZE - 1
    let query = db
      .from('inventory_store_transfers')
      .select(
        'id, transfer_group_id, folio_code, transfer_date, from_store_id, to_store_id, inventory_item_id, quantity, created_by_name'
      )
      .eq('status', 'pending')
      .gte('transfer_date', minDate)
      .lte('transfer_date', maxDate)
      .order('transfer_date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to)

    if (cleanedItemIds && cleanedItemIds.length > 0 && cleanedItemIds.length <= 200) {
      query = query.in('inventory_item_id', cleanedItemIds)
    }
    if (storeFilterCsv) {
      query = query.or(`from_store_id.in.(${storeFilterCsv}),to_store_id.in.(${storeFilterCsv})`)
    }

    const { data, error } = await query
    if (error) {
      if (String(error.code || '') === '42P01') return empty
      throw new Error(`Error consultando traslados pendientes en inventory_store_transfers: ${error.message}`)
    }
    const batch = data || []
    rows.push(...batch)
    if (batch.length < PAGE_SIZE) break
    from += PAGE_SIZE
  }

  const itemSet = cleanedItemIds && cleanedItemIds.length > 200 ? new Set(cleanedItemIds) : null
  const affectedStoreSet = new Set<number>()
  const affectedItemSet = new Set<string>()
  const countByStoreId: Record<number, number> = {}
  const items: PendingStoreTransferItem[] = []

  for (const r of rows) {
    const qty = Number(r.quantity)
    const fromId = Number(r.from_store_id)
    const toId = Number(r.to_store_id)
    const itemId = String(r.inventory_item_id || '')
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(fromId) || !Number.isFinite(toId) || !itemId) {
      continue
    }
    if (storeSet && !storeSet.has(fromId) && !storeSet.has(toId)) continue
    if (itemSet && !itemSet.has(itemId)) continue

    items.push({
      id: String(r.id),
      transferGroupId: String(r.transfer_group_id || r.id),
      folioCode: r.folio_code ? String(r.folio_code) : null,
      transferDate: String(r.transfer_date),
      fromStoreId: fromId,
      toStoreId: toId,
      inventoryItemId: itemId,
      quantity: qty,
      createdByName: r.created_by_name ? String(r.created_by_name) : null,
    })

    affectedItemSet.add(itemId)
    if (!storeSet || storeSet.has(fromId)) {
      affectedStoreSet.add(fromId)
      countByStoreId[fromId] = (countByStoreId[fromId] || 0) + 1
    }
    if (!storeSet || storeSet.has(toId)) {
      affectedStoreSet.add(toId)
      countByStoreId[toId] = (countByStoreId[toId] || 0) + 1
    }
  }

  return {
    totalCount: items.length,
    affectedStoreIds: Array.from(affectedStoreSet).sort((a, b) => a - b),
    affectedItemIds: Array.from(affectedItemSet),
    countByStoreId,
    items,
  }
}
