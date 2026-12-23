/**
 * @module components/sales/SalesCharts
 * @description Clean, executive-grade composed chart displaying actual sales, smart projected pace, and labor cost curves with pure visual elegance, subtle gradients, and zero UI clutter.
 * @businessRules
 * - Day rollover boundary is 6:00 AM PST/PDT (`America/Los_Angeles`), independent of user browser timezone.
 * - Displays `projectedToDate` vs `totalProjected` aligned with active period (`today`, `week`, `month`, `last_7`, `quarter`, or custom range containing today).
 * - Handles hourly, daily, and weekly (`quarter`) buckets accurately without counting future days in current week as elapsed.
 * - Dynamic tooltip with bilingual labels, proper signed USD formatting (`-$`), and null-safe Labor %.
 * @dataFlow
 * - Props (`trendData`, `period`, `groupByMode`, `projectedToDateOverride`, `isCurrentPeriodOverride`) -> ResponsiveContainer -> ComposedChart.
 * @notes
 * - RESPONSIVE (móvil/horizontal): `useViewportSize` detecta teléfono vertical (<640px) y horizontal bajo (alto <500px) => modo `isCompact`.
 * - [2026-11-23] FIX CRÍTICO: (1) `currentHourKey` y `projectedToDate` migrados a `getLANowParts()` (`America/Los_Angeles`); (2) Soporte correcto de buckets semanales (`groupByMode === 'week'`); (3) Formato monetario con signo `formatSignedUSD` (`-$150.50`, eje Y negativo `-$1.5k`); (4) Tooltip muestra `—` cuando `laborPercentage == null` y oculta `<Area>` con `tooltipType="none"`; (5) Etiqueta de pico precisa (`$450` cuando `< $1k` y `Semana Pico` en vista semanal); (6) Badge `%` muestra `—` cuando `baseProjected <= 0` y grid footer dinámico.
 */
'use client'

import React, { useMemo, useState, useEffect } from 'react'
import {
    ComposedChart,
    Bar,
    Line,
    Area,
    XAxis,
    YAxis,
    CartesianGrid,
    Tooltip,
    ResponsiveContainer,
    ReferenceLine,
} from 'recharts'
import { format } from 'date-fns'
import { es, enUS } from 'date-fns/locale'
import { useLanguage } from '@/lib/i18n'
import { diffCalendarDays, formatSignedUSD, getLANowParts } from '@/lib/inventory/food-cost-sales-resolver'
import FitValue from './FitValue'
import {
    TrendingUp,
    ArrowUpRight,
    ArrowDownRight,
    Flame,
    Target,
    DollarSign,
    Zap,
} from 'lucide-react'

interface ChartsProps {
    trendData?: any[]
    period?: string
    groupByMode?: 'hour' | 'day' | 'week' | 'month' | 'year'
    projectedToDateOverride?: number | null
    isCurrentPeriodOverride?: boolean
}

// Helper to format hours in compact 12-hour am/pm format (e.g., 7am, 12pm, 1pm)
const formatHourAMPM = (timeStr?: string) => {
    if (!timeStr || typeof timeStr !== 'string') return ''
    const hourPart = timeStr.includes(' ') ? timeStr.split(' ')[1] : timeStr
    const [hStr] = hourPart.split(':')
    const h = parseInt(hStr, 10)
    if (isNaN(h)) return timeStr
    const ampm = h >= 12 ? 'pm' : 'am'
    const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h
    return `${h12}${ampm}`
}

// Custom Tooltip for Combined Chart
const CombinedTooltip = ({ active, payload, label, language, t }: any) => {
    if (active && payload && payload.length) {
        let formattedLabel = label
        const locale = language === 'es' ? es : enUS
        try {
            if (typeof label === 'string' && label.includes(' ')) {
                formattedLabel = `${t('sales.charts.hour')}: ${formatHourAMPM(label)}`
            } else if (typeof label === 'string') {
                const [year, month, day] = label.split('-').map(Number)
                const localDate = new Date(year, month - 1, day)
                const dateFormat = language === 'es' ? "EEEE dd 'de' MMMM" : 'EEEE, MMMM dd'
                formattedLabel = format(localDate, dateFormat, { locale })
            }
        } catch { }

        const actual = payload.find((p: any) => p.dataKey === 'amount')
        const projected = payload.find((p: any) => p.dataKey === 'projected')
        const labor = payload.find((p: any) => p.dataKey === 'laborCost')

        let varianceElement = null
        if (actual && projected && Number(projected.value) > 0) {
            const diff = Number(actual.value || 0) - Number(projected.value || 0)
            const percentDiff = (diff / Number(projected.value)) * 100
            const isPositive = Math.round(diff * 100) >= 0

            varianceElement = (
                <div className="mt-3 pt-2.5 border-t border-[#E7E2D8] dark:border-stone-800 flex items-center justify-between gap-4">
                    <span className="text-[11px] font-bold text-stone-500 dark:text-stone-400 uppercase tracking-wider">
                        {t('sales.variance_short')}
                    </span>
                    <div className={`flex items-center gap-1 font-mono font-bold text-xs ${isPositive ? 'text-emerald-700 dark:text-emerald-400' : 'text-[#B91C1C] dark:text-red-400'}`}>
                        {isPositive ? <ArrowUpRight size={14} /> : <ArrowDownRight size={14} />}
                        <span>{formatSignedUSD(diff, { decimals: 2, showPlus: true })}</span>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded-md font-semibold ${isPositive ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300' : 'bg-red-50 dark:bg-red-950/60 text-[#B91C1C] dark:text-red-300'}`}>
                            {isPositive ? '+' : ''}{percentDiff.toFixed(1)}%
                        </span>
                    </div>
                </div>
            )
        }

        const rawLaborPct = labor?.payload?.laborPercentage
        const hasValidLaborPct = rawLaborPct !== null && rawLaborPct !== undefined && Number.isFinite(Number(rawLaborPct))

        return (
            <div className="bg-white/98 dark:bg-stone-900/98 border border-[#E7E2D8] dark:border-stone-700 p-3 sm:p-4 rounded-2xl shadow-xl min-w-[200px] sm:min-w-[240px] max-w-[88vw]">
                <p className="text-stone-500 dark:text-stone-400 text-[11px] font-bold uppercase tracking-wider mb-3 border-b border-[#F2EDE4] dark:border-stone-800 pb-2">
                    {formattedLabel}
                </p>

                <div className="space-y-2.5">
                    {actual && (
                        <div className="flex items-center justify-between gap-4">
                            <span className="flex items-center gap-2 text-xs font-semibold text-stone-700 dark:text-stone-200">
                                <span className="w-2.5 h-2.5 bg-[#292524] dark:bg-stone-300 rounded-xs"></span>
                                {t('sales.charts.actual')}
                            </span>
                            <span className="font-mono font-bold text-sm text-[#1C1917] dark:text-stone-100">
                                {formatSignedUSD(Number(actual.value || 0), { decimals: 2 })}
                            </span>
                        </div>
                    )}

                    {projected && Number(projected.value) > 0 && (
                        <div className="flex items-center justify-between gap-4">
                            <span className="flex items-center gap-2 text-xs font-semibold text-stone-700 dark:text-stone-200">
                                <span className="w-3 border-t-2 border-dashed border-[#C98A1A]"></span>
                                {t('sales.charts.projected')}
                            </span>
                            <span className="font-mono font-bold text-sm text-[#9A6708] dark:text-amber-400">
                                {formatSignedUSD(Number(projected.value || 0), { decimals: 2 })}
                            </span>
                        </div>
                    )}

                    {labor && (
                        <div className="flex items-center justify-between gap-4">
                            <span className="flex items-center gap-2 text-xs font-semibold text-stone-700 dark:text-stone-200">
                                <span className="w-2.5 h-2.5 bg-[#B91C1C] rounded-full"></span>
                                {t('sales.labor_label')}
                            </span>
                            <span className="font-mono font-bold text-sm text-[#B91C1C] dark:text-red-400 flex items-center">
                                {formatSignedUSD(Number(labor.value || 0), { decimals: 0 })}
                                <span className="text-[10px] ml-1.5 font-semibold px-1.5 py-0.5 rounded bg-red-50 dark:bg-red-950/40 text-[#B91C1C] dark:text-red-300 border border-red-200/70 dark:border-red-900/50">
                                    {hasValidLaborPct ? `${Number(rawLaborPct).toFixed(1)}%` : '—'}
                                </span>
                            </span>
                        </div>
                    )}
                </div>

                {varianceElement}
            </div>
        )
    }
    return null
}

function useViewportSize() {
    const [size, setSize] = useState({ w: 1024, h: 768 })
    useEffect(() => {
        const update = () => setSize({ w: window.innerWidth, h: window.innerHeight })
        update()
        window.addEventListener('resize', update)
        window.addEventListener('orientationchange', update)
        return () => {
            window.removeEventListener('resize', update)
            window.removeEventListener('orientationchange', update)
        }
    }, [])
    return size
}

export default function SalesCharts({
    trendData = [],
    period = 'today',
    groupByMode,
    projectedToDateOverride,
    isCurrentPeriodOverride,
}: ChartsProps) {
    const { t, language } = useLanguage()
    const locale = language === 'es' ? es : enUS

    const { w: vw, h: vh } = useViewportSize()
    const isNarrow = vw < 640
    const isShortLandscape = vw > vh && vh < 500
    const isCompact = isNarrow || isShortLandscape
    const chartHeight = isShortLandscape
        ? Math.round(Math.min(340, Math.max(220, vh * 0.72)))
        : isNarrow ? 280 : vw >= 768 ? 370 : 340

    // Refresh LA clock every 60s so "● AHORA" marker never gets stale on open screens
    const [clockTick, setClockTick] = useState(0)
    useEffect(() => {
        const id = setInterval(() => setClockTick((c) => c + 1), 60_000)
        return () => clearInterval(id)
    }, [])

    const hasProjections = trendData.some(d => d.projected && d.projected > 0)
    const hasLabor = trendData.some(d => d.laborCost && d.laborCost > 0)

    const peakHour = useMemo(() => {
        if (!trendData || trendData.length === 0) return null
        return trendData.reduce((max, d) => (d.amount > (max?.amount || 0) ? d : max), trendData[0])
    }, [trendData])

    const peakIsHourly = typeof peakHour?.time === 'string' && peakHour.time.includes(' ')
    const isWeeklyView = groupByMode === 'week' || (!peakIsHourly && period === 'quarter' && trendData.length > 0 && trendData.length <= 16)

    const peakLabel = useMemo(() => {
        const time = peakHour?.time
        if (typeof time !== 'string') return ''
        if (time.includes(' ')) return formatHourAMPM(time)
        try {
            const [year, month, day] = time.split('-').map(Number)
            return format(new Date(year, month - 1, day), 'EEE dd', { locale })
        } catch {
            return time
        }
    }, [peakHour, locale])

    const peakAmountFormatted = useMemo(() => {
        const amt = Number(peakHour?.amount || 0)
        if (amt >= 1000) return `$${(amt / 1000).toFixed(1)}k`
        return formatSignedUSD(amt, { decimals: 0 })
    }, [peakHour])

    const laNow = useMemo(() => getLANowParts(new Date()), [trendData, period, clockTick])

    // Current Hour Reference Line strictly in America/Los_Angeles
    const currentHourKey = useMemo(() => {
        if (!peakIsHourly) return null
        const match = trendData.find(d => d.time === laNow.hourKey)
        return match ? match.time : null
    }, [trendData, peakIsHourly, laNow.hourKey])

    const peakTitle = peakIsHourly
        ? t('sales.charts.peak_hour')
        : isWeeklyView
            ? t('sales.charts.peak_week')
            : t('sales.charts.peak_day')

    return (
        <div className="w-full mb-5 sm:mb-6 short:mb-4">
            {/* MAIN CARD CONTAINER — Gavilán Heritage 1992 */}
            <div className="bg-white dark:bg-stone-900 border border-[#E7E2D8] dark:border-stone-800 rounded-2xl p-3.5 sm:p-5 md:p-6 short:p-3 shadow-xs">

                {/* HEADER SECTION: CLEAN TITLE & HERITAGE LEGEND */}
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 mb-4 sm:mb-5 short:mb-3">
                    <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-xl bg-[#FAF8F4] dark:bg-stone-800 text-[#B91C1C] dark:text-red-400 border border-[#E7E2D8] dark:border-stone-700 flex items-center justify-center shrink-0">
                            <TrendingUp size={18} />
                        </div>
                        <div>
                            <div className="flex items-center flex-wrap gap-2">
                                <h3 className="text-base md:text-lg text-[#1C1917] dark:text-stone-100 font-bold tracking-tight">
                                    {t('sales.charts.sales_trend')}
                                </h3>
                                {peakHour && peakHour.amount > 0 && (
                                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#FAF8F4] dark:bg-stone-800 text-[#1C1917] dark:text-stone-200 border border-[#E7E2D8] dark:border-stone-700">
                                        <Flame size={12} className="text-[#C98A1A] fill-[#C98A1A]" />
                                        <span>{peakTitle}: <strong>{peakLabel}</strong> ({peakAmountFormatted})</span>
                                    </span>
                                )}
                            </div>
                            <p className="text-xs text-stone-500 dark:text-stone-400 font-medium mt-0.5">
                                {peakIsHourly ? t('sales.charts.subtitle_today') : t('sales.charts.subtitle_range')}
                            </p>
                        </div>
                    </div>

                    {/* QUIET EDITORIAL LEGEND (No rainbow pills!) */}
                    <div className="flex items-center flex-wrap gap-x-4 gap-y-1.5 text-xs font-medium text-stone-600 dark:text-stone-300">
                        <span className="inline-flex items-center gap-1.5">
                            <span className="w-2.5 h-2.5 bg-[#292524] dark:bg-stone-300 rounded-xs"></span>
                            <span>{t('sales.charts.actual')}</span>
                        </span>
                        {hasProjections && (
                            <span className="inline-flex items-center gap-1.5">
                                <span className="w-3.5 border-t-2 border-dashed border-[#C98A1A]"></span>
                                <span>{t('sales.charts.projected')}</span>
                            </span>
                        )}
                        {hasLabor && (
                            <span className="inline-flex items-center gap-1.5">
                                <span className="w-2.5 h-2.5 bg-[#B91C1C] rounded-full"></span>
                                <span>{t('sales.labor_cost_legend')}</span>
                            </span>
                        )}
                    </div>
                </div>

                {/* CHART CANVAS */}
                <div className="w-full" style={{ height: chartHeight }}>
                    <ResponsiveContainer width="100%" height="100%">
                        <ComposedChart
                            data={trendData}
                            margin={isCompact ? { top: 12, right: 8, left: 0, bottom: 0 } : { top: 15, right: 15, left: -15, bottom: 5 }}
                            barCategoryGap={isCompact ? '10%' : '20%'}
                        >
                            <defs>
                                <linearGradient id="salesBarGradient" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="0%" stopColor="#292524" stopOpacity={0.94} />
                                    <stop offset="100%" stopColor="#57534E" stopOpacity={0.78} />
                                </linearGradient>
                                <linearGradient id="salesAreaGlow" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="0%" stopColor="#C98A1A" stopOpacity={0.09} />
                                    <stop offset="100%" stopColor="#C98A1A" stopOpacity={0.00} />
                                </linearGradient>
                            </defs>

                            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="currentColor" className="text-[#ECE6DC] dark:text-stone-800" />

                            <XAxis
                                dataKey="time"
                                axisLine={false}
                                tickLine={false}
                                tick={{ fill: 'currentColor', fontSize: isCompact ? 10 : 11, fontWeight: 500 }}
                                className="text-slate-500 dark:text-slate-400"
                                interval="preserveStartEnd"
                                minTickGap={isCompact ? 14 : 8}
                                tickMargin={6}
                                tickFormatter={(val) => {
                                    try {
                                        if (typeof val === 'string' && val.includes(' ')) {
                                            return formatHourAMPM(val)
                                        }
                                        const [year, month, day] = String(val).split('-').map(Number)
                                        const localDate = new Date(year, month - 1, day)
                                        return format(localDate, 'EEE dd', { locale })
                                    } catch {
                                        return val
                                    }
                                }}
                            />

                            {/* Primary Y Axis ($ Sales & Labor Cost) */}
                            <YAxis
                                yAxisId="left"
                                axisLine={false}
                                tickLine={false}
                                width={isCompact ? 42 : undefined}
                                tick={{ fill: 'currentColor', fontSize: isCompact ? 10 : 11, fontWeight: 600 }}
                                className="text-slate-400 font-mono"
                                tickFormatter={(val) => {
                                    const num = Number(val || 0)
                                    const sign = num < 0 ? '-' : ''
                                    const abs = Math.abs(num)
                                    if (abs < 1000) return `${sign}$${abs}`
                                    const k = abs / 1000
                                    return `${sign}$${Number.isInteger(k) ? k : k.toFixed(1)}k`
                                }}
                            />

                            <Tooltip
                                content={<CombinedTooltip language={language} t={t} />}
                                cursor={{ fill: 'rgba(15, 23, 42, 0.04)', radius: 8 }}
                                allowEscapeViewBox={{ x: false, y: false }}
                                wrapperStyle={{ outline: 'none', zIndex: 30 }}
                            />

                            {currentHourKey && (
                                <ReferenceLine
                                    x={currentHourKey}
                                    yAxisId="left"
                                    stroke="#B91C1C"
                                    strokeDasharray="3 3"
                                    strokeWidth={1.8}
                                    label={{
                                        value: `● ${t('sales.charts.now_marker')}`,
                                        position: 'insideTop',
                                        fill: '#B91C1C',
                                        fontSize: 10,
                                        fontWeight: 700,
                                        className: 'font-mono',
                                    }}
                                />
                            )}

                            {/* Area Glow under actual curve (hidden from tooltip to avoid duplicate amount entry) */}
                            <Area
                                yAxisId="left"
                                type="monotone"
                                dataKey="amount"
                                fill="url(#salesAreaGlow)"
                                stroke="none"
                                tooltipType="none"
                            />

                            {/* Actual Sales Gradient Bars */}
                            <Bar
                                yAxisId="left"
                                dataKey="amount"
                                fill="url(#salesBarGradient)"
                                radius={isCompact ? [4, 4, 1, 1] : [6, 6, 2, 2]}
                                maxBarSize={isCompact ? 26 : 36}
                            />

                            {/* Projected Sales Spline LINE */}
                            {hasProjections && (
                                <Line
                                    yAxisId="left"
                                    type="monotone"
                                    dataKey="projected"
                                    stroke="#C98A1A"
                                    strokeWidth={isCompact ? 2 : 2.4}
                                    strokeDasharray="5 4"
                                    dot={isCompact ? false : { fill: '#C98A1A', strokeWidth: 1.5, r: 3 }}
                                    activeDot={{ r: 5.5, stroke: '#C98A1A', strokeWidth: 2, fill: '#fff' }}
                                />
                            )}

                            {/* Labor Cost Spline LINE */}
                            {hasLabor && (
                                <Line
                                    yAxisId="left"
                                    type="monotone"
                                    dataKey="laborCost"
                                    stroke="#B91C1C"
                                    strokeWidth={2}
                                    dot={isCompact ? false : { fill: '#B91C1C', strokeWidth: 1.5, r: 2.5 }}
                                    activeDot={{ r: 5, stroke: '#B91C1C', strokeWidth: 2, fill: '#fff' }}
                                />
                            )}
                        </ComposedChart>
                    </ResponsiveContainer>
                </div>

                {/* UNIFIED NEUTRAL STATS FOOTER CARDS */}
                {(() => {
                    const currentBizHour = laNow.hour < 6 ? laNow.hour + 24 : laNow.hour
                    const elapsedTodayFraction = Math.min(Math.max((currentBizHour - 6 + laNow.minuteRatio) / 24, 0), 1)

                    const totalActual = trendData.reduce((sum, d) => sum + Number(d.amount || 0), 0)
                    const totalProjected = hasProjections ? trendData.reduce((sum, d) => sum + Number(d.projected || 0), 0) : 0

                    const computedProjectedToDate = hasProjections
                        ? trendData.reduce((sum, d) => {
                            const projVal = Number(d.projected || 0)
                            if (typeof d.time === 'string' && d.time.includes(' ')) {
                                if (d.time < laNow.hourKey) return sum + projVal
                                if (d.time === laNow.hourKey) return sum + projVal * laNow.minuteRatio
                                return sum
                            }
                            if (typeof d.time === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.time)) {
                                if (isWeeklyView) {
                                    // Each bucket represents a 7-day ISO week starting at Monday `d.time`
                                    const daysSinceMonday = diffCalendarDays(d.time, laNow.businessDate)
                                    if (daysSinceMonday >= 7) return sum + projVal
                                    if (daysSinceMonday >= 0) {
                                        const weekFraction = Math.min((daysSinceMonday + elapsedTodayFraction) / 7, 1)
                                        return sum + projVal * weekFraction
                                    }
                                    return sum
                                }
                                if (d.time < laNow.businessDate) return sum + projVal
                                if (d.time === laNow.businessDate) return sum + projVal * elapsedTodayFraction
                            }
                            return sum
                        }, 0)
                        : 0

                    const projectedToDate =
                        typeof projectedToDateOverride === 'number' && Number.isFinite(projectedToDateOverride) && projectedToDateOverride > 0
                            ? projectedToDateOverride
                            : computedProjectedToDate

                    const isCurrentPeriod =
                        typeof isCurrentPeriodOverride === 'boolean'
                            ? isCurrentPeriodOverride
                            : ['today', 'week', 'month', 'last_7', 'quarter'].includes(period || '')

                    const baseProjected = isCurrentPeriod ? projectedToDate : totalProjected
                    const diff = totalActual - baseProjected
                    const hasBaseProjected = baseProjected > 0
                    const percentDiff = hasBaseProjected ? (diff / baseProjected) * 100 : 0
                    const isPositive = Math.round(diff * 100) >= 0

                    const visibleCardsCount =
                        1 + // Actual
                        (hasProjections && isCurrentPeriod ? 1 : 0) +
                        (hasProjections ? 2 : 0) // Projected + Variance

                    const footerGridCols =
                        visibleCardsCount === 1
                            ? 'grid-cols-1 max-w-xs mx-auto'
                            : visibleCardsCount === 3
                                ? 'grid-cols-2 sm:landscape:grid-cols-3 md:grid-cols-3'
                                : 'grid-cols-2 sm:landscape:grid-cols-4 md:grid-cols-4'

                    return (
                        <div className={`mt-4 sm:mt-5 short:mt-3 pt-4 short:pt-3 border-t border-[#E7E2D8] dark:border-stone-800 grid ${footerGridCols} gap-2.5 sm:gap-3`}>
                            {hasProjections && isCurrentPeriod && (
                                <div className="bg-[#FAF8F4] dark:bg-stone-800/60 border border-[#E7E2D8] dark:border-stone-700/70 rounded-xl p-3 short:p-2 text-center min-w-0">
                                    <div className="flex items-center justify-center gap-1.5 text-[10px] sm:text-[11px] uppercase tracking-wider text-stone-500 dark:text-stone-400 font-bold mb-1 leading-tight">
                                        <Target size={13} className="text-[#C98A1A] shrink-0" />
                                        <span>{t('sales.proj_to_date_label')}</span>
                                    </div>
                                    <FitValue
                                        text={formatSignedUSD(projectedToDate, { decimals: 2 })}
                                        maxPx={20}
                                        minPx={12}
                                        className="md:[--fit-max:22px] font-bold text-[#1C1917] dark:text-stone-100 font-mono tracking-tight"
                                    />
                                </div>
                            )}

                            <div className="bg-[#FAF8F4] dark:bg-stone-800/60 border border-[#E7E2D8] dark:border-stone-700/70 rounded-xl p-3 short:p-2 text-center min-w-0">
                                <div className="flex items-center justify-center gap-1.5 text-[10px] sm:text-[11px] uppercase tracking-wider text-stone-500 dark:text-stone-400 font-bold mb-1 leading-tight">
                                    <DollarSign size={13} className="text-[#1C1917] dark:text-stone-300 shrink-0" />
                                    <span>{t('sales.charts.actual')}</span>
                                </div>
                                <FitValue
                                    text={formatSignedUSD(totalActual, { decimals: 2 })}
                                    maxPx={20}
                                    minPx={12}
                                    className="md:[--fit-max:22px] font-bold text-[#1C1917] dark:text-stone-100 font-mono tracking-tight"
                                />
                            </div>

                            {hasProjections && (
                                <div className="bg-[#FAF8F4] dark:bg-stone-800/60 border border-[#E7E2D8] dark:border-stone-700/70 rounded-xl p-3 short:p-2 text-center min-w-0">
                                    <div className="flex items-center justify-center gap-1.5 text-[10px] sm:text-[11px] uppercase tracking-wider text-stone-500 dark:text-stone-400 font-bold mb-1 leading-tight">
                                        <Zap size={13} className="text-[#9A6708] shrink-0" />
                                        <span>{t('sales.charts.projected')}</span>
                                    </div>
                                    <FitValue
                                        text={formatSignedUSD(totalProjected, { decimals: 2 })}
                                        maxPx={20}
                                        minPx={12}
                                        className="md:[--fit-max:22px] font-bold text-[#9A6708] dark:text-amber-400 font-mono tracking-tight"
                                    />
                                </div>
                            )}

                            {hasProjections && (
                                <div className={`rounded-xl p-3 short:p-2 text-center border min-w-0 ${isPositive ? 'bg-emerald-50/60 dark:bg-emerald-950/25 border-emerald-200 dark:border-emerald-900/50' : 'bg-red-50/70 dark:bg-red-950/25 border-red-200 dark:border-red-900/50'}`}>
                                    <p className={`text-[10px] sm:text-[11px] uppercase tracking-wider font-bold mb-1 leading-tight ${isPositive ? 'text-emerald-700 dark:text-emerald-400' : 'text-[#B91C1C] dark:text-red-400'}`}>
                                        {t('sales.variance_label')}
                                    </p>
                                    <FitValue
                                        text={formatSignedUSD(diff, { decimals: 2, showPlus: true })}
                                        maxPx={20}
                                        minPx={12}
                                        className={`md:[--fit-max:22px] font-bold font-mono ${isPositive ? 'text-emerald-700 dark:text-emerald-400' : 'text-[#B91C1C] dark:text-red-400'}`}
                                    />
                                    <span className={`inline-block mt-1 text-[10px] sm:text-[11px] font-semibold px-1.5 py-0.5 rounded-md ${isPositive ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200' : 'bg-red-100 dark:bg-red-900/50 text-[#B91C1C] dark:text-red-200'}`}>
                                        {hasBaseProjected ? `${isPositive ? '+' : ''}${percentDiff.toFixed(1)}%` : '—'}
                                    </span>
                                </div>
                            )}
                        </div>
                    )
                })()}
            </div>
        </div>
    )
}
