'use client'

/**
 * @module app/admin/food-cost/teorico-vs-fisico/page
 * @description Tablero y Reporte Ejecutivo Integral "Platillos Vendidos & Consumo Teórico (POS) vs. Consumo Físico Real (Sobrantes + Bodega)"
 *   diseñado para Dirección General, Gerencia de Operaciones y Supervisores de Tacos Gavilan.
 *
 * @businessRules
 *   - 100% bilingüe (`ES` / `EN`) mediante `useLanguage()` (`t('tvf.*')`).
 *   - Concilia para 1 sucursal o las 15 sucursales consolidadas:
 *     1. Todos los platillos vendidos en caja (10 familias del menú: Tacos, Burritos, Quesadillas, Mulitas, Sopes, Tortas, Platos/Nachos/Desayunos, Party Trays, Sides y Aguas/Bebidas/Postres).
 *     2. Todos los insumos alimenticios y de cocina de Orden Diaria (~45 SKUs): gasto teórico POS vs. gasto físico real (`Ini + Bodega QBO ± Traspasos − Cierre`), diferencias en unidades, peso/piezas, costos Tienda y Bodega USD, gramaje real por porción y equivalencia en platillos.
 *     3. Comparativa lado a lado de las 15 sucursales con ranking de eficiencia e impacto económico.
 *   - Soporta exportación completa a Excel (`CSV` UTF-8 con BOM) e impresión limpia en PDF ejecutivo (`window.print()`).
 *
 * @dataFlow
 *   `GET /api/food-cost/teorico-vs-fisico?storeId=...&startDate=...&endDate=...` -> estado React -> Tablero + CSV + Print.
 *
 * @notes
 *   - [2026-12-02] Conectados campos reales de modo Costo Bodega (`theoPctOfSalesBodega`, `physicalPctOfSalesBodega`, `overallEfficiencyPctBodega`) y alias `general_manager` en `TVF_ALLOWED_PAGE_ROLES` para que al activar Costo Bodega cambien tanto `$` como `% de Venta Neta` y `Eficiencia %`.
 *   - [2026-12-02] Actualización del filtro de fechas al componente avanzado de Ventas (`components/sales/DateRangeFilter.tsx` con `maxDate` al último día cerrado, flechas `<`/`>`, vista dual desktop y modal full-screen móvil `100dvh`) + diseño 100% responsivo móvil (cabecera, KPIs 2 columnas, tarjetas nativas de productos vía `ExecutiveMobileProductCards` y tarjetas de sucursales sin scroll horizontal).
 *   - [2026-12-01] Control de acceso y aislamiento estricto por rol (`ProtectedRoute` + `meta.accessScope`):
 *     abierto a `admin`, `accounting`, `supervisor` (solo su zona de 3–4 sucursales en selector, KPIs, desglose y tabla comparativa)
 *     y `manager` (bloqueado exclusivamente a su propia sucursal sin exponer otras tiendas).
 *   - [2026-12-01] Rediseño limpio y nativo SM TEG (cabecera blanca clara, controles 100% legibles y totales en tono claro sin bloques oscuros tipo IA).
 *   - [2026-12-01] Claridad de tramos multi-día (`· 2d`, `t0 → t1`) en fila maestra, aclaración de ventana en `Platillos Vendidos Relacionados`, y encabezado + resaltado de tienda activa en el panel comparativo de 15 tiendas.
 *   - [2026-12-01] Elevación de porcentajes de variación (`%`) para escaneo ejecutivo rápido:
 *     * Tarjetas de las 15 sucursales dentro de Sección 2 ahora muestran el `%` firmado en píldora destacada con código de color junto a `Dif`.
 *     * Tabla maestra de Sección 2 incluye columna dedicada `Var. %` (con total consolidado en `tfoot`) y los KPIs ejecutivos (Diferencia $, Balance 8 Carnes, Cobertura) muestran su `%` correspondiente.
 *     * Guardas matemáticas estrictas contra `theoretical <= 0.05`, `NaN`, `Infinity`, `+$0`/`-$0` y formato estricto `+$X` / `-$X` USD.
 *   - [2026-11-30] Apertura por defecto en **1 día cerrado (`Ayer 1D`)** para rapidez ejecutiva y margen visible
 *     `±1.0%` para `En Regla` (`TVF_STATUS_THRESHOLDS`) reflejado en leyenda superior, filtros y colores de tarjetas.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRightLeft,
  Building2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FileSpreadsheet,
  Info,
  Printer,
  RefreshCw,
  Scale,
  Search,
} from 'lucide-react'
import FoodCostNavigationTabs from '@/components/food-cost/FoodCostNavigationTabs'
import DateRangeFilter, { type Period as SalesDatePeriod } from '@/components/sales/DateRangeFilter'
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import StoreTransferModal from '@/components/inventory/StoreTransferModal'
import SurpriseLoader from '@/components/SurpriseLoader'
import ExecutiveMobileProductCards from '@/components/food-cost/ExecutiveMobileProductCards'
import {
  ExecutiveDishesPanel,
  ExecutiveStoresRankingPanel,
  StatusPill,
} from '@/components/food-cost/ExecutiveDishesAndStoresPanels'
import { useLanguage } from '@/lib/i18n'
import { formatIsoToUsDate, formatIsoToUsShort } from '@/lib/us-date-format'
import type {
  ExecutiveProductCategory,
  ExecutiveProductComparisonRow,
  ExecutiveTheoreticalVsPhysicalReport,
} from '@/lib/inventory/executive-theoretical-vs-physical'
import {
  evaluateTvfStatusByPct,
  TVF_STATUS_THRESHOLDS,
  type TvfStatusThresholds,
  type VarianceHealthStatus,
} from '@/lib/inventory/tvf-status-thresholds'

function computeClosedBusinessDateLA(daysBackFromToday = 1): string {
  const now = new Date()
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const get = (tp: string) => parts.find((p) => p.type === tp)?.value || '00'
  const y = Number(get('year'))
  const m = Number(get('month'))
  const d = Number(get('day'))
  const hr = Number(get('hour'))
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
  if (hr < 6) dt.setUTCDate(dt.getUTCDate() - 1)
  dt.setUTCDate(dt.getUTCDate() - daysBackFromToday)
  return dt.toISOString().slice(0, 10)
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const dt = new Date(`${iso}T12:00:00Z`)
  dt.setUTCDate(dt.getUTCDate() + deltaDays)
  return dt.toISOString().slice(0, 10)
}

function fmtUsd(val: number, decimals = 0): string {
  if (!Number.isFinite(val)) return decimals === 0 ? '$0' : `$${(0).toFixed(decimals)}`
  const threshold = decimals === 0 ? 0.5 : Math.pow(10, -decimals) / 2
  if (Math.abs(val) < threshold) {
    return decimals === 0 ? '$0' : `$${(0).toFixed(decimals)}`
  }
  const abs = Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
  return `${val < 0 ? '-' : ''}$${abs}`
}

function fmtSignedUsd(val: number, decimals = 0): string {
  if (!Number.isFinite(val)) return decimals === 0 ? '$0' : `$${(0).toFixed(decimals)}`
  const threshold = decimals === 0 ? 0.5 : Math.pow(10, -decimals) / 2
  if (Math.abs(val) < threshold) {
    return decimals === 0 ? '$0' : `$${(0).toFixed(decimals)}`
  }
  const abs = Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
  return `${val > 0 ? '+' : '-'}$${abs}`
}

function fmtSignedNum(val: number, decimals = 1): string {
  if (!Number.isFinite(val)) return '0'
  const threshold = decimals === 0 ? 0.5 : Math.pow(10, -decimals) / 2
  if (Math.abs(val) < threshold) return '0'
  const abs = Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
  return `${val > 0 ? '+' : '-'}${abs}`
}

function computeSafeDiffPct(
  theoretical: number | null | undefined,
  actual: number | null | undefined,
  backendDiffPct?: number | null
): number | null {
  if (typeof backendDiffPct === 'number' && Number.isFinite(backendDiffPct)) {
    return backendDiffPct
  }
  if (
    typeof theoretical !== 'number' ||
    typeof actual !== 'number' ||
    !Number.isFinite(theoretical) ||
    !Number.isFinite(actual) ||
    theoretical <= 0.05
  ) {
    return null
  }
  const pct = ((actual - theoretical) / theoretical) * 100
  if (!Number.isFinite(pct)) return null
  return Math.round(pct * 10) / 10
}

function fmtSignedPct(val: number | null | undefined, decimals = 1): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—'
  const threshold = decimals === 0 ? 0.5 : Math.pow(10, -decimals) / 2
  if (Math.abs(val) < threshold) {
    return `${(0).toFixed(decimals)}%`
  }
  const abs = Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
  return `${val > 0 ? '+' : '-'}${abs}%`
}

function getVariancePctBadgeStyle(
  pct: number | null,
  status?: VarianceHealthStatus,
  darkSurface = false,
  thresholds: TvfStatusThresholds = TVF_STATUS_THRESHOLDS
): string {
  if (pct === null || !Number.isFinite(pct)) {
    return 'text-slate-400 dark:text-slate-500'
  }
  const effectiveStatus: VarianceHealthStatus =
    status ?? evaluateTvfStatusByPct({ hasMeasuredSpan: true, diffPct: pct }, thresholds)
  if (effectiveStatus === 'critical') {
    return darkSurface ? 'text-rose-300' : 'text-rose-600 dark:text-rose-400'
  }
  if (effectiveStatus === 'warning') {
    return darkSurface ? 'text-amber-300' : 'text-amber-700 dark:text-amber-400'
  }
  if (effectiveStatus === 'negative_consumption') {
    return darkSurface ? 'text-purple-300' : 'text-purple-700 dark:text-purple-300'
  }
  if (effectiveStatus === 'saving') {
    return darkSurface ? 'text-slate-300' : 'text-slate-600 dark:text-slate-300'
  }
  return darkSurface ? 'text-slate-400' : 'text-slate-500 dark:text-slate-400'
}

function VariancePctBadge({
  pct,
  status,
  thresholds = TVF_STATUS_THRESHOLDS,
  titleNoBaseline,
  size = 'md',
  darkSurface = false,
}: {
  pct: number | null
  status?: VarianceHealthStatus
  thresholds?: TvfStatusThresholds
  titleNoBaseline?: string
  size?: 'sm' | 'md'
  darkSurface?: boolean
}) {
  const isMissing = pct === null || !Number.isFinite(pct)
  const sizeClasses = size === 'sm' ? 'text-[11px]' : 'text-xs'
  return (
    <span
      title={isMissing ? titleNoBaseline : undefined}
      className={`inline-flex items-center justify-center font-bold tabular-nums whitespace-nowrap leading-tight ${sizeClasses} ${getVariancePctBadgeStyle(
        pct,
        status,
        darkSurface,
        thresholds
      )}`}
    >
      {fmtSignedPct(pct, 1)}
    </span>
  )
}

function escapeCsvCell(raw: unknown): string {
  const s = String(raw ?? '')
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`
  }
  return safe
}

const TVF_ALLOWED_PAGE_ROLES = [
  'admin',
  'administrador',
  'accounting',
  'contador',
  'supervisor',
  'manager',
  'gerente',
  'general_manager',
]

function ExecutiveTheoreticalVsPhysicalContent() {
  const { t, language } = useLanguage()
  const { user: authUser, loading: authLoading } = useAuth()
  const isEn = language === 'en'
  const authRole = String(authUser?.role || '').trim().toLowerCase()
  const isAuthManager = authRole === 'manager' || authRole === 'gerente' || authRole === 'general_manager'
  const isAuthSupervisor = authRole === 'supervisor'

  const rawClosedYesterday = useMemo(() => computeClosedBusinessDateLA(1), [])
  const isYesterdaySaturday = useMemo(
    () => new Date(`${rawClosedYesterday}T12:00:00Z`).getUTCDay() === 6,
    [rawClosedYesterday]
  )
  const defaultEnd = useMemo(
    () => (isYesterdaySaturday ? shiftIsoDate(rawClosedYesterday, -1) : rawClosedYesterday),
    [rawClosedYesterday, isYesterdaySaturday]
  )
  const defaultStart = defaultEnd

  const [storeId, setStoreId] = useState<string>('all')
  const [readyToFetch, setReadyToFetch] = useState<boolean>(false)
  const [showTransferModal, setShowTransferModal] = useState<boolean>(false)
  const [startDate, setStartDate] = useState<string>(defaultStart)
  const [endDate, setEndDate] = useState<string>(defaultEnd)
  const [period, setPeriod] = useState<SalesDatePeriod>(() =>
    isYesterdaySaturday ? 'custom' : 'yesterday'
  )

  const [categoryFilter, setCategoryFilter] = useState<'all' | ExecutiveProductCategory>('all')
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [onlySignificantVariances, setOnlySignificantVariances] = useState<boolean>(false)
  const [expandedProductIds, setExpandedProductIds] = useState<Set<string>>(new Set())

  const [report, setReport] = useState<ExecutiveTheoreticalVsPhysicalReport | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'stores' | 'products' | 'dishes'>('stores')
  const [expandedStoreSort, setExpandedStoreSort] = useState<'leak' | 'alpha'>('leak')
  const abortRef = useRef<AbortController | null>(null)
  const initializedFromUrl = useRef(false)
  const skipNextFetchStoreRef = useRef<string | null>(null)

  useEffect(() => {
    if (authLoading || initializedFromUrl.current || typeof window === 'undefined') return
    initializedFromUrl.current = true
    const sp = new URLSearchParams(window.location.search)
    const urlStore = sp.get('storeId') || sp.get('store')
    const urlStart = sp.get('startDate')
    const urlEnd = sp.get('endDate')
    const urlPeriod = sp.get('period')

    const userStoreIdStr =
      authUser?.store_id !== null && authUser?.store_id !== undefined && String(authUser.store_id).trim() !== ''
        ? String(authUser.store_id).trim()
        : null
    const hasMultiStoreScope = Array.isArray(authUser?.store_scope) && authUser.store_scope.length > 1

    let resolvedInitialStore = urlStore || 'all'
    if (isAuthManager && !hasMultiStoreScope && userStoreIdStr) {
      // Gerente de 1 sucursal: iniciar directamente en su propia tienda para evitar error 403 por links antiguos o "all"
      resolvedInitialStore = userStoreIdStr
    }
    setStoreId(resolvedInitialStore)
    if (resolvedInitialStore !== 'all') {
      setActiveTab('products')
    }

    if (urlStart && /^\d{4}-\d{2}-\d{2}$/.test(urlStart) && urlEnd && /^\d{4}-\d{2}-\d{2}$/.test(urlEnd) && urlStart <= urlEnd) {
      const clampedEnd = urlEnd > rawClosedYesterday ? rawClosedYesterday : urlEnd
      const safeRawStart = urlStart > clampedEnd ? clampedEnd : urlStart
      const sMs = new Date(`${safeRawStart}T12:00:00Z`).getTime()
      const eMs = new Date(`${clampedEnd}T12:00:00Z`).getTime()
      const spanDays = Math.round((eMs - sMs) / 86_400_000) + 1
      const maxDays = resolvedInitialStore.toLowerCase() === 'all' ? 35 : 65
      const safeStart = spanDays > maxDays ? shiftIsoDate(clampedEnd, -(maxDays - 1)) : safeRawStart
      setStartDate(safeStart)
      setEndDate(clampedEnd)
      if (
        urlPeriod &&
        ['yesterday', 'week', 'last_week', 'last_7', 'month', 'last_month', 'custom'].includes(urlPeriod)
      ) {
        setPeriod(urlPeriod as SalesDatePeriod)
      } else if (clampedEnd === rawClosedYesterday && safeStart === rawClosedYesterday) {
        setPeriod('yesterday')
      } else if (clampedEnd === rawClosedYesterday && safeStart === shiftIsoDate(rawClosedYesterday, -6)) {
        setPeriod('last_7')
      } else {
        setPeriod('custom')
      }
    }
    setReadyToFetch(true)
  }, [authLoading, authUser, isAuthManager, rawClosedYesterday])

  const loadReport = useCallback(async (targetStore: string, sDate: string, eDate: string) => {
    if (abortRef.current) abortRef.current.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setLoading(true)
    setErrorMsg(null)

    try {
      const qs = new URLSearchParams({
        storeId: targetStore,
        startDate: sDate,
        endDate: eDate,
      })
      const headers: Record<string, string> = {}
      if (typeof window !== 'undefined') {
        const token = window.localStorage.getItem('teg_token')
        if (token) headers['Authorization'] = `Bearer ${token}`
      }
      const res = await fetch(`/api/food-cost/teorico-vs-fisico?${qs.toString()}`, {
        signal: ctrl.signal,
        cache: 'no-store',
        credentials: 'include',
        headers,
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json) {
        throw new Error(json?.error || `HTTP ${res.status}`)
      }
      const parsed = json as ExecutiveTheoreticalVsPhysicalReport
      setReport(parsed)
      if (parsed?.meta?.storeId && parsed.meta.storeId !== targetStore) {
        skipNextFetchStoreRef.current = parsed.meta.storeId
        setStoreId(parsed.meta.storeId)
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      setErrorMsg(err?.message || 'Error')
    } finally {
      if (abortRef.current === ctrl) {
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!readyToFetch) return
    if (skipNextFetchStoreRef.current && skipNextFetchStoreRef.current === storeId) {
      skipNextFetchStoreRef.current = null
      return
    }
    loadReport(storeId, startDate, endDate)
    return () => {
      if (abortRef.current) abortRef.current.abort()
    }
  }, [readyToFetch, storeId, startDate, endDate, loadReport])

  const maxAllowedDays = storeId.toLowerCase() === 'all' ? 35 : 65

  const handleDateRangeChange = (nextPeriod: SalesDatePeriod | string, nextStart: string, nextEnd: string) => {
    if (!nextStart || !nextEnd || nextStart > nextEnd) return
    const clampedEnd = nextEnd > rawClosedYesterday ? rawClosedYesterday : nextEnd
    const clampedStart = nextStart > clampedEnd ? clampedEnd : nextStart
    const sMs = new Date(`${clampedStart}T12:00:00Z`).getTime()
    const eMs = new Date(`${clampedEnd}T12:00:00Z`).getTime()
    const spanDays = Math.round((eMs - sMs) / 86_400_000) + 1
    if (spanDays > maxAllowedDays) {
      setErrorMsg(t('food_cost.max_range_exceeded').replace('{max}', String(maxAllowedDays)))
      return
    }
    setErrorMsg(null)
    setPeriod(nextPeriod as SalesDatePeriod)
    setStartDate(clampedStart)
    setEndDate(clampedEnd)
  }

  const handleShiftDateWindow = (direction: -1 | 1) => {
    const sMs = new Date(`${startDate}T12:00:00Z`).getTime()
    const eMs = new Date(`${endDate}T12:00:00Z`).getTime()
    const spanDays = Math.max(1, Math.round((eMs - sMs) / 86_400_000) + 1)
    const step = spanDays === 1 ? direction : direction * spanDays
    let nextStart = shiftIsoDate(startDate, step)
    let nextEnd = shiftIsoDate(endDate, step)
    if (nextEnd > rawClosedYesterday) {
      nextEnd = rawClosedYesterday
      nextStart = shiftIsoDate(nextEnd, -(spanDays - 1))
    }
    if (nextStart === startDate && nextEnd === endDate) return
    setErrorMsg(null)
    setPeriod(nextStart === rawClosedYesterday && nextEnd === rawClosedYesterday ? 'yesterday' : 'custom')
    setStartDate(nextStart)
    setEndDate(nextEnd)
  }

  const isAtLatestClosedDay = endDate >= rawClosedYesterday

  const activeQuickPreset: '1d' | '7d' | '14d' | '30d' | null =
    endDate === defaultEnd && startDate === defaultEnd
      ? '1d'
      : endDate === defaultEnd && startDate === shiftIsoDate(defaultEnd, -6)
        ? '7d'
        : endDate === defaultEnd && startDate === shiftIsoDate(defaultEnd, -13)
          ? '14d'
          : endDate === defaultEnd && startDate === shiftIsoDate(defaultEnd, -29)
            ? '30d'
            : null

  const applyQuickPreset = (preset: '1d' | '7d' | '14d' | '30d') => {
    const end = defaultEnd
    const delta = preset === '1d' ? 0 : preset === '7d' ? -6 : preset === '14d' ? -13 : -29
    const start = shiftIsoDate(end, delta)
    setErrorMsg(null)
    setStartDate(start)
    setEndDate(end)
    setPeriod(
      preset === '1d' && end === rawClosedYesterday
        ? 'yesterday'
        : preset === '7d' && end === rawClosedYesterday
          ? 'last_7'
          : 'custom'
    )
  }

  const handleStoreChange = (nextStoreId: string) => {
    setStoreId(nextStoreId)
    if (nextStoreId.toLowerCase() === 'all') {
      const sMs = new Date(`${startDate}T12:00:00Z`).getTime()
      const eMs = new Date(`${endDate}T12:00:00Z`).getTime()
      const spanDays = Math.round((eMs - sMs) / 86_400_000) + 1
      if (spanDays > 35) {
        const clampedStart = shiftIsoDate(endDate, -34)
        setStartDate(clampedStart)
        setPeriod('custom')
      }
    }
  }

  const toggleExpandProduct = (itemId: string) => {
    setExpandedProductIds((prev) => {
      const next = new Set(prev)
      if (next.has(itemId)) next.delete(itemId)
      else next.add(itemId)
      return next
    })
  }

  const filteredProducts = useMemo(() => {
    if (!report) return []
    const q = searchQuery.trim().toLowerCase()
    return report.productRows.filter((row) => {
      if (categoryFilter !== 'all' && row.category !== categoryFilter) return false
      if (onlySignificantVariances) {
        if (row.status === 'ok' || row.status === 'unmeasured') return false
      }
      if (q) {
        const hay = `${row.name} ${row.sku} ${row.relatedDishesEs} ${row.relatedDishesEn}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [report, categoryFilter, onlySignificantVariances, searchQuery])

  const filteredTotals = useMemo(() => {
    return filteredProducts.reduce(
      (acc, r) => {
        if (!r.hasMeasuredSpan) return acc
        acc.measuredCount += 1
        acc.theoStore += r.theoCostStoreUsd
        acc.theoBodega += r.theoCostBodegaUsd
        acc.physStore += r.physicalCostStoreUsd
        acc.physBodega += r.physicalCostBodegaUsd
        acc.diffStore += r.diffCostStoreUsd
        acc.diffBodega += r.diffCostBodegaUsd
        return acc
      },
      {
        measuredCount: 0,
        theoStore: 0,
        theoBodega: 0,
        physStore: 0,
        physBodega: 0,
        diffStore: 0,
        diffBodega: 0,
      }
    )
  }, [filteredProducts])

  const handleExportCsv = () => {
    if (!report) return
    const headers = isEn
      ? [
          'Store / Scope',
          'Start Date',
          'End Date',
          'SKU',
          'Product',
          'Category',
          'Unit',
          'Related Dishes Sold',
          'Opening Leftover',
          'Warehouse Delivered (QBO)',
          'Transfers Net',
          'Closing Leftover',
          'Theoretical Usage (Units)',
          'Actual Physical Usage (Units)',
          'Qty Difference (Units)',
          'Daily Avg Diff',
          'Base Measure',
          'Theoretical Base Qty',
          'Physical Base Qty',
          'Diff %',
          'Theoretical Cost Store (USD)',
          'Actual Cost Store (USD)',
          'Cost Difference Store (USD)',
          'Actual Oz / Taco (Calibrated)',
          'Equivalent Tacos Diff (Calibrated Scoop)',
          'Status',
        ]
      : [
          'Sucursal / Alcance',
          'Fecha Inicio',
          'Fecha Fin',
          'SKU',
          'Producto',
          'Categoría',
          'Presentación',
          'Platillos Vendidos Relacionados',
          'Sobrante Inicial',
          'Entregas Bodega (QBO)',
          'Traspasos Netos',
          'Sobrante Cierre',
          'Consumo Teórico (Unidades)',
          'Consumo Físico Real (Unidades)',
          'Diferencia Cantidad',
          'Promedio Diario Dif.',
          'Unidad Base',
          'Cantidad Base Teórica',
          'Cantidad Base Física',
          'Variación %',
          'Costo Teórico Tienda (USD)',
          'Costo Físico Tienda (USD)',
          'Diferencia Costo Tienda (USD)',
          'Onzas Reales / Taco (Calibrado)',
          'Tacos Equivalentes Dif. (Cuchara Calibrada)',
          'Estado',
        ]

    const lines = [headers.map(escapeCsvCell).join(',')]
    for (const r of filteredProducts) {
      const translatedCategory = t(`tvf.cat_${r.category}`)
        .replace(/^[^\p{L}\p{N}]+/u, '')
        .trim()
      const translatedStatus = t(`tvf.status_${r.status}`)
      const row = [
        report.meta.storeName,
        formatIsoToUsDate(report.meta.startDate),
        formatIsoToUsDate(report.meta.endDate),
        r.sku,
        r.name,
        translatedCategory,
        isEn ? r.unitLabelEn : r.unitLabelEs,
        isEn ? r.relatedDishesEn : r.relatedDishesEs,
        r.hasMeasuredSpan || r.status === 'negative_consumption' ? r.openingUnits : '',
        r.hasMeasuredSpan || r.status === 'negative_consumption' ? r.arrivedUnits : '',
        r.hasMeasuredSpan || r.status === 'negative_consumption' ? r.transferNetUnits : '',
        r.hasMeasuredSpan || r.status === 'negative_consumption' ? r.closingUnits : '',
        r.theoUnits,
        r.hasMeasuredSpan || r.status === 'negative_consumption' ? r.physicalUnits : '',
        r.hasMeasuredSpan ? r.diffUnits : '',
        r.hasMeasuredSpan ? r.diffUnitsPerDay : '',
        r.baseMeasure,
        r.theoBaseQty,
        r.hasMeasuredSpan ? r.physicalBaseQty : '',
        r.diffPct !== null && Number.isFinite(r.diffPct) ? `${r.diffPct}%` : '',
        r.theoCostStoreUsd,
        r.hasMeasuredSpan ? r.physicalCostStoreUsd : '',
        r.hasMeasuredSpan ? r.diffCostStoreUsd : '',
        r.realAvgOzPerTaco !== null ? r.realAvgOzPerTaco : '',
        r.equivTacos15Oz !== null ? r.equivTacos15Oz : '',
        translatedStatus,
      ]
      lines.push(row.map(escapeCsvCell).join(','))
    }

    const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `TacosGavilan_Teorico_vs_Fisico_${report.meta.storeId}_${report.meta.startDate}_${report.meta.endDate}.csv`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }

  const kpis = report?.kpis
  const primaryTheoCost = kpis ? kpis.theoCostStoreUsd : 0
  const primaryPhysCost = kpis ? kpis.physicalCostStoreUsd : 0
  const primaryDiffCost = kpis ? kpis.varianceCostStoreUsd : 0
  const primaryTheoPctOfSales = kpis ? kpis.theoPctOfSales : 0
  const primaryPhysPctOfSales = kpis ? kpis.physicalPctOfSales : 0
  const primaryVarPctOfSales = kpis ? kpis.variancePctOfSales : 0
  const posRecipeTheoCost = kpis?.posRecipeTheoCostStoreUsd ?? 0
  const salsabarTheoCost = kpis?.salsabarTheoCostStoreUsd ?? 0
  const posRecipeTheoPct = kpis?.posRecipeTheoPctOfSales ?? 0
  const salsabarTheoPct = kpis?.salsabarTheoPctOfSales ?? 0
  const ventasFoodCostUsd = kpis?.ventasFoodCostUsd ?? 0
  const ventasFoodCostPct = kpis?.ventasFoodCostPct ?? null
  const ventasPackagingCostUsd = kpis?.ventasPackagingCostUsd ?? 0
  const ventasPackagingPct = kpis?.ventasPackagingPct ?? null
  const ventasSalesBaseMatch =
    kpis &&
    kpis.ventasFoodCostSalesUsd > 0 &&
    kpis.matchedSpanSalesUsd > 0 &&
    Math.abs(kpis.ventasFoodCostSalesUsd - kpis.matchedSpanSalesUsd) / kpis.ventasFoodCostSalesUsd <= 0.05
  const salsabarBridgeDeltaPct =
    ventasFoodCostPct !== null ? Math.round((primaryTheoPctOfSales - ventasFoodCostPct) * 10) / 10 : null
  const salsabarBridgeDeltaUsd =
    ventasSalesBaseMatch && ventasFoodCostUsd > 0 ? Math.round(primaryTheoCost - ventasFoodCostUsd) : null
  const primaryOverallEfficiencyPct = kpis ? kpis.overallEfficiencyPct : null
  const primaryDiffPct = kpis ? computeSafeDiffPct(primaryTheoCost, primaryPhysCost) : null
  const meatsDiffPct = kpis
    ? computeSafeDiffPct(kpis.meatsSummary.theoRawLbs, kpis.meatsSummary.physicalRawLbs)
    : null
  const coveragePct =
    report && report.meta.totalActiveStoresCount > 0
      ? Math.round((report.meta.measuredStoresCount / report.meta.totalActiveStoresCount) * 100)
      : null
  const filteredTotalTheo = filteredTotals.theoStore
  const filteredTotalPhys = filteredTotals.physStore
  const filteredTotalDiff = filteredTotals.diffStore
  const filteredTotalDiffPct = computeSafeDiffPct(filteredTotalTheo, filteredTotalPhys)
  const activeThresholds = report?.meta?.statusThresholds ?? TVF_STATUS_THRESHOLDS
  const primaryDiffStatus = evaluateTvfStatusByPct(
    { hasMeasuredSpan: primaryDiffPct !== null, diffPct: primaryDiffPct },
    activeThresholds
  )
  const meatsDiffStatus = evaluateTvfStatusByPct(
    {
      hasMeasuredSpan: meatsDiffPct !== null,
      diffPct: meatsDiffPct,
      diffUnits: kpis?.meatsSummary.diffBags ?? null,
    },
    activeThresholds
  )
  const filteredTotalStatus = evaluateTvfStatusByPct(
    { hasMeasuredSpan: filteredTotalDiffPct !== null, diffPct: filteredTotalDiffPct },
    activeThresholds
  )
  const isEndSundaySingleDay =
    startDate === endDate && new Date(`${endDate}T12:00:00Z`).getUTCDay() === 0

  const accessScope: 'chain' | 'zone' | 'store' =
    report?.meta?.accessScope ??
    (isAuthManager ? 'store' : isAuthSupervisor ? 'zone' : 'chain')
  const scopedStoresCount = report?.storesCatalog?.length ?? report?.meta?.allowedStoreCount ?? 0
  const isSingleStoreLocked =
    accessScope === 'store' || (report !== null && report.storesCatalog.length <= 1)
  const allStoresOptionLabel =
    accessScope === 'zone'
      ? t('tvf.my_n_stores').replace('{n}', String(scopedStoresCount || ''))
      : t('tvf.all_15_stores')

  const categoryTabs: Array<{ id: 'all' | ExecutiveProductCategory; labelKey: string }> = [
    { id: 'all', labelKey: 'tvf.cat_all' },
    { id: 'meats', labelKey: 'tvf.cat_meats' },
    { id: 'tortillas_bread', labelKey: 'tvf.cat_tortillas_bread' },
    { id: 'dairy_avocado', labelKey: 'tvf.cat_dairy_avocado' },
    { id: 'rice_beans_kitchen', labelKey: 'tvf.cat_rice_beans_kitchen' },
    { id: 'aguas_champurrado', labelKey: 'tvf.cat_aguas_champurrado' },
    { id: 'salsas_produce_packaging', labelKey: 'tvf.cat_salsas_produce_packaging' },
  ]

  return (
    <div className="max-w-[1600px] mx-auto px-2.5 sm:px-6 py-4 sm:py-5 print:px-0 print:py-0">
      <div className="print:hidden">
        <FoodCostNavigationTabs
          preserveParams={{
            startDate,
            endDate,
            period,
            storeId,
          }}
        />
      </div>

      {/* CABECERA EJECUTIVA — Estilo nativo limpio SM TEG */}
      <header className="mb-4 sm:mb-5 space-y-3.5 sm:space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3.5 sm:gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div className="flex items-start gap-2.5 sm:gap-3 min-w-0">
            <span className="p-2 sm:p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-900/60 shrink-0 mt-0.5 print:hidden">
              <Scale className="w-5 h-5" />
            </span>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl md:text-2xl font-bold tracking-tight text-slate-900 dark:text-white leading-snug">
                {t('tvf.title')}
              </h1>
              <p className="text-xs md:text-sm text-slate-500 dark:text-slate-400 mt-0.5 max-w-4xl leading-relaxed">
                {t('tvf.subtitle')}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 shrink-0 print:hidden">
            <button
              type="button"
              onClick={() => setShowTransferModal(true)}
              className="col-span-2 sm:col-span-1 inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-bold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              <ArrowRightLeft className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
              <span className="truncate">{t('food_cost.store_transfers.quick_tvf_btn')}</span>
            </button>

            <button
              type="button"
              onClick={handleExportCsv}
              disabled={!report || loading}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 text-slate-700 dark:text-slate-200 text-xs font-bold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span className="truncate">{t('tvf.export_csv_btn')}</span>
            </button>

            <button
              type="button"
              onClick={() => window.print()}
              disabled={!report || loading}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 text-slate-700 dark:text-slate-200 text-xs font-bold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              <Printer className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
              <span className="truncate">{t('tvf.print_pdf_btn')}</span>
            </button>
          </div>
        </div>

        {/* BARRA DE FILTROS CLARA CON FILTROS RÁPIDOS + CALENDARIO AVANZADO DE VENTAS */}
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-3 sm:p-4 shadow-2xs flex flex-col lg:flex-row lg:flex-wrap lg:items-end gap-3 print:hidden">
          <div className="w-full lg:w-auto lg:min-w-[260px]">
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                {t('tvf.store_label')}
              </label>
              {accessScope === 'store' && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                  {t('tvf.assigned_store_only_badge')}
                </span>
              )}
              {accessScope === 'zone' && scopedStoresCount > 0 && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-bold bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
                  {t('tvf.assigned_zone_badge').replace('{n}', String(scopedStoresCount))}
                </span>
              )}
            </div>
            <div className="relative">
              <Building2 className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <select
                value={isSingleStoreLocked && report?.storesCatalog?.[0] ? String(report.storesCatalog[0].id) : storeId}
                disabled={isSingleStoreLocked}
                onChange={(e) => {
                  if (!isSingleStoreLocked) handleStoreChange(e.target.value)
                }}
                className={`w-full pl-9 pr-8 py-2.5 lg:py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base lg:text-xs font-bold focus:outline-none focus:ring-2 focus:ring-red-500 ${
                  isSingleStoreLocked ? 'opacity-90 cursor-default' : 'cursor-pointer'
                }`}
              >
                {!isSingleStoreLocked && <option value="all">{allStoresOptionLabel}</option>}
                {(report?.storesCatalog || []).map((st) => (
                  <option key={st.id} value={String(st.id)}>
                    {st.name}
                  </option>
                ))}
                {isSingleStoreLocked && (!report?.storesCatalog || report.storesCatalog.length === 0) && (
                  <option value={storeId}>{report?.meta?.storeName || t('tvf.assigned_store_only_badge')}</option>
                )}
              </select>
            </div>
          </div>

          {/* Filtros rápidos 1 clic (Ayer 1D / 7 Días / 14 Días / 30 Días) */}
          <div className="grid grid-cols-4 sm:inline-flex items-center gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-xl border border-slate-200 dark:border-slate-700 w-full sm:w-auto">
            {(['1d', '7d', '14d', '30d'] as const).map((preset) => {
              const labelKey =
                preset === '1d'
                  ? 'tvf.preset_1d'
                  : preset === '7d'
                    ? 'tvf.preset_7d'
                    : preset === '14d'
                      ? 'tvf.preset_14d'
                      : 'tvf.preset_30d'
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => applyQuickPreset(preset)}
                  className={`px-1.5 sm:px-3 py-2 sm:py-1.5 rounded-lg text-[11px] sm:text-xs font-bold transition-colors whitespace-nowrap text-center cursor-pointer ${
                    activeQuickPreset === preset
                      ? 'bg-red-600 text-white shadow-2xs'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700'
                  }`}
                >
                  {t(labelKey)}
                </button>
              )
            })}
          </div>

          {/* Calendario Avanzado (mismo componente de /ventas) + flechas día anterior / siguiente + Analizar */}
          <div className="flex items-center gap-1.5 w-full lg:w-auto">
            <button
              type="button"
              onClick={() => handleShiftDateWindow(-1)}
              disabled={loading}
              title={t('sales.prev_day')}
              aria-label={t('sales.prev_day')}
              className="p-2.5 lg:p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-40 transition-colors shrink-0 cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>

            <div className="flex-1 lg:flex-initial min-w-0">
              <DateRangeFilter
                period={period}
                startDate={startDate}
                endDate={endDate}
                maxDate={rawClosedYesterday}
                maxDays={maxAllowedDays}
                hiddenPresets={['today', 'quarter']}
                align="right"
                fullWidthMobile
                onChange={handleDateRangeChange}
              />
            </div>

            <button
              type="button"
              onClick={() => handleShiftDateWindow(1)}
              disabled={loading || isAtLatestClosedDay}
              title={t('sales.next_day')}
              aria-label={t('sales.next_day')}
              className="p-2.5 lg:p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-35 disabled:cursor-not-allowed transition-colors shrink-0 cursor-pointer"
            >
              <ChevronRight className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => loadReport(storeId, startDate, endDate)}
              disabled={loading}
              title={t('tvf.analyze_btn')}
              aria-label={t('tvf.analyze_btn')}
              className="inline-flex items-center justify-center gap-1.5 px-2.5 sm:px-4 py-2.5 lg:py-2 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-bold shadow-2xs transition-colors shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 shrink-0 ${loading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{t('tvf.analyze_btn')}</span>
            </button>
          </div>
        </div>
      </header>

      {/* AVISOS CONDICIONALES SOLO FIN DE SEMANA */}
      {(isYesterdaySaturday || new Date(`${endDate}T12:00:00Z`).getUTCDay() === 6 || isEndSundaySingleDay) && (
        <div className="mb-4 space-y-2">
          {(isYesterdaySaturday || new Date(`${endDate}T12:00:00Z`).getUTCDay() === 6) && (
            <div className="rounded-xl bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 px-4 py-2 text-xs font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-2">
              <Info className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>{t('tvf.saturday_consolidation_note')}</span>
            </div>
          )}
          {isEndSundaySingleDay && (
            <div className="rounded-xl bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 px-4 py-2 text-xs font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-2">
              <Info className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>{t('tvf.sunday_consolidation_note')}</span>
            </div>
          )}
        </div>
      )}

      {/* ESTADO DE CARGA O ERROR */}
      {loading && !report && (
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-12 text-center">
          <SurpriseLoader />
          <p className="mt-4 text-sm font-bold text-slate-600 dark:text-slate-300">
            {t('tvf.loading')}
          </p>
        </div>
      )}

      {errorMsg && (
        <div className="bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-2xl p-5 mb-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 text-rose-800 dark:text-rose-200 text-sm font-bold">
            <AlertTriangle className="w-5 h-5 shrink-0" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => loadReport(storeId, startDate, endDate)}
            className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-extrabold"
          >
            {t('tvf.retry_btn')}
          </button>
        </div>
      )}

      {report && kpis && (() => {
        const topLeaks = [...report.productRows]
          .filter((p) => p.hasMeasuredSpan && p.diffCostStoreUsd > 20)
          .sort((a, b) => b.diffCostStoreUsd - a.diffCostStoreUsd)
          .slice(0, 3)

        const jumpToProduct = (itemId: string) => {
          setCategoryFilter('all')
          setSearchQuery('')
          setOnlySignificantVariances(false)
          setExpandedProductIds(new Set([itemId]))
          setActiveTab('products')
        }

        const effectiveTab = isSingleStoreLocked && activeTab === 'stores' ? 'products' : activeTab

        return (
          <>
            {/* 4 MÉTRICAS EJECUTIVAS UNIFICADAS (CERO DUPLICACIÓN) */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
              {/* 1. Ventas Netas TOAST */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs min-w-0">
                <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 truncate">
                  {t('tvf.kpi_sales_title')}
                </div>
                <div className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white mt-1 tabular-nums">
                  {fmtUsd(report.meta.netSalesUsd, 0)}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 tabular-nums">
                  {report.meta.orderCount.toLocaleString('en-US')} {t('tvf.orders_count_fmt')} ·{' '}
                  {report.meta.measuredStoresCount}/{report.meta.totalActiveStoresCount} {t('tvf.summary_coverage_inline')}
                </div>
                {ventasPackagingPct !== null && (
                  <div className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5 tabular-nums">
                    {t('tvf.ladder_pkg_badge')}: {ventasPackagingPct.toFixed(1)}% ({fmtUsd(ventasPackagingCostUsd, 0)})
                  </div>
                )}
              </div>

              {/* 2. Food Cost Ventas (Receta — 100% igual a Dashboard de Ventas) */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs min-w-0">
                <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 truncate">
                  {t('tvf.summary_fc_ventas_title')}
                </div>
                <div className="flex items-baseline gap-2 mt-1 tabular-nums flex-wrap">
                  <span className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white">
                    {ventasFoodCostPct !== null ? `${ventasFoodCostPct.toFixed(1)}%` : `${primaryTheoPctOfSales.toFixed(1)}%`}
                  </span>
                  <span className="text-xs sm:text-sm font-semibold text-slate-500 dark:text-slate-400">
                    {fmtUsd(ventasFoodCostPct !== null ? ventasFoodCostUsd : primaryTheoCost, 0)}
                  </span>
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 tabular-nums leading-snug">
                  {t('tvf.summary_fc_expected_note')}:{' '}
                  <strong className="text-slate-700 dark:text-slate-200">
                    {Number.isFinite(primaryTheoPctOfSales) ? primaryTheoPctOfSales.toFixed(1) : '0.0'}%
                  </strong>{' '}
                  ({fmtUsd(primaryTheoCost, 0)})
                </div>
              </div>

              {/* 3. Food Cost Real (Cocina) */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs min-w-0">
                <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 truncate">
                  {t('tvf.summary_fc_real_title')}
                </div>
                <div className="flex items-baseline gap-2 mt-1 tabular-nums flex-wrap">
                  <span className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white">
                    {Number.isFinite(primaryPhysPctOfSales) ? primaryPhysPctOfSales.toFixed(1) : '0.0'}%
                  </span>
                  <span className="text-xs sm:text-sm font-semibold text-slate-500 dark:text-slate-400">
                    {fmtUsd(primaryPhysCost, 0)}
                  </span>
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-snug">
                  {t('tvf.kpi_phys_sub')}
                </div>
              </div>

              {/* 4. Fuga / Ahorro Real de Cocina */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs min-w-0">
                <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 truncate">
                  {primaryDiffCost > 0 ? t('tvf.summary_variance_title') : t('tvf.summary_variance_saving_title')}
                </div>
                <div className="flex items-baseline gap-2 mt-1 tabular-nums flex-wrap">
                  <span
                    className={`text-xl sm:text-2xl font-black ${
                      primaryDiffStatus === 'critical'
                        ? 'text-rose-600 dark:text-rose-400'
                        : primaryDiffStatus === 'warning'
                          ? 'text-amber-700 dark:text-amber-400'
                          : 'text-slate-900 dark:text-white'
                    }`}
                  >
                    {fmtSignedUsd(primaryDiffCost, 0)}
                  </span>
                  <span className="text-xs font-bold text-slate-500 dark:text-slate-400">
                    ({primaryVarPctOfSales > 0 ? '+' : ''}
                    {Number.isFinite(primaryVarPctOfSales) ? primaryVarPctOfSales.toFixed(1) : '0.0'}%)
                  </span>
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 tabular-nums leading-snug">
                  {t('tvf.st_col_efficiency')}:{' '}
                  <strong className="text-slate-700 dark:text-slate-200">
                    {primaryOverallEfficiencyPct !== null && Number.isFinite(primaryOverallEfficiencyPct)
                      ? `${primaryOverallEfficiencyPct.toFixed(1)}%`
                      : '—'}
                  </strong>
                  {' · '}
                  {t('tvf.cat_meats').replace(/^[^\p{L}\p{N}]+/u, '').split(' ')[0]}:{' '}
                  <strong className={meatsDiffStatus === 'critical' ? 'text-rose-600 dark:text-rose-400' : 'text-slate-700 dark:text-slate-200'}>
                    {fmtSignedUsd(kpis.meatsSummary.diffCostStoreUsd, 0)}
                  </strong>
                </div>
              </div>
            </div>

            {/* BARRA ULTRA-LIMPIA: TOP 3 FUGAS DEL PERIODO (CLIC DIRECTO AL PRODUCTO) */}
            {topLeaks.length > 0 && (
              <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 px-3.5 py-2.5 mb-4 flex flex-wrap items-center gap-2 text-xs print:hidden">
                <span className="font-bold text-slate-500 dark:text-slate-400 shrink-0">
                  {t('tvf.top_leaks_label')}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {topLeaks.map((item, idx) => (
                    <button
                      key={item.itemId}
                      type="button"
                      onClick={() => jumpToProduct(item.itemId)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200/80 dark:border-slate-700 text-slate-800 dark:text-slate-200 font-semibold transition-colors cursor-pointer tabular-nums"
                    >
                      <span className="text-slate-400 font-bold">{idx + 1}.</span>
                      <span>{item.name}</span>
                      <span className="font-black text-rose-600 dark:text-rose-400">
                        {fmtSignedUsd(item.diffCostStoreUsd, 0)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* 3 PESTAÑAS ENFOCADAS: UNA SOLA RESPUESTA CLARA A LA VEZ */}
            <div className="flex items-center gap-1 border-b border-slate-200 dark:border-slate-800 mb-4 overflow-x-auto print:hidden">
              {!isSingleStoreLocked && (
                <button
                  type="button"
                  onClick={() => setActiveTab('stores')}
                  className={`px-4 py-2.5 text-xs sm:text-sm font-bold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                    effectiveTab === 'stores'
                      ? 'border-red-600 text-red-600 dark:text-red-400'
                      : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                  }`}
                >
                  {t('tvf.tab_stores')} ({report.storeRows.length})
                </button>
              )}
              <button
                type="button"
                onClick={() => setActiveTab('products')}
                className={`px-4 py-2.5 text-xs sm:text-sm font-bold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  effectiveTab === 'products'
                    ? 'border-red-600 text-red-600 dark:text-red-400'
                    : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                }`}
              >
                {t('tvf.tab_products')} ({report.productRows.filter((p) => p.hasMeasuredSpan).length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('dishes')}
                className={`px-4 py-2.5 text-xs sm:text-sm font-bold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  effectiveTab === 'dishes'
                    ? 'border-red-600 text-red-600 dark:text-red-400'
                    : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                }`}
              >
                {t('tvf.tab_dishes')} ({kpis.totalFoodUnitsSold.toLocaleString('en-US')})
              </button>
            </div>

            {/* PESTAÑA 1: COMPARATIVA POR SUCURSAL (5 COLUMNAS LIMPIAS) */}
            <div className={effectiveTab === 'stores' ? 'block' : 'hidden print:block'}>
              <ExecutiveStoresRankingPanel
                storeRows={report.storeRows}
                chainVentasFoodCostPct={ventasFoodCostPct}
                chainTheoPctOfSales={primaryTheoPctOfSales}
                chainPhysicalPctOfSales={primaryPhysPctOfSales}
                selectedStoreId={storeId}
                statusThresholds={activeThresholds}
                accessScope={accessScope}
                onSelectStore={(id) => {
                  if (isSingleStoreLocked) return
                  handleStoreChange(id)
                  setActiveTab('products')
                  if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' })
                }}
              />
            </div>

            {/* PESTAÑA 2: DETALLE POR PRODUCTO / INSUMO (6 COLUMNAS LIMPIAS) */}
            <div className={effectiveTab === 'products' ? 'block' : 'hidden print:block'}>
              <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden mb-6 print:shadow-none print:border-slate-300">
                <div className="p-3.5 sm:p-5 border-b border-slate-100 dark:border-slate-800">
                  <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                    <div>
                      <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                        <Scale className="w-4 h-4 text-red-600 shrink-0" />
                        <span>{t('tvf.sec_products_title')}</span>
                      </h2>
                      {/* Leyenda discreta en una línea */}
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                          <span>{t('tvf.status_ok')} (±¾ bolsa / ±{activeThresholds.okTolerancePct.toFixed(0)}%)</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-1.5 h-1.5 rounded-full bg-sky-500" />
                          <span>{t('tvf.status_saving')}</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                          <span>{t('tvf.status_warning')}</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                          <span>{t('tvf.status_critical')}</span>
                        </span>
                      </div>
                    </div>

                    {/* Buscador + filtro de solo variaciones relevantes */}
                    <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2 print:hidden">
                      <div className="relative w-full sm:w-auto sm:min-w-[230px]">
                        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          placeholder={t('tvf.search_placeholder')}
                          className="w-full pl-9 pr-3 py-2 sm:py-1.5 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-base sm:text-xs font-medium text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-500"
                        />
                      </div>
                      <label className="inline-flex items-center gap-2 px-3 py-2 sm:py-1.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={onlySignificantVariances}
                          onChange={(e) => setOnlySignificantVariances(e.target.checked)}
                          className="rounded border-slate-300 text-red-600 focus:ring-red-500"
                        />
                        <span>{t('tvf.only_variances_toggle')}</span>
                      </label>
                    </div>
                  </div>

                  {/* Pestañas de Categoría limpias */}
                  <div className="flex items-center gap-1.5 mt-3 overflow-x-auto pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0 print:hidden">
                    {categoryTabs.map((ct) => (
                      <button
                        key={ct.id}
                        type="button"
                        onClick={() => setCategoryFilter(ct.id)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          categoryFilter === ct.id
                            ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                            : 'bg-slate-100/80 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-700'
                        }`}
                      >
                        {t(ct.labelKey)}
                      </button>
                    ))}
                  </div>
                </div>

                {/* VISTA MÓVIL NATIVA EN TARJETAS */}
                <ExecutiveMobileProductCards
                  products={filteredProducts}
                  windowDays={report.meta.windowDays}
                  storeNumericId={report.meta.storeNumericId}
                  storeName={report.meta.storeName}
                  accessScope={accessScope}
                  isSingleStoreLocked={isSingleStoreLocked}
                  activeThresholds={activeThresholds}
                  expandedProductIds={expandedProductIds}
                  onToggleExpand={toggleExpandProduct}
                  onSelectStore={(id) => {
                    handleStoreChange(id)
                    if (typeof window !== 'undefined') {
                      window.scrollTo({ top: 0, behavior: 'smooth' })
                    }
                  }}
                  totals={{
                    measuredCount: filteredTotals.measuredCount,
                    theo: filteredTotalTheo,
                    phys: filteredTotalPhys,
                    diff: filteredTotalDiff,
                    diffPct: filteredTotalDiffPct,
                    status: filteredTotalStatus,
                  }}
                />

                {/* VISTA ESCRITORIO LIMPIA — 6 COLUMNAS ESPACIOSAS */}
                <div className="hidden md:block print:block overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-slate-50/80 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-700 text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        <th className="py-3 px-4 text-left">{t('tvf.col_product')}</th>
                        <th className="py-3 px-4 text-right">{t('tvf.col_expected_combined')}</th>
                        <th className="py-3 px-4 text-right">{t('tvf.col_actual_combined')}</th>
                        <th className="py-3 px-4 text-right">{t('tvf.col_variance_combined')}</th>
                        <th className="py-3 px-4 text-right">{t('tvf.col_impact_usd')}</th>
                        <th className="py-3 px-4 text-right">{t('tvf.col_status')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {filteredProducts.length === 0 && (
                        <tr>
                          <td
                            colSpan={6}
                            className="py-8 px-4 text-center text-xs font-semibold text-slate-500 dark:text-slate-400"
                          >
                            {t('tvf.no_matching_products')}
                          </td>
                        </tr>
                      )}
                      {filteredProducts.map((r: ExecutiveProductComparisonRow) => {
                        const isExpanded = expandedProductIds.has(r.itemId)
                        const unitLabel = isEn ? r.unitLabelEn : r.unitLabelEs
                        const compNote = isEn ? r.comparisonNoteEn : r.comparisonNoteEs
                        const theoCostVal = r.theoCostStoreUsd
                        const physCostVal = r.physicalCostStoreUsd
                        const diffCostPrimary = r.diffCostStoreUsd
                        const rowDiffPct = r.hasMeasuredSpan
                          ? computeSafeDiffPct(r.theoUnits, r.physicalUnits, r.diffPct)
                          : null
                        const hasSpanMismatch =
                          (r.hasMeasuredSpan || r.status === 'negative_consumption') &&
                          Math.abs(r.spanDaysAvg - report.meta.windowDays) >= 0.4
                        const spanDaysLabel = Number.isInteger(r.spanDaysAvg)
                          ? String(r.spanDaysAvg)
                          : r.spanDaysAvg.toFixed(1)
                        const spanTooltip =
                          hasSpanMismatch && r.anchorStart && r.anchorEnd
                            ? t('tvf.span_mismatch_tooltip')
                                .replace('{t0}', formatIsoToUsDate(r.anchorStart))
                                .replace('{t1}', formatIsoToUsDate(r.anchorEnd))
                                .replace('{span}', spanDaysLabel)
                                .replace('{window}', String(report.meta.windowDays))
                            : undefined

                        const sortedCells =
                          expandedStoreSort === 'leak'
                            ? [...r.perStoreBreakdown].sort((a, b) => (b.diffCostStoreUsd ?? -999999) - (a.diffCostStoreUsd ?? -999999))
                            : r.perStoreBreakdown

                        return (
                          <React.Fragment key={r.itemId}>
                            <tr className="transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                              {/* 1. Producto */}
                              <td className="py-3.5 px-4 align-top">
                                <div className="font-bold text-slate-900 dark:text-white text-sm">
                                  {r.name}
                                </div>
                                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                  {unitLabel} · {fmtUsd(r.unitCostStoreUsd, 2)}
                                  {r.isMeat ? ` · ${t('tvf.yield_short')} ${r.yieldPct}%` : ''}
                                  {hasSpanMismatch && (
                                    <span title={spanTooltip} className="ml-1.5 text-amber-700 dark:text-amber-400 font-semibold">
                                      · {spanDaysLabel}{t('tvf.days_span_short')}
                                    </span>
                                  )}
                                </div>
                                <div className="mt-1 flex items-center gap-2 print:hidden">
                                  <button
                                    type="button"
                                    onClick={() => toggleExpandProduct(r.itemId)}
                                    className="inline-flex items-center gap-0.5 text-[11px] font-bold text-red-600 dark:text-red-400 hover:underline cursor-pointer"
                                  >
                                    {isExpanded ? (
                                      <>
                                        <ChevronUp className="w-3.5 h-3.5" />
                                        <span>
                                          {r.perStoreBreakdown.length === 1
                                            ? t('tvf.hide_single_store_btn')
                                            : t('tvf.hide_15_stores_btn')}
                                        </span>
                                      </>
                                    ) : (
                                      <>
                                        <ChevronDown className="w-3.5 h-3.5" />
                                        <span>
                                          {r.perStoreBreakdown.length === 1
                                            ? t('tvf.view_single_store_btn')
                                            : t('tvf.view_n_stores_btn').replace('{n}', String(r.perStoreBreakdown.length))}
                                        </span>
                                      </>
                                    )}
                                  </button>
                                </div>
                              </td>

                              {/* 2. Debió Usar (TOAST): Cantidad + Costo */}
                              <td className="py-3.5 px-4 text-right align-top whitespace-nowrap tabular-nums">
                                <div className="font-bold text-slate-900 dark:text-white">
                                  {r.theoUnits.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                                </div>
                                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                  {fmtUsd(theoCostVal, 0)}
                                </div>
                              </td>

                              {/* 3. Usó Real (Cocina): Cantidad + Costo + Fórmula */}
                              <td className="py-3.5 px-4 text-right align-top whitespace-nowrap tabular-nums">
                                {r.hasMeasuredSpan ? (
                                  <>
                                    <div className="font-bold text-slate-900 dark:text-white">
                                      {r.physicalUnits.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                                    </div>
                                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                      {fmtUsd(physCostVal, 0)} · ({r.openingUnits}+{r.arrivedUnits}−{r.closingUnits})
                                    </div>
                                  </>
                                ) : r.status === 'negative_consumption' ? (
                                  <div className="font-bold text-purple-700 dark:text-purple-300">
                                    {r.physicalUnits.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                                  </div>
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </td>

                              {/* 4. Diferencia (Cantidad y %) */}
                              <td className="py-3.5 px-4 text-right align-top whitespace-nowrap tabular-nums">
                                {r.hasMeasuredSpan ? (
                                  <>
                                    <div className="font-bold text-slate-800 dark:text-slate-200">
                                      {fmtSignedNum(r.diffUnits, 1)}
                                    </div>
                                    <div>
                                      <VariancePctBadge
                                        pct={rowDiffPct}
                                        status={r.status}
                                        thresholds={activeThresholds}
                                        titleNoBaseline={t('tvf.pct_no_baseline_tooltip')}
                                        size="sm"
                                      />
                                    </div>
                                  </>
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </td>

                              {/* 5. Impacto ($) */}
                              <td className="py-3.5 px-4 text-right align-top whitespace-nowrap tabular-nums">
                                {r.hasMeasuredSpan ? (
                                  <div
                                    className={`text-sm font-black ${
                                      r.status === 'critical'
                                        ? 'text-rose-600 dark:text-rose-400'
                                        : r.status === 'warning'
                                          ? 'text-amber-700 dark:text-amber-400'
                                          : 'text-slate-800 dark:text-slate-200'
                                    }`}
                                  >
                                    {fmtSignedUsd(diffCostPrimary, 0)}
                                  </div>
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </td>

                              {/* 6. Estado + Porción discreta */}
                              <td className="py-3.5 px-4 text-right align-top">
                                <div className="flex justify-end">
                                  <StatusPill status={r.status} />
                                </div>
                                {compNote && (
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 max-w-[230px] ml-auto leading-snug">
                                    {compNote}
                                  </div>
                                )}
                              </td>
                            </tr>

                            {/* DESGLOSE EXPANDIBLE DE LAS 15 TIENDAS (ORDENADO MAYOR FUGA PRIMERO POR DEFECTO) */}
                            {isExpanded && (
                              <tr className="bg-slate-50/70 dark:bg-slate-950/50 print:hidden">
                                <td colSpan={6} className="p-4">
                                  {r.perStoreBreakdown.length > 1 && (
                                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                      <span className="font-semibold text-slate-500 dark:text-slate-400">
                                        {report.meta.storeNumericId !== null
                                          ? (accessScope === 'zone'
                                              ? t('tvf.zone_comparison_banner')
                                              : t('tvf.chain_comparison_banner')
                                            )
                                              .replace('{n}', String(r.perStoreBreakdown.length))
                                              .replace('{store}', report.meta.storeName)
                                          : `${r.name} · ${r.perStoreBreakdown.length} ${t('tvf.summary_coverage_inline')}`}
                                      </span>
                                      <div className="inline-flex rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-0.5">
                                        <button
                                          type="button"
                                          onClick={() => setExpandedStoreSort('leak')}
                                          className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                                            expandedStoreSort === 'leak'
                                              ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                                              : 'text-slate-500 dark:text-slate-400 hover:text-slate-800'
                                          }`}
                                        >
                                          {t('tvf.sort_by_leak')}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setExpandedStoreSort('alpha')}
                                          className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                                            expandedStoreSort === 'alpha'
                                              ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                                              : 'text-slate-500 dark:text-slate-400 hover:text-slate-800'
                                          }`}
                                        >
                                          {t('tvf.sort_alpha')}
                                        </button>
                                      </div>
                                    </div>
                                  )}

                                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
                                    {sortedCells.map((cell) => {
                                      const isActiveStore =
                                        report.meta.storeNumericId !== null && cell.storeId === report.meta.storeNumericId
                                      const cellDiffUnits = cell.diffUnits ?? 0
                                      const cellDiffUsd = cell.diffCostStoreUsd ?? 0
                                      const cellDiffPct = cell.hasMeasuredSpan
                                        ? computeSafeDiffPct(cell.theoUnits, cell.physicalUnits, cell.diffPct)
                                        : null
                                      const cellDiffColor =
                                        cell.status === 'critical'
                                          ? 'text-rose-600 dark:text-rose-400'
                                          : cell.status === 'warning'
                                            ? 'text-amber-700 dark:text-amber-400'
                                            : 'text-slate-700 dark:text-slate-300'
                                      const cardBorderAccent = isActiveStore
                                        ? 'border-red-500 ring-2 ring-red-500/20'
                                        : cell.status === 'critical'
                                          ? 'border-slate-200 dark:border-slate-800 border-l-2 border-l-rose-400 hover:border-slate-300'
                                          : 'border-slate-200 dark:border-slate-800 hover:border-slate-300'
                                      return (
                                        <div
                                          key={cell.storeId}
                                          onClick={() => {
                                            if (isSingleStoreLocked) return
                                            handleStoreChange(String(cell.storeId))
                                            if (typeof window !== 'undefined') {
                                              window.scrollTo({ top: 0, behavior: 'smooth' })
                                            }
                                          }}
                                          className={`${isSingleStoreLocked ? '' : 'cursor-pointer '}rounded-xl bg-white dark:bg-slate-900 border ${cardBorderAccent} p-3 transition-colors`}
                                        >
                                          <div className="flex items-center justify-between gap-2">
                                            <span className="font-bold text-xs text-slate-900 dark:text-white truncate" title={cell.storeName}>
                                              {cell.storeName}
                                            </span>
                                            <StatusPill status={cell.status} compact />
                                          </div>
                                          {cell.hasMeasuredSpan ? (
                                            <div className="mt-2 text-[11px] space-y-1 text-slate-600 dark:text-slate-300 tabular-nums">
                                              <div>
                                                {t('tvf.card_pos_short')} <strong>{cell.theoUnits.toFixed(1)}</strong>{' '}
                                                {t('tvf.card_actual_short')}{' '}
                                                <strong>
                                                  {cell.physicalUnits !== null && Number.isFinite(cell.physicalUnits)
                                                    ? cell.physicalUnits.toFixed(1)
                                                    : '—'}
                                                </strong>
                                              </div>
                                              <div className="text-[10px] text-slate-400 dark:text-slate-500">
                                                ({cell.openingUnits ?? 0} + {cell.arrivedUnits}
                                                {Math.abs(cell.transferNetUnits || 0) > 0.01
                                                  ? ` ${(cell.transferNetUnits || 0) > 0 ? '+' : ''}${Math.round(cell.transferNetUnits || 0)}`
                                                  : ''}{' '}
                                                − {cell.closingUnits ?? 0})
                                              </div>
                                              <div className="pt-1.5 mt-1 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-1.5">
                                                <span className={`font-bold ${cellDiffColor}`}>
                                                  {fmtSignedNum(cellDiffUnits, 1)} ({fmtSignedUsd(cellDiffUsd, 0)})
                                                </span>
                                                <VariancePctBadge
                                                  pct={cellDiffPct}
                                                  status={cell.status}
                                                  thresholds={activeThresholds}
                                                  titleNoBaseline={t('tvf.pct_no_baseline_tooltip')}
                                                  size="sm"
                                                />
                                              </div>
                                            </div>
                                          ) : cell.status === 'negative_consumption' ? (
                                            <div className="mt-2 text-[11px] text-purple-700 dark:text-purple-300 font-semibold tabular-nums">
                                              {cell.physicalUnits !== null ? cell.physicalUnits.toFixed(1) : '—'} · {t('tvf.negative_hint')}
                                            </div>
                                          ) : (
                                            <div className="mt-2 text-[11px] text-slate-400">
                                              {t('tvf.status_unmeasured')}
                                            </div>
                                          )}
                                        </div>
                                      )
                                    })}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        )
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-slate-50 dark:bg-slate-800/80 text-slate-900 dark:text-white border-t border-slate-200 dark:border-slate-700 font-bold text-xs tabular-nums">
                        <td className="py-3.5 px-4">
                          {t('tvf.total_measured_row')} ({filteredTotals.measuredCount})
                        </td>
                        <td className="py-3.5 px-4 text-right">{fmtUsd(filteredTotalTheo, 0)}</td>
                        <td className="py-3.5 px-4 text-right">{fmtUsd(filteredTotalPhys, 0)}</td>
                        <td className="py-3.5 px-4 text-right">
                          <VariancePctBadge
                            pct={filteredTotalDiffPct}
                            status={filteredTotalStatus}
                            thresholds={activeThresholds}
                            titleNoBaseline={t('tvf.pct_no_baseline_tooltip')}
                            size="sm"
                          />
                        </td>
                        <td
                          className={`py-3.5 px-4 text-right text-sm font-black ${
                            filteredTotalStatus === 'critical'
                              ? 'text-rose-600 dark:text-rose-400'
                              : filteredTotalStatus === 'warning'
                                ? 'text-amber-700 dark:text-amber-400'
                                : 'text-slate-900 dark:text-white'
                          }`}
                        >
                          {fmtSignedUsd(filteredTotalDiff, 0)}
                        </td>
                        <td className="py-3.5 px-4 text-right">
                          <StatusPill status={filteredTotalStatus} />
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </section>
            </div>

            {/* PESTAÑA 3: PLATILLOS VENDIDOS EN TOAST (10 FAMILIAS) */}
            <div className={effectiveTab === 'dishes' ? 'block' : 'hidden print:block'}>
              <ExecutiveDishesPanel dishFamilies={report.dishFamilies} />
            </div>
          </>
        )
      })()}

      <StoreTransferModal
        isOpen={showTransferModal}
        onClose={() => setShowTransferModal(false)}
        defaultStoreId={
          report?.meta?.storeNumericId ?? (storeId !== 'all' && Number.isFinite(Number(storeId)) ? Number(storeId) : null)
        }
        onTransfersUpdated={() => loadReport(storeId, startDate, endDate)}
      />
    </div>
  )
}

export default function ExecutiveTheoreticalVsPhysicalPage() {
  return (
    <ProtectedRoute allowedRoles={TVF_ALLOWED_PAGE_ROLES}>
      <ExecutiveTheoreticalVsPhysicalContent />
    </ProtectedRoute>
  )
}
