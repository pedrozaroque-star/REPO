'use client'

/**
 * @module components/food-cost/ExecutiveMobileProductCards
 * @description Vista móvil nativa en tarjetas (`md:hidden print:hidden`) para la Sección 2
 *   ("Consumo Teórico vs. Consumo Físico Real por Producto / Insumo") del Tablero Ejecutivo TVF.
 *   Reemplaza la tabla de 11 columnas en pantallas pequeñas (`360px–767px`) eliminando el scroll
 *   horizontal y manteniendo el 100% de métricas, fórmulas, porcentajes y desglose por tienda.
 *
 * @businessRules
 *   - 100% bilingüe (`ES` / `EN`) mediante `useLanguage()` (`t('tvf.*')`).
 *   - Mismas guardas matemáticas (`computeSafeDiffPct`, prevención de `NaN`/`Infinity`/`+$0`) que la tabla desktop.
 *   - Respeta el aislamiento de rol (`accessScope` y `isSingleStoreLocked`) al tocar tarjetas de sucursal.
 *   - Estilo nativo limpio SM TEG (tarjetas blancas/claras, totales en tono claro sin bloques oscuros tipo IA).
 *
 * @dataFlow
 *   Props desde `app/admin/food-cost/teorico-vs-fisico/page.tsx` -> tarjetas móviles + desglose expandible + total consolidado.
 *
 * @notes
 *   - [2026-12-05] Auditoría profunda TVF (Stage 2):
 *     * Reemplazado `Math.round()` en fórmulas físicas por `formatPhysicalFormula` (1 decimal solo si hay fracción) e incluido `transferNetUnits` tanto en tarjetas medidas como en `negative_consumption` (principal y desglose por tienda).
 *     * Agregado selector de orden `Mayor fuga primero | A – Z` en el desglose móvil por tienda (paridad con escritorio), insignias de cobertura (`measuredStoresCount`/`negativeStoresCount`), tramo individual `cell.spanDays` (`t0→t1`) y números de factura QBO (`cell.invoiceNumbers`).
 *   - [2026-12-02] Creación del componente móvil dedicado para mantener `page.tsx` limpio y garantizar cero desbordamiento en iPhone/Android.
 */

import React, { useState } from 'react'
import { Building2, ChevronDown, ChevronUp } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { formatIsoToUsShort } from '@/lib/us-date-format'
import { StatusPill } from '@/components/food-cost/ExecutiveDishesAndStoresPanels'
import type { ExecutiveProductComparisonRow } from '@/lib/inventory/executive-theoretical-vs-physical'
import {
  evaluateTvfStatusByPct,
  TVF_STATUS_THRESHOLDS,
  type TvfStatusThresholds,
  type VarianceHealthStatus,
} from '@/lib/inventory/tvf-status-thresholds'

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

function fmtFormulaQty(val: number | null | undefined): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '0'
  if (Math.abs(val) < 0.05) return '0'
  if (Math.abs(val - Math.round(val)) < 0.05) return String(Math.round(val))
  return val.toFixed(1)
}

function formatPhysicalFormula(
  open: number | null | undefined,
  arrived: number | null | undefined,
  transferNet: number | null | undefined,
  close: number | null | undefined
): string {
  const o = typeof open === 'number' && Number.isFinite(open) ? open : 0
  const a = typeof arrived === 'number' && Number.isFinite(arrived) ? arrived : 0
  const tr = typeof transferNet === 'number' && Number.isFinite(transferNet) ? transferNet : 0
  const c = typeof close === 'number' && Number.isFinite(close) ? close : 0
  const trPart = Math.abs(tr) > 0.01 ? `${tr > 0 ? '+' : '−'}${fmtFormulaQty(Math.abs(tr))}` : ''
  return `${fmtFormulaQty(o)}+${fmtFormulaQty(a)}${trPart}−${fmtFormulaQty(c)}`
}

function getPctPillClass(
  pct: number | null,
  status?: VarianceHealthStatus,
  thresholds: TvfStatusThresholds = TVF_STATUS_THRESHOLDS
): string {
  if (pct === null || !Number.isFinite(pct)) {
    return 'bg-transparent text-slate-400 border-transparent'
  }
  const eff = status ?? evaluateTvfStatusByPct({ hasMeasuredSpan: true, diffPct: pct }, thresholds)
  if (eff === 'critical') {
    return 'bg-transparent text-rose-600 dark:text-rose-400 border-transparent'
  }
  if (eff === 'warning') {
    return 'bg-transparent text-amber-700 dark:text-amber-400 border-transparent'
  }
  if (eff === 'negative_consumption') {
    return 'bg-transparent text-purple-700 dark:text-purple-300 border-transparent'
  }
  if (eff === 'saving') {
    return 'bg-transparent text-sky-700 dark:text-sky-400 border-transparent'
  }
  return 'bg-transparent text-slate-500 dark:text-slate-400 border-transparent'
}

export interface ExecutiveMobileProductCardsProps {
  products: ExecutiveProductComparisonRow[]
  windowDays: number
  storeNumericId: number | null
  storeName: string
  accessScope: 'chain' | 'zone' | 'store'
  isSingleStoreLocked: boolean
  activeThresholds: TvfStatusThresholds
  expandedProductIds: Set<string>
  onToggleExpand: (itemId: string) => void
  onSelectStore: (storeId: string) => void
  expandedStoreSort?: 'leak' | 'alpha'
  onChangeExpandedStoreSort?: (mode: 'leak' | 'alpha') => void
  totals: {
    measuredCount: number
    theo: number
    phys: number
    diff: number
    diffPct: number | null
    status: VarianceHealthStatus
  }
}

export default function ExecutiveMobileProductCards({
  products,
  windowDays,
  storeNumericId,
  storeName,
  accessScope,
  isSingleStoreLocked,
  activeThresholds,
  expandedProductIds,
  onToggleExpand,
  onSelectStore,
  expandedStoreSort: controlledStoreSort,
  onChangeExpandedStoreSort,
  totals,
}: ExecutiveMobileProductCardsProps) {
  const { t, language } = useLanguage()
  const isEn = language === 'en'
  const [localStoreSort, setLocalStoreSort] = useState<'leak' | 'alpha'>('leak')
  const expandedStoreSort = controlledStoreSort ?? localStoreSort
  const setExpandedStoreSort = onChangeExpandedStoreSort ?? setLocalStoreSort

  return (
    <div className="md:hidden print:hidden divide-y divide-slate-100 dark:divide-slate-800">
      {products.length === 0 && (
        <div className="py-8 px-4 text-center text-xs font-semibold text-slate-500 dark:text-slate-400">
          {t('tvf.no_matching_products')}
        </div>
      )}

      {products.map((r) => {
        const isExpanded = expandedProductIds.has(r.itemId)
        const unitLabel = isEn ? r.unitLabelEn : r.unitLabelEs
        const relatedLabel = isEn ? r.relatedDishesEn : r.relatedDishesEs
        const compNote = isEn ? r.comparisonNoteEn : r.comparisonNoteEs
        const theoCostVal = r.theoCostStoreUsd
        const physCostVal = r.physicalCostStoreUsd
        const diffCostPrimary = r.diffCostStoreUsd
        const rowDiffPct = r.hasMeasuredSpan
          ? computeSafeDiffPct(r.theoUnits, r.physicalUnits, r.diffPct)
          : null
        const hasSpanMismatch =
          (r.hasMeasuredSpan || r.status === 'negative_consumption') &&
          Math.abs(r.spanDaysAvg - windowDays) >= 0.4
        const spanDaysLabel = Number.isInteger(r.spanDaysAvg)
          ? String(r.spanDaysAvg)
          : r.spanDaysAvg.toFixed(1)

        const diffTextColor =
          r.status === 'critical'
            ? 'text-rose-600 dark:text-rose-400'
            : r.status === 'warning'
              ? 'text-amber-700 dark:text-amber-400'
              : 'text-slate-800 dark:text-slate-200'

        return (
          <div
            key={r.itemId}
            className="p-3.5 space-y-2.5"
          >
            {/* Cabecera producto + estado */}
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="font-black text-sm text-slate-900 dark:text-white leading-snug">
                  {r.name}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  {unitLabel} · {fmtUsd(r.unitCostStoreUsd, 2)}
                  {r.isMeat ? ` · ${t('tvf.yield_short')} ${r.yieldPct}%` : ''}
                </div>
              </div>
              <div className="shrink-0">
                <StatusPill status={r.status} compact />
              </div>
            </div>

            {/* Franja de 3 métricas: POS / Físico Real / Diferencia */}
            <div className="grid grid-cols-3 gap-1.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 p-2 tabular-nums">
              <div className="min-w-0">
                <div className="text-[9px] font-extrabold uppercase text-slate-500 dark:text-slate-400 truncate">
                  {t('tvf.card_pos_short').replace(':', '')}
                </div>
                <div className="text-xs font-black text-slate-900 dark:text-white mt-0.5">
                  {r.theoUnits.toFixed(1)}
                </div>
                <div className="text-[10px] font-bold text-slate-700 dark:text-slate-300">
                  {fmtUsd(theoCostVal, 0)}
                </div>
                <div className="text-[9px] text-slate-500 dark:text-slate-400 truncate">
                  {Math.round(r.theoBaseQty).toLocaleString('en-US')} {r.baseMeasure}
                </div>
              </div>

              <div className="min-w-0 border-l border-slate-200 dark:border-slate-700 pl-1.5">
                <div className="text-[9px] font-extrabold uppercase text-slate-500 dark:text-slate-400 truncate">
                  {t('tvf.card_actual_short').replace(/^vs\s*/i, '').replace(':', '')}
                </div>
                {r.hasMeasuredSpan ? (
                  <>
                    <div className="text-xs font-black text-slate-900 dark:text-white mt-0.5">
                      {r.physicalUnits.toFixed(1)}
                    </div>
                    <div className="text-[10px] font-bold text-slate-700 dark:text-slate-300">
                      {fmtUsd(physCostVal, 0)}
                    </div>
                    <div className="text-[9px] text-slate-500 dark:text-slate-400 truncate">
                      {formatPhysicalFormula(r.openingUnits, r.arrivedUnits, r.transferNetUnits, r.closingUnits)}
                    </div>
                  </>
                ) : r.status === 'negative_consumption' ? (
                  <>
                    <div className="text-xs font-black text-purple-700 dark:text-purple-300 mt-0.5">
                      {r.physicalUnits.toFixed(1)}
                    </div>
                    <div className="text-[9px] font-bold text-purple-700/90 dark:text-purple-300/90 leading-tight">
                      {formatPhysicalFormula(r.openingUnits, r.arrivedUnits, r.transferNetUnits, r.closingUnits)}
                    </div>
                  </>
                ) : (
                  <div className="text-xs font-bold text-slate-400 mt-1">—</div>
                )}
              </div>

              <div className="min-w-0 border-l border-slate-200 dark:border-slate-700 pl-1.5">
                <div className="text-[9px] font-extrabold uppercase text-slate-500 dark:text-slate-400 truncate">
                  {t('tvf.card_diff_short').replace(':', '')}
                </div>
                {r.hasMeasuredSpan ? (
                  <>
                    <div className={`text-xs font-black mt-0.5 ${diffTextColor}`}>
                      {fmtSignedUsd(diffCostPrimary, 0)}
                    </div>
                    <div className="mt-0.5">
                      <span
                        className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-black border leading-none ${getPctPillClass(
                          rowDiffPct,
                          r.status,
                          activeThresholds
                        )}`}
                      >
                        {fmtSignedPct(rowDiffPct, 1)}
                      </span>
                    </div>
                    <div className="text-[9px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                      {fmtSignedNum(r.diffUnits, 1)} ({fmtSignedNum(r.diffUnitsPerDay, 1)}
                      {t('tvf.per_day_suffix')})
                    </div>
                  </>
                ) : (
                  <div className="text-xs font-bold text-slate-400 mt-1">—</div>
                )}
              </div>
            </div>

            {/* Platillos relacionados + lectura operativa */}
            {(relatedLabel || compNote) && (
              <div className="space-y-1 text-[11px] leading-snug">
                {compNote && (
                  <div className="font-bold text-slate-800 dark:text-slate-200">
                    {compNote}
                  </div>
                )}
                {relatedLabel && (
                  <div className="text-slate-600 dark:text-slate-400">
                    {relatedLabel}
                  </div>
                )}
              </div>
            )}

            {/* Badges + botón expandir tiendas */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className="inline-block px-2 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                >
                  {r.measurementMode === 'salsabar_benchmark'
                    ? t('tvf.salsabar_badge')
                    : t('tvf.pos_recipe_badge')}
                </span>
                {r.perStoreBreakdown.length > 1 && (
                  <span className="inline-block px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                    {r.measuredStoresCount}/{r.perStoreBreakdown.length} {isEn ? 'stores' : 'tiendas'}
                  </span>
                )}
                {(r.negativeStoresCount ?? 0) > 0 && (
                  <span className="inline-block px-2 py-0.5 rounded text-[10px] font-bold bg-purple-50 text-purple-700 border border-purple-200 dark:bg-purple-950/50 dark:text-purple-300 dark:border-purple-800">
                    {r.negativeStoresCount} {isEn ? 'neg.' : 'cons. neg.'}
                  </span>
                )}
                {hasSpanMismatch && (
                  <span className="inline-block px-2 py-0.5 rounded text-[10px] font-extrabold bg-amber-100 text-amber-800 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800">
                    · {spanDaysLabel}
                    {t('tvf.days_span_short')}
                    {r.anchorStart && r.anchorEnd
                      ? ` (${formatIsoToUsShort(r.anchorStart)} → ${formatIsoToUsShort(r.anchorEnd)})`
                      : ''}
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={() => onToggleExpand(r.itemId)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-400 border border-red-200/80 dark:border-red-900/60 text-[11px] font-extrabold cursor-pointer"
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

            {/* Desglose por tienda en móvil */}
            {isExpanded && (() => {
              const sortedCells =
                expandedStoreSort === 'leak'
                  ? [...r.perStoreBreakdown].sort((a, b) => {
                      const aTier = a.hasMeasuredSpan ? 2 : a.status === 'negative_consumption' ? 1 : 0
                      const bTier = b.hasMeasuredSpan ? 2 : b.status === 'negative_consumption' ? 1 : 0
                      if (aTier !== bTier) return bTier - aTier
                      return (b.diffCostStoreUsd ?? -999999) - (a.diffCostStoreUsd ?? -999999)
                    })
                  : r.perStoreBreakdown

              return (
              <div className="pt-2 space-y-2">
                {r.perStoreBreakdown.length > 1 && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {storeNumericId !== null ? (
                      <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-[10px] font-bold text-slate-700 dark:text-slate-300 flex-1 min-w-0">
                        <Building2 className="w-3.5 h-3.5 text-red-600 shrink-0" />
                        <span className="truncate">
                          {(accessScope === 'zone'
                            ? t('tvf.zone_comparison_banner')
                            : t('tvf.chain_comparison_banner')
                          )
                            .replace('{n}', String(r.perStoreBreakdown.length))
                            .replace('{store}', storeName)}
                        </span>
                      </div>
                    ) : (
                      <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                        {r.measuredStoresCount}/{r.perStoreBreakdown.length} {t('tvf.summary_coverage_inline')}
                      </span>
                    )}
                    <div className="inline-flex rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-0.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => setExpandedStoreSort('leak')}
                        className={`px-2 py-0.5 rounded-md text-[10px] font-bold transition-colors cursor-pointer ${
                          expandedStoreSort === 'leak'
                            ? 'bg-red-600 text-white'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {t('tvf.sort_by_leak')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setExpandedStoreSort('alpha')}
                        className={`px-2 py-0.5 rounded-md text-[10px] font-bold transition-colors cursor-pointer ${
                          expandedStoreSort === 'alpha'
                            ? 'bg-red-600 text-white'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {t('tvf.sort_alpha')}
                      </button>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-2">
                  {sortedCells.map((cell) => {
                    const isActiveStore = storeNumericId !== null && cell.storeId === storeNumericId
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
                    const showCellSpan =
                      cell.spanDays > 0 && (cell.spanDays !== windowDays || cell.spanDays > 1)
                    const cellInvoices = Array.isArray(cell.invoiceNumbers) ? cell.invoiceNumbers : []

                    return (
                      <div
                        key={cell.storeId}
                        onClick={() => {
                          if (isSingleStoreLocked) return
                          onSelectStore(String(cell.storeId))
                        }}
                        className={`${isSingleStoreLocked ? '' : 'cursor-pointer '}rounded-xl bg-white dark:bg-slate-900 border p-2.5 ${
                          isActiveStore
                            ? 'border-red-500 ring-2 ring-red-500/25'
                            : cell.status === 'negative_consumption'
                              ? 'border-purple-300 dark:border-purple-700 bg-purple-50/40 dark:bg-purple-950/20'
                              : 'border-slate-200 dark:border-slate-800'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                            <span className="font-black text-xs text-slate-900 dark:text-white truncate">
                              {cell.storeName}
                            </span>
                            {isActiveStore && (
                              <span className="shrink-0 text-[9px] font-black uppercase px-1.5 py-0.5 rounded bg-red-600 text-white">
                                {t('tvf.active_store_pill')}
                              </span>
                            )}
                            {showCellSpan && (
                              <span className="shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                {cell.spanDays}{t('tvf.days_span_short')}
                                {cell.t0 && cell.t1 ? ` (${formatIsoToUsShort(cell.t0)}→${formatIsoToUsShort(cell.t1)})` : ''}
                              </span>
                            )}
                          </div>
                          <StatusPill status={cell.status} compact />
                        </div>

                        {cell.hasMeasuredSpan ? (
                          <div className="mt-1.5 text-[11px] space-y-1 text-slate-600 dark:text-slate-300 tabular-nums">
                            <div>
                              {t('tvf.card_pos_short')} <strong>{cell.theoUnits.toFixed(1)}</strong>{' '}
                              {t('tvf.card_actual_short')}{' '}
                              <strong>
                                {cell.physicalUnits !== null && Number.isFinite(cell.physicalUnits)
                                  ? cell.physicalUnits.toFixed(1)
                                  : '—'}
                              </strong>{' '}
                              <span className="text-[10px] text-slate-500">
                                ({formatPhysicalFormula(cell.openingUnits, cell.arrivedUnits, cell.transferNetUnits, cell.closingUnits)})
                              </span>
                            </div>
                            {cellInvoices.length > 0 && (
                              <div className="text-[10px] text-slate-400 dark:text-slate-500 truncate">
                                QBO: {cellInvoices.slice(0, 3).join(', ')}
                                {cellInvoices.length > 3 ? ` +${cellInvoices.length - 3}` : ''}
                              </div>
                            )}
                            <div className="pt-1 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
                              <span className={`font-extrabold ${cellDiffColor}`}>
                                {t('tvf.card_diff_short')} {fmtSignedNum(cellDiffUnits, 1)} (
                                {fmtSignedUsd(cellDiffUsd, 0)})
                              </span>
                              <span
                                className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-black border ${getPctPillClass(
                                  cellDiffPct,
                                  cell.status,
                                  activeThresholds
                                )}`}
                              >
                                {fmtSignedPct(cellDiffPct, 1)}
                              </span>
                            </div>
                          </div>
                        ) : cell.status === 'negative_consumption' ? (
                          <div className="mt-1.5 text-[11px] text-purple-900 dark:text-purple-200 space-y-0.5 tabular-nums">
                            <div>
                              {t('tvf.card_pos_short')} <strong>{cell.theoUnits.toFixed(1)}</strong> ·{' '}
                              {t('tvf.card_actual_short')}{' '}
                              <strong>
                                {cell.physicalUnits !== null && Number.isFinite(cell.physicalUnits)
                                  ? cell.physicalUnits.toFixed(1)
                                  : '—'}
                              </strong>{' '}
                              <span className="text-[10px] text-purple-700/90 dark:text-purple-300/90">
                                ({formatPhysicalFormula(cell.openingUnits, cell.arrivedUnits, cell.transferNetUnits, cell.closingUnits)})
                              </span>
                            </div>
                            {cellInvoices.length > 0 && (
                              <div className="text-[10px] text-purple-700/80 dark:text-purple-300/80 truncate">
                                QBO: {cellInvoices.slice(0, 3).join(', ')}
                                {cellInvoices.length > 3 ? ` +${cellInvoices.length - 3}` : ''}
                              </div>
                            )}
                            <div className="text-[10px] font-semibold text-purple-700 dark:text-purple-300">
                              ⚠ {t('tvf.negative_hint')}
                            </div>
                          </div>
                        ) : (
                          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                            {t('tvf.card_pos_short')} {cell.theoUnits.toFixed(1)} · {t('tvf.status_unmeasured')}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
              )
            })()}
          </div>
        )
      })}

      {/* Total Consolidado Móvil */}
      <div className="bg-slate-100 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 p-3.5 tabular-nums">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-black text-slate-900 dark:text-white">
            {t('tvf.total_measured_row')} ({totals.measuredCount})
          </span>
          <span
            className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-black border ${getPctPillClass(
              totals.diffPct,
              totals.status,
              activeThresholds
            )}`}
          >
            {fmtSignedPct(totals.diffPct, 1)}
          </span>
        </div>
        <div className="mt-2 grid grid-cols-3 gap-2 text-[11px]">
          <div>
            <span className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 block">
              {t('tvf.col_theo_cost')}
            </span>
            <span className="font-black text-slate-900 dark:text-white">{fmtUsd(totals.theo, 0)}</span>
          </div>
          <div>
            <span className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 block">
              {t('tvf.col_phys_cost')}
            </span>
            <span className="font-black text-slate-900 dark:text-white">{fmtUsd(totals.phys, 0)}</span>
          </div>
          <div className="text-right">
            <span className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 block">
              {t('tvf.col_diff_cost')}
            </span>
            <span
              className={`font-black ${
                totals.status === 'critical'
                  ? 'text-rose-700 dark:text-rose-400'
                  : totals.status === 'warning'
                    ? 'text-amber-700 dark:text-amber-400'
                    : totals.status === 'saving'
                      ? 'text-sky-700 dark:text-sky-400'
                      : 'text-emerald-700 dark:text-emerald-400'
              }`}
            >
              {fmtSignedUsd(totals.diff, 0)}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
