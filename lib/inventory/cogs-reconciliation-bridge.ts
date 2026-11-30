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
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { FOOD_ONLY_LIQUIDS_ITEM_IDS } from '@/lib/inventory/food-cost-item-scope'
import { addDaysIso, diffCalendarDays } from '@/lib/inventory/food-cost-sales-resolver'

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

/** SKUs de Viele & Sons de autoservicio / salsabar frente al cliente (NO fijos 1:1 por platillo). */
export const VIELE_SALSABAR_SELF_SERVE_SKUS = new Set<string>([
  'EL4OZ',
  'KDL76PP',
  'EL4LID',
  'DX900GE',
  'HEFO',
  'HESP',
  'HEKN',
  'L16KRT',
  'L32KRT',
  'EL1025RED',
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

/** 5 SKUs de empaque directo al cliente que provienen de Orden de Líquidos (Bodega). */
export const LIQUIDS_DIRECT_PACKAGING_ITEM_IDS = new Set<string>([
  'cb91a193-87fd-402b-88ca-f9cec8d15a25', // Cover Para Taco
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

export type VieleCogsBucket =
  | 'direct_packaging'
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
  /** Total empaque directo real (Viele + Líquidos). */
  totalDirectPackagingRealUsd: number
  totalDirectPackagingRealPct: number
  /** Empaque/desechable frente al cliente en autoservicio/salsabar (vasos 4oz, tapas/popotes comedor, servilletas comedor, cubiertos blancos, 77PB, porta-vasos). */
  salsabarSelfServeUsd: number
  salsabarSelfServePct: number
  /** Total empaque frente al cliente (Directo + Salsabar Autoservicio). */
  totalCustomerPackagingRealUsd: number
  totalCustomerPackagingRealPct: number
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
  netSalesUsd: number
  theoreticalPosPackagingUsd?: number | null
  inventoryCostById?: Map<string, number>
}): Promise<CogsReconciliationBridge> {
  const { supabase, startDate, endDate, storeIdNum, storeExternalId, netSalesUsd } = params
  const requestedDays = Math.max(1, diffCalendarDays(startDate, endDate) + 1)
  const lookbackStart = addDaysIso(startDate, -10)
  const lookaheadEnd = addDaysIso(endDate, 7)

  // 1. Theoretical POS packaging_cost from scalar food_cost_daily_cache (if not provided by caller)
  let theoPosPkgUsd = Number(params.theoreticalPosPackagingUsd ?? NaN)
  if (!Number.isFinite(theoPosPkgUsd)) {
    const fcRows = await fetchBridgeRows<any>('food_cost_daily_cache', (from, to) => {
      let fcQuery = supabase
        .from('food_cost_daily_cache')
        .select('id, packaging_cost')
        .gte('business_date', startDate)
        .lte('business_date', endDate)
        .order('id', { ascending: true })
        .range(from, to)
      if (storeExternalId) {
        fcQuery = fcQuery.eq('store_id', storeExternalId)
      }
      return fcQuery
    })
    theoPosPkgUsd = fcRows.reduce((acc, row: any) => acc + Number(row.packaging_cost || 0), 0)
  }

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
      }
      return vOrdQuery
    }),
  ])

  const liquidsOrders = await fetchBridgeRows<any>('inventory_orders(liquids)', (from, to) => {
    let liqOrdQuery = supabase
      .from('inventory_orders')
      .select('id, store_id, order_date, order_type, status')
      .eq('order_type', 'liquids')
      .gte('order_date', startDate)
      .lte('order_date', endDate)
      .in('status', ['sent', 'received'])
      .order('order_date', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to)
    if (storeIdNum) {
      liqOrdQuery = liqOrdQuery.eq('store_id', storeIdNum)
    }
    return liqOrdQuery
  })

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
  let salsabarSelfServeUsd = 0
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
        prev.ordered += row.ordered
        prev.leftover = row.leftover
        if (row.unit_price > 0) prev.unit_price = row.unit_price
      } else {
        merged.push({ ...row })
      }
    }

    const price = Number(meta?.unit_price || merged[merged.length - 1]?.unit_price || 0)
    if (price <= 0) continue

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

    let consumedCases = 0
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
        isTelescoped = true
      }
    }

    if (!isTelescoped) {
      // Slow-moving SKU with <2 anchors in window: use orders strictly inside [startDate, endDate]
      for (const o of merged) {
        if (o.order_date >= startDate && o.order_date <= endDate) {
          consumedCases += o.ordered
        }
      }
    }

    if (consumedCases <= 0) continue
    const usd = consumedCases * price

    if (bucket === 'direct_packaging') vieleDirectUsd += usd
    else if (bucket === 'salsabar_self_serve') salsabarSelfServeUsd += usd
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

  // 3. Orden de Líquidos non-food lines (direct packaging vs operating/cleaning supplies, excluding 6 food items & uniforms)
  const liqOrderList = liquidsOrders || []
  const liqOrderIds = liqOrderList.map((o: any) => o.id)
  let liquidsDirectUsd = 0
  let liquidsOperatingUsd = 0

  if (liqOrderIds.length > 0) {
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
  }

  const totalDirectRealUsd = vieleDirectUsd + liquidsDirectUsd
  const totalCustomerPkgRealUsd = totalDirectRealUsd + salsabarSelfServeUsd
  const totalOperatingUsd = vieleOperatingUsd + liquidsOperatingUsd
  const totalNonFoodCogsUsd = totalCustomerPkgRealUsd + totalOperatingUsd
  const vieleNonSodaTotal = telescopedUsdTotal + fallbackUsdTotal
  const telescopedCoveragePct = vieleNonSodaTotal > 0 ? r2((telescopedUsdTotal / vieleNonSodaTotal) * 100) : 0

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
    salsabarSelfServeUsd: r2(salsabarSelfServeUsd),
    salsabarSelfServePct: pct(salsabarSelfServeUsd, netSalesUsd),
    totalCustomerPackagingRealUsd: r2(totalCustomerPkgRealUsd),
    totalCustomerPackagingRealPct: pct(totalCustomerPkgRealUsd, netSalesUsd),
    operatingCleaningSuppliesUsd: r2(totalOperatingUsd),
    operatingCleaningSuppliesPct: pct(totalOperatingUsd, netSalesUsd),
    totalNonFoodCogsUsd: r2(totalNonFoodCogsUsd),
    totalNonFoodCogsPct: pct(totalNonFoodCogsUsd, netSalesUsd),
    sodaBibSyrupsUsd: r2(sodaBibUsd),
    sodaBibSyrupsPct: pct(sodaBibUsd, netSalesUsd),
    telescopedCoveragePct,
    vieleOrdersCount: inRangeVieleOrders,
    liquidsOrdersCount: liqOrderList.length,
    topSkus,
  }
}
