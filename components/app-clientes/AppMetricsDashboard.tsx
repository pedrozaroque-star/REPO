'use client'

/**
 * @module components/app-clientes/AppMetricsDashboard
 * @description Panel Ejecutivo de Métricas de la Aplicación Móvil de Clientes ("App Clientes")
 * de **Tacos Gavilan** (`/app?v=metrics`), replicando la estructura ejecutiva, filtros de fechas
 * y claridad operativa de "Sitio Web" (`app/nueva-web/page.tsx`) bajo el estándar visual nativo SM TEG.
 *
 * @businessRules
 * - **Día Laboral Oficial**: Inicia a las `6:00 AM` y termina a las `5:59 AM` del día siguiente
 *   en `America/Los_Angeles` (Pacific Time).
 * - **Marca y Moneda Oficial**: Estrictamente **Tacos Gavilan**, moneda **`USD`**.
 * - **15 Sucursales Internas**: Panel gerencial interno con los 15 nombres operativos internos
 *   (`LA Broadway`, `LA Central`, `Slauson`, etc.) y sus entrecalles como referencia.
 * - **Protocolo Bilingüe Obligatorio (`i18n`)**: 100% de textos visibles vía `useLanguage()` (`app_metrics.*`).
 * - **Estándar Visual Nativo SM TEG**: Cero cabeceras oscuras tipo IA en modo claro, controles
 *   `<select>`/`<input>` claros y legibles, compatibilidad real con Dark Mode mediante `dark:*`,
 *   y `<SurpriseLoader />` obligatorio para estados de carga de datos.
 * - **Cero Mocks / Cero Silenciamiento de Errores**: Todo dato proviene en vivo de `GET /api/mobile/analytics`,
 *   con `AbortController` ante cambios de filtro, estado explícito de error con botón Reintentar, y
 *   refresco en segundo plano respetando `document.visibilityState` y horas muertas (`04:15–06:59 PT`).
 *
 * @dataFlow
 * - `GET /api/mobile/analytics?period=...&startDate=...&endDate=...&storeId=...&platform=...`
 *   -> `AppAnalyticsResponse` (`lib/mobile-analytics.ts`) -> KPIs, Tendencia Diaria, Regular vs Fiesta Platter,
 *   Tabla/Tarjetas de 15 Sucursales, Plataformas/Idioma/Versiones/Pantallas, Google Play & Android Vitals,
 *   Usuarios Registrados Recientes y Bitácora de Actividad Reciente.
 *
 * @notes
 * - Usa `recharts` (`ResponsiveContainer`, `BarChart`, `Bar`, `XAxis`, `YAxis`, `CartesianGrid`, `Tooltip`)
 *   para la gráfica limpia de tendencia diaria.
 * - Formatea fechas en formato estricto de EE. UU. (`MM/DD/YYYY` y `MM/DD`) vía `lib/us-date-format.ts`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertCircle,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Globe,
  Heart,
  Languages,
  Layers,
  Loader2,
  Lock,
  MapPin,
  MousePointerClick,
  Phone,
  RefreshCw,
  Search,
  ShieldCheck,
  ShoppingBag,
  Smartphone,
  Star,
  Store,
  TrendingUp,
  UserCheck,
  Users,
  UtensilsCrossed,
} from 'lucide-react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { useLanguage } from '@/lib/i18n'
import DateRangeFilter from '@/components/sales/DateRangeFilter'
import SurpriseLoader from '@/components/SurpriseLoader'
import { formatIsoToUsDate, formatIsoToUsShort } from '@/lib/us-date-format'
import {
  APP_ANALYTICS_MAX_DAYS,
  OFFICIAL_APP_STORES,
  OFFICIAL_APP_STORE_BY_ID,
  getGavilanBusinessDate,
  safePercent,
  shiftBusinessDate,
  type AppAnalyticsPeriod,
  type AppAnalyticsResponse,
  type AppPlatformFilter,
  type AppTelemetryEvent,
} from '@/lib/mobile-analytics'
import type {
  GooglePlayMetricsSnapshot,
  GooglePlayVitalMetric,
} from '@/lib/google-play-metrics'

type ChartMode = 'usage' | 'orders'

function formatUsd(val: number): string {
  const safe = Number.isFinite(val) ? val : 0
  return safe.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
}

function isPacificDeadHours(): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date())
    const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '12') % 24
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
    const totalMinutes = hour * 60 + minute
    return totalMinutes >= 4 * 60 + 15 && totalMinutes <= 6 * 60 + 59
  } catch {
    return false
  }
}

function buildAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  }
  if (typeof window !== 'undefined') {
    try {
      const token = window.localStorage.getItem('teg_token')
      if (token) {
        headers.Authorization = `Bearer ${token}`
      }
    } catch {
      // Ignore storage restrictions
    }
  }
  return headers
}

function formatLaTimestamp(iso: string, locale: 'es' | 'en', includeDate: boolean): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    const loc = locale === 'es' ? 'es-MX' : 'en-US'
    const timePart = d.toLocaleTimeString(loc, {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'America/Los_Angeles',
    })
    if (!includeDate) return timePart
    const datePart = d.toLocaleDateString('en-US', {
      month: '2-digit',
      day: '2-digit',
      timeZone: 'America/Los_Angeles',
    })
    return `${datePart} · ${timePart}`
  } catch {
    return ''
  }
}

export default function AppMetricsDashboard() {
  const { t, language } = useLanguage()

  const todayBusinessDate = useMemo(() => getGavilanBusinessDate(), [])
  const [period, setPeriod] = useState<AppAnalyticsPeriod>('last_7')
  const [startDate, setStartDate] = useState<string>(() => shiftBusinessDate(todayBusinessDate, -6))
  const [endDate, setEndDate] = useState<string>(() => todayBusinessDate)
  const [selectedStore, setSelectedStore] = useState<string>('all')
  const [selectedPlatform, setSelectedPlatform] = useState<AppPlatformFilter>('all')
  const [storeSearch, setStoreSearch] = useState<string>('')
  const [chartMode, setChartMode] = useState<ChartMode>('usage')
  const [showGoogleCatalog, setShowGoogleCatalog] = useState<boolean>(true)

  const [analytics, setAnalytics] = useState<AppAnalyticsResponse | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [isManualRefreshing, setIsManualRefreshing] = useState<boolean>(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const abortControllerRef = useRef<AbortController | null>(null)

  const effectiveToday = analytics?.todayBusinessDate || todayBusinessDate
  const isTodayOrFuture = endDate >= effectiveToday
  const isMultiDay = startDate !== endDate

  const fetchMetrics = useCallback(
    async (opts?: { fresh?: boolean; manual?: boolean }) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
      const controller = new AbortController()
      abortControllerRef.current = controller

      setLoading(true)
      if (opts?.manual) {
        setIsManualRefreshing(true)
      }
      setErrorMsg(null)

      try {
        const params = new URLSearchParams({
          period,
          startDate,
          endDate,
          storeId: selectedStore,
          platform: selectedPlatform,
        })
        if (opts?.fresh) {
          params.set('fresh', '1')
        }

        const res = await fetch(`/api/mobile/analytics?${params.toString()}`, {
          method: 'GET',
          credentials: 'include',
          cache: 'no-store',
          headers: buildAuthHeaders(),
          signal: controller.signal,
        })

        let payload: (AppAnalyticsResponse & { error?: string }) | { ok?: false; error?: string } | null = null
        try {
          payload = await res.json()
        } catch {
          payload = null
        }

        if (!res.ok || !payload || !payload.ok) {
          const serverError =
            payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
              ? payload.error
              : `HTTP ${res.status}`
          throw new Error(serverError)
        }

        if (!controller.signal.aborted) {
          setAnalytics(payload as AppAnalyticsResponse)
          setErrorMsg(null)
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') {
          return
        }
        const message = err instanceof Error && err.message ? err.message : t('app_metrics.error_generic')
        setErrorMsg(message)
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false)
          setIsManualRefreshing(false)
        }
      }
    },
    [period, startDate, endDate, selectedStore, selectedPlatform, t]
  )

  useEffect(() => {
    void fetchMetrics()
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
    }
  }, [fetchMetrics])

  // Visibility-aware periodic background refresh (respects dead hours 04:15–06:59 PT)
  useEffect(() => {
    const intervalMs = isPacificDeadHours() ? 120_000 : 60_000
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return
      }
      void fetchMetrics()
    }, intervalMs)
    return () => clearInterval(timer)
  }, [fetchMetrics])

  const handleShiftDate = (days: number) => {
    const nextStart = shiftBusinessDate(startDate, days)
    const nextEnd = shiftBusinessDate(endDate, days)
    if (days > 0 && nextEnd > effectiveToday) return
    setPeriod('custom')
    setStartDate(nextStart)
    setEndDate(nextEnd)
  }

  const getFriendlyScreenLabel = useCallback(
    (screen: string): string => {
      const norm = screen.trim().toLowerCase()
      if (norm === 'home' || norm === 'index' || norm === 'inicio') return t('app_metrics.screen_home')
      if (norm === 'menu') return t('app_metrics.screen_menu')
      if (norm === 'stores' || norm === 'locations') return t('app_metrics.screen_stores')
      if (norm === 'favorites') return t('app_metrics.screen_favorites')
      if (norm === 'account' || norm === 'profile') return t('app_metrics.screen_account')
      if (norm === 'login' || norm === 'auth') return t('app_metrics.screen_login')
      if (norm === 'order') return t('app_metrics.screen_order')
      if (norm === 'onboarding' || norm === 'stories') return t('app_metrics.screen_onboarding')
      if (norm === 'support') return t('app_metrics.screen_support')
      if (norm === 'fiesta platter' || norm === 'fiesta') return t('app_metrics.kpi_fiesta_short')
      return screen
    },
    [t]
  )

  const getEventBadgeConfig = useCallback(
    (event: AppTelemetryEvent): { label: string; className: string } => {
      switch (event) {
        case 'app_open':
          return {
            label: t('app_metrics.event_app_open'),
            className: 'bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800',
          }
        case 'screen_view':
          return {
            label: t('app_metrics.event_screen_view'),
            className: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
          }
        case 'store_view':
          return {
            label: t('app_metrics.event_store_view'),
            className: 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
          }
        case 'order_click':
          return {
            label: t('app_metrics.event_order_click'),
            className: 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
          }
        case 'fiesta_platter_click':
          return {
            label: t('app_metrics.event_fiesta_platter_click'),
            className: 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800',
          }
        case 'phone_click':
          return {
            label: t('app_metrics.event_phone_click'),
            className: 'bg-teal-50 dark:bg-teal-950/40 text-teal-700 dark:text-teal-300 border-teal-200 dark:border-teal-800',
          }
        case 'directions_click':
          return {
            label: t('app_metrics.event_directions_click'),
            className: 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800',
          }
        case 'favorite_add':
          return {
            label: t('app_metrics.event_favorite_add'),
            className: 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800',
          }
        case 'favorite_remove':
          return {
            label: t('app_metrics.event_favorite_remove'),
            className: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700',
          }
        case 'login_success':
          return {
            label: t('app_metrics.event_login_success'),
            className: 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
          }
        case 'signup_success':
          return {
            label: t('app_metrics.event_signup_success'),
            className: 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800',
          }
        case 'language_change':
          return {
            label: t('app_metrics.event_language_change'),
            className: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
          }
        case 'support_click':
          return {
            label: t('app_metrics.event_support_click'),
            className: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
          }
        default:
          return {
            label: t('app_metrics.event_generic'),
            className: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
          }
      }
    },
    [t]
  )

  const summary = analytics?.summary || {
    totalOpens: 0,
    uniqueDevices: 0,
    totalScreenViews: 0,
    registeredUsersTotal: 0,
    registeredUsersInRange: 0,
    activeDevicesTotal: 0,
    totalFavorites: 0,
    orderClicksTotal: 0,
    regularOrderClicks: 0,
    fiestaPlatterClicks: 0,
    phoneClicks: 0,
    directionsClicks: 0,
    loginEvents: 0,
    signupEvents: 0,
    conversionClickRate: 0,
    totalDigitalSalesToastOnline: 0,
    totalDigitalSalesDoorDash: 0,
  }

  const regularClickPct = safePercent(summary.regularOrderClicks, summary.orderClicksTotal, 1)
  const fiestaClickPct = safePercent(summary.fiestaPlatterClicks, summary.orderClicksTotal, 1)

  const chartData = useMemo(() => {
    const series = analytics?.dailySeries || []
    return series.map((pt) => ({
      ...pt,
      labelShort: formatIsoToUsShort(pt.date),
      regularClicks: Math.max(0, pt.orderClicks - pt.fiestaClicks),
    }))
  }, [analytics?.dailySeries])

  const hasChartActivity = useMemo(
    () =>
      chartData.some(
        (pt) =>
          pt.opens > 0 ||
          pt.uniqueDevices > 0 ||
          pt.orderClicks > 0 ||
          pt.fiestaClicks > 0 ||
          pt.newUsers > 0
      ),
    [chartData]
  )

  const visibleStores = useMemo(() => {
    const rows = analytics?.stores || []
    const q = storeSearch.trim().toLowerCase()
    return rows.filter((st) => {
      if (selectedStore !== 'all' && st.storeId !== Number(selectedStore)) {
        return false
      }
      if (!q) return true
      const meta = OFFICIAL_APP_STORE_BY_ID[st.storeId]
      const hay = `${st.name} ${st.crossStreets} ${meta?.crossStreetsEs || ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [analytics?.stores, selectedStore, storeSearch])

  const storeTotals = useMemo(() => {
    return visibleStores.reduce(
      (acc, st) => {
        acc.storeViews += st.storeViews
        acc.regularOrderClicks += st.regularOrderClicks
        acc.fiestaPlatterClicks += st.fiestaPlatterClicks
        acc.phoneClicks += st.phoneClicks
        acc.directionsClicks += st.directionsClicks
        acc.favoritesCount += st.favoritesCount
        acc.digitalSalesToastOnline += st.digitalSalesToastOnline
        acc.digitalSalesDoorDash += st.digitalSalesDoorDash
        return acc
      },
      {
        storeViews: 0,
        regularOrderClicks: 0,
        fiestaPlatterClicks: 0,
        phoneClicks: 0,
        directionsClicks: 0,
        favoritesCount: 0,
        digitalSalesToastOnline: 0,
        digitalSalesDoorDash: 0,
      }
    )
  }, [visibleStores])

  const platformRows = useMemo(() => {
    const p = analytics?.platforms
    return [
      {
        key: 'android' as const,
        label: t('app_metrics.platform_android'),
        opens: p?.android.opens || 0,
        events: p?.android.events || 0,
        uniqueDevices: p?.android.uniqueDevices || 0,
        percentage: p?.android.percentage || 0,
        barColor: 'bg-emerald-600 dark:bg-emerald-500',
        textColor: 'text-emerald-700 dark:text-emerald-400',
      },
      {
        key: 'ios' as const,
        label: t('app_metrics.platform_ios'),
        opens: p?.ios.opens || 0,
        events: p?.ios.events || 0,
        uniqueDevices: p?.ios.uniqueDevices || 0,
        percentage: p?.ios.percentage || 0,
        barColor: 'bg-blue-600 dark:bg-blue-500',
        textColor: 'text-blue-700 dark:text-blue-400',
      },
      {
        key: 'web' as const,
        label: t('app_metrics.platform_web'),
        opens: p?.web.opens || 0,
        events: p?.web.events || 0,
        uniqueDevices: p?.web.uniqueDevices || 0,
        percentage: p?.web.percentage || 0,
        barColor: 'bg-amber-500 dark:bg-amber-400',
        textColor: 'text-amber-700 dark:text-amber-400',
      },
    ]
  }, [analytics?.platforms, t])

  const lastUpdatedLabel = analytics?.meta?.generatedAt
    ? formatLaTimestamp(analytics.meta.generatedAt, language, false)
    : null

  const googlePlay: GooglePlayMetricsSnapshot | null = analytics?.googlePlay ?? null

  const vitalCards = useMemo(() => {
    if (!googlePlay?.vitals?.connected) return []
    const v = googlePlay.vitals
    const items: Array<{ key: string; label: string; metric: GooglePlayVitalMetric | null }> = [
      {
        key: 'crash',
        label: t('app_metrics.gplay_vitals_crash_rate'),
        metric: v.userPerceivedCrashRate ?? v.crashRate,
      },
      {
        key: 'anr',
        label: t('app_metrics.gplay_vitals_anr_rate'),
        metric: v.userPerceivedAnrRate ?? v.anrRate,
      },
      {
        key: 'slowStart',
        label: t('app_metrics.gplay_vitals_slow_start'),
        metric: v.slowStartRate,
      },
      {
        key: 'slowRender',
        label: t('app_metrics.gplay_vitals_slow_render'),
        metric: v.slowRenderingRate,
      },
      {
        key: 'lmk',
        label: t('app_metrics.gplay_vitals_lmk'),
        metric: v.lmkRate,
      },
      {
        key: 'wakeup',
        label: t('app_metrics.gplay_vitals_wakeup'),
        metric: v.excessiveWakeupRate,
      },
      {
        key: 'wakelock',
        label: t('app_metrics.gplay_vitals_wakelock'),
        metric: v.stuckBackgroundWakelockRate,
      },
    ]
    return items
  }, [googlePlay, t])

  return (
    <div className="w-full space-y-5 text-slate-900 dark:text-slate-100">
      {/* =====================================================================
          1. CABECERA LIMPIA NATIVA SM TEG (SIN CABECERAS OSCURAS TIPO IA)
         ===================================================================== */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-start sm:items-center gap-3 min-w-0">
            <div className="bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 rounded-xl p-2.5 shrink-0">
              <BarChart3 className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5 flex-wrap">
                <h2 className="text-xl md:text-2xl font-bold text-slate-900 dark:text-white tracking-tight">
                  {t('app_metrics.title')}
                </h2>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  {t('app_metrics.live_badge')}
                </span>
              </div>
              <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                {t('app_metrics.subtitle')}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 shrink-0">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
              <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <span>{t('app_metrics.business_day_note')}</span>
            </span>
            {lastUpdatedLabel && (
              <span className="inline-flex items-center px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 font-mono text-[11px]">
                {t('app_metrics.last_updated', { time: lastUpdatedLabel })}
              </span>
            )}
          </div>
        </div>

        {/* Barra de Filtros Blanca y 100% Legible */}
        <div className="pt-4 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {/* Navegación de Fechas + DateRangeFilter (6:00 AM PT, máx 95 días) */}
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => handleShiftDate(-1)}
                className="p-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
                title={t('app_metrics.prev_day')}
                aria-label={t('app_metrics.prev_day')}
              >
                <ChevronLeft className="w-4 h-4" />
              </button>

              <DateRangeFilter
                period={period}
                startDate={startDate}
                endDate={endDate}
                maxDays={APP_ANALYTICS_MAX_DAYS}
                maxDate={effectiveToday}
                align="left"
                onChange={(p, s, e) => {
                  setPeriod(p as AppAnalyticsPeriod)
                  setStartDate(s)
                  setEndDate(e)
                }}
              />

              <button
                type="button"
                onClick={() => handleShiftDate(1)}
                disabled={isTodayOrFuture}
                className="p-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shrink-0"
                title={t('app_metrics.next_day')}
                aria-label={t('app_metrics.next_day')}
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            {/* Selector de Sucursal (15 Tiendas Internas) */}
            <div className="relative min-w-0">
              <Store
                size={14}
                className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
              />
              <select
                value={selectedStore}
                onChange={(e) => setSelectedStore(e.target.value)}
                className="appearance-none pl-8 pr-8 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-xs font-medium cursor-pointer focus:outline-none focus:ring-2 focus:ring-red-500/30 min-w-[185px]"
              >
                <option value="all">{t('app_metrics.all_stores')}</option>
                {OFFICIAL_APP_STORES.map((s) => (
                  <option key={s.storeId} value={String(s.storeId)}>
                    {s.name}
                  </option>
                ))}
              </select>
              <ChevronDown
                size={14}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
              />
            </div>

            {/* Selector de Plataforma (Todas / Android / iOS / Web) */}
            <div className="relative min-w-0">
              <Smartphone
                size={14}
                className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
              />
              <select
                value={selectedPlatform}
                onChange={(e) => setSelectedPlatform(e.target.value as AppPlatformFilter)}
                className="appearance-none pl-8 pr-8 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-xs font-medium cursor-pointer focus:outline-none focus:ring-2 focus:ring-red-500/30 min-w-[165px]"
              >
                <option value="all">{t('app_metrics.all_platforms')}</option>
                <option value="android">{t('app_metrics.platform_android')}</option>
                <option value="ios">{t('app_metrics.platform_ios')}</option>
                <option value="web">{t('app_metrics.platform_web')}</option>
              </select>
              <ChevronDown
                size={14}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
              />
            </div>
          </div>

          {/* Botón Principal de Actualización (Rojo Corporativo SM TEG) */}
          <button
            type="button"
            onClick={() => void fetchMetrics({ fresh: true, manual: true })}
            disabled={loading}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold shadow-xs transition-colors disabled:opacity-70 cursor-pointer shrink-0"
          >
            {isManualRefreshing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" />
            )}
            <span>{isManualRefreshing ? t('app_metrics.refreshing') : t('app_metrics.refresh')}</span>
          </button>
        </div>
      </div>

      {/* =====================================================================
          2. ESTADO DE ERROR EXPLÍCITO (CERO SILENCIAMIENTO)
         ===================================================================== */}
      {errorMsg && (
        <div
          role="alert"
          className="bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-bold text-red-900 dark:text-red-200">
                {t('app_metrics.error_title')}
              </h3>
              <p className="text-xs text-red-700 dark:text-red-300 mt-0.5 break-words">{errorMsg}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void fetchMetrics({ fresh: true, manual: true })}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold transition-colors cursor-pointer shrink-0"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>{t('app_metrics.retry')}</span>
          </button>
        </div>
      )}

      {/* =====================================================================
          3. CARGA INICIAL CON SURPRISELOADER OFICIAL
         ===================================================================== */}
      {loading && !analytics ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xs">
          <SurpriseLoader
            size="md"
            message={t('app_metrics.loading_title')}
            subMessage={t('app_metrics.loading_sub')}
          />
        </div>
      ) : (
        <div className="relative space-y-5">
          {/* Overlay traslúcido con SurpriseLoader al cambiar filtros */}
          {loading && analytics && (
            <SurpriseLoader
              overlay
              size="md"
              message={t('app_metrics.reloading_filters')}
            />
          )}

          {/* =================================================================
              4. TARJETAS KPI EJECUTIVAS (4 INDICADORES CLAROS)
             ================================================================= */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 sm:gap-4">
            {/* KPI 1: Aperturas de la App */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 rounded-2xl p-4 sm:p-5 shadow-2xs">
              <div className="flex items-center justify-between gap-2 mb-2.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                  {t('app_metrics.kpi_opens_title')}
                </span>
                <div className="w-8 h-8 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 flex items-center justify-center shrink-0">
                  <Smartphone className="w-4 h-4 text-red-600 dark:text-red-400" />
                </div>
              </div>
              <div className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white tabular-nums">
                {summary.totalOpens.toLocaleString()}
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                {t('app_metrics.kpi_opens_sub')}
              </p>
              <div className="mt-3 pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-500 dark:text-slate-400">
                  {t('app_metrics.kpi_unique_devices')}:{' '}
                  <strong className="text-slate-900 dark:text-white tabular-nums">
                    {summary.uniqueDevices.toLocaleString()}
                  </strong>
                </span>
                <span className="text-slate-500 dark:text-slate-400">
                  {t('app_metrics.kpi_screen_views')}:{' '}
                  <strong className="text-slate-900 dark:text-white tabular-nums">
                    {summary.totalScreenViews.toLocaleString()}
                  </strong>
                </span>
              </div>
            </div>

            {/* KPI 2: Clics para Ordenar (Regular vs Fiesta Platter) */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 border-l-emerald-600 rounded-2xl p-4 sm:p-5 shadow-2xs">
              <div className="flex items-center justify-between gap-2 mb-2.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                  {t('app_metrics.kpi_orders_title')}
                </span>
                <div className="w-8 h-8 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900/60 flex items-center justify-center shrink-0">
                  <MousePointerClick className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                </div>
              </div>
              <div className="flex items-baseline gap-2 flex-wrap">
                <div className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {summary.orderClicksTotal.toLocaleString()}
                </div>
                <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 tabular-nums">
                  {summary.conversionClickRate}% {t('app_metrics.kpi_conversion_rate')}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                {t('app_metrics.kpi_orders_sub')}
              </p>
              <div className="mt-3 pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center gap-1.5 text-xs">
                <div className="flex-1 flex items-center justify-between px-2 py-1 rounded-lg bg-slate-50 dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700">
                  <span className="text-slate-600 dark:text-slate-300 truncate">
                    {t('app_metrics.kpi_regular_short')}
                  </span>
                  <span className="font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                    {summary.regularOrderClicks.toLocaleString()}
                  </span>
                </div>
                <div className="flex-1 flex items-center justify-between px-2 py-1 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/70">
                  <span className="text-amber-800 dark:text-amber-300 truncate">
                    {t('app_metrics.kpi_fiesta_short')}
                  </span>
                  <span className="font-semibold text-amber-800 dark:text-amber-300 tabular-nums">
                    {summary.fiestaPlatterClicks.toLocaleString()}
                  </span>
                </div>
              </div>
            </div>

            {/* KPI 3: Usuarios Registrados Reales */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 border-l-blue-600 rounded-2xl p-4 sm:p-5 shadow-2xs">
              <div className="flex items-center justify-between gap-2 mb-2.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-blue-700 dark:text-blue-400">
                  {t('app_metrics.kpi_users_title')}
                </span>
                <div className="w-8 h-8 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900/60 flex items-center justify-center shrink-0">
                  <Users className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                </div>
              </div>
              <div className="flex items-baseline gap-2 flex-wrap">
                <div className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {summary.registeredUsersTotal.toLocaleString()}
                </div>
                <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 tabular-nums">
                  {t('app_metrics.kpi_new_users_range', { count: summary.registeredUsersInRange })}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                {t('app_metrics.kpi_users_sub')}
              </p>
              <div className="mt-3 pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-500 dark:text-slate-400">
                  {t('app_metrics.kpi_favorites_total')}:{' '}
                  <strong className="text-slate-900 dark:text-white tabular-nums">
                    {summary.totalFavorites.toLocaleString()}
                  </strong>
                </span>
                <span className="text-slate-500 dark:text-slate-400">
                  {t('app_metrics.kpi_active_devices_total')}:{' '}
                  <strong className="text-slate-900 dark:text-white tabular-nums">
                    {summary.activeDevicesTotal.toLocaleString()}
                  </strong>
                </span>
              </div>
            </div>

            {/* KPI 4: Llamadas, Mapas e Inicios de Sesión */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 border-l-amber-500 rounded-2xl p-4 sm:p-5 shadow-2xs">
              <div className="flex items-center justify-between gap-2 mb-2.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-400">
                  {t('app_metrics.kpi_engagement_title')}
                </span>
                <div className="w-8 h-8 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/60 flex items-center justify-center shrink-0">
                  <MapPin className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                </div>
              </div>
              <div className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white tabular-nums">
                {(summary.phoneClicks + summary.directionsClicks).toLocaleString()}
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                {t('app_metrics.kpi_engagement_sub')}
              </p>
              <div className="mt-3 pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <Phone className="w-3 h-3 text-slate-400" />
                  {t('app_metrics.kpi_phones_label')}: <strong>{summary.phoneClicks.toLocaleString()}</strong>
                </span>
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <MapPin className="w-3 h-3 text-slate-400" />
                  {t('app_metrics.kpi_directions_label')}:{' '}
                  <strong>{summary.directionsClicks.toLocaleString()}</strong>
                </span>
              </div>
            </div>
          </div>

          {/* =================================================================
              5. GRÁFICA DE TENDENCIA DIARIA + COMPARATIVA REGULAR VS FIESTA
             ================================================================= */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
            {/* Tendencia Diaria (Recharts) */}
            <div className="xl:col-span-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-2xs flex flex-col">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
                <div>
                  <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <TrendingUp className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                    <span>{t('app_metrics.chart_title')}</span>
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {t('app_metrics.chart_subtitle')}
                  </p>
                </div>

                <div className="inline-flex items-center gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-xl border border-slate-200 dark:border-slate-700 self-start sm:self-auto">
                  <button
                    type="button"
                    onClick={() => setChartMode('usage')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                      chartMode === 'usage'
                        ? 'bg-red-600 text-white shadow-2xs'
                        : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {t('app_metrics.chart_mode_usage')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartMode('orders')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                      chartMode === 'orders'
                        ? 'bg-red-600 text-white shadow-2xs'
                        : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {t('app_metrics.chart_mode_orders')}
                  </button>
                </div>
              </div>

              {!hasChartActivity ? (
                <div className="flex-1 min-h-[250px] flex flex-col items-center justify-center text-center p-6 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-dashed border-slate-200 dark:border-slate-700">
                  <BarChart3 className="w-8 h-8 text-slate-300 dark:text-slate-600 mb-2" />
                  <p className="text-xs font-medium text-slate-500 dark:text-slate-400 max-w-sm">
                    {t('app_metrics.chart_empty')}
                  </p>
                </div>
              ) : (
                <div className="w-full h-[270px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={chartData} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" className="dark:opacity-20" />
                      <XAxis
                        dataKey="labelShort"
                        tick={{ fontSize: 11, fill: '#64748b' }}
                        tickLine={false}
                        axisLine={{ stroke: '#cbd5e1' }}
                      />
                      <YAxis
                        allowDecimals={false}
                        tick={{ fontSize: 11, fill: '#64748b' }}
                        tickLine={false}
                        axisLine={false}
                      />
                      <Tooltip
                        labelFormatter={(_, payload) => {
                          const iso = payload?.[0]?.payload?.date
                          return iso ? formatIsoToUsDate(iso) : ''
                        }}
                        contentStyle={{
                          borderRadius: '12px',
                          border: '1px solid #e2e8f0',
                          fontSize: '12px',
                          backgroundColor: '#ffffff',
                          color: '#0f172a',
                        }}
                      />
                      {chartMode === 'usage' ? (
                        <>
                          <Bar
                            dataKey="opens"
                            name={t('app_metrics.chart_series_opens')}
                            fill="#dc2626"
                            radius={[6, 6, 0, 0]}
                            maxBarSize={36}
                          />
                          <Bar
                            dataKey="uniqueDevices"
                            name={t('app_metrics.chart_series_devices')}
                            fill="#2563eb"
                            radius={[6, 6, 0, 0]}
                            maxBarSize={36}
                          />
                        </>
                      ) : (
                        <>
                          <Bar
                            dataKey="regularClicks"
                            name={t('app_metrics.chart_series_regular')}
                            fill="#059669"
                            radius={[6, 6, 0, 0]}
                            maxBarSize={36}
                          />
                          <Bar
                            dataKey="fiestaClicks"
                            name={t('app_metrics.chart_series_fiesta')}
                            fill="#d97706"
                            radius={[6, 6, 0, 0]}
                            maxBarSize={36}
                          />
                          <Bar
                            dataKey="newUsers"
                            name={t('app_metrics.chart_series_new_users')}
                            fill="#4f46e5"
                            radius={[6, 6, 0, 0]}
                            maxBarSize={36}
                          />
                        </>
                      )}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            {/* Comparativa Regular (order.online) vs Fiesta Platter (order.toasttab.com) */}
            <div className="xl:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-2xs flex flex-col justify-between gap-4">
              <div>
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <ShoppingBag className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>{t('app_metrics.channel_split_title')}</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {t('app_metrics.channel_split_subtitle')}
                </p>

                {/* Barra de proporción visual */}
                <div className="mt-4">
                  <div className="w-full h-3 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden flex">
                    {summary.orderClicksTotal > 0 ? (
                      <>
                        <div
                          className="h-full bg-emerald-600 dark:bg-emerald-500 transition-all"
                          style={{ width: `${regularClickPct}%` }}
                        />
                        <div
                          className="h-full bg-amber-500 dark:bg-amber-400 transition-all"
                          style={{ width: `${fiestaClickPct}%` }}
                        />
                      </>
                    ) : null}
                  </div>
                  {summary.orderClicksTotal === 0 && (
                    <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-2">
                      {t('app_metrics.channel_no_clicks')}
                    </p>
                  )}
                </div>

                {/* Dos tarjetas comparativas limpias */}
                <div className="mt-4 space-y-2.5">
                  <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="w-2.5 h-2.5 rounded-full bg-emerald-600 shrink-0" />
                        <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                          {t('app_metrics.channel_regular_title')}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                        {t('app_metrics.channel_regular_provider')}
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-base font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                        {summary.regularOrderClicks.toLocaleString()}
                      </div>
                      <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 tabular-nums">
                        {regularClickPct}% · {t('app_metrics.channel_clicks_unit')}
                      </div>
                    </div>
                  </div>

                  <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <UtensilsCrossed className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                          {t('app_metrics.channel_fiesta_title')}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                        {t('app_metrics.channel_fiesta_provider')}
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-base font-bold text-amber-700 dark:text-amber-400 tabular-nums">
                        {summary.fiestaPlatterClicks.toLocaleString()}
                      </div>
                      <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 tabular-nums">
                        {fiestaClickPct}% · {t('app_metrics.channel_clicks_unit')}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Resumen de otras acciones & Ventas Digitales USD */}
              <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  {t('app_metrics.channel_extra_actions')}
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="px-2.5 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800 flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400">
                      {t('app_metrics.kpi_logins_label')}
                    </span>
                    <strong className="text-slate-900 dark:text-white tabular-nums">
                      {summary.loginEvents.toLocaleString()}
                    </strong>
                  </div>
                  <div className="px-2.5 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800 flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400">
                      {t('app_metrics.stores_toast_online_short')}
                    </span>
                    <strong className="font-mono text-emerald-700 dark:text-emerald-400 tabular-nums">
                      ${formatUsd(summary.totalDigitalSalesToastOnline)}
                    </strong>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* =================================================================
              6. DESGLOSE DE LAS 15 SUCURSALES (ESCRITORIO + TARJETAS MÓVIL)
             ================================================================= */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-2xs">
            <div className="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <Store className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                  <span>{t('app_metrics.stores_title')}</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {t('app_metrics.stores_subtitle')}
                </p>
              </div>

              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={storeSearch}
                  onChange={(e) => setStoreSearch(e.target.value)}
                  placeholder={t('app_metrics.stores_search_placeholder')}
                  className="w-full pl-8 pr-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500/30"
                />
              </div>
            </div>

            {visibleStores.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                {t('app_metrics.stores_empty')}
              </div>
            ) : (
              <>
                {/* Tarjetas Nativas en Móvil (< md) */}
                <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800">
                  {visibleStores.map((st) => {
                    const meta = OFFICIAL_APP_STORE_BY_ID[st.storeId]
                    const crossStreets =
                      language === 'es' ? meta?.crossStreetsEs || st.crossStreets : st.crossStreets
                    return (
                      <div key={st.storeId} className="p-3.5 space-y-2.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-sm font-bold text-slate-900 dark:text-white truncate">
                              {st.name}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                              {crossStreets}
                            </div>
                          </div>
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-300 tabular-nums shrink-0">
                            <Heart className="w-3 h-3 text-rose-500" />
                            {st.favoritesCount}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 gap-2 text-xs">
                          <div className="bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-xl border border-slate-200/70 dark:border-slate-800">
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              {t('app_metrics.stores_col_views')}
                            </div>
                            <div className="font-semibold text-slate-900 dark:text-white mt-0.5 tabular-nums">
                              {st.storeViews.toLocaleString()}
                            </div>
                          </div>

                          <div className="bg-emerald-50/60 dark:bg-emerald-950/20 p-2.5 rounded-xl border border-emerald-200/70 dark:border-emerald-900/50">
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                              {t('app_metrics.kpi_regular_short')} / {t('app_metrics.kpi_fiesta_short')}
                            </div>
                            <div className="font-semibold text-emerald-800 dark:text-emerald-300 mt-0.5 tabular-nums">
                              {st.regularOrderClicks.toLocaleString()} / {st.fiestaPlatterClicks.toLocaleString()}
                            </div>
                          </div>

                          <div className="bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-xl border border-slate-200/70 dark:border-slate-800">
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              {t('app_metrics.stores_col_contact')}
                            </div>
                            <div className="font-medium text-slate-700 dark:text-slate-200 mt-0.5 tabular-nums">
                              {st.phoneClicks} {t('app_metrics.stores_calls_short')} · {st.directionsClicks}{' '}
                              {t('app_metrics.stores_maps_short')}
                            </div>
                          </div>

                          <div className="bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-xl border border-slate-200/70 dark:border-slate-800">
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              {t('app_metrics.stores_col_digital_sales')}
                            </div>
                            <div className="font-mono font-semibold text-slate-900 dark:text-white mt-0.5 text-[11px] tabular-nums">
                              {t('app_metrics.stores_toast_online_short')}: ${formatUsd(st.digitalSalesToastOnline)}
                            </div>
                            <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                              {t('app_metrics.stores_doordash_short')}: ${formatUsd(st.digitalSalesDoorDash)}
                            </div>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>

                {/* Tabla Completa en Escritorio (md+) */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        <th className="py-3 px-4">{t('app_metrics.stores_col_store')}</th>
                        <th className="py-3 px-3 text-center">{t('app_metrics.stores_col_views')}</th>
                        <th className="py-3 px-3 text-center text-emerald-700 dark:text-emerald-400">
                          {t('app_metrics.stores_col_regular')}
                        </th>
                        <th className="py-3 px-3 text-center text-amber-700 dark:text-amber-400">
                          {t('app_metrics.stores_col_fiesta')}
                        </th>
                        <th className="py-3 px-3 text-center">{t('app_metrics.stores_col_contact')}</th>
                        <th className="py-3 px-3 text-center">{t('app_metrics.stores_col_favorites')}</th>
                        <th className="py-3 px-4 text-right">{t('app_metrics.stores_col_digital_sales')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                      {visibleStores.map((st) => {
                        const meta = OFFICIAL_APP_STORE_BY_ID[st.storeId]
                        const crossStreets =
                          language === 'es' ? meta?.crossStreetsEs || st.crossStreets : st.crossStreets
                        return (
                          <tr
                            key={st.storeId}
                            className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                          >
                            <td className="py-3 px-4">
                              <div className="font-semibold text-slate-900 dark:text-white text-sm">
                                {st.name}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                {crossStreets}
                              </div>
                            </td>
                            <td className="py-3 px-3 text-center font-medium text-slate-700 dark:text-slate-200 tabular-nums">
                              {st.storeViews.toLocaleString()}
                            </td>
                            <td className="py-3 px-3 text-center tabular-nums">
                              {st.regularOrderClicks > 0 ? (
                                <span className="inline-flex items-center px-2.5 py-0.5 rounded-md font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                                  {st.regularOrderClicks.toLocaleString()}
                                </span>
                              ) : (
                                <span className="text-slate-300 dark:text-slate-600">0</span>
                              )}
                            </td>
                            <td className="py-3 px-3 text-center tabular-nums">
                              {st.fiestaPlatterClicks > 0 ? (
                                <span className="inline-flex items-center px-2.5 py-0.5 rounded-md font-semibold bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                                  {st.fiestaPlatterClicks.toLocaleString()}
                                </span>
                              ) : (
                                <span className="text-slate-300 dark:text-slate-600">0</span>
                              )}
                            </td>
                            <td className="py-3 px-3 text-center text-slate-600 dark:text-slate-300 tabular-nums">
                              {st.phoneClicks} / {st.directionsClicks}
                            </td>
                            <td className="py-3 px-3 text-center font-medium text-slate-700 dark:text-slate-200 tabular-nums">
                              {st.favoritesCount.toLocaleString()}
                            </td>
                            <td className="py-3 px-4 text-right font-mono">
                              <div className="font-semibold text-slate-900 dark:text-white tabular-nums">
                                ${formatUsd(st.digitalSalesToastOnline)}
                              </div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                                {t('app_metrics.stores_doordash_short')}: ${formatUsd(st.digitalSalesDoorDash)}
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-t-2 border-slate-300 dark:border-slate-700 text-xs font-bold">
                        <td className="py-3.5 px-4">
                          {t('app_metrics.stores_totals', { count: visibleStores.length })}
                        </td>
                        <td className="py-3.5 px-3 text-center tabular-nums">
                          {storeTotals.storeViews.toLocaleString()}
                        </td>
                        <td className="py-3.5 px-3 text-center text-emerald-700 dark:text-emerald-400 tabular-nums">
                          {storeTotals.regularOrderClicks.toLocaleString()}
                        </td>
                        <td className="py-3.5 px-3 text-center text-amber-700 dark:text-amber-400 tabular-nums">
                          {storeTotals.fiestaPlatterClicks.toLocaleString()}
                        </td>
                        <td className="py-3.5 px-3 text-center tabular-nums">
                          {storeTotals.phoneClicks} / {storeTotals.directionsClicks}
                        </td>
                        <td className="py-3.5 px-3 text-center tabular-nums">
                          {storeTotals.favoritesCount.toLocaleString()}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono">
                          <div className="tabular-nums">${formatUsd(storeTotals.digitalSalesToastOnline)}</div>
                          <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400 tabular-nums">
                            {t('app_metrics.stores_doordash_short')}: ${formatUsd(storeTotals.digitalSalesDoorDash)}
                          </div>
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* =================================================================
              7. PLATAFORMAS, IDIOMA, VERSIONES Y PANTALLAS MÁS VISITADAS
             ================================================================= */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Plataformas (Android / iOS / Web-PWA) + Idioma (ES / EN) + Versiones */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-2xs space-y-5">
              <div>
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <Languages className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                  <span>{t('app_metrics.platforms_title')}</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {t('app_metrics.platforms_subtitle')}
                </p>
              </div>

              {/* Barras por Plataforma */}
              <div className="space-y-3">
                {platformRows.map((row) => (
                  <div key={row.key} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-2">
                        {row.key === 'web' ? (
                          <Globe className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                        ) : (
                          <Smartphone className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                        )}
                        <span>{row.label}</span>
                      </span>
                      <span className={`font-semibold tabular-nums ${row.textColor}`}>
                        {row.opens.toLocaleString()} {t('app_metrics.sessions_label')} ·{' '}
                        {row.uniqueDevices.toLocaleString()} {t('app_metrics.devices_short')} ({row.percentage}%)
                      </span>
                    </div>
                    <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${row.barColor}`}
                        style={{ width: `${row.percentage > 0 ? Math.max(row.percentage, 3) : 0}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>

              {/* Idioma (ES / EN) */}
              <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500 mb-2.5">
                  {t('app_metrics.lang_section_title')}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="p-3 rounded-xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800/70 text-center">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-800 dark:text-amber-300">
                      {t('app_metrics.lang_es')}
                    </div>
                    <div className="text-lg font-bold text-slate-900 dark:text-white mt-0.5 tabular-nums">
                      {(analytics?.languages.es.events || 0).toLocaleString()} (
                      {analytics?.languages.es.percentage || 0}%)
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-blue-50/70 dark:bg-blue-950/20 border border-blue-200 dark:border-blue-800/70 text-center">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-blue-800 dark:text-blue-300">
                      {t('app_metrics.lang_en')}
                    </div>
                    <div className="text-lg font-bold text-slate-900 dark:text-white mt-0.5 tabular-nums">
                      {(analytics?.languages.en.events || 0).toLocaleString()} (
                      {analytics?.languages.en.percentage || 0}%)
                    </div>
                  </div>
                </div>
              </div>

              {/* Versiones Reportadas */}
              <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500 mb-2">
                  {t('app_metrics.versions_section_title')}
                </div>
                {(analytics?.appVersions || []).length === 0 ? (
                  <p className="text-xs text-slate-400 dark:text-slate-500">
                    {t('app_metrics.versions_empty')}
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {(analytics?.appVersions || []).map((ver) => (
                      <span
                        key={ver.version}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 tabular-nums"
                      >
                        <span className="font-mono font-bold">v{ver.version}</span>
                        <span className="text-slate-400">·</span>
                        <span>
                          {ver.uniqueDevices} {t('app_metrics.devices_short')} ({ver.percentage}%)
                        </span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Pantallas Más Visitadas */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-2xs flex flex-col">
              <div className="mb-4">
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <Layers className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                  <span>{t('app_metrics.screens_title')}</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {t('app_metrics.screens_subtitle')}
                </p>
              </div>

              {(analytics?.topScreens || []).length === 0 ? (
                <div className="flex-1 flex items-center justify-center py-10 text-xs text-slate-400 dark:text-slate-500 text-center">
                  {t('app_metrics.screens_empty')}
                </div>
              ) : (
                <div className="space-y-3">
                  {(analytics?.topScreens || []).map((sc) => (
                    <div key={sc.screen} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                          {getFriendlyScreenLabel(sc.screen)}
                        </span>
                        <span className="font-semibold text-slate-700 dark:text-slate-300 tabular-nums shrink-0">
                          {sc.views.toLocaleString()} ({sc.percentage}%)
                        </span>
                      </div>
                      <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-red-600 dark:bg-red-500"
                          style={{ width: `${sc.percentage > 0 ? Math.max(sc.percentage, 3) : 0}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* =================================================================
              8. GOOGLE PLAY & ANDROID VITALS (MEDICIONES OFICIALES GOOGLE)
             ================================================================= */}
          {googlePlay && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-2xs">
              <div className="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="flex items-start sm:items-center gap-3 min-w-0">
                  <div className="bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-900/60 rounded-xl p-2.5 shrink-0">
                    <ShieldCheck className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                        {t('app_metrics.gplay_title')}
                      </h3>
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                          googlePlay.apiConnected
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                            : googlePlay.storeListing.fetched
                            ? 'bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            googlePlay.apiConnected
                              ? 'bg-emerald-500'
                              : googlePlay.storeListing.fetched
                              ? 'bg-blue-500'
                              : 'bg-slate-400'
                          }`}
                        />
                        {googlePlay.apiConnected
                          ? t('app_metrics.gplay_status_connected')
                          : googlePlay.storeListing.fetched
                          ? t('app_metrics.gplay_status_public_only')
                          : t('app_metrics.gplay_status_unavailable')}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      {t('app_metrics.gplay_subtitle')}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <a
                    href={googlePlay.storeListing.storeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold transition-colors"
                  >
                    <span>{t('app_metrics.gplay_open_store')}</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                  <a
                    href={googlePlay.storeListing.consoleUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold transition-colors"
                  >
                    <span>{t('app_metrics.gplay_open_console')}</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
              </div>

              <div className="p-4 sm:p-5 space-y-5">
                {/* Capa 1: Ficha Pública Oficial en Vivo (Google Play Store) */}
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2.5">
                    {t('app_metrics.gplay_public_title')}
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {t('app_metrics.gplay_published_status')}
                      </div>
                      <div className="mt-1 flex items-center gap-1.5 text-xs font-bold">
                        {googlePlay.storeListing.published ? (
                          <>
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                            <span className="text-emerald-700 dark:text-emerald-300">
                              {t('app_metrics.gplay_published_live')}
                            </span>
                          </>
                        ) : (
                          <span className="text-slate-500 dark:text-slate-400">
                            {t('app_metrics.gplay_published_unknown')}
                          </span>
                        )}
                      </div>
                      {googlePlay.storeListing.category && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                          {googlePlay.storeListing.category}
                        </div>
                      )}
                    </div>

                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {t('app_metrics.gplay_version')}
                      </div>
                      <div className="mt-1 text-sm font-bold font-mono text-slate-900 dark:text-white">
                        {googlePlay.storeListing.version
                          ? `v${googlePlay.storeListing.version}`
                          : t('app_metrics.gplay_not_reported')}
                      </div>
                      {(googlePlay.storeListing.targetSdk || googlePlay.storeListing.minAndroidVersion) && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                          {[
                            googlePlay.storeListing.targetSdk
                              ? `API ${googlePlay.storeListing.targetSdk}`
                              : null,
                            googlePlay.storeListing.minAndroidVersion
                              ? `Android ${googlePlay.storeListing.minAndroidVersion}+`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      )}
                    </div>

                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {t('app_metrics.gplay_updated_at')}
                      </div>
                      <div className="mt-1 text-xs font-bold text-slate-900 dark:text-white">
                        {googlePlay.storeListing.updatedOn ||
                          googlePlay.storeListing.releasedOn ||
                          t('app_metrics.gplay_not_reported')}
                      </div>
                      {googlePlay.storeListing.releasedOn &&
                        googlePlay.storeListing.releasedOn !== googlePlay.storeListing.updatedOn && (
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                            {t('app_metrics.gplay_released_on')}: {googlePlay.storeListing.releasedOn}
                          </div>
                        )}
                    </div>

                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {t('app_metrics.gplay_downloads_badge')}
                      </div>
                      <div className="mt-1 text-sm font-bold text-slate-900 dark:text-white tabular-nums">
                        {googlePlay.storeListing.publicInstallsExact !== null
                          ? googlePlay.storeListing.publicInstallsExact.toLocaleString()
                          : googlePlay.storeListing.downloadsBadge || t('app_metrics.gplay_not_reported')}
                      </div>
                      {googlePlay.storeListing.downloadsBadge &&
                        googlePlay.storeListing.publicInstallsExact !== null && (
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                            {googlePlay.storeListing.downloadsBadge}
                          </div>
                        )}
                    </div>

                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {t('app_metrics.gplay_rating')}
                      </div>
                      {googlePlay.storeListing.averageRating !== null ? (
                        <>
                          <div className="mt-1 flex items-center gap-1 text-sm font-bold text-slate-900 dark:text-white tabular-nums">
                            <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-500 shrink-0" />
                            <span>
                              {googlePlay.storeListing.displayRating ||
                                googlePlay.storeListing.averageRating.toFixed(1)}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                            {t('app_metrics.gplay_reviews_count', {
                              count:
                                googlePlay.storeListing.reviewsCount ??
                                googlePlay.storeListing.ratingsCount ??
                                0,
                            })}
                          </div>
                        </>
                      ) : (
                        <div className="mt-1 text-xs font-medium text-slate-500 dark:text-slate-400">
                          {t('app_metrics.gplay_no_ratings_yet')}
                        </div>
                      )}
                    </div>
                  </div>

                  {googlePlay.storeListing.whatsNew && (
                    <div className="mt-2.5 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-800 text-xs">
                      <span className="font-semibold text-slate-700 dark:text-slate-200">
                        {t('app_metrics.gplay_whats_new')}:{' '}
                      </span>
                      <span className="text-slate-600 dark:text-slate-300">
                        {googlePlay.storeListing.whatsNew}
                      </span>
                    </div>
                  )}

                  {googlePlay.storeListing.error && (
                    <div className="mt-2.5 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-300">
                      <strong>{t('app_metrics.gplay_error_notice')}:</strong> {googlePlay.storeListing.error}
                    </div>
                  )}
                </div>

                {/* Capa 2A: Android Vitals (cuando Play Reporting API está conectada) */}
                {googlePlay.vitals.connected && (
                  <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                        {t('app_metrics.gplay_vitals_title')}
                      </h4>
                      {googlePlay.vitals.freshnessDate && (
                        <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                          {formatIsoToUsDate(googlePlay.vitals.freshnessDate)}
                        </span>
                      )}
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5">
                      {vitalCards.map((item) => {
                        const m = item.metric
                        const hasRate = m && m.ratePct !== null
                        const exceeds = m?.exceedsThreshold === true
                        return (
                          <div
                            key={item.key}
                            className={`p-3 rounded-xl border ${
                              exceeds
                                ? 'bg-red-50/70 dark:bg-red-950/30 border-red-200 dark:border-red-800'
                                : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200/80 dark:border-slate-800'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 truncate">
                                {item.label}
                              </span>
                              {m && m.exceedsThreshold !== null && (
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0 ${
                                    exceeds
                                      ? 'bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300'
                                      : 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                                  }`}
                                >
                                  {exceeds
                                    ? t('app_metrics.gplay_vitals_warning')
                                    : t('app_metrics.gplay_vitals_healthy')}
                                </span>
                              )}
                            </div>
                            <div className="text-base font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
                              {hasRate ? `${m.ratePct!.toFixed(2)}%` : t('app_metrics.gplay_not_reported')}
                            </div>
                            {m?.badBehaviorThresholdPct !== null && m?.badBehaviorThresholdPct !== undefined && (
                              <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                                {t('app_metrics.gplay_vitals_threshold', {
                                  val: `${m.badBehaviorThresholdPct}%`,
                                })}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>

                    {googlePlay.vitals.topErrorIssues.length > 0 ? (
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                          {t('app_metrics.gplay_vitals_issues')}
                        </div>
                        {googlePlay.vitals.topErrorIssues.slice(0, 5).map((issue) => (
                          <div
                            key={issue.id}
                            className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-3 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 text-[10px] font-bold">
                                  {issue.type}
                                </span>
                                <span className="font-semibold text-slate-900 dark:text-white truncate">
                                  {issue.cause || issue.location || issue.id}
                                </span>
                              </div>
                              {issue.location && issue.cause && (
                                <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5 font-mono">
                                  {issue.location}
                                </div>
                              )}
                            </div>
                            <div className="text-right shrink-0 text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                              {issue.distinctUsers !== null && (
                                <div>
                                  {t('app_metrics.gplay_users_evaluated', {
                                    count: issue.distinctUsers,
                                  })}
                                </div>
                              )}
                              {issue.errorReportCount !== null && (
                                <div className="text-slate-400">
                                  {t('app_metrics.gplay_reports_count', {
                                    count: issue.errorReportCount,
                                  })}
                                </div>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {t('app_metrics.gplay_vitals_no_issues')}
                      </p>
                    )}
                  </div>
                )}

                {/* Capa 2B: Release Track y Reseñas (Android Publisher v3) */}
                {googlePlay.publisher.connected && (
                  <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
                    {googlePlay.publisher.productionTrack && (
                      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div>
                          <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                            {t('app_metrics.gplay_track_title')}
                          </div>
                          <div className="font-bold text-slate-900 dark:text-white mt-0.5">
                            {googlePlay.publisher.productionTrack.versionName ||
                              t('app_metrics.gplay_not_reported')}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-3 tabular-nums">
                          {googlePlay.publisher.productionTrack.versionCodes.length > 0 && (
                            <span>
                              {t('app_metrics.gplay_track_version_code')}:{' '}
                              <strong className="font-mono">
                                {googlePlay.publisher.productionTrack.versionCodes.join(', ')}
                              </strong>
                            </span>
                          )}
                          {googlePlay.publisher.productionTrack.status && (
                            <span>
                              {t('app_metrics.gplay_track_status')}:{' '}
                              <strong>{googlePlay.publisher.productionTrack.status}</strong>
                            </span>
                          )}
                          {googlePlay.publisher.productionTrack.rolloutFraction !== null && (
                            <span>
                              {t('app_metrics.gplay_track_rollout')}:{' '}
                              <strong>
                                {Math.round(googlePlay.publisher.productionTrack.rolloutFraction * 100)}%
                              </strong>
                            </span>
                          )}
                        </div>
                      </div>
                    )}

                    <div>
                      <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 mb-2">
                        {t('app_metrics.gplay_reviews_title')}
                      </h4>
                      {googlePlay.publisher.reviews.length === 0 ? (
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          {t('app_metrics.gplay_reviews_empty')}
                        </p>
                      ) : (
                        <div className="space-y-2 max-h-[260px] overflow-y-auto pr-1">
                          {googlePlay.publisher.reviews.slice(0, 10).map((rev) => (
                            <div
                              key={rev.reviewId}
                              className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800 text-xs space-y-1"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-semibold text-slate-900 dark:text-white">
                                  {rev.authorName || 'Google Play'}
                                </span>
                                {rev.starRating !== null && (
                                  <span className="inline-flex items-center gap-1 font-semibold text-amber-600 dark:text-amber-400 tabular-nums">
                                    <Star className="w-3 h-3 fill-current" />
                                    {rev.starRating}/5
                                  </span>
                                )}
                              </div>
                              {rev.comment && (
                                <p className="text-slate-700 dark:text-slate-300">{rev.comment}</p>
                              )}
                              {rev.developerReply && (
                                <div className="mt-1 pl-2.5 border-l-2 border-red-400 text-[11px] text-slate-600 dark:text-slate-400">
                                  <strong>{t('app_metrics.gplay_dev_reply')}:</strong> {rev.developerReply}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Capa 2C: GCS Bulk Reports Stats (Installs, Uninstalls, Active Devices, Store Visitors) */}
                {googlePlay.gcsStats.connected && (
                  <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                      {t('app_metrics.gplay_stats_title')}
                    </h4>
                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs">
                      {[
                        {
                          label: t('app_metrics.gplay_stats_installs'),
                          val:
                            googlePlay.gcsStats.installs !== null
                              ? googlePlay.gcsStats.installs.toLocaleString()
                              : '—',
                        },
                        {
                          label: t('app_metrics.gplay_stats_uninstalls'),
                          val:
                            googlePlay.gcsStats.uninstalls !== null
                              ? googlePlay.gcsStats.uninstalls.toLocaleString()
                              : '—',
                        },
                        {
                          label: t('app_metrics.gplay_stats_upgrades'),
                          val:
                            googlePlay.gcsStats.upgrades !== null
                              ? googlePlay.gcsStats.upgrades.toLocaleString()
                              : '—',
                        },
                        {
                          label: t('app_metrics.gplay_stats_active_devices'),
                          val:
                            googlePlay.gcsStats.activeDevices !== null
                              ? googlePlay.gcsStats.activeDevices.toLocaleString()
                              : '—',
                        },
                        {
                          label: t('app_metrics.gplay_stats_store_visitors'),
                          val:
                            googlePlay.gcsStats.storeListingVisitors !== null
                              ? googlePlay.gcsStats.storeListingVisitors.toLocaleString()
                              : '—',
                        },
                        {
                          label: t('app_metrics.gplay_stats_conversion'),
                          val:
                            googlePlay.gcsStats.conversionRatePct !== null
                              ? `${googlePlay.gcsStats.conversionRatePct.toFixed(1)}%`
                              : '—',
                        },
                      ].map((stat) => (
                        <div
                          key={stat.label}
                          className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800"
                        >
                          <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 truncate">
                            {stat.label}
                          </div>
                          <div className="text-base font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
                            {stat.val}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Capa 3: Google Analytics 4 (cuando está conectado) */}
                {googlePlay.ga4.connected && (
                  <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                      {t('app_metrics.gplay_ga4_title')}
                    </h4>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          {t('app_metrics.gplay_ga4_active_users')}
                        </div>
                        <div className="text-base font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
                          {googlePlay.ga4.activeUsers !== null
                            ? googlePlay.ga4.activeUsers.toLocaleString()
                            : '—'}
                        </div>
                      </div>
                      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          {t('app_metrics.gplay_ga4_sessions')}
                        </div>
                        <div className="text-base font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
                          {googlePlay.ga4.sessions !== null
                            ? googlePlay.ga4.sessions.toLocaleString()
                            : '—'}
                        </div>
                      </div>
                      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          {t('app_metrics.gplay_ga4_screen_views')}
                        </div>
                        <div className="text-base font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
                          {googlePlay.ga4.screenPageViews !== null
                            ? googlePlay.ga4.screenPageViews.toLocaleString()
                            : '—'}
                        </div>
                      </div>
                      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                          {t('app_metrics.gplay_ga4_engagement')}
                        </div>
                        <div className="text-base font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
                          {googlePlay.ga4.engagementRatePct !== null
                            ? `${googlePlay.ga4.engagementRatePct.toFixed(1)}%`
                            : '—'}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Catálogo Transparente de Mediciones Google (En vivo hoy vs Desbloqueables por API) */}
                {googlePlay.unlockableMetrics.length > 0 && (
                  <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                          {t('app_metrics.gplay_pending_title')}
                        </h4>
                        {!googlePlay.apiConnected && (
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {t('app_metrics.gplay_pending_desc')}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowGoogleCatalog((v) => !v)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold transition-colors cursor-pointer self-start sm:self-auto shrink-0"
                      >
                        <span>
                          {showGoogleCatalog
                            ? t('app_metrics.gplay_hide_catalog')
                            : t('app_metrics.gplay_show_catalog', {
                                count: googlePlay.unlockableMetrics.filter((m) => m.availableNow).length,
                              })}
                        </span>
                        <ChevronDown
                          className={`w-3.5 h-3.5 transition-transform ${
                            showGoogleCatalog ? 'rotate-180' : ''
                          }`}
                        />
                      </button>
                    </div>

                    {googlePlay.missingConfig.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className="font-semibold text-slate-500 dark:text-slate-400">
                          {t('app_metrics.gplay_missing_config')}:
                        </span>
                        {googlePlay.missingConfig.map((envKey) => (
                          <span
                            key={envKey}
                            className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-mono text-slate-700 dark:text-slate-300"
                          >
                            {envKey}
                          </span>
                        ))}
                      </div>
                    )}

                    {showGoogleCatalog && (
                      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
                        {googlePlay.unlockableMetrics.map((item) => (
                          <div
                            key={item.id}
                            className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-800 flex flex-col justify-between gap-2 text-xs"
                          >
                            <div>
                              <div className="flex items-start justify-between gap-2">
                                <span className="font-semibold text-slate-900 dark:text-white leading-snug">
                                  {language === 'es' ? item.titleEs : item.titleEn}
                                </span>
                                <span
                                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold border shrink-0 ${
                                    item.availableNow
                                      ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                      : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                                  }`}
                                >
                                  {item.availableNow ? (
                                    <CheckCircle2 className="w-3 h-3" />
                                  ) : (
                                    <Lock className="w-3 h-3" />
                                  )}
                                  <span>
                                    {item.availableNow
                                      ? t('app_metrics.gplay_badge_live_now')
                                      : t('app_metrics.gplay_badge_unlockable')}
                                  </span>
                                </span>
                              </div>
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                                {language === 'es' ? item.descriptionEs : item.descriptionEn}
                              </p>
                            </div>
                            {!item.availableNow && item.requiredEnv.length > 0 && (
                              <div className="flex flex-wrap gap-1 pt-1 border-t border-slate-200/60 dark:border-slate-700/60">
                                {item.requiredEnv.map((envVar) => (
                                  <span
                                    key={envVar}
                                    className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 font-mono text-[10px] text-slate-600 dark:text-slate-400"
                                  >
                                    {envVar}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* =================================================================
              9. USUARIOS REGISTRADOS REALES + BITÁCORA DE ACTIVIDAD RECIENTE
             ================================================================= */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Usuarios Registrados Recientes */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-2xs flex flex-col">
              <div className="mb-4">
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <UserCheck className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                  <span>{t('app_metrics.users_panel_title')}</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {t('app_metrics.users_panel_subtitle')}
                </p>
              </div>

              {(analytics?.recentUsers || []).length === 0 ? (
                <div className="flex-1 flex items-center justify-center py-10 text-xs text-slate-400 dark:text-slate-500 text-center">
                  {t('app_metrics.users_empty')}
                </div>
              ) : (
                <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
                  {(analytics?.recentUsers || []).map((user) => (
                    <div
                      key={user.id}
                      className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold text-slate-900 dark:text-white truncate">
                          {user.displayName}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                          {user.emailMasked || user.phoneMasked || t('app_metrics.users_no_contact')}
                        </div>
                      </div>

                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          {formatIsoToUsDate(user.businessDate)}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {user.hasPhone && (
                            <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                              {t('app_metrics.users_has_phone')}
                            </span>
                          )}
                          {user.favoritesCount > 0 && (
                            <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 tabular-nums">
                              {t('app_metrics.users_favorites_badge', { count: user.favoritesCount })}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Bitácora de Actividad Reciente */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-2xs flex flex-col">
              <div className="mb-4">
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <Activity className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>{t('app_metrics.feed_title')}</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {t('app_metrics.feed_subtitle')}
                </p>
              </div>

              {(analytics?.recentEvents || []).length === 0 ? (
                <div className="flex-1 flex items-center justify-center py-10 text-xs text-slate-400 dark:text-slate-500 text-center">
                  {t('app_metrics.feed_empty')}
                </div>
              ) : (
                <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
                  {(analytics?.recentEvents || []).map((ev) => {
                    const badge = getEventBadgeConfig(ev.event)
                    const timeStr = formatLaTimestamp(ev.createdAt, language, isMultiDay)
                    return (
                      <div
                        key={ev.id}
                        className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span
                              className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border ${badge.className}`}
                            >
                              {badge.label}
                            </span>
                            {ev.storeName && (
                              <span className="font-semibold text-slate-900 dark:text-white truncate">
                                {ev.storeName}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 truncate">
                            {[
                              ev.screen ? getFriendlyScreenLabel(ev.screen) : null,
                              ev.platform.toUpperCase(),
                              ev.language.toUpperCase(),
                              ev.appVersion ? `v${ev.appVersion}` : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        </div>

                        <span className="font-mono text-[10px] text-slate-400 dark:text-slate-500 shrink-0">
                          {timeStr}
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
