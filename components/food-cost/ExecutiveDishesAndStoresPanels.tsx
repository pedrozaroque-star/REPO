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
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-rose-100 text-rose-800 dark:bg-rose-950/70 dark:text-rose-300 border border-rose-300 dark:border-rose-800">
        <AlertTriangle className="w-3 h-3" />
        {t('tvf.status_critical')}
      </span>
    )
  }
  if (status === 'warning') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
        <AlertTriangle className="w-3 h-3" />
        {t('tvf.status_warning')}
      </span>
    )
  }
  if (status === 'saving') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-sky-100 text-sky-800 dark:bg-sky-950/70 dark:text-sky-300 border border-sky-300 dark:border-sky-800">
        <TrendingDown className="w-3 h-3" />
        {t('tvf.status_saving')}
      </span>
    )
  }
  if (status === 'negative_consumption') {
    return (
      <span
        title={t('tvf.negative_hint')}
        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-purple-100 text-purple-900 dark:bg-purple-950/75 dark:text-purple-200 border border-purple-300 dark:border-purple-700"
      >
        <AlertTriangle className="w-3 h-3 shrink-0" />
        {compact ? t('tvf.status_negative_consumption_short') : t('tvf.status_negative_consumption')}
      </span>
    )
  }
  if (status === 'unmeasured') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400 border border-slate-300 dark:border-slate-700">
        <Clock className="w-3 h-3" />
        {t('tvf.status_unmeasured')}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800">
      <CheckCircle2 className="w-3 h-3" />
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
  costMode,
  selectedStoreId,
  onSelectStore,
  statusThresholds = TVF_STATUS_THRESHOLDS,
  accessScope = 'chain',
}: {
  storeRows: ExecutiveStoreComparisonRow[]
  costMode: 'store' | 'bodega'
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
    const aCost = costMode === 'store' ? a.allDiffCostStoreUsd : a.allDiffCostBodegaUsd
    const bCost = costMode === 'store' ? b.allDiffCostStoreUsd : b.allDiffCostBodegaUsd
    return bCost - aCost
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

  const chainMeatsDiffBags = chainTotals.meatsPhysBags - chainTotals.meatsTheoBags
  const chainMeatsDiffLbs = chainTotals.meatsPhysLbs - chainTotals.meatsTheoLbs
  const chainMeatsDiffPctNum =
    chainTotals.meatsTheoLbs > 0.5 ? ((chainMeatsDiffLbs / chainTotals.meatsTheoLbs) * 100) : null
  const chainMeatsDiffPct = chainMeatsDiffPctNum !== null ? chainMeatsDiffPctNum.toFixed(1) : '0.0'
  const chainAllTheo = costMode === 'store' ? chainTotals.allTheoStore : chainTotals.allTheoBodega
  const chainAllPhys = costMode === 'store' ? chainTotals.allPhysStore : chainTotals.allPhysBodega
  const chainAllDiffPctNum =
    chainAllTheo > 1 ? ((chainAllPhys - chainAllTheo) / chainAllTheo) * 100 : null
  const chainMeatsStatus = evaluateTvfStatusByPct(
    { hasMeasuredSpan: chainMeatsDiffPctNum !== null, diffPct: chainMeatsDiffPctNum, diffUnits: chainMeatsDiffBags },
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
  const chainMeatsCostDiff = costMode === 'store' ? chainTotals.meatsDiffStore : chainTotals.meatsDiffBodega
  const chainAllCostDiff = costMode === 'store' ? chainTotals.allDiffStore : chainTotals.allDiffBodega

  return (
    <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden mb-8 print:shadow-none print:border-slate-300">
      <div className="p-3.5 sm:p-5 border-b border-slate-200 dark:border-slate-800">
        <h2 className="text-sm sm:text-base md:text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
          <Store className="w-4 h-4 sm:w-5 sm:h-5 text-red-600 shrink-0" />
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

      {/* VISTA MÓVIL NATIVA EN TARJETAS (CERO SCROLL HORIZONTAL) */}
      <div className="md:hidden print:hidden divide-y divide-slate-100 dark:divide-slate-800">
        {sortedStores.map((st) => {
          const isActive = String(st.storeId) === selectedStoreId
          const meatCostDiff = costMode === 'store' ? st.meatsDiffCostStoreUsd : st.meatsDiffCostBodegaUsd
          const allCostDiff = costMode === 'store' ? st.allDiffCostStoreUsd : st.allDiffCostBodegaUsd
          const stAllDiffPct = costMode === 'store' ? st.allDiffPct : st.allDiffPctBodega
          const stAllEffPct = costMode === 'store' ? st.allEfficiencyPct : st.allEfficiencyPctBodega
          const stStatus =
            costMode === 'store' || st.status === 'negative_consumption'
              ? st.status
              : evaluateTvfStatusByPct(
                  { hasMeasuredSpan: st.allMeasuredItemsCount > 0, diffPct: stAllDiffPct },
                  statusThresholds
                )
          const meatStatus = evaluateTvfStatusByPct(
            { hasMeasuredSpan: st.meatsMeasuredCount > 0, diffPct: st.meatsDiffPct, diffUnits: st.meatsDiffBags },
            statusThresholds
          )
          const meatColor =
            meatStatus === 'critical'
              ? 'text-rose-600 dark:text-rose-400'
              : meatStatus === 'warning'
                ? 'text-amber-600 dark:text-amber-400'
                : meatStatus === 'saving'
                  ? 'text-sky-600 dark:text-sky-400'
                  : 'text-emerald-600 dark:text-emerald-400'
          const allColor =
            stStatus === 'critical'
              ? 'text-rose-600 dark:text-rose-400'
              : stStatus === 'warning'
                ? 'text-amber-600 dark:text-amber-400'
                : stStatus === 'saving'
                  ? 'text-sky-600 dark:text-sky-400'
                  : 'text-emerald-600 dark:text-emerald-400'

          return (
            <div
              key={st.storeId}
              onClick={() => {
                if (!isSingleStoreView) onSelectStore(String(st.storeId))
              }}
              className={`p-3.5 transition-colors ${isSingleStoreView ? '' : 'cursor-pointer active:bg-slate-50 dark:active:bg-slate-800/60 '} ${
                isActive
                  ? 'bg-amber-50/70 dark:bg-amber-950/25'
                  : stStatus === 'critical'
                    ? 'bg-rose-50/25 dark:bg-rose-950/10'
                    : ''
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 font-black text-sm text-slate-900 dark:text-white">
                    <span className="truncate">{st.storeName}</span>
                    {!isSingleStoreView && <ArrowRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />}
                  </div>
                  <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 mt-0.5 tabular-nums">
                    <span className="font-extrabold text-slate-900 dark:text-white">{fmtUsd(st.netSalesUsd, 0)}</span>{' '}
                    · {st.orderCount.toLocaleString('en-US')} {t('tvf.orders_count_fmt')}
                  </div>
                  <div className="text-[10px] font-bold text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                    🌮 {st.tacosSold.toLocaleString('en-US')} · 🌯 {st.burritosSold.toLocaleString('en-US')} · 🥖 {st.tortasSold.toLocaleString('en-US')}
                  </div>
                </div>
                <div className="shrink-0">
                  <StatusPill status={stStatus} compact />
                </div>
              </div>

              <div className="mt-2.5 grid grid-cols-2 gap-2">
                <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 p-2.5 tabular-nums">
                  <div className="text-[10px] font-extrabold uppercase text-slate-500 dark:text-slate-400">
                    {t('tvf.st_col_meats_diff')}
                  </div>
                  {st.meatsMeasuredCount > 0 ? (
                    <>
                      <div className={`text-sm font-black mt-0.5 ${meatColor}`}>
                        {fmtSignedUsd(meatCostDiff, 0)}
                      </div>
                      <div className="text-[10px] font-bold text-slate-700 dark:text-slate-300">
                        {fmtSignedNum(st.meatsDiffBags, 1)} {t('tvf.bags_short')} ({fmtSignedNum(st.meatsDiffRawLbs, 0)} {t('tvf.lbs_short')})
                        {st.meatsDiffPct !== null ? ` · ${fmtSignedNum(st.meatsDiffPct, 1)}%` : ''}
                      </div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                        {t('tvf.card_pos_short')} {st.meatsTheoBags.toFixed(1)} · {t('tvf.card_actual_short')} {st.meatsPhysicalBags.toFixed(1)}
                      </div>
                    </>
                  ) : (
                    <div className="text-xs font-bold text-slate-400 mt-1">—</div>
                  )}
                </div>

                <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/60 p-2.5 tabular-nums">
                  <div className="text-[10px] font-extrabold uppercase text-slate-500 dark:text-slate-400">
                    {t('tvf.st_col_all_cost_diff')}
                  </div>
                  {st.allMeasuredItemsCount > 0 ? (
                    <>
                      <div className={`text-sm font-black mt-0.5 ${allColor}`}>
                        {fmtSignedUsd(allCostDiff, 0)}
                        {stAllDiffPct !== null && Number.isFinite(stAllDiffPct) && (
                          <span className="text-[10px] font-bold ml-1">
                            ({stAllDiffPct > 0 ? '+' : ''}{stAllDiffPct.toFixed(1)}%)
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] font-bold text-slate-700 dark:text-slate-300">
                        {t('tvf.st_col_efficiency')}: {stAllEffPct !== null ? `${stAllEffPct.toFixed(1)}%` : '—'}
                      </div>
                      {st.meatsMeasuredCount > 0 && (
                        <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                          {st.asadaRealOzPerTaco !== null ? `${st.asadaRealOzPerTaco.toFixed(2)} ${t('tvf.oz_per_taco_short')} · ` : ''}
                          {fmtSignedNum(st.meatsEquivTacosDiff, 0)} {t('tvf.tacos_equiv_short')}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="text-xs font-bold text-slate-400 mt-1">—</div>
                  )}
                </div>
              </div>
            </div>
          )
        })}

        {/* Total Consolidado Móvil */}
        <div className="bg-slate-100 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 p-3.5 tabular-nums">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-black text-slate-900 dark:text-white">
              {isSingleStoreView
                ? t('tvf.st_total_single_store_row')
                : isZoneView
                  ? t('tvf.st_total_zone_row').replace('{n}', String(storeRows.length))
                  : t('tvf.st_total_chain_row')}
            </span>
            <span className="text-xs font-black text-slate-900 dark:text-white">{fmtUsd(chainTotals.sales, 0)}</span>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2 text-[11px]">
            <div>
              <span className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 block">
                {t('tvf.st_col_meats_cost_diff')}
              </span>
              <span
                className={`font-black ${
                  chainMeatsStatus === 'critical'
                    ? 'text-rose-700 dark:text-rose-400'
                    : chainMeatsStatus === 'warning'
                      ? 'text-amber-700 dark:text-amber-400'
                      : chainMeatsStatus === 'saving'
                        ? 'text-sky-700 dark:text-sky-400'
                        : 'text-emerald-700 dark:text-emerald-400'
                }`}
              >
                {fmtSignedUsd(chainMeatsCostDiff, 0)} ({Number(chainMeatsDiffPct) > 0 ? '+' : ''}{chainMeatsDiffPct}%)
              </span>
            </div>
            <div className="text-right">
              <span className="text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 block">
                {t('tvf.st_col_all_cost_diff')}
              </span>
              <span
                className={`font-black ${
                  chainAllStatus === 'critical'
                    ? 'text-rose-700 dark:text-rose-400'
                    : chainAllStatus === 'warning'
                      ? 'text-amber-700 dark:text-amber-400'
                      : chainAllStatus === 'saving'
                        ? 'text-sky-700 dark:text-sky-400'
                        : 'text-emerald-700 dark:text-emerald-400'
                }`}
              >
                {fmtSignedUsd(chainAllCostDiff, 0)}
                {chainEff ? ` · ${chainEff}%` : ''}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="hidden md:block print:block overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700 text-[11px] font-extrabold uppercase text-slate-600 dark:text-slate-300">
              <th className="py-3 px-3 text-left">{t('tvf.st_col_store')}</th>
              <th className="py-3 px-3 text-right">{t('tvf.st_col_sales')}</th>
              <th className="py-3 px-3 text-center">{t('tvf.st_col_dishes')}</th>
              <th className="py-3 px-3 text-right">{t('tvf.st_col_meats_theo')}</th>
              <th className="py-3 px-3 text-right">{t('tvf.st_col_meats_phys')}</th>
              <th className="py-3 px-3 text-right">{t('tvf.st_col_meats_diff')}</th>
              <th className="py-3 px-3 text-right">{t('tvf.st_col_meats_cost_diff')}</th>
              <th className="py-3 px-3 text-center">{t('tvf.st_col_portion_comp')}</th>
              <th className="py-3 px-3 text-right">{t('tvf.st_col_all_cost_diff')}</th>
              <th className="py-3 px-3 text-center">{t('tvf.st_col_efficiency')}</th>
              <th className="py-3 px-3 text-center">{t('tvf.st_col_status')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {sortedStores.map((st) => {
              const isActive = String(st.storeId) === selectedStoreId
              const meatCostDiff = costMode === 'store' ? st.meatsDiffCostStoreUsd : st.meatsDiffCostBodegaUsd
              const allCostDiff = costMode === 'store' ? st.allDiffCostStoreUsd : st.allDiffCostBodegaUsd
              const stAllDiffPct = costMode === 'store' ? st.allDiffPct : st.allDiffPctBodega
              const stAllEffPct = costMode === 'store' ? st.allEfficiencyPct : st.allEfficiencyPctBodega
              const stStatus =
                costMode === 'store' || st.status === 'negative_consumption'
                  ? st.status
                  : evaluateTvfStatusByPct(
                      { hasMeasuredSpan: st.allMeasuredItemsCount > 0, diffPct: stAllDiffPct },
                      statusThresholds
                    )
              const meatStatus = evaluateTvfStatusByPct(
                { hasMeasuredSpan: st.meatsMeasuredCount > 0, diffPct: st.meatsDiffPct, diffUnits: st.meatsDiffBags },
                statusThresholds
              )
              return (
                <tr
                  key={st.storeId}
                  onClick={() => {
                    if (!isSingleStoreView) onSelectStore(String(st.storeId))
                  }}
                  className={`${isSingleStoreView ? '' : 'cursor-pointer '}transition-colors ${
                    isActive
                      ? 'bg-amber-50/70 dark:bg-amber-950/25'
                      : stStatus === 'critical'
                        ? 'bg-rose-50/25 hover:bg-rose-50/60 dark:bg-rose-950/10 dark:hover:bg-rose-950/25'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <td className="py-3 px-3 font-black text-slate-900 dark:text-white whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <span>{st.storeName}</span>
                      {!isSingleStoreView && (
                        <ArrowRight className="w-3.5 h-3.5 text-slate-400 print:hidden" />
                      )}
                    </div>
                  </td>
                  <td className="py-3 px-3 text-right whitespace-nowrap">
                    <div className="font-extrabold text-slate-900 dark:text-white">{fmtUsd(st.netSalesUsd, 0)}</div>
                    <div className="text-[10px] text-slate-500">
                      {st.orderCount.toLocaleString('en-US')} {t('tvf.orders_count_fmt')}
                    </div>
                  </td>
                  <td className="py-3 px-3 text-center whitespace-nowrap">
                    <div className="font-bold text-slate-800 dark:text-slate-200">
                      🌮 {st.tacosSold.toLocaleString('en-US')} · 🌯 {st.burritosSold.toLocaleString('en-US')} · 🥖 {st.tortasSold.toLocaleString('en-US')}
                    </div>
                  </td>
                  <td className="py-3 px-3 text-right whitespace-nowrap">
                    <div className="font-bold text-slate-800 dark:text-slate-200">
                      {st.meatsTheoBags.toFixed(1)} {t('tvf.bags_short')}
                    </div>
                    <div className="text-[10px] text-slate-500">
                      {Math.round(st.meatsTheoRawLbs).toLocaleString('en-US')} {t('tvf.lbs_short')}
                    </div>
                  </td>
                  <td className="py-3 px-3 text-right whitespace-nowrap">
                    {st.meatsMeasuredCount > 0 ? (
                      <>
                        <div className="font-extrabold text-slate-900 dark:text-white">
                          {st.meatsPhysicalBags.toFixed(1)} {t('tvf.bags_short')}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {Math.round(st.meatsPhysicalRawLbs).toLocaleString('en-US')} {t('tvf.lbs_short')}
                        </div>
                      </>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                  <td className="py-3 px-3 text-right whitespace-nowrap">
                    {st.meatsMeasuredCount > 0 ? (
                      <>
                        <div
                          className={`font-extrabold ${
                            meatStatus === 'critical'
                              ? 'text-rose-600 dark:text-rose-400'
                              : meatStatus === 'warning'
                                ? 'text-amber-600 dark:text-amber-400'
                                : meatStatus === 'saving'
                                  ? 'text-sky-600 dark:text-sky-400'
                                  : 'text-emerald-600 dark:text-emerald-400'
                          }`}
                        >
                          {fmtSignedNum(st.meatsDiffBags, 1)} {t('tvf.bags_short')}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {fmtSignedNum(st.meatsDiffRawLbs, 0)} {t('tvf.lbs_short')}{' '}
                          {st.meatsDiffPct !== null ? `(${fmtSignedNum(st.meatsDiffPct, 1)}%)` : ''}
                        </div>
                      </>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                  <td className="py-3 px-3 text-right whitespace-nowrap">
                    {st.meatsMeasuredCount > 0 ? (
                      <div
                        className={`font-black ${
                          meatStatus === 'critical'
                            ? 'text-rose-600 dark:text-rose-400'
                            : meatStatus === 'warning'
                              ? 'text-amber-600 dark:text-amber-400'
                              : meatStatus === 'saving'
                                ? 'text-sky-600 dark:text-sky-400'
                                : 'text-emerald-600 dark:text-emerald-400'
                        }`}
                      >
                        {fmtSignedUsd(meatCostDiff, 0)}
                      </div>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                  <td className="py-3 px-3 text-center whitespace-nowrap">
                    {st.meatsMeasuredCount > 0 ? (
                      <>
                        {st.asadaRealOzPerTaco !== null && (
                          <div
                            className={`font-bold ${
                              st.asadaRealOzPerTaco >
                              CALIBRATED_PROTEIN_SPECS.asada.tacoOz + CALIBRATED_PROTEIN_SPECS.asada.tacoToleranceOz
                                ? 'text-rose-600 dark:text-rose-400'
                                : 'text-slate-800 dark:text-slate-200'
                            }`}
                            title={`${CALIBRATED_PROTEIN_SPECS.asada.displayNameEs}: ${CALIBRATED_PROTEIN_SPECS.asada.tacoOz.toFixed(2)} oz (${CALIBRATED_PROTEIN_SPECS.asada.scoopStampSmall})`}
                          >
                            {st.asadaRealOzPerTaco.toFixed(2)} {t('tvf.oz_per_taco_short')}
                          </div>
                        )}
                        <div className="text-[10px] text-slate-500">
                          {fmtSignedNum(st.meatsEquivTacosDiff, 0)} {t('tvf.tacos_equiv_short')}
                        </div>
                      </>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                  <td className="py-3 px-3 text-right whitespace-nowrap">
                    {st.allMeasuredItemsCount > 0 ? (
                      <>
                        <div
                          className={`font-black ${
                            stStatus === 'critical'
                              ? 'text-rose-600 dark:text-rose-400'
                              : stStatus === 'warning'
                                ? 'text-amber-600 dark:text-amber-400'
                                : stStatus === 'saving'
                                  ? 'text-sky-600 dark:text-sky-400'
                                  : 'text-emerald-600 dark:text-emerald-400'
                          }`}
                        >
                          {fmtSignedUsd(allCostDiff, 0)}
                        </div>
                        {stAllDiffPct !== null && Number.isFinite(stAllDiffPct) && (
                          <div className="text-[10px] font-bold text-slate-500 dark:text-slate-400 tabular-nums">
                            ({stAllDiffPct > 0 ? '+' : ''}
                            {stAllDiffPct.toFixed(1)}%)
                          </div>
                        )}
                      </>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                  <td className="py-3 px-3 text-center font-extrabold text-slate-800 dark:text-slate-200">
                    {stAllEffPct !== null ? `${stAllEffPct.toFixed(1)}%` : '—'}
                  </td>
                  <td className="py-3 px-3 text-center whitespace-nowrap">
                    <StatusPill status={stStatus} />
                  </td>
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-t-2 border-slate-300 dark:border-slate-700 font-black text-xs">
              <td className="py-3.5 px-3">
                {isSingleStoreView
                  ? t('tvf.st_total_single_store_row')
                  : isZoneView
                    ? t('tvf.st_total_zone_row').replace('{n}', String(storeRows.length))
                    : t('tvf.st_total_chain_row')}
              </td>
              <td className="py-3.5 px-3 text-right">{fmtUsd(chainTotals.sales, 0)}</td>
              <td className="py-3.5 px-3 text-center">
                🌮 {chainTotals.tacos.toLocaleString('en-US')} · 🌯 {chainTotals.burritos.toLocaleString('en-US')} · 🥖 {chainTotals.tortas.toLocaleString('en-US')}
              </td>
              <td className="py-3.5 px-3 text-right">
                {chainTotals.meatsTheoBags.toFixed(1)} {t('tvf.bags_short')}
                <div className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                  {Math.round(chainTotals.meatsTheoLbs).toLocaleString('en-US')} {t('tvf.lbs_short')}
                </div>
              </td>
              <td className="py-3.5 px-3 text-right">
                {chainTotals.meatsPhysBags.toFixed(1)} {t('tvf.bags_short')}
                <div className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                  {Math.round(chainTotals.meatsPhysLbs).toLocaleString('en-US')} {t('tvf.lbs_short')}
                </div>
              </td>
              <td
                className={`py-3.5 px-3 text-right ${
                  chainMeatsStatus === 'critical'
                    ? 'text-rose-700 dark:text-rose-400'
                    : chainMeatsStatus === 'warning'
                      ? 'text-amber-700 dark:text-amber-400'
                      : chainMeatsStatus === 'saving'
                        ? 'text-sky-700 dark:text-sky-400'
                        : 'text-emerald-700 dark:text-emerald-400'
                }`}
              >
                {fmtSignedNum(chainMeatsDiffBags, 1)} {t('tvf.bags_short')}
                <div className="text-[10px] font-semibold">
                  {fmtSignedNum(chainMeatsDiffLbs, 0)} {t('tvf.lbs_short')} ({Number(chainMeatsDiffPct) > 0 ? '+' : ''}{chainMeatsDiffPct}%)
                </div>
              </td>
              <td
                className={`py-3.5 px-3 text-right ${
                  chainMeatsStatus === 'critical'
                    ? 'text-rose-700 dark:text-rose-400'
                    : chainMeatsStatus === 'warning'
                      ? 'text-amber-700 dark:text-amber-400'
                      : chainMeatsStatus === 'saving'
                        ? 'text-sky-700 dark:text-sky-400'
                        : 'text-emerald-700 dark:text-emerald-400'
                }`}
              >
                {fmtSignedUsd(chainMeatsCostDiff, 0)}
              </td>
              <td className="py-3.5 px-3 text-center text-slate-700 dark:text-slate-300">
                {fmtSignedNum(chainTotals.meatsEquivTacos, 0)} {t('tvf.tacos_equiv_short')}
              </td>
              <td
                className={`py-3.5 px-3 text-right ${
                  chainAllStatus === 'critical'
                    ? 'text-rose-700 dark:text-rose-400'
                    : chainAllStatus === 'warning'
                      ? 'text-amber-700 dark:text-amber-400'
                      : chainAllStatus === 'saving'
                        ? 'text-sky-700 dark:text-sky-400'
                        : 'text-emerald-700 dark:text-emerald-400'
                }`}
              >
                <div>{fmtSignedUsd(chainAllCostDiff, 0)}</div>
                {chainAllDiffPctNum !== null && Number.isFinite(chainAllDiffPctNum) && (
                  <div className="text-[10px] font-semibold opacity-90">
                    ({chainAllDiffPctNum > 0 ? '+' : ''}
                    {chainAllDiffPctNum.toFixed(1)}%)
                  </div>
                )}
              </td>
              <td className="py-3.5 px-3 text-center text-emerald-700 dark:text-emerald-400">
                {chainEff ? `${chainEff}%` : '—'}
              </td>
              <td className="py-3.5 px-3"></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  )
}
