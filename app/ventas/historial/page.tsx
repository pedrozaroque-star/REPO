/**
 * @module ventas/historial/page
 * @description Annual Historical Sales Matrix and Business Intelligence Growth Analysis for Tacos Gavilan.
 * @businessRules
 * - Provides month-by-month sales matrix across all active store locations (LA 6:00 AM business day calendar).
 * - Supports symmetrical closed-day YTD comparisons vs previous calendar year (excluding current live intraday day
 *   from both years and clamping Feb 29 on non-leap years) so YoY percentages are mathematically apples-to-apples.
 * - Matches stores by canonical store_id (with normalized name fallback) to prevent skew on store renames.
 * - Excludes newly opened / closed stores from MVP/Alert rankings and reports Same-Store Growth alongside Global Growth.
 * - Excludes the current in-progress calendar month from "Worst Month" red highlighting.
 * - Printable directly via window.print(). (CSV export removed 2026-12-23 per product direction.)
 * @dataFlow
 * - Client -> GET /api/ventas/yearly -> Supabase sales_daily_cache -> History Matrix UI & Symmetrical YTD BI Analysis.
 * @notes
 * - 2026-11-23 Deep Audit Fix: Fixed asymmetric YTD (live current year vs closed prior year), UTC year mismatch after 4 PM PST,
 *   fake "+100% New Store" on earliest historical year, AbortController race conditions, negative/positive diff formatting,
 *   mobile Global totals & Diff parity, and in-progress month false "Worst Month" highlight.
 * - 2026-12-23 Gavilán Heritage 1992 redesign: Unified VentasSuiteHeader, warm ivory/stone/crimson/maize palette,
 *   warm Heritage Global totals footer & mobile card (zero black footer in light mode), and removed CSV export.
 */
'use client'

import React, { useState, useEffect, useMemo } from 'react'
import { Printer, TrendingUp, AlertCircle, Info } from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import VentasSuiteHeader from '@/components/sales/VentasSuiteHeader'
import { formatStoreName } from '@/lib/supabase'
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import { useLanguage } from '@/lib/i18n'
import {
    getBusinessDateLA,
    addDaysIso,
    formatSignedUSD
} from '@/lib/inventory/food-cost-sales-resolver'

interface YearlyStoreRow {
    store_id?: string
    name: string
    months: number[]
    total: number
}

function getDaysInMonthUTC(year: number, month1Based: number): number {
    return new Date(Date.UTC(year, month1Based, 0)).getUTCDate()
}

function clampIsoToYear(isoDate: string, targetYear: number): string {
    const [, mStr, dStr] = isoDate.split('-')
    const m = parseInt(mStr, 10)
    const d = parseInt(dStr, 10)
    const maxDay = getDaysInMonthUTC(targetYear, m)
    const safeDay = Math.min(d, maxDay)
    return `${targetYear}-${String(m).padStart(2, '0')}-${String(safeDay).padStart(2, '0')}`
}

function HistoryPageContent() {
    const { t, language } = useLanguage()
    const { user, loading: authLoading } = useAuth()
    const normalizedRole = (user?.role || '').trim().toLowerCase()
    const isManagerScoped = ['manager', 'gerente', 'general_manager', 'asistente', 'assistant'].includes(normalizedRole)

    const businessDateLA = useMemo(() => getBusinessDateLA(), [])
    const currentBusinessYear = useMemo(() => parseInt(businessDateLA.slice(0, 4), 10), [businessDateLA])
    const currentBusinessMonthIdx = useMemo(() => parseInt(businessDateLA.slice(5, 7), 10) - 1, [businessDateLA])

    const [year, setYear] = useState<number>(currentBusinessYear)
    const [loading, setLoading] = useState<boolean>(true)
    const [errorMsg, setErrorMsg] = useState<string | null>(null)
    const [data, setData] = useState<YearlyStoreRow[]>([])
    const [monthTotals, setMonthTotals] = useState<number[]>(Array(12).fill(0))
    const [grandTotal, setGrandTotal] = useState<number>(0)
    const [years, setYears] = useState<number[]>([currentBusinessYear])

    const months = language === 'es'
        ? ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC']
        : ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']

    useEffect(() => {
        if (authLoading) return
        const controller = new AbortController()
        const fetchYears = async () => {
            try {
                const token = typeof window !== 'undefined' ? localStorage.getItem('teg_token') : null
                const res = await fetch('/api/ventas/yearly?mode=years', {
                    headers: token ? { 'Authorization': `Bearer ${token}` } : {},
                    signal: controller.signal
                })
                if (!res.ok) return
                const list = await res.json()
                if (Array.isArray(list) && list.length > 0) {
                    const numericYears = list.map((y: unknown) => Number(y)).filter((y: number) => Number.isFinite(y))
                    if (numericYears.length > 0) {
                        setYears(numericYears)
                        setYear(prev => (numericYears.includes(prev) ? prev : numericYears[0]))
                    }
                }
            } catch (e: any) {
                if (e?.name !== 'AbortError') {
                    console.error('Error fetching years', e)
                }
            }
        }
        fetchYears()
        return () => controller.abort()
    }, [authLoading])

    useEffect(() => {
        if (authLoading) return
        const controller = new AbortController()
        const fetchData = async () => {
            setLoading(true)
            setErrorMsg(null)
            try {
                const token = typeof window !== 'undefined' ? localStorage.getItem('teg_token') : null
                const res = await fetch(`/api/ventas/yearly?year=${year}&t=${Date.now()}`, {
                    headers: token ? { 'Authorization': `Bearer ${token}` } : {},
                    signal: controller.signal
                })
                if (!res.ok) {
                    throw new Error(`HTTP ${res.status}`)
                }
                const json = await res.json()
                const rawRows = json.data || (Array.isArray(json) ? json : [])

                if (Array.isArray(rawRows)) {
                    const normalized: YearlyStoreRow[] = rawRows.map((row: any) => {
                        const safeMonths = Array.from({ length: 12 }, (_, idx) => Number(row.months?.[idx] || 0))
                        const safeTotal = Number(row.total ?? safeMonths.reduce((a, b) => a + b, 0))
                        return {
                            store_id: row.store_id ? String(row.store_id) : undefined,
                            name: String(row.name || ''),
                            months: safeMonths,
                            total: Number.isFinite(safeTotal) ? safeTotal : 0
                        }
                    })
                    setData(normalized)

                    const mTotals = Array(12).fill(0)
                    let gTotal = 0
                    normalized.forEach((row) => {
                        row.months.forEach((val, idx) => {
                            mTotals[idx] += val
                        })
                        gTotal += row.total
                    })
                    setMonthTotals(mTotals)
                    setGrandTotal(gTotal)
                }
            } catch (error: any) {
                if (error?.name !== 'AbortError') {
                    console.error('Error fetching yearly history:', error)
                    setErrorMsg(t('sales.history_page.error_loading'))
                    setData([])
                    setMonthTotals(Array(12).fill(0))
                    setGrandTotal(0)
                }
            } finally {
                if (!controller.signal.aborted) {
                    setLoading(false)
                }
            }
        }
        fetchData()
        return () => controller.abort()
    }, [authLoading, year, t])

    const formatCurrency = (val: number) => formatSignedUSD(val, { decimals: 2 })

    // Determine cell highlight (excludes incomplete current month from "Worst Month" red alert)
    const getCellStyle = (val: number, rowMonths: number[], mIdx: number) => {
        const isCurrentInProgressMonth = year === currentBusinessYear && mIdx === currentBusinessMonthIdx
        if (!Number.isFinite(val) || val <= 0) return 'text-stone-300 dark:text-stone-700'

        const completedValues = rowMonths
            .map((v, idx) => ({ v, idx }))
            .filter(({ v, idx }) => v > 0 && !(year === currentBusinessYear && idx === currentBusinessMonthIdx))
            .map(({ v }) => v)

        const allPositiveValues = rowMonths.filter(v => v > 0)
        if (allPositiveValues.length <= 1) {
            return isCurrentInProgressMonth
                ? 'bg-[#FDF6E7] dark:bg-amber-950/30 text-[#9A6708] dark:text-amber-300 font-semibold border border-[#EAD9B0] dark:border-amber-800/50'
                : 'text-[#1C1917] dark:text-stone-300'
        }

        const max = Math.max(...allPositiveValues)
        if (val === max) {
            return 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 font-bold border border-emerald-200 dark:border-emerald-800/50'
        }

        if (isCurrentInProgressMonth) {
            return 'bg-[#FDF6E7] dark:bg-amber-950/30 text-[#9A6708] dark:text-amber-300 font-semibold border border-[#EAD9B0] dark:border-amber-800/50'
        }

        if (completedValues.length >= 2) {
            const minCompleted = Math.min(...completedValues)
            if (val === minCompleted) {
                return 'bg-red-50 dark:bg-red-950/35 text-[#B91C1C] dark:text-red-300 font-bold border border-red-200 dark:border-red-900/50'
            }
        }

        return 'text-stone-700 dark:text-stone-300 hover:bg-[#FAF8F4] dark:hover:bg-stone-800/50'
    }

    return (
        <div className="min-h-screen bg-[#FAF8F4] dark:bg-[#141210] p-3 sm:p-4 md:p-6 pb-24">
            <div className="max-w-[1600px] mx-auto space-y-5">

                {/* Unified Gavilán Heritage 1992 Suite Header */}
                <VentasSuiteHeader
                    activeTab="historial"
                    title={t('sales.history_page.title')}
                    subtitle={t('sales.history_page.subtitle')}
                    actions={
                        <button
                            type="button"
                            onClick={() => window.print()}
                            disabled={loading || data.length === 0}
                            className="flex items-center gap-1.5 px-3 py-2 bg-[#FAF8F4] dark:bg-stone-800 border border-[#D6CFC2] dark:border-stone-700 rounded-xl text-xs font-bold text-[#1C1917] dark:text-stone-200 hover:bg-[#F2EDE4] dark:hover:bg-stone-700 transition-colors cursor-pointer disabled:opacity-50"
                        >
                            <Printer size={14} />
                            {t('sales.history_page.print_report')}
                        </button>
                    }
                />

                {/* Year Selector Bar & Matrix Legend */}
                <div className="bg-white dark:bg-stone-900 border border-[#E7E2D8] dark:border-stone-800 rounded-2xl p-3 sm:p-3.5 shadow-xs flex flex-col lg:flex-row lg:items-center justify-between gap-3 print:hidden">
                    <div className="overflow-x-auto scrollbar-hide max-w-full">
                        <div className="inline-flex items-center gap-1 p-1 bg-[#F2EDE4] dark:bg-stone-950 rounded-xl border border-[#E7E2D8] dark:border-stone-800">
                            {years.map(y => (
                                <button
                                    key={y}
                                    type="button"
                                    onClick={() => setYear(y)}
                                    className={`relative px-4 sm:px-5 py-2 rounded-lg text-xs sm:text-sm font-bold transition-all whitespace-nowrap cursor-pointer ${
                                        year === y
                                            ? 'bg-[#B91C1C] text-white shadow-xs'
                                            : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-stone-100 hover:bg-white/60 dark:hover:bg-stone-800/60'
                                    }`}
                                >
                                    {y}
                                    {y === currentBusinessYear && (
                                        <span className="absolute top-1.5 right-1.5 flex h-1.5 w-1.5">
                                            <span className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${year === y ? 'bg-[#FDF6E7]' : 'bg-[#C98A1A]'}`}></span>
                                            <span className={`relative inline-flex rounded-full h-1.5 w-1.5 ${year === y ? 'bg-[#FDF6E7]' : 'bg-[#C98A1A]'}`}></span>
                                        </span>
                                    )}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs font-semibold text-stone-600 dark:text-stone-300 items-center px-1">
                        <span className="flex items-center gap-1.5">
                            <span className="w-3.5 h-3.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-400 rounded-full"></span>
                            <span>{t('sales.history_page.best_month')}</span>
                        </span>
                        <span className="flex items-center gap-1.5">
                            <span className="w-3.5 h-3.5 bg-red-50 dark:bg-red-950/35 border border-[#B91C1C]/60 rounded-full"></span>
                            <span>{t('sales.history_page.worst_month')}</span>
                        </span>
                        {year === currentBusinessYear && (
                            <span className="flex items-center gap-1.5">
                                <span className="w-3.5 h-3.5 bg-[#FDF6E7] dark:bg-amber-950/30 border border-[#C98A1A] rounded-full"></span>
                                <span>{t('sales.history_page.in_progress_month')}</span>
                            </span>
                        )}
                    </div>
                </div>

                {errorMsg && (
                    <div className="flex items-center gap-3 p-4 rounded-2xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-[#B91C1C] dark:text-red-300 text-sm font-medium">
                        <AlertCircle size={18} className="shrink-0" />
                        <span>{errorMsg}</span>
                    </div>
                )}

                {loading ? (
                    <SurpriseLoader size="lg" message={t('sales.history_page.loading')} />
                ) : data.length === 0 ? (
                    <div className="bg-white dark:bg-stone-900 border border-[#E7E2D8] dark:border-stone-800 rounded-2xl p-12 text-center shadow-xs">
                        <Info size={32} className="mx-auto text-stone-400 mb-3" />
                        <p className="text-stone-600 dark:text-stone-300 font-semibold">{t('sales.history_page.no_data')}</p>
                    </div>
                ) : (
                    <>
                        {/* DESKTOP MATRIX — Heritage 1992 */}
                        <div className="hidden md:block bg-white dark:bg-stone-900 border border-[#E7E2D8] dark:border-stone-800 rounded-2xl overflow-hidden shadow-xs">
                            <div className="overflow-x-auto">
                                <table className="w-full text-xs md:text-sm">
                                    <thead>
                                        <tr className="bg-[#FAF8F4] dark:bg-stone-950/70 text-stone-500 dark:text-stone-400 uppercase text-[10px] md:text-[11px] tracking-wider font-bold">
                                            <th className="px-4 py-3 text-left border-b border-r border-[#E7E2D8] dark:border-stone-800 sticky left-0 bg-[#FAF8F4] dark:bg-stone-950 z-20 w-48 md:w-56">{t('sales.history_page.store')}</th>
                                            {months.map((m, mIdx) => (
                                                <th key={m} className="px-1.5 py-3 text-center border-b border-r border-[#F2EDE4] dark:border-stone-800/70 min-w-[82px] last:border-r-0">
                                                    <span>{m}</span>
                                                    {year === currentBusinessYear && mIdx === currentBusinessMonthIdx && (
                                                        <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-[#C98A1A] align-middle" title={t('sales.history_page.in_progress_month')} />
                                                    )}
                                                </th>
                                            ))}
                                            <th className="px-4 py-3 text-right border-b border-l border-[#E7E2D8] dark:border-stone-800 bg-[#F2EDE4] dark:bg-stone-800/80 font-black text-[#1C1917] dark:text-stone-100 min-w-[110px]">{t('sales.history_page.total')}</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-[#F2EDE4] dark:divide-stone-800">
                                        {data.map((row) => (
                                            <tr key={row.store_id || row.name} className="group transition-colors hover:bg-[#FAF8F4] dark:hover:bg-stone-800/40 cursor-default">
                                                <td className="px-4 py-2 font-bold text-[#1C1917] dark:text-stone-200 border-r border-[#E7E2D8] dark:border-stone-800 sticky left-0 bg-white dark:bg-stone-900 z-10 group-hover:bg-[#FAF8F4] dark:group-hover:bg-stone-800 text-sm truncate max-w-[240px] transition-colors" title={formatStoreName(row.name)}>
                                                    {formatStoreName(row.name)}
                                                </td>
                                                {row.months.map((val, mIdx) => (
                                                    <td key={mIdx} className="p-0.5 border-r border-[#F2EDE4] dark:border-stone-800/50 last:border-r-0">
                                                        <div
                                                            className={`w-full h-full flex items-center justify-center px-1.5 py-1.5 rounded-md transition-colors text-[11px] md:text-[12px] font-mono ${getCellStyle(val, row.months, mIdx)}`}
                                                            title={year === currentBusinessYear && mIdx === currentBusinessMonthIdx ? t('sales.history_page.in_progress_month') : undefined}
                                                        >
                                                            {val === 0 ? '-' : formatCurrency(val)}
                                                        </div>
                                                    </td>
                                                ))}
                                                <td className="px-4 py-2 text-right font-bold font-mono text-[#1C1917] dark:text-stone-100 bg-[#FAF8F4]/70 dark:bg-stone-800/30 border-l border-[#E7E2D8] dark:border-stone-800 text-sm">
                                                    {formatCurrency(row.total)}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                    {!(isManagerScoped || data.length === 1) && (
                                        <tfoot>
                                            <tr className="bg-[#F2EDE4] dark:bg-stone-800/90 text-[#1C1917] dark:text-stone-100 font-bold text-[10px] md:text-xs border-t-2 border-[#D6CFC2] dark:border-stone-700">
                                                <td className="px-4 py-3 sticky left-0 bg-[#F2EDE4] dark:bg-stone-800 z-20 uppercase tracking-wider font-black text-[#B91C1C] dark:text-red-400 border-r border-[#D6CFC2] dark:border-stone-700">{t('sales.history_page.global')}</td>
                                                {monthTotals.map((tot, idx) => (
                                                    <td key={idx} className="px-1.5 py-3 text-right font-mono">
                                                        {tot > 0 ? (
                                                            <span>{formatCurrency(tot)}</span>
                                                        ) : <span className="opacity-30">-</span>}
                                                    </td>
                                                ))}
                                                <td className="px-4 py-3 text-right text-[#B91C1C] dark:text-red-400 font-black font-mono text-base md:text-lg border-l border-[#D6CFC2] dark:border-stone-700 bg-white/60 dark:bg-stone-900/50">
                                                    {formatCurrency(grandTotal)}
                                                </td>
                                            </tr>
                                        </tfoot>
                                    )}
                                </table>
                            </div>
                        </div>

                        {/* MOBILE CARD VIEW FOR HISTORY MATRIX (Global card hidden in single-store manager view) */}
                        <div className="md:hidden space-y-3.5">
                            {!(isManagerScoped || data.length === 1) && (
                                <div className="bg-[#F2EDE4] dark:bg-stone-800/90 text-[#1C1917] dark:text-stone-100 rounded-2xl p-4 shadow-xs border border-[#D6CFC2] dark:border-stone-700 border-t-4 border-t-[#B91C1C]">
                                    <div className="flex justify-between items-center mb-3 border-b border-[#D6CFC2] dark:border-stone-700 pb-2 gap-2">
                                        <h3 className="font-black text-sm uppercase tracking-wider text-[#B91C1C] dark:text-red-400">
                                            {t('sales.history_page.global')} ({year})
                                        </h3>
                                        <span className="bg-white dark:bg-stone-900 border border-[#D6CFC2] dark:border-stone-700 text-[#1C1917] dark:text-stone-100 px-2.5 py-1 rounded-lg text-sm font-black font-mono shrink-0">
                                            {formatCurrency(grandTotal)}
                                        </span>
                                    </div>
                                    <div className="grid grid-cols-3 gap-2 text-center">
                                        {monthTotals.map((tot, mIdx) => (
                                            <div key={mIdx} className="rounded-lg p-1.5 flex flex-col bg-white/80 dark:bg-stone-900/60 border border-[#E7E2D8] dark:border-stone-700">
                                                <span className="text-[10px] uppercase font-bold text-stone-500 dark:text-stone-400">{months[mIdx]}</span>
                                                <span className="text-xs font-bold text-[#1C1917] dark:text-stone-100 font-mono">
                                                    {tot === 0 ? '-' : (tot >= 1000 ? `${(tot / 1000).toFixed(1)}k` : formatSignedUSD(tot, { decimals: 0 }))}
                                                </span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {data.map((row) => (
                                <div key={row.store_id || row.name} className="bg-white dark:bg-stone-900 rounded-2xl p-4 shadow-xs border border-[#E7E2D8] dark:border-stone-800">
                                    <div className="flex justify-between items-center mb-3 border-b border-[#F2EDE4] dark:border-stone-800 pb-2 gap-2">
                                        <h3 className="font-bold text-base text-[#1C1917] dark:text-stone-100 truncate">
                                            {formatStoreName(row.name)}
                                        </h3>
                                        <span className="bg-[#FAF8F4] dark:bg-stone-800 border border-[#E7E2D8] dark:border-stone-700 text-[#1C1917] dark:text-stone-100 px-2 py-1 rounded-lg text-xs font-bold shrink-0 font-mono">
                                            {formatCurrency(row.total)}
                                        </span>
                                    </div>

                                    <div className="grid grid-cols-3 gap-2 text-center">
                                        {row.months.map((val, mIdx) => (
                                            <div key={mIdx} className={`rounded-lg p-1.5 flex flex-col ${getCellStyle(val, row.months, mIdx)}`}>
                                                <span className="text-[10px] uppercase font-bold opacity-60">{months[mIdx]}</span>
                                                <span className="text-xs font-semibold font-mono">
                                                    {val === 0 ? '-' : (val >= 1000 ? `${(val / 1000).toFixed(1)}k` : formatSignedUSD(val, { decimals: 0 }))}
                                                </span>
                                            </div>
                                        ))}
                                    </div>
                                    <div className="mt-2.5 pt-1 text-right text-[11px] text-stone-400">
                                        {t('sales.history_page.values_in_k')}
                                    </div>
                                </div>
                            ))}
                        </div>
                    </>
                )}
            </div>

            {/* SECCIÓN DE ANÁLISIS PROFUNDO (BUSINESS INTELLIGENCE) */}
            {!loading && data.length > 0 && (
                <div className="max-w-[1600px] mx-auto space-y-5 mt-10 border-t pt-7 border-[#E7E2D8] dark:border-stone-800">
                    <div className="flex items-center gap-3">
                        <div className="p-2.5 bg-white dark:bg-stone-900 border border-[#E7E2D8] dark:border-stone-800 rounded-xl shadow-xs">
                            <TrendingUp className="text-[#B91C1C] dark:text-red-400" size={22} />
                        </div>
                        <div>
                            <h2 className="text-xl sm:text-2xl font-bold text-[#1C1917] dark:text-stone-100">{t('sales.history_page.analysis.title')}</h2>
                            <p className="text-xs sm:text-sm text-stone-500 dark:text-stone-400">{t('sales.history_page.analysis.subtitle')} ({year - 1})</p>
                        </div>
                    </div>

                    <AnalysisSection
                        currentData={data}
                        year={year}
                        businessDateLA={businessDateLA}
                        currentBusinessYear={currentBusinessYear}
                        isSingleStoreView={isManagerScoped || data.length === 1}
                    />
                </div>
            )}
        </div>
    )
}

interface AnalysisSectionProps {
    currentData: YearlyStoreRow[]
    year: number
    businessDateLA: string
    currentBusinessYear: number
    isSingleStoreView?: boolean
}

function AnalysisSection({ currentData, year, businessDateLA, currentBusinessYear, isSingleStoreView = false }: AnalysisSectionProps) {
    const { t, language } = useLanguage()
    const [currYtdData, setCurrYtdData] = useState<YearlyStoreRow[]>(currentData)
    const [prevData, setPrevData] = useState<YearlyStoreRow[]>([])
    const [loadingPrev, setLoadingPrev] = useState<boolean>(true)
    const [errorPrev, setErrorPrev] = useState<string | null>(null)

    const isCurrentYear = year === currentBusinessYear
    const lastClosedDate = useMemo(() => addDaysIso(businessDateLA, -1), [businessDateLA])
    const isJan1Building = isCurrentYear && parseInt(lastClosedDate.slice(0, 4), 10) < year

    useEffect(() => {
        if (isJan1Building) {
            setCurrYtdData([])
            setPrevData([])
            setErrorPrev(null)
            setLoadingPrev(false)
            return
        }

        const controller = new AbortController()
        const fetchComparisonYears = async () => {
            setLoadingPrev(true)
            setErrorPrev(null)
            try {
                const token = typeof window !== 'undefined' ? localStorage.getItem('teg_token') : null
                const headers: Record<string, string> = token ? { 'Authorization': `Bearer ${token}` } : {}

                let prevUrl = `/api/ventas/yearly?year=${year - 1}`
                let currPromise: Promise<YearlyStoreRow[]>

                if (isCurrentYear) {
                    const prevLimitStr = clampIsoToYear(lastClosedDate, year - 1)
                    prevUrl += `&limit_date=${prevLimitStr}`
                    const currUrl = `/api/ventas/yearly?year=${year}&limit_date=${lastClosedDate}`

                    currPromise = fetch(currUrl, { headers, signal: controller.signal }).then(async (res) => {
                        if (!res.ok) throw new Error(`HTTP ${res.status}`)
                        const json = await res.json()
                        return Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : [])
                    })
                } else {
                    currPromise = Promise.resolve(currentData)
                }

                const prevPromise = fetch(prevUrl, { headers, signal: controller.signal }).then(async (res) => {
                    if (!res.ok) throw new Error(`HTTP ${res.status}`)
                    const json = await res.json()
                    return Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : [])
                })

                const [resolvedCurr, resolvedPrev] = await Promise.all([currPromise, prevPromise])
                if (!controller.signal.aborted) {
                    setCurrYtdData(resolvedCurr)
                    setPrevData(resolvedPrev)
                }
            } catch (err: any) {
                if (err?.name !== 'AbortError') {
                    console.error('Error fetching comparison years:', err)
                    setErrorPrev(t('sales.history_page.error_loading'))
                    setPrevData([])
                }
            } finally {
                if (!controller.signal.aborted) {
                    setLoadingPrev(false)
                }
            }
        }
        fetchComparisonYears()
        return () => controller.abort()
    }, [year, isCurrentYear, isJan1Building, lastClosedDate, currentData, t])

    if (loadingPrev) {
        return <SurpriseLoader size="sm" message={t('sales.history_page.loading')} />
    }

    if (isJan1Building) {
        return (
            <div className="bg-[#FDF6E7] dark:bg-amber-950/30 border border-[#EAD9B0] dark:border-amber-800/50 rounded-2xl p-6 flex items-center gap-4 text-[#9A6708] dark:text-amber-300">
                <Info size={22} className="shrink-0" />
                <p className="font-medium text-sm">{t('sales.history_page.ytd_building')}</p>
            </div>
        )
    }

    if (errorPrev) {
        return (
            <div className="flex items-center gap-3 p-4 rounded-2xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-[#B91C1C] dark:text-red-300 text-sm font-medium">
                <AlertCircle size={18} className="shrink-0" />
                <span>{errorPrev}</span>
            </div>
        )
    }

    if (prevData.length === 0) {
        return (
            <div className="bg-white dark:bg-stone-900 border border-[#E7E2D8] dark:border-stone-800 rounded-2xl p-6 flex items-center gap-4 text-stone-600 dark:text-stone-400">
                <Info size={22} className="shrink-0 text-stone-400" />
                <p className="font-medium text-sm">{t('sales.history_page.no_prev_year_data')}</p>
            </div>
        )
    }

    const [, mStr, dStr] = lastClosedDate.split('-')
    const monthNamesEs = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic']
    const monthNamesEn = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
    const monthIdx = Math.max(0, Math.min(11, parseInt(mStr, 10) - 1))
    const dayNum = parseInt(dStr, 10)
    const monthName = language === 'es' ? monthNamesEs[monthIdx] : monthNamesEn[monthIdx]
    const formattedCutoff = language === 'es' ? `${dayNum} ${monthName}` : `${monthName} ${dayNum}`

    const comparisonLabel = isCurrentYear
        ? `Vs. ${year - 1} (${t('sales.history_page.ytd_exact')} ${formattedCutoff})`
        : `${t('sales.history_page.vs_total')} ${year - 1}`

    // Match stores canonically by store_id (fallback to normalized name)
    const storeMap = new Map<string, { key: string; name: string; curr: number; prev: number }>()
    const getStoreKey = (row: YearlyStoreRow) =>
        row.store_id ? `id:${row.store_id}` : `name:${row.name.trim().toLowerCase()}`

    currYtdData.forEach((row) => {
        const key = getStoreKey(row)
        const existing = storeMap.get(key)
        const val = Number(row.total || 0)
        if (existing) {
            existing.curr += val
        } else {
            storeMap.set(key, { key, name: row.name, curr: val, prev: 0 })
        }
    })

    prevData.forEach((row) => {
        const key = getStoreKey(row)
        const existing = storeMap.get(key)
        const val = Number(row.total || 0)
        if (existing) {
            existing.prev += val
        } else {
            storeMap.set(key, { key, name: row.name, curr: 0, prev: val })
        }
    })

    const comparison = Array.from(storeMap.values()).map((entry) => {
        const diff = entry.curr - entry.prev
        const isNew = entry.prev <= 0 && entry.curr > 0
        const isClosed = entry.curr <= 0 && entry.prev > 0
        const percent = entry.prev > 0 ? (diff / entry.prev) * 100 : null

        return {
            key: entry.key,
            name: entry.name,
            curr: entry.curr,
            prev: entry.prev,
            diff,
            percent,
            isNew,
            isClosed
        }
    }).sort((a, b) => {
        // Comparable stores sorted by growth % desc, then new stores by sales desc, then closed stores
        const rank = (x: typeof a) => (!x.isNew && !x.isClosed ? 0 : x.isNew ? 1 : 2)
        if (rank(a) !== rank(b)) return rank(a) - rank(b)
        if (a.percent !== null && b.percent !== null) return b.percent - a.percent
        return b.curr - a.curr
    })

    const globalCurr = comparison.reduce((sum, item) => sum + item.curr, 0)
    const globalPrev = comparison.reduce((sum, item) => sum + item.prev, 0)
    const globalDiff = globalCurr - globalPrev
    const globalPercent = globalPrev > 0 ? (globalDiff / globalPrev) * 100 : 0

    const comparableStores = comparison.filter(s => !s.isNew && !s.isClosed && s.prev > 0 && s.percent !== null)
    const sameStoreCurr = comparableStores.reduce((sum, item) => sum + item.curr, 0)
    const sameStorePrev = comparableStores.reduce((sum, item) => sum + item.prev, 0)
    const sameStorePercent = sameStorePrev > 0 ? ((sameStoreCurr - sameStorePrev) / sameStorePrev) * 100 : null

    const bestStore = comparableStores.length > 0 ? comparableStores[0] : null
    const worstStore = comparableStores.length > 1 ? comparableStores[comparableStores.length - 1] : null
    const allPositive = Boolean(worstStore && worstStore.percent !== null && worstStore.percent >= 0)

    const formatWholeUSD = (val: number, showPlus = false) => formatSignedUSD(val, { decimals: 0, showPlus })
    const formatPercent = (val: number) => `${val > 0 ? '+' : ''}${val.toFixed(2)}%`

    return (
        <div className="space-y-8">
            {/* 1. TARJETAS DE KPIs (en vista de 1 tienda / manager se ocultan MVP y Alerta comparativas) */}
            <div className={`grid grid-cols-1 ${isSingleStoreView ? 'max-w-lg' : 'md:grid-cols-3'} gap-4 sm:gap-5`}>
                {/* Growth Card */}
                <div className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-stone-900 border border-[#E7E2D8] dark:border-stone-800 border-t-4 border-t-[#B91C1C] shadow-xs">
                    <h3 className="text-[11px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400 mb-1.5">
                        {isSingleStoreView && comparison[0]
                            ? formatStoreName(comparison[0].name)
                            : t('sales.history_page.analysis.growth_card')}
                    </h3>
                    <div className="flex flex-wrap items-baseline gap-2">
                        <span className={`text-3xl sm:text-4xl font-extrabold font-mono tracking-tight ${globalDiff >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-[#B91C1C] dark:text-red-400'}`}>
                            {formatPercent(globalPercent)}
                        </span>
                        <span className={`text-sm font-bold font-mono ${globalDiff >= 0 ? 'text-emerald-700/80 dark:text-emerald-300/80' : 'text-[#B91C1C]/80 dark:text-red-300/80'}`}>
                            {formatWholeUSD(globalDiff, true)}
                        </span>
                    </div>
                    {!isSingleStoreView && sameStorePercent !== null && comparableStores.length !== comparison.length && (
                        <p className="text-xs font-semibold text-stone-600 dark:text-stone-300 mt-1.5">
                            {t('sales.history_page.same_store_growth')}: <span className={`font-mono ${sameStorePercent >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-[#B91C1C] dark:text-red-400'}`}>{formatPercent(sameStorePercent)}</span>
                        </p>
                    )}
                    <p className="text-xs text-stone-500 dark:text-stone-400 mt-2">{comparisonLabel}</p>
                </div>

                {!isSingleStoreView && (
                    <>
                        {/* MVP Store (Strictly Comparable Stores) */}
                        <div className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-stone-900 border border-[#E7E2D8] dark:border-stone-800 shadow-xs relative overflow-hidden">
                            <div className="absolute top-0 right-0 p-4 opacity-10">
                                <TrendingUp size={56} className="text-emerald-600" />
                            </div>
                            <h3 className="text-stone-500 dark:text-stone-400 font-semibold text-xs uppercase tracking-wider mb-1.5 flex items-center gap-2">
                                <span className="bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/50 px-2 py-0.5 rounded text-[10px] font-bold">{t('sales.history_page.analysis.mvp_card.badge')}</span>
                                {t('sales.history_page.analysis.mvp_card.label')}
                            </h3>
                            <div className="mt-2">
                                <span className="text-xl font-bold text-[#1C1917] dark:text-stone-100 block">{bestStore ? formatStoreName(bestStore.name) : '-'}</span>
                                <span className={`font-bold font-mono text-lg ${bestStore && (bestStore.percent ?? 0) >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-[#B91C1C] dark:text-red-400'}`}>
                                    {bestStore && bestStore.percent !== null ? formatPercent(bestStore.percent) : 'N/A'}
                                </span>
                                <p className="text-xs text-stone-500 dark:text-stone-400 font-normal mt-1">{comparisonLabel}</p>
                            </div>
                        </div>

                        {/* Alert Store (Adapts cleanly when all comparable stores are growing) */}
                        <div className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-stone-900 border border-[#E7E2D8] dark:border-stone-800 shadow-xs relative overflow-hidden">
                            <div className="absolute top-0 right-0 p-4 opacity-10">
                                <AlertCircle size={56} className={allPositive ? 'text-[#C98A1A]' : 'text-[#B91C1C]'} />
                            </div>
                            <h3 className="text-stone-500 dark:text-stone-400 font-semibold text-xs uppercase tracking-wider mb-1.5 flex items-center gap-2">
                                <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${allPositive
                                    ? 'bg-[#FDF6E7] dark:bg-amber-950/40 text-[#9A6708] dark:text-amber-300 border-[#EAD9B0] dark:border-amber-800/50'
                                    : 'bg-red-50 dark:bg-red-950/40 text-[#B91C1C] dark:text-red-300 border-red-200 dark:border-red-900/50'
                                    }`}>
                                    {t('sales.history_page.analysis.alert_card.badge')}
                                </span>
                                {allPositive ? t('sales.history_page.all_positive_growth') : t('sales.history_page.analysis.alert_card.label')}
                            </h3>
                            <div className="mt-2">
                                <span className="text-xl font-bold text-[#1C1917] dark:text-stone-100 block">{worstStore ? formatStoreName(worstStore.name) : '-'}</span>
                                <span className={`font-bold font-mono text-lg ${allPositive ? 'text-emerald-700 dark:text-emerald-400' : 'text-[#B91C1C] dark:text-red-400'}`}>
                                    {worstStore && worstStore.percent !== null ? formatPercent(worstStore.percent) : 'N/A'}
                                </span>
                                <p className="text-xs text-stone-500 dark:text-stone-400 font-normal mt-1">{comparisonLabel}</p>
                            </div>
                        </div>
                    </>
                )}
            </div>

            {/* 2. TABLA COMPARATIVA DETALLADA — Heritage 1992 */}
            <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 overflow-hidden shadow-xs">
                <div className="px-5 py-3.5 border-b border-[#E7E2D8] dark:border-stone-800 bg-[#FAF8F4] dark:bg-stone-950/60 flex flex-wrap justify-between items-center gap-2">
                    <h3 className="font-bold text-[#1C1917] dark:text-stone-100 text-sm sm:text-base">{t('sales.history_page.analysis.table_title')}</h3>
                    <span className="text-xs font-medium text-stone-500 dark:text-stone-400">{comparisonLabel}</span>
                </div>

                {/* DESKTOP TABLE */}
                <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-sm">
                        <thead className="bg-[#FAF8F4] dark:bg-stone-950/40 text-stone-500 dark:text-stone-400 uppercase text-[11px] font-bold tracking-wider border-b border-[#E7E2D8] dark:border-stone-800">
                            <tr>
                                <th className="px-5 py-3 text-left">{t('sales.history_page.analysis.columns.store')}</th>
                                <th className="px-5 py-3 text-right">{t('sales.history_page.analysis.columns.sales_prev')} {year - 1}</th>
                                <th className="px-5 py-3 text-right">{t('sales.history_page.analysis.columns.sales_curr')} {year}</th>
                                <th className="px-5 py-3 text-right">{t('sales.history_page.analysis.columns.diff')}</th>
                                <th className="px-5 py-3 text-right">{t('sales.history_page.analysis.columns.growth')}</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-[#F2EDE4] dark:divide-stone-800">
                            {comparison.map((item) => (
                                <tr key={item.key} className="hover:bg-[#FAF8F4] dark:hover:bg-stone-800/40 transition-colors">
                                    <td className="px-5 py-3 font-semibold text-[#1C1917] dark:text-stone-200">
                                        {formatStoreName(item.name)}
                                        {item.isNew && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-[#FDF6E7] text-[#9A6708] border border-[#EAD9B0] dark:bg-amber-950/30 dark:text-amber-300 dark:border-amber-800/50 font-bold">{t('sales.history_page.new_store')}</span>}
                                        {item.isClosed && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-[#F2EDE4] text-stone-600 dark:bg-stone-800 dark:text-stone-400 font-bold">{t('sales.history_page.closed_store')}</span>}
                                    </td>
                                    <td className="px-5 py-3 text-right text-stone-500 dark:text-stone-400 font-mono">{formatWholeUSD(item.prev)}</td>
                                    <td className="px-5 py-3 text-right font-bold text-[#1C1917] dark:text-stone-100 font-mono">{formatWholeUSD(item.curr)}</td>
                                    <td className={`px-5 py-3 text-right font-semibold font-mono ${item.diff >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-[#B91C1C] dark:text-red-400'}`}>
                                        {formatWholeUSD(item.diff, true)}
                                    </td>
                                    <td className="px-5 py-3 text-right">
                                        {item.isNew ? (
                                            <span className="px-2 py-1 rounded-lg font-bold text-xs bg-[#FDF6E7] dark:bg-amber-950/40 text-[#9A6708] dark:text-amber-300 border border-[#EAD9B0] dark:border-amber-800/50">
                                                {t('sales.history_page.new_badge')}
                                            </span>
                                        ) : (
                                            <span className={`px-2 py-1 rounded-lg font-bold font-mono text-xs border ${(item.percent ?? 0) >= 0
                                                ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/50'
                                                : 'bg-red-50 dark:bg-red-950/40 text-[#B91C1C] dark:text-red-300 border-red-200 dark:border-red-900/50'
                                                }`}>
                                                {item.percent !== null ? formatPercent(item.percent) : 'N/A'}
                                            </span>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>

                {/* MOBILE LIST (Includes $ Diff parity) */}
                <div className="md:hidden divide-y divide-[#F2EDE4] dark:divide-stone-800">
                    {comparison.map((item) => (
                        <div key={item.key} className="p-4 flex flex-col gap-2">
                            <div className="flex justify-between items-center gap-2">
                                <h4 className="font-bold text-[#1C1917] dark:text-stone-100 truncate">
                                    {formatStoreName(item.name)}
                                    {item.isNew && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-[#FDF6E7] text-[#9A6708] border border-[#EAD9B0] dark:bg-amber-950/30 dark:text-amber-300 dark:border-amber-800/50 font-bold">{t('sales.history_page.new_store')}</span>}
                                    {item.isClosed && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-[#F2EDE4] text-stone-600 dark:bg-stone-800 dark:text-stone-400 font-bold">{t('sales.history_page.closed_store')}</span>}
                                </h4>
                                {item.isNew ? (
                                    <span className="px-2 py-0.5 rounded-lg font-bold text-xs bg-[#FDF6E7] dark:bg-amber-950/40 text-[#9A6708] dark:text-amber-300 border border-[#EAD9B0] dark:border-amber-800/50 shrink-0">
                                        {t('sales.history_page.new_badge')}
                                    </span>
                                ) : (
                                    <span className={`px-2 py-0.5 rounded-lg font-bold font-mono text-xs border shrink-0 ${(item.percent ?? 0) >= 0
                                        ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/50'
                                        : 'bg-red-50 dark:bg-red-950/40 text-[#B91C1C] dark:text-red-300 border-red-200 dark:border-red-900/50'
                                        }`}>
                                        {item.percent !== null ? formatPercent(item.percent) : 'N/A'}
                                    </span>
                                )}
                            </div>
                            <div className="grid grid-cols-3 gap-2 text-xs">
                                <div className="text-stone-500 dark:text-stone-400">
                                    <span className="text-[10px] uppercase tracking-wider block opacity-75">{year - 1}</span>
                                    <span className="font-mono">{formatWholeUSD(item.prev)}</span>
                                </div>
                                <div className="text-center">
                                    <span className="text-[10px] uppercase tracking-wider block opacity-75 text-stone-500 dark:text-stone-400">{year}</span>
                                    <span className="font-bold text-[#1C1917] dark:text-stone-100 font-mono">{formatWholeUSD(item.curr)}</span>
                                </div>
                                <div className="text-right">
                                    <span className="text-[10px] uppercase tracking-wider block opacity-75 text-stone-500 dark:text-stone-400">{t('sales.history_page.analysis.columns.diff')}</span>
                                    <span className={`font-bold font-mono ${item.diff >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-[#B91C1C] dark:text-red-400'}`}>
                                        {formatWholeUSD(item.diff, true)}
                                    </span>
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    )
}

export default function HistoryPage() {
    return (
        <ProtectedRoute allowedRoles={['admin', 'supervisor', 'manager']}>
            <HistoryPageContent />
        </ProtectedRoute>
    )
}
