/**
 * @module lib/inventory/cogs-reconciliation-bridge
 * @description Motor conciliatorio oficial de **Empaques y COGS No Alimenticios**
 *   (Viele & Sons + suministros no alimenticios de Orden de Líquidos) frente al
 *   **Empaque Teórico POS de 4 Canales** (`food_cost_daily_cache.packaging_cost`).
 *
 * @businessRules
 *   - **Separación estricta de alcances (Cero doble conteo)**:
 *     * Excluye 100% los alimentos/bebidas puros (`FOOD_ONLY_LIQUIDS_ITEM_IDS`, Orden Diaria).
 *     * Excluye 100% los Uniformes (`order_type = 'uniforms'`, Gorras, Aprons, Hairnets, Face Masks).
 *     * Separa explícitamente los jarabes BIB de soda (`viele_items.is_soda = true`) como
 *       referencia de Bebidas (Food Cost), sin mezclarlos con empaques desechables.
 *   - **Clasificación canónica de COGS en 3 cubetas operativas**:
 *     1. `directPackaging`: Empaques directos asignados en recetas 4 canales (`For Here`, `To Go`,
 *        `Drive Thru`, `Delivery`) + Party Trays virtuales (Viele & Sons + 5 SKUs de Líquidos:
 *        `Cover Para Taco`, `316W`, `317W`, `254W`, `231880`).
 *     2. `salsabarSelfServe`: Desechables de cliente en autoservicio / salsabar (`EL4OZ`, `KDL76PP`,
 *        `DX900GE`, `HEFO`, `HESP`, `HEKN`, `L16KRT`, `L32KRT`, `EL1025RED`, `77PB`, `2HOHA`,
 *        `4HOHADO`, `BG6IN`, `412W`, `8R`, sal, palillos, cremas/endulzantes de café).
 *     3. `operatingCleaning`: Limpieza, químicos, guantes, toallas Chix, papel de baño, bolsas de
 *        basura/prep (`11x20`, `16x20`) y rollos térmicos (alineado con `Limpieza y Suministros
 *        Operativos` en el P&L).
 *   - **Conservación de Masa Telescópica con Sobrantes de Viele & Sons (`viele_order_items.leftover_quantity`)**:
 *     * Por cada `(store_id, item_code)` con ≥2 órdenes confirmadas (`confirmed` / `reconciliation_required`)
 *       en `[startDate - 10d, endDate + 7d]`:
 *       `Consumo Físico (t0 -> t1) = leftover(t0) + SUM(order_quantity en [t0, t1)) - leftover(t1)`,
 *       prorrateado exactamente a los días del rango solicitado (`requestedDays / spanDays`).
 *     * Para SKUs de baja rotación con <2 anclas en la ventana, utiliza las órdenes colocadas dentro
 *       de `[startDate, endDate]` y reporta explícitamente `telescopedCoveragePct`.
 *
 * @dataFlow
 *   `food_cost_daily_cache` + `viele_orders` + `viele_order_items` + `viele_items` +
 *   `inventory_orders` (`order_type = 'liquids'`) + `inventory_order_lines`
 *   → `computeCogsReconciliationBridge()` → `/api/food-cost/variance-avt` → `/admin/food-cost/varianza`.
 *
 * @notes
 *   - [2026-11-30] Creado como parte de Fase 4 (COGS Full Bridge) cumpliendo estrictamente
 *     `.agents/rules/server-db-protection.md`: cero `SELECT *`, columnas escalares explícitas,
 *     paginación determinista `.order(...).range(...)` (`fetchBridgeRows`), `.in()` fragmentado
 *     `<= 30` IDs con paginación y propagación explícita de errores DB (sin silenciamiento),
 *     y cero lecturas de `pmix_daily_cache`.
 *   - [2026-12-02] Remediación integral Oleada 2 + Decisión #2 de Dirección:
 *     1) Inclusión de `order_type = 'daily'` (filtrado en SQL solo a empaque directo + `NON_FOOD_SUPPLY_ITEM_IDS`)
 *        y del UUID duplicado `315W Cover Para Taco` (`fdd02dab-c6c8-4b6b-89a2-8e557af07622`) en
 *        `LIQUIDS_DIRECT_PACKAGING_ITEM_IDS` para recuperar los ~$6,866.07 (45d) históricos.
 *     2) Valorización de compras Viele & Sons con precio histórico de la orden (`oi.unit_price > 0`, ponderado por
 *        cantidad en tramos telescópicos, con fallback a `viele_items.unit_price`).
 *     3) Separación transparente de los 8 SKUs duales (`EL4OZ`, `KDL76PP`/`EL4LID`, `DX900GE`, `L16KRT`, `L32KRT`,
 *        `EL1025RED`, `HESP`, `HEFO`) en `dualRecipeAndSalsabarUsd` y exposición de `customerPackagingTotalRealUsd =
 *        totalDirectPackagingRealUsd + dualRecipeAndSalsabarUsd` + deltas contra Teórico POS, manteniendo
 *        100% retrocompatibilidad con campos existentes.
 *     4) Validación de cobertura de `food_cost_daily_cache` (`isInvalidFoodCostCacheRow` + días cubiertos) y
 *        aislamiento RBAC opcional por `allowedStoreIds` / `allowedStoreExternalIds`.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { FOOD_ONLY_LIQUIDS_ITEM_IDS, NON_FOOD_SUPPLY_ITEM_IDS } from '@/lib/inventory/food-cost-item-scope'
import {
  addDaysIso,
  diffCalendarDays,
  isInvalidFoodCostCacheRow,
  resolveCachedFoodCostDollars,
} from '@/lib/inventory/food-cost-sales-resolver'

/** SKUs de Viele & Sons mapeados directamente en recetas 4 canales / Party Trays. */
export const VIELE_DIRECT_PACKAGING_SKUS = new Set<string>([
  'EP9PR',
  '983BLKB',
  '983LID',
  '981BLKB',
  '981LID',
  'UP918PR',
  '721PR',
  'EL1254',
  'ELDP22',
  'ELDP32',
  'ELSDR16',
  'HL1020PR',
  'CPLUG-OR',
  'ELGBEVTO',
  'ELTSBALA',
  'ELMES2G',
  'ELLAS2G',
  'EL2CS2G',
  'EL1CS2G',
  'WRHEFOBL',
  'WRHESPBL',
  '1175YLPR',
  '501GE',
  'EL8OZ',
  'EL8LID',
  'RC478',
  '709DO',
  'RC1150',
  'RL970',
  'RC1174',
  'RL990',
  'RC1124',
  'RL940',
  '12PR',
  '10SPOON',
])

/**
 * 8 SKUs duales (Decisión #2 de Dirección): aparecen tanto en recetas POS 4 canales / Party Trays
 * como en autoservicio / salsabar de comedor (`EL4OZ`, `KDL76PP`/`EL4LID`, `DX900GE`, `L16KRT`,
 * `L32KRT`, `EL1025RED`, `HESP`, `HEFO`). Se separan transparentemente para conciliar el
 * Teórico TOAST contra `customerPackagingTotalRealUsd = directPackagingRealUsd + dualRecipeAndSalsabarUsd`.
 */
export const VIELE_DUAL_RECIPE_AND_SALSABAR_SKUS = new Set<string>([
  'EL4OZ',
  'KDL76PP',
  'EL4LID',
  'DX900GE',
  'L16KRT',
  'L32KRT',
  'EL1025RED',
  'HESP',
  'HEFO',
])

/** SKUs de autoservicio / salsabar puros (NO aparecen en recetas POS unitarias). */
export const VIELE_PURE_SALSABAR_SELF_SERVE_SKUS = new Set<string>([
  'HEKN',
  '77PB',
  '2HOHA',
  '4HOHADO',
  'BG6IN',
  '412W',
  '8R',
  'PCSALT',
  '10WRTO',
  '6STIR',
  'PCNDLI',
  'PCSUIN500',
  'PCSPDA',
  'CRCOMA',
])

/** Unión retrocompatible de SKUs de autoservicio / salsabar (8 duales + puros). */
export const VIELE_SALSABAR_SELF_SERVE_SKUS = new Set<string>([
  ...VIELE_DUAL_RECIPE_AND_SALSABAR_SKUS,
  ...VIELE_PURE_SALSABAR_SELF_SERVE_SKUS,
])

/** SKUs de empaque directo al cliente que provienen de Orden de Líquidos / Orden Diaria (Bodega). */
export const LIQUIDS_DIRECT_PACKAGING_ITEM_IDS = new Set<string>([
  'cb91a193-87fd-402b-88ca-f9cec8d15a25', // Cover Para Taco
  'fdd02dab-c6c8-4b6b-89a2-8e557af07622', // 315W Cover Para Taco (UUID duplicado histórico)
  'ca13a575-146b-4c23-aa52-6ab2c167f437', // 316W Bolsa Agua Uber 22oz
  '7e2e1676-7e76-40b4-936b-700e30d34fc8', // 317W Bolsa Agua Uber 32oz
  '2fba5d5d-2af8-437d-8eae-844ed531dd8d', // 254W Galones Vacios
  'b8572de9-d11a-4a3c-84eb-49ae0cb732bd', // 231880 Gavilan Catering box
])

/** Uniformes / EPP de personal que deben quedar fuera del COGS Bridge. */
const UNIFORM_EXCLUDE_ITEM_IDS = new Set<string>([
  'ee30f2b1-3390-49b6-9600-bf9a4fd0dfc9', // Apron
  '7e28adca-dc25-4e23-b838-d933c2e36b6a', // Gorras Box NEGRA
  'c622f90d-798e-4964-a0b8-71a9fbff68a6', // Gorras BOX ROJAS
  '9adc16d3-5479-4942-a7d5-61d49396b29b', // Hairnets
  '7a2014c9-3170-461b-92a1-c73a85f34b46', // Face Mask
])

/** Lista acotada de UUIDs no alimenticios elegibles cuando aparecen en `order_type = 'daily'` (sin leer líneas de comida). */
const DAILY_NON_FOOD_BRIDGE_ITEM_IDS: string[] = Array.from(
  new Set<string>([
    ...LIQUIDS_DIRECT_PACKAGING_ITEM_IDS,
    ...Array.from(NON_FOOD_SUPPLY_ITEM_IDS).filter((id) => !UNIFORM_EXCLUDE_ITEM_IDS.has(id)),
  ])
)

export type VieleCogsBucket =
  | 'direct_packaging'
  | 'dual_recipe_salsabar'
  | 'salsabar_self_serve'
  | 'operating_cleaning'
  | 'soda_bib'

export function classifyVieleSkuBucket(
  skuRaw: string,
  meta?: { is_soda?: boolean | null; is_chemical?: boolean | null; category?: string | null }
): VieleCogsBucket {
  const sku = String(skuRaw || '').trim().toUpperCase()
  if (meta?.is_soda) return 'soda_bib'
  if (VIELE_DIRECT_PACKAGING_SKUS.has(sku)) return 'direct_packaging'
  if (VIELE_DUAL_RECIPE_AND_SALSABAR_SKUS.has(sku)) return 'dual_recipe_salsabar'
  if (VIELE_SALSABAR_SELF_SERVE_SKUS.has(sku)) return 'salsabar_self_serve'
  if (meta?.is_chemical) return 'operating_cleaning'
  const cat = String(meta?.category || '').toLowerCase()
  if (cat.includes('soda') || cat.includes('jarabe')) return 'soda_bib'
  return 'operating_cleaning'
}

export interface CogsBridgeTopSku {
  sku: string
  description: string
  bucket: VieleCogsBucket
  physicalCases: number
  usd: number
  pctOfSales: number
  method: 'telescoped_leftover' | 'ordered_fallback'
}

export interface CogsReconciliationBridge {
  startDate: string
  endDate: string
  daysCount: number
  netSalesUsd: number
  /** Empaque teórico POS (4 canales + Party Trays) desde `food_cost_daily_cache.packaging_cost`. */
  theoreticalPosPackagingUsd: number
  theoreticalPosPackagingPct: number
  /** Empaque directo real consumido en Viele & Sons (telescópico con sobrantes). */
  vieleDirectPackagingUsd: number
  /** Empaque directo real pedido en Orden de Líquidos (Cover Para Taco, Bolsas Uber, Galones, Cajas Catering). */
  liquidsDirectPackagingUsd: number
  /** Total empaque directo real (Viele + Líquidos/Diaria no-food). */
  totalDirectPackagingRealUsd: number
  totalDirectPackagingRealPct: number
  /** Alias explícito de `totalDirectPackagingRealUsd` para fórmula Decisión #2. */
  directPackagingRealUsd: number
  /** Sub-grupo 8 SKUs duales (Empaque Cliente Receta + Autoservicio: EL4OZ, KDL76PP/EL4LID, DX900GE, L16KRT, L32KRT, EL1025RED, HESP, HEFO). */
  dualRecipeAndSalsabarUsd: number
  dualRecipeAndSalsabarPct: number
  /** Autoservicio / Salsabar puro (excluyendo los 8 SKUs duales ya agrupados en `dualRecipeAndSalsabarUsd`). */
  pureSalsabarSelfServeUsd: number
  pureSalsabarSelfServePct: number
  /** Empaque Cliente Receta + Autoservicio (Decisión #2: `directPackagingRealUsd + dualRecipeAndSalsabarUsd`) para conciliar 1:1 contra `theoreticalPosPackagingUsd`. */
  customerPackagingTotalRealUsd: number
  customerPackagingTotalRealPct: number
  /** Delta Paso 2 − Paso 1: `totalDirectPackagingRealUsd - theoreticalPosPackagingUsd`. */
  deltaDirectVsPosUsd: number
  deltaDirectVsPosPct: number
  /** Excedente real de autoservicio/Salsabar sin la brecha falsa de $34k/30d: `customerPackagingTotalRealUsd - theoreticalPosPackagingUsd`. */
  deltaCustomerPackagingVsPosUsd: number
  deltaCustomerPackagingVsPosPct: number
  /** Retrocompatible: total autoservicio/salsabar (`dualRecipeAndSalsabarUsd + pureSalsabarSelfServeUsd`). */
  salsabarSelfServeUsd: number
  salsabarSelfServePct: number
  /** Retrocompatible: total empaque frente al cliente (`totalDirectPackagingRealUsd + dualRecipeAndSalsabarUsd + pureSalsabarSelfServeUsd`). */
  totalCustomerPackagingRealUsd: number
  totalCustomerPackagingRealPct: number
  /** Monto de empaque directo y suministros recuperado desde órdenes `order_type = 'daily'` (incl. `315W Cover Para Taco`). */
  dailyDirectPackagingRecoveredUsd: number
  /** Cobertura validada en `food_cost_daily_cache` (filtrando filas inválidas vía `isInvalidFoodCostCacheRow`). */
  posPackagingCoveredDays: number
  posPackagingExpectedDays: number
  posPackagingCoverageComplete: boolean
  /** Limpieza y suministros operativos back-of-house (químicos, guantes, Chix, papel baño, bolsas basura/prep, rollos térmicos). */
  operatingCleaningSuppliesUsd: number
  operatingCleaningSuppliesPct: number
  /** Total COGS No Alimenticio Real (Empaque Cliente + Limpieza Operativa, sin BIB ni Uniformes). */
  totalNonFoodCogsUsd: number
  totalNonFoodCogsPct: number
  /** Referencia informativa: Jarabes BIB de soda (pertenece a Food/Beverage Cost, excluido de COGS empaque). */
  sodaBibSyrupsUsd: number
  sodaBibSyrupsPct: number
  /** % del consumo Viele medido con ecuación telescópica real (`leftover(t0) + llegadas - leftover(t1)`). */
  telescopedCoveragePct: number
  vieleOrdersCount: number
  liquidsOrdersCount: number
  topSkus: CogsBridgeTopSku[]
}

const r2 = (n: number) => Math.round((Number.isFinite(n) ? n : 0) * 100) / 100
const pct = (part: number, total: number) => (total > 0 ? r2((part / total) * 100) : 0)

const BRIDGE_PAGE_SIZE = 1000
const BRIDGE_MAX_PAGES = 20
const BRIDGE_CHUNK_SIZE = 30
const BRIDGE_CHUNK_MAX_PAGES = 10

async function fetchBridgeRows<T>(
  label: string,
  makeQuery: (
    from: number,
    to: number
  ) => PromiseLike<{ data: T[] | null; error: { message?: string } | null }>,
  maxPages = BRIDGE_MAX_PAGES
): Promise<T[]> {
  const all: T[] = []
  for (let page = 0; page < maxPages; page++) {
    const from = page * BRIDGE_PAGE_SIZE
    const to = from + BRIDGE_PAGE_SIZE - 1
    const { data, error } = await makeQuery(from, to)
    if (error) {
      throw new Error(
        `[cogs-reconciliation-bridge] ${label} query failed: ${error.message || String(error)}`
      )
    }
    if (!data || data.length === 0) break
    all.push(...data)
    if (data.length < BRIDGE_PAGE_SIZE) break
  }
  return all
}

export async function computeCogsReconciliationBridge(params: {
  supabase: SupabaseClient
  startDate: string
  endDate: string
  storeIdNum?: number | null
  storeExternalId?: string | null
  allowedStoreIds?: number[] | null
  allowedStoreExternalIds?: string[] | null
  netSalesUsd: number
  theoreticalPosPackagingUsd?: number | null
  posPackagingCoveredDays?: number | null
  inventoryCostById?: Map<string, number>
}): Promise<CogsReconciliationBridge> {
  const { supabase, startDate, endDate, storeIdNum, storeExternalId, netSalesUsd } = params
  const allowedStoreIds =
    Array.isArray(params.allowedStoreIds) && params.allowedStoreIds.length > 0
      ? params.allowedStoreIds
      : null
  const allowedStoreExternalIds =
    Array.isArray(params.allowedStoreExternalIds) && params.allowedStoreExternalIds.length > 0
      ? params.allowedStoreExternalIds
      : null
  const requestedDays = Math.max(1, diffCalendarDays(startDate, endDate) + 1)
  const lookbackStart = addDaysIso(startDate, -10)
  const lookaheadEnd = addDaysIso(endDate, 7)

  // 1. Theoretical POS packaging_cost from scalar food_cost_daily_cache con validación de filas corruptas y cobertura de días
  let theoPosPkgUsd = Number(params.theoreticalPosPackagingUsd ?? NaN)
  const hasExplicitCoveredDays =
    params.posPackagingCoveredDays !== undefined &&
    params.posPackagingCoveredDays !== null &&
    Number.isFinite(Number(params.posPackagingCoveredDays))
  let posPackagingCoveredDays = hasExplicitCoveredDays
    ? Math.max(0, Math.min(requestedDays, Number(params.posPackagingCoveredDays)))
    : requestedDays

  if (!Number.isFinite(theoPosPkgUsd) || !hasExplicitCoveredDays) {
    const fcRows = await fetchBridgeRows<any>('food_cost_daily_cache', (from, to) => {
      let fcQuery = supabase
        .from('food_cost_daily_cache')
        .select('id, store_id, business_date, food_cost, total_cost, packaging_cost, net_sales')
        .gte('business_date', startDate)
        .lte('business_date', endDate)
        .order('id', { ascending: true })
        .range(from, to)
      if (storeExternalId) {
        fcQuery = fcQuery.eq('store_id', storeExternalId)
      } else if (allowedStoreExternalIds) {
        fcQuery = fcQuery.in('store_id', allowedStoreExternalIds)
      }
      return fcQuery
    })
    const storesPerDate = new Map<string, Set<string>>()
    let computedPkgSum = 0
    for (const row of fcRows) {
      const rowNetSales = Number(row.net_sales || 0)
      const rowFoodCost = resolveCachedFoodCostDollars(row)
      const rowPkgCost = Number(row.packaging_cost || 0)
      if (isInvalidFoodCostCacheRow(rowFoodCost, rowNetSales)) continue
      if (isInvalidFoodCostCacheRow(rowPkgCost, rowNetSales)) continue
      if (row.business_date && row.store_id && (rowNetSales > 0 || rowFoodCost > 0 || rowPkgCost > 0)) {
        const bDate = String(row.business_date)
        let stSet = storesPerDate.get(bDate)
        if (!stSet) {
          stSet = new Set<string>()
          storesPerDate.set(bDate, stSet)
        }
        stSet.add(String(row.store_id))
      }
      if (Number.isFinite(rowPkgCost) && rowPkgCost > 0) {
        computedPkgSum += rowPkgCost
      }
    }
    if (!Number.isFinite(theoPosPkgUsd)) {
      theoPosPkgUsd = computedPkgSum
    }
    if (!hasExplicitCoveredDays) {
      const expectedStoresPerDay = storeExternalId
        ? 1
        : allowedStoreExternalIds
          ? allowedStoreExternalIds.length
          : Math.max(1, ...Array.from(storesPerDate.values()).map((s) => s.size))
      let fullyCoveredDays = 0
      for (const stSet of storesPerDate.values()) {
        if (stSet.size >= expectedStoresPerDay) fullyCoveredDays++
      }
      posPackagingCoveredDays = fullyCoveredDays
    }
  }
  const posPackagingCoverageComplete = posPackagingCoveredDays >= requestedDays

  // 2. Load Viele catalog metadata + confirmed/reconciliation orders in extended anchor window (concurrency <= 2)
  const [vieleItemsMeta, vieleOrders] = await Promise.all([
    fetchBridgeRows<any>('viele_items', (from, to) =>
      supabase
        .from('viele_items')
        .select('item_code, description, category, unit_price, is_soda, is_chemical')
        .order('item_code', { ascending: true })
        .range(from, to)
    ),
    fetchBridgeRows<any>('viele_orders', (from, to) => {
      let vOrdQuery = supabase
        .from('viele_orders')
        .select('id, store_id, order_date, status, order_category')
        .gte('order_date', lookbackStart)
        .lte('order_date', lookaheadEnd)
        .in('status', ['confirmed', 'reconciliation_required'])
        .order('order_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)
      if (storeIdNum) {
        vOrdQuery = vOrdQuery.eq('store_id', storeIdNum)
      } else if (allowedStoreIds) {
        vOrdQuery = vOrdQuery.in('store_id', allowedStoreIds)
      }
      return vOrdQuery
    }),
  ])

  const bodegaOrders = await fetchBridgeRows<any>('inventory_orders(liquids+daily)', (from, to) => {
    let ordQuery = supabase
      .from('inventory_orders')
      .select('id, store_id, order_date, order_type, status')
      .in('order_type', ['liquids', 'daily'])
      .gte('order_date', startDate)
      .lte('order_date', endDate)
      .in('status', ['sent', 'received'])
      .order('order_date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to)
    if (storeIdNum) {
      ordQuery = ordQuery.eq('store_id', storeIdNum)
    } else if (allowedStoreIds) {
      ordQuery = ordQuery.in('store_id', allowedStoreIds)
    }
    return ordQuery
  })
  const liquidsOrders = bodegaOrders.filter((o: any) => String(o.order_type || '').toLowerCase() === 'liquids')
  const dailyOrders = bodegaOrders.filter((o: any) => String(o.order_type || '').toLowerCase() === 'daily')

  const metaBySku = new Map<string, any>(
    vieleItemsMeta.map((v: any) => [String(v.item_code || '').trim().toUpperCase(), v])
  )

  const vOrderList = vieleOrders
  const vOrderById = new Map<string, any>(vOrderList.map((o: any) => [String(o.id), o]))
  const vOrderIds = vOrderList.map((o: any) => o.id)

  // Fetch viele_order_items safely in chunks of <= 30 order IDs with pagination (server-db-protection.md)
  const vOrderItems: any[] = []
  for (let i = 0; i < vOrderIds.length; i += BRIDGE_CHUNK_SIZE) {
    const slice = vOrderIds.slice(i, i + BRIDGE_CHUNK_SIZE)
    const chunkRows = await fetchBridgeRows<any>(
      'viele_order_items',
      (from, to) =>
        supabase
          .from('viele_order_items')
          .select('id, order_id, item_code, description, leftover_quantity, order_quantity, unit_price')
          .in('order_id', slice)
          .order('id', { ascending: true })
          .range(from, to),
      BRIDGE_CHUNK_MAX_PAGES
    )
    vOrderItems.push(...chunkRows)
  }

  // Group Viele observations per (store_id, sku)
  type Obs = { order_date: string; leftover: number; ordered: number; unit_price: number }
  const obsByStoreSku = new Map<string, Obs[]>()
  for (const oi of vOrderItems) {
    const ord = vOrderById.get(String(oi.order_id))
    if (!ord) continue
    const sku = String(oi.item_code || '').trim().toUpperCase()
    if (!sku) continue
    const key = `${ord.store_id}|${sku}`
    const arr = obsByStoreSku.get(key) || []
    arr.push({
      order_date: String(ord.order_date),
      leftover: Number(oi.leftover_quantity ?? 0),
      ordered: Number(oi.order_quantity ?? 0),
      unit_price: Number(oi.unit_price ?? 0),
    })
    obsByStoreSku.set(key, arr)
  }

  let vieleDirectUsd = 0
  let dualRecipeAndSalsabarUsd = 0
  let pureSalsabarSelfServeUsd = 0
  let vieleOperatingUsd = 0
  let sodaBibUsd = 0
  let telescopedUsdTotal = 0
  let fallbackUsdTotal = 0

  const skuRollup = new Map<
    string,
    { sku: string; description: string; bucket: VieleCogsBucket; cases: number; usd: number; telescopedUsd: number; fallbackUsd: number }
  >()

  for (const [key, rawArr] of obsByStoreSku.entries()) {
    const sku = key.split('|')[1]
    const meta = metaBySku.get(sku)
    const bucket = classifyVieleSkuBucket(sku, meta)

    rawArr.sort((a, b) => a.order_date.localeCompare(b.order_date))
    const merged: Obs[] = []
    for (const row of rawArr) {
      const prev = merged[merged.length - 1]
      if (prev && prev.order_date === row.order_date) {
        const prevQty = Math.max(0, prev.ordered)
        const rowQty = Math.max(0, row.ordered)
        if (prev.unit_price > 0 && row.unit_price > 0 && prevQty + rowQty > 0) {
          prev.unit_price = (prev.unit_price * prevQty + row.unit_price * rowQty) / (prevQty + rowQty)
        } else if (row.unit_price > 0) {
          prev.unit_price = row.unit_price
        }
        prev.ordered += row.ordered
        prev.leftover = row.leftover
      } else {
        merged.push({ ...row })
      }
    }

    const fallbackMetaPrice = Number(meta?.unit_price || 0)

    // Pick best opening anchor <= startDate (or earliest in window) and closing anchor >= endDate (or latest in window)
    let firstIdx = -1
    for (let i = 0; i < merged.length; i++) {
      if (merged[i].order_date <= startDate) firstIdx = i
    }
    if (firstIdx === -1) firstIdx = 0

    let lastIdx = -1
    for (let i = merged.length - 1; i >= 0; i--) {
      if (merged[i].order_date >= endDate) lastIdx = i
    }
    if (lastIdx === -1) lastIdx = merged.length - 1

    // Precio histórico de las órdenes del tramo (priorizando oi.unit_price > 0; fallback a meta.unit_price)
    let histWeightedNum = 0
    let histWeightedDen = 0
    let latestHistoricalPrice = 0
    for (let i = firstIdx; i <= lastIdx; i++) {
      const obs = merged[i]
      if (obs.unit_price > 0) {
        latestHistoricalPrice = obs.unit_price
        if (i < lastIdx && obs.ordered > 0) {
          histWeightedNum += obs.ordered * obs.unit_price
          histWeightedDen += obs.ordered
        }
      }
    }
    const telescopedUnitPrice =
      histWeightedDen > 0
        ? histWeightedNum / histWeightedDen
        : latestHistoricalPrice > 0
          ? latestHistoricalPrice
          : fallbackMetaPrice

    let consumedCases = 0
    let usd = 0
    let isTelescoped = false

    if (lastIdx > firstIdx) {
      const first = merged[firstIdx]
      const last = merged[lastIdx]
      const spanDays = diffCalendarDays(first.order_date, last.order_date)
      if (spanDays >= 5) {
        let arrived = 0
        for (let i = firstIdx; i < lastIdx; i++) {
          arrived += merged[i].ordered
        }
        const rawConsumed = Math.max(0, first.leftover + arrived - last.leftover)
        // Pro-rate cleanly to the exact requested window length
        consumedCases = rawConsumed * (requestedDays / spanDays)
        usd = consumedCases * telescopedUnitPrice
        isTelescoped = true
      }
    }

    if (!isTelescoped) {
      // Slow-moving SKU with <2 anchors in window: valorizar cada orden con su precio histórico oi.unit_price > 0
      for (const o of merged) {
        if (o.order_date >= startDate && o.order_date <= endDate && o.ordered > 0) {
          const orderPrice = o.unit_price > 0 ? o.unit_price : latestHistoricalPrice > 0 ? latestHistoricalPrice : fallbackMetaPrice
          if (orderPrice <= 0) continue
          consumedCases += o.ordered
          usd += o.ordered * orderPrice
        }
      }
    }

    if (consumedCases <= 0 || usd <= 0) continue

    if (bucket === 'direct_packaging') vieleDirectUsd += usd
    else if (bucket === 'dual_recipe_salsabar') dualRecipeAndSalsabarUsd += usd
    else if (bucket === 'salsabar_self_serve') pureSalsabarSelfServeUsd += usd
    else if (bucket === 'operating_cleaning') vieleOperatingUsd += usd
    else if (bucket === 'soda_bib') sodaBibUsd += usd

    if (bucket !== 'soda_bib') {
      if (isTelescoped) telescopedUsdTotal += usd
      else fallbackUsdTotal += usd
    }

    const cur = skuRollup.get(sku) || {
      sku,
      description: String(meta?.description || sku).replace(/\s+/g, ' ').slice(0, 60),
      bucket,
      cases: 0,
      usd: 0,
      telescopedUsd: 0,
      fallbackUsd: 0,
    }
    cur.cases += consumedCases
    cur.usd += usd
    if (isTelescoped) cur.telescopedUsd += usd
    else cur.fallbackUsd += usd
    skuRollup.set(sku, cur)
  }

  // 3. Orden de Líquidos + Orden Diaria non-food lines (direct packaging vs operating/cleaning supplies, excluding food & uniforms)
  const liqOrderList = liquidsOrders || []
  const liqOrderIds = liqOrderList.map((o: any) => o.id)
  const dailyOrderIds = (dailyOrders || []).map((o: any) => o.id)
  let liquidsDirectUsd = 0
  let liquidsOperatingUsd = 0
  let dailyDirectPackagingRecoveredUsd = 0

  if (liqOrderIds.length > 0 || dailyOrderIds.length > 0) {
    const costMap =
      params.inventoryCostById && params.inventoryCostById.size > 0
        ? params.inventoryCostById
        : new Map<string, number>()
    if (costMap.size === 0) {
      const invCosts = await fetchBridgeRows<any>('inventory_items', (from, to) =>
        supabase
          .from('inventory_items')
          .select('id, purchase_unit_cost')
          .order('id', { ascending: true })
          .range(from, to)
      )
      for (const ic of invCosts) {
        costMap.set(String(ic.id), Number(ic.purchase_unit_cost || 0))
      }
    }

    // 3a. Líneas de Orden de Líquidos
    for (let i = 0; i < liqOrderIds.length; i += BRIDGE_CHUNK_SIZE) {
      const slice = liqOrderIds.slice(i, i + BRIDGE_CHUNK_SIZE)
      const lines = await fetchBridgeRows<any>(
        'inventory_order_lines(liquids)',
        (from, to) =>
          supabase
            .from('inventory_order_lines')
            .select('id, inventory_item_id, final_qty, adjusted_qty, calculated_qty')
            .in('order_id', slice)
            .order('id', { ascending: true })
            .range(from, to),
        BRIDGE_CHUNK_MAX_PAGES
      )
      for (const ln of lines) {
        const itemId = String(ln.inventory_item_id || '')
        if (!itemId) continue
        if (FOOD_ONLY_LIQUIDS_ITEM_IDS.has(itemId)) continue
        if (UNIFORM_EXCLUDE_ITEM_IDS.has(itemId)) continue
        const qty = Number(ln.final_qty ?? ln.adjusted_qty ?? ln.calculated_qty ?? 0)
        if (qty <= 0) continue
        const unitCost = costMap.get(itemId) || 0
        if (unitCost <= 0) continue
        const lineUsd = qty * unitCost
        if (LIQUIDS_DIRECT_PACKAGING_ITEM_IDS.has(itemId)) {
          liquidsDirectUsd += lineUsd
        } else {
          liquidsOperatingUsd += lineUsd
        }
      }
    }

    // 3b. Líneas no-food dentro de Orden Diaria (filtradas en SQL SOLO a los ~25 UUIDs no alimenticios -> mínimo I/O)
    for (let i = 0; i < dailyOrderIds.length; i += BRIDGE_CHUNK_SIZE) {
      const slice = dailyOrderIds.slice(i, i + BRIDGE_CHUNK_SIZE)
      const lines = await fetchBridgeRows<any>(
        'inventory_order_lines(daily-nonfood)',
        (from, to) =>
          supabase
            .from('inventory_order_lines')
            .select('id, inventory_item_id, final_qty, adjusted_qty, calculated_qty')
            .in('order_id', slice)
            .in('inventory_item_id', DAILY_NON_FOOD_BRIDGE_ITEM_IDS)
            .order('id', { ascending: true })
            .range(from, to),
        BRIDGE_CHUNK_MAX_PAGES
      )
      for (const ln of lines) {
        const itemId = String(ln.inventory_item_id || '')
        if (!itemId) continue
        if (FOOD_ONLY_LIQUIDS_ITEM_IDS.has(itemId)) continue
        if (UNIFORM_EXCLUDE_ITEM_IDS.has(itemId)) continue
        const qty = Number(ln.final_qty ?? ln.adjusted_qty ?? ln.calculated_qty ?? 0)
        if (qty <= 0) continue
        const unitCost = costMap.get(itemId) || 0
        if (unitCost <= 0) continue
        const lineUsd = qty * unitCost
        dailyDirectPackagingRecoveredUsd += lineUsd
        if (LIQUIDS_DIRECT_PACKAGING_ITEM_IDS.has(itemId)) {
          liquidsDirectUsd += lineUsd
        } else if (NON_FOOD_SUPPLY_ITEM_IDS.has(itemId)) {
          liquidsOperatingUsd += lineUsd
        }
      }
    }
  }

  const totalDirectRealUsd = vieleDirectUsd + liquidsDirectUsd
  const salsabarCombinedUsd = dualRecipeAndSalsabarUsd + pureSalsabarSelfServeUsd
  // Decisión #2 aprobada por Dirección: Empaque Cliente (Receta + 8 Duales) para conciliar limpiamente contra Teórico POS
  const customerPackagingTotalRealUsd = totalDirectRealUsd + dualRecipeAndSalsabarUsd
  // Total empaque frente al cliente retrocompatible (Directo + 8 Duales + Salsabar Puro)
  const totalCustomerPkgRealUsd = totalDirectRealUsd + salsabarCombinedUsd
  const totalOperatingUsd = vieleOperatingUsd + liquidsOperatingUsd
  const totalNonFoodCogsUsd = totalCustomerPkgRealUsd + totalOperatingUsd
  const vieleNonSodaTotal = telescopedUsdTotal + fallbackUsdTotal
  const telescopedCoveragePct = vieleNonSodaTotal > 0 ? r2((telescopedUsdTotal / vieleNonSodaTotal) * 100) : 0

  const deltaDirectVsPosUsd = totalDirectRealUsd - theoPosPkgUsd
  const deltaDirectVsPosPct = pct(totalDirectRealUsd, netSalesUsd) - pct(theoPosPkgUsd, netSalesUsd)
  const deltaCustomerPackagingVsPosUsd = customerPackagingTotalRealUsd - theoPosPkgUsd
  const deltaCustomerPackagingVsPosPct =
    pct(customerPackagingTotalRealUsd, netSalesUsd) - pct(theoPosPkgUsd, netSalesUsd)

  const topSkus: CogsBridgeTopSku[] = Array.from(skuRollup.values())
    .filter((s) => s.bucket !== 'soda_bib')
    .sort((a, b) => b.usd - a.usd)
    .slice(0, 12)
    .map((s) => ({
      sku: s.sku,
      description: s.description,
      bucket: s.bucket,
      physicalCases: r2(s.cases),
      usd: r2(s.usd),
      pctOfSales: pct(s.usd, netSalesUsd),
      method: s.telescopedUsd >= s.fallbackUsd ? 'telescoped_leftover' : 'ordered_fallback',
    }))

  const inRangeVieleOrders = vOrderList.filter(
    (o: any) => String(o.order_date) >= startDate && String(o.order_date) <= endDate
  ).length

  return {
    startDate,
    endDate,
    daysCount: requestedDays,
    netSalesUsd: r2(netSalesUsd),
    theoreticalPosPackagingUsd: r2(theoPosPkgUsd),
    theoreticalPosPackagingPct: pct(theoPosPkgUsd, netSalesUsd),
    vieleDirectPackagingUsd: r2(vieleDirectUsd),
    liquidsDirectPackagingUsd: r2(liquidsDirectUsd),
    totalDirectPackagingRealUsd: r2(totalDirectRealUsd),
    totalDirectPackagingRealPct: pct(totalDirectRealUsd, netSalesUsd),
    directPackagingRealUsd: r2(totalDirectRealUsd),
    dualRecipeAndSalsabarUsd: r2(dualRecipeAndSalsabarUsd),
    dualRecipeAndSalsabarPct: pct(dualRecipeAndSalsabarUsd, netSalesUsd),
    pureSalsabarSelfServeUsd: r2(pureSalsabarSelfServeUsd),
    pureSalsabarSelfServePct: pct(pureSalsabarSelfServeUsd, netSalesUsd),
    customerPackagingTotalRealUsd: r2(customerPackagingTotalRealUsd),
    customerPackagingTotalRealPct: pct(customerPackagingTotalRealUsd, netSalesUsd),
    deltaDirectVsPosUsd: r2(deltaDirectVsPosUsd),
    deltaDirectVsPosPct: r2(deltaDirectVsPosPct),
    deltaCustomerPackagingVsPosUsd: r2(deltaCustomerPackagingVsPosUsd),
    deltaCustomerPackagingVsPosPct: r2(deltaCustomerPackagingVsPosPct),
    salsabarSelfServeUsd: r2(salsabarCombinedUsd),
    salsabarSelfServePct: pct(salsabarCombinedUsd, netSalesUsd),
    totalCustomerPackagingRealUsd: r2(totalCustomerPkgRealUsd),
    totalCustomerPackagingRealPct: pct(totalCustomerPkgRealUsd, netSalesUsd),
    operatingCleaningSuppliesUsd: r2(totalOperatingUsd),
    operatingCleaningSuppliesPct: pct(totalOperatingUsd, netSalesUsd),
    totalNonFoodCogsUsd: r2(totalNonFoodCogsUsd),
    totalNonFoodCogsPct: pct(totalNonFoodCogsUsd, netSalesUsd),
    sodaBibSyrupsUsd: r2(sodaBibUsd),
    sodaBibSyrupsPct: pct(sodaBibUsd, netSalesUsd),
    dailyDirectPackagingRecoveredUsd: r2(dailyDirectPackagingRecoveredUsd),
    posPackagingCoveredDays,
    posPackagingExpectedDays: requestedDays,
    posPackagingCoverageComplete,
    telescopedCoveragePct,
    vieleOrdersCount: inRangeVieleOrders,
    liquidsOrdersCount: liqOrderList.length,
    topSkus,
  }
}
