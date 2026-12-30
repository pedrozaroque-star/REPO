'use client'

/**
 * @module components/descuentos/DiscountsOverviewTab
 * @description Pestaña de **Resumen General** de la Auditoría de Descuentos (`/admin/auditoria-descuentos`)
 *   de **Tacos Gavilan**: gráfico de barras con paleta corporativa (rojo `#DC2626` → `#991B1B` → slate)
 *   y tooltip compatible con Dark Mode, distribución porcentual de motivos, Top Cajeros (con múltiples
 *   sucursales limpias sin `#`) y vista previa acotada a `15` transacciones recientes.
 *
 * @businessRules
 * - Cuando se auditan varias sucursales, el gráfico muestra **Impacto por Sucursal**; cuando se filtra
 *   a `1` sucursal, conmuta automáticamente a **Impacto por Cajero**.
 * - Los clics en barras hacen coincidencia EXACTA por `storeId` o nombre de cajero (jamás `.includes()`).
 * - La vista previa de transacciones recientes se limita estrictamente a `15` filas con botón para ver todas.
 * - Usa `<SurpriseLoader size="sm" />` cuando está cargando sin datos previos.
 *
 * @dataFlow
 * - Consume `summary` y `latestTransactions` desde `app/admin/auditoria-descuentos/page.tsx`.
 */

import React, { useMemo } from 'react'
import {
  Bar,
  BarChart,
  Cell,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { ArrowRight, BarChart3, Receipt, Store, User } from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import type {
  DiscountAuditSummaryResponse,
  DiscountCashierSummary,
  DiscountReasonSummary,
  DiscountStoreSummary,
  FocusValue,
  TabId,
  TransactionRow,
} from './types'
import {
  cleanStoreName,
  formatCount,
  formatLaTime,
  formatPct,
  formatUsd,
  formatUsShortDate,
  getFocusDisplayLabel,
} from './utils'

export interface DiscountsOverviewTabProps {
  summary: DiscountAuditSummaryResponse | null
  latestTransactions: TransactionRow[]
  loading: boolean
  focus: FocusValue
  storeId: string
  isMultiDay: boolean
  onSelectStore: (store: DiscountStoreSummary) => void
  onSelectCashier: (cashierName: string) => void
  onSelectReason: (reasonName: string) => void
  onOpenReceipt: (tx: TransactionRow) => void
  onNavigateTab: (tab: TabId) => void
}

interface ChartDatum {
  key: string
  label: string
  fullName: string
  value: number
  count: number
  storeRef?: DiscountStoreSummary
  cashierName?: string
}

const CHART_PALETTE = ['#dc2626', '#b91c1c', '#991b1b', '#64748b']

function GavilanChartTooltip({
  active,
  payload,
  countLabel,
  amountLabel,
}: {
  active?: boolean
  payload?: Array<{ payload: ChartDatum }>
  countLabel: string
  amountLabel: string
}) {
  if (!active || !payload || payload.length === 0) return null
  const datum = payload[0]?.payload
  if (!datum) return null

  return (
    <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-lg px-3.5 py-2.5 text-xs">
      <p className="font-bold text-slate-900 dark:text-white mb-1">{datum.fullName}</p>
      <div className="flex items-center justify-between gap-4 text-slate-600 dark:text-slate-300">
        <span>{amountLabel}:</span>
        <span className="font-mono font-bold text-red-700 dark:text-red-400 tabular-nums">
          {formatUsd(datum.value)}
        </span>
      </div>
      <div className="flex items-center justify-between gap-4 text-slate-500 dark:text-slate-400 mt-0.5">
        <span>{countLabel}:</span>
        <span className="font-mono font-semibold tabular-nums">{formatCount(datum.count)}</span>
      </div>
    </div>
  )
}

function getBarColor(index: number): string {
  if (index === 0) return CHART_PALETTE[0]
  if (index === 1) return CHART_PALETTE[1]
  if (index === 2) return CHART_PALETTE[2]
  return CHART_PALETTE[3]
}

function getMixBarClass(index: number): string {
  if (index === 0) return 'bg-red-600 dark:bg-red-500'
  if (index === 1) return 'bg-amber-500 dark:bg-amber-400'
  return 'bg-slate-400 dark:bg-slate-500'
}

export default function DiscountsOverviewTab({
  summary,
  latestTransactions,
  loading,
  focus,
  storeId,
  isMultiDay,
  onSelectStore,
  onSelectCashier,
  onSelectReason,
  onOpenReceipt,
  onNavigateTab,
}: DiscountsOverviewTabProps) {
  const { t } = useLanguage()
  const isFocused = focus !== 'all'
  const focusLabel = getFocusDisplayLabel(focus, t)

  const isSingleStoreMode = storeId !== 'all' || (summary?.byStore?.length ?? 0) === 1

  const chartData = useMemo<ChartDatum[]>(() => {
    if (!summary) return []
    if (isSingleStoreMode) {
      return [...summary.byCashier]
        .map((c) => ({
          key: c.name,
          label: c.name.length > 16 ? `${c.name.slice(0, 15)}…` : c.name,
          fullName: c.name,
          value: isFocused ? c.focusAmount : c.totalAmount,
          count: isFocused ? c.focusCount : c.totalCount,
          cashierName: c.name,
        }))
        .filter((d) => d.value > 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 12)
    }

    return [...summary.byStore]
      .map((s) => {
        const clean = cleanStoreName(s.storeName)
        return {
          key: s.storeId,
          label: clean.length > 16 ? `${clean.slice(0, 15)}…` : clean,
          fullName: clean,
          value: s.amount,
          count: s.count,
          storeRef: s,
        }
      })
      .filter((d) => d.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, 15)
  }, [summary, isSingleStoreMode, isFocused])

  const topMixReasons = useMemo<DiscountReasonSummary[]>(() => {
    if (!summary) return []
    return [...summary.byReason].sort((a, b) => b.amount - a.amount).slice(0, 6)
  }, [summary])

  const topCashiers = useMemo<DiscountCashierSummary[]>(() => {
    if (!summary) return []
    return [...summary.byCashier]
      .sort((a, b) =>
        isFocused ? b.focusAmount - a.focusAmount : b.totalAmount - a.totalAmount
      )
      .slice(0, 8)
  }, [summary, isFocused])

  const previewTransactions = useMemo(
    () => latestTransactions.slice(0, 15),
    [latestTransactions]
  )

  if (loading && !summary) {
    return (
      <div className="p-6">
        <SurpriseLoader size="sm" message={t('descuentos.loading')} />
      </div>
    )
  }

  const singleStoreTitle =
    summary?.byStore?.length === 1 ? cleanStoreName(summary.byStore[0].storeName) : ''
  const chartHeightPx = Math.max(260, Math.min(460, chartData.length * 32 + 24))

  return (
    <div className="p-4 sm:p-5 grid grid-cols-1 lg:grid-cols-12 gap-5">
      {/* Left Column: Chart + Discount Mix */}
      <div className="lg:col-span-7 space-y-5 min-w-0">
        {/* Horizontal Bar Chart */}
        <section className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
          <div className="px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              {isSingleStoreMode ? (
                <User className="w-4 h-4 text-red-600 dark:text-red-400" />
              ) : (
                <Store className="w-4 h-4 text-red-600 dark:text-red-400" />
              )}
              <span>
                {isSingleStoreMode
                  ? t('descuentos.chart_title_cashier')
                  : t('descuentos.chart_title_store')}
              </span>
            </h3>
            <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
              {isSingleStoreMode
                ? singleStoreTitle || focusLabel
                : `${formatCount(chartData.length)} ${t('descuentos.top_stores_count')}`}
            </span>
          </div>

          <div className="p-4">
            {chartData.length === 0 ? (
              <div className="h-[260px] flex flex-col items-center justify-center text-center text-slate-400 dark:text-slate-500">
                <BarChart3 className="w-8 h-8 mb-2 opacity-40" />
                <p className="text-xs font-medium">{t('descuentos.no_chart_data')}</p>
              </div>
            ) : (
              <div style={{ height: chartHeightPx }} className="w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={chartData}
                    layout="vertical"
                    margin={{ top: 4, right: 24, left: 4, bottom: 4 }}
                  >
                    <XAxis
                      type="number"
                      tickFormatter={(v) => `$${Math.round(Number(v) || 0)}`}
                      tick={{ fontSize: 10, fill: '#64748b', className: 'fill-slate-500 dark:fill-slate-400' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      dataKey="label"
                      type="category"
                      width={118}
                      axisLine={false}
                      tickLine={false}
                      tick={{ fontSize: 11, fontWeight: 600, fill: '#475569', className: 'fill-slate-600 dark:fill-slate-300' }}
                    />
                    <RechartsTooltip
                      cursor={{ fill: 'rgba(148, 163, 184, 0.12)' }}
                      content={
                        <GavilanChartTooltip
                          amountLabel={t('descuentos.col_total')}
                          countLabel={t('descuentos.col_count')}
                        />
                      }
                    />
                    <Bar
                      dataKey="value"
                      radius={[0, 6, 6, 0]}
                      barSize={20}
                      cursor="pointer"
                      onClick={(_, index) => {
                        const datum = chartData[index]
                        if (!datum) return
                        if (isSingleStoreMode && datum.cashierName) {
                          onSelectCashier(datum.cashierName)
                        } else if (!isSingleStoreMode && datum.storeRef) {
                          onSelectStore(datum.storeRef)
                        }
                      }}
                    >
                      {chartData.map((entry, index) => (
                        <Cell
                          key={entry.key}
                          fill={getBarColor(index)}
                          className="hover:opacity-85 transition-opacity"
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </section>

        {/* Discount Mix Percentage Bars */}
        <section className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
          <div className="px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              {t('descuentos.discount_mix')}
            </h3>
            <button
              type="button"
              onClick={() => onNavigateTab('by_reason')}
              className="inline-flex items-center gap-1 text-xs font-semibold text-red-700 dark:text-red-400 hover:underline cursor-pointer"
            >
              <span>{t('descuentos.tab_by_reason')}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="p-4 space-y-3">
            {topMixReasons.length === 0 ? (
              <p className="text-xs text-slate-400 dark:text-slate-500 text-center py-4">
                {t('descuentos.no_discounts')}
              </p>
            ) : (
              topMixReasons.map((reason, idx) => {
                const widthPct = Math.max(2, Math.min(100, Number(reason.pctShare) || 0))
                return (
                  <button
                    key={reason.name}
                    type="button"
                    onClick={() => onSelectReason(reason.name)}
                    className="w-full text-left group cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-3 text-xs mb-1">
                      <span className="font-semibold text-slate-800 dark:text-slate-200 group-hover:text-red-700 dark:group-hover:text-red-400 truncate">
                        {reason.name}
                      </span>
                      <div className="flex items-center gap-2 shrink-0 tabular-nums">
                        <span className="text-slate-500 dark:text-slate-400 font-mono text-[11px]">
                          {formatCount(reason.count)} · {formatPct(reason.pctShare, 1)}
                        </span>
                        <span className="font-mono font-bold text-slate-900 dark:text-white min-w-[74px] text-right">
                          {formatUsd(reason.amount)}
                        </span>
                      </div>
                    </div>
                    <div className="h-2 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${getMixBarClass(idx)}`}
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </section>
      </div>

      {/* Right Column: Top Cashiers + Latest Transactions Preview */}
      <div className="lg:col-span-5 space-y-5 min-w-0">
        {/* Top Cashiers */}
        <section className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
          <div className="px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2 min-w-0">
              <User className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
              <span className="truncate">
                {t('descuentos.top_cashiers_applying')}{' '}
                {isFocused ? `· ${focusLabel}` : ''}
              </span>
            </h3>
            <button
              type="button"
              onClick={() => onNavigateTab('by_cashier')}
              className="shrink-0 inline-flex items-center gap-1 text-xs font-semibold text-red-700 dark:text-red-400 hover:underline cursor-pointer"
            >
              <span>{t('descuentos.view_details')}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {topCashiers.length === 0 ? (
              <p className="px-4 py-6 text-center text-xs text-slate-400 dark:text-slate-500">
                {t('descuentos.no_data')}
              </p>
            ) : (
              topCashiers.map((cashier, idx) => {
                const cleanStores = cashier.stores.map((s) => cleanStoreName(s)).filter(Boolean)
                const storeSummary =
                  cleanStores.length <= 2
                    ? cleanStores.join(', ')
                    : `${cleanStores.slice(0, 2).join(', ')} +${cleanStores.length - 2}`
                const displayAmt = isFocused ? cashier.focusAmount : cashier.totalAmount
                const displayCnt = isFocused ? cashier.focusCount : cashier.totalCount

                return (
                  <button
                    key={cashier.name}
                    type="button"
                    onClick={() => onSelectCashier(cashier.name)}
                    className="w-full px-4 py-2.5 flex items-center justify-between gap-3 hover:bg-red-50/50 dark:hover:bg-red-950/20 transition-colors text-left cursor-pointer group"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={`w-6 h-6 rounded-md text-[11px] font-bold font-mono flex items-center justify-center shrink-0 border ${
                          idx < 3
                            ? 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900/60'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700'
                        }`}
                      >
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <p className="text-xs sm:text-sm font-bold text-slate-800 dark:text-slate-100 group-hover:text-red-700 dark:group-hover:text-red-400 truncate">
                          {cashier.name || t('descuentos.unknown_cashier')}
                        </p>
                        <p
                          className="text-[11px] text-slate-500 dark:text-slate-400 truncate"
                          title={cleanStores.join(', ')}
                        >
                          {storeSummary || '—'}
                        </p>
                      </div>
                    </div>

                    <div className="text-right shrink-0 tabular-nums">
                      <p className="text-xs sm:text-sm font-mono font-bold text-slate-900 dark:text-white">
                        {formatUsd(displayAmt)}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {formatCount(displayCnt)} {t('descuentos.col_count').toLowerCase()}
                      </p>
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </section>

        {/* Latest Transactions Preview (strictly capped at 15) */}
        <section className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
          <div className="px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Receipt className="w-4 h-4 text-red-600 dark:text-red-400" />
              <span>{t('descuentos.latest_transactions')}</span>
            </h3>
            <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
              {t('descuentos.exact_toast_time')}
            </span>
          </div>

          <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-[420px] overflow-y-auto">
            {previewTransactions.length === 0 ? (
              <p className="px-4 py-6 text-center text-xs text-slate-400 dark:text-slate-500">
                {t('descuentos.no_discounts')}
              </p>
            ) : (
              previewTransactions.map((tx) => {
                const cashier =
                  tx.approverName || tx.serverName || t('descuentos.unknown_cashier')
                return (
                  <div
                    key={tx.id}
                    className="px-4 py-2.5 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
                        {cashier}
                      </span>
                      <span className="text-xs font-mono font-bold text-slate-900 dark:text-white tabular-nums shrink-0">
                        {formatUsd(tx.discountAmount)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="font-semibold text-slate-600 dark:text-slate-400 truncate">
                          {cleanStoreName(tx.storeName)}
                        </span>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span className="text-slate-500 dark:text-slate-400 truncate">
                          {tx.discountName}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                          {isMultiDay && tx.businessDate
                            ? `${formatUsShortDate(tx.businessDate)} `
                            : ''}
                          {formatLaTime(tx.openedDate)}
                        </span>
                        <button
                          type="button"
                          onClick={() => onOpenReceipt(tx)}
                          disabled={!tx.orderId || tx.orderId === 'N/A'}
                          title={t('descuentos.receipt_ticket')}
                          className="px-1.5 py-0.5 rounded-md font-mono font-bold text-[10px] bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:border-red-300 dark:hover:border-red-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
                        >
                          #{tx.checkId || 'N/A'}
                        </button>
                      </div>
                    </div>
                  </div>
                )
              })
            )}
          </div>

          <div className="px-4 py-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40">
            <button
              type="button"
              onClick={() => onNavigateTab('transactions')}
              className="w-full inline-flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-xs font-bold text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors cursor-pointer"
            >
              <span>{t('descuentos.view_all_tx')}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </section>
      </div>
    </div>
  )
}
