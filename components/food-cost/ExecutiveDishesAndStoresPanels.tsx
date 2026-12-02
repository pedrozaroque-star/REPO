'use client'

/**
 * @module components/food-cost/ExecutiveDishesAndStoresPanels
 * @description Sub-paneles ejecutivos del Tablero "Platillos Vendidos & Consumo Teórico vs. Físico Real":
 *   1. `ExecutiveDishesPanel`: Las 10 familias oficiales de platillos vendidos en Toast POS con modal/cajón
 *      desplegable de platillos exactos cobrados.
 *   2. `ExecutiveStoresRankingPanel`: Comparativa lado a lado de las 15 sucursales activas de Tacos Gavilan
 *      con fila consolidada `TOTAL CADENA` y filtro directo en 1 clic hacia cualquier tienda.
 *
 * @businessRules
 *   - 100% bilingüe (`ES` / `EN`) mediante `useLanguage()` (`t('tvf.*')`).
 *   - Todos los montos expresados en dólares estadounidenses (`USD`).
 *   - En `Tacos y Taco Plates`, `exactUnitsServed` refleja los tacos reales servidos (3 por cada Taco Plate).
 *
 * @dataFlow
 *   Props desde `app/admin/food-cost/teorico-vs-fisico/page.tsx` -> renderizado interactivo + `@media print`.
 *
 * @notes
 *   - [2026-12-02] Conectados `allDiffPctBodega`, `allEfficiencyPctBodega`, `allTheoCostBodegaUsd` y `allPhysicalCostBodegaUsd` en tarjetas móviles, tabla de sucursales y totales consolidados para que el modo Costo Bodega actualice tanto `$` como `%` y `Eficiencia %`.
 *   - [2026-12-02] Vista móvil nativa en tarjetas (`md:hidden print:hidden`) para Sección 3 (Ranking de Sucursales)
 *     con total consolidado móvil respetando `accessScope` (`chain` / `zone` / `store`), más grid compacto 2 columnas en Sección 1 (Platillos).
 */

import React, { useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  Store,
  TrendingDown,
  UtensilsCrossed,
  X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import type {
  ExecutiveDishFamilyKey,
  ExecutiveDishFamilySummary,
  ExecutiveStoreComparisonRow,
} from '@/lib/inventory/executive-theoretical-vs-physical'
import {
  evaluateTvfStatusByPct,
  TVF_STATUS_THRESHOLDS,
  type TvfStatusThresholds,
  type VarianceHealthStatus,
} from '@/lib/inventory/tvf-status-thresholds'
import { CALIBRATED_PROTEIN_SPECS } from '@/lib/inventory/scoop-weights'

function fmtUsd(val: number, decimals = 0): string {
  const abs = Math.abs(val)
  const str = abs.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
  return `${val < 0 ? '-' : ''}$${str}`
}

function fmtSignedUsd(val: number, decimals = 0): string {
  if (Math.abs(val) < 0.005) return '$0'
  const abs = Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
  return `${val > 0 ? '+' : '-'}$${abs}`
}

function fmtSignedNum(val: number, decimals = 1): string {
  if (Math.abs(val) < 0.05) return '0'
  const abs = Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
  return `${val > 0 ? '+' : '-'}${abs}`
}

const FAMILY_TRANSLATION_KEY: Record<ExecutiveDishFamilyKey, string> = {
  tacos: 'tvf.fam_tacos',
  burritos: 'tvf.fam_burritos',
  quesadillas: 'tvf.fam_quesadillas',
  mulitas: 'tvf.fam_mulitas',
  sopes: 'tvf.fam_sopes',
  tortas: 'tvf.fam_tortas',
  plates_breakfast_nachos: 'tvf.fam_plates_breakfast_nachos',
  party_trays_lbs: 'tvf.fam_party_trays_lbs',
  sides_extras: 'tvf.fam_sides_extras',
  aguas_drinks_desserts: 'tvf.fam_aguas_drinks_desserts',
}

export function StatusPill({ status, compact = false }: { status: VarianceHealthStatus; compact?: boolean }) {
  const { t } = useLanguage()
  if (status === 'critical') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-bold bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300 border border-rose-200/80 dark:border-rose-900/60 whitespace-nowrap">
        <span className="w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0" />
        {t('tvf.status_critical')}
      </span>
    )
  }
  if (status === 'warning') {
    return (
      <span className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-md text-[11px] font-semibold text-amber-700 dark:text-amber-400 whitespace-nowrap">
        <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
        {t('tvf.status_warning')}
      </span>
    )
  }
  if (status === 'saving') {
    return (
      <span className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-md text-[11px] font-semibold text-slate-600 dark:text-slate-300 whitespace-nowrap">
        <span className="w-1.5 h-1.5 rounded-full bg-sky-500 shrink-0" />
        {t('tvf.status_saving')}
      </span>
    )
  }
  if (status === 'negative_consumption') {
    return (
      <span
        title={t('tvf.negative_hint')}
        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-200 dark:border-slate-700 whitespace-nowrap"
      >
        <span className="w-1.5 h-1.5 rounded-full bg-purple-500 shrink-0" />
        {compact ? t('tvf.status_negative_consumption_short') : t('tvf.status_negative_consumption')}
      </span>
    )
  }
  if (status === 'unmeasured') {
    return (
      <span className="inline-flex items-center gap-1.5 px-1.5 py-0.5 text-[11px] font-medium text-slate-400 dark:text-slate-500 whitespace-nowrap">
        <span className="w-1.5 h-1.5 rounded-full bg-slate-300 dark:bg-slate-600 shrink-0" />
        {t('tvf.status_unmeasured')}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-1.5 py-0.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400 whitespace-nowrap">
      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
      {t('tvf.status_ok')}
    </span>
  )
}

export function ExecutiveDishesPanel({
  dishFamilies,
}: {
  dishFamilies: ExecutiveDishFamilySummary[]
}) {
  const { t } = useLanguage()
  const [selectedFamily, setSelectedFamily] = useState<ExecutiveDishFamilySummary | null>(null)

  return (
    <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm p-3.5 sm:p-5 mb-5 sm:mb-6 print:shadow-none print:border-slate-300">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-2 mb-3.5 sm:mb-4">
        <div>
          <h2 className="text-sm sm:text-base md:text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
            <UtensilsCrossed className="w-4 h-4 sm:w-5 sm:h-5 text-red-600 shrink-0" />
            <span>{t('tvf.sec_dishes_title')}</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 print:hidden">
            {t('tvf.sec_dishes_subtitle')}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-2.5 sm:gap-3">
        {dishFamilies.map((fam) => {
          const isSelected = selectedFamily?.familyKey === fam.familyKey
          return (
            <button
              key={fam.familyKey}
              type="button"
              onClick={() => setSelectedFamily(isSelected ? null : fam)}
              className={`text-left rounded-xl p-2.5 sm:p-3.5 border transition-all min-w-0 cursor-pointer ${
                isSelected
                  ? 'bg-red-50/70 dark:bg-red-950/25 border-red-400 ring-2 ring-red-500/20'
                  : 'bg-slate-50/80 dark:bg-slate-800/50 border-slate-200 dark:border-slate-700/70 hover:border-red-300 dark:hover:border-red-700'
              }`}
            >
              <div className="text-[11px] sm:text-xs font-extrabold text-slate-800 dark:text-slate-200 leading-snug line-clamp-2">
                {t(FAMILY_TRANSLATION_KEY[fam.familyKey])}
              </div>
              <div className="mt-1.5 sm:mt-2 flex items-baseline justify-between gap-1.5">
                <div className="text-base sm:text-xl font-black text-slate-900 dark:text-white tabular-nums">
                  {Math.round(fam.exactUnitsServed).toLocaleString('en-US')}
                </div>
                <div className="text-[11px] sm:text-xs font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                  {fmtUsd(fam.netSalesUsd, 0)}
                </div>
              </div>
              <div className="text-[10px] sm:text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                {Math.round(fam.ordersSold).toLocaleString('en-US')} {t('tvf.orders_word')} · {fam.shareOfSalesPct}%
              </div>
              {fam.meatRawLbs > 0.5 && (
                <div className="mt-1.5 sm:mt-2 pt-1.5 sm:pt-2 border-t border-slate-200/80 dark:border-slate-700/60 text-[10px] sm:text-[11px] font-bold text-red-700 dark:text-red-300 leading-tight">
                  🥩 {Math.round(fam.meatRawLbs).toLocaleString('en-US')} {t('tvf.meat_raw_word')} ({Math.round(fam.meatCookedLbs).toLocaleString('en-US')} {t('tvf.meat_cooked_word')})
                </div>
              )}
              <div className="mt-1.5 text-[10px] sm:text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1 print:hidden">
                <span className="truncate">{t('tvf.click_to_expand_dishes')}</span>
              </div>
            </button>
          )
        })}
      </div>

      {selectedFamily && (
        <div className="mt-4 rounded-xl border border-red-200 dark:border-red-900/60 bg-slate-50 dark:bg-slate-950/60 p-3 sm:p-4 print:hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h3 className="text-xs sm:text-sm font-black text-slate-900 dark:text-white flex flex-wrap items-center gap-1.5 sm:gap-2 min-w-0">
              <ChevronDown className="w-4 h-4 text-red-600 shrink-0" />
              <span>{t(FAMILY_TRANSLATION_KEY[selectedFamily.familyKey])}</span>
              <span className="text-[11px] sm:text-xs font-bold text-slate-500">
                ({Math.round(selectedFamily.exactUnitsServed).toLocaleString('en-US')} {t('tvf.units_served_word')} · {fmtUsd(selectedFamily.netSalesUsd, 0)})
              </span>
            </h3>
            <button
              type="button"
              onClick={() => setSelectedFamily(null)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              {t('tvf.close_btn')}
            </button>
          </div>
          <div className="overflow-x-auto max-h-72 overflow-y-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 uppercase font-extrabold text-[10px] sm:text-xs">
                  <th className="py-2 px-2 sm:px-3 text-left">{t('tvf.modal_dishes_col_dish')}</th>
                  <th className="py-2 px-2 sm:px-3 text-right whitespace-nowrap">{t('tvf.modal_dishes_col_orders')}</th>
                  <th className="py-2 px-2 sm:px-3 text-right whitespace-nowrap">{t('tvf.modal_dishes_col_units')}</th>
                  <th className="py-2 px-2 sm:px-3 text-right whitespace-nowrap">{t('tvf.modal_dishes_col_sales')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
                {selectedFamily.topItems.map((it) => (
                  <tr key={it.itemName} className="hover:bg-white dark:hover:bg-slate-900/60">
                    <td className="py-2 px-2 sm:px-3 font-bold text-slate-900 dark:text-white">{it.itemName}</td>
                    <td className="py-2 px-2 sm:px-3 text-right font-semibold text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap">
                      {Math.round(it.ordersSold).toLocaleString('en-US')}
                    </td>
                    <td className="py-2 px-2 sm:px-3 text-right font-extrabold text-slate-900 dark:text-white tabular-nums whitespace-nowrap">
                      {Math.round(it.exactUnitsServed).toLocaleString('en-US')}
                    </td>
                    <td className="py-2 px-2 sm:px-3 text-right font-bold text-emerald-700 dark:text-emerald-400 tabular-nums whitespace-nowrap">
                      {fmtUsd(it.netSalesUsd, 0)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  )
}

export function ExecutiveStoresRankingPanel({
  storeRows,
  chainVentasFoodCostPct,
  chainTheoPctOfSales,
  chainPhysicalPctOfSales,
  selectedStoreId,
  onSelectStore,
  statusThresholds = TVF_STATUS_THRESHOLDS,
  accessScope = 'chain',
}: {
  storeRows: ExecutiveStoreComparisonRow[]
  chainVentasFoodCostPct?: number | null
  chainTheoPctOfSales?: number
  chainPhysicalPctOfSales?: number
  selectedStoreId: string
  onSelectStore: (storeId: string) => void
  statusThresholds?: TvfStatusThresholds
  accessScope?: 'chain' | 'zone' | 'store'
}) {
  const { t } = useLanguage()

  const sortedStores = [...storeRows].sort((a, b) => {
    const aMeas = a.allMeasuredItemsCount > 0 ? 1 : 0
    const bMeas = b.allMeasuredItemsCount > 0 ? 1 : 0
    if (aMeas !== bMeas) return bMeas - aMeas
    return b.allDiffCostStoreUsd - a.allDiffCostStoreUsd
  })

  const chainTotals = storeRows.reduce(
    (acc, r) => {
      acc.sales += r.netSalesUsd
      acc.orders += r.orderCount
      acc.tacos += r.tacosSold
      acc.burritos += r.burritosSold
      acc.tortas += r.tortasSold
      acc.meatsTheoBags += r.meatsTheoBags
      acc.meatsPhysBags += r.meatsPhysicalBags
      acc.meatsTheoLbs += r.meatsTheoRawLbs
      acc.meatsPhysLbs += r.meatsPhysicalRawLbs
      acc.meatsDiffStore += r.meatsDiffCostStoreUsd
      acc.meatsDiffBodega += r.meatsDiffCostBodegaUsd
      acc.meatsEquivTacos += r.meatsEquivTacosDiff
      acc.allTheoStore += r.allTheoCostStoreUsd
      acc.allPhysStore += r.allPhysicalCostStoreUsd
      acc.allTheoBodega += r.allTheoCostBodegaUsd
      acc.allPhysBodega += r.allPhysicalCostBodegaUsd
      acc.allDiffStore += r.allDiffCostStoreUsd
      acc.allDiffBodega += r.allDiffCostBodegaUsd
      return acc
    },
    {
      sales: 0,
      orders: 0,
      tacos: 0,
      burritos: 0,
      tortas: 0,
      meatsTheoBags: 0,
      meatsPhysBags: 0,
      meatsTheoLbs: 0,
      meatsPhysLbs: 0,
      meatsDiffStore: 0,
      meatsDiffBodega: 0,
      meatsEquivTacos: 0,
      allTheoStore: 0,
      allPhysStore: 0,
      allTheoBodega: 0,
      allPhysBodega: 0,
      allDiffStore: 0,
      allDiffBodega: 0,
    }
  )

  const chainMeatsDiffLbs = chainTotals.meatsPhysLbs - chainTotals.meatsTheoLbs
  const chainMeatsDiffPctNum =
    chainTotals.meatsTheoLbs > 0.5 ? ((chainMeatsDiffLbs / chainTotals.meatsTheoLbs) * 100) : null
  const chainMeatsDiffPct = chainMeatsDiffPctNum !== null ? chainMeatsDiffPctNum.toFixed(1) : '0.0'
  const chainAllTheo = chainTotals.allTheoStore
  const chainAllPhys = chainTotals.allPhysStore
  const chainAllDiffPctNum =
    chainAllTheo > 1 ? ((chainAllPhys - chainAllTheo) / chainAllTheo) * 100 : null
  const chainMeatsStatus = evaluateTvfStatusByPct(
    { hasMeasuredSpan: chainMeatsDiffPctNum !== null, diffPct: chainMeatsDiffPctNum },
    statusThresholds
  )
  const chainAllStatus = evaluateTvfStatusByPct(
    { hasMeasuredSpan: chainAllDiffPctNum !== null, diffPct: chainAllDiffPctNum },
    statusThresholds
  )
  const chainEff =
    chainAllPhys > 0 ? ((chainAllTheo / chainAllPhys) * 100).toFixed(1) : null
  const isSingleStoreView = storeRows.length === 1 || accessScope === 'store'
  const isZoneView = !isSingleStoreView && accessScope === 'zone'
  const chainMeatsCostDiff = chainTotals.meatsDiffStore
  const chainAllCostDiff = chainTotals.allDiffStore
  const chainMatchedSpanSales = storeRows.reduce((a, r) => a + (r.matchedSpanSalesUsd || 0), 0)
  const displayChainTheoPct =
    chainTheoPctOfSales !== undefined
      ? chainTheoPctOfSales
      : chainMatchedSpanSales > 0
        ? (chainAllTheo / chainMatchedSpanSales) * 100
        : null
  const displayChainPhysPct =
    chainPhysicalPctOfSales !== undefined
      ? chainPhysicalPctOfSales
      : chainMatchedSpanSales > 0
        ? (chainAllPhys / chainMatchedSpanSales) * 100
        : null

  const renderStoreColor = (st: VarianceHealthStatus) =>
    st === 'critical'
      ? 'text-rose-600 dark:text-rose-400'
      : st === 'warning'
        ? 'text-amber-700 dark:text-amber-400'
        : 'text-slate-900 dark:text-white'

  return (
    <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden mb-6 print:shadow-none print:border-slate-300">
      <div className="px-4 py-3.5 sm:px-5 sm:py-4 border-b border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Store className="w-4 h-4 text-red-600 shrink-0" />
            <span>
              {isSingleStoreView
                ? t('tvf.sec_single_store_title')
                : isZoneView
                  ? t('tvf.sec_zone_stores_title').replace('{n}', String(storeRows.length))
                  : t('tvf.sec_stores_title')}
            </span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {t('tvf.sec_stores_subtitle')}
          </p>
        </div>
      </div>

      {/* VISTA MÓVIL LIMPIA EN TARJETAS (CERO SCROLL HORIZONTAL) */}
      <div className="md:hidden print:hidden divide-y divide-slate-100 dark:divide-slate-800">
        {sortedStores.map((st) => {
          const isActive = String(st.storeId) === selectedStoreId
          const meatCostDiff = st.meatsDiffCostStoreUsd
          const allCostDiff = st.allDiffCostStoreUsd
          const stAllEffPct = st.allEfficiencyPct
          const stStatus = st.status
          const meatStatus = evaluateTvfStatusByPct(
            { hasMeasuredSpan: st.meatsMeasuredCount > 0, diffPct: st.meatsDiffPct },
            statusThresholds
          )
          const stRealFcPct =
            st.physicalPctOfSales !== undefined
              ? st.physicalPctOfSales
              : st.netSalesUsd > 0 && st.allMeasuredItemsCount > 0
                ? (st.allPhysicalCostStoreUsd / st.netSalesUsd) * 100
                : null

          return (
            <div
              key={st.storeId}
              onClick={() => {
                if (!isSingleStoreView) onSelectStore(String(st.storeId))
              }}
              className={`p-3.5 transition-colors ${isSingleStoreView ? '' : 'cursor-pointer active:bg-slate-50 dark:active:bg-slate-800/60 '} ${
                isActive
                  ? 'bg-slate-50 dark:bg-slate-800/50 border-l-2 border-l-red-600'
                  : stStatus === 'critical'
                    ? 'border-l-2 border-l-rose-400'
                    : ''
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 font-bold text-sm text-slate-900 dark:text-white">
                    <span className="truncate">{st.storeName}</span>
                    {!isSingleStoreView && <ArrowRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                    <strong className="text-slate-800 dark:text-slate-200">{fmtUsd(st.netSalesUsd, 0)}</strong>
                    {st.ventasFoodCostPct !== null && st.ventasFoodCostPct !== undefined && stRealFcPct !== null && (
                      <>
                        {' · '}
                        {t('tvf.st_fc_ventas_short')} {st.ventasFoodCostPct.toFixed(1)}% →{' '}
                        <strong className={renderStoreColor(stStatus)}>
                          {t('tvf.st_fc_real_short')} {stRealFcPct.toFixed(1)}%
                        </strong>
                      </>
                    )}
                  </div>
                </div>
                <div className="shrink-0">
                  <StatusPill status={stStatus} compact />
                </div>
              </div>

              <div className="mt-2.5 grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 dark:border-slate-800/80 tabular-nums">
                <div>
                  <div className="text-[10px] font-semibold uppercase text-slate-400 dark:text-slate-500">
                    {t('tvf.st_col_leak_total')}
                  </div>
                  {st.allMeasuredItemsCount > 0 ? (
                    <div className="flex items-baseline gap-1.5 mt-0.5">
                      <span className={`text-sm font-black ${renderStoreColor(stStatus)}`}>
                        {fmtSignedUsd(allCostDiff, 0)}
                      </span>
                      {stAllEffPct !== null && (
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          {stAllEffPct.toFixed(1)}%
                        </span>
                      )}
                    </div>
                  ) : (
                    <div className="text-xs text-slate-400 mt-0.5">—</div>
                  )}
                </div>

                <div className="text-right">
                  <div className="text-[10px] font-semibold uppercase text-slate-400 dark:text-slate-500">
                    {t('tvf.st_col_meats_focus')}
                  </div>
                  {st.meatsMeasuredCount > 0 ? (
                    <div className="mt-0.5">
                      <span className={`text-sm font-black ${renderStoreColor(meatStatus)}`}>
                        {fmtSignedUsd(meatCostDiff, 0)}
                      </span>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 ml-1">
                        ({fmtSignedNum(st.meatsDiffRawLbs, 0)} {t('tvf.lbs_short')})
                      </span>
                    </div>
                  ) : (
                    <div className="text-xs text-slate-400 mt-0.5">—</div>
                  )}
                </div>
              </div>
            </div>
          )
        })}

        {/* Total Consolidado Móvil */}
        <div className="bg-slate-50 dark:bg-slate-800/80 border-t border-slate-200 dark:border-slate-700 p-3.5 tabular-nums">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-slate-900 dark:text-white">
              {isSingleStoreView
                ? t('tvf.st_total_single_store_row')
                : isZoneView
                  ? t('tvf.st_total_zone_row').replace('{n}', String(storeRows.length))
                  : t('tvf.st_total_chain_row')}
            </span>
            <span className="text-xs font-black text-slate-900 dark:text-white">{fmtUsd(chainTotals.sales, 0)}</span>
          </div>
          <div className="mt-1.5 flex items-center justify-between text-xs">
            <span className="text-slate-600 dark:text-slate-300">
              {t('tvf.st_col_leak_total')}:{' '}
              <strong className={renderStoreColor(chainAllStatus)}>{fmtSignedUsd(chainAllCostDiff, 0)}</strong>
              {chainEff ? ` (${chainEff}%)` : ''}
            </span>
            <span className="text-slate-600 dark:text-slate-300">
              {t('tvf.st_col_meats_focus')}:{' '}
              <strong className={renderStoreColor(chainMeatsStatus)}>{fmtSignedUsd(chainMeatsCostDiff, 0)}</strong>
            </span>
          </div>
        </div>
      </div>

      {/* VISTA ESCRITORIO LIMPIA — 5 COLUMNAS ESENCIALES */}
      <div className="hidden md:block print:block overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="bg-slate-50/80 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-700 text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
              <th className="py-3 px-4 text-left">{t('tvf.st_col_store')}</th>
              <th className="py-3 px-4 text-left">{t('tvf.st_col_food_cost')}</th>
              <th className="py-3 px-4 text-right">{t('tvf.st_col_leak_total')}</th>
              <th className="py-3 px-4 text-right">{t('tvf.st_col_meats_focus')}</th>
              <th className="py-3 px-4 text-right">{t('tvf.st_col_status')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {sortedStores.map((st) => {
              const isActive = String(st.storeId) === selectedStoreId
              const meatCostDiff = st.meatsDiffCostStoreUsd
              const allCostDiff = st.allDiffCostStoreUsd
              const stAllEffPct = st.allEfficiencyPct
              const stStatus = st.status
              const meatStatus = evaluateTvfStatusByPct(
                { hasMeasuredSpan: st.meatsMeasuredCount > 0, diffPct: st.meatsDiffPct },
                statusThresholds
              )
              const stRealFcPct =
                st.physicalPctOfSales !== undefined
                  ? st.physicalPctOfSales
                  : st.netSalesUsd > 0 && st.allMeasuredItemsCount > 0
                    ? (st.allPhysicalCostStoreUsd / st.netSalesUsd) * 100
                    : null

              return (
                <tr
                  key={st.storeId}
                  onClick={() => {
                    if (!isSingleStoreView) onSelectStore(String(st.storeId))
                  }}
                  className={`${isSingleStoreView ? '' : 'cursor-pointer '}transition-colors ${
                    isActive
                      ? 'bg-slate-50 dark:bg-slate-800/60'
                      : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/40'
                  }`}
                >
                  {/* 1. Sucursal + Ventas */}
                  <td className="py-3.5 px-4 whitespace-nowrap">
                    <div className="flex items-center gap-1.5 font-bold text-sm text-slate-900 dark:text-white">
                      <span>{st.storeName}</span>
                      {!isSingleStoreView && (
                        <ArrowRight className="w-3.5 h-3.5 text-slate-300 dark:text-slate-600 print:hidden" />
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                      {fmtUsd(st.netSalesUsd, 0)} · {st.orderCount.toLocaleString('en-US')} {t('tvf.orders_count_fmt')}
                    </div>
                  </td>

                  {/* 2. Food Cost: Ventas → Real */}
                  <td className="py-3.5 px-4 whitespace-nowrap tabular-nums">
                    {stRealFcPct !== null || (st.ventasFoodCostPct !== null && st.ventasFoodCostPct !== undefined) ? (
                      <div className="space-y-1 max-w-[210px]">
                        <div className="flex items-baseline gap-1.5 text-xs">
                          {st.ventasFoodCostPct !== null && st.ventasFoodCostPct !== undefined && (
                            <span className="text-slate-500 dark:text-slate-400">
                              {t('tvf.st_fc_ventas_short')} <strong className="text-slate-700 dark:text-slate-300">{st.ventasFoodCostPct.toFixed(1)}%</strong>
                            </span>
                          )}
                          {st.ventasFoodCostPct !== null && st.ventasFoodCostPct !== undefined && stRealFcPct !== null && (
                            <span className="text-slate-400">→</span>
                          )}
                          {stRealFcPct !== null && (
                            <span className={`font-black ${renderStoreColor(stStatus)}`}>
                              {t('tvf.st_fc_real_short')} {stRealFcPct.toFixed(1)}%
                            </span>
                          )}
                        </div>
                        {stRealFcPct !== null && (
                          <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                            <div
                              className={`h-full rounded-full ${
                                stStatus === 'critical'
                                  ? 'bg-rose-500'
                                  : stStatus === 'warning'
                                    ? 'bg-amber-500'
                                    : 'bg-slate-400 dark:bg-slate-500'
                              }`}
                              style={{ width: `${Math.min(100, Math.max(8, (stRealFcPct / 50) * 100))}%` }}
                            />
                          </div>
                        )}
                      </div>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>

                  {/* 3. Fuga / Ahorro Total */}
                  <td className="py-3.5 px-4 text-right whitespace-nowrap tabular-nums">
                    {st.allMeasuredItemsCount > 0 ? (
                      <>
                        <div className={`text-sm font-black ${renderStoreColor(stStatus)}`}>
                          {fmtSignedUsd(allCostDiff, 0)}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          {t('tvf.st_col_efficiency')}: {stAllEffPct !== null ? `${stAllEffPct.toFixed(1)}%` : '—'}
                        </div>
                      </>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>

                  {/* 4. Carnes (Lbs y $) */}
                  <td className="py-3.5 px-4 text-right whitespace-nowrap tabular-nums">
                    {st.meatsMeasuredCount > 0 ? (
                      <>
                        <div className={`font-bold ${renderStoreColor(meatStatus)}`}>
                          {fmtSignedUsd(meatCostDiff, 0)}{' '}
                          <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                            ({fmtSignedNum(st.meatsDiffRawLbs, 0)} {t('tvf.lbs_short')})
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          {Math.round(st.meatsTheoRawLbs).toLocaleString('en-US')} → {Math.round(st.meatsPhysicalRawLbs).toLocaleString('en-US')} {t('tvf.lbs_short')}
                          {st.asadaRealOzPerTaco !== null && (
                            <>
                              {' · '}
                              <span
                                className={
                                  st.asadaRealOzPerTaco >
                                  CALIBRATED_PROTEIN_SPECS.asada.tacoOz + CALIBRATED_PROTEIN_SPECS.asada.tacoToleranceOz
                                    ? 'font-semibold text-rose-600 dark:text-rose-400'
                                    : ''
                                }
                              >
                                {st.asadaRealOzPerTaco.toFixed(2)} {t('tvf.oz_per_taco_short')}
                              </span>
                            </>
                          )}
                        </div>
                      </>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>

                  {/* 5. Estado */}
                  <td className="py-3.5 px-4 text-right whitespace-nowrap">
                    <StatusPill status={stStatus} />
                  </td>
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr className="bg-slate-50 dark:bg-slate-800/80 text-slate-900 dark:text-white border-t border-slate-200 dark:border-slate-700 font-bold text-xs tabular-nums">
              <td className="py-3.5 px-4">
                <div>
                  {isSingleStoreView
                    ? t('tvf.st_total_single_store_row')
                    : isZoneView
                      ? t('tvf.st_total_zone_row').replace('{n}', String(storeRows.length))
                      : t('tvf.st_total_chain_row')}
                </div>
                <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  {fmtUsd(chainTotals.sales, 0)} · {chainTotals.orders.toLocaleString('en-US')} {t('tvf.orders_count_fmt')}
                </div>
              </td>
              <td className="py-3.5 px-4">
                {chainVentasFoodCostPct !== null && chainVentasFoodCostPct !== undefined && (
                  <span className="text-slate-500 dark:text-slate-400">
                    {t('tvf.st_fc_ventas_short')} <strong className="text-slate-800 dark:text-slate-200">{chainVentasFoodCostPct.toFixed(1)}%</strong> →{' '}
                  </span>
                )}
                {displayChainPhysPct !== null && (
                  <span className={`font-black ${renderStoreColor(chainAllStatus)}`}>
                    {t('tvf.st_fc_real_short')} {displayChainPhysPct.toFixed(1)}%
                  </span>
                )}
              </td>
              <td className="py-3.5 px-4 text-right">
                <div className={`text-sm font-black ${renderStoreColor(chainAllStatus)}`}>
                  {fmtSignedUsd(chainAllCostDiff, 0)}
                </div>
                {chainEff && (
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {t('tvf.st_col_efficiency')}: {chainEff}%
                  </div>
                )}
              </td>
              <td className="py-3.5 px-4 text-right">
                <div className={`font-black ${renderStoreColor(chainMeatsStatus)}`}>
                  {fmtSignedUsd(chainMeatsCostDiff, 0)}{' '}
                  <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    ({fmtSignedNum(chainMeatsDiffLbs, 0)} {t('tvf.lbs_short')})
                  </span>
                </div>
                <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  {Math.round(chainTotals.meatsTheoLbs).toLocaleString('en-US')} → {Math.round(chainTotals.meatsPhysLbs).toLocaleString('en-US')} {t('tvf.lbs_short')}
                </div>
              </td>
              <td className="py-3.5 px-4 text-right">
                <StatusPill status={chainAllStatus} />
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  )
}
