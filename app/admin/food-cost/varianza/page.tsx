/**
 * @module admin/food-cost/varianza/page
 * @description Centro ejecutivo de Varianza Real vs. Teórica (Actual vs. Theoretical / AvT),
 * ordenando los insumos por pérdida económica real medida en dólares (`$ Loss`) con protagonismo #1 en Carne Asada.
 *
 * @businessRules
 * - Inicializa en fecha laboral oficial de `America/Los_Angeles` (regla 06:00 AM) con ventana predeterminada de **7 días cerrados**
 *   y selector rápido `1D / 7D / 14D / 30D` para cancelar el ruido diario de bolsas abiertas (WIP) en cámara fría.
 * - Consumo Real: Balance telescópico `Inicial(t0) + Llegadas[t0, t1) - Final(t1)` exclusivamente con conteos físicos humanos.
 * - Consumo Teórico: Tickets reales de Toast POS (`meat_consumption_history` en lbs crudas para las 8 carnes; `inventory_usage_log` en unidades de compra).
 * - Renderiza de forma honesta y diferenciada las filas `'unmeasured'` (sin conteo físico completo) sin barras rojas falsas de `0%` ni `$0.00` engañosos.
 *
 * @dataFlow
 * - `GET /api/stores` + `GET /api/food-cost/variance-avt?storeId=...&startDate=...&endDate=...&category=...`
 *
 * @notes
 * - [2026-12-02] Envuelto en `<ProtectedRoute allowedRoles>` + `<Suspense>` con aislamiento de tiendas por rol/zona (`tvf-access-scope`); reemplazados `<input type="date">` por `UsDateInput` (`MM/DD/YYYY`); actualizado Puente COGS Viele con 8 SKUs duales (`Empaque Cliente Total = Directo + 8 SKUs Duales`), deltas y tabla `topSkus`; añadido toggle Precio Tienda / Costo Bodega en Puente QBO; eliminados precios Asada hardcodeados, refetch por idioma (`tRef`) y agregada vista móvil nativa en tarjetas (`md:hidden`).
 * - [2026-11-23] Agregado Spotlight Banner de Carne Asada (`$60/bolsa 10 lb = $6/lb` Tienda, `$50/bolsa = $5/lb` Bodega),
 *   selector `1D/7D/14D/30D`, categoría `Packaging`, manejo explícito de `'unmeasured'` y protección CSV con `escapeCsvCell`.
 * - [2026-11-28] Agregada categoría `Salsabar` (Aguas Frescas, Salsabar y Granel evaluados con `Ritmo Histórico` causal),
 *   tarjeta bilingüe de 4 pasos **Puente Food Cost Real (POS vs. Facturado Bodega QBO)** excluyendo COGS/empaques Viele,
 *   y columna `Measurement Mode` en el exportador CSV.
 */

'use client'

import React, { Suspense, useState, useEffect, useMemo, useRef, useCallback } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import {
  Scale,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  Info,
  Store,
  Download,
  Flame,
  ArrowRight,
  Clock,
  ChevronDown,
  ChevronUp,
} from 'lucide-react'
import FoodCostNavigationTabs from '@/components/food-cost/FoodCostNavigationTabs'
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import SurpriseLoader from '@/components/SurpriseLoader'
import UsDateInput from '@/components/ui/UsDateInput'
import { useLanguage } from '@/lib/i18n'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import { CALIBRATED_PROTEIN_SPECS } from '@/lib/inventory/scoop-weights'
import type { CogsReconciliationBridge } from '@/lib/inventory/cogs-reconciliation-bridge'
import {
  ALLOWED_FOOD_COST_ROLES,
  buildTvfStoreLookupMap,
  lookupStoreIdInDirectory,
  resolveTvfUserStoreAccess,
  type TvfAccessScope,
  type TvfDirectoryStoreRow,
} from '@/lib/inventory/tvf-access-scope'
import {
  addDaysIso,
  escapeCsvCell,
  FOOD_COST_MAX_RANGE_ALL_STORES_DAYS,
  FOOD_COST_MAX_RANGE_SINGLE_STORE_DAYS,
  formatSignedUSD,
  getBusinessDateLA,
  isValidIsoDate,
  validateDateRangeWithinMaxDays,
} from '@/lib/inventory/food-cost-sales-resolver'

const VARIANZA_ALLOWED_PAGE_ROLES = [...ALLOWED_FOOD_COST_ROLES]

function buildAuthHeaders(): Record<string, string> {
  if (typeof window === 'undefined') return {}
  const token = window.localStorage.getItem('teg_token')
  return token ? { Authorization: `Bearer ${token}` } : {}
}

type SpanPreset = '1d' | '7d' | '14d' | '30d' | 'custom'

interface QboFoodCostBridge {
  netSalesUsd: number
  theoreticalPosFoodUsd: number
  theoreticalPosFoodPct: number
  salsabarBulkBaselineUsd: number
  salsabarBulkBaselinePct: number
  salsabarIncrementalUsd?: number
  salsabarIncrementalPct?: number
  measuredPhysicalFoodStoreUsd: number
  measuredPhysicalFoodBodegaUsd: number
  measuredPhysicalFoodPct: number
  measuredVarianceGrossLossStoreUsd: number
  measuredVarianceNetStoreUsd: number
  measuredVarianceNetBodegaUsd: number
  measuredVarianceNetPct: number
  bodegaFoodBilledStoreUsd: number
  bodegaFoodBilledCostUsd: number
  bodegaFoodBilledPct: number
  bodegaFoodBilledCostPct: number
  coolerInventoryDeltaStoreUsd: number
  impliedConsumedFromBodegaUsd: number
  impliedConsumedFromBodegaPct: number
  dailyOrdersCount: number
  qbInvoicedDailyOrdersCount: number
  qbInvoicedPct: number
  foodLiquidsOrdersCount: number
  measuredFoodItemsCount: number
  meatsMeasuredCount: number
  posFoodMeasuredCount: number
  salsabarMeasuredCount: number
}

interface AvTItem {
  id: string
  name: string
  category: 'Meat' | 'Salsabar' | 'Dairy' | 'Produce' | 'Grocery' | 'Packaging'
  measurement_mode?: 'pos_recipe' | 'salsabar_benchmark'
  unit_measure: string
  unit_cost: number
  bodega_unit_cost?: number
  actual_qty: number
  theoretical_qty: number
  variance_qty: number
  variance_pct?: number
  waste_qty: number
  unexplained_variance: number
  efficiency_pct: number
  actual_dollar: number
  theoretical_dollar: number
  dollar_loss: number
  bodega_dollar_loss?: number
  status: 'critical' | 'warning' | 'normal' | 'efficient' | 'unmeasured'
  dataSource?: 'real' | 'unmeasured'
  hasRealInventoryData?: boolean
  is_meat?: boolean
  meat_key?: string
  bag_weight_lbs?: number
  bag_cost?: number
  actual_bags?: number
  theoretical_bags?: number
  variance_bags?: number
  variance_lbs?: number
  excess_tacos_equiv?: number
  yield_pct?: number
  span_days?: number
  measured_stores_count?: number
  wip_cooler_note?: boolean
  opening_count_units?: number
  arrived_units?: number
  ending_count_units?: number
  closing_sobrante_cooked_lbs?: number | null
  closing_sobrante_date?: string | null
}

interface AvTResponse {
  storeId: string
  startDate: string
  endDate: string
  todayBusinessDateLA?: string
  totalNetSales: number
  totalTheoreticalDollar: number
  allItemsTheoreticalDollar?: number
  totalActualDollar: number
  totalDollarLoss: number
  totalBodegaDollarLoss?: number
  netDollarVariance?: number
  overallEfficiencyPct: number
  itemsCount: number
  measuredItemsCount?: number
  unmeasuredItemsCount?: number
  asadaSpotlight?: AvTItem | null
  qboFoodCostBridge?: QboFoodCostBridge | null
  cogsBridge?: CogsReconciliationBridge | null
  items: AvTItem[]
  dataQuality?: 'real' | 'mixed' | 'unmeasured'
  message?: string
}

function getPresetDates(preset: Exclude<SpanPreset, 'custom'>): { start: string; end: string } {
  const todayLA = getBusinessDateLA()
  const yesterdayLA = addDaysIso(todayLA, -1)
  if (preset === '1d') {
    return { start: yesterdayLA, end: yesterdayLA }
  }
  if (preset === '14d') {
    return { start: addDaysIso(yesterdayLA, -13), end: yesterdayLA }
  }
  if (preset === '30d') {
    return { start: addDaysIso(yesterdayLA, -29), end: yesterdayLA }
  }
  return { start: addDaysIso(yesterdayLA, -6), end: yesterdayLA }
}

function AvTVariancePageContent() {
  const { t, language } = useLanguage()
  const tRef = useRef(t)
  tRef.current = t
  const isEn = language === 'en'
  const searchParams = useSearchParams()
  const { user: authUser, loading: authLoading } = useAuth()

  const [storeId, setStoreId] = useState<string>('all')
  const [stores, setStores] = useState<{ id: string; name: string; code?: string; external_id: string; supervisor_id?: number | null }[]>([])
  const [accessScope, setAccessScope] = useState<TvfAccessScope>('chain')
  const [scopeReady, setScopeReady] = useState<boolean>(false)
  const [categoryFilter, setCategoryFilter] = useState<string>('all')
  const [spanPreset, setSpanPreset] = useState<SpanPreset>('7d')
  const [qboCostMode, setQboCostMode] = useState<'store' | 'bodega'>('store')
  const [showTopSkus, setShowTopSkus] = useState<boolean>(false)

  const [startDate, setStartDate] = useState<string>(() => {
    const qS = (searchParams.get('startDate') || '').trim()
    const qE = (searchParams.get('endDate') || '').trim()
    if (qS && isValidIsoDate(qS) && qE && isValidIsoDate(qE) && qS <= qE) return qS
    return getPresetDates('7d').start
  })
  const [endDate, setEndDate] = useState<string>(() => {
    const qS = (searchParams.get('startDate') || '').trim()
    const qE = (searchParams.get('endDate') || '').trim()
    if (qS && isValidIsoDate(qS) && qE && isValidIsoDate(qE) && qS <= qE) return qE
    return getPresetDates('7d').end
  })
  const [draftStartDate, setDraftStartDate] = useState<string>(() => startDate)
  const [draftEndDate, setDraftEndDate] = useState<string>(() => endDate)

  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<AvTResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const scopeInitRef = useRef<boolean>(false)
  const maxAllowedDays = storeId === 'all' ? FOOD_COST_MAX_RANGE_ALL_STORES_DAYS : FOOD_COST_MAX_RANGE_SINGLE_STORE_DAYS

  useEffect(() => {
    if (authLoading || scopeInitRef.current) return
    scopeInitRef.current = true
    const controller = new AbortController()
    fetch('/api/stores', {
      credentials: 'include',
      headers: buildAuthHeaders(),
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : []))
      .then((json) => {
        if (controller.signal.aborted) return
        if (Array.isArray(json)) {
          const activeDirRows: TvfDirectoryStoreRow[] = json
            .filter((s: any) => Boolean(s?.external_id))
            .map((s: any) => ({
              id: Number(s.id),
              name: String(s.name || ''),
              code: String(s.code || ''),
              external_id: String(s.external_id || ''),
              supervisor_id:
                s.supervisor_id !== null && s.supervisor_id !== undefined && Number.isFinite(Number(s.supervisor_id))
                  ? Number(s.supervisor_id)
                  : null,
            }))
          const access = resolveTvfUserStoreAccess({ user: authUser, activeStores: activeDirRows })
          const resolvedScope: TvfAccessScope = access.authorized ? access.accessScope : 'chain'
          setAccessScope(resolvedScope)

          const allowedSet = access.authorized && access.allowedStoreIds ? new Set(access.allowedStoreIds) : null
          const filteredRaw = allowedSet ? json.filter((s: any) => allowedSet.has(Number(s.id))) : json
          const normalizedStores = sortStoresAlphabetically(
            filteredRaw.map((s: any) => ({
              ...s,
              id: String(s.id),
              name: formatStoreDisplayName({ id: s.id, name: s.name }) || s.name,
            })),
            (s) => s.name
          )
          setStores(normalizedStores)

          const urlStoreRaw = (searchParams.get('storeId') || searchParams.get('store_id') || searchParams.get('store') || '').trim()
          if (resolvedScope === 'store' && normalizedStores.length > 0) {
            setStoreId(normalizedStores[0].external_id || String(normalizedStores[0].id))
          } else if (urlStoreRaw && urlStoreRaw.toLowerCase() !== 'all') {
            const visibleDir = normalizedStores.map((s: any) => ({
              id: Number(s.id),
              name: String(s.name || ''),
              code: String(s.code || ''),
              external_id: String(s.external_id || ''),
              supervisor_id: s.supervisor_id ?? null,
            }))
            const matchedId = lookupStoreIdInDirectory(urlStoreRaw, buildTvfStoreLookupMap(visibleDir))
            const matched = matchedId ? normalizedStores.find((s: any) => Number(s.id) === matchedId) : null
            setStoreId(matched ? matched.external_id || String(matched.id) : 'all')
          } else {
            setStoreId('all')
          }
        }
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') console.error('Failed to load stores:', err)
      })
      .finally(() => {
        if (!controller.signal.aborted) setScopeReady(true)
      })
    return () => controller.abort()
  }, [authLoading, authUser, searchParams])

  const applyPreset = (preset: Exclude<SpanPreset, 'custom'>) => {
    const range = getPresetDates(preset)
    setSpanPreset(preset)
    setStartDate(range.start)
    setEndDate(range.end)
    setDraftStartDate(range.start)
    setDraftEndDate(range.end)
    setError(null)
  }

  const handleApplyDraftDates = () => {
    const check = validateDateRangeWithinMaxDays(draftStartDate, draftEndDate, maxAllowedDays)
    if (!check.ok) {
      setError(t('food_cost.max_range_exceeded', { max: maxAllowedDays }))
      return
    }
    setError(null)
    setSpanPreset('custom')
    setStartDate(draftStartDate)
    setEndDate(draftEndDate)
  }

  const fetchData = useCallback(async () => {
    if (!scopeReady) return
    const check = validateDateRangeWithinMaxDays(startDate, endDate, maxAllowedDays)
    if (!check.ok) {
      setError(tRef.current('food_cost.max_range_exceeded', { max: maxAllowedDays }))
      setLoading(false)
      return
    }
    if (abortRef.current) abortRef.current.abort()
    const controller = new AbortController()
    abortRef.current = controller

    try {
      setLoading(true)
      setError(null)
      // Always request `category=all` so clicking category pills filters instantaneously client-side with ZERO extra backend queries.
      const params = new URLSearchParams({
        storeId,
        startDate,
        endDate,
        category: 'all',
      })
      const res = await fetch(`/api/food-cost/variance-avt?${params.toString()}`, {
        credentials: 'include',
        headers: buildAuthHeaders(),
        signal: controller.signal,
      })
      const rawText = await res.text()
      let json: any = null
      try {
        json = rawText ? JSON.parse(rawText) : null
      } catch {
        json = null
      }
      if (!res.ok) throw new Error(json?.error || `Error ${res.status}: ${res.statusText}`)
      setData(json)
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      console.error('Failed to load AvT:', err)
      setError(err.message || tRef.current('food_cost.load_error'))
    } finally {
      if (abortRef.current === controller) {
        setLoading(false)
      }
    }
  }, [scopeReady, storeId, startDate, endDate, maxAllowedDays])

  useEffect(() => {
    fetchData()
    return () => {
      if (abortRef.current) abortRef.current.abort()
    }
  }, [fetchData])

  // Client-side category filter & KPI recalculation (exact parity with backend, zero extra DB/PMIX queries)
  const scopedView = useMemo(() => {
    if (!data) return null
    const visibleItems = categoryFilter === 'all'
      ? data.items
      : data.items.filter((i) => i.category === categoryFilter)

    if (categoryFilter === 'all') {
      return {
        items: visibleItems,
        itemsCount: data.itemsCount,
        measuredItemsCount: data.measuredItemsCount ?? visibleItems.filter((i) => i.hasRealInventoryData).length,
        totalTheoreticalDollar: data.totalTheoreticalDollar,
        totalActualDollar: data.totalActualDollar,
        totalDollarLoss: data.totalDollarLoss,
        totalBodegaDollarLoss: data.totalBodegaDollarLoss ?? 0,
        overallEfficiencyPct: data.overallEfficiencyPct,
      }
    }

    let measuredCount = 0
    let totalTheo = 0
    let totalActl = 0
    let totalLoss = 0
    let totalBodegaLoss = 0
    for (const item of visibleItems) {
      if (item.hasRealInventoryData) {
        measuredCount++
        totalTheo += Number(item.theoretical_dollar) || 0
        totalActl += Number(item.actual_dollar) || 0
        if ((Number(item.dollar_loss) || 0) > 0) totalLoss += Number(item.dollar_loss) || 0
        if ((Number(item.bodega_dollar_loss) || 0) > 0) totalBodegaLoss += Number(item.bodega_dollar_loss) || 0
      }
    }
    const eff = totalActl > 0 ? Math.round((totalTheo / totalActl) * 10000) / 100 : 0
    return {
      items: visibleItems,
      itemsCount: visibleItems.length,
      measuredItemsCount: measuredCount,
      totalTheoreticalDollar: Math.round(totalTheo * 100) / 100,
      totalActualDollar: Math.round(totalActl * 100) / 100,
      totalDollarLoss: Math.round(totalLoss * 100) / 100,
      totalBodegaDollarLoss: Math.round(totalBodegaLoss * 100) / 100,
      overallEfficiencyPct: eff,
    }
  }, [data, categoryFilter])

  const handleExportCSV = () => {
    if (!scopedView || !scopedView.items) return
    const headers = [
      isEn ? 'Ingredient' : 'Ingrediente',
      isEn ? 'Category' : 'Categoría',
      isEn ? 'Measurement Mode' : 'Método',
      isEn ? 'Unit' : 'Unidad',
      isEn ? 'Store Unit Cost (USD)' : 'Costo Unit. Tienda (USD)',
      isEn ? 'Bodega Unit Cost (USD)' : 'Costo Unit. Bodega (USD)',
      isEn ? 'Theoretical POS Usage' : 'Consumo Teórico POS',
      isEn ? 'Actual Physical Usage' : 'Consumo Real Físico',
      isEn ? 'Variance' : 'Varianza',
      isEn ? 'Variance Bags (Meats)' : 'Varianza Bolsas (Carnes)',
      isEn ? 'Efficiency %' : 'Eficiencia %',
      isEn ? 'Store $ Loss (USD)' : 'Pérdida Tienda $ (USD)',
      isEn ? 'Bodega $ Loss (USD)' : 'Pérdida Bodega $ (USD)',
      isEn ? 'Status' : 'Estado',
    ]
    const rows = scopedView.items.map((i) => [
      escapeCsvCell(i.name),
      escapeCsvCell(i.category),
      escapeCsvCell(
        i.measurement_mode === 'salsabar_benchmark'
          ? isEn
            ? 'Historical Baseline'
            : 'Ritmo Histórico'
          : isEn
            ? 'POS Recipe'
            : 'Receta POS'
      ),
      escapeCsvCell(i.unit_measure),
      escapeCsvCell(i.unit_cost.toFixed(2)),
      escapeCsvCell((i.bodega_unit_cost ?? i.unit_cost).toFixed(2)),
      escapeCsvCell(i.theoretical_qty),
      escapeCsvCell(i.hasRealInventoryData ? i.actual_qty : 'UNMEASURED'),
      escapeCsvCell(i.hasRealInventoryData ? i.variance_qty : 'UNMEASURED'),
      escapeCsvCell(i.is_meat && i.hasRealInventoryData ? i.variance_bags ?? 0 : ''),
      escapeCsvCell(i.hasRealInventoryData ? `${i.efficiency_pct}%` : 'UNMEASURED'),
      escapeCsvCell(i.hasRealInventoryData ? i.dollar_loss.toFixed(2) : '0.00'),
      escapeCsvCell(i.hasRealInventoryData ? (i.bodega_dollar_loss ?? 0).toFixed(2) : '0.00'),
      escapeCsvCell(i.status),
    ])

    const csvBody = [headers.map(escapeCsvCell).join(','), ...rows.map((r) => r.join(','))].join('\n')
    const blob = new Blob(['\uFEFF' + csvBody], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `AvT_Varianza_Tacos_Gavilan_${startDate}_${endDate}.csv`
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
  }

  const asada = data?.asadaSpotlight || null
  const hasShortSpanMeat = Boolean(data?.items?.some((i) => i.wip_cooler_note && i.hasRealInventoryData))

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 p-4 md:p-8 transition-colors">
      <FoodCostNavigationTabs preserveParams={{ startDate, endDate, storeId }} />

      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-6 border-b border-slate-200 dark:border-slate-800 pb-5">
        <div>
          <div className="flex items-center gap-2">
            <span className="p-2 bg-amber-500/10 text-amber-600 dark:text-amber-400 rounded-lg border border-amber-500/20">
              <Scale className="w-6 h-6" />
            </span>
            <div>
              <h1 className="text-2xl md:text-3xl font-black tracking-tight text-slate-900 dark:text-white flex flex-wrap items-center gap-2">
                {t('avt.title') || (isEn ? 'Actual vs. Theoretical Variance (AvT)' : 'Varianza Real vs. Teórica (AvT)')}
                <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300 border border-red-300 dark:border-red-800">
                  {isEn ? 'True Mass-Balance' : 'Balance de Masas Real'}
                </span>
              </h1>
              <p className="text-xs md:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                {t('avt.subtitle') ||
                  (isEn
                    ? 'Portion & shrinkage audit comparing Toast POS tickets vs human physical inventory counts'
                    : 'Auditoría de porcionamiento y mermas cruzando tickets reales de Toast POS contra conteos físicos humanos')}
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={fetchData}
            disabled={loading}
            className="flex items-center gap-1.5 px-3 py-2 text-xs font-bold rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 shadow-sm cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{t('avt.refresh') || (isEn ? 'Refresh' : 'Actualizar')}</span>
          </button>
          <button
            onClick={handleExportCSV}
            disabled={!scopedView || scopedView.items.length === 0}
            className="flex items-center gap-1.5 px-3 py-2 text-xs font-bold rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 shadow-sm disabled:opacity-50 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-blue-600" />
            <span>{t('avt.export_csv') || (isEn ? 'Export CSV' : 'Exportar CSV')}</span>
          </button>
        </div>
      </div>

      {/* Filter Controls Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 mb-6 shadow-sm flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          {/* Store Selector (strictly filtered by role/zone) */}
          <div className="flex items-center gap-1.5">
            <Store className="w-4 h-4 text-slate-400" />
            <select
              value={storeId}
              disabled={accessScope === 'store'}
              title={accessScope === 'store' ? t('food_cost.single_store_locked') : undefined}
              onChange={(e) => {
                const nextStore = e.target.value
                setStoreId(nextStore)
                if (nextStore === 'all') {
                  const check = validateDateRangeWithinMaxDays(startDate, endDate, FOOD_COST_MAX_RANGE_ALL_STORES_DAYS)
                  if (!check.ok) {
                    const clampedStart = addDaysIso(endDate, -(FOOD_COST_MAX_RANGE_ALL_STORES_DAYS - 1))
                    setStartDate(clampedStart)
                    setDraftStartDate(clampedStart)
                    setDraftEndDate(endDate)
                    setSpanPreset('custom')
                  }
                }
              }}
              className="px-3 py-1.5 text-xs font-bold rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 outline-none disabled:opacity-75 disabled:cursor-not-allowed"
            >
              {accessScope === 'chain' && (
                <option value="all">{t('avt.all_stores') || (isEn ? 'All 15 Stores (Consolidated)' : 'Todas las Sucursales (Consolidado)')}</option>
              )}
              {accessScope === 'zone' && (
                <option value="all">{t('avt.all_zone_stores', { count: stores.length })}</option>
              )}
              {stores.map((s) => (
                <option key={s.id} value={s.external_id || s.id}>
                  {formatStoreDisplayName({ id: s.id, name: s.name })}
                </option>
              ))}
            </select>
          </div>

          {/* Rolling Window Selector (1D / 7D / 14D / 30D) */}
          <div className="flex items-center bg-slate-100 dark:bg-slate-800 p-1 rounded-lg border border-slate-200 dark:border-slate-700">
            {(
              [
                { id: '1d', label: '1D' },
                { id: '7d', label: '7D' },
                { id: '14d', label: '14D' },
                { id: '30d', label: '30D' },
              ] as const
            ).map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => applyPreset(p.id)}
                className={`px-2.5 py-1 text-xs font-black rounded-md transition-all cursor-pointer ${
                  spanPreset === p.id
                    ? 'bg-red-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          {/* Date range inputs (strict US MM/DD/YYYY via UsDateInput, responsive flex-wrap for mobile) */}
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="w-[138px]">
              <UsDateInput
                value={draftStartDate}
                onChange={(iso) => setDraftStartDate(iso)}
                maxDate={getBusinessDateLA()}
                ariaLabel={t('avt.date_start_aria')}
                inputClassName="w-full pl-2.5 pr-8 py-1.5 text-xs border rounded-lg bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 font-mono"
              />
            </div>
            <span className="text-slate-400 text-xs">→</span>
            <div className="w-[138px]">
              <UsDateInput
                value={draftEndDate}
                onChange={(iso) => setDraftEndDate(iso)}
                maxDate={getBusinessDateLA()}
                minDate={draftStartDate || undefined}
                ariaLabel={t('avt.date_end_aria')}
                popoverAlign="right"
                inputClassName="w-full pl-2.5 pr-8 py-1.5 text-xs border rounded-lg bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 font-mono"
              />
            </div>
            <button
              type="button"
              onClick={handleApplyDraftDates}
              disabled={loading || (draftStartDate === startDate && draftEndDate === endDate)}
              className="px-3 py-1.5 text-xs font-bold rounded-lg bg-red-600 hover:bg-red-700 text-white disabled:opacity-40 transition-colors cursor-pointer"
            >
              {t('food_cost.apply_dates')}
            </button>
          </div>
        </div>

        {/* Category Pills */}
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'all', label: t('avt.cat_all') || (isEn ? 'All' : 'Todas') },
            { id: 'Meat', label: t('avt.cat_meat') || (isEn ? '🥩 Meats' : '🥩 Carnes') },
            { id: 'Salsabar', label: t('avt.cat_salsabar') },
            { id: 'Dairy', label: t('avt.cat_dairy') || (isEn ? '🧀 Dairy' : '🧀 Lácteos') },
            { id: 'Grocery', label: t('avt.cat_grocery') || (isEn ? '🌾 Grocery' : '🌾 Abarrotes') },
            { id: 'Produce', label: t('avt.cat_produce') || (isEn ? '🥑 Produce' : '🥑 Verduras') },
            { id: 'Packaging', label: t('avt.cat_packaging') },
          ].map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setCategoryFilter(c.id)}
              className={`px-3 py-1 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                categoryFilter === c.id
                  ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 shadow-sm'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-200'
              }`}
            >
              {c.label}
            </button>
          ))}
        </div>
      </div>

      {/* CARNE ASADA #1 PRIORITY SUMMARY CARD — Estilo nativo limpio SM TEG */}
      {asada && !loading && (
        <div className="mb-6 rounded-2xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-white p-5 shadow-sm">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800">
                  <Flame className="w-3.5 h-3.5" />
                  {isEn ? '#1 Cost Priority · Carne Asada' : 'Prioridad #1 de Costo · Carne Asada'}
                </span>
                <span className="text-xs text-slate-600 dark:text-slate-300 font-mono">
                  {asada.bag_cost ? `${formatSignedUSD(asada.bag_cost)} / ${asada.bag_weight_lbs ?? 10} lb ${isEn ? 'bag' : 'bolsa'} · ` : ''}
                  {formatSignedUSD(asada.unit_cost)}/lb {isEn ? 'Store' : 'Tienda'} · {formatSignedUSD(asada.bodega_unit_cost ?? asada.unit_cost)}/lb Bodega ·{' '}
                  {CALIBRATED_PROTEIN_SPECS.asada.yieldPct.toFixed(1)}% Yield · {CALIBRATED_PROTEIN_SPECS.asada.tacoOz.toFixed(1)}/{CALIBRATED_PROTEIN_SPECS.asada.burritoOz.toFixed(1)} oz
                </span>
              </div>
              <h2 className="text-lg md:text-xl font-black text-slate-900 dark:text-white">
                {asada.hasRealInventoryData ? (
                  <>
                    {isEn ? 'Physical Used:' : 'Consumo Físico:'}{' '}
                    <span className="text-amber-700 dark:text-amber-400 font-mono">
                      {(asada.actual_bags ?? 0).toLocaleString()} {isEn ? 'bags' : 'bolsas'} ({asada.actual_qty.toLocaleString()} lb)
                    </span>{' '}
                    vs POS:{' '}
                    <span className="text-sky-700 dark:text-sky-400 font-mono">
                      {(asada.theoretical_bags ?? 0).toLocaleString()} {isEn ? 'bags' : 'bolsas'} ({asada.theoretical_qty.toLocaleString()} lb)
                    </span>
                  </>
                ) : (
                  <>
                    {isEn ? 'POS Theoretical:' : 'Consumo Teórico POS:'}{' '}
                    <span className="text-sky-700 dark:text-sky-400 font-mono">
                      {(asada.theoretical_bags ?? 0).toLocaleString()} {isEn ? 'bags' : 'bolsas'} ({asada.theoretical_qty.toLocaleString()} lb)
                    </span>{' '}
                    <span className="text-xs font-normal text-slate-500 dark:text-slate-400">
                      ({isEn ? 'Awaiting closing physical count' : 'Pendiente conteo físico de cierre'})
                    </span>
                  </>
                )}
              </h2>
              {asada.hasRealInventoryData && (
                <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600 dark:text-slate-300 font-mono">
                  <span>
                    {isEn ? 'Opening' : 'Inicial'}: <strong className="text-slate-900 dark:text-white">{asada.opening_count_units ?? 0}</strong>b +{' '}
                    {isEn ? 'Arrived' : 'Llegadas'}: <strong className="text-slate-900 dark:text-white">{asada.arrived_units ?? 0}</strong>b −{' '}
                    {isEn ? 'Closing' : 'Final'}: <strong className="text-slate-900 dark:text-white">{asada.ending_count_units ?? 0}</strong>b
                  </span>
                  {asada.closing_sobrante_cooked_lbs !== null && asada.closing_sobrante_cooked_lbs !== undefined && (
                    <span className="px-2 py-0.5 rounded bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200">
                      {isEn ? 'Closing Cooked Sobrante:' : 'Sobrante Cocido Cierre:'} {asada.closing_sobrante_cooked_lbs} lb
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {asada.hasRealInventoryData && (
                <>
                  <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-xl px-4 py-2.5 text-right">
                    <span className="text-[10px] uppercase tracking-wider text-slate-500 dark:text-slate-400 block font-bold">
                      {isEn ? 'Variance (Bags / Store $)' : 'Varianza (Bolsas / $ Tienda)'}
                    </span>
                    <span
                      className={`text-lg font-black font-mono ${
                        (asada.dollar_loss || 0) > 0 ? 'text-rose-700 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'
                      }`}
                    >
                      {(asada.variance_bags || 0) > 0 ? `+${asada.variance_bags}` : asada.variance_bags}{' '}
                      {isEn ? 'bags' : 'bolsas'} ({formatSignedUSD(asada.dollar_loss, { showPlus: true })})
                    </span>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400 block font-mono">
                      Bodega: {formatSignedUSD(asada.bodega_dollar_loss || 0, { showPlus: true })} ·{' '}
                      {Math.round(asada.excess_tacos_equiv || 0).toLocaleString()} tacos eq. ({CALIBRATED_PROTEIN_SPECS.asada.tacoOz.toFixed(1)} oz)
                    </span>
                  </div>
                </>
              )}

              <Link
                href={`/admin/food-cost/meats?storeId=${encodeURIComponent(storeId)}&startDate=${startDate}&endDate=${endDate}`}
                className="inline-flex items-center gap-2 px-4 py-3 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold shadow-2xs transition-colors"
              >
                <span>{isEn ? 'AM / PM Shift Attribution' : 'Atribución Turno AM / PM'}</span>
                <ArrowRight className="w-4 h-4" />
              </Link>
            </div>
          </div>
        </div>
      )}

      {/* WIP Cooler Note when span < 5 days */}
      {hasShortSpanMeat && !loading && (
        <div className="mb-4 p-3.5 bg-amber-50 dark:bg-amber-950/25 border border-amber-300 dark:border-amber-800 rounded-xl text-xs flex items-start gap-2.5 text-amber-900 dark:text-amber-200">
          <Clock className="w-4 h-4 flex-shrink-0 text-amber-600 mt-0.5" />
          <span>
            {isEn
              ? 'Closed-Bag Cooler Observability Note: Spans shorter than 5 days include ±1–2 bags of open marinated/grill WIP because nightly counts measure sealed bags in the walk-in cooler. Use 7D, 14D, or 30D for 97%+ telescoping convergence.'
              : 'Nota Operativa de Cámara Fría (Bolsas Selladas): En ventanas menores a 5 días existe una variación normal de ±1–2 bolsas por producto abierto/marinado en línea. Usa los selectores 7D, 14D o 30D para precisión telescópica superior al 97%.'}
          </span>
        </div>
      )}

      {/* Unmeasured / Partial Data Notice */}
      {data?.message && !loading && (
        <div className="mb-4 p-3.5 bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 rounded-xl text-xs flex items-center gap-2.5 text-blue-900 dark:text-blue-200">
          <Info className="w-4 h-4 flex-shrink-0 text-blue-600" />
          <span>{data.message}</span>
        </div>
      )}

      {/* #4 Puente Food Cost Real (51+ Productos vs. Facturado Bodega QBO — Exclusivo Alimentos/Bebidas) */}
      {data?.qboFoodCostBridge && !loading && (
        <div className="mb-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 md:p-5 shadow-sm">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-2 mb-4 pb-3 border-b border-slate-100 dark:border-slate-800">
            <div>
              <h2 className="text-sm md:text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                <span>🔗 {t('avt.bridge_title')}</span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
                  {data.qboFoodCostBridge.measuredFoodItemsCount} SKUs ({data.qboFoodCostBridge.meatsMeasuredCount}🥩 · {data.qboFoodCostBridge.posFoodMeasuredCount}🍽️ · {data.qboFoodCostBridge.salsabarMeasuredCount}🥤)
                </span>
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{t('avt.bridge_subtitle')}</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <div className="inline-flex items-center bg-slate-100 dark:bg-slate-800 p-0.5 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-bold">
                <button
                  type="button"
                  onClick={() => setQboCostMode('store')}
                  className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                    qboCostMode === 'store'
                      ? 'bg-red-600 text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700'
                  }`}
                >
                  {t('avt.qbo_mode_store')}
                </button>
                <button
                  type="button"
                  onClick={() => setQboCostMode('bodega')}
                  className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                    qboCostMode === 'bodega'
                      ? 'bg-red-600 text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700'
                  }`}
                >
                  {t('avt.qbo_mode_bodega')}
                </button>
              </div>
              <div className="text-right text-[11px] font-mono text-slate-500 dark:text-slate-400">
                <span>
                  {t('avt.bridge_qbo_invoiced')}:{' '}
                  <strong className="text-slate-900 dark:text-white">
                    {data.qboFoodCostBridge.qbInvoicedDailyOrdersCount}/{data.qboFoodCostBridge.dailyOrdersCount} ({data.qboFoodCostBridge.qbInvoicedPct}%)
                  </strong>
                </span>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 p-3">
              <div className="text-[10px] font-black uppercase text-slate-500 tracking-wider">{t('avt.bridge_step1_title')}</div>
              <div className="text-lg font-black font-mono text-slate-900 dark:text-white mt-0.5">
                {formatSignedUSD(data.qboFoodCostBridge.theoreticalPosFoodUsd, { decimals: 0 })}
                <span className="text-xs font-bold text-slate-500 ml-1.5">({data.qboFoodCostBridge.theoreticalPosFoodPct}%)</span>
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">{t('avt.bridge_step1_sub')}</div>
            </div>

            <div className="rounded-xl border border-cyan-200 dark:border-cyan-900/50 bg-cyan-50/50 dark:bg-cyan-950/20 p-3">
              <div className="text-[10px] font-black uppercase text-cyan-700 dark:text-cyan-400 tracking-wider">{t('avt.bridge_step2_title')}</div>
              <div className="text-lg font-black font-mono text-cyan-900 dark:text-cyan-200 mt-0.5">
                {formatSignedUSD(
                  data.qboFoodCostBridge.salsabarIncrementalUsd ?? data.qboFoodCostBridge.salsabarBulkBaselineUsd,
                  { decimals: 0, showPlus: true }
                )}
                <span className="text-xs font-bold text-cyan-700 dark:text-cyan-400 ml-1.5">
                  (+{data.qboFoodCostBridge.salsabarIncrementalPct ?? data.qboFoodCostBridge.salsabarBulkBaselinePct}%)
                </span>
              </div>
              <div className="text-[10px] text-cyan-800/80 dark:text-cyan-300/80 mt-0.5 font-mono">
                {t('avt.bridge_step2_sub')} · Total {formatSignedUSD(data.qboFoodCostBridge.salsabarBulkBaselineUsd, { decimals: 0 })}
              </div>
            </div>

            {(() => {
              const b = data.qboFoodCostBridge!
              const varUsd = qboCostMode === 'store' ? b.measuredVarianceNetStoreUsd : b.measuredVarianceNetBodegaUsd
              const varPct =
                qboCostMode === 'store'
                  ? b.measuredVarianceNetPct
                  : b.netSalesUsd > 0
                    ? Math.round((b.measuredVarianceNetBodegaUsd / b.netSalesUsd) * 10000) / 100
                    : 0
              const billedUsd = qboCostMode === 'store' ? b.bodegaFoodBilledStoreUsd : b.bodegaFoodBilledCostUsd
              const billedPct = qboCostMode === 'store' ? b.bodegaFoodBilledPct : b.bodegaFoodBilledCostPct
              return (
                <>
                  <div className="rounded-xl border border-rose-200 dark:border-rose-900/50 bg-rose-50/50 dark:bg-rose-950/20 p-3">
                    <div className="text-[10px] font-black uppercase text-rose-700 dark:text-rose-400 tracking-wider">{t('avt.bridge_step3_title')}</div>
                    <div className={`text-lg font-black font-mono mt-0.5 ${varUsd > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                      {formatSignedUSD(varUsd, { decimals: 0, showPlus: true })}
                      <span className="text-xs font-bold ml-1.5">
                        ({varPct > 0 ? '+' : ''}{varPct}%)
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5 font-mono">
                      {t('avt.bridge_gross_shortages')}: <strong className="text-rose-600 dark:text-rose-400">{formatSignedUSD(b.measuredVarianceGrossLossStoreUsd, { decimals: 0, showPlus: true })}</strong>
                    </div>
                  </div>

                  <div className="rounded-xl border border-indigo-200 dark:border-indigo-900/50 bg-indigo-50/60 dark:bg-indigo-950/25 p-3">
                    <div className="text-[10px] font-black uppercase text-indigo-700 dark:text-indigo-400 tracking-wider">
                      {t('avt.bridge_step4_title')} · {qboCostMode === 'store' ? t('avt.qbo_mode_store') : t('avt.qbo_mode_bodega')}
                    </div>
                    <div className="text-lg font-black font-mono text-indigo-950 dark:text-indigo-200 mt-0.5">
                      {formatSignedUSD(billedUsd, { decimals: 0 })}
                      <span className="text-xs font-bold text-indigo-700 dark:text-indigo-400 ml-1.5">({billedPct}%)</span>
                    </div>
                    <div className="text-[10px] text-indigo-900/80 dark:text-indigo-300/80 mt-0.5 font-mono">
                      {t('avt.bridge_step4_sub')} ({b.dailyOrdersCount} + {b.foodLiquidsOrdersCount})
                    </div>
                  </div>
                </>
              )
            })()}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 rounded-lg px-3 py-2 text-slate-600 dark:text-slate-300">
            <span>
              {t('avt.bridge_cooler_delta')}:{' '}
              <strong className="text-slate-900 dark:text-white">
                {formatSignedUSD(data.qboFoodCostBridge.coolerInventoryDeltaStoreUsd, { decimals: 0, showPlus: true })}
              </strong>
            </span>
            <span>
              {t('avt.bridge_implied_consumed')}:{' '}
              <strong className="text-slate-900 dark:text-white">
                {formatSignedUSD(data.qboFoodCostBridge.impliedConsumedFromBodegaUsd, { decimals: 0 })} ({data.qboFoodCostBridge.impliedConsumedFromBodegaPct}%)
              </strong>
            </span>
          </div>
        </div>
      )}

      {/* Real Packaging & COGS Bridge (Viele & Sons leftovers + Liquids non-food, 100% separated from Pure Food Cost) */}
      {data?.cogsBridge && !loading && (
        <div className="mb-6 rounded-2xl border border-sky-200 dark:border-sky-900/50 bg-white dark:bg-slate-900 p-4 shadow-sm space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                <span>📦 {t('avt.cogs_bridge_title')}</span>
                <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300">
                  {t('avt.cogs_bridge_telescoped')}: {data.cogsBridge.telescopedCoveragePct}%
                </span>
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{t('avt.cogs_bridge_subtitle')}</p>
            </div>
            <div className="text-right text-[11px] font-mono text-slate-500 dark:text-slate-400">
              Viele: <strong className="text-slate-900 dark:text-white">{data.cogsBridge.vieleOrdersCount}</strong> · {isEn ? 'Liq.' : 'Líq.'}:{' '}
              <strong className="text-slate-900 dark:text-white">{data.cogsBridge.liquidsOrdersCount}</strong>
            </div>
          </div>

          {(() => {
            const cb = data.cogsBridge!
            const dualUsd = cb.dualRecipeAndSalsabarUsd ?? 0
            const dualPct = cb.dualRecipeAndSalsabarPct ?? 0
            const pureSalsabarUsd = cb.pureSalsabarSelfServeUsd ?? cb.salsabarSelfServeUsd
            const pureSalsabarPct = cb.pureSalsabarSelfServePct ?? cb.salsabarSelfServePct
            const customerTotalRealUsd = cb.customerPackagingTotalRealUsd ?? (cb.totalDirectPackagingRealUsd + dualUsd)
            const customerTotalRealPct = cb.customerPackagingTotalRealPct ?? (cb.totalDirectPackagingRealPct + dualPct)
            const deltaDirectUsd = cb.deltaDirectVsPosUsd ?? (cb.totalDirectPackagingRealUsd - cb.theoreticalPosPackagingUsd)
            const deltaDirectPct = cb.deltaDirectVsPosPct ?? (cb.totalDirectPackagingRealPct - cb.theoreticalPosPackagingPct)
            const deltaCustUsd = cb.deltaCustomerPackagingVsPosUsd ?? (customerTotalRealUsd - cb.theoreticalPosPackagingUsd)
            const deltaCustPct = cb.deltaCustomerPackagingVsPosPct ?? (customerTotalRealPct - cb.theoreticalPosPackagingPct)
            const topSkus = Array.isArray(cb.topSkus) ? cb.topSkus : []

            return (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-3">
                    <div className="text-[10px] font-black uppercase text-slate-500 tracking-wider">{t('avt.cogs_bridge_step1')}</div>
                    <div className="text-lg font-black font-mono text-slate-900 dark:text-white mt-0.5">
                      {formatSignedUSD(cb.theoreticalPosPackagingUsd, { decimals: 0 })}
                      <span className="text-xs font-bold text-slate-500 ml-1.5">({cb.theoreticalPosPackagingPct}%)</span>
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">{t('avt.cogs_bridge_step1_sub')}</div>
                  </div>

                  <div className="rounded-xl border border-sky-200 dark:border-sky-900/50 bg-sky-50/60 dark:bg-sky-950/25 p-3">
                    <div className="text-[10px] font-black uppercase text-sky-700 dark:text-sky-400 tracking-wider">{t('avt.cogs_bridge_step2')}</div>
                    <div className="text-lg font-black font-mono text-sky-950 dark:text-sky-200 mt-0.5">
                      {formatSignedUSD(cb.totalDirectPackagingRealUsd, { decimals: 0 })}
                      <span className="text-xs font-bold text-sky-700 dark:text-sky-400 ml-1.5">({cb.totalDirectPackagingRealPct}%)</span>
                    </div>
                    <div className="text-[10px] text-sky-900/80 dark:text-sky-300/80 mt-0.5 font-mono">
                      V&amp;S {formatSignedUSD(cb.vieleDirectPackagingUsd, { decimals: 0 })} + {isEn ? 'Liq.' : 'Líq.'} {formatSignedUSD(cb.liquidsDirectPackagingUsd, { decimals: 0 })}
                    </div>
                    <div className="text-[10px] font-mono font-bold mt-1 text-slate-700 dark:text-slate-300">
                      {t('avt.cogs_bridge_delta_direct')}:{' '}
                      <span className={deltaDirectUsd > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}>
                        {formatSignedUSD(deltaDirectUsd, { decimals: 0, showPlus: true })} ({deltaDirectPct > 0 ? '+' : ''}{deltaDirectPct.toFixed(2)}%)
                      </span>
                    </div>
                  </div>

                  <div className="rounded-xl border border-teal-200 dark:border-teal-900/50 bg-teal-50/60 dark:bg-teal-950/25 p-3">
                    <div className="text-[10px] font-black uppercase text-teal-700 dark:text-teal-400 tracking-wider">{t('avt.cogs_bridge_dual_title')}</div>
                    <div className="text-lg font-black font-mono text-teal-950 dark:text-teal-200 mt-0.5">
                      {formatSignedUSD(dualUsd, { decimals: 0 })}
                      <span className="text-xs font-bold text-teal-700 dark:text-teal-400 ml-1.5">({dualPct}%)</span>
                    </div>
                    <div className="text-[10px] text-teal-900/80 dark:text-teal-300/80 mt-0.5">{t('avt.cogs_bridge_dual_sub')}</div>
                  </div>

                  <div className="rounded-xl border border-amber-200 dark:border-amber-900/50 bg-amber-50/60 dark:bg-amber-950/25 p-3">
                    <div className="text-[10px] font-black uppercase text-amber-700 dark:text-amber-400 tracking-wider">{t('avt.cogs_bridge_salsabar_pure')}</div>
                    <div className="text-lg font-black font-mono text-amber-950 dark:text-amber-200 mt-0.5">
                      {formatSignedUSD(pureSalsabarUsd, { decimals: 0 })}
                      <span className="text-xs font-bold text-amber-700 dark:text-amber-400 ml-1.5">({pureSalsabarPct}%)</span>
                    </div>
                    <div className="text-[10px] text-amber-900/80 dark:text-amber-300/80 mt-0.5">{t('avt.cogs_bridge_salsabar_pure_sub')}</div>
                  </div>

                  <div className="rounded-xl border border-violet-200 dark:border-violet-900/50 bg-violet-50/60 dark:bg-violet-950/25 p-3">
                    <div className="text-[10px] font-black uppercase text-violet-700 dark:text-violet-400 tracking-wider">{t('avt.cogs_bridge_step4')}</div>
                    <div className="text-lg font-black font-mono text-violet-950 dark:text-violet-200 mt-0.5">
                      {formatSignedUSD(cb.operatingCleaningSuppliesUsd, { decimals: 0 })}
                      <span className="text-xs font-bold text-violet-700 dark:text-violet-400 ml-1.5">({cb.operatingCleaningSuppliesPct}%)</span>
                    </div>
                    <div className="text-[10px] text-violet-900/80 dark:text-violet-300/80 mt-0.5">{t('avt.cogs_bridge_step4_sub')}</div>
                  </div>
                </div>

                {/* Highlighted Decision #2 Reconciliation Bar: Empaque Cliente Total (Directo + 8 SKUs Duales) vs POS */}
                <div className="rounded-xl bg-sky-50/80 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-800/70 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="font-bold text-sky-950 dark:text-sky-100">
                    {t('avt.cogs_bridge_customer_formula')}:{' '}
                    <span className="font-mono font-black">
                      {formatSignedUSD(customerTotalRealUsd, { decimals: 0 })} ({customerTotalRealPct.toFixed(2)}%)
                    </span>
                  </div>
                  <div className="font-mono font-bold text-slate-700 dark:text-slate-200">
                    {t('avt.cogs_bridge_delta_customer')}:{' '}
                    <span className={deltaCustUsd > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}>
                      {formatSignedUSD(deltaCustUsd, { decimals: 0, showPlus: true })} ({deltaCustPct > 0 ? '+' : ''}{deltaCustPct.toFixed(2)}%)
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 rounded-lg px-3 py-2 text-slate-600 dark:text-slate-300">
                  <span>
                    {t('avt.cogs_bridge_total_customer')}:{' '}
                    <strong className="text-slate-900 dark:text-white">
                      {formatSignedUSD(cb.totalCustomerPackagingRealUsd, { decimals: 0 })} ({cb.totalCustomerPackagingRealPct}%)
                    </strong>
                  </span>
                  <span>
                    {t('avt.cogs_bridge_total_nonfood')}:{' '}
                    <strong className="text-slate-900 dark:text-white">
                      {formatSignedUSD(cb.totalNonFoodCogsUsd, { decimals: 0 })} ({cb.totalNonFoodCogsPct}%)
                    </strong>
                  </span>
                  <span>
                    {t('avt.cogs_bridge_bib_ref')}:{' '}
                    <strong className="text-slate-900 dark:text-white">
                      {formatSignedUSD(cb.sodaBibSyrupsUsd, { decimals: 0 })} ({cb.sodaBibSyrupsPct}%)
                    </strong>
                  </span>
                </div>

                {/* Top SKUs Viele & Sons Toggle + Clean Table */}
                {topSkus.length > 0 && (
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => setShowTopSkus((prev) => !prev)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      {showTopSkus ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                      <span>
                        {showTopSkus
                          ? t('avt.cogs_bridge_top_skus_hide')
                          : t('avt.cogs_bridge_top_skus_toggle', { count: topSkus.length })}
                      </span>
                    </button>

                    {showTopSkus && (
                      <div className="mt-2.5 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
                        <div className="overflow-x-auto">
                          <table className="w-full text-left text-xs">
                            <thead className="bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700 text-[10px] uppercase font-black text-slate-500">
                              <tr>
                                <th className="py-2 px-3">{t('avt.cogs_bridge_top_skus_col_sku')}</th>
                                <th className="py-2 px-3">{t('avt.cogs_bridge_top_skus_col_bucket')}</th>
                                <th className="py-2 px-3 text-right">{t('avt.cogs_bridge_top_skus_col_qty')}</th>
                                <th className="py-2 px-3 text-right">{t('avt.cogs_bridge_top_skus_col_usd')}</th>
                                <th className="py-2 px-3 text-right">{t('avt.cogs_bridge_top_skus_col_pct')}</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                              {topSkus.map((sk) => (
                                <tr key={sk.sku} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                                  <td className="py-2 px-3">
                                    <span className="font-mono font-bold text-slate-900 dark:text-white mr-1.5">{sk.sku}</span>
                                    <span className="text-slate-600 dark:text-slate-300">{sk.description}</span>
                                  </td>
                                  <td className="py-2 px-3">
                                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                      sk.bucket === 'direct_packaging'
                                        ? 'bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300'
                                        : sk.bucket === 'dual_recipe_salsabar'
                                          ? 'bg-teal-100 text-teal-800 dark:bg-teal-950/60 dark:text-teal-300'
                                          : sk.bucket === 'salsabar_self_serve'
                                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                                            : 'bg-violet-100 text-violet-800 dark:bg-violet-950/60 dark:text-violet-300'
                                    }`}>
                                      {sk.bucket === 'direct_packaging'
                                        ? (isEn ? 'Direct Pkg' : 'Empaque Directo')
                                        : sk.bucket === 'dual_recipe_salsabar'
                                          ? (isEn ? 'Dual (Recipe+Self)' : 'Dual (Receta+Auto)')
                                          : sk.bucket === 'salsabar_self_serve'
                                            ? (isEn ? 'Pure Salsabar' : 'Salsabar Puro')
                                            : (isEn ? 'Supplies' : 'Suministros')}
                                    </span>
                                  </td>
                                  <td className="py-2 px-3 text-right font-mono text-slate-700 dark:text-slate-300">
                                    {sk.physicalCases.toLocaleString('en-US', { maximumFractionDigits: 1 })} cs
                                  </td>
                                  <td className="py-2 px-3 text-right font-mono font-bold text-slate-900 dark:text-white">
                                    {formatSignedUSD(sk.usd, { decimals: 0 })}
                                  </td>
                                  <td className="py-2 px-3 text-right font-mono text-slate-500">
                                    {sk.pctOfSales.toFixed(2)}%
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )
          })()}
        </div>
      )}

      {/* KPI Cards */}
      {scopedView && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5 rounded-xl shadow-sm">
            <span className="text-[10px] uppercase font-bold text-slate-400 block tracking-wider">
              {t('avt.summary_theo_dollar') || (isEn ? 'Theoretical POS Cost' : 'Costo Teórico (Ítems Medidos)')}
            </span>
            <span className="text-xl font-black text-slate-900 dark:text-white font-mono">
              {formatSignedUSD(scopedView.totalTheoreticalDollar)}
            </span>
            <span className="text-[10px] text-slate-400 block mt-0.5">
              {scopedView.measuredItemsCount} / {scopedView.itemsCount}{' '}
              {isEn ? 'items with physical span' : 'insumos con tramo físico'}
            </span>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5 rounded-xl shadow-sm">
            <span className="text-[10px] uppercase font-bold text-slate-400 block tracking-wider">
              {t('avt.summary_actl_dollar') || (isEn ? 'Actual Physical Cost' : 'Costo Real Gastado')}
            </span>
            <span className="text-xl font-black text-slate-900 dark:text-white font-mono">
              {formatSignedUSD(scopedView.totalActualDollar)}
            </span>
            <span className="text-[10px] text-slate-400 block mt-0.5">
              {t('avt.summary_actl_sub') || (isEn ? 'Opening + Deliveries − Closing' : 'Inicial + Entregas Bodega − Final')}
            </span>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5 rounded-xl shadow-sm">
            <span className="text-[10px] uppercase font-bold text-rose-500 block tracking-wider">
              {t('avt.summary_dollar_loss') || (isEn ? 'Over-Portioning Loss ($)' : 'Fuga por Sobre-Porción ($ Loss)')}
            </span>
            <span className="text-xl font-black text-rose-600 dark:text-rose-400 font-mono">
              {formatSignedUSD(scopedView.totalDollarLoss, { showPlus: scopedView.totalDollarLoss > 0 })}
            </span>
            <span className="text-[10px] text-slate-500 block mt-0.5 font-mono">
              Bodega: {formatSignedUSD(scopedView.totalBodegaDollarLoss || 0)}
            </span>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5 rounded-xl shadow-sm">
            <span className="text-[10px] uppercase font-bold text-slate-400 block tracking-wider">
              {t('avt.summary_efficiency') || (isEn ? 'Portion Efficiency' : 'Eficiencia de Porciones')}
            </span>
            <span
              className={`text-xl font-black font-mono ${
                scopedView.measuredItemsCount === 0
                  ? 'text-slate-400'
                  : scopedView.overallEfficiencyPct >= 96
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : scopedView.overallEfficiencyPct >= 88
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {scopedView.measuredItemsCount === 0 ? '—' : `${scopedView.overallEfficiencyPct}%`}
            </span>
            <span className="text-[10px] text-slate-400 block mt-0.5">
              {isEn ? 'Target: 96% – 100%' : 'Meta ideal: 96% – 100%'}
            </span>
          </div>
        </div>
      )}

      {/* Main AvT Table */}
      {loading ? (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-12 flex flex-col items-center justify-center">
          <SurpriseLoader />
          <p className="text-sm font-semibold text-slate-500 mt-4">
            {t('avt.loading') || (isEn ? 'Computing Telescoping Mass-Balance...' : 'Calculando Balance de Masas Real vs. Teórico...')}
          </p>
        </div>
      ) : error ? (
        <div className="bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-800 p-6 rounded-xl text-center text-red-700 dark:text-red-300 space-y-3">
          <AlertTriangle className="w-8 h-8 mx-auto" />
          <p className="font-bold">{error}</p>
          <button
            type="button"
            onClick={fetchData}
            className="px-4 py-1.5 rounded-lg text-xs font-bold bg-red-600 hover:bg-red-700 text-white transition-colors cursor-pointer"
          >
            {t('food_cost.retry')}
          </button>
        </div>
      ) : scopedView ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-md overflow-hidden">
          {/* MOBILE: Native Card Layout (md:hidden, zero horizontal overflow) */}
          <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800">
            {scopedView.items.map((item, idx) => {
              const isUnmeasured = !item.hasRealInventoryData || item.status === 'unmeasured'
              const isAsada = item.meat_key === 'asada'
              return (
                <div
                  key={`mob-${item.id || idx}`}
                  className={`p-3.5 space-y-2.5 ${
                    isAsada
                      ? 'bg-red-50/40 dark:bg-red-950/15'
                      : item.status === 'critical'
                        ? 'bg-rose-50/30 dark:bg-rose-950/10'
                        : isUnmeasured
                          ? 'opacity-75'
                          : ''
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-bold text-sm text-slate-900 dark:text-white flex flex-wrap items-center gap-1.5">
                        <span>{item.name}</span>
                        {isAsada && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-black bg-red-600 text-white uppercase">#1</span>
                        )}
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                          {item.category}
                        </span>
                      </div>
                      <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                        {formatSignedUSD(item.unit_cost)} / {item.unit_measure}
                        {item.is_meat && item.bag_cost ? ` · ${formatSignedUSD(item.bag_cost)}/${isEn ? 'bag' : 'bolsa'}` : ''}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      {isUnmeasured ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                          {isEn ? 'Unmeasured' : 'Sin Conteo'}
                        </span>
                      ) : (
                        <>
                          <div className={`font-mono font-black text-sm ${item.dollar_loss > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                            {formatSignedUSD(item.dollar_loss, { showPlus: item.dollar_loss > 0 })}
                          </div>
                          <div className="text-[10px] font-mono font-bold text-slate-500">
                            {t('avt.th_efficiency')}: {item.efficiency_pct}%
                          </div>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-[11px] font-mono bg-slate-50 dark:bg-slate-800/50 rounded-xl p-2.5 border border-slate-100 dark:border-slate-800">
                    <div>
                      <span className="text-[10px] font-sans text-slate-400 block">{t('avt.th_theo_qty')}</span>
                      <strong className="text-slate-700 dark:text-slate-200">
                        {item.theoretical_qty.toLocaleString()} {item.unit_measure}
                      </strong>
                    </div>
                    <div>
                      <span className="text-[10px] font-sans text-slate-400 block">{t('avt.th_actl_qty')}</span>
                      <strong className="text-slate-900 dark:text-white">
                        {isUnmeasured ? '—' : `${item.actual_qty.toLocaleString()} ${item.unit_measure}`}
                      </strong>
                    </div>
                    <div className="text-right">
                      <span className="text-[10px] font-sans text-slate-400 block">{isEn ? 'Variance' : 'Varianza'}</span>
                      <strong className={isUnmeasured ? 'text-slate-400' : item.variance_qty > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}>
                        {isUnmeasured ? '—' : `${item.variance_qty > 0 ? '+' : ''}${item.variance_qty.toLocaleString()} ${item.unit_measure}`}
                      </strong>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

          {/* DESKTOP: Full 10-column Table */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-100 dark:bg-slate-800/90 border-b border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 uppercase font-black">
                  <th className="p-3">{t('avt.th_item') || (isEn ? 'Ingredient' : 'Ingrediente / Insumo')}</th>
                  <th className="p-3">{t('avt.th_category') || (isEn ? 'Category' : 'Categoría')}</th>
                  <th className="p-3 text-center">{t('avt.th_unit') || (isEn ? 'Unit' : 'Unidad')}</th>
                  <th className="p-3 text-right">{t('avt.th_cost') || (isEn ? 'Unit Cost' : 'Costo Unit.')}</th>
                  <th className="p-3 text-right">{t('avt.th_theo_qty') || (isEn ? 'POS Theoretical' : 'Teórico (Toast)')}</th>
                  <th className="p-3 text-right">{t('avt.th_actl_qty') || (isEn ? 'Physical Actual' : 'Real (Físico)')}</th>
                  <th className="p-3 text-right">{isEn ? 'Variance' : 'Varianza'}</th>
                  <th className="p-3 text-center">{t('avt.th_efficiency') || (isEn ? 'Efficiency %' : 'Eficiencia %')}</th>
                  <th className="p-3 text-right bg-rose-500/10 text-rose-800 dark:text-rose-200 border-l-2 border-rose-500">
                    {t('avt.th_dollar_loss') || (isEn ? 'Store $ Loss' : 'Pérdida $ ($ Loss)')}
                  </th>
                  <th className="p-3 text-center">{t('avt.th_status') || (isEn ? 'Status' : 'Diagnóstico')}</th>
                </tr>
              </thead>

              <tbody>
                {scopedView.items.map((item, idx) => {
                  const isUnmeasured = !item.hasRealInventoryData || item.status === 'unmeasured'
                  const isAsada = item.meat_key === 'asada'

                  return (
                    <tr
                      key={item.id || idx}
                      className={`border-b border-slate-100 dark:border-slate-800/50 hover:bg-slate-50/60 dark:hover:bg-slate-800/30 transition-colors ${
                        isAsada
                          ? 'bg-red-50/40 dark:bg-red-950/15'
                          : item.status === 'critical'
                            ? 'bg-rose-50/30 dark:bg-rose-950/10'
                            : isUnmeasured
                              ? 'opacity-75'
                              : ''
                      }`}
                    >
                      <td className="p-3 font-bold text-slate-900 dark:text-white">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span>{item.name}</span>
                          {isAsada && (
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-black bg-red-600 text-white uppercase">
                              #1
                            </span>
                          )}
                          {item.measurement_mode === 'salsabar_benchmark' && (
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-cyan-100 text-cyan-800 dark:bg-cyan-950/60 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-800">
                              {t('avt.badge_historical')}
                            </span>
                          )}
                          {item.wip_cooler_note && !isUnmeasured && (
                            <span
                              title={
                                isEn
                                  ? 'Span < 5 days: includes closed-bag cooler WIP'
                                  : 'Tramo < 5 días: sujeto a WIP de bolsas abiertas'
                              }
                              className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
                            >
                              {item.span_days}d WIP
                            </span>
                          )}
                        </div>
                        {item.closing_sobrante_cooked_lbs !== null && item.closing_sobrante_cooked_lbs !== undefined && (
                          <span className="block text-[10px] font-normal text-slate-500 mt-0.5">
                            {isEn ? 'Cooked Sobrante:' : 'Sobrante cocido:'} {item.closing_sobrante_cooked_lbs} lb
                          </span>
                        )}
                      </td>

                      <td className="p-3">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                            item.category === 'Meat'
                              ? 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300'
                              : item.category === 'Salsabar'
                                ? 'bg-cyan-100 text-cyan-800 dark:bg-cyan-950/60 dark:text-cyan-300'
                                : item.category === 'Dairy'
                                ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                                : item.category === 'Produce'
                                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                  : item.category === 'Packaging'
                                    ? 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300'
                                    : 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-300'
                          }`}
                        >
                          {item.category}
                        </span>
                      </td>

                      <td className="p-3 text-center font-mono text-slate-500">
                        {item.unit_measure}
                        {item.is_meat && item.bag_weight_lbs ? (
                          <span className="block text-[9px] text-slate-400">({item.bag_weight_lbs} lb/b)</span>
                        ) : null}
                      </td>

                      <td className="p-3 text-right font-mono font-medium">
                        {formatSignedUSD(item.unit_cost)}
                        {item.is_meat && item.bag_cost ? (
                          <span className="block text-[9px] text-slate-400">
                            {formatSignedUSD(item.bag_cost)}/{isEn ? 'bag' : 'bolsa'}
                          </span>
                        ) : null}
                      </td>

                      <td className="p-3 text-right font-mono text-slate-600 dark:text-slate-400">
                        {item.theoretical_qty.toLocaleString()} {item.unit_measure}
                        {item.is_meat && item.theoretical_bags !== undefined && (
                          <span className="block text-[10px] text-slate-400">
                            ({item.theoretical_bags.toLocaleString()} {isEn ? 'bags' : 'bolsas'})
                          </span>
                        )}
                      </td>

                      <td className="p-3 text-right font-mono font-bold text-slate-900 dark:text-white">
                        {isUnmeasured ? (
                          <span className="text-slate-400 font-normal italic">
                            {isEn ? 'Unmeasured' : 'Sin conteo'}
                          </span>
                        ) : (
                          <>
                            {item.actual_qty.toLocaleString()} {item.unit_measure}
                            {item.is_meat && item.actual_bags !== undefined && (
                              <span className="block text-[10px] text-slate-400 font-normal">
                                ({item.actual_bags.toLocaleString()} {isEn ? 'bags' : 'bolsas'})
                              </span>
                            )}
                          </>
                        )}
                      </td>

                      <td className="p-3 text-right font-mono font-bold">
                        {isUnmeasured ? (
                          <span className="text-slate-400">—</span>
                        ) : (
                          <>
                            <span
                              className={
                                item.variance_qty > 0
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-emerald-600 dark:text-emerald-400'
                              }
                            >
                              {item.variance_qty > 0
                                ? `+${item.variance_qty.toLocaleString()}`
                                : item.variance_qty.toLocaleString()}{' '}
                              {item.unit_measure}
                            </span>
                            {item.is_meat && item.variance_bags !== undefined && (
                              <span className="block text-[10px] text-slate-400 font-normal">
                                ({item.variance_bags > 0 ? `+${item.variance_bags}` : item.variance_bags}{' '}
                                {isEn ? 'bags' : 'bolsas'})
                              </span>
                            )}
                          </>
                        )}
                      </td>

                      <td className="p-3 text-center">
                        {isUnmeasured ? (
                          <span className="text-[10px] font-semibold text-slate-400">
                            {isEn ? 'No physical span' : 'Sin tramo físico'}
                          </span>
                        ) : (
                          <div className="flex items-center justify-center gap-1.5">
                            <div className="w-12 bg-slate-200 dark:bg-slate-700 h-1.5 rounded-full overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  item.efficiency_pct < 85
                                    ? 'bg-rose-500'
                                    : item.efficiency_pct < 96
                                      ? 'bg-amber-500'
                                      : 'bg-emerald-500'
                                }`}
                                style={{ width: `${Math.min(100, Math.max(0, item.efficiency_pct))}%` }}
                              />
                            </div>
                            <span className="font-mono text-[11px] font-bold">{item.efficiency_pct}%</span>
                          </div>
                        )}
                      </td>

                      <td className="p-3 text-right font-mono font-black text-sm bg-rose-500/10 border-l-2 border-rose-500">
                        {isUnmeasured ? (
                          <span className="text-slate-400 font-normal text-xs">—</span>
                        ) : (
                          <>
                            <span
                              className={
                                item.dollar_loss > 0
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-emerald-600 dark:text-emerald-400'
                              }
                            >
                              {formatSignedUSD(item.dollar_loss, { showPlus: item.dollar_loss > 0 })}
                            </span>
                            {item.bodega_dollar_loss !== undefined && item.is_meat && (
                              <span className="block text-[9px] font-normal text-slate-500">
                                Bodega: {formatSignedUSD(item.bodega_dollar_loss, { showPlus: item.bodega_dollar_loss > 0 })}
                              </span>
                            )}
                          </>
                        )}
                      </td>

                      <td className="p-3 text-center">
                        {isUnmeasured ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400 border border-slate-300 dark:border-slate-700">
                            {isEn ? 'Unmeasured' : 'Sin Conteo Físico'}
                          </span>
                        ) : item.status === 'critical' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-black bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300 border border-rose-300">
                            <AlertTriangle className="w-3 h-3" />
                            <span>{t('avt.status_critical') || (isEn ? 'Critical Loss' : 'Sobre-Porción Crítica')}</span>
                          </span>
                        ) : item.status === 'warning' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-300">
                            <span>{t('avt.status_warning') || (isEn ? 'Check Portion' : 'Revisar Porción')}</span>
                          </span>
                        ) : item.status === 'efficient' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-300">
                            <CheckCircle2 className="w-3 h-3" />
                            <span>{t('avt.status_efficient') || (isEn ? 'Optimal' : 'Óptimo')}</span>
                          </span>
                        ) : (
                          <span className="text-[10px] text-slate-500">
                            {t('avt.status_normal') || (isEn ? 'Within Range' : 'Normal')}
                          </span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function AvTVarianceFallback() {
  return (
    <div className="min-h-screen flex items-center justify-center p-8">
      <SurpriseLoader />
    </div>
  )
}

export default function AvTVariancePage() {
  return (
    <ProtectedRoute allowedRoles={VARIANZA_ALLOWED_PAGE_ROLES}>
      <Suspense fallback={<AvTVarianceFallback />}>
        <AvTVariancePageContent />
      </Suspense>
    </ProtectedRoute>
  )
}
