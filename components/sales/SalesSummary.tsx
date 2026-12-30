/**
 * @module components/sales/SalesSummary
 * @description KPI Summary strip in the Gavilán Heritage 1992 editorial style: a protagonist Net Sales card
 *   with integrated pace progress bar (Proj. to Date vs Full Goal) paired with 3 balanced warm cards
 *   for Average Ticket, Labor Cost % (+ Prime Cost), and Food Cost % (+ Packaging %).
 * @businessRules
 * - Calculates Average Ticket = Net Sales / Order Count safely with 0 division guard.
 * - Displays Prime Cost = Labor % + Food Cost % only when valid Food Cost % > 0 is loaded.
 * - Displays pure Food Cost % and optional separated Packaging % subtitle when available.
 * - Unified semantic styling using shared thresholds: critical (>35%), warning (32-35%), and healthy (<=32%).
 * - Zero rainbow pastel fills: warm ivory/white surfaces with Crimson Gavilán (#B91C1C) and Maize Gold (#C98A1A) brand accents.
 * @dataFlow
 * - Props (`data`, `foodCost`, `projectedToDate`, `totalProjected`, `isActivePeriod`) -> Framer Motion Cards -> UI Grid.
 * @notes
 * - RESPONSIVE: `FitValue` auto-scales amounts on narrow mobile and short landscape viewports.
 * - [2026-11-23] Guardias contra `0.0%` falso verde (`costPercentage > 0`), `Number.isFinite`, claves `id` estables y separación de `Empaque %` en subtítulo.
 * - [2026-12-23] Rediseño Gavilán Heritage 1992 (Propuesta 3): tarjeta protagonista de Ventas Netas con barra de ritmo y 3 tarjetas cálidas equilibradas.
 * - [2026-12-29] Etiqueta corregida de `guestCount` (`sales.summary.guests`): `lib/toast-api.ts` guarda el conteo de órdenes Drive-Thru en `guest_count`, por lo que se muestra como `Drive-Thru` (y se oculta cuando es `0` en tiendas sin Drive-Thru) en vez de `Invitados`.
 */
'use client'

import React from 'react'
import { motion } from 'framer-motion'
import { AlertTriangle } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import {
    getFoodCostStatus,
    formatSignedUSD,
} from '@/lib/inventory/food-cost-sales-resolver'
import FitValue from './FitValue'

interface SummaryProps {
    data?: {
        netSales?: number
        grossSales?: number
        discounts?: number
        tips?: number
        taxes?: number
        orderCount?: number
        guestCount?: number
        laborCost?: number
        laborPercentage?: number
    } | null
    foodCost?: {
        totalCost: number
        costPercentage: number
        totalPackagingCost?: number
        packagingPercentage?: number
        loading: boolean
    } | null
    /** Optional projection pace figures displayed inside the protagonist Net Sales card */
    projectedToDate?: number | null
    totalProjected?: number | null
    isActivePeriod?: boolean
}

const formatCurrency = (value: number) => formatSignedUSD(value, { decimals: 2 })

export default function SalesSummary({
    data,
    foodCost,
    projectedToDate,
    totalProjected,
    isActivePeriod = false,
}: SummaryProps) {
    const { t } = useLanguage()

    const netSales = Number.isFinite(Number(data?.netSales)) ? Number(data?.netSales) : 0
    const grossSales = Number.isFinite(Number(data?.grossSales)) ? Number(data?.grossSales) : 0
    const orderCount = Number.isFinite(Number(data?.orderCount)) ? Number(data?.orderCount) : 0
    const guestCount = Number.isFinite(Number(data?.guestCount)) ? Number(data?.guestCount) : 0
    const laborCost = Number.isFinite(Number(data?.laborCost)) ? Number(data?.laborCost) : 0
    const rawLaborPct = Number(data?.laborPercentage ?? 0)
    const laborPercentage = Number.isFinite(rawLaborPct) ? rawLaborPct : 0

    const avgTicket = orderCount > 0 ? netSales / orderCount : 0

    // Food Cost data — strictly require totalCost > 0 AND costPercentage > 0 (never render fake green 0.0%)
    const rawFcPct = Number(foodCost?.costPercentage ?? 0)
    const fcPct = Number.isFinite(rawFcPct) ? rawFcPct : 0
    const rawFcCost = Number(foodCost?.totalCost ?? 0)
    const fcCost = Number.isFinite(rawFcCost) ? rawFcCost : 0
    const rawPkgPct = Number(foodCost?.packagingPercentage ?? 0)
    const pkgPct = Number.isFinite(rawPkgPct) && rawPkgPct > 0 ? rawPkgPct : 0
    const hasFoodCost = Boolean(foodCost && !foodCost.loading && fcCost > 0 && fcPct > 0)
    const fcStatus = getFoodCostStatus(fcPct)
    const isFcHigh = fcStatus === 'critical'
    const isFcWarning = fcStatus === 'warning'

    // Prime Cost = Labor % + Food Cost % (pure food + direct labor)
    const primeCostPct = hasFoodCost ? laborPercentage + fcPct : 0

    // Projection pace bar metrics
    const projToDateVal = typeof projectedToDate === 'number' && Number.isFinite(projectedToDate) && projectedToDate > 0 ? projectedToDate : 0
    const totalProjVal = typeof totalProjected === 'number' && Number.isFinite(totalProjected) && totalProjected > 0 ? totalProjected : 0
    const varianceBase = isActivePeriod && projToDateVal > 0 ? projToDateVal : totalProjVal
    const hasVariance = varianceBase > 0
    const varianceDiff = hasVariance ? netSales - varianceBase : 0
    const variancePct = hasVariance ? (varianceDiff / varianceBase) * 100 : 0
    const isPositiveVar = Math.round(varianceDiff * 100) >= 0
    const paceWidthPct = totalProjVal > 0 ? Math.min(100, Math.max(0, (netSales / totalProjVal) * 100)) : 0
    const expectedTickPct = isActivePeriod && totalProjVal > 0 && projToDateVal > 0
        ? Math.min(100, Math.max(0, (projToDateVal / totalProjVal) * 100))
        : null

    const showFoodCard = hasFoodCost || Boolean(foodCost?.loading)

    return (
        <div className="grid grid-cols-1 sm:landscape:grid-cols-12 lg:grid-cols-12 gap-3.5 sm:gap-4 short:gap-2.5 mb-5 sm:mb-6 short:mb-3">
            {/* PROTAGONIST CARD: NET SALES + GROSS + INTEGRATED PACE METER */}
            <motion.div
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.25 }}
                className={`${showFoodCard ? 'sm:landscape:col-span-5 lg:col-span-5' : 'sm:landscape:col-span-6 lg:col-span-6'} relative min-w-0 p-4 sm:p-5 short:p-3.5 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 shadow-xs overflow-hidden flex flex-col justify-between`}
            >
                {/* Signature top Heritage accent stripe */}
                <div
                    aria-hidden="true"
                    className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-[#B91C1C] via-[#C98A1A] to-[#B91C1C]"
                />

                <div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] sm:text-xs font-bold uppercase tracking-wider text-[#B91C1C] dark:text-red-400">
                            {t('sales.summary.net_sales')}
                        </span>
                        {hasVariance && (
                            <span className={`px-2 py-0.5 rounded-full text-[11px] font-mono font-bold border ${
                                isPositiveVar
                                    ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60'
                                    : 'bg-red-50 dark:bg-red-950/40 text-[#B91C1C] dark:text-red-300 border-red-200 dark:border-red-900/60'
                            }`}>
                                {formatSignedUSD(varianceDiff, { decimals: 0, showPlus: true })} ({isPositiveVar ? '+' : ''}{variancePct.toFixed(1)}%)
                            </span>
                        )}
                    </div>

                    <div className="mt-1.5 text-[#1C1917] dark:text-stone-100">
                        <FitValue
                            text={formatCurrency(netSales)}
                            maxPx={36}
                            minPx={18}
                            className="font-bold tracking-tight tabular-nums short:[--fit-max:26px]"
                        />
                    </div>
                </div>

                <div className="mt-3 pt-2.5 border-t border-[#F2EDE4] dark:border-stone-800 space-y-2">
                    {totalProjVal > 0 && (
                        <div className="space-y-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[11px] font-mono text-stone-500 dark:text-stone-400 tabular-nums">
                                {isActivePeriod && projToDateVal > 0 ? (
                                    <span>
                                        {t('sales.proj_to_date_label')}:{' '}
                                        <strong className="text-[#1C1917] dark:text-stone-200">
                                            {formatSignedUSD(projToDateVal, { decimals: 0 })}
                                        </strong>
                                    </span>
                                ) : (
                                    <span>{t('sales.suite.pace_bar_label')}</span>
                                )}
                                <span>
                                    {t('sales.suite.goal_label')}:{' '}
                                    <strong className="text-[#1C1917] dark:text-stone-200">
                                        {formatSignedUSD(totalProjVal, { decimals: 0 })}
                                    </strong>
                                </span>
                            </div>
                            <div className="relative h-2 w-full rounded-full bg-[#EFE9DE] dark:bg-stone-800 overflow-visible">
                                <div
                                    className="h-full rounded-full bg-[#B91C1C] transition-all duration-500"
                                    style={{ width: `${paceWidthPct.toFixed(1)}%` }}
                                />
                                {expectedTickPct !== null && (
                                    <div
                                        className="absolute -top-0.5 bottom-[-2px] w-0.5 bg-[#1C1917] dark:bg-stone-200 rounded-full"
                                        style={{ left: `${expectedTickPct.toFixed(1)}%` }}
                                        title={`${t('sales.proj_to_date_label')}: ${formatSignedUSD(projToDateVal, { decimals: 0 })}`}
                                    />
                                )}
                            </div>
                        </div>
                    )}

                    <p className="text-xs font-mono font-semibold text-stone-500 dark:text-stone-400 tabular-nums">
                        {t('sales.summary.gross')}: {formatCurrency(grossSales)}
                    </p>
                </div>
            </motion.div>

            {/* 3 BALANCED WARM CARDS */}
            <div className={`${showFoodCard ? 'sm:landscape:col-span-7 lg:col-span-7 grid-cols-2 sm:grid-cols-3' : 'sm:landscape:col-span-6 lg:col-span-6 grid-cols-2'} grid gap-3 sm:gap-4 short:gap-2.5`}>
                {/* Average Ticket */}
                <motion.div
                    initial={{ opacity: 0, y: 12 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25, delay: 0.05 }}
                    className="min-w-0 p-3.5 sm:p-4 short:p-3 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 shadow-xs flex flex-col justify-between"
                >
                    <p className="text-[11px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400 leading-tight">
                        {t('sales.summary.avg_ticket')}
                    </p>
                    <div className="my-1.5 text-[#1C1917] dark:text-stone-100">
                        <FitValue
                            text={formatCurrency(avgTicket)}
                            maxPx={28}
                            minPx={14}
                            className="font-bold tracking-tight tabular-nums short:[--fit-max:22px]"
                        />
                    </div>
                    <p className="text-[11px] sm:text-xs font-mono font-semibold text-stone-500 dark:text-stone-400 leading-snug break-words tabular-nums">
                        {orderCount.toLocaleString('en-US')} {t('sales.summary.orders')}{guestCount > 0 ? ` · ${guestCount.toLocaleString('en-US')} ${t('sales.summary.guests')}` : ''}
                    </p>
                </motion.div>

                {/* Labor Cost % + Prime Cost */}
                <motion.div
                    initial={{ opacity: 0, y: 12 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25, delay: 0.1 }}
                    className="min-w-0 p-3.5 sm:p-4 short:p-3 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 shadow-xs flex flex-col justify-between"
                >
                    <div className="flex items-start justify-between gap-1.5">
                        <p className="text-[11px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400 leading-tight">
                            {t('sales.summary.labor_cost')}
                        </p>
                        <span className={`w-2 h-2 rounded-full shrink-0 mt-1 ${
                            netSales <= 0 || laborCost <= 0 || laborPercentage <= 0
                                ? 'bg-stone-300 dark:bg-stone-600'
                                : laborPercentage > 23
                                    ? 'bg-[#B91C1C]'
                                    : laborPercentage >= 21.5
                                        ? 'bg-[#C98A1A]'
                                        : 'bg-emerald-600'
                        }`} />
                    </div>
                    <div className={`my-1.5 ${
                        laborPercentage > 23
                            ? 'text-[#B91C1C] dark:text-red-400'
                            : 'text-[#1C1917] dark:text-stone-100'
                    }`}>
                        <FitValue
                            text={`${laborPercentage.toFixed(2)}%`}
                            maxPx={28}
                            minPx={14}
                            className="font-bold tracking-tight tabular-nums short:[--fit-max:22px]"
                        />
                    </div>
                    <div className="space-y-0.5">
                        <p className="text-[11px] sm:text-xs font-mono font-semibold text-stone-500 dark:text-stone-400 leading-snug break-words tabular-nums">
                            {formatCurrency(laborCost)}
                        </p>
                        {hasFoodCost && (
                            <p className="text-[11px] font-semibold text-[#9A6708] dark:text-amber-400 leading-snug break-words tabular-nums">
                                {t('sales.prime_cost')}: {primeCostPct.toFixed(1)}%
                            </p>
                        )}
                    </div>
                </motion.div>

                {/* Food Cost % (Pure food + separated Packaging % subtitle) */}
                {showFoodCard && (
                    <motion.div
                        initial={{ opacity: 0, y: 12 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.25, delay: 0.15 }}
                        className="col-span-2 sm:col-span-1 min-w-0 p-3.5 sm:p-4 short:p-3 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 shadow-xs flex flex-col justify-between"
                    >
                        <div className="flex items-start justify-between gap-1.5">
                            <p className="text-[11px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400 leading-tight">
                                {t('sales.summary.food_cost')}
                            </p>
                            {hasFoodCost && isFcHigh ? (
                                <AlertTriangle className="w-3.5 h-3.5 text-[#B91C1C] dark:text-red-400 shrink-0 mt-0.5" />
                            ) : hasFoodCost ? (
                                <span className={`w-2 h-2 rounded-full shrink-0 mt-1 ${
                                    isFcWarning ? 'bg-[#C98A1A]' : 'bg-emerald-600'
                                }`} />
                            ) : null}
                        </div>

                        {hasFoodCost ? (
                            <>
                                <div className={`my-1.5 ${
                                    isFcHigh
                                        ? 'text-[#B91C1C] dark:text-red-400'
                                        : isFcWarning
                                            ? 'text-[#9A6708] dark:text-amber-400'
                                            : 'text-[#1C1917] dark:text-stone-100'
                                }`}>
                                    <FitValue
                                        text={`${fcPct.toFixed(1)}%`}
                                        maxPx={28}
                                        minPx={14}
                                        className="font-bold tracking-tight tabular-nums short:[--fit-max:22px]"
                                    />
                                </div>
                                <div className="space-y-0.5">
                                    <p className="text-[11px] sm:text-xs font-mono font-semibold text-stone-500 dark:text-stone-400 leading-snug break-words tabular-nums">
                                        {t('sales.summary.theo_cost')}: {formatCurrency(fcCost)}
                                        {pkgPct > 0 ? ` · ${t('sales.summary.packaging_sub')}: ${pkgPct.toFixed(1)}%` : ''}
                                    </p>
                                    <p className={`text-[11px] font-semibold leading-snug ${
                                        isFcHigh
                                            ? 'text-[#B91C1C] dark:text-red-400'
                                            : isFcWarning
                                                ? 'text-[#9A6708] dark:text-amber-400'
                                                : 'text-emerald-700 dark:text-emerald-400'
                                    }`}>
                                        {isFcHigh
                                            ? t('sales.summary.fc_critical')
                                            : isFcWarning
                                                ? t('sales.summary.fc_warning')
                                                : t('sales.summary.fc_healthy')}
                                    </p>
                                </div>
                            </>
                        ) : (
                            <>
                                <div className="my-1.5 text-stone-400">
                                    <span className="text-2xl font-bold tracking-tight">...</span>
                                </div>
                                <p className="text-[11px] font-medium text-stone-400">
                                    {t('sales.summary.fc_loading')}
                                </p>
                            </>
                        )}
                    </motion.div>
                )}
            </div>
        </div>
    )
}
