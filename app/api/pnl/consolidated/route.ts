/**
 * @module api/pnl/consolidated
 * @description Generates the multi-location side-by-side Profit and Loss (P&L) statement
 * for all 15 active Tacos Gavilan stores plus the consolidated chain total.
 * Replicates the exact enterprise reporting layout of Restaurant365 (R365).
 * 
 * @businessRules
 * - Work day starts at 6:00 AM PST/PDT (`America/Los_Angeles`) and ends at 5:59 AM the following day.
 * - Stores: Active stores (`is_active = true`) scoped strictly via `tvf-access-scope.ts`:
 *   * `admin` / `administrador` / `accounting` / `contador`: `'chain'` (all 15 active stores).
 *   * `supervisor`: `'zone'` (strictly their 3–4 assigned stores via `stores.supervisor_id` ∪ `users.store_scope`).
 *   * `manager` / `gerente` / `general_manager`: `'store'` (strictly their assigned store).
 * - Sales: Net sales, gross sales, discounts, and pre-aggregated daily labor are sourced from `sales_daily_cache`.
 * - Labor: Direct wages from `punches` (keyset-paginated on `toast_id` for windows `<= 65` days, fallback `$20.00/hr` CA Fast Food min wage)
 *   and `sales_daily_cache.labor_cost` (for missing punch days or multi-quarter windows `66..366` days to protect Supabase `ci_small`),
 *   plus employer payroll taxes and benefits (calibrated at 12%).
 * - Food Cost & Packaging Day-Coverage Guard: Never divides `N` cached days of `food_cost_daily_cache`
 *   by `M > N` days of `sales_daily_cache`. If cache days are missing for food or packaging, projects
 *   uncovered sales using each store's observed rate on covered days (or chain benchmark 31.5% food / 1.75% packaging
 *   when 0 days are covered) and explicitly flags `foodCostPartial`, `foodCostCoveredDays`, `totalDays`, `foodCostEstimated`,
 *   `packagingCostPartial`, `packagingCostCoveredDays`, `packagingCostEstimated`.
 * - Intercompany Elimination (Corporate / Bodega Mode — Decision #4):
 *   * In 'store' mode: Reflects store transfer pricing with commissary markup (`1.00×`).
 *   * In 'corporate' mode: Applies the real differentiated Bodega cost ratio consistent with `variance-avt` and TVF:
 *     - Meats (`meat_cost`, 8 proteins e.g. Asada `$50/$60`): `1 / 1.2` (`~0.8333×`)
 *     - Other Bodega food (`food_cost - meat_cost`): `0.90×`
 *     - External Packaging (`packaging_cost`, Viele & Sons / external direct): `1.00×` (NEVER discounted)
 * - Operating Expenses (OpEx): Monthly store expenses from `store_operating_expenses` prorated to exact calendar days.
 * - Shared Brand Expenses: Corporate overhead from `shared_brand_expenses` prorated with UTC calendar math (`T12:00:00Z`).
 * - Safe Math: All percentages are calculated relative to Net Sales with 0/0 division guards.
 * 
 * @dataFlow
 * Toast APIs / Supabase Caches ->
 *   - sales_daily_cache (Sales & aggregated daily labor)
 *   - punches (Direct labor detail for <= 65d windows, keyset paginated)
 *   - food_cost_daily_cache (Food Cost, Meat Cost & Packaging Cost with coverage guard)
 *   - store_operating_expenses (Fixed OpEx — explicit scalar columns)
 *   - shared_brand_expenses (Brand Overhead — explicit scalar columns)
 * -> Aggregated Side-by-Side Matrix -> /admin/pnl
 * 
 * @notes
 * - [2026-12-02] Hardening & Decision #4: replaced per-request `createClient()` with `supabaseAdmin` singleton,
 *   added `maxDuration = 60` and `maxDays <= 366` guard, bounded `punches` via keyset pagination (`<= 65d`) +
 *   `sales_daily_cache.labor_cost` (`> 65d`), removed `SELECT *`, normalized shared expense dates to UTC `'Z'`,
 *   added Food Cost & Packaging day-coverage guard (anti-23/30 distortion), upgraded Corporate Mode from flat `0.90×`
 *   to differentiated Bodega ratio (`1/1.2` meats / `0.90×` rest Bodega / `1.00×` external packaging), and unified
 *   RBAC with ES aliases + supervisor zone isolation via `lib/inventory/tvf-access-scope.ts`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  ALLOWED_TVF_ROLES,
  resolveFoodCostAccess,
} from '@/lib/inventory/tvf-access-scope'
import {
  diffCalendarDays,
  getBusinessDateLA,
  isInvalidFoodCostCacheRow,
  isValidIsoDate,
  resolveCachedFoodCostDollars,
  validateDateRangeWithinMaxDays,
} from '@/lib/inventory/food-cost-sales-resolver'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MAX_PNL_DAYS = 366
const MAX_PUNCHES_DETAIL_DAYS = 65
const CA_FAST_FOOD_MIN_WAGE = 20.0

/**
 * Differentiated Corporate / Bodega elimination ratios aligned 1:1 with
 * `app/api/food-cost/variance-avt/route.ts:1925` and `executive-theoretical-vs-physical.ts:1654-1658`.
 */
const MEAT_BODEGA_COST_RATIO = 1 / 1.2 // 50/60 ≈ 0.833333 (8 proteins commissary ratio)
const OTHER_BODEGA_FOOD_RATIO = 0.90   // Rest of Bodega food items
const EXTERNAL_PACKAGING_RATIO = 1.0   // External suppliers / Viele & Sons packaging (never discounted)
const EMPIRICAL_MEAT_SHARE_OF_FOOD = 0.635 // Verified live chain share (63.82% Nov 23, 62.84% Dec 1)
const FALLBACK_BLENDED_CORPORATE_FOOD_RATIO =
  EMPIRICAL_MEAT_SHARE_OF_FOOD * MEAT_BODEGA_COST_RATIO +
  (1 - EMPIRICAL_MEAT_SHARE_OF_FOOD) * OTHER_BODEGA_FOOD_RATIO // ≈ 0.857667
const BENCHMARK_FOOD_COST_PCT = 0.315
const BENCHMARK_PACKAGING_PCT = 0.0175 // 1.75% verified live across 15 stores (2026-12-01)
const MIN_VALID_PACKAGING_PCT = 0.005  // Filter out pre-rollout legacy cache rows (<0.5% of sales, e.g. $3-$17)

interface StoreSummary {
  id: string
  external_id: string
  name: string
  // Sales
  gross_sales: number
  comps_discounts: number
  net_sales: number
  sales_pct: number // 100%
  // Prime Cost (Food Cost + Direct Labor Wages — 100% parity with /ventas)
  food_cost: number
  food_cost_pct: number
  labor_wages: number
  labor_wages_pct: number
  total_prime_cost: number
  prime_cost_pct: number
  // Separate Transparent COGS & Labor Burden Lines
  packaging_cost: number
  packaging_cost_pct: number
  employee_benefits: number
  employee_benefits_pct: number
  // Gross Profit
  gross_profit: number
  gross_profit_pct: number
  // Operating Expenses
  rent: number
  cam_charges: number
  utilities: number
  repairs_maintenance: number
  supplies_misc: number
  insurance: number
  total_operating_expenses: number
  operating_expenses_pct: number
  // Store Level Net Income
  store_net_income: number
  store_net_income_pct: number
  // Corporate Overhead
  corporate_overhead: number
  corporate_overhead_pct: number
  // Final Profitability
  ebitda: number
  ebitda_pct: number
  net_profit: number
  net_profit_pct: number
  // Estimation & Coverage flags
  food_cost_estimated?: boolean
  food_cost_partial?: boolean
  food_cost_covered_days?: number
  sales_days_count?: number
  packaging_cost_estimated?: boolean
  packaging_cost_partial?: boolean
  packaging_cost_covered_days?: number
  corporate_food_ratio?: number
  labor_estimated?: boolean
}

interface ConsolidatedPnLResponse {
  period: string
  startDate: string
  endDate: string
  daysCount: number
  totalDays: number
  bodegaMode: 'store' | 'corporate'
  accessScope: 'chain' | 'zone' | 'store'
  foodCostPartial: boolean
  foodCostEstimated: boolean
  foodCostCoveredDays: number
  packagingCostPartial: boolean
  packagingCostEstimated: boolean
  packagingCostCoveredDays: number
  corporateFoodRatio: number
  stores: StoreSummary[]
  consolidated: StoreSummary
  sharedExpenses: any[]
}

function safePct(numerator: number, denominator: number): number {
  if (!denominator || denominator <= 0) return 0
  return parseFloat(((numerator / denominator) * 100).toFixed(2))
}

function round2(val: number): number {
  return parseFloat((val || 0).toFixed(2))
}

function round4(val: number): number {
  return parseFloat((val || 0).toFixed(4))
}

function computeDifferentiatedCorporateFoodCost(
  rowFood: number,
  rowMeat: number,
  fallbackMeatShare: number = EMPIRICAL_MEAT_SHARE_OF_FOOD
): number {
  if (!Number.isFinite(rowFood) || rowFood <= 0) return 0
  if (Number.isFinite(rowMeat) && rowMeat > 0) {
    const meatPart = Math.min(rowFood, rowMeat)
    const otherBodegaPart = Math.max(0, rowFood - meatPart)
    return meatPart * MEAT_BODEGA_COST_RATIO + otherBodegaPart * OTHER_BODEGA_FOOD_RATIO
  }
  const safeShare = Math.min(
    1,
    Math.max(0, Number.isFinite(fallbackMeatShare) ? fallbackMeatShare : EMPIRICAL_MEAT_SHARE_OF_FOOD)
  )
  const meatPart = rowFood * safeShare
  const otherBodegaPart = rowFood - meatPart
  return meatPart * MEAT_BODEGA_COST_RATIO + otherBodegaPart * OTHER_BODEGA_FOOD_RATIO
}

export async function GET(request: NextRequest) {
  const auth = await verifyStaffAuth(request, {
    allowedRoles: [...ALLOWED_TVF_ROLES],
  })
  if (!auth.authorized) return auth.response!

  try {
    const { searchParams } = new URL(request.url)
    const startDate = (searchParams.get('startDate') || getBusinessDateLA()).trim()
    const endDate = (searchParams.get('endDate') || startDate).trim()
    const period = searchParams.get('period') || 'custom'
    const rawMode = (searchParams.get('bodegaMode') || searchParams.get('costMode') || 'store')
      .toLowerCase()
      .trim()
    const bodegaMode = (rawMode === 'corporate' || rawMode === 'bodega' ? 'corporate' : 'store') as
      | 'store'
      | 'corporate'
    const requestedStoreParam = (searchParams.get('store_id') || searchParams.get('storeId') || '').trim()

    const rangeCheck = validateDateRangeWithinMaxDays(startDate, endDate, MAX_PNL_DAYS)
    if (!rangeCheck.ok) {
      return NextResponse.json({ error: rangeCheck.error }, { status: 400 })
    }
    const daysCount = rangeCheck.days
    const monthProportion = daysCount / 30.416 // average days per month for proration

    // 1. Unified RBAC + active stores (`is_active = true`) + supervisor zone / manager store isolation
    const accessRes = await resolveFoodCostAccess({
      supabase: supabaseAdmin,
      authUser: auth.user,
      rawStoreId: requestedStoreParam || 'all',
      allowedRoles: ALLOWED_TVF_ROLES,
      resourceLabel: 'Estado de Resultados (P&L)',
    })
    if (!accessRes.ok) {
      return NextResponse.json({ error: accessRes.error }, { status: accessRes.status })
    }

    const stores = accessRes.activeStores
    if (!stores || stores.length === 0) {
      return NextResponse.json({ error: 'No active stores found' }, { status: 404 })
    }

    const isGlobalScope = accessRes.accessScope === 'chain'
    const targetStores = (
      accessRes.resolvedStore ? [accessRes.resolvedStore] : [...accessRes.scopedStores]
    ).sort((a, b) => a.name.localeCompare(b.name))

    const scopedStoreKeys = Array.from(
      new Set(
        accessRes.scopedStores.flatMap((s) => [String(s.id), s.external_id]).filter(Boolean)
      )
    )
    const targetStoreKeys = Array.from(
      new Set(
        targetStores.flatMap((s) => [String(s.id), s.external_id]).filter(Boolean)
      )
    )
    const shouldFilterTargetStoresInDb = !isGlobalScope || targetStores.length < stores.length

    const PAGE_SIZE = 1000
    const MAX_CACHE_PAGES = 15
    const MAX_PUNCH_PAGES = 25

    // 2. Fetch sales & daily aggregated labor from sales_daily_cache (keyset paginated by id — zero OFFSET)
    const salesRows: any[] = []
    let lastSalesId: string | number | null = null
    for (let page = 0; page < MAX_CACHE_PAGES; page++) {
      let sQuery = supabaseAdmin
        .from('sales_daily_cache')
        .select('id, store_id, net_sales, gross_sales, discounts, labor_cost, business_date')
        .gte('business_date', startDate)
        .lte('business_date', endDate)
        .order('id', { ascending: true })
        .limit(PAGE_SIZE)
      if (lastSalesId !== null) {
        sQuery = sQuery.gt('id', lastSalesId)
      }
      if (!isGlobalScope && scopedStoreKeys.length > 0) {
        sQuery = sQuery.in('store_id', scopedStoreKeys)
      }
      const { data: batch, error: salesErr } = await sQuery
      if (salesErr) throw salesErr
      if (!batch || batch.length === 0) break
      salesRows.push(...batch)
      lastSalesId = batch[batch.length - 1].id
      if (batch.length < PAGE_SIZE) break
    }

    // 3. Fetch detailed labor from punches ONLY for <= 65d windows via keyset pagination on PK toast_id.
    // For longer windows (66..366d), use pre-aggregated `sales_daily_cache.labor_cost` (penny-exact parity with punches)
    // to protect Supabase `ci_small` (2 GB RAM) from scanning 90k+ rows of the 371 MB `punches` table.
    const punchRows: any[] = []
    if (daysCount <= MAX_PUNCHES_DETAIL_DAYS) {
      let lastToastId: string | null = null
      for (let page = 0; page < MAX_PUNCH_PAGES; page++) {
        let pQuery = supabaseAdmin
          .from('punches')
          .select('toast_id, store_id, regular_hours, overtime_hours, hourly_wage, business_date')
          .gte('business_date', startDate)
          .lte('business_date', endDate)
          .order('toast_id', { ascending: true })
          .limit(PAGE_SIZE)
        if (lastToastId !== null) {
          pQuery = pQuery.gt('toast_id', lastToastId)
        }
        if (shouldFilterTargetStoresInDb && targetStoreKeys.length > 0) {
          pQuery = pQuery.in('store_id', targetStoreKeys)
        }
        const { data: batch, error: punchErr } = await pQuery
        if (punchErr) throw punchErr
        if (!batch || batch.length === 0) break
        punchRows.push(...batch)
        lastToastId = String(batch[batch.length - 1].toast_id)
        if (batch.length < PAGE_SIZE) break
      }
    }

    // 4. Fetch food cost, meat cost & packaging cost from food_cost_daily_cache (keyset paginated by id)
    const foodCostRows: any[] = []
    let lastFcId: string | number | null = null
    for (let page = 0; page < MAX_CACHE_PAGES; page++) {
      let fcQuery = supabaseAdmin
        .from('food_cost_daily_cache')
        .select('id, store_id, store_name, food_cost, total_cost, packaging_cost, meat_cost, asada_cost, net_sales, business_date')
        .gte('business_date', startDate)
        .lte('business_date', endDate)
        .order('id', { ascending: true })
        .limit(PAGE_SIZE)
      if (lastFcId !== null) {
        fcQuery = fcQuery.gt('id', lastFcId)
      }
      if (shouldFilterTargetStoresInDb && targetStoreKeys.length > 0) {
        fcQuery = fcQuery.in('store_id', targetStoreKeys)
      }
      const { data: batch, error: fcErr } = await fcQuery
      if (fcErr) throw fcErr
      if (!batch || batch.length === 0) break
      foodCostRows.push(...batch)
      lastFcId = batch[batch.length - 1].id
      if (batch.length < PAGE_SIZE) break
    }

    // 5. Fetch store operating expenses (explicit scalar columns — zero SELECT *)
    let opExpQuery = supabaseAdmin
      .from('store_operating_expenses')
      .select(
        'id, store_id, store_name, month_year, rent_monthly, cam_charges, utilities_monthly, repairs_maintenance_monthly, supplies_misc_monthly, insurance_monthly'
      )
    if (shouldFilterTargetStoresInDb && targetStoreKeys.length > 0) {
      opExpQuery = opExpQuery.in('store_id', targetStoreKeys)
    }
    const { data: opExpenses, error: opErr } = await opExpQuery
    if (opErr) throw opErr

    // 6. Fetch shared brand expenses (explicit scalar columns — zero SELECT *)
    const { data: sharedExpenses, error: sharedErr } = await supabaseAdmin
      .from('shared_brand_expenses')
      .select('id, expense_name, category, amount, period_start, period_end, allocation_method, notes')
      .lte('period_start', endDate)
      .gte('period_end', startDate)
    if (sharedErr) throw sharedErr

    const normStoreName = (raw: unknown) =>
      String(raw || '').replace(/^Tacos Gavilan\s+/i, '').trim().toLowerCase()

    // Canonical lookup mapping any store token (external_id, numeric id, normalized name) -> canonical key (`external_id || String(id)`)
    const storeKeyLookup = new Map<string, string>()
    for (const s of stores) {
      const canonical = s.external_id || String(s.id)
      storeKeyLookup.set(canonical, canonical)
      storeKeyLookup.set(String(s.id), canonical)
      if (s.external_id) storeKeyLookup.set(s.external_id, canonical)
      const nk = normStoreName(s.name)
      if (nk) storeKeyLookup.set(nk, canonical)
    }
    const resolveCanonicalKey = (rawStoreId: unknown, rawStoreName?: unknown): string | null => {
      const sid = String(rawStoreId ?? '').trim()
      if (sid && storeKeyLookup.has(sid)) return storeKeyLookup.get(sid)!
      const nk = normStoreName(rawStoreName)
      if (nk && storeKeyLookup.has(nk)) return storeKeyLookup.get(nk)!
      return null
    }

    // Index sales & daily cached labor by canonical store key and business_date
    const salesMap = new Map<
      string,
      {
        net: number
        gross: number
        discounts: number
        cachedLabor: number
        byDate: Map<string, { net: number; cachedLabor: number }>
      }
    >()
    for (const r of salesRows || []) {
      const k = resolveCanonicalKey(r.store_id) || String(r.store_id || '')
      if (!k) continue
      const cur = salesMap.get(k) || {
        net: 0,
        gross: 0,
        discounts: 0,
        cachedLabor: 0,
        byDate: new Map<string, { net: number; cachedLabor: number }>(),
      }
      const net = Number(r.net_sales || 0)
      const gross = Number(r.gross_sales || 0)
      const disc = Number(r.discounts || 0)
      const cachedLabor = Number(r.labor_cost || 0)
      cur.net += net
      cur.gross += gross
      cur.discounts += disc
      cur.cachedLabor += cachedLabor
      const bDate = String(r.business_date || '').slice(0, 10)
      if (bDate) {
        const dCur = cur.byDate.get(bDate) || { net: 0, cachedLabor: 0 }
        dCur.net += net
        dCur.cachedLabor += cachedLabor
        cur.byDate.set(bDate, dCur)
      }
      salesMap.set(k, cur)
    }

    // Index punch wages by canonical store key and business_date (fallback $20.00/hr CA Fast Food min wage)
    const punchLaborByStoreDate = new Map<string, Map<string, number>>()
    for (const p of punchRows || []) {
      const k = resolveCanonicalKey(p.store_id) || String(p.store_id || '')
      if (!k) continue
      const bDate = String(p.business_date || '').slice(0, 10) || '__nodate__'
      const wage = Number(p.hourly_wage || 0) > 0 ? Number(p.hourly_wage) : CA_FAST_FOOD_MIN_WAGE
      const reg = Number(p.regular_hours || 0) * wage
      const ot = Number(p.overtime_hours || 0) * wage * 1.5
      let dateMap = punchLaborByStoreDate.get(k)
      if (!dateMap) {
        dateMap = new Map<string, number>()
        punchLaborByStoreDate.set(k, dateMap)
      }
      dateMap.set(bDate, (dateMap.get(bDate) || 0) + reg + ot)
    }

    // Index valid food_cost_daily_cache rows per canonical store key & business_date
    interface DailyFoodCacheEntry {
      foodStore: number
      meatStore: number
      pkg: number
      rowSales: number
    }
    const fcByStoreDate = new Map<string, Map<string, DailyFoodCacheEntry>>()
    for (const fc of foodCostRows || []) {
      const rowFood = resolveCachedFoodCostDollars(fc)
      const rowPkg = Math.max(0, Number(fc.packaging_cost ?? 0) || 0)
      const rowMeat = Math.max(0, Number(fc.meat_cost ?? 0) || 0)
      const rowSales = Number(fc.net_sales ?? 0) || 0
      if (isInvalidFoodCostCacheRow(rowFood, rowSales)) {
        continue
      }
      const k = resolveCanonicalKey(fc.store_id, fc.store_name)
      if (!k) continue
      const bDate = String(fc.business_date || '').slice(0, 10)
      if (!bDate) continue
      let dateMap = fcByStoreDate.get(k)
      if (!dateMap) {
        dateMap = new Map<string, DailyFoodCacheEntry>()
        fcByStoreDate.set(k, dateMap)
      }
      const prev = dateMap.get(bDate) || { foodStore: 0, meatStore: 0, pkg: 0, rowSales: 0 }
      prev.foodStore += rowFood
      prev.meatStore += rowMeat
      prev.pkg += rowPkg
      prev.rowSales = Math.max(prev.rowSales, rowSales)
      dateMap.set(bDate, prev)
    }

    const opExpMap = new Map<string, any>()
    const targetMonth = startDate.substring(0, 7)
    for (const exp of opExpenses || []) {
      const k = resolveCanonicalKey(exp.store_id, exp.store_name) || String(exp.store_id || '')
      if (!k) continue
      const existing = opExpMap.get(k)
      if (
        exp.month_year === targetMonth ||
        (exp.month_year === 'DEFAULT' && existing?.month_year !== targetMonth) ||
        !existing
      ) {
        opExpMap.set(k, exp)
      }
    }

    // Pre-calculate chain total net sales for sales-weighted overhead allocation
    let chainTotalNetSales = 0
    for (const s of stores) {
      const key = s.external_id || String(s.id)
      const sales = salesMap.get(key)?.net || 0
      chainTotalNetSales += sales
    }

    // Calculate total corporate overhead to distribute using DST-safe UTC calendar math ('T12:00:00Z')
    const corporateOverheadMap = new Map<string, number>()

    for (const sh of sharedExpenses || []) {
      const amount = Number(sh.amount || 0)
      const expStartStr = String(sh.period_start || '').slice(0, 10)
      const expEndStr = String(sh.period_end || '').slice(0, 10)
      if (!isValidIsoDate(expStartStr) || !isValidIsoDate(expEndStr) || expStartStr > expEndStr) {
        continue
      }
      const expStart = new Date(expStartStr + 'T12:00:00Z')
      const expEnd = new Date(expEndStr + 'T12:00:00Z')
      if (Number.isNaN(expStart.getTime()) || Number.isNaN(expEnd.getTime())) continue

      const maxStartStr = startDate > expStartStr ? startDate : expStartStr
      const minEndStr = endDate < expEndStr ? endDate : expEndStr
      const overlapDays = minEndStr >= maxStartStr ? diffCalendarDays(maxStartStr, minEndStr) + 1 : 0
      const expTotalDays = Math.max(1, diffCalendarDays(expStartStr, expEndStr) + 1)
      const expenseProportion = overlapDays > 0 ? overlapDays / expTotalDays : 0
      const proratedAmount = amount * expenseProportion

      for (const s of targetStores) {
        const key = s.external_id || String(s.id)
        const sales = salesMap.get(key)?.net || 0
        let storeShare = 0

        if (sh.allocation_method === 'even_split' || !isGlobalScope) {
          storeShare = proratedAmount / stores.length
        } else {
          // default to sales_weighted across all 15 active stores
          const salesRatio = chainTotalNetSales > 0 ? sales / chainTotalNetSales : 1 / stores.length
          storeShare = proratedAmount * salesRatio
        }

        corporateOverheadMap.set(key, (corporateOverheadMap.get(key) || 0) + storeShare)
      }
    }

    // Build per-store summaries
    const storeSummaries: StoreSummary[] = []
    let totalStoreRawFoodUsd = 0
    let totalStoreCorpFoodUsd = 0

    for (const s of targetStores) {
      const key = s.external_id || String(s.id)
      const sales = salesMap.get(key) || {
        net: 0,
        gross: 0,
        discounts: 0,
        cachedLabor: 0,
        byDate: new Map<string, { net: number; cachedLabor: number }>(),
      }

      // Count distinct sales days with positive net_sales
      const positiveSalesDates = new Map<string, number>()
      for (const [bDate, dVal] of sales.byDate.entries()) {
        if (dVal.net > 0) positiveSalesDates.set(bDate, dVal.net)
      }
      const salesDaysCount = positiveSalesDates.size

      // Food Cost & External Packaging Cost with Day-Coverage Guard + Differentiated Corporate Mode
      const fcDateMap = fcByStoreDate.get(key) || new Map<string, DailyFoodCacheEntry>()
      let observedMeatSum = 0
      let observedFoodOnMeatRows = 0
      for (const entry of fcDateMap.values()) {
        if (entry.meatStore > 0 && entry.foodStore > 0) {
          observedMeatSum += Math.min(entry.foodStore, entry.meatStore)
          observedFoodOnMeatRows += entry.foodStore
        }
      }
      const storeFallbackMeatShare =
        observedFoodOnMeatRows > 0
          ? observedMeatSum / observedFoodOnMeatRows
          : EMPIRICAL_MEAT_SHARE_OF_FOOD

      let fcMatchedSalesDays = 0
      let fcMatchedSalesUsd = 0
      let fcMatchedStoreUsd = 0
      let fcMatchedCorpUsd = 0
      let fcAllRowsStoreUsd = 0
      let fcAllRowsCorpUsd = 0
      let fcAllRowsSalesUsd = 0

      let pkgMatchedSalesDays = 0
      let pkgMatchedSalesUsd = 0
      let pkgMatchedUsd = 0
      let pkgAllRowsUsd = 0
      let pkgAllRowsSalesUsd = 0

      for (const [bDate, entry] of fcDateMap.entries()) {
        if (entry.foodStore > 0) {
          const corpFood = computeDifferentiatedCorporateFoodCost(
            entry.foodStore,
            entry.meatStore,
            storeFallbackMeatShare
          )
          fcAllRowsStoreUsd += entry.foodStore
          fcAllRowsCorpUsd += corpFood
          fcAllRowsSalesUsd += entry.rowSales
          if (positiveSalesDates.has(bDate)) {
            fcMatchedSalesDays += 1
            fcMatchedSalesUsd += positiveSalesDates.get(bDate)!
            fcMatchedStoreUsd += entry.foodStore
            fcMatchedCorpUsd += corpFood
          }
        }
        if (entry.pkg > 0) {
          const refSales = positiveSalesDates.get(bDate) ?? entry.rowSales
          const isValidPkgRow = refSales > 0 && entry.pkg >= refSales * MIN_VALID_PACKAGING_PCT
          if (isValidPkgRow) {
            pkgAllRowsUsd += entry.pkg
            pkgAllRowsSalesUsd += entry.rowSales
            if (positiveSalesDates.has(bDate)) {
              pkgMatchedSalesDays += 1
              pkgMatchedSalesUsd += positiveSalesDates.get(bDate)!
              pkgMatchedUsd += entry.pkg
            }
          }
        }
      }

      // Resolve Food Cost (NEVER divide N cached days by M > N sales days!)
      let rawFoodStore = 0
      let rawFoodCorp = 0
      let food_cost_estimated = false
      let food_cost_partial = false
      let food_cost_covered_days = fcMatchedSalesDays

      if (sales.net > 0) {
        if (salesDaysCount > 0 && fcMatchedSalesDays >= salesDaysCount) {
          rawFoodStore = fcMatchedStoreUsd
          rawFoodCorp = fcMatchedCorpUsd
          food_cost_covered_days = salesDaysCount
        } else if (fcMatchedSalesDays > 0 && fcMatchedSalesUsd > 0) {
          const uncoveredSales = Math.max(0, sales.net - fcMatchedSalesUsd)
          const observedStoreRate = fcMatchedStoreUsd / fcMatchedSalesUsd
          const observedCorpRate = fcMatchedCorpUsd / fcMatchedSalesUsd
          rawFoodStore = fcMatchedStoreUsd + observedStoreRate * uncoveredSales
          rawFoodCorp = fcMatchedCorpUsd + observedCorpRate * uncoveredSales
          food_cost_partial = true
          food_cost_estimated = true
        } else if (fcAllRowsStoreUsd > 0 && fcAllRowsSalesUsd > 0) {
          rawFoodStore = (fcAllRowsStoreUsd / fcAllRowsSalesUsd) * sales.net
          rawFoodCorp = (fcAllRowsCorpUsd / fcAllRowsSalesUsd) * sales.net
          food_cost_partial = true
          food_cost_estimated = true
          food_cost_covered_days = 0
        } else {
          rawFoodStore = sales.net * BENCHMARK_FOOD_COST_PCT
          rawFoodCorp = computeDifferentiatedCorporateFoodCost(rawFoodStore, 0, storeFallbackMeatShare)
          food_cost_partial = true
          food_cost_estimated = true
          food_cost_covered_days = 0
        }
      }

      totalStoreRawFoodUsd += rawFoodStore
      totalStoreCorpFoodUsd += rawFoodCorp
      const corporate_food_ratio =
        rawFoodStore > 0
          ? round4(rawFoodCorp / rawFoodStore)
          : round4(FALLBACK_BLENDED_CORPORATE_FOOD_RATIO)

      // Decision #4: Differentiated Bodega elimination in Corporate Mode (meats ~0.833x, other Bodega 0.90x); Store Mode = 1.00x
      const foodCost = bodegaMode === 'corporate' ? rawFoodCorp : rawFoodStore

      // Resolve External Packaging Cost (NEVER leave silently at $0 when cache days are missing, and NEVER discount in Corporate Mode!)
      let packagingCost = 0
      let packaging_cost_estimated = false
      let packaging_cost_partial = false
      let packaging_cost_covered_days = pkgMatchedSalesDays

      if (sales.net > 0) {
        if (salesDaysCount > 0 && pkgMatchedSalesDays >= salesDaysCount) {
          packagingCost = pkgMatchedUsd * EXTERNAL_PACKAGING_RATIO
          packaging_cost_covered_days = salesDaysCount
        } else if (pkgMatchedSalesDays > 0 && pkgMatchedSalesUsd > 0) {
          const uncoveredPkgSales = Math.max(0, sales.net - pkgMatchedSalesUsd)
          const observedPkgRate = pkgMatchedUsd / pkgMatchedSalesUsd
          packagingCost = (pkgMatchedUsd + observedPkgRate * uncoveredPkgSales) * EXTERNAL_PACKAGING_RATIO
          packaging_cost_partial = true
          packaging_cost_estimated = true
        } else if (pkgAllRowsUsd > 0 && pkgAllRowsSalesUsd > 0) {
          packagingCost = (pkgAllRowsUsd / pkgAllRowsSalesUsd) * sales.net * EXTERNAL_PACKAGING_RATIO
          packaging_cost_partial = true
          packaging_cost_estimated = true
          packaging_cost_covered_days = 0
        } else {
          packagingCost = sales.net * BENCHMARK_PACKAGING_PCT * EXTERNAL_PACKAGING_RATIO
          packaging_cost_partial = true
          packaging_cost_estimated = true
          packaging_cost_covered_days = 0
        }
      }

      // Direct Labor Wages: prefer exact punches for <=65d windows (with per-day cached fallback), or sales_daily_cache.labor_cost for >65d
      let labor_estimated = false
      let laborWages = 0
      const storePunchDates = punchLaborByStoreDate.get(key)
      if (daysCount <= MAX_PUNCHES_DETAIL_DAYS && storePunchDates && storePunchDates.size > 0) {
        const coveredPunchDates = new Set<string>()
        for (const [bDate, pWage] of storePunchDates.entries()) {
          laborWages += pWage
          if (pWage > 0) coveredPunchDates.add(bDate)
        }
        // Fill any sales day where punches weren't synced yet using sales_daily_cache.labor_cost
        for (const [bDate, dVal] of sales.byDate.entries()) {
          if (!coveredPunchDates.has(bDate) && dVal.cachedLabor > 0) {
            laborWages += dVal.cachedLabor
          }
        }
      } else if (sales.cachedLabor > 0) {
        laborWages = sales.cachedLabor
      }

      if (laborWages === 0 && sales.net > 0) {
        laborWages = sales.net * 0.26
        labor_estimated = true
      }
      const employeeBenefits = laborWages * 0.12 // 12% est. for FICA, payroll taxes, workers comp (shown separately below Prime Cost)
      // Prime Cost = Food Cost + Direct Labor Wages (100% parity with /ventas — NO hidden 12% inside Prime Cost!)
      const totalPrimeCost = foodCost + laborWages
      const grossProfit = sales.net - totalPrimeCost - packagingCost - employeeBenefits

      // Operating expenses prorated
      const exp = opExpMap.get(key)
      const isLarge = ['Lynwood', 'Huntington Park', 'South Gate', 'West Covina', 'Downey'].includes(s.name)
      const isMedium = ['Bell', 'La Puente', 'Norwalk', 'Rialto', 'Santa Ana'].includes(s.name)

      const monthlyRent = exp?.rent_monthly ?? (isLarge ? 12500 : isMedium ? 10000 : 8500)
      const monthlyCam = exp?.cam_charges ?? (isLarge ? 950 : isMedium ? 750 : 550)
      const monthlyUtilities = exp?.utilities_monthly ?? (isLarge ? 6200 : isMedium ? 5200 : 4400)
      const monthlyRM = exp?.repairs_maintenance_monthly ?? (isLarge ? 2200 : isMedium ? 1800 : 1400)
      const monthlySupplies = exp?.supplies_misc_monthly ?? (isLarge ? 1800 : isMedium ? 1500 : 1200)
      const monthlyInsurance = exp?.insurance_monthly ?? (isLarge ? 850 : isMedium ? 750 : 650)

      const rent = round2(monthlyRent * monthProportion)
      const cam = round2(monthlyCam * monthProportion)
      const utilities = round2(monthlyUtilities * monthProportion)
      const repairs = round2(monthlyRM * monthProportion)
      const supplies = round2(monthlySupplies * monthProportion)
      const insurance = round2(monthlyInsurance * monthProportion)

      const totalOpEx = round2(rent + cam + utilities + repairs + supplies + insurance)
      const storeNetIncome = round2(grossProfit - totalOpEx)

      // Retrieve calculated corporate overhead for this store
      const corporateOverhead = round2(corporateOverheadMap.get(key) || 0)

      const ebitda = round2(storeNetIncome - corporateOverhead)
      // Estimated depreciation and interest (~1.5% of sales)
      const depreciationInterest = round2(sales.net * 0.015)
      const netProfit = round2(ebitda - depreciationInterest)

      storeSummaries.push({
        id: String(s.id),
        external_id: s.external_id,
        name: s.name,
        gross_sales: round2(sales.gross || (sales.net + sales.discounts)),
        comps_discounts: round2(sales.discounts),
        net_sales: round2(sales.net),
        sales_pct: 100.0,
        food_cost: round2(foodCost),
        food_cost_pct: safePct(foodCost, sales.net),
        labor_wages: round2(laborWages),
        labor_wages_pct: safePct(laborWages, sales.net),
        total_prime_cost: round2(totalPrimeCost),
        prime_cost_pct: safePct(totalPrimeCost, sales.net),
        packaging_cost: round2(packagingCost),
        packaging_cost_pct: safePct(packagingCost, sales.net),
        employee_benefits: round2(employeeBenefits),
        employee_benefits_pct: safePct(employeeBenefits, sales.net),
        gross_profit: round2(grossProfit),
        gross_profit_pct: safePct(grossProfit, sales.net),
        rent,
        cam_charges: cam,
        utilities,
        repairs_maintenance: repairs,
        supplies_misc: supplies,
        insurance,
        total_operating_expenses: totalOpEx,
        operating_expenses_pct: safePct(totalOpEx, sales.net),
        store_net_income: storeNetIncome,
        store_net_income_pct: safePct(storeNetIncome, sales.net),
        corporate_overhead: corporateOverhead,
        corporate_overhead_pct: safePct(corporateOverhead, sales.net),
        ebitda,
        ebitda_pct: safePct(ebitda, sales.net),
        net_profit: netProfit,
        net_profit_pct: safePct(netProfit, sales.net),
        food_cost_estimated,
        food_cost_partial,
        food_cost_covered_days,
        sales_days_count: salesDaysCount,
        packaging_cost_estimated,
        packaging_cost_partial,
        packaging_cost_covered_days,
        corporate_food_ratio,
        labor_estimated,
      })
    }

    const storesWithSales = storeSummaries.filter((s) => s.net_sales > 0)
    const totalDays =
      storesWithSales.length > 0
        ? Math.max(...storesWithSales.map((s) => s.sales_days_count ?? 0))
        : daysCount
    const foodCostCoveredDays =
      storesWithSales.length > 0
        ? Math.min(...storesWithSales.map((s) => s.food_cost_covered_days ?? 0))
        : 0
    const packagingCostCoveredDays =
      storesWithSales.length > 0
        ? Math.min(...storesWithSales.map((s) => s.packaging_cost_covered_days ?? 0))
        : 0
    const foodCostPartial = storeSummaries.some((s) => s.food_cost_partial)
    const foodCostEstimated = storeSummaries.some((s) => s.food_cost_estimated)
    const packagingCostPartial = storeSummaries.some((s) => s.packaging_cost_partial)
    const packagingCostEstimated = storeSummaries.some((s) => s.packaging_cost_estimated)
    const corporateFoodRatio =
      totalStoreRawFoodUsd > 0
        ? round4(totalStoreCorpFoodUsd / totalStoreRawFoodUsd)
        : round4(FALLBACK_BLENDED_CORPORATE_FOOD_RATIO)

    // Calculate Consolidated Total across scoped stores
    const consolidated: StoreSummary = {
      id: 'consolidated',
      external_id: 'consolidated',
      name: 'Total Consolidado',
      gross_sales: round2(storeSummaries.reduce((sum, s) => sum + s.gross_sales, 0)),
      comps_discounts: round2(storeSummaries.reduce((sum, s) => sum + s.comps_discounts, 0)),
      net_sales: round2(storeSummaries.reduce((sum, s) => sum + s.net_sales, 0)),
      sales_pct: 100.0,
      food_cost: round2(storeSummaries.reduce((sum, s) => sum + s.food_cost, 0)),
      food_cost_pct: 0,
      labor_wages: round2(storeSummaries.reduce((sum, s) => sum + s.labor_wages, 0)),
      labor_wages_pct: 0,
      total_prime_cost: round2(storeSummaries.reduce((sum, s) => sum + s.total_prime_cost, 0)),
      prime_cost_pct: 0,
      packaging_cost: round2(storeSummaries.reduce((sum, s) => sum + s.packaging_cost, 0)),
      packaging_cost_pct: 0,
      employee_benefits: round2(storeSummaries.reduce((sum, s) => sum + s.employee_benefits, 0)),
      employee_benefits_pct: 0,
      gross_profit: round2(storeSummaries.reduce((sum, s) => sum + s.gross_profit, 0)),
      gross_profit_pct: 0,
      rent: round2(storeSummaries.reduce((sum, s) => sum + s.rent, 0)),
      cam_charges: round2(storeSummaries.reduce((sum, s) => sum + s.cam_charges, 0)),
      utilities: round2(storeSummaries.reduce((sum, s) => sum + s.utilities, 0)),
      repairs_maintenance: round2(storeSummaries.reduce((sum, s) => sum + s.repairs_maintenance, 0)),
      supplies_misc: round2(storeSummaries.reduce((sum, s) => sum + s.supplies_misc, 0)),
      insurance: round2(storeSummaries.reduce((sum, s) => sum + s.insurance, 0)),
      total_operating_expenses: round2(storeSummaries.reduce((sum, s) => sum + s.total_operating_expenses, 0)),
      operating_expenses_pct: 0,
      store_net_income: round2(storeSummaries.reduce((sum, s) => sum + s.store_net_income, 0)),
      store_net_income_pct: 0,
      corporate_overhead: round2(storeSummaries.reduce((sum, s) => sum + s.corporate_overhead, 0)),
      corporate_overhead_pct: 0,
      ebitda: round2(storeSummaries.reduce((sum, s) => sum + s.ebitda, 0)),
      ebitda_pct: 0,
      net_profit: round2(storeSummaries.reduce((sum, s) => sum + s.net_profit, 0)),
      net_profit_pct: 0,
      food_cost_estimated: foodCostEstimated,
      food_cost_partial: foodCostPartial,
      food_cost_covered_days: foodCostCoveredDays,
      sales_days_count: totalDays,
      packaging_cost_estimated: packagingCostEstimated,
      packaging_cost_partial: packagingCostPartial,
      packaging_cost_covered_days: packagingCostCoveredDays,
      corporate_food_ratio: corporateFoodRatio,
      labor_estimated: storeSummaries.some((s) => s.labor_estimated),
    }

    // Compute consolidated percentages
    consolidated.food_cost_pct = safePct(consolidated.food_cost, consolidated.net_sales)
    consolidated.labor_wages_pct = safePct(consolidated.labor_wages, consolidated.net_sales)
    consolidated.prime_cost_pct = safePct(consolidated.total_prime_cost, consolidated.net_sales)
    consolidated.packaging_cost_pct = safePct(consolidated.packaging_cost, consolidated.net_sales)
    consolidated.employee_benefits_pct = safePct(consolidated.employee_benefits, consolidated.net_sales)
    consolidated.gross_profit_pct = safePct(consolidated.gross_profit, consolidated.net_sales)
    consolidated.operating_expenses_pct = safePct(consolidated.total_operating_expenses, consolidated.net_sales)
    consolidated.store_net_income_pct = safePct(consolidated.store_net_income, consolidated.net_sales)
    consolidated.corporate_overhead_pct = safePct(consolidated.corporate_overhead, consolidated.net_sales)
    consolidated.ebitda_pct = safePct(consolidated.ebitda, consolidated.net_sales)
    consolidated.net_profit_pct = safePct(consolidated.net_profit, consolidated.net_sales)

    const responsePayload: ConsolidatedPnLResponse = {
      period,
      startDate,
      endDate,
      daysCount,
      totalDays,
      bodegaMode,
      accessScope: accessRes.accessScope,
      foodCostPartial,
      foodCostEstimated,
      foodCostCoveredDays,
      packagingCostPartial,
      packagingCostEstimated,
      packagingCostCoveredDays,
      corporateFoodRatio,
      stores: storeSummaries,
      consolidated,
      sharedExpenses: isGlobalScope ? (sharedExpenses || []) : [],
    }

    return NextResponse.json(responsePayload)
  } catch (err: any) {
    console.error('Error in /api/pnl/consolidated:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
