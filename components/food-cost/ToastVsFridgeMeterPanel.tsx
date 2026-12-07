'use client'

/**
 * @module components/food-cost/ToastVsFridgeMeterPanel
 * @description Vista ejecutiva simple de lectura en 5 segundos para Control de Sobrantes vs. Ventas Toast POS:
 *   - MODO 15 SUCURSALES (`selectedStoreNumericId === null`):
 *     1. Tres cuadros grandes: `Con Faltante` · `En Regla` · `Sin Contar`.
 *     2. Una sola tabla limpia de 4 columnas con números cerrados (`Sucursal | Debía Sobrar | Capturaron | Resultado`).
 *   - MODO 1 SUCURSAL (`selectedStoreNumericId !== null`):
 *     1. Botón `← Ver las 15 sucursales` + encabezado limpio de la sucursal.
 *     2. Tres cuadros grandes de esa tienda (`Último Cierre` · `Resultado Último Cierre` · `Acumulado del Periodo`).
 *     3. Una sola tabla limpia `Día por Día` (`Día | Había (Ini + Bodega) | Vendió Toast | Debía Sobrar | Capturaron | Resultado`).
 *
 * @businessRules
 * - 100% bilingüe (`es` / `en`) vía `useLanguage()` (`t('food_cost.fridge_meter.*')`).
 * - Estatus 100% alineado con `evaluateTvfStatusByPct` (`lib/inventory/tvf-status-thresholds.ts`) para garantizar cero contradicciones con `/admin/food-cost/teorico-vs-fisico`.
 * - Fechas en formato oficial de EE. UU. (`MM/DD`) y montos en `USD` (`'en-US'`).
 * - Diseño limpio nativo SM TEG (`ui-design-native-teg.md`).
 *
 * @notes
 * - [2026-12-05] Auditoría profunda TVF (Stage 2):
 *   * Alineado semáforo con `evaluateTvfStatusByPct` (eliminado umbral fijo `balanceBags <= -1` que contradecía TVF).
 *   * Eliminado `expected = actual + missing` y `Math.max(0, ...)` en `Debía Sobrar`; unificado formateo decimal exacto (`fmtBags`) para que `Había − Vendió Toast = Debía Sobrar` cuadre 1:1.
 *   * Separadas anomalías de conteo (`hasNegativeCountAnomaly`) de `Sin Contar` (tarjeta dedicada) y corregida Tarjeta 2 (`Resultado Último Cierre`) para nunca mostrar `En regla` sobre una anomalía.
 *   * Formateo limpio de traspasos salientes (`− Trasp.` en vez de `+ -3 Bodega`), exposición visible de `reboundSuspected`, `hasUnreconciledSentOrder`, `invoiceNumbers`, `isWeekendPair` y `isBridgedMultiDay`, fechas `MM/DD` bilingües, retirada la cinta fija `SEMANA DE PRUEBAS PRIVADAS` y botones claros nativos SM TEG.
 */

import React, { useState } from 'react'
import { PackageCheck, Store as StoreIcon, ArrowLeft, ArrowRightLeft, AlertTriangle } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { formatSignedUSD } from '@/lib/inventory/food-cost-sales-resolver'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import { formatIsoToUsShort } from '@/lib/us-date-format'
import {
  evaluateTvfStatusByPct,
  TVF_STATUS_THRESHOLDS,
  type VarianceHealthStatus,
} from '@/lib/inventory/tvf-status-thresholds'
import StoreTransferModal from '@/components/inventory/StoreTransferModal'

export interface ClientFridgeLedgerEntry {
  startDate: string
  endDate: string
  anchorDate: string | null
  spanDays: number
  periodLabel: string
  isWeekendPair: boolean
  isBridgedMultiDay: boolean
  openingBags: number | null
  openingCountedBy: string | null
  arrivedBags: number
  invoiceNumbers: string[]
  hasUnreconciledSentOrder: boolean
  availableInFridgeBags: number | null
  expectedClosingBags: number | null
  closingBags: number | null
  closingCountedBy: string | null
  fridgeBalanceBags: number | null
  fridgeBalanceDollarStore: number | null
  reboundSuspected: boolean
  fridgeUsedBags: number | null
  fridgeUsedRawLbs: number | null
  toastSoldBags: number
  toastSoldRawLbs: number
  tacosSold: number
  burritosSold: number
  varianceBags: number | null
  varianceRawLbs: number | null
  variancePct: number | null
  dollarImpactStore: number | null
  dollarImpactBodega: number | null
  unbilledTacosEquiv: number | null
  hasNegativeCountAnomaly: boolean
  status: 'ok' | 'warning' | 'critical' | 'efficient' | 'count_anomaly' | 'pending_count'
}

export interface ClientStoreFridgeComparison {
  storeId: number
  storeName: string
  storeCode: string
  hasMeasuredSpan: boolean
  t0: string | null
  t1: string | null
  spanDays: number
  openingBags: number | null
  arrivedBags: number
  invoiceNumbers: string[]
  expectedEndingBags: number | null
  closingBags: number | null
  fridgeUsedBags: number | null
  toastSoldWindowBags: number
  toastSoldSpanBags: number
  tacosSoldWindow: number
  burritosSoldWindow: number
  varianceBags: number | null
  variancePct: number | null
  dollarImpactStore: number | null
  unbilledTacosEquiv: number | null
  hasNegativeCountAnomaly: boolean
  cumulativeFridgeBalanceBags: number | null
  cumulativeFridgeBalanceDollarStore: number | null
  latestCloseCut: {
    periodLabel: string
    availableInFridgeBags: number | null
    toastSoldBags: number
    expectedClosingBags: number | null
    closingBags: number | null
    closingCountedBy: string | null
    fridgeBalanceBags: number | null
    fridgeBalanceDollarStore: number | null
  } | null
}

export interface ClientDishFamilyRow {
  familyKey: string
  labelEs: string
  labelEn: string
  ordersOrPlatesSold: number
  exactUnitsServed: number
  cookedOz: number
  cookedLbs: number
  rawLbs: number
  equivalentBagsCooked: number
  sharePct: number
  costStoreUsd: number
  costBodegaUsd: number
  standardRuleEs: string
  standardRuleEn: string
}

export interface ClientFamilyEquivalence {
  families: ClientDishFamilyRow[]
  totals: {
    tacosServed: number
    burritosServed: number
    totalCookedLbs: number
    totalRawLbs: number
    theoreticalBagsCooked: number
  }
  physicalBagsCooked: number | null
  excessBagsCooked: number | null
  unbilledTacosEquiv: number | null
  unbilledBurritosEquiv: number | null
  dollarLossStoreUsd: number | null
}

interface ToastVsFridgeMeterPanelProps {
  ingredientName: string
  storeName?: string
  bagWeightLbs: number
  bagCostStore: number
  expectedEndingBags: number | null
  endingBags: number | null
  dailyFridgeLedger: ClientFridgeLedgerEntry[]
  storesComparison: ClientStoreFridgeComparison[]
  familyEquivalence: ClientFamilyEquivalence | null
  selectedStoreNumericId: number | null
  onSelectStoreNumericId: (storeNumericId: number) => void
  onBackToAllStores?: () => void
  defaultIngredientId?: string | null
  onTransfersUpdated?: () => void
  startDate?: string
  endDate?: string
}

export default function ToastVsFridgeMeterPanel({
  ingredientName,
  storeName,
  bagWeightLbs,
  bagCostStore,
  dailyFridgeLedger,
  storesComparison,
  selectedStoreNumericId,
  onSelectStoreNumericId,
  onBackToAllStores,
  defaultIngredientId = null,
  onTransfersUpdated,
  startDate,
  endDate,
}: ToastVsFridgeMeterPanelProps) {
  const { t, language } = useLanguage()
  const isEn = language === 'en'
  const [showTransferModal, setShowTransferModal] = useState(false)

  const fmtBags = (val: number | null | undefined): string => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return '—'
    if (Math.abs(val) < 0.05) return '0'
    if (Math.abs(val - Math.round(val)) < 0.05) return String(Math.round(val))
    return val.toFixed(1)
  }

  const bagsWordFor = (absVal: number): string => {
    if (Math.abs(absVal - 1) < 0.05) return isEn ? 'bag' : 'bolsa'
    return t('food_cost.fridge_meter.bags_unit')
  }

  const formatPeriodLabel = (row: ClientFridgeLedgerEntry): string => {
    const startUs = formatIsoToUsShort(row.startDate)
    const endUs = formatIsoToUsShort(row.endDate)
    if (row.status === 'pending_count') {
      if (row.spanDays > 1 && startUs && endUs && startUs !== endUs) {
        return `${startUs} – ${endUs} (${isEn ? 'Pending final count' : 'Sin conteo final'})`
      }
      return `${endUs || row.periodLabel} (${isEn ? 'Pending close' : 'Pendiente cierre'})`
    }
    if (row.isWeekendPair && startUs && endUs && startUs !== endUs) {
      return `${startUs} + ${endUs}`
    }
    if (row.spanDays > 1 && startUs && endUs && startUs !== endUs) {
      return `${startUs} – ${endUs} (${row.spanDays}d)`
    }
    return endUs || row.periodLabel
  }

  const resolveUnifiedStatus = (params: {
    hasMeasuredSpan: boolean
    isPending?: boolean
    isCountAnomaly?: boolean
    varianceBags: number | null
    variancePct: number | null
    diffCostStoreUsd: number | null
    backendStatus?: ClientFridgeLedgerEntry['status']
  }): VarianceHealthStatus | 'pending_count' | 'count_anomaly' => {
    if (params.isPending || params.backendStatus === 'pending_count') return 'pending_count'
    if (params.isCountAnomaly || params.backendStatus === 'count_anomaly') return 'count_anomaly'
    if (!params.hasMeasuredSpan) return 'unmeasured'
    return evaluateTvfStatusByPct(
      {
        hasMeasuredSpan: true,
        diffPct: params.variancePct,
        diffUnits: params.varianceBags,
        diffCostStoreUsd: params.diffCostStoreUsd,
      },
      TVF_STATUS_THRESHOLDS
    )
  }

  const getStoreUnifiedStatus = (s: ClientStoreFridgeComparison) => {
    const varBags =
      s.varianceBags !== null
        ? s.varianceBags
        : s.cumulativeFridgeBalanceBags !== null
          ? -s.cumulativeFridgeBalanceBags
          : null
    const diffUsd =
      s.dollarImpactStore !== null
        ? s.dollarImpactStore
        : s.cumulativeFridgeBalanceDollarStore !== null
          ? -s.cumulativeFridgeBalanceDollarStore
          : varBags !== null && Number.isFinite(bagCostStore)
            ? varBags * bagCostStore
            : null
    return resolveUnifiedStatus({
      hasMeasuredSpan: s.hasMeasuredSpan,
      isCountAnomaly: s.hasNegativeCountAnomaly,
      varianceBags: varBags,
      variancePct: s.variancePct,
      diffCostStoreUsd: diffUsd,
    })
  }

  const shortageStores = storesComparison
    .filter((s) => {
      const st = getStoreUnifiedStatus(s)
      return st === 'critical' || st === 'warning'
    })
    .sort((a, b) => (a.cumulativeFridgeBalanceDollarStore ?? 0) - (b.cumulativeFridgeBalanceDollarStore ?? 0))

  const anomalyStores = storesComparison.filter((s) => s.hasMeasuredSpan && s.hasNegativeCountAnomaly)
  const uncountedStores = storesComparison.filter((s) => !s.hasMeasuredSpan)
  const okStores = storesComparison.filter((s) => {
    const st = getStoreUnifiedStatus(s)
    return st === 'ok' || st === 'saving'
  })

  const totalMissingBags = shortageStores.reduce(
    (acc, s) => acc + Math.max(0, s.varianceBags ?? -(s.cumulativeFridgeBalanceBags ?? 0)),
    0
  )
  const totalShortageUsd = Math.round(
    shortageStores.reduce(
      (acc, s) => acc + Math.max(0, s.dollarImpactStore ?? -(s.cumulativeFridgeBalanceDollarStore ?? 0)),
      0
    )
  )

  const isMultiDayWindow =
    startDate && endDate
      ? startDate !== endDate
      : new Set(dailyFridgeLedger.map((e) => e.endDate).filter(Boolean)).size > 1 ||
        storesComparison.some(
          (s) =>
            s.hasMeasuredSpan &&
            (s.spanDays > 2 ||
              (s.spanDays === 2 && Boolean(s.t1) && new Date(`${s.t1}T12:00:00Z`).getUTCDay() !== 0))
        )

  const selectedStoreSummary =
    selectedStoreNumericId !== null
      ? storesComparison.find((s) => s.storeId === selectedStoreNumericId) || null
      : null

  const closedLedgerEntries = dailyFridgeLedger.filter(
    (e) => e.status !== 'pending_count' && e.closingBags !== null
  )
  const lastClosedLedgerEntry =
    closedLedgerEntries.length > 0 ? closedLedgerEntries[closedLedgerEntries.length - 1] : null

  const renderCleanDiffPill = (opts: {
    status: VarianceHealthStatus | 'pending_count' | 'count_anomaly'
    balanceBags: number | null
    balanceUsd: number | null
    variancePct?: number | null
  }) => {
    const { status, balanceBags, balanceUsd, variancePct } = opts
    if (status === 'pending_count') return <span className="text-slate-400">—</span>
    if (status === 'count_anomaly') {
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-purple-50 dark:bg-purple-950/40 border border-purple-200 dark:border-purple-800 text-purple-800 dark:text-purple-300 font-bold text-xs">
          ⚠️ {t('food_cost.fridge_meter.check_count_badge')}
        </span>
      )
    }
    if (status === 'unmeasured' || balanceBags === null || !Number.isFinite(balanceBags)) {
      return <span className="text-slate-400">—</span>
    }
    const pctStr =
      typeof variancePct === 'number' && Number.isFinite(variancePct)
        ? ` · ${variancePct > 0 ? '+' : ''}${variancePct.toFixed(1)}%`
        : ''
    if (status === 'critical' || status === 'warning') {
      const missing = Math.abs(balanceBags)
      const rawUsd =
        typeof balanceUsd === 'number' && Number.isFinite(balanceUsd)
          ? Math.abs(balanceUsd)
          : missing * bagCostStore
      const lossUsd = formatSignedUSD(-Math.round(rawUsd), { decimals: 0 })
      const isCrit = status === 'critical'
      return (
        <span
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-extrabold text-xs sm:text-sm tabular-nums ${
            isCrit
              ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300'
              : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300'
          }`}
        >
          <span>{isCrit ? '🔴' : '🟡'}</span>
          <span>
            {t('food_cost.fridge_meter.missing_bags_fmt')} {fmtBags(missing)} {bagsWordFor(missing)} ({lossUsd}
            {pctStr})
          </span>
        </span>
      )
    }
    if (status === 'saving') {
      const saved = Math.abs(balanceBags)
      const rawUsd =
        typeof balanceUsd === 'number' && Number.isFinite(balanceUsd)
          ? Math.abs(balanceUsd)
          : saved * bagCostStore
      const saveUsd = formatSignedUSD(Math.round(rawUsd), { decimals: 0, showPlus: true })
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 text-sky-700 dark:text-sky-300 font-bold text-xs sm:text-sm tabular-nums">
          <span>🔵</span>
          <span>
            +{fmtBags(saved)} {bagsWordFor(saved)} ({saveUsd}
            {pctStr})
          </span>
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 font-bold text-xs sm:text-sm">
        ✅ {t('food_cost.fridge_meter.in_rule_badge')}
      </span>
    )
  }

  return (
    <div className="space-y-5">
      {/* Barra limpia nativa SM TEG de acciones (Traspasos entre Tiendas) */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5 shadow-2xs">
        <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
          {t('food_cost.fridge_meter.subtitle')}
        </p>
        <button
          type="button"
          onClick={() => setShowTransferModal(true)}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold shadow-2xs cursor-pointer transition-colors shrink-0"
        >
          <ArrowRightLeft className="w-3.5 h-3.5 text-red-600 dark:text-red-400" />
          {t('food_cost.store_transfers.open_btn')}
        </button>
      </div>

      {/* ===================================================================== */}
      {/* VISTA A: RESUMEN LIMPIO DE LAS 15 SUCURSALES (IGUAL QUE EL CORREO)    */}
      {/* ===================================================================== */}
      {selectedStoreNumericId === null ? (
        <div className="space-y-5">
          {/* Cuadros Resumen (separa estrictamente Sin Contar de Anomalía de Conteo/Factura) */}
          <div className={`grid grid-cols-1 ${anomalyStores.length > 0 ? 'md:grid-cols-4' : 'md:grid-cols-3'} gap-4`}>
            <div className="rounded-2xl border border-rose-200 dark:border-rose-900/60 bg-rose-50/80 dark:bg-rose-950/30 p-5 text-center shadow-sm">
              <div className="text-xs font-extrabold uppercase tracking-wider text-rose-800 dark:text-rose-300">
                {t('food_cost.fridge_meter.card_shortage_stores')}
              </div>
              <div className="text-4xl font-black text-rose-600 dark:text-rose-400 mt-1 tabular-nums">
                {shortageStores.length}
              </div>
              <div className="text-sm font-bold text-rose-700 dark:text-rose-300 mt-1 tabular-nums">
                {shortageStores.length > 0
                  ? `−${fmtBags(totalMissingBags)} ${bagsWordFor(totalMissingBags)} (${formatSignedUSD(-totalShortageUsd, { decimals: 0 })})`
                  : t('food_cost.fridge_meter.card_no_loss')}
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/80 dark:bg-emerald-950/30 p-5 text-center shadow-sm">
              <div className="text-xs font-extrabold uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
                {t('food_cost.fridge_meter.card_ok_stores')}
              </div>
              <div className="text-4xl font-black text-emerald-600 dark:text-emerald-400 mt-1 tabular-nums">
                {okStores.length}
              </div>
              <div className="text-sm font-bold text-emerald-700 dark:text-emerald-300 mt-1">
                {t('food_cost.fridge_meter.card_no_loss')}
              </div>
            </div>

            {anomalyStores.length > 0 && (
              <div className="rounded-2xl border border-purple-200 dark:border-purple-900/60 bg-purple-50/80 dark:bg-purple-950/30 p-5 text-center shadow-sm">
                <div className="text-xs font-extrabold uppercase tracking-wider text-purple-800 dark:text-purple-300">
                  {t('food_cost.fridge_meter.check_count_badge')}
                </div>
                <div className="text-4xl font-black text-purple-600 dark:text-purple-400 mt-1 tabular-nums">
                  {anomalyStores.length}
                </div>
                <div className="text-sm font-bold text-purple-700 dark:text-purple-300 mt-1 truncate">
                  {sortStoresAlphabetically(anomalyStores, (u) => u.storeName)
                    .map((u) => formatStoreDisplayName({ id: u.storeId, name: u.storeName }))
                    .join(', ')}
                </div>
              </div>
            )}

            <div className="rounded-2xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/80 dark:bg-amber-950/30 p-5 text-center shadow-sm">
              <div className="text-xs font-extrabold uppercase tracking-wider text-amber-800 dark:text-amber-300">
                {t('food_cost.fridge_meter.card_uncounted_stores')}
              </div>
              <div className="text-4xl font-black text-amber-600 dark:text-amber-400 mt-1 tabular-nums">
                {uncountedStores.length}
              </div>
              <div className="text-sm font-bold text-amber-700 dark:text-amber-300 mt-1 truncate">
                {uncountedStores.length > 0
                  ? sortStoresAlphabetically(uncountedStores, (u) => u.storeName)
                      .map((u) => formatStoreDisplayName({ id: u.storeId, name: u.storeName }))
                      .join(', ')
                  : t('food_cost.fridge_meter.card_none')}
              </div>
            </div>
          </div>

          {/* 1 Sola Tabla Limpia de 4 Columnas + Botón Ver Día por Día */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
            <div className="p-5 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between flex-wrap gap-2">
              <div>
                <h2 className="text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
                  <StoreIcon className="w-5 h-5 text-red-600" />
                  <span>
                    {t('food_cost.fridge_meter.stores_ranking_title')} · {ingredientName}
                  </span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {t('food_cost.fridge_meter.stores_ranking_hint')}
                </p>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 font-extrabold uppercase tracking-wider text-xs border-b border-slate-200 dark:border-slate-700">
                    <th className="py-3.5 px-4 text-left">{t('food_cost.fridge_meter.col_store')}</th>
                    <th className="py-3.5 px-4 text-center">
                      {isMultiDayWindow
                        ? t('food_cost.fridge_meter.col_sold_day')
                        : t('food_cost.fridge_meter.col_should_remain')}
                    </th>
                    <th className="py-3.5 px-4 text-center">
                      {isMultiDayWindow
                        ? t('food_cost.fridge_meter.col_used_real')
                        : t('food_cost.fridge_meter.col_captured')}
                    </th>
                    <th className="py-3.5 px-4 text-right">{t('food_cost.fridge_meter.col_day_result')}</th>
                    <th className="py-3.5 px-4 text-right"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {storesComparison.map((st) => {
                    const cumBags = st.cumulativeFridgeBalanceBags
                    const cumUsd = st.cumulativeFridgeBalanceDollarStore
                    const stStatus = getStoreUnifiedStatus(st)
                    const isShortage = stStatus === 'critical' || stStatus === 'warning'

                    const col2Num = isMultiDayWindow
                      ? st.hasMeasuredSpan
                        ? st.toastSoldSpanBags
                        : null
                      : st.hasMeasuredSpan
                        ? st.expectedEndingBags
                        : null
                    const col3Num = isMultiDayWindow
                      ? st.hasMeasuredSpan
                        ? st.fridgeUsedBags
                        : null
                      : st.hasMeasuredSpan
                        ? st.closingBags
                        : null
                    const hasNegExpected = !isMultiDayWindow && col2Num !== null && col2Num < -0.05
                    const showSpanTag = st.hasMeasuredSpan && st.spanDays > 1 && (!isMultiDayWindow || Boolean(st.t0 && st.t1))
                    const invList = Array.isArray(st.invoiceNumbers) ? st.invoiceNumbers : []

                    return (
                      <tr
                        key={st.storeId}
                        onClick={() => onSelectStoreNumericId(st.storeId)}
                        className={`cursor-pointer transition-colors ${
                          stStatus === 'critical'
                            ? 'bg-rose-50/35 hover:bg-rose-50/70 dark:bg-rose-950/15 dark:hover:bg-rose-950/30'
                            : stStatus === 'warning'
                              ? 'bg-amber-50/30 hover:bg-amber-50/60 dark:bg-amber-950/10 dark:hover:bg-amber-950/25'
                              : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                        }`}
                      >
                        <td className="py-3.5 px-4">
                          <div className="flex items-center gap-1.5 flex-wrap font-extrabold text-slate-900 dark:text-white text-base">
                            <span>{formatStoreDisplayName({ id: st.storeId, name: st.storeName })}</span>
                            {showSpanTag && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                                {st.spanDays}d
                                {st.t0 && st.t1 ? ` (${formatIsoToUsShort(st.t0)}→${formatIsoToUsShort(st.t1)})` : ''}
                              </span>
                            )}
                          </div>
                          {invList.length > 0 && (
                            <div className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5 truncate max-w-[260px]" title={invList.join(', ')}>
                              QBO: {invList.slice(0, 3).join(', ')}
                              {invList.length > 3 ? ` +${invList.length - 3}` : ''}
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-center font-bold tabular-nums">
                          {col2Num !== null && Number.isFinite(col2Num) ? (
                            <div>
                              <span className={hasNegExpected ? 'text-purple-700 dark:text-purple-300' : 'text-slate-700 dark:text-slate-200'}>
                                {fmtBags(col2Num)} {bagsWordFor(Math.abs(col2Num))}
                              </span>
                              {hasNegExpected && (
                                <div className="text-[10px] font-semibold text-purple-600 dark:text-purple-400">
                                  {isEn ? 'Missing invoice/transfer?' : '¿Falta factura/traspaso?'}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-center font-extrabold text-slate-900 dark:text-white tabular-nums">
                          {col3Num !== null && Number.isFinite(col3Num)
                            ? `${fmtBags(col3Num)} ${bagsWordFor(Math.abs(col3Num))}`
                            : '—'}
                        </td>
                        <td className="py-3.5 px-4 text-right">
                          {!st.hasMeasuredSpan ? (
                            <span className="text-xs font-semibold text-amber-700 dark:text-amber-300">
                              ⚠️ {t('food_cost.fridge_meter.unmeasured_store')}
                            </span>
                          ) : (
                            renderCleanDiffPill({
                              status: stStatus,
                              balanceBags: cumBags,
                              balanceUsd: cumUsd,
                              variancePct: st.variancePct,
                            })
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border text-xs font-bold transition-colors ${
                              isShortage
                                ? 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
                                : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                            }`}
                          >
                            <span>{t('food_cost.fridge_meter.view_ledger_btn')}</span>
                          </span>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : (
        /* ===================================================================== */
        /* VISTA B: DETALLE DÍA POR DÍA DE UNA SOLA SUCURSAL (SÚPER LIMPIA)      */
        /* ===================================================================== */
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {onBackToAllStores && (
              <button
                type="button"
                onClick={onBackToAllStores}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm font-extrabold hover:bg-slate-100 dark:hover:bg-slate-800 shadow-sm cursor-pointer"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>{t('food_cost.fridge_meter.back_all_stores')}</span>
              </button>
            )}
            <div className="text-lg md:text-xl font-black text-slate-900 dark:text-white flex items-center gap-2">
              <PackageCheck className="w-6 h-6 text-red-600" />
              <span>
                {formatStoreDisplayName({ id: selectedStoreNumericId, name: selectedStoreSummary?.storeName || storeName })} · {ingredientName}
              </span>
            </div>
          </div>

          {/* 3 Cuadros Grandes de esta Sucursal */}
          {selectedStoreSummary && (() => {
            const lastCut = selectedStoreSummary.latestCloseCut
            const lastCutLabel = lastClosedLedgerEntry
              ? formatPeriodLabel(lastClosedLedgerEntry)
              : lastCut?.periodLabel || ''
            const lastCutStatus = lastClosedLedgerEntry
              ? resolveUnifiedStatus({
                  hasMeasuredSpan: true,
                  isPending: false,
                  isCountAnomaly: lastClosedLedgerEntry.hasNegativeCountAnomaly,
                  varianceBags: lastClosedLedgerEntry.varianceBags,
                  variancePct: lastClosedLedgerEntry.variancePct,
                  diffCostStoreUsd:
                    lastClosedLedgerEntry.dollarImpactStore !== null
                      ? lastClosedLedgerEntry.dollarImpactStore
                      : lastClosedLedgerEntry.fridgeBalanceDollarStore !== null
                        ? -lastClosedLedgerEntry.fridgeBalanceDollarStore
                        : lastClosedLedgerEntry.varianceBags !== null && Number.isFinite(bagCostStore)
                          ? lastClosedLedgerEntry.varianceBags * bagCostStore
                          : null,
                  backendStatus: lastClosedLedgerEntry.status,
                })
              : lastCut
                ? resolveUnifiedStatus({
                    hasMeasuredSpan: lastCut.fridgeBalanceBags !== null,
                    isCountAnomaly: false,
                    varianceBags: lastCut.fridgeBalanceBags !== null ? -lastCut.fridgeBalanceBags : null,
                    variancePct:
                      lastCut.fridgeBalanceBags !== null && lastCut.toastSoldBags > 0.05
                        ? (-lastCut.fridgeBalanceBags / lastCut.toastSoldBags) * 100
                        : null,
                    diffCostStoreUsd:
                      lastCut.fridgeBalanceDollarStore !== null
                        ? -lastCut.fridgeBalanceDollarStore
                        : lastCut.fridgeBalanceBags !== null && Number.isFinite(bagCostStore)
                          ? -lastCut.fridgeBalanceBags * bagCostStore
                          : null,
                  })
                : 'unmeasured'
            const periodStatus = getStoreUnifiedStatus(selectedStoreSummary)

            return (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 text-center shadow-sm">
                  <div className="text-xs font-extrabold uppercase tracking-wider text-slate-500">
                    {t('food_cost.fridge_meter.card_last_close')}{' '}
                    {lastCutLabel ? `(${lastCutLabel})` : ''}
                  </div>
                  <div className="text-3xl font-black text-slate-900 dark:text-white mt-1 tabular-nums">
                    {lastCut?.closingBags !== null && lastCut?.closingBags !== undefined
                      ? `${fmtBags(lastCut.closingBags)} ${bagsWordFor(Math.abs(lastCut.closingBags))}`
                      : '—'}
                  </div>
                  {lastCut?.closingCountedBy && (
                    <div className="text-xs font-semibold text-slate-500 mt-1">
                      {lastCut.closingCountedBy}
                    </div>
                  )}
                </div>

                <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 text-center shadow-sm flex flex-col items-center justify-center gap-1.5">
                  <div className="text-xs font-extrabold uppercase tracking-wider text-slate-500">
                    {t('food_cost.fridge_meter.card_last_result')}
                  </div>
                  {renderCleanDiffPill({
                    status: lastCutStatus,
                    balanceBags: lastClosedLedgerEntry?.fridgeBalanceBags ?? lastCut?.fridgeBalanceBags ?? null,
                    balanceUsd: lastClosedLedgerEntry?.fridgeBalanceDollarStore ?? lastCut?.fridgeBalanceDollarStore ?? null,
                    variancePct: lastClosedLedgerEntry?.variancePct ?? null,
                  })}
                  {lastClosedLedgerEntry?.reboundSuspected && (
                    <span className="text-[11px] font-bold text-amber-700 dark:text-amber-300">
                      {t('food_cost.fridge_meter.rebound_warning')}
                    </span>
                  )}
                </div>

                <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 text-center shadow-sm flex flex-col items-center justify-center gap-1.5">
                  <div className="text-xs font-extrabold uppercase tracking-wider text-slate-500">
                    {t('food_cost.fridge_meter.card_period_result')}
                  </div>
                  {renderCleanDiffPill({
                    status: periodStatus,
                    balanceBags: selectedStoreSummary.cumulativeFridgeBalanceBags,
                    balanceUsd: selectedStoreSummary.cumulativeFridgeBalanceDollarStore,
                    variancePct: selectedStoreSummary.variancePct,
                  })}
                </div>
              </div>
            )
          })()}

          {/* 1 Sola Tabla Limpia Día por Día */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
            <div className="p-5 border-b border-slate-100 dark:border-slate-800">
              <h3 className="text-base md:text-lg font-black text-slate-900 dark:text-white">
                {t('food_cost.fridge_meter.ledger_title')} ({bagWeightLbs} lb = {formatSignedUSD(bagCostStore)})
              </h3>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 font-extrabold uppercase tracking-wider text-xs border-b border-slate-200 dark:border-slate-700">
                    <th className="py-3.5 px-4 text-left">{t('food_cost.fridge_meter.col_date')}</th>
                    <th className="py-3.5 px-4 text-center">{t('food_cost.fridge_meter.col_had_day')}</th>
                    <th className="py-3.5 px-4 text-center">{t('food_cost.fridge_meter.col_sold_day')}</th>
                    <th className="py-3.5 px-4 text-center">{t('food_cost.fridge_meter.col_should_remain')}</th>
                    <th className="py-3.5 px-4 text-center">{t('food_cost.fridge_meter.col_captured')}</th>
                    <th className="py-3.5 px-4 text-right">{t('food_cost.fridge_meter.col_day_result')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {dailyFridgeLedger.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="p-8 text-center text-slate-400 font-semibold">
                        {t('food_cost.no_data')}
                      </td>
                    </tr>
                  ) : (
                    dailyFridgeLedger.map((row) => {
                      const isPending = row.status === 'pending_count'
                      const isAnomaly = row.status === 'count_anomaly' || row.hasNegativeCountAnomaly
                      const rowUnifiedStatus = resolveUnifiedStatus({
                        hasMeasuredSpan: !isPending && row.closingBags !== null,
                        isPending,
                        isCountAnomaly: isAnomaly,
                        varianceBags: row.varianceBags,
                        variancePct: row.variancePct,
                        diffCostStoreUsd:
                          row.dollarImpactStore !== null
                            ? row.dollarImpactStore
                            : row.fridgeBalanceDollarStore !== null
                              ? -row.fridgeBalanceDollarStore
                              : row.varianceBags !== null && Number.isFinite(bagCostStore)
                                ? row.varianceBags * bagCostStore
                                : null,
                        backendStatus: row.status,
                      })
                      const isDayShortage =
                        !isPending &&
                        !isAnomaly &&
                        (rowUnifiedStatus === 'critical' || rowUnifiedStatus === 'warning')
                      const hasNegExpected = row.expectedClosingBags !== null && row.expectedClosingBags < -0.05
                      const invList = Array.isArray(row.invoiceNumbers) ? row.invoiceNumbers : []
                      const arrivedVal = Number.isFinite(row.arrivedBags) ? row.arrivedBags : 0
                      const arrivedPart =
                        arrivedVal < -0.01
                          ? `− ${fmtBags(Math.abs(arrivedVal))} ${isEn ? 'Transf.' : 'Trasp.'}`
                          : `+ ${fmtBags(arrivedVal)} ${t('food_cost.fridge_meter.bodega_word')}`

                      return (
                        <tr
                          key={`${row.startDate}_${row.endDate}`}
                          className={
                            isAnomaly
                              ? 'bg-purple-50/35 dark:bg-purple-950/15'
                              : rowUnifiedStatus === 'critical'
                                ? 'bg-rose-50/40 dark:bg-rose-950/20'
                                : isDayShortage
                                  ? 'bg-amber-50/35 dark:bg-amber-950/15'
                                  : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                          }
                        >
                          <td className="py-3.5 px-4 align-top">
                            <div className="font-extrabold text-slate-900 dark:text-white whitespace-nowrap">
                              {formatPeriodLabel(row)}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1">
                              {row.isWeekendPair && (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                  {isEn ? 'Sat+Sun (2d)' : 'Sáb+Dom (2d)'}
                                </span>
                              )}
                              {row.isBridgedMultiDay && (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                  {isEn ? `${row.spanDays}d bridged span` : `Tramo puente ${row.spanDays}d`}
                                </span>
                              )}
                              {row.hasUnreconciledSentOrder && (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-sky-50 text-sky-700 border border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800">
                                  {t('food_cost.fridge_meter.estimate_pending')}
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="py-3.5 px-4 text-center align-top tabular-nums">
                            <div className="font-bold text-slate-800 dark:text-slate-100">
                              {row.availableInFridgeBags !== null
                                ? `${fmtBags(row.availableInFridgeBags)} ${bagsWordFor(Math.abs(row.availableInFridgeBags))}`
                                : '—'}
                            </div>
                            {row.openingBags !== null && (
                              <div className="text-xs text-slate-500">
                                ({fmtBags(row.openingBags)} {t('food_cost.fridge_meter.yesterday_word')} {arrivedPart})
                              </div>
                            )}
                            {invList.length > 0 && (
                              <div className="text-[10px] text-slate-400 dark:text-slate-500 mt-0.5 truncate max-w-[190px] mx-auto" title={invList.join(', ')}>
                                {invList.slice(0, 3).join(', ')}
                                {invList.length > 3 ? ` +${invList.length - 3}` : ''}
                              </div>
                            )}
                          </td>

                          <td className="py-3.5 px-4 text-center align-top font-bold text-cyan-800 dark:text-cyan-300 tabular-nums">
                            {fmtBags(row.toastSoldBags)} {bagsWordFor(Math.abs(row.toastSoldBags))}
                          </td>

                          <td className="py-3.5 px-4 text-center align-top font-extrabold tabular-nums">
                            {row.expectedClosingBags !== null ? (
                              <div>
                                <span className={hasNegExpected ? 'text-purple-700 dark:text-purple-300' : 'text-indigo-900 dark:text-indigo-200'}>
                                  {fmtBags(row.expectedClosingBags)} {bagsWordFor(Math.abs(row.expectedClosingBags))}
                                </span>
                                {hasNegExpected && (
                                  <div className="text-[10px] font-semibold text-purple-600 dark:text-purple-400">
                                    {isEn ? 'Missing invoice/transfer?' : '¿Falta factura/traspaso?'}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>

                          <td className="py-3.5 px-4 text-center align-top tabular-nums">
                            {isPending ? (
                              <span className="text-xs font-bold text-amber-600">
                                {t('food_cost.fridge_meter.pending_close')}
                              </span>
                            ) : (
                              <div>
                                <div className="font-black text-slate-900 dark:text-white">
                                  {row.closingBags !== null
                                    ? `${fmtBags(row.closingBags)} ${bagsWordFor(Math.abs(row.closingBags))}`
                                    : '—'}
                                </div>
                                {row.closingCountedBy && (
                                  <div className="text-xs text-slate-500">{row.closingCountedBy}</div>
                                )}
                              </div>
                            )}
                          </td>

                          <td className="py-3.5 px-4 text-right align-top whitespace-nowrap">
                            <div className="flex flex-col items-end gap-1">
                              {renderCleanDiffPill({
                                status: rowUnifiedStatus,
                                balanceBags: row.fridgeBalanceBags,
                                balanceUsd: row.fridgeBalanceDollarStore,
                                variancePct: row.variancePct,
                              })}
                              {row.reboundSuspected && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-bold text-amber-700 dark:text-amber-300 whitespace-normal text-right max-w-[220px]">
                                  <AlertTriangle className="w-3 h-3 shrink-0" />
                                  {t('food_cost.fridge_meter.rebound_warning')}
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      <StoreTransferModal
        isOpen={showTransferModal}
        onClose={() => setShowTransferModal(false)}
        defaultStoreId={selectedStoreNumericId}
        defaultIngredientId={defaultIngredientId}
        onTransfersUpdated={onTransfersUpdated}
      />
    </div>
  )
}
