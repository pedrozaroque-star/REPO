/**
 * @module lib/inventory/delivery-catering-boxes-cogs
 * @description Calcula el consumo extra y costo COGS de cajas oficiales `Gavilan Catering box` (SKU `231880`,
 *   UUID `b8572de9-d11a-4a3c-84eb-49ae0cb732bd`) registradas en la tableta de Entrega Blindada (`delivery_packing_audits`)
 *   para órdenes grandes de Delivery fuera de Party Trays, garantizando cero doble conteo.
 *
 * @businessRules
 *   - El ítem oficial en `inventory_items` es `PARTY_TRAY_CATERING_BOX_ITEM_ID` (`b8572de9-d11a-4a3c-84eb-49ae0cb732bd`, SKU `231880`).
 *   - Regla anti-doble-conteo: Los Party Trays / Fiesta Platters ya incluyen en su receta virtual 1 caja catering
 *     (`15-20` y `20-25` personas) o 2 cajas catering (`25-30` y `30-40` personas). Si una auditoría contiene un
 *     Party Tray, solo se descuenta como COGS adicional el excedente `Math.max(0, catering_box_count - partyTrayIncludedBoxes)`.
 *   - Para cualquier orden normal grande (burritos, tacos, platos, tortas, etc.), `partyTrayIncludedBoxes = 0`, por lo
 *     que el 100% de las cajas catering capturadas por la cajera se suman a `packaging_cost`, `total_cogs` y `inventory_usage_log`.
 *   - Respeta estrictamente el día laboral de Tacos Gavilan (6:00 AM – 5:59 AM America/Los_Angeles).
 *   - Protección de servidor (`ci_small`): consulta únicamente columnas escalares + `items_json` acotado exclusivamente a
 *     filas con `catering_box_count > 0` usando el índice parcial `idx_delivery_packing_audits_catering_boxes`.
 *
 * @dataFlow
 *   `delivery_packing_audits` (`catering_box_count > 0`) + `stores` -> `fetchExtraDeliveryCateringBoxesByStore()`
 *   -> `/api/inventory/food-cost` (Packaging COGS + `food_cost_daily_cache`) & `lib/inventory/usage-sync` (`inventory_usage_log`).
 *
 * @notes
 *   - Creado 2026-11-30 para reflejar en tiempo real en COGS las cajas catering usadas en órdenes grandes de Delivery Armor.
 *   - [2026-12-02] Blindaje `P0-4` + ventana ampliada de Catering: coerción defensiva fail-closed de `storeNumericId`
 *     (evita fuga 15× si un llamador pasa string o ID inválido) y ampliación de ventana de `packed_at` (`+5 días` / `+3d`
 *     adicionales sobre el corte laboral) combinada con filtro por `order_opened_at` para no perder órdenes de catering
 *     abiertas 2–3 días antes de empacarse.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import {
  isPartyTrayMenuItem,
  PARTY_TRAY_CATERING_BOX_ITEM_ID,
  resolvePartyTraySizeWithChannel,
} from './party-tray-guidelines'
import { addDaysIso, buildLAInstant, getBusinessDateLA } from './food-cost-sales-resolver'

export const DELIVERY_ARMOR_CATERING_BOX_PMIX_GUID = 'delivery-armor-catering-box-231880'
export const DELIVERY_ARMOR_CATERING_BOX_DISPLAY_NAME = 'Cajas Catering — Entrega Blindada (231880)'
export const DELIVERY_ARMOR_CATERING_BOX_FALLBACK_COST = 2.4864
export { PARTY_TRAY_CATERING_BOX_ITEM_ID }

const VALID_PACKED_STATUSES = ['PACKED_AND_SEALED', 'DELIVERED', 'UNCLAIMED_2H'] as const
const PAGE_SIZE = 500
const MAX_PAGES = 20

export interface DeliveryCateringBoxAuditInput {
  catering_box_count?: number | null
  status?: string | null
  items_json?: unknown
}

/**
 * Calcula cuántas cajas catering ya vienen contabilizadas en la receta virtual de Party Trays
 * dentro de los artículos de una orden de Delivery Armor.
 */
export function computePartyTrayIncludedCateringBoxes(itemsJson: unknown): number {
  if (!Array.isArray(itemsJson) || itemsJson.length === 0) return 0
  let included = 0
  for (const raw of itemsJson) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const displayName = String(item.displayName || item.name || '').trim()
    const itemGuid = typeof item.guid === 'string' ? item.guid : null
    if (!isPartyTrayMenuItem(displayName, itemGuid)) continue
    const qty = Math.max(1, Math.floor(Number(item.quantity ?? 1) || 1))
    const unitPrice = Number(item.price ?? 0) || 0
    const size = resolvePartyTraySizeWithChannel({
      itemName: displayName,
      unitPrice: qty > 0 ? unitPrice / qty : unitPrice,
      toastGuid: itemGuid,
      isDeliveryChannel: true,
    })
    const boxesPerTray = size === '25-30' || size === '30-40' ? 2 : 1
    included += boxesPerTray * qty
  }
  return included
}

/**
 * Devuelve únicamente las cajas catering adicionales a descontar en COGS / inventario teórico
 * (evitando doble conteo cuando la orden ya incluye un Party Tray).
 */
export function computeExtraCateringBoxesForCogs(row: DeliveryCateringBoxAuditInput): number {
  const status = String(row.status || '').toUpperCase()
  if (status && !VALID_PACKED_STATUSES.includes(status as any)) return 0
  const recorded = Math.max(0, Math.floor(Number(row.catering_box_count ?? 0) || 0))
  if (recorded <= 0) return 0
  const partyTrayBoxes = computePartyTrayIncludedCateringBoxes(row.items_json)
  return Math.max(0, recorded - partyTrayBoxes)
}

export interface StoreExtraCateringBoxesSummary {
  storeNumericId: number
  storeExternalId: string
  storeName: string
  totalRecordedBoxes: number
  partyTrayExcludedBoxes: number
  extraBoxesForCogs: number
  orderCount: number
}

/**
 * Consulta en Supabase todas las auditorías de Delivery Armor con `catering_box_count > 0`
 * dentro del rango de días laborales `[startDate, endDate]` (6:00 AM – 5:59 AM PT)
 * y agrega el neto de cajas catering adicionales por sucursal.
 */
export async function fetchExtraDeliveryCateringBoxesByStore(params: {
  supabase: SupabaseClient
  startDate: string
  endDate: string
  storeNumericId?: number | null
  storeExternalId?: string | null
}): Promise<Map<string, StoreExtraCateringBoxesSummary>> {
  const { supabase, startDate, endDate, storeNumericId, storeExternalId } = params
  const result = new Map<string, StoreExtraCateringBoxesSummary>()

  // 1. Resolver catálogo de tiendas (numérico <-> external_id Toast)
  const { data: storesRows, error: storesErr } = await supabase
    .from('stores')
    .select('id, name, external_id')
    .eq('is_active', true)

  if (storesErr) {
    throw new Error(`[delivery-catering-boxes-cogs] Error consultando stores: ${storesErr.message}`)
  }

  const byNumericId = new Map<number, { id: number; name: string; external_id: string }>()
  const hasExplicitStoreNumericId =
    storeNumericId !== undefined && storeNumericId !== null && String(storeNumericId).trim() !== ''
  const parsedNumericStoreId = hasExplicitStoreNumericId ? Number(storeNumericId) : NaN
  let filterNumericStoreId: number | null =
    Number.isInteger(parsedNumericStoreId) && parsedNumericStoreId > 0 ? parsedNumericStoreId : null

  if (hasExplicitStoreNumericId && !filterNumericStoreId) {
    return result
  }

  for (const s of storesRows || []) {
    if (!s?.id || !s?.external_id) continue
    const rec = { id: Number(s.id), name: String(s.name || `Store ${s.id}`), external_id: String(s.external_id) }
    byNumericId.set(rec.id, rec)
    if (!filterNumericStoreId && storeExternalId && storeExternalId !== 'all' && rec.external_id === storeExternalId) {
      filterNumericStoreId = rec.id
    }
  }

  if (storeExternalId && storeExternalId !== 'all' && !filterNumericStoreId) {
    return result
  }

  // 2. Ventana UTC ampliada: cubre órdenes empacadas hasta +3 días después del cierre laboral (+5d calendario
  //    desde `endDate`) Y órdenes cuya `order_opened_at` caiga en `[startDate - 1d 20:00 LA, endDate + 2d 10:00 LA]`
  //    para capturar banquetes/catering abiertos 2–3+ días antes de empacarse sin perderlos entre fechas.
  //    (Posteriormente se valida `bizDate = getBusinessDateLA(refDate)` exacto por fila.)
  const prevDay = addDaysIso(startDate, -1)
  const openedEndDay = addDaysIso(endDate, 2)
  const packedEndDay = addDaysIso(endDate, 5)
  const windowStartIso = buildLAInstant(prevDay, 20, 0).toISOString()
  const openedWindowEndIso = buildLAInstant(openedEndDay, 10, 0).toISOString()
  const packedWindowEndIso = buildLAInstant(packedEndDay, 10, 0).toISOString()

  const auditRows: Array<{
    id: string
    store_id: number
    status: string
    catering_box_count: number
    order_opened_at: string | null
    packed_at: string | null
    created_at: string | null
    items_json: unknown
  }> = []

  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_SIZE
    const to = from + PAGE_SIZE - 1
    let q = supabase
      .from('delivery_packing_audits')
      .select('id, store_id, status, catering_box_count, order_opened_at, packed_at, created_at, items_json')
      .gt('catering_box_count', 0)
      .in('status', [...VALID_PACKED_STATUSES])
      .or(
        `and(packed_at.gte.${windowStartIso},packed_at.lte.${packedWindowEndIso}),and(order_opened_at.gte.${windowStartIso},order_opened_at.lte.${openedWindowEndIso})`
      )
      .order('id', { ascending: true })
      .range(from, to)

    if (filterNumericStoreId) {
      q = q.eq('store_id', filterNumericStoreId)
    }

    const { data, error } = await q
    if (error) {
      throw new Error(`[delivery-catering-boxes-cogs] Error consultando delivery_packing_audits: ${error.message}`)
    }
    if (!data || data.length === 0) break
    auditRows.push(...(data as any[]))
    if (data.length < PAGE_SIZE) break
  }

  for (const row of auditRows) {
    const storeMeta = byNumericId.get(Number(row.store_id))
    if (!storeMeta) continue

    const refIso = row.order_opened_at || row.packed_at || row.created_at
    if (!refIso) continue
    const refDate = new Date(refIso)
    if (Number.isNaN(refDate.getTime())) continue

    const bizDate = getBusinessDateLA(refDate)
    if (bizDate < startDate || bizDate > endDate) continue

    const recorded = Math.max(0, Math.floor(Number(row.catering_box_count) || 0))
    const partyTrayIncluded = computePartyTrayIncludedCateringBoxes(row.items_json)
    const extraBoxes = Math.max(0, recorded - partyTrayIncluded)
    if (extraBoxes <= 0) continue

    const existing = result.get(storeMeta.external_id) || {
      storeNumericId: storeMeta.id,
      storeExternalId: storeMeta.external_id,
      storeName: storeMeta.name,
      totalRecordedBoxes: 0,
      partyTrayExcludedBoxes: 0,
      extraBoxesForCogs: 0,
      orderCount: 0,
    }
    existing.totalRecordedBoxes += recorded
    existing.partyTrayExcludedBoxes += Math.min(recorded, partyTrayIncluded)
    existing.extraBoxesForCogs += extraBoxes
    existing.orderCount += 1
    result.set(storeMeta.external_id, existing)
  }

  return result
}
