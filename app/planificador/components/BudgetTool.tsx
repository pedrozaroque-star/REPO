/**
 * @module app/planificador/components/BudgetTool
 * @description Elevated light-mode docked weekly and daily budget ledger for the schedule planner in Tacos Gavilan.
 * Displays hours, scheduled labor cost, actual Toast labor cost, sales projections (with static manual lock 🔒),
 * and labor cost percentage vs corporate targets.
 *
 * @businessRules
 * - Corporate labor cost target for Tacos Gavilan is strictly < 21.5%.
 * - Workday starts at 6:00 AM and ends at 5:59 AM next day (`America/Los_Angeles`).
 * - General Manager hours and wages are excluded from hourly employee labor budget calculations.
 * - Editing a day's projected sales persists immediately on blur/Enter as a static manual override (`🔒`),
 *   synchronized with `/ventas`, `/ventas/reportes`, and `SalesDetailModal` while preserving `aiBaseSales`.
 *
 * @dataFlow
 * Toast net sales + Intelligence v3.1 projections + `/api/projections/override` -> BudgetTool -> UI indicators & warnings
 *
 * @notes
 * - [2026-11-30] Refined to a bright, elevated cool-slate financial dock (`#F1F5F9` / `#F8FAFC` with crisp 2px cobalt top hairline
 *   and soft upward elevation shadow) so it stands out unmistakably from the pure-white schedule table while staying 100% light & airy.
 */

'use client'

import React, { useState, useMemo, useEffect, useRef } from 'react'
import { ChevronDown, RefreshCw, Brain, Lock, Loader2 } from 'lucide-react'
import { addCalendarDaysISO, formatDateISO, getBusinessTodayISO, laWallClockToDate, toast } from '../lib/utils'
import { useLanguage } from '@/lib/i18n'

export function BudgetTool({
    weekStart,
    shifts,
    weeklyStats,
    laborStats,
    projections,
    setProjections,
    projectionOverrides = {},
    savingProjectionDate = null,
    onSaveManualProjection,
    onUnlockManualProjection,
    actuals,
    storeId,
    onRefresh,
    onCalculateProjections,
    isExternalLoading,
    onShowSalesDetail,
    canEdit = true,
    scrollContainerRef,
    syncScrollFromRef,
    scrollbarGutterPx = 0,
}: any) {
    const { t, language } = useLanguage()
    const [isOpen, setIsOpen] = useState(true)
    const [isSyncing, setIsSyncing] = useState(false)
    const [editingDrafts, setEditingDrafts] = useState<Record<string, string>>({})
    const hasAutoSynced = useRef(false)

    // Keep BudgetTool scrollLeft aligned when re-expanding while the schedule table is scrolled horizontally
    useEffect(() => {
        if (!isOpen) return
        if (scrollContainerRef?.current && syncScrollFromRef?.current) {
            scrollContainerRef.current.scrollLeft = syncScrollFromRef.current.scrollLeft
        }
    }, [isOpen, scrollContainerRef, syncScrollFromRef])

    const handleSync = async () => {
        if (!onRefresh || isSyncing) return
        setIsSyncing(true)
        try {
            await onRefresh()
        } catch (e) {
            console.error(e)
        } finally {
            setIsSyncing(false)
        }
    }

    useEffect(() => {
        if (!storeId) return
        const businessToday = getBusinessTodayISO()
        const currentSales = actuals?.[businessToday]?.sales || 0
        if (!hasAutoSynced.current && currentSales === 0) {
            hasAutoSynced.current = true
            handleSync()
        }
    }, [storeId, actuals])

    const commitManualEdit = async (dateStr: string) => {
        if (!(dateStr in editingDrafts)) return
        const rawDraft = editingDrafts[dateStr]
        setEditingDrafts(prev => {
            const copy = { ...prev }
            delete copy[dateStr]
            return copy
        })

        const cleaned = rawDraft.replace(/[^0-9]/g, '')
        if (!cleaned) return

        const nextNum = Math.round(Number(cleaned))
        const currentNum = Math.round(Number(projections?.[dateStr] || 0))
        if (!Number.isFinite(nextNum) || nextNum === currentNum) return

        if (!onSaveManualProjection) {
            setProjections?.((p: any) => ({ ...p, [dateStr]: String(nextNum) }))
            return
        }

        const res = await onSaveManualProjection(dateStr, nextNum)
        if (res?.ok) {
            toast.success(
                t('planner.mobile.projection_locked_saved').replace('${amount}', `$${Number(res.totalSales ?? nextNum).toLocaleString('en-US')}`)
            )
        } else if (res?.errorCode === 'GUARDRAIL_EXCEEDED') {
            toast.error(
                t('planner.mobile.projection_guardrail_error')
                    .replace('${min}', `$${Number(res.minAllowed || 0).toLocaleString('en-US')}`)
                    .replace('${max}', `$${Number(res.maxAllowed || 0).toLocaleString('en-US')}`)
                    .replace('${base}', `$${Number(res.aiBaseSales || 0).toLocaleString('en-US')}`)
            )
        } else {
            toast.error(res?.message || t('planner.mobile.projection_save_error'))
        }
    }

    const handleUnlockDay = async (e: React.MouseEvent, dateStr: string) => {
        e.stopPropagation()
        if (!onUnlockManualProjection || savingProjectionDate === dateStr) return
        const res = await onUnlockManualProjection(dateStr)
        if (res?.ok) {
            toast.info(
                t('planner.mobile.projection_unlocked_restored').replace('${amount}', `$${Number(res.totalSales || 0).toLocaleString('en-US')}`)
            )
        } else {
            toast.error(res?.message || t('planner.mobile.projection_save_error'))
        }
    }

    const dailyData = useMemo(() => {
        const startISO = formatDateISO(weekStart)
        return Array.from({ length: 7 }, (_, i) => {
            const dateStr = addCalendarDaysISO(startISO, i)
            const date = laWallClockToDate(dateStr, 12, 0)
            const effectiveRaw = dateStr in editingDrafts ? editingDrafts[dateStr] : (projections[dateStr] || '0')
            const salesProj = parseFloat(effectiveRaw || '0') || 0
            const salesAct = actuals?.[dateStr]?.sales || 0
            const schedStats = laborStats[dateStr] || { cost: 0, hours: 0 }
            const actStats = actuals?.[dateStr]?.labor || { cost: 0, hours: 0 }
            const laborPctProj = salesProj > 0 ? (schedStats.cost / salesProj) * 100 : 0
            const laborPctAct = salesAct > 0 ? (actStats.cost / salesAct) * 100 : (salesProj > 0 ? (actStats.cost / salesProj) * 100 : 0)
            const isBurnRate = salesAct === 0 && salesProj > 0
            return {
                date,
                dateStr,
                salesProj,
                salesAct,
                costSched: schedStats.cost,
                costAct: actStats.cost,
                hoursSched: schedStats.hours,
                hoursAct: actStats.hours,
                laborPctProj,
                laborPctAct,
                isBurnRate
            }
        })
    }, [weekStart, projections, editingDrafts, laborStats, actuals])

    const hoursSched = dailyData.reduce((a, d) => a + d.hoursSched, 0)
    const hoursAct = dailyData.reduce((a, d) => a + d.hoursAct, 0)
    const costSched = dailyData.reduce((a, d) => a + d.costSched, 0)
    const costAct = dailyData.reduce((a, d) => a + d.costAct, 0)
    const salesProj = dailyData.reduce((a, d) => a + d.salesProj, 0)
    const salesAct = dailyData.reduce((a, d) => a + d.salesAct, 0)
    const laborPctProj = salesProj > 0 ? (costSched / salesProj) * 100 : 0
    const laborPctAct = salesAct > 0 ? (costAct / salesAct) * 100 : (salesProj > 0 ? (costAct / salesProj) * 100 : 0)
    const totals = { hoursSched, hoursAct, costSched, costAct, salesProj, salesAct, laborPctProj, laborPctAct }

    const fmtHrs = (n: number) => (n > 0 ? `${n.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}h` : '–')
    const fmtMoney = (n: number) => (n > 0 ? `$${Math.round(n).toLocaleString('en-US')}` : '–')
    const fmtPct = (n: number) => (n > 0 ? `${n.toFixed(1)}%` : '–')
    const getPctBadge = (val: number, isBurn = false) => {
        if (isBurn) return 'bg-amber-100/80 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-300/80 dark:border-amber-800/70'
        if (val > 21.5) return 'bg-rose-100/80 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border-rose-300/80 dark:border-rose-800/70'
        return 'bg-emerald-100/80 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-300/80 dark:border-emerald-800/70'
    }

    const isEn = language === 'en'
    const todayISO = getBusinessTodayISO()

    return (
        <section className="shrink-0 bg-[#F1F5F9] dark:bg-[#0F172A] text-slate-800 dark:text-slate-100 border-t-2 border-t-blue-600/85 dark:border-t-blue-500 z-30 shadow-[0_-10px_28px_-8px_rgba(15,23,42,0.16)] dark:shadow-[0_-10px_28px_-8px_rgba(0,0,0,0.55)]">
            {/* Compact Always-Visible Light Slate Dock Header (38px) */}
            <div className="h-[38px] px-3 bg-[#E2E8F0]/75 dark:bg-[#162033] border-b border-slate-300/80 dark:border-slate-800 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 shrink-0">
                    <button
                        type="button"
                        onClick={() => setIsOpen(!isOpen)}
                        className="h-6 px-2.5 inline-flex items-center gap-1.5 rounded-md bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-300/90 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
                    >
                        <ChevronDown
                            size={13}
                            className={`text-slate-500 dark:text-slate-300 transition-transform duration-200 ${isOpen ? '' : 'rotate-180'}`}
                        />
                        <span className="uppercase tracking-wider text-[11px] font-semibold">
                            {isEn ? 'Weekly Budget' : 'Presupuesto Semanal'}
                        </span>
                    </button>

                    <div className="h-3.5 w-px bg-slate-300 dark:bg-slate-700" />

                    <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); handleSync() }}
                        disabled={isSyncing || isExternalLoading}
                        title={isEn ? 'Refresh Actual Toast Sales' : 'Actualizar Ventas Reales (Toast)'}
                        className={`p-1 rounded bg-white/80 dark:bg-slate-800/80 border border-slate-300/70 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-700 transition-colors cursor-pointer ${
                            isSyncing || isExternalLoading ? 'text-blue-600 dark:text-blue-400' : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white'
                        }`}
                    >
                        <RefreshCw size={12} className={isSyncing ? 'animate-spin' : ''} />
                    </button>

                    <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); onCalculateProjections && onCalculateProjections() }}
                        disabled={isExternalLoading}
                        title={isEn ? 'Recalculate automatic projections (respects 🔒 locked days)' : 'Recalcular proyecciones automáticas (respeta días con candado 🔒)'}
                        className={`p-1 rounded bg-white/80 dark:bg-slate-800/80 border border-slate-300/70 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-700 transition-colors cursor-pointer ${
                            isExternalLoading ? 'text-blue-600 dark:text-blue-400' : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white'
                        }`}
                    >
                        <Brain size={12} className={isExternalLoading ? 'animate-pulse' : ''} />
                    </button>
                </div>

                {/* Collapsed KPI Summary + Clear Legend */}
                <div className="flex items-center gap-4 text-xs tabular-nums overflow-x-auto no-scrollbar">
                    {!isOpen && (
                        <>
                            <div className="hidden md:flex items-center gap-1.5 shrink-0">
                                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">{isEn ? 'Hours' : 'Horas'}:</span>
                                <span className="font-semibold text-blue-700 dark:text-blue-400">{fmtHrs(totals.hoursSched)}</span>
                                <span className="text-slate-400">/</span>
                                <span className={`font-semibold ${totals.hoursAct > totals.hoursSched ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                                    {fmtHrs(totals.hoursAct)}
                                </span>
                            </div>

                            <div className="hidden lg:flex items-center gap-1.5 shrink-0">
                                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Labor:</span>
                                <span className="font-semibold text-blue-700 dark:text-blue-400">{fmtMoney(totals.costSched)}</span>
                                <span className="text-slate-400">/</span>
                                <span className={`font-semibold ${totals.costAct > totals.costSched ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                                    {fmtMoney(totals.costAct)}
                                </span>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">{isEn ? 'Sales' : 'Ventas'}:</span>
                                <span className="font-semibold text-blue-700 dark:text-blue-400">{fmtMoney(totals.salesProj)}</span>
                                <span className="text-slate-400">/</span>
                                <span className={`font-semibold ${totals.salesAct < totals.salesProj ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                                    {fmtMoney(totals.salesAct)}
                                </span>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Labor %:</span>
                                <span className={`font-semibold ${totals.laborPctProj > 21.5 ? 'text-rose-600 dark:text-rose-400' : 'text-blue-700 dark:text-blue-400'}`}>
                                    {fmtPct(totals.laborPctProj)}
                                </span>
                                {totals.laborPctAct > 0 && (
                                    <span className={`px-1.5 py-0.5 rounded border text-[11px] font-semibold leading-none ${getPctBadge(totals.laborPctAct)}`}>
                                        {totals.laborPctAct.toFixed(1)}%
                                    </span>
                                )}
                            </div>
                        </>
                    )}

                    {/* Legend */}
                    <div className={`flex items-center gap-3.5 text-[11px] font-medium text-slate-600 dark:text-slate-300 shrink-0 select-none ${!isOpen ? 'pl-3 ml-1 border-l border-slate-300 dark:border-slate-700' : ''}`}>
                        <span className="inline-flex items-center gap-1.5">
                            <span className="w-2 h-2 rounded-full bg-blue-600 dark:bg-blue-400" />
                            {isEn ? 'Scheduled / Projected' : 'Programado / Proyectado'}
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                            <span className="w-2 h-2 rounded-full bg-emerald-600 dark:bg-emerald-400" />
                            {isEn ? 'Actual (Toast)' : 'Real (Toast)'}
                        </span>
                    </div>
                </div>
            </div>

            {/* Expandable Pixel-Aligned Cool-Slate Financial Ledger (matches table 252px + 7 equal cols + scrollbar gutter) */}
            {isOpen && (
                <div style={scrollbarGutterPx > 0 ? { paddingRight: scrollbarGutterPx } : undefined}>
                    <div ref={scrollContainerRef} className="overflow-x-hidden">
                        <div className="grid grid-cols-[252px_repeat(7,minmax(0,1fr))] min-w-[1160px] text-xs tabular-nums">
                        {/* Left Labels & Weekly Totals Column (Distinct soft-slate tint) */}
                        <div className="bg-[#E8EEF5] dark:bg-[#111A2E] flex flex-col border-r-2 border-slate-300/90 dark:border-slate-700 sticky left-0 z-20 shadow-[2px_0_8px_-4px_rgba(15,23,42,0.1)]">
                            <div className="h-[34px] flex items-center justify-between px-3 border-b border-slate-300/60 dark:border-slate-800">
                                <span className="font-semibold text-slate-600 dark:text-slate-300 text-[11px] uppercase tracking-wider">
                                    {isEn ? 'Hours' : 'Horas'}
                                </span>
                                <div className="flex items-center gap-2 text-xs">
                                    <span className="text-blue-700 dark:text-blue-400 font-semibold">{fmtHrs(totals.hoursSched)}</span>
                                    <span className={`font-semibold ${totals.hoursAct > totals.hoursSched ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                                        {fmtHrs(totals.hoursAct)}
                                    </span>
                                </div>
                            </div>

                            <div className="h-[34px] flex items-center justify-between px-3 border-b border-slate-300/60 dark:border-slate-800 bg-[#F1F5F9]/80 dark:bg-slate-900/50">
                                <span className="font-semibold text-slate-600 dark:text-slate-300 text-[11px] uppercase tracking-wider">
                                    Labor $
                                </span>
                                <div className="flex items-center gap-2 text-xs">
                                    <span className="text-blue-700 dark:text-blue-400 font-semibold">{fmtMoney(totals.costSched)}</span>
                                    <span className={`font-semibold ${totals.costAct > totals.costSched ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                                        {fmtMoney(totals.costAct)}
                                    </span>
                                </div>
                            </div>

                            <div className="h-[34px] flex items-center justify-between px-3 border-b border-slate-300/60 dark:border-slate-800">
                                <span className="font-semibold text-slate-600 dark:text-slate-300 text-[11px] uppercase tracking-wider">
                                    {isEn ? 'Sales' : 'Ventas'}
                                </span>
                                <div className="flex items-center gap-2 text-xs">
                                    <span className="text-blue-700 dark:text-blue-400 font-semibold">{fmtMoney(totals.salesProj)}</span>
                                    <span className={`font-semibold ${totals.salesAct < totals.salesProj ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                                        {fmtMoney(totals.salesAct)}
                                    </span>
                                </div>
                            </div>

                            <div className="h-[34px] flex items-center justify-between px-3 bg-[#E2E8F0]/70 dark:bg-slate-900/80">
                                <span className="font-bold text-slate-700 dark:text-slate-200 text-[11px] uppercase tracking-wider">
                                    Labor %
                                </span>
                                <div className="flex items-center gap-1.5 text-xs">
                                    <span className={`font-bold ${totals.laborPctProj > 21.5 ? 'text-rose-600 dark:text-rose-400' : 'text-blue-700 dark:text-blue-400'}`}>
                                        {fmtPct(totals.laborPctProj)}
                                    </span>
                                    <span className={`px-1.5 py-px rounded border text-[11px] font-bold leading-tight ${getPctBadge(totals.laborPctAct)}`}>
                                        {fmtPct(totals.laborPctAct)}
                                    </span>
                                </div>
                            </div>
                        </div>

                        {/* 7 Daily Columns */}
                        {dailyData.map((day, idx) => {
                            const isToday = day.dateStr === todayISO
                            const overrideMeta = projectionOverrides?.[day.dateStr]
                            const isManualLocked = Boolean(overrideMeta?.manual)
                            const isSavingThisDay = savingProjectionDate === day.dateStr
                            const isEditingThisDay = day.dateStr in editingDrafts
                            const displayValue = isEditingThisDay
                                ? editingDrafts[day.dateStr]
                                : (projections[day.dateStr] !== undefined && projections[day.dateStr] !== ''
                                    ? Math.round(Number(projections[day.dateStr])).toLocaleString('en-US')
                                    : '')

                            const lockTip = isManualLocked
                                ? t('planner.mobile.projection_locked_tip').replace('${base}', `$${Math.round(Number(overrideMeta?.aiBaseSales || 0)).toLocaleString('en-US')}`)
                                : t('planner.mobile.projection_edit_prompt')

                            return (
                                <div
                                    key={day.dateStr}
                                    title={isEn ? 'View Hourly Sales Detail' : 'Ver Detalle de Ventas por Hora'}
                                    onClick={() => onShowSalesDetail && onShowSalesDetail(day.dateStr)}
                                    className={`flex flex-col border-r hover:bg-blue-50/90 dark:hover:bg-blue-950/40 transition-colors cursor-pointer group ${
                                        isToday
                                            ? 'bg-blue-50/85 dark:bg-blue-950/35 border-r-blue-200/90 dark:border-r-blue-800/70 shadow-[inset_1px_0_0_rgba(37,99,235,0.22),inset_-1px_0_0_rgba(37,99,235,0.22)]'
                                            : idx >= 5
                                                ? 'bg-[#E9EFF6]/60 dark:bg-slate-900/60 border-slate-300/70 dark:border-slate-800'
                                                : 'bg-[#F4F7FA] dark:bg-[#0F172A] border-slate-300/70 dark:border-slate-800'
                                    }`}
                                >
                                    {/* Hours */}
                                    <div className={`h-[34px] border-b grid grid-cols-2 items-center px-2 gap-2 ${
                                        isToday
                                            ? 'border-blue-200/70 dark:border-blue-900/60'
                                            : 'border-slate-200/90 dark:border-slate-800/80'
                                    }`}>
                                        <span className="text-blue-700 dark:text-blue-400 font-semibold text-right">
                                            {day.hoursSched > 0 ? day.hoursSched.toFixed(1) : '–'}
                                        </span>
                                        <span className={`font-semibold text-left ${day.hoursAct > 0 ? (day.hoursAct > day.hoursSched ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400') : 'text-slate-400 dark:text-slate-600'}`}>
                                            {day.hoursAct > 0 ? day.hoursAct.toFixed(1) : '–'}
                                        </span>
                                    </div>

                                    {/* Labor $ */}
                                    <div className={`h-[34px] border-b grid grid-cols-2 items-center px-2 gap-2 ${
                                        isToday
                                            ? 'bg-blue-100/35 dark:bg-blue-950/45 border-blue-200/70 dark:border-blue-900/60'
                                            : 'bg-white/65 dark:bg-slate-900/40 border-slate-200/90 dark:border-slate-800/80'
                                    }`}>
                                        <span className="text-blue-700 dark:text-blue-400 font-semibold text-right">
                                            {fmtMoney(day.costSched)}
                                        </span>
                                        <span className={`font-semibold text-left ${day.costAct > 0 ? (day.costAct > day.costSched ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400') : 'text-slate-400 dark:text-slate-600'}`}>
                                            {fmtMoney(day.costAct)}
                                        </span>
                                    </div>

                                    {/* Sales (Crisp white editable projection input 🔒 + Actual) */}
                                    <div className={`h-[34px] border-b grid grid-cols-2 items-center px-1.5 gap-1.5 ${
                                        isToday
                                            ? 'border-blue-200/70 dark:border-blue-900/60'
                                            : 'border-slate-200/90 dark:border-slate-800/80'
                                    }`}>
                                        <div
                                            onClick={(e) => e.stopPropagation()}
                                            className={`flex items-center justify-end gap-0.5 h-6 rounded px-1.5 transition-colors border shadow-2xs ${
                                                isManualLocked
                                                    ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-700/70'
                                                    : 'bg-white dark:bg-slate-800/80 border-slate-300/80 dark:border-slate-700 hover:border-blue-400 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/15'
                                            }`}
                                            title={lockTip}
                                        >
                                            {isSavingThisDay ? (
                                                <Loader2 size={10} className="animate-spin text-blue-500 shrink-0" />
                                            ) : isManualLocked && canEdit ? (
                                                <button
                                                    type="button"
                                                    onClick={(e) => handleUnlockDay(e, day.dateStr)}
                                                    title={lockTip}
                                                    className="p-0.5 rounded text-amber-600 hover:text-amber-800 hover:bg-amber-200/60 dark:text-amber-400 dark:hover:bg-amber-900/50 transition-colors shrink-0 cursor-pointer"
                                                >
                                                    <Lock size={10} />
                                                </button>
                                            ) : isManualLocked ? (
                                                <Lock size={10} className="text-amber-600 dark:text-amber-400 shrink-0" />
                                            ) : null}

                                            <input
                                                disabled={!canEdit || isSavingThisDay}
                                                className={`h-full bg-transparent text-right outline-none w-full min-w-0 text-xs font-semibold tabular-nums ${
                                                    isManualLocked
                                                        ? 'text-amber-800 dark:text-amber-300 focus:text-amber-950'
                                                        : 'text-blue-700 dark:text-blue-300 focus:text-slate-900 dark:focus:text-white'
                                                }`}
                                                placeholder="–"
                                                value={displayValue}
                                                onFocus={() => {
                                                    const raw = projections[day.dateStr] ? String(Math.round(Number(projections[day.dateStr]))) : ''
                                                    setEditingDrafts(prev => ({ ...prev, [day.dateStr]: raw }))
                                                }}
                                                onChange={e => {
                                                    const val = e.target.value.replace(/[^0-9]/g, '')
                                                    setEditingDrafts(prev => ({ ...prev, [day.dateStr]: val }))
                                                }}
                                                onBlur={() => commitManualEdit(day.dateStr)}
                                                onKeyDown={e => {
                                                    if (e.key === 'Enter') {
                                                        e.preventDefault()
                                                        ;(e.currentTarget as HTMLInputElement).blur()
                                                    } else if (e.key === 'Escape') {
                                                        setEditingDrafts(prev => {
                                                            const copy = { ...prev }
                                                            delete copy[day.dateStr]
                                                            return copy
                                                        })
                                                        ;(e.currentTarget as HTMLInputElement).blur()
                                                    }
                                                }}
                                            />
                                        </div>

                                        <span className={`font-semibold text-left truncate ${day.salesAct > 0 ? (day.salesAct < day.salesProj ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400') : 'text-slate-400 dark:text-slate-600'}`}>
                                            {day.salesAct > 0 ? fmtMoney(day.salesAct) : '–'}
                                        </span>
                                    </div>

                                    {/* Labor % (Emphasized bottom-line row) */}
                                    <div className={`h-[34px] grid grid-cols-2 items-center px-2 gap-2 ${
                                        isToday
                                            ? 'bg-blue-100/55 dark:bg-blue-950/60'
                                            : 'bg-[#E8EEF5]/75 dark:bg-slate-900/75'
                                    }`}>
                                        <span className={`text-right font-bold ${day.laborPctProj > 21.5 ? 'text-rose-600 dark:text-rose-400' : 'text-blue-700 dark:text-blue-400'}`}>
                                            {fmtPct(day.laborPctProj)}
                                        </span>
                                        <div className="text-left">
                                            {day.laborPctAct > 0 ? (
                                                <span className={`inline-block px-1.5 py-px rounded border text-[11px] font-bold leading-tight ${getPctBadge(day.laborPctAct, day.isBurnRate)}`}>
                                                    {day.laborPctAct.toFixed(1)}%
                                                </span>
                                            ) : (
                                                <span className="text-slate-400 dark:text-slate-600">–</span>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            )
                        })}
                        </div>
                    </div>
                </div>
            )}
        </section>
    )
}
