'use client'

/**
 * @module components/descuentos/DiscountsKpiStrip
 * @description Tira ejecutiva de 5 KPIs para la **Auditoría de Descuentos** (`/admin/auditoria-descuentos`)
 *   de **Tacos Gavilan**, con acento corporativo `border-l-4 border-l-red-600`, métrica de
 *   `% sobre Ventas Netas` (conciliada contra `sales_daily_cache`), y tarjetas interactivas para
 *   saltar directo a **Doble Descuento** y **Radar de Riesgos (15 Días)**.
 *
 * @businessRules
 * - Cuando `focus === 'all'`, la Tarjeta 1 muestra el total general y la Tarjeta 2 muestra
 *   Ticket Promedio / Órdenes Únicas (evitando un confuso `$0.00` en "Otros Descuentos").
 * - Cuando `focus !== 'all'`, la Tarjeta 1 destaca el foco activo y la Tarjeta 2 muestra "Otros Descuentos".
 * - Una varianza absoluta `> $0.50` frente a `sales_daily_cache.discounts` se resalta en ámbar para auditoría.
 * - Todas las cifras usan `tabular-nums` en **USD**.
 *
 * @dataFlow
 * - Recibe `kpis`, conteos de Doble Descuento y Radar 15 días desde `app/admin/auditoria-descuentos/page.tsx`.
 */

import React from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Layers,
  Percent,
  Receipt,
  ShieldAlert,
  Tag,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import type { DiscountKpis, FocusValue, TabId } from './types'
import { formatCount, formatPct, formatUsd, getFocusDisplayLabel } from './utils'

export interface DiscountsKpiStripProps {
  kpis: DiscountKpis | null
  focus: FocusValue
  doubleCount: number
  doubleAmount: number
  doubleLoaded: boolean
  radarCount: number
  radarTopAmount: number
  radarLoaded: boolean
  onNavigateTab: (tab: TabId) => void
}

export default function DiscountsKpiStrip({
  kpis,
  focus,
  doubleCount,
  doubleAmount,
  doubleLoaded,
  radarCount,
  radarTopAmount,
  radarLoaded,
  onNavigateTab,
}: DiscountsKpiStripProps) {
  const { t } = useLanguage()
  const isFocused = focus !== 'all'
  const focusLabel = getFocusDisplayLabel(focus, t)

  const variance = kpis?.varianceVsCache ?? null
  const hasVarianceData = variance !== null && Number.isFinite(variance)
  const isVarianceAlert = hasVarianceData && Math.abs(variance) > 0.5

  const hasDoubleAlerts = doubleLoaded && doubleCount > 0
  const hasRadarAlerts = radarLoaded && radarCount > 0

  return (
    <section className="grid grid-cols-2 lg:grid-cols-5 gap-3.5">
      {/* Card 1: Hero KPI (Focus or All Discounts) */}
      <div className="col-span-2 lg:col-span-1 bg-white dark:bg-slate-900 rounded-xl p-4 border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 shadow-2xs flex flex-col justify-between min-w-0">
        <div className="flex items-start justify-between gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 line-clamp-2 leading-tight">
            {isFocused
              ? `${t('descuentos.kpi_focus_total')} ${focusLabel}`
              : t('descuentos.kpi_all_discounts')}
          </span>
          <span className="p-1.5 rounded-lg bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200/80 dark:border-red-900/60 shrink-0">
            <Tag className="w-3.5 h-3.5" />
          </span>
        </div>

        <div className="mt-2 text-2xl font-extrabold text-red-700 dark:text-red-400 tabular-nums tracking-tight truncate">
          {kpis ? formatUsd(isFocused ? kpis.focusAmount : kpis.totalAmount) : '—'}
        </div>

        <div className="mt-2 flex items-center gap-1.5">
          <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200/80 dark:border-red-900/50 tabular-nums truncate">
            {kpis ? formatCount(isFocused ? kpis.focusCount : kpis.totalCount) : '—'}{' '}
            {t('descuentos.kpi_focus_apps')}
          </span>
        </div>
      </div>

      {/* Card 2: Other Discounts (when focused) OR Avg / Ticket (when all) */}
      <div className="bg-white dark:bg-slate-900 rounded-xl p-4 border border-slate-200 dark:border-slate-800 shadow-2xs flex flex-col justify-between min-w-0">
        <div className="flex items-start justify-between gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 leading-tight">
            {isFocused ? t('descuentos.kpi_other_discounts') : t('descuentos.kpi_avg_discount')}
          </span>
          <span className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 shrink-0">
            {isFocused ? <Layers className="w-3.5 h-3.5" /> : <Receipt className="w-3.5 h-3.5" />}
          </span>
        </div>

        <div className="mt-2 text-2xl font-bold text-slate-900 dark:text-white tabular-nums tracking-tight truncate">
          {kpis ? formatUsd(isFocused ? kpis.otherAmount : kpis.avgDiscount) : '—'}
        </div>

        <div className="mt-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums truncate">
          {isFocused
            ? `${kpis ? formatCount(kpis.otherCount) : '—'} ${t('descuentos.kpi_other_desc')}`
            : `${kpis ? formatCount(kpis.distinctTickets) : '—'} ${t('descuentos.kpi_unique_tickets')}`}
        </div>
      </div>

      {/* Card 3: % of Net Sales + Toast cache variance check */}
      <div className="bg-white dark:bg-slate-900 rounded-xl p-4 border border-slate-200 dark:border-slate-800 shadow-2xs flex flex-col justify-between min-w-0">
        <div className="flex items-start justify-between gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 leading-tight">
            {t('descuentos.kpi_pct_net_sales')}
          </span>
          <span className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 shrink-0">
            <Percent className="w-3.5 h-3.5" />
          </span>
        </div>

        <div className="mt-2 text-2xl font-bold text-slate-900 dark:text-white tabular-nums tracking-tight truncate">
          {kpis ? formatPct(kpis.pctOfNetSales) : '—'}
        </div>

        <div className="mt-2 space-y-1">
          <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
            {t('descuentos.kpi_net_sales_label')}:{' '}
            <span className="font-semibold text-slate-700 dark:text-slate-300">
              {kpis && kpis.netSales !== null ? formatUsd(kpis.netSales) : '—'}
            </span>
          </div>
          {hasVarianceData && (
            <div
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold border tabular-nums max-w-full truncate ${
                isVarianceAlert
                  ? 'bg-amber-50 dark:bg-amber-950/35 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'
                  : 'bg-emerald-50 dark:bg-emerald-950/35 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60'
              }`}
              title={`${t('descuentos.kpi_variance_warning')}: ${formatUsd(variance)}`}
            >
              {isVarianceAlert ? (
                <AlertTriangle className="w-3 h-3 shrink-0" />
              ) : (
                <CheckCircle2 className="w-3 h-3 shrink-0" />
              )}
              <span className="truncate">
                {isVarianceAlert
                  ? `${t('descuentos.kpi_variance_warning')}: ${variance > 0 ? '+' : '-'}${formatUsd(Math.abs(variance))}`
                  : t('descuentos.kpi_variance_ok')}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Card 4: Double Discounts (interactive jump to tab) */}
      <button
        type="button"
        onClick={() => onNavigateTab('double')}
        className={`text-left rounded-xl p-4 border shadow-2xs transition-colors cursor-pointer flex flex-col justify-between min-w-0 ${
          hasDoubleAlerts
            ? 'bg-red-50/70 dark:bg-red-950/30 border-red-300 dark:border-red-800 hover:border-red-400 dark:hover:border-red-700'
            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
        }`}
      >
        <div className="flex items-start justify-between gap-2 w-full">
          <span
            className={`text-[11px] font-bold uppercase tracking-wider leading-tight ${
              hasDoubleAlerts
                ? 'text-red-700 dark:text-red-300'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            {t('descuentos.kpi_double_label')}
          </span>
          <span
            className={`p-1.5 rounded-lg shrink-0 ${
              hasDoubleAlerts
                ? 'bg-red-100 dark:bg-red-900/50 text-red-600 dark:text-red-300'
                : 'bg-emerald-50 dark:bg-emerald-950/35 text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {hasDoubleAlerts ? (
              <ShieldAlert className="w-3.5 h-3.5" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5" />
            )}
          </span>
        </div>

        <div
          className={`mt-2 text-2xl font-extrabold tabular-nums tracking-tight truncate ${
            hasDoubleAlerts
              ? 'text-red-700 dark:text-red-300'
              : 'text-slate-900 dark:text-white'
          }`}
        >
          {doubleLoaded ? formatCount(doubleCount) : '—'}
        </div>

        <div
          className={`mt-2 text-xs tabular-nums truncate ${
            hasDoubleAlerts
              ? 'text-red-700/85 dark:text-red-300/85 font-semibold'
              : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          {doubleLoaded
            ? `${formatUsd(doubleAmount)} · ${t('descuentos.kpi_double_sub')}`
            : t('descuentos.kpi_double_sub')}
        </div>
      </button>

      {/* Card 5: 15-Day Risk Profiles (interactive jump to radar tab) */}
      <button
        type="button"
        onClick={() => onNavigateTab('radar')}
        className={`text-left rounded-xl p-4 border shadow-2xs transition-colors cursor-pointer flex flex-col justify-between min-w-0 ${
          hasRadarAlerts
            ? 'bg-amber-50/60 dark:bg-amber-950/25 border-amber-300 dark:border-amber-800/70 hover:border-amber-400 dark:hover:border-amber-700'
            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
        }`}
      >
        <div className="flex items-start justify-between gap-2 w-full">
          <span
            className={`text-[11px] font-bold uppercase tracking-wider leading-tight ${
              hasRadarAlerts
                ? 'text-amber-800 dark:text-amber-300'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            {t('descuentos.kpi_radar_label')}
          </span>
          <span
            className={`p-1.5 rounded-lg shrink-0 ${
              hasRadarAlerts
                ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
            }`}
          >
            <AlertTriangle className="w-3.5 h-3.5" />
          </span>
        </div>

        <div
          className={`mt-2 text-2xl font-extrabold tabular-nums tracking-tight truncate ${
            hasRadarAlerts
              ? 'text-amber-900 dark:text-amber-200'
              : 'text-slate-900 dark:text-white'
          }`}
        >
          {radarLoaded ? formatCount(radarCount) : '—'}
        </div>

        <div
          className={`mt-2 text-xs tabular-nums truncate ${
            hasRadarAlerts
              ? 'text-amber-800/85 dark:text-amber-300/85 font-semibold'
              : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          {radarLoaded && radarTopAmount > 0
            ? `${formatUsd(radarTopAmount)} · ${t('descuentos.kpi_radar_sub')}`
            : t('descuentos.kpi_radar_sub')}
        </div>
      </button>
    </section>
  )
}
