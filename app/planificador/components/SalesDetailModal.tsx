/**
 * @module app/planificador/components/SalesDetailModal
 * @description Modal showing hourly sales trend, projected pace, and labor curve for a specific store and date from the planner budget bar.
 * @businessRules
 * - Shows 23 hours from 7:00 AM to 5:00 AM of the next day.
 * - Projected hourly pace must be parsed ONCE per store to avoid multiplying projections across 24 hourly rows.
 * - Dynamically switches between 'today' (intraday pace tracking) and 'custom' for past/future dates.
 * @dataFlow
 * - Store ID + Date -> GET /api/ventas?storeIds=...&startDate=...&endDate=...&groupBy=hour -> SalesCharts.
 */
'use client'

import React, { useState, useEffect } from 'react'
import { X, RefreshCw, TrendingUp, Lock } from 'lucide-react'
import SalesCharts from '@/components/sales/SalesCharts'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { addCalendarDaysISO, getBusinessTodayISO } from '../lib/utils'

interface SalesDetailModalProps {
    isOpen: boolean
    onClose: () => void
    storeGuid: string
    date: string
    storeName?: string
    projectedValue?: string
    overrideMeta?: { manual: boolean; aiBaseSales: number; overriddenBy?: string }
}

export function SalesDetailModal({ isOpen, onClose, storeGuid, date, storeName, projectedValue, overrideMeta }: SalesDetailModalProps) {
    const [loading, setLoading] = useState(false)
    const [data, setData] = useState<any>(null)
    const { t, language } = useLanguage()

    const fetchData = async () => {
        if (!isOpen || !storeGuid || !date) return
        setLoading(true)
        try {
            const token = localStorage.getItem('teg_token')
            const query = new URLSearchParams({
                storeIds: storeGuid,
                startDate: date,
                endDate: date,
                groupBy: 'hour'
            })

            const res = await fetch(`/api/ventas?${query}`, {
                headers: {
                    'Authorization': `Bearer ${token}`
                }
            })
            const json = await res.json()

            if (json.data) {
                const processed = processData(json.data, date)
                setData(processed)
            }
        } catch (e) {
            console.error('Error fetching modal sales data:', e)
        } finally {
            setLoading(false)
        }
    }

    useEffect(() => {
        if (isOpen) {
            fetchData()
        }
    }, [isOpen, storeGuid, date, projectedValue])

    // Canonical processData aligning with app/ventas/page.tsx
    const processData = (rawRows: any[], referenceDate: string) => {
        if (!rawRows || rawRows.length === 0) return []

        // If multiple stores are in response, filter by the target store
        const rows = storeGuid && storeGuid !== 'all'
            ? rawRows.filter((r: any) =>
                r.storeId === storeGuid ||
                (storeName && r.storeName?.toLowerCase() === storeName.toLowerCase())
            )
            : rawRows

        const effectiveRows = rows.length > 0 ? rows : rawRows

        const nextDateStr = addCalendarDaysISO(referenceDate, 1)

        const trendMap = new Map<string, { amount: number, labor: number }>()
        const projMap = new Map<string, number>()

        // Standard Business Day Operating Hours: 7 AM to 5 AM (next day)
        const hoursOfInterest = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3, 4, 5]

        hoursOfInterest.forEach(h => {
            const isNextDay = h < 6
            const dateP = isNextDay ? nextDateStr : referenceDate
            const timeKey = `${dateP} ${h.toString().padStart(2, '0')}:00`
            trendMap.set(timeKey, { amount: 0, labor: 0 })
            projMap.set(timeKey, 0)
        })

        // 1. Distribute Net Sales per Hourly Row
        effectiveRows.forEach((row: any) => {
            const rowPeriod = row.periodStart || ''
            if (rowPeriod && trendMap.has(rowPeriod)) {
                const bucket = trendMap.get(rowPeriod)!
                bucket.amount += (Number(row.netSales) || 0)
            }
        })

        // 2. Distribute Hourly Labor via hourlyLabor map
        const storeHourlyLaborMaps = new Map<string, Record<number, number>>()
        effectiveRows.forEach((row: any) => {
            if (row.hourlyLabor && Object.keys(row.hourlyLabor).length > 0 && !storeHourlyLaborMaps.has(row.storeId)) {
                storeHourlyLaborMaps.set(row.storeId, row.hourlyLabor)
            }
        })

        effectiveRows.forEach((row: any) => {
            const rowPeriod = row.periodStart || ''
            if (rowPeriod && trendMap.has(rowPeriod)) {
                const bucket = trendMap.get(rowPeriod)!
                const hourlyLaborMap = storeHourlyLaborMaps.get(row.storeId)
                if (hourlyLaborMap) {
                    const hourStr = rowPeriod.split(' ')[1]?.split(':')[0]
                    const hour = parseInt(hourStr || '0', 10)
                    bucket.labor += (hourlyLaborMap[hour] || 0)
                } else {
                    bucket.labor += (Number(row.laborCost) || 0)
                }
            }
        })

        // 3. Process Projected Hourly Pace — ONLY ONCE per unique store (prevents multiplying 24x)
        const seenStoresForProj = new Set<string>()
        effectiveRows.forEach((row: any) => {
            if (row.projectedHourly && !seenStoresForProj.has(row.storeId)) {
                seenStoresForProj.add(row.storeId)
                Object.entries(row.projectedHourly).forEach(([h, amount]) => {
                    let hourInt = parseInt(h, 10)
                    let isNext = hourInt < 6
                    if (hourInt >= 24) {
                        hourInt -= 24
                        isNext = true
                    }
                    const dStr = isNext ? nextDateStr : referenceDate
                    const key = `${dStr} ${hourInt.toString().padStart(2, '0')}:00`
                    const currentVal = projMap.get(key) || 0
                    projMap.set(key, currentVal + (Number(amount) || 0))
                })
            }
        })

        const trendData = Array.from(trendMap.entries())
            .map(([time, val]) => ({
                time,
                amount: val.amount,
                laborCost: val.labor,
                laborPercentage: val.amount > 0 ? (val.labor / val.amount) * 100 : null,
                projected: projMap.get(time) || 0
            }))
            .sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime())

        return trendData
    }

    if (!isOpen) return null

    // Determine if date inspected is today in California business day (6:00 AM cutoff)
    const todayStr = getBusinessTodayISO()
    const isToday = date === todayStr
    const chartPeriod = isToday ? 'today' : 'custom'

    return (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[2px]">
            <div className="bg-white dark:bg-[#0F172A] w-full max-w-5xl rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col max-h-[90vh]">
                {/* Header */}
                <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center bg-white dark:bg-[#0F172A]">
                    <div className="flex items-center gap-3 min-w-0">
                        <div className="w-9 h-9 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-800/60 rounded-lg text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                            <TrendingUp size={18} />
                        </div>
                        <div className="min-w-0">
                            <h2 className="text-base font-semibold text-slate-900 dark:text-white leading-tight truncate">
                                {t('sales.charts.sales_trend')}
                            </h2>
                            <p className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2 mt-0.5 tabular-nums">
                                <span>{storeName || 'Tacos Gavilan'} • {date}</span>
                                {overrideMeta?.manual && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70">
                                        <Lock size={10} />
                                        <span>
                                            {t('planner.mobile.projection_manual_badge')}: ${Math.round(Number(projectedValue || 0)).toLocaleString('en-US')} (IA: ${Math.round(Number(overrideMeta.aiBaseSales || 0)).toLocaleString('en-US')})
                                        </span>
                                    </span>
                                )}
                            </p>
                        </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                        <button
                            type="button"
                            onClick={fetchData}
                            disabled={loading}
                            className="w-8 h-8 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors text-slate-500 cursor-pointer"
                            title={t('common.refresh') || 'Refresh'}
                        >
                            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
                        </button>
                        <button
                            type="button"
                            onClick={onClose}
                            className="w-8 h-8 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                        >
                            <X size={18} />
                        </button>
                    </div>
                </div>

                {/* Content */}
                <div className="p-5 overflow-y-auto flex-1">
                    {loading ? (
                        <div className="h-64 flex flex-col items-center justify-center gap-3 text-slate-500 text-xs">
                            <SurpriseLoader />
                            <p>{t('sales.loading_fetching')}</p>
                        </div>
                    ) : data && data.length > 0 ? (
                        <div>
                            <SalesCharts trendData={data} period={chartPeriod} />
                        </div>
                    ) : (
                        <div className="h-64 flex flex-col items-center justify-center text-slate-400 text-sm">
                            {language === 'en' ? 'No data available for this date.' : 'No hay datos disponibles para esta fecha.'}
                        </div>
                    )}
                </div>

                {/* Footer */}
                <div className="px-5 py-3 bg-slate-50 dark:bg-[#111827] border-t border-slate-200 dark:border-slate-800 text-center text-[11px] text-slate-400 font-medium">
                    {language === 'en' ? 'Sales vs. Projections Analysis • Tacos Gavilan' : 'Análisis de Ventas vs Proyecciones • Tacos Gavilan'}
                </div>
            </div>
        </div>
    )
}
