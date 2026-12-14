/**
 * @module lib/inventory/sobrantes-other-shortages
 * @description Detector semanal compacto de **Otras Fugas Fuertes (`>= $150 USD` tienda)**
 *   en las otras 7 carnes (`Pastor`, `Pollo`, `Cabeza`, `Lengua`, `Chorizo`, `Carnitas`, `Buche`)
 *   y en los alimentos/bebidas no cárnicos de Orden Diaria y Orden Líquidos (incluyendo Aguas/Salsabar
 *   contra mediana histórica causal), diseñado para integrarse dentro del MISMO correo semanal del
 *   lunes `#1` sin enviar correos extra ni duplicar lecturas de `pmix_daily_cache`.
 *
 * @businessRules
 *   - **Cero lecturas extra de `pmix_daily_cache`**: reutiliza al 100% el contexto `ctx` ya cargado
 *     para Carne Asada por `/api/cron/weekly-sobrantes-digest`.
 *   - **Filtro anti-ruido estricto**: solo reporta productos donde en la semana cerrada se cumplen
 *     TODAS estas condiciones simultáneamente:
 *     1. Pérdida económica real tienda **`>= $150 USD`** (`minLossUsd`).
 *     2. Exceso físico **`>= 10%`** sobre lo esperado (Toast POS o mediana histórica causal).
 *     3. Tramo telescópico real **`>= 4 días`** sin anomalía negativa de conteo físico (`AUTO_CYCLE_V2` excluido).
 *   - **Food Cost puro**: excluye empaques/COGS de Viele & Sons, químicos de limpieza y uniformes mediante
 *     `lib/inventory/food-cost-item-scope.ts`.
 *   - **Bilingüe ES / EN**: devuelve nombres y etiquetas de unidad listos tanto para Español como para
 *     Inglés (`Estefani Duran`).
 *
 * @dataFlow
 *   `ctx` (`loadToastMeatContext`) + `computeToastVsFridgeForIngredient` (7 proteínas) +
 *   `inventory_counts` + `inventory_order_lines` + `inventory_usage_log` + `calculateCausalMassBalanceFromSeries`
 *   -> `SecondaryWeeklyShortageItem[]` -> `lib/inventory/sobrantes-executive-email.ts`.
 *
 * @notes
 *   - [2026-11-28] Creado para cubrir los 51+ productos de Food Cost dentro del correo semanal `#1`
 *     sin generar fatiga de alertas (0 correos adicionales).
 *   - [2026-12-02] Guarda de cobertura de días en `inventory_usage_log` (con fallback determinista en memoria
 *     vía `calculateDailyOrderConsumption` sobre `ctx.pmixByStoreDate` sin lecturas extra de DB, y exclusión
 *     fail-closed si falta cobertura real en un día abierto para evitar falsas alarmas `>= $150` por días
 *     tratados como `0` teórico), y lookback de traslados ampliado a `-35 días` alineado al ritmo salsabar.
 *   - [2026-12-14] Homologación Stage A de `getFallbackTheoForStoreDate` con `usage-sync.ts` y `variance-avt/route.ts`:
 *     resolución de sub-tacos de `Taco Plate` desde `modGuidCounts` (`useModGuidsForTacoPlate` + escala `3 * sQty`)
 *     y preservación del `guid` oficial en tokens parentéticos (`Con Lechuga (In Store)` `c347ef71-4e88-4d08-b762-eb04b2605597`).
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { ACTIVE_PROTEIN_IDS, type ActiveProteinKey } from '@/lib/inventory/meat-allocation'
import { calculateDailyOrderConsumption, type RawToastTicket } from '@/lib/inventory/daily-order-consumption-engine'
import {
  addDaysIso,
  diffCalendarDays,
  isValidIsoDate,
  resolveCanonicalTelescopingAnchor,
} from '@/lib/inventory/food-cost-sales-resolver'
import {
  computeToastVsFridgeForIngredient,
  isHumanPhysicalCountRow,
  type LoadedToastMeatContext,
} from '@/lib/inventory/toast-meat-sold-resolver'
import {
  calculateCausalMassBalanceFromSeries,
  computeRobustMedian,
  isSeasonalBeverageMassBalanceItem,
  type HistoricalCountPoint,
  type HistoricalDailySalesPoint,
  type HistoricalOrderArrivalPoint,
} from '@/lib/inventory/historical-mass-balance'
import {
  buildStoreItemDateNetTransferMap,
  fetchConfirmedStoreTransfers,
} from '@/lib/inventory/store-transfers'
import {
  formatFoodItemNameEn,
  isNonFoodCogsOrSupplyItem,
  isPureFoodMassBalanceItem,
  PAPELITO_TORTA_ITEM_ID,
} from '@/lib/inventory/food-cost-item-scope'
import { formatStoreDisplayName } from '@/lib/store-display'
import { EXTERNAL_TRACK_ONLY_ITEM_IDS } from '@/app/inventory/orders/utils'

export interface SecondaryWeeklyShortageItem {
  storeId: number
  storeName: string
  supervisorId: number | null
  supervisorName: string | null
  itemId: string
  itemName: string
  itemNameEn: string
  kind: 'meat' | 'food_pos' | 'salsabar'
  unitLabelEs: string
  unitLabelEn: string
  expectedUnits: number
  actualUnits: number
  missingUnits: number
  excessPct: number
  lossUsdStore: number
  spanDays: number
}

const OTHER_PROTEINS_META: Array<{
  key: Exclude<ActiveProteinKey, 'asada'>
  nameEs: string
  nameEn: string
  unitEs: string
  unitEn: string
}> = [
  { key: 'pastor', nameEs: 'Pastor', nameEn: 'Al Pastor', unitEs: 'bolsas', unitEn: 'bags' },
  { key: 'pollo', nameEs: 'Pollo', nameEn: 'Chicken (Pollo)', unitEs: 'bolsas', unitEn: 'bags' },
  { key: 'cabeza', nameEs: 'Cabeza', nameEn: 'Beef Head (Cabeza)', unitEs: 'bolsas', unitEn: 'bags' },
  { key: 'lengua', nameEs: 'Lengua', nameEn: 'Beef Tongue (Lengua)', unitEs: 'bolsas', unitEn: 'bags' },
  { key: 'chorizo', nameEs: 'Chorizo', nameEn: 'Chorizo', unitEs: 'paq', unitEn: 'packs' },
  { key: 'carnitas', nameEs: 'Carnitas', nameEn: 'Carnitas', unitEs: 'bolsitas', unitEn: 'packs' },
  { key: 'buche', nameEs: 'Buche', nameEn: 'Buche', unitEs: 'bolsitas', unitEn: 'packs' },
]

const ALL_PROTEIN_ID_SET = new Set<string>(Object.values(ACTIVE_PROTEIN_IDS))
const SUB_TACO_MOD_GUIDS_SOBR = new Set<string>([
  '6141b8b8-8707-4632-a837-81cfccffc0e6',
  'a29735c2-48a6-4f65-86c1-e2f27614f718',
  '87bbf158-caf5-4d15-b747-d8af3185c802',
  '2073726e-5ec6-417d-a6d2-ae367e663c04',
  '24d8b7d3-a261-42a3-bdbb-d44345d51548',
  'f6c84203-de05-485b-b1db-c80ff297d211',
  '51886888-6e37-477b-8147-9741c7145d0b',
  'f97a828f-18d0-48aa-ad0d-2b26d0ff59a1',
  '7b591175-fa2c-455a-83cf-2627cd11fcad',
  '805f478f-ccde-4f29-9382-cf2fbd52fb81',
  'b269208e-224e-4d32-b6b6-b5348a4e60e6',
  'cf155144-c32d-4e59-a8de-2df89174e5af',
  '7a6f5b1f-0ae1-4f32-b12b-db59a4f7ae2b',
  'd2cc407f-0e92-4fd3-8dcd-2b9f80e95ef9',
  '8d294851-8467-4f2f-8516-3a257a8dc303',
  '1bf17785-6d16-453f-b456-4ba6db53ad32',
  '51e161dc-41cb-4c5c-a3a4-4b16f936bbad',
  '5bcb26d6-53ee-4c9c-9f72-bf66faba53bd',
])

function round1(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0
}

async function fetchAllPaginated<T>(
  buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const out: T[] = []
  const pageSize = 1000
  for (let offset = 0; offset < 60_000; offset += pageSize) {
    const { data, error } = await buildQuery(offset, offset + pageSize - 1)
    if (error) throw new Error(error.message)
    if (!data || data.length === 0) break
    out.push(...data)
    if (data.length < pageSize) break
  }
  return out
}

function formatUnitLabels(
  itemId: string,
  unitType?: string | null,
  unitMeasure?: string | null
): { es: string; en: string } {
  if (itemId === PAPELITO_TORTA_ITEM_ID) return { es: 'cajas', en: 'cases' }
  const raw = String(unitType || unitMeasure || 'u').toLowerCase()
  if (raw.includes('gal')) return { es: 'gal', en: 'gal' }
  if (raw.includes('case') || raw.includes('caja')) return { es: 'cajas', en: 'cases' }
  if (raw.includes('dz') || raw.includes('ct') || raw.includes('pza')) return { es: 'paq', en: 'packs' }
  if (raw.includes('lb') || raw.includes('oz')) return { es: 'bolsas', en: 'bags' }
  return { es: 'u', en: 'units' }
}

export async function computeOtherMajorWeeklyShortages(params: {
  ctx: LoadedToastMeatContext
  startDate: string
  endDate: string
  minLossUsd?: number
  minExcessPct?: number
  minSpanDays?: number
}): Promise<SecondaryWeeklyShortageItem[]> {
  const { ctx, startDate, endDate } = params
  const minLossUsd = params.minLossUsd ?? 150
  const minExcessPct = params.minExcessPct ?? 10
  const minSpanDays = params.minSpanDays ?? 4

  const results: SecondaryWeeklyShortageItem[] = []
  const storeById = new Map(ctx.stores.map((s) => [s.id, s]))
  const storeGuidToId = new Map<string, number>()
  for (const s of ctx.stores) {
    if (s.external_id) storeGuidToId.set(s.external_id, s.id)
  }
  const targetStoreIds = ctx.stores.map((s) => s.id)
  const targetStoreIdSet = new Set(targetStoreIds)

  // 1. Evaluar las otras 7 proteínas reutilizando el mismo `ctx` (0 lecturas extra de `pmix_daily_cache`)
  for (const meta of OTHER_PROTEINS_META) {
    const itemId = ACTIVE_PROTEIN_IDS[meta.key]
    const meter = await computeToastVsFridgeForIngredient({
      inventoryItemId: itemId,
      proteinKey: meta.key,
      startDate,
      endDate,
      ctx,
    })
    for (const s of meter.storesSummaries) {
      if (!s.hasMeasuredSpan || s.hasNegativeCountAnomaly) continue
      if (s.spanDays < minSpanDays) continue
      const balBags = s.cumulativeFridgeBalanceBags ?? 0
      if (balBags >= 0) continue
      const missingUnits = Math.abs(balBags)
      const lossUsd = Math.round(Math.abs(s.cumulativeFridgeBalanceDollarStore || 0))
      const expectedUnits = s.toastSoldSpanBags || 0
      const excessPct = expectedUnits > 0 ? (missingUnits / expectedUnits) * 100 : 0
      if (lossUsd < minLossUsd || excessPct < minExcessPct) continue

      const storeClean = formatStoreDisplayName({ id: s.storeId, name: s.storeName }) || s.storeName
      results.push({
        storeId: s.storeId,
        storeName: storeClean,
        supervisorId: s.supervisorId ?? null,
        supervisorName: s.supervisorName ?? null,
        itemId,
        itemName: meta.nameEs,
        itemNameEn: meta.nameEn,
        kind: 'meat',
        unitLabelEs: meta.unitEs,
        unitLabelEn: meta.unitEn,
        expectedUnits: round1(expectedUnits),
        actualUnits: round1(s.fridgeUsedBags || 0),
        missingUnits: round1(missingUnits),
        excessPct: Math.round(excessPct),
        lossUsdStore: lossUsd,
        spanDays: s.spanDays,
      })
    }
  }

  // 2. Evaluar los ~43 alimentos/bebidas NO cárnicos de Orden Diaria + alimentos de Orden Líquidos
  const supabase = await getSupabaseAdminClient()
  const anchorLookbackStart = addDaysIso(startDate, -4)
  const histLookbackStart = addDaysIso(startDate, -35)
  const possibleCountStoreTokens = Array.from(
    new Set([...targetStoreIds.map(String), ...ctx.stores.map((s) => s.external_id).filter(Boolean)])
  )

  const allItems = Array.from(ctx.inventoryById.values()).filter(
    (it: any) =>
      it?.id &&
      !ALL_PROTEIN_ID_SET.has(String(it.id)) &&
      !EXTERNAL_TRACK_ONLY_ITEM_IDS.has(String(it.id)) &&
      !isNonFoodCogsOrSupplyItem({ id: String(it.id), name: String(it.name || '') }) &&
      Number(it.purchase_unit_cost || 0) > 0
  )
  const itemById = new Map<string, any>(allItems.map((it: any) => [String(it.id), it]))
  const pureFoodMassBalanceItems = allItems.filter((it: any) =>
    isPureFoodMassBalanceItem({ id: String(it.id), name: String(it.name || '') })
  )
  const massBalanceIdList = pureFoodMassBalanceItems.map((it: any) => String(it.id))
  const massBalanceIdSet = new Set(massBalanceIdList)

  // Concurrencia acotada <= 2 (server-db-protection.md)
  const [windowCounts, windowOrderLines] = await Promise.all([
    fetchAllPaginated<any>((from, to) =>
      supabase
        .from('inventory_counts')
        .select('id, store_id, inventory_item_id, count_date, quantity_on_hand, counted_by, notes')
        .or('counted_by.is.null,counted_by.neq.AUTO_CYCLE_V2')
        .in('store_id', possibleCountStoreTokens)
        .gte('count_date', anchorLookbackStart)
        .lte('count_date', endDate)
        .order('count_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)
    ),
    fetchAllPaginated<any>((from, to) =>
      supabase
        .from('inventory_order_lines')
        .select(
          'id, inventory_item_id, final_qty, adjusted_qty, calculated_qty, inventory_orders!inner(id, store_id, order_date, status, order_type)'
        )
        .in('inventory_orders.status', ['sent', 'received'])
        .in('inventory_orders.order_type', ['daily', 'liquids'])
        .in('inventory_orders.store_id', targetStoreIds)
        .gte('inventory_orders.order_date', anchorLookbackStart)
        .lt('inventory_orders.order_date', endDate)
        .order('id', { ascending: true })
        .range(from, to)
    ),
  ])
  const [usageLogRows, confirmedTransfers] = await Promise.all([
    fetchAllPaginated<any>((from, to) =>
      supabase
        .from('inventory_usage_log')
        .select('id, store_id, business_date, inventory_item_id, theoretical_usage')
        .gte('business_date', addDaysIso(startDate, -3))
        .lte('business_date', endDate)
        .order('id', { ascending: true })
        .range(from, to)
    ),
    fetchConfirmedStoreTransfers({
      supabase,
      storeIds: targetStoreIds,
      minDate: histLookbackStart,
      maxDate: endDate,
    }).catch(() => []),
  ])

  // Lookback histórico ligero (28d) acotado SOLO a los ~21 insumos de Aguas/Salsabar/Granel (concurrencia <= 2)
  let histMbCounts: any[] = []
  let histMbOrders: any[] = []
  let histSalesRows: any[] = []
  if (massBalanceIdList.length > 0) {
    ;[histMbCounts, histMbOrders] = await Promise.all([
      fetchAllPaginated<any>((from, to) =>
        supabase
          .from('inventory_counts')
          .select('id, store_id, inventory_item_id, count_date, quantity_on_hand, counted_by, notes')
          .or('counted_by.is.null,counted_by.neq.AUTO_CYCLE_V2')
          .in('inventory_item_id', massBalanceIdList)
          .gte('count_date', histLookbackStart)
          .lt('count_date', anchorLookbackStart)
          .order('count_date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllPaginated<any>((from, to) =>
        supabase
          .from('inventory_order_lines')
          .select(
            'id, inventory_item_id, final_qty, adjusted_qty, calculated_qty, inventory_orders!inner(id, store_id, order_date, status, order_type)'
          )
          .in('inventory_item_id', massBalanceIdList)
          .in('inventory_orders.status', ['sent', 'received'])
          .in('inventory_orders.order_type', ['daily', 'liquids'])
          .in('inventory_orders.store_id', targetStoreIds)
          .gte('inventory_orders.order_date', histLookbackStart)
          .lt('inventory_orders.order_date', anchorLookbackStart)
          .order('id', { ascending: true })
          .range(from, to)
      ),
    ])
    histSalesRows = await fetchAllPaginated<any>((from, to) =>
      supabase
        .from('sales_daily_cache')
        .select('id, store_id, business_date, net_sales, order_count')
        .gte('business_date', histLookbackStart)
        .lte('business_date', endDate)
        .order('id', { ascending: true })
        .range(from, to)
    )
  }

  const transferNetMap = buildStoreItemDateNetTransferMap(confirmedTransfers, targetStoreIdSet)

  const countsByStoreItem = new Map<string, Map<string, number>>()
  for (const c of windowCounts) {
    if (!isHumanPhysicalCountRow(c)) continue
    const rawS = String(c.store_id || '').trim()
    const sId = /^\d+$/.test(rawS) ? Number(rawS) : storeGuidToId.get(rawS) ?? null
    if (sId === null || !targetStoreIdSet.has(sId)) continue
    const itemId = String(c.inventory_item_id || '')
    if (!itemById.has(itemId)) continue
    const k = `${sId}::${itemId}`
    let dMap = countsByStoreItem.get(k)
    if (!dMap) {
      dMap = new Map()
      countsByStoreItem.set(k, dMap)
    }
    dMap.set(String(c.count_date), Number(c.quantity_on_hand))
  }

  const arrivalsByStoreItemDate = new Map<string, Map<string, number>>()
  for (const ln of windowOrderLines) {
    const ord = Array.isArray(ln.inventory_orders) ? ln.inventory_orders[0] : ln.inventory_orders
    if (!ord) continue
    const sId = Number(ord.store_id)
    if (!targetStoreIdSet.has(sId)) continue
    const itemId = String(ln.inventory_item_id || '')
    if (!itemById.has(itemId)) continue
    const qty = Number(ln.final_qty ?? ln.adjusted_qty ?? ln.calculated_qty ?? 0)
    if (!Number.isFinite(qty) || qty <= 0) continue
    const k = `${sId}::${itemId}`
    let dMap = arrivalsByStoreItemDate.get(k)
    if (!dMap) {
      dMap = new Map()
      arrivalsByStoreItemDate.set(k, dMap)
    }
    const dStr = String(ord.order_date)
    dMap.set(dStr, (dMap.get(dStr) || 0) + qty)
  }

  const usageTheoByStoreItemDate = new Map<string, Map<string, number>>()
  const usageDayItemSetByStoreDate = new Map<string, Set<string>>()
  for (const u of usageLogRows) {
    const rawS = String(u.store_id || '').trim()
    const sId = /^\d+$/.test(rawS) ? Number(rawS) : storeGuidToId.get(rawS) ?? null
    if (sId === null || !targetStoreIdSet.has(sId)) continue
    const itemId = String(u.inventory_item_id || '')
    const theo = Number(u.theoretical_usage || 0)
    if (!Number.isFinite(theo) || theo <= 0) continue
    const dStr = String(u.business_date)
    const sdKey = `${sId}::${dStr}`
    let seenSet = usageDayItemSetByStoreDate.get(sdKey)
    if (!seenSet) {
      seenSet = new Set<string>()
      usageDayItemSetByStoreDate.set(sdKey, seenSet)
    }
    seenSet.add(itemId)
    if (!itemById.has(itemId)) continue
    const k = `${sId}::${itemId}`
    let dMap = usageTheoByStoreItemDate.get(k)
    if (!dMap) {
      dMap = new Map()
      usageTheoByStoreItemDate.set(k, dMap)
    }
    dMap.set(dStr, (dMap.get(dStr) || 0) + theo)
  }

  // Preparar tasas históricas causales (por $1k de venta, Lun-Vie vs Sáb+Dom) para Aguas/Salsabar por tienda
  const salesByStoreDate = new Map<string, number>()
  const histSalesByStore = new Map<number, HistoricalDailySalesPoint[]>()
  for (const sr of histSalesRows) {
    const rawS = String(sr.store_id || '').trim()
    const sId = /^\d+$/.test(rawS) ? Number(rawS) : storeGuidToId.get(rawS) ?? null
    if (sId === null || !targetStoreIdSet.has(sId)) continue
    const bDate = String(sr.business_date || '')
    if (!isValidIsoDate(bDate)) continue
    const netSales = Math.max(0, Number(sr.net_sales || 0))
    salesByStoreDate.set(`${sId}::${bDate}`, netSales)
    const arr = histSalesByStore.get(sId) || []
    arr.push({ businessDate: bDate, netSales, orderCount: Number(sr.order_count || 0) })
    histSalesByStore.set(sId, arr)
  }

  const histCountsByStore = new Map<number, HistoricalCountPoint[]>()
  for (const c of [...histMbCounts, ...windowCounts]) {
    const itemId = String(c.inventory_item_id || '')
    if (!massBalanceIdSet.has(itemId)) continue
    if (!isHumanPhysicalCountRow(c)) continue
    const rawS = String(c.store_id || '').trim()
    const sId = /^\d+$/.test(rawS) ? Number(rawS) : storeGuidToId.get(rawS) ?? null
    if (sId === null || !targetStoreIdSet.has(sId)) continue
    const arr = histCountsByStore.get(sId) || []
    arr.push({
      inventoryItemId: itemId,
      countDate: String(c.count_date),
      quantityOnHand: Number(c.quantity_on_hand),
      countedBy: c.counted_by,
      notes: c.notes,
    })
    histCountsByStore.set(sId, arr)
  }

  const histArrivalsByStore = new Map<number, HistoricalOrderArrivalPoint[]>()
  for (const ln of [...histMbOrders, ...windowOrderLines]) {
    const itemId = String(ln.inventory_item_id || '')
    if (!massBalanceIdSet.has(itemId)) continue
    const ord = Array.isArray(ln.inventory_orders) ? ln.inventory_orders[0] : ln.inventory_orders
    if (!ord) continue
    const sId = Number(ord.store_id)
    if (!targetStoreIdSet.has(sId)) continue
    const qty = Number(ln.final_qty ?? ln.adjusted_qty ?? ln.calculated_qty ?? 0)
    if (!Number.isFinite(qty) || qty <= 0) continue
    const arr = histArrivalsByStore.get(sId) || []
    arr.push({
      inventoryItemId: itemId,
      orderDate: String(ord.order_date),
      deliveredQty: qty,
      parValue: 0,
      calculatedQty: qty,
    })
    histArrivalsByStore.set(sId, arr)
  }

  // Calcular tasa causal weekday/weekend por tienda (estrictamente `< startDate`, 0 fuga del futuro)
  const mbCatalog = pureFoodMassBalanceItems.map((it: any) => ({ id: String(it.id), name: String(it.name || '') }))
  // Elegir una fecha referencia weekday y una weekend justo antes o en startDate sin leer datos >= startDate
  const startDow = new Date(`${startDate}T12:00:00Z`).getUTCDay()
  const weekdayRef = startDow === 0 || startDow === 6 ? addDaysIso(startDate, 2) : startDate
  const weekendRef = startDow === 0 ? startDate : addDaysIso(startDate, 7 - startDow)

  const storeMbRates = new Map<number, { weekday: Map<string, number>; weekend: Map<string, number> }>()
  for (const sId of targetStoreIds) {
    const sCounts = (histCountsByStore.get(sId) || []).filter((c) => c.countDate < startDate)
    const sArrivals = (histArrivalsByStore.get(sId) || []).filter((a) => a.orderDate < startDate)
    const sSales = (histSalesByStore.get(sId) || []).filter((s) => s.businessDate < startDate)
    if (sCounts.length === 0 || sSales.length === 0) continue

    const sNetTransfers: Array<{ inventoryItemId: string; transferDate: string; netQty: number }> = []
    for (const [tKey, tVal] of transferNetMap.entries()) {
      const [tStoreStr, tItemId, tDate] = tKey.split('::')
      if (Number(tStoreStr) !== sId || !tDate || tDate >= startDate) continue
      if (!massBalanceIdSet.has(tItemId)) continue
      if (Number.isFinite(tVal.netQty) && tVal.netQty !== 0) {
        sNetTransfers.push({ inventoryItemId: tItemId, transferDate: tDate, netQty: tVal.netQty })
      }
    }

    const wdRes = calculateCausalMassBalanceFromSeries({
      businessDate: weekdayRef,
      items: mbCatalog,
      counts: sCounts,
      arrivals: sArrivals,
      sales: [...sSales, { businessDate: weekdayRef, netSales: 1000, orderCount: 50 }],
      netTransfers: sNetTransfers,
    })
    const weRes = calculateCausalMassBalanceFromSeries({
      businessDate: weekendRef,
      items: mbCatalog,
      counts: sCounts,
      arrivals: sArrivals,
      sales: [
        ...sSales,
        { businessDate: addDaysIso(weekendRef, -1), netSales: 1000, orderCount: 50 },
        { businessDate: weekendRef, netSales: 1000, orderCount: 50 },
      ],
      netTransfers: sNetTransfers,
    })
    const wdMap = new Map<string, number>()
    const weMap = new Map<string, number>()
    for (const [iid, det] of wdRes.detailsByItemId.entries()) {
      if (det.sampleCount >= 2 && det.ratePer1kNetSales > 0) wdMap.set(iid, det.ratePer1kNetSales)
    }
    for (const [iid, det] of weRes.detailsByItemId.entries()) {
      if (det.sampleCount >= 2 && det.ratePer1kNetSales > 0) weMap.set(iid, det.ratePer1kNetSales)
    }
    storeMbRates.set(sId, { weekday: wdMap, weekend: weMap })
  }

  // Fallback seguro en memoria (0 consultas extra a DB) cuando falta un día cerrado en `inventory_usage_log`
  const allCtxInventoryItems = Array.from(ctx.inventoryById.values())
  const fallbackCodexByStoreDate = new Map<string, Map<string, number> | null>()
  const normModFallback = (txt: string) =>
    String(txt || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim()

  const getFallbackTheoForStoreDate = (
    sId: number,
    externalId: string,
    dBiz: string
  ): Map<string, number> | null => {
    const cacheKey = `${sId}::${dBiz}`
    if (fallbackCodexByStoreDate.has(cacheKey)) {
      return fallbackCodexByStoreDate.get(cacheKey) ?? null
    }
    const pmixItems = ctx.pmixByStoreDate.get(`${externalId}::${dBiz}`)
    if (!pmixItems || pmixItems.length === 0) {
      fallbackCodexByStoreDate.set(cacheKey, null)
      return null
    }
    try {
      const channelGroups = new Map<string, typeof pmixItems>()
      for (const p of pmixItems) {
        if ((Number(p.quantity) || 0) <= 0) continue
        const ch = p.group_name && p.group_name !== 'Uncategorized' ? p.group_name : 'To Go'
        const list = channelGroups.get(ch) || []
        list.push(p)
        channelGroups.set(ch, list)
      }
      const synthesizedTickets: RawToastTicket[] = []
      let channelIdx = 0
      for (const [diningOptionName, channelItems] of channelGroups.entries()) {
        channelIdx++
        synthesizedTickets.push({
          orderGuid: `pmix-sobr-${dBiz}-${channelIdx}`,
          businessDate: dBiz,
          diningOptionName,
          deliveryService: /uber|doordash|grubhub|postmates/i.test(diningOptionName)
            ? diningOptionName
            : undefined,
          selections: channelItems.map((p) => {
            const sQty = Number(p.quantity) || 1
            const modGuidCounts = new Map<string, number>()
            for (const g of p.modifier_guids || []) {
              if (g) modGuidCounts.set(g, (modGuidCounts.get(g) || 0) + 1)
            }
            const resolvedMods: { guid?: string; name: string; quantity: number }[] = []
            const resolvedNormSet = new Set<string>()
            const baseMenuName = ctx.toastNameByGuid.get(p.guid)
            const baseNorm = baseMenuName ? normModFallback(baseMenuName) : ''
            const parenTokenCounts = new Map<string, { raw: string; count: number }>()
            const cleanForParen = String(p.name || '').replace(/\(\s*in\s+store\s*\)/gi, '')
            for (const m of cleanForParen.matchAll(/\(([^)]+)\)/g)) {
              const groupContent = m[1].trim()
              if (baseNorm && baseNorm.includes(normModFallback(`(${groupContent})`))) continue
              for (const rawTok of groupContent.split(',')) {
                const tok = rawTok.trim()
                const tokNorm = normModFallback(tok)
                if (!tok || !tokNorm || tokNorm === 'in store' || /^\d+\s*-\s*\d+\s*people$/.test(tokNorm)) continue
                const prev = parenTokenCounts.get(tokNorm) || { raw: tok, count: 0 }
                prev.count += 1
                parenTokenCounts.set(tokNorm, prev)
              }
            }
            const isTacoPlateSel =
              p.guid === 'e5bb7d3e-2a4c-4293-86a8-6b2ccae940ad' ||
              /\b(?:taco\s*plates?|plates?\s*of\s*tacos?|platos?\s*de\s*tacos?)\b/i.test(
                String(baseMenuName || p.name || '')
              )
            const isSubTacoToken = (txtNorm: string) =>
              /taco\s+(?:asada|pastor|pollo|chicken|cabeza|lengua|chorizo|carnitas|buche|vegetar|veggie|vegie|tripa)/.test(
                txtNorm
              )
            const modGuidTacoEntries: Array<{ guid: string; name: string; norm: string; count: number }> = []
            const modGuidCandidatesByNorm = new Map<string, Array<{ guid: string; name: string; count: number }>>()
            for (const [guid, count] of modGuidCounts.entries()) {
              const modName = ctx.toastNameByGuid.get(guid)
              if (!modName) continue
              const stripped = modName.replace(/\(\s*in\s+store\s*\)/gi, '').trim()
              const cleanMod = normModFallback(stripped)
              const arr = modGuidCandidatesByNorm.get(cleanMod) || []
              arr.push({ guid, name: modName, count })
              modGuidCandidatesByNorm.set(cleanMod, arr)
              if (isTacoPlateSel && (SUB_TACO_MOD_GUIDS_SOBR.has(guid) || isSubTacoToken(cleanMod))) {
                modGuidTacoEntries.push({ guid, name: stripped, norm: cleanMod, count })
              }
            }
            const modGuidTacoSum = modGuidTacoEntries.reduce((sum, e) => sum + e.count, 0)
            const useModGuidsForTacoPlate = isTacoPlateSel && modGuidTacoEntries.length > 0 && modGuidTacoSum > 0
            if (useModGuidsForTacoPlate) {
              const scaleToExact3 =
                Math.abs(modGuidTacoSum - 3 * sQty) < 1e-9 || Math.abs(modGuidTacoSum - 3) < 1e-9
                  ? 1
                  : (3 * sQty) / modGuidTacoSum
              for (const entry of modGuidTacoEntries) {
                resolvedMods.push({
                  guid: entry.guid,
                  name: entry.name,
                  quantity: entry.count * scaleToExact3,
                })
                resolvedNormSet.add(entry.norm)
              }
            }

            const parenTacoEntries: Array<[string, { raw: string; count: number }]> = []
            for (const [tokNorm, { raw, count }] of parenTokenCounts.entries()) {
              if (isTacoPlateSel && isSubTacoToken(tokNorm)) {
                if (!useModGuidsForTacoPlate) parenTacoEntries.push([tokNorm, { raw, count }])
                continue
              }
              const guidMatches = modGuidCandidatesByNorm.get(tokNorm)
              if (guidMatches && guidMatches.length === 1) {
                resolvedMods.push({
                  guid: guidMatches[0].guid,
                  name: guidMatches[0].name,
                  quantity: guidMatches[0].count,
                })
              } else {
                resolvedMods.push({ name: raw, quantity: count * sQty })
              }
              resolvedNormSet.add(tokNorm)
            }
            if (isTacoPlateSel && !useModGuidsForTacoPlate && parenTacoEntries.length > 0) {
              const parenTacoSum = parenTacoEntries.reduce((sum, [, info]) => sum + info.count, 0)
              const scaleParen = parenTacoSum > 0 ? (3 * sQty) / parenTacoSum : sQty
              for (const [tokNorm, { raw, count }] of parenTacoEntries) {
                resolvedMods.push({ name: raw, quantity: count * scaleParen })
                resolvedNormSet.add(tokNorm)
              }
            }
            for (const [guid, count] of modGuidCounts.entries()) {
              const modName = ctx.toastNameByGuid.get(guid)
              if (modName) {
                const cleanMod = normModFallback(modName.replace(/\(\s*in\s+store\s*\)/gi, ''))
                if (resolvedNormSet.has(cleanMod) || resolvedNormSet.has(normModFallback(modName))) continue
                resolvedMods.push({ guid, name: modName, quantity: count })
                resolvedNormSet.add(cleanMod)
              }
            }
            const unitPrice =
              Number(p.unit_price) > 0
                ? Number(p.unit_price)
                : sQty > 0
                  ? Number(p.gross_sales ?? p.net_sales ?? 0) / sQty
                  : 0
            return {
              guid: p.guid,
              name: baseMenuName || p.name,
              price: unitPrice,
              quantity: sQty,
              modifiers: resolvedMods,
            }
          }),
        })
      }
      const out = calculateDailyOrderConsumption(
        sId,
        dBiz,
        synthesizedTickets,
        ctx.recipesData as any,
        allCtxInventoryItems as any
      )
      const map = new Map<string, number>()
      for (const [, res] of out.itemConsumption.entries()) {
        if (res.totalCalculatedUsage > 0) {
          map.set(res.inventoryItemId, res.totalCalculatedUsage)
        }
      }
      fallbackCodexByStoreDate.set(cacheKey, map)
      return map
    } catch {
      fallbackCodexByStoreDate.set(cacheKey, null)
      return null
    }
  }

  interface NonMeatCandidate {
    store: any
    item: any
    itemId: string
    kind: 'food_pos' | 'salsabar'
    isSeasonal: boolean
    expectedNorm: number
    actualNorm: number
    unitCost: number
    spanDays: number
  }
  const nonMeatCandidates: NonMeatCandidate[] = []

  for (const [compKey, dateMap] of countsByStoreItem.entries()) {
    const [sIdStr, itemId] = compKey.split('::')
    const sId = Number(sIdStr)
    const item = itemById.get(itemId)
    const store = storeById.get(sId)
    if (!item || !store) continue

    const sortedDates = Array.from(dateMap.keys()).sort()
    const anchor = resolveCanonicalTelescopingAnchor(sortedDates, startDate, endDate)
    if (!anchor || anchor.spanDays < minSpanDays) continue

    const countT0 = dateMap.get(anchor.t0) || 0
    const countT1 = dateMap.get(anchor.t1) || 0
    const arrMap = arrivalsByStoreItemDate.get(compKey)
    let arrived = 0
    for (let step = 0; step < anchor.spanDays; step++) {
      arrived += arrMap?.get(addDaysIso(anchor.t0, step)) || 0
    }
    let transfers = 0
    for (let step = 1; step <= anchor.spanDays; step++) {
      transfers += transferNetMap.get(`${sId}::${itemId}::${addDaysIso(anchor.t0, step)}`)?.netQty || 0
    }

    const rawActual = countT0 + arrived + transfers - countT1
    if (rawActual < -0.01) continue

    const isPapelito = itemId === PAPELITO_TORTA_ITEM_ID
    const qpu = Math.max(1, Number(item.quantity_per_unit || 1))
    const divisor = isPapelito ? qpu : 1
    const unitCost = Number(item.purchase_unit_cost || 0)
    const actualNorm = Math.max(0, rawActual) / divisor

    let expectedNorm = 0
    let kind: 'food_pos' | 'salsabar' = 'food_pos'

    if (massBalanceIdSet.has(itemId)) {
      kind = 'salsabar'
      const rates = storeMbRates.get(sId)
      if (!rates) continue
      const wdRate = rates.weekday.get(itemId) || 0
      const weRate = rates.weekend.get(itemId) || wdRate
      if (wdRate <= 0 && weRate <= 0) continue
      for (let step = 1; step <= anchor.spanDays; step++) {
        const dBiz = addDaysIso(anchor.t0, step)
        const dow = new Date(`${dBiz}T12:00:00Z`).getUTCDay()
        const daySales = salesByStoreDate.get(`${sId}::${dBiz}`) || 0
        const rate = dow === 0 || dow === 6 ? (weRate || wdRate) : (wdRate || weRate)
        expectedNorm += (daySales / 1000) * rate
      }
      expectedNorm = expectedNorm / divisor
    } else {
      const uMap = usageTheoByStoreItemDate.get(compKey)
      let rawTheo = 0
      let hasIncompleteUsageCoverage = false
      for (let step = 1; step <= anchor.spanDays; step++) {
        const dBiz = addDaysIso(anchor.t0, step)
        const sdKey = `${sId}::${dBiz}`
        const loggedItemsCount = usageDayItemSetByStoreDate.get(sdKey)?.size || 0
        if (loggedItemsCount >= 5) {
          rawTheo += uMap?.get(dBiz) || 0
          continue
        }
        // Día faltante en `inventory_usage_log`: intentar fallback determinista desde PMIX ya cargado en `ctx`
        const fallbackMap = store.external_id
          ? getFallbackTheoForStoreDate(sId, store.external_id, dBiz)
          : null
        if (fallbackMap !== null) {
          rawTheo += fallbackMap.get(itemId) || 0
          continue
        }
        // Solo aceptar 0 teórico si el día estuvo legítimamente cerrado (venta neta explícitamente $0 en caché)
        const knownSales = salesByStoreDate.get(sdKey)
        if (knownSales !== undefined && knownSales <= 0) {
          continue
        }
        // Cobertura incompleta: JAMÁS tratar un día abierto faltante como 0 teórico (evita falsas alarmas >= $150)
        hasIncompleteUsageCoverage = true
        break
      }
      if (hasIncompleteUsageCoverage) continue
      expectedNorm = rawTheo / divisor
    }

    if (expectedNorm <= 0) continue
    nonMeatCandidates.push({
      store,
      item,
      itemId,
      kind,
      isSeasonal:
        kind === 'salsabar' &&
        isSeasonalBeverageMassBalanceItem({ id: itemId, name: String(item.name || '') }),
      expectedNorm,
      actualNorm,
      unitCost,
      spanDays: anchor.spanDays,
    })
  }

  // Normalización climática de cadena para bebidas estacionales (Champurrado/Aguas): evita que un frente frío
  // u ola de calor llene el correo semanal con falsas alarmas idénticas en todas las sucursales.
  const seasonalFactorByItemId = new Map<string, number>()
  const seasonalRatiosByItem = new Map<string, number[]>()
  for (const c of nonMeatCandidates) {
    if (!c.isSeasonal || c.expectedNorm <= 0 || c.actualNorm <= 0) continue
    const arr = seasonalRatiosByItem.get(c.itemId) || []
    arr.push(c.actualNorm / c.expectedNorm)
    seasonalRatiosByItem.set(c.itemId, arr)
  }
  for (const [iid, ratios] of seasonalRatiosByItem.entries()) {
    if (ratios.length >= 5) {
      const med = computeRobustMedian(ratios)
      if (Number.isFinite(med) && (med > 1.15 || med < 0.85)) {
        seasonalFactorByItemId.set(iid, med)
      }
    }
  }

  for (const c of nonMeatCandidates) {
    const seasonalFactor = c.isSeasonal ? seasonalFactorByItemId.get(c.itemId) ?? 1 : 1
    const adjustedExpected = c.expectedNorm * seasonalFactor
    const diffNorm = c.actualNorm - adjustedExpected
    if (diffNorm <= 0) continue
    const lossUsd = Math.round(diffNorm * c.unitCost)
    const excessPct = adjustedExpected > 0 ? (diffNorm / adjustedExpected) * 100 : 0
    if (lossUsd < minLossUsd || excessPct < minExcessPct) continue

    const unitLbl = formatUnitLabels(c.itemId, c.item.unit_type, c.item.unit_measure)
    const storeClean = formatStoreDisplayName({ id: c.store.id, name: c.store.name }) || c.store.name
    results.push({
      storeId: c.store.id,
      storeName: storeClean,
      supervisorId: c.store.supervisor_id ?? null,
      supervisorName: c.store.supervisor_name ?? null,
      itemId: c.itemId,
      itemName: String(c.item.name || ''),
      itemNameEn: formatFoodItemNameEn(String(c.item.name || '')),
      kind: c.kind,
      unitLabelEs: unitLbl.es,
      unitLabelEn: unitLbl.en,
      expectedUnits: round1(adjustedExpected),
      actualUnits: round1(c.actualNorm),
      missingUnits: round1(diffNorm),
      excessPct: Math.round(excessPct),
      lossUsdStore: lossUsd,
      spanDays: c.spanDays,
    })
  }

  results.sort((a, b) => b.lossUsdStore - a.lossUsdStore)
  return results
}
