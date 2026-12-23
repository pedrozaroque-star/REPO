/**
 * @module components/sales/DateRangeFilter
 * @description Date Range and Presets Picker for the Sales Dashboard, supporting full-screen mobile view, dual-month desktop calendar, and preset shortcuts.
 * @businessRules
 * - 6:00 AM rule in `America/Los_Angeles` (`getBusinessDateLA`): shifts "Today" to the previous calendar day when Pacific hour is before 6:00 AM, immune to user browser timezone.
 * - Supports presets: Today, Yesterday, This Week, Last Week, Last 7 Days, This Month, Last Month, Quarter, Custom.
 * - Dynamic bilingual locale formatting (ES/EN) for day headers and months.
 * @dataFlow
 * - Props (period, startDate, endDate, onChange) -> Local State / Date Picker -> onChange(period, startStr, endStr).
 * @notes
 * - [2026-12-03] Añadida prop opcional `fullWidth` (`w-full justify-between` en todos los breakpoints) y elevado el umbral del popover dual-month desktop de `md:flex` a `hidden lg:flex z-[60]` (y portal móvil fullscreen a `lg:hidden z-[90]`) para que tablets `768px–1023px` usen la hoja limpia en lugar de un popover de `632px` recortado.
 * - [2026-12-02] Formato estricto de fechas de EE. UU. (`MM/DD/YYYY`, ej. `12/01/2026`) tanto en el botón disparador como en los campos de fecha inicio/fin (móvil y escritorio), reemplazando `<input type="date">` para evitar el formato `DD/MM/YYYY` que impone Chrome/Windows en español.
 * - [2026-12-02] Soporte opcional `maxDate` (bloquea días posteriores y ajusta presets/aplicar al límite cerrado, ej. ayer en TVF), `fullWidthMobile` (botón adaptable con truncado seguro en 360px+), grid responsivo en fechas móviles y `max-w-[calc(100vw-1.5rem)]` en popover desktop para evitar recortes en tablets `md`.
 * - [2026-11-23] FIX CRÍTICO: (1) Regla de las 6:00 AM calculada estrictamente en `America/Los_Angeles` normalizada a medianoche local (`00:00:00`) para que `isWithinInterval` y todos los presets sean inmunes al timezone del navegador; (2) El botón principal lee las props aplicadas `startDate`/`endDate` y Cancelar/Cerrar revierte `tempStart`/`tempEnd`; (3) Validación estricta en `parseDate` previniendo crash de `date-fns`; (4) Vista dual desktop muestra mes anterior + mes actual y `viewDate` sincroniza al abrir; (5) `type="button"` en todos los botones.
 */
'use client'

import React, { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
    format,
    addMonths,
    subMonths,
    startOfMonth,
    endOfMonth,
    startOfWeek,
    endOfWeek,
    eachDayOfInterval,
    isSameMonth,
    isSameDay,
    isWithinInterval,
    subDays,
    addDays,
    subWeeks,
} from 'date-fns'
import { es, enUS } from 'date-fns/locale'
import { Calendar as CalendarIcon, ChevronLeft, ChevronRight, ChevronDown } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { getBusinessDateLA, isValidIsoDate, validateDateRangeWithinMaxDays } from '@/lib/inventory/food-cost-sales-resolver'
import { formatDateObjToUs, formatUsDateTypingMask, parseUsDateToLocalDate } from '@/lib/us-date-format'

export type Period = 'today' | 'yesterday' | 'week' | 'last_week' | 'last_7' | 'month' | 'last_month' | 'quarter' | 'custom'

interface DateRangeFilterProps {
    period: string
    startDate: string
    endDate: string
    onChange: (period: Period | string, start: string, end: string) => void
    className?: string
    align?: 'left' | 'right'
    /** Optional inclusive day cap (e.g. 35 for all-stores Food Cost) to prevent heavy multi-month scans. */
    maxDays?: number
    /** Optional inclusive upper bound ISO date (YYYY-MM-DD), e.g. yesterday for closed-day reports like TVF. */
    maxDate?: string
    /** Optional list of preset IDs to hide (e.g. ['quarter'] when maxDays < 90). */
    hiddenPresets?: Period[]
    /** Optional full-width trigger button on mobile viewports. */
    fullWidthMobile?: boolean
    /** Optional full-width trigger button across ALL viewports. */
    fullWidth?: boolean
    /** Optional visual variant ('heritage' applies warm Tacos Gavilan 1992 styling for /ventas). */
    variant?: 'default' | 'heritage'
}

const parseDateSafe = (str: string): Date | null => {
    if (!isValidIsoDate(str)) return null
    const [y, m, d] = str.split('-').map(Number)
    const dt = new Date(y, m - 1, d, 0, 0, 0, 0)
    return Number.isNaN(dt.getTime()) ? null : dt
}

const formatDateISO = (d: Date): string => {
    const year = d.getFullYear()
    const month = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

const getBusinessTodayDate = (): Date => {
    const bizIso = getBusinessDateLA()
    return parseDateSafe(bizIso) || new Date()
}

export default function DateRangeFilter({
    period,
    startDate,
    endDate,
    onChange,
    className,
    align = 'right',
    maxDays,
    maxDate,
    hiddenPresets,
    fullWidthMobile = false,
    fullWidth = false,
    variant = 'default',
}: DateRangeFilterProps) {
    const isHeritage = variant === 'heritage'
    const { t, language } = useLanguage()
    const localeObj = language === 'es' ? es : enUS
    const maxDateObj = maxDate ? parseDateSafe(maxDate) : null
    const [isOpen, setIsOpen] = useState(false)
    const [viewDate, setViewDate] = useState<Date>(() => parseDateSafe(endDate) || parseDateSafe(startDate) || maxDateObj || getBusinessTodayDate())
    const [tempStart, setTempStart] = useState<Date | null>(() => parseDateSafe(startDate))
    const [tempEnd, setTempEnd] = useState<Date | null>(() => parseDateSafe(endDate))
    const [startInputText, setStartInputText] = useState<string>(() => formatDateObjToUs(parseDateSafe(startDate)))
    const [endInputText, setEndInputText] = useState<string>(() => formatDateObjToUs(parseDateSafe(endDate)))
    const [hoverDate, setHoverDate] = useState<Date | null>(null)
    const [rangeError, setRangeError] = useState<string | null>(null)
    const containerRef = useRef<HTMLDivElement>(null)

    const hiddenPresetSet = new Set<string>(hiddenPresets || [])

    const resetTempFromProps = () => {
        const ps = parseDateSafe(startDate)
        const pe = parseDateSafe(endDate)
        setTempStart(ps)
        setTempEnd(pe)
        setStartInputText(formatDateObjToUs(ps))
        setEndInputText(formatDateObjToUs(pe))
        setHoverDate(null)
        setRangeError(null)
    }

    const clampToMaxDate = (dt: Date): Date => {
        if (maxDateObj && dt.getTime() > maxDateObj.getTime()) return maxDateObj
        return dt
    }

    const handleUsDateInputChange = (which: 'start' | 'end', rawVal: string) => {
        const masked = formatUsDateTypingMask(rawVal)
        setRangeError(null)
        if (which === 'start') setStartInputText(masked)
        else setEndInputText(masked)

        if (masked.length === 10) {
            const parsed = parseUsDateToLocalDate(masked)
            if (parsed) {
                const clamped = clampToMaxDate(parsed)
                if (which === 'start') {
                    setTempStart(clamped)
                    setStartInputText(formatDateObjToUs(clamped))
                } else {
                    setTempEnd(clamped)
                    setEndInputText(formatDateObjToUs(clamped))
                }
                setViewDate(clamped)
            }
        }
    }

    const handleUsDateInputBlur = (which: 'start' | 'end') => {
        const currentText = which === 'start' ? startInputText : endInputText
        const fallbackDate = which === 'start' ? tempStart : tempEnd
        const parsed = parseUsDateToLocalDate(currentText)
        if (parsed) {
            const clamped = clampToMaxDate(parsed)
            if (which === 'start') {
                setTempStart(clamped)
                setStartInputText(formatDateObjToUs(clamped))
            } else {
                setTempEnd(clamped)
                setEndInputText(formatDateObjToUs(clamped))
            }
            setViewDate(clamped)
        } else {
            const reverted = formatDateObjToUs(fallbackDate)
            if (which === 'start') setStartInputText(reverted)
            else setEndInputText(reverted)
        }
    }

    const closeDropdown = () => {
        resetTempFromProps()
        setIsOpen(false)
    }

    const toggleDropdown = () => {
        if (isOpen) {
            closeDropdown()
        } else {
            resetTempFromProps()
            setViewDate(parseDateSafe(endDate) || parseDateSafe(startDate) || maxDateObj || getBusinessTodayDate())
            setIsOpen(true)
        }
    }

    // Sync external props into internal temp state whenever props change
    useEffect(() => {
        const ps = parseDateSafe(startDate)
        const pe = parseDateSafe(endDate)
        setTempStart(ps)
        setTempEnd(pe)
        setStartInputText(formatDateObjToUs(ps))
        setEndInputText(formatDateObjToUs(pe))
    }, [startDate, endDate])

    // Sync calendar clicks into US text inputs
    useEffect(() => {
        setStartInputText(formatDateObjToUs(tempStart))
    }, [tempStart])

    useEffect(() => {
        setEndInputText(formatDateObjToUs(tempEnd))
    }, [tempEnd])

    useEffect(() => {
        function handleClickOutside(event: MouseEvent) {
            const target = event.target as HTMLElement
            if (target.closest?.('[data-date-filter-portal]')) return
            if (containerRef.current && !containerRef.current.contains(target)) {
                setTempStart(parseDateSafe(startDate))
                setTempEnd(parseDateSafe(endDate))
                setHoverDate(null)
                setIsOpen(false)
            }
        }
        document.addEventListener('mousedown', handleClickOutside)
        return () => {
            document.removeEventListener('mousedown', handleClickOutside)
        }
    }, [startDate, endDate])

    const handlePreset = (p: Period) => {
        // Business Day in America/Los_Angeles (6:00 AM Rule), normalized to 00:00:00 local midnight
        const today = getBusinessTodayDate()
        const anchorEnd = maxDateObj && maxDateObj.getTime() < today.getTime() ? maxDateObj : today

        let s = anchorEnd
        let e = anchorEnd

        if (p === 'today') {
            s = today
            e = today
        } else if (p === 'yesterday') {
            s = subDays(today, 1)
            e = subDays(today, 1)
        } else if (p === 'week') {
            s = startOfWeek(anchorEnd, { weekStartsOn: 1 })
            e = anchorEnd
        } else if (p === 'last_week') {
            const lastWeek = subWeeks(today, 1)
            s = startOfWeek(lastWeek, { weekStartsOn: 1 })
            e = endOfWeek(lastWeek, { weekStartsOn: 1 })
        } else if (p === 'last_7') {
            s = subDays(anchorEnd, 6)
            e = anchorEnd
        } else if (p === 'month') {
            s = startOfMonth(anchorEnd)
            e = anchorEnd
        } else if (p === 'last_month') {
            const lastMonth = subMonths(today, 1)
            s = startOfMonth(lastMonth)
            e = endOfMonth(lastMonth)
        } else if (p === 'quarter') {
            const currentMonth = anchorEnd.getMonth()
            const startMonth = Math.floor(currentMonth / 3) * 3
            s = new Date(anchorEnd.getFullYear(), startMonth, 1, 0, 0, 0, 0)
            e = anchorEnd
        }

        if (maxDateObj && e.getTime() > maxDateObj.getTime()) {
            e = maxDateObj
        }
        if (s.getTime() > e.getTime()) {
            s = e
        }

        const sIso = formatDateISO(s)
        const eIso = formatDateISO(e)
        if (maxDays && maxDays > 0) {
            const check = validateDateRangeWithinMaxDays(sIso, eIso, maxDays)
            if (!check.ok) {
                setRangeError(t('food_cost.max_range_exceeded', { max: maxDays }))
                return
            }
        }
        setRangeError(null)
        setTempStart(s)
        setTempEnd(e)
        setViewDate(e)
        onChange(p, sIso, eIso)
        setIsOpen(false)
    }

    const handleApply = () => {
        const effectiveStart = parseUsDateToLocalDate(startInputText) || tempStart
        const effectiveEnd = parseUsDateToLocalDate(endInputText) || tempEnd || effectiveStart
        if (effectiveStart) {
            const finalEnd = effectiveEnd || effectiveStart
            let [s, e] = isBefore(finalEnd, effectiveStart) ? [finalEnd, effectiveStart] : [effectiveStart, finalEnd]
            if (maxDateObj && e.getTime() > maxDateObj.getTime()) {
                e = maxDateObj
            }
            if (maxDateObj && s.getTime() > maxDateObj.getTime()) {
                s = maxDateObj
            }
            const sIso = formatDateISO(s)
            const eIso = formatDateISO(e)
            if (maxDays && maxDays > 0) {
                const check = validateDateRangeWithinMaxDays(sIso, eIso, maxDays)
                if (!check.ok) {
                    setRangeError(t('food_cost.max_range_exceeded', { max: maxDays }))
                    return
                }
            }
            setRangeError(null)
            onChange('custom', sIso, eIso)
            setIsOpen(false)
        }
    }

    const handleDateClick = (day: Date) => {
        if (maxDateObj && day.getTime() > maxDateObj.getTime()) return
        setRangeError(null)
        if (!tempStart || (tempStart && tempEnd)) {
            setTempStart(day)
            setTempEnd(null)
        } else if (tempStart && !tempEnd) {
            if (isBefore(day, tempStart)) {
                setTempStart(day)
                setTempEnd(null)
            } else {
                setTempEnd(day)
            }
        }
    }

    function isBefore(date1: Date, date2: Date) {
        return date1.getTime() < date2.getTime()
    }

    // Days of week array localized
    const weekDays = Array.from({ length: 7 }).map((_, i) => {
        const d = addDays(startOfWeek(new Date(2026, 0, 4), { weekStartsOn: 0 }), i)
        return format(d, 'cccccc', { locale: localeObj })
    })

    const renderMonth = (monthDate: Date) => {
        const monthStart = startOfMonth(monthDate)
        const monthEnd = endOfMonth(monthStart)
        const startDateGrid = startOfWeek(monthStart, { weekStartsOn: 0 })
        const endDateGrid = endOfWeek(monthEnd, { weekStartsOn: 0 })

        const days = eachDayOfInterval({ start: startDateGrid, end: endDateGrid })

        return (
            <div className="grid grid-cols-7 gap-1">
                {days.map((day, idx) => {
                    const isCurrentMonth = isSameMonth(day, monthDate)
                    const isAfterMax = Boolean(maxDateObj && day.getTime() > maxDateObj.getTime())
                    const isStart = tempStart && isSameDay(day, tempStart)
                    const isEnd = tempEnd && isSameDay(day, tempEnd)
                    const [rangeS, rangeE] = tempStart && tempEnd
                        ? (isBefore(tempEnd, tempStart) ? [tempEnd, tempStart] : [tempStart, tempEnd])
                        : [null, null]
                    const isInRange = rangeS && rangeE && isWithinInterval(day, { start: rangeS, end: rangeE })
                    const isHovered = !isAfterMax && tempStart && !tempEnd && hoverDate && isWithinInterval(day, {
                        start: tempStart < hoverDate ? tempStart : hoverDate,
                        end: tempStart < hoverDate ? hoverDate : tempStart
                    })

                    return (
                        <button
                            key={idx}
                            type="button"
                            disabled={!isCurrentMonth || isAfterMax}
                            onClick={() => handleDateClick(day)}
                            onMouseEnter={() => { if (!isAfterMax) setHoverDate(day) }}
                            className={`h-9 w-full rounded-md text-xs font-semibold flex items-center justify-center transition-all ${!isCurrentMonth || isAfterMax ? 'opacity-25 text-slate-400 pointer-events-none' : 'cursor-pointer'
                                } ${isStart || isEnd
                                    ? (isHeritage ? 'bg-[#B91C1C] text-white font-bold z-10 shadow-sm' : 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 font-bold z-10 shadow-sm')
                                    : isInRange || isHovered
                                        ? (isHeritage ? 'bg-[#FDF6E7] dark:bg-amber-950/30 text-[#1C1917] dark:text-stone-100 rounded-none' : 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white rounded-none')
                                        : (isHeritage ? 'hover:bg-[#F2EDE4] dark:hover:bg-stone-800 text-[#1C1917] dark:text-stone-300' : 'hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300')
                                }`}
                        >
                            {format(day, 'd')}
                        </button>
                    )
                })}
            </div>
        )
    }

    // Header label reads APPLIED props (startDate/endDate), strictly in US format MM/DD/YYYY
    const getButtonLabel = () => {
        const appliedStart = parseDateSafe(startDate)
        const appliedEnd = parseDateSafe(endDate)
        if (!appliedStart || !appliedEnd) return t('sales.select_dates')

        const startStr = formatDateObjToUs(appliedStart)
        const endStr = formatDateObjToUs(appliedEnd)
        const isSingleDay = isSameDay(appliedStart, appliedEnd)

        const periodLabels: Record<string, string> = {
            today: t('sales.today'),
            yesterday: t('sales.yesterday'),
            week: t('sales.this_week'),
            last_week: t('sales.last_week'),
            last_7: t('sales.last_7'),
            month: t('sales.current_month'),
            last_month: t('sales.last_month'),
            quarter: t('sales.quarter'),
        }

        const pLabel = periodLabels[period] || t('sales.custom_date')
        return (
            <div className="flex flex-col items-start leading-tight min-w-0 text-left">
                <span className="font-semibold text-xs sm:text-sm truncate max-w-full">{pLabel}</span>
                <span className="text-[10px] opacity-70 font-normal truncate max-w-full">
                    {isSingleDay ? startStr : `${startStr} - ${endStr}`}
                </span>
            </div>
        )
    }

    const leftMonth = subMonths(viewDate, 1)
    const rightMonth = viewDate

    return (
        <div className={`relative ${fullWidth ? 'w-full' : ''} ${className || ''}`} ref={containerRef}>
            {/* Trigger Button */}
            <button
                type="button"
                onClick={toggleDropdown}
                className={`flex items-center min-w-0 max-w-full ${fullWidth ? 'w-full justify-between' : fullWidthMobile ? 'w-full md:w-auto justify-between' : ''} gap-2 sm:gap-3 rounded-xl px-2.5 sm:px-3 py-1.5 transition-colors cursor-pointer ${isHeritage ? 'bg-[#FAF8F4] dark:bg-stone-950 border border-[#D6CFC2] dark:border-stone-700 text-[#1C1917] dark:text-stone-100 hover:bg-[#F2EDE4] dark:hover:bg-stone-800' : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-sm hover:bg-slate-50 dark:hover:bg-slate-800'}`}
            >
                <div className="flex items-center gap-2 sm:gap-2.5 min-w-0">
                    <div className={`p-1.5 rounded-lg shrink-0 ${isHeritage ? 'bg-white dark:bg-stone-800 border border-[#E7E2D8] dark:border-stone-700' : 'bg-slate-100 dark:bg-slate-800'}`}>
                        <CalendarIcon size={15} className={isHeritage ? 'text-[#B91C1C] dark:text-red-400' : 'text-slate-600 dark:text-slate-400'} />
                    </div>
                    {getButtonLabel()}
                </div>
                <ChevronDown size={16} className="ml-1 sm:ml-2 text-slate-400 shrink-0 transition-transform" style={{ transform: isOpen ? 'rotate(180deg)' : undefined }} />
            </button>

            {/* Dropdown Content */}
            {isOpen && (
                <>
                    {/* Mobile & Tablet Portal (< lg) */}
                    {typeof document !== 'undefined' && createPortal(
                        <div data-date-filter-portal className="lg:hidden fixed inset-0 z-[90] bg-white dark:bg-slate-900 flex flex-col" style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, width: '100vw', height: '100dvh' }}>
                            <div className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900">
                                <h2 className="text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
                                    <CalendarIcon size={20} className="text-slate-500" />
                                    {t('sales.select_dates')}
                                </h2>
                                <button type="button" onClick={closeDropdown} className="p-2 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors">
                                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-slate-500"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                                </button>
                            </div>

                            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-4">
                                <div className="grid grid-cols-3 gap-2 mb-4">
                                    {[
                                        { id: 'today', label: t('sales.today') },
                                        { id: 'yesterday', label: t('sales.yesterday') },
                                        { id: 'week', label: t('sales.this_week') },
                                        { id: 'last_week', label: t('sales.last_week') },
                                        { id: 'last_7', label: t('sales.last_7') },
                                        { id: 'month', label: t('sales.current_month') },
                                        { id: 'last_month', label: t('sales.last_month') },
                                        { id: 'quarter', label: t('sales.quarter') },
                                        { id: 'custom', label: t('sales.custom_date') },
                                    ].filter((item) => !hiddenPresetSet.has(item.id)).map((item) => (
                                        <button
                                            key={item.id}
                                            type="button"
                                            onClick={() => {
                                                if (item.id !== 'custom') {
                                                    handlePreset(item.id as Period)
                                                }
                                            }}
                                            className={`px-2 py-2.5 rounded-xl text-[11px] font-bold transition-all text-center leading-tight ${period === item.id
                                                ? (isHeritage ? 'bg-[#B91C1C] text-white shadow-sm' : 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 shadow-md')
                                                : (isHeritage ? 'text-stone-700 dark:text-stone-300 bg-[#FAF8F4] dark:bg-stone-800 border border-[#E7E2D8] dark:border-stone-700' : 'text-slate-600 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 active:bg-slate-200')
                                                }`}
                                        >
                                            {item.label}
                                        </button>
                                    ))}
                                </div>

                                <div className="mb-3">
                                    <div className="flex items-center justify-between mb-2 px-1">
                                        <button type="button" onClick={() => setViewDate(subMonths(viewDate, 1))} className="p-2.5 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full active:scale-90 transition-transform">
                                            <ChevronLeft size={20} className="text-slate-600 dark:text-slate-400" />
                                        </button>
                                        <span className="font-black text-base capitalize text-slate-900 dark:text-white">{format(viewDate, 'MMMM yyyy', { locale: localeObj })}</span>
                                        <button type="button" onClick={() => setViewDate(addMonths(viewDate, 1))} className="p-2.5 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full active:scale-90 transition-transform">
                                            <ChevronRight size={20} className="text-slate-600 dark:text-slate-400" />
                                        </button>
                                    </div>
                                    <div className="grid grid-cols-7 mb-1 text-center text-[11px] text-slate-400 font-bold uppercase tracking-wider">
                                        {weekDays.map((d, i) => <div key={i} className="capitalize">{d}</div>)}
                                    </div>
                                    {renderMonth(viewDate)}
                                </div>

                                <div className="grid grid-cols-1 min-[390px]:grid-cols-2 gap-3 mt-4 pt-4 border-t border-slate-100 dark:border-slate-800">
                                    <div className="flex flex-col gap-1.5 min-w-0">
                                        <label className="text-[10px] uppercase font-black text-slate-400 tracking-widest">{t('sales.start_date')}</label>
                                        <div className="relative">
                                            <input
                                                type="text"
                                                inputMode="numeric"
                                                maxLength={10}
                                                placeholder="MM/DD/YYYY"
                                                value={startInputText}
                                                onChange={(e) => handleUsDateInputChange('start', e.target.value)}
                                                onBlur={() => handleUsDateInputBlur('start')}
                                                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleUsDateInputBlur('start'); handleApply() } }}
                                                className="border border-slate-200 dark:border-slate-700 rounded-xl pl-3 pr-9 py-3 text-base bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white w-full min-w-0 font-semibold tabular-nums"
                                            />
                                            <CalendarIcon size={16} className="text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                                        </div>
                                    </div>
                                    <div className="flex flex-col gap-1.5 min-w-0">
                                        <label className="text-[10px] uppercase font-black text-slate-400 tracking-widest">{t('sales.end_date')}</label>
                                        <div className="relative">
                                            <input
                                                type="text"
                                                inputMode="numeric"
                                                maxLength={10}
                                                placeholder="MM/DD/YYYY"
                                                value={endInputText}
                                                onChange={(e) => handleUsDateInputChange('end', e.target.value)}
                                                onBlur={() => handleUsDateInputBlur('end')}
                                                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleUsDateInputBlur('end'); handleApply() } }}
                                                className="border border-slate-200 dark:border-slate-700 rounded-xl pl-3 pr-9 py-3 text-base bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white w-full min-w-0 font-semibold tabular-nums"
                                            />
                                            <CalendarIcon size={16} className="text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                                        </div>
                                    </div>
                                </div>
                                {rangeError && (
                                    <p className="mt-3 text-xs font-semibold text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 rounded-xl px-3 py-2">
                                        {rangeError}
                                    </p>
                                )}
                            </div>

                            <div className="shrink-0 flex gap-3 px-4 py-3 pb-[max(1rem,env(safe-area-inset-bottom))] border-t border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900">
                                <button type="button" onClick={closeDropdown} className="flex-1 px-4 py-3.5 rounded-xl text-sm font-bold text-slate-600 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 active:scale-95 transition-transform">
                                    {t('sales.cancel')}
                                </button>
                                <button type="button" onClick={handleApply} className={`flex-1 px-4 py-3.5 rounded-xl text-sm font-bold text-white active:scale-95 transition-transform shadow-lg ${isHeritage ? 'bg-[#B91C1C] hover:bg-[#991B1B]' : 'bg-slate-900 dark:bg-blue-600'}`}>
                                    {t('sales.apply')}
                                </button>
                            </div>
                        </div>,
                        document.body
                    )}

                    {/* Desktop Dropdown (lg+): Previous Month + Current View Month */}
                    <div className={`hidden lg:flex absolute top-full ${align === 'left' ? 'left-0 origin-top-left' : 'right-0 origin-top-right'} mt-2 z-[60] max-w-[calc(100vw-1.5rem)] overflow-x-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl flex-col lg:flex-row animate-in fade-in zoom-in-95 duration-200`}>
                        <div className="w-36 lg:w-40 shrink-0 border-r border-slate-100 dark:border-slate-800 p-2 flex flex-col gap-1 bg-slate-50/50 dark:bg-slate-900/50">
                            {[
                                { id: 'today', label: t('sales.today') },
                                { id: 'yesterday', label: t('sales.yesterday') },
                                { id: 'week', label: t('sales.this_week') },
                                { id: 'last_week', label: t('sales.last_week') },
                                { id: 'last_7', label: t('sales.last_7') },
                                { id: 'month', label: t('sales.current_month') },
                                { id: 'last_month', label: t('sales.last_month') },
                                { id: 'quarter', label: t('sales.quarter') },
                            ].filter((item) => !hiddenPresetSet.has(item.id)).map((item) => (
                                <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => handlePreset(item.id as Period)}
                                    className={`text-left px-3 py-2 rounded-md text-sm font-medium transition-colors ${period === item.id
                                        ? (isHeritage ? 'bg-[#B91C1C] text-white' : 'bg-slate-900 text-white dark:bg-white dark:text-slate-900')
                                        : (isHeritage ? 'text-stone-700 dark:text-stone-300 hover:bg-[#F2EDE4] dark:hover:bg-stone-800' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800')
                                        }`}
                                >
                                    {item.label}
                                </button>
                            ))}
                            <button
                                type="button"
                                onClick={() => {}}
                                className={`text-left px-3 py-2 rounded-md text-sm font-medium transition-colors ${period === 'custom'
                                    ? (isHeritage ? 'bg-[#B91C1C] text-white' : 'bg-slate-900 text-white dark:bg-white dark:text-slate-900')
                                    : (isHeritage ? 'text-stone-700 dark:text-stone-300 hover:bg-[#F2EDE4] dark:hover:bg-stone-800' : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800')
                                    }`}
                            >
                                {t('sales.custom_date')}
                            </button>
                        </div>

                        <div className="p-4 flex flex-col gap-4">
                            <div className="flex gap-4 lg:gap-8">
                                <div>
                                    <div className="flex items-center justify-between mb-2 px-2">
                                        <button type="button" onClick={() => setViewDate(subMonths(viewDate, 1))} className="p-1 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full"><ChevronLeft size={16} /></button>
                                        <span className="font-semibold text-sm capitalize">{format(leftMonth, 'MMMM yyyy', { locale: localeObj })}</span>
                                        <div className="w-6"></div>
                                    </div>
                                    <div className="grid grid-cols-7 mb-1 text-center text-xs text-slate-400 font-medium">
                                        {weekDays.map((d, i) => <div key={i} className="capitalize">{d}</div>)}
                                    </div>
                                    {renderMonth(leftMonth)}
                                </div>
                                <div>
                                    <div className="flex items-center justify-between mb-2 px-2">
                                        <div className="w-6"></div>
                                        <span className="font-semibold text-sm capitalize">{format(rightMonth, 'MMMM yyyy', { locale: localeObj })}</span>
                                        <button type="button" onClick={() => setViewDate(addMonths(viewDate, 1))} className="p-1 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full"><ChevronRight size={16} /></button>
                                    </div>
                                    <div className="grid grid-cols-7 mb-1 text-center text-xs text-slate-400 font-medium">
                                        {weekDays.map((d, i) => <div key={i} className="capitalize">{d}</div>)}
                                    </div>
                                    {renderMonth(rightMonth)}
                                </div>
                            </div>
                            {rangeError && (
                                <p className="text-xs font-semibold text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 rounded-lg px-3 py-2">
                                    {rangeError}
                                </p>
                            )}
                            <div className="flex flex-row items-center justify-between gap-4 pt-4 border-t border-slate-100 dark:border-slate-800">
                                <div className="flex items-center gap-2">
                                    <div className="flex flex-col gap-1">
                                        <label className="text-[10px] uppercase font-bold text-slate-400">{t('sales.start_date')}</label>
                                        <div className="relative">
                                            <input
                                                type="text"
                                                inputMode="numeric"
                                                maxLength={10}
                                                placeholder="MM/DD/YYYY"
                                                value={startInputText}
                                                onChange={(e) => handleUsDateInputChange('start', e.target.value)}
                                                onBlur={() => handleUsDateInputBlur('start')}
                                                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleUsDateInputBlur('start'); handleApply() } }}
                                                className="w-[122px] border border-slate-200 dark:border-slate-700 rounded-md pl-2 pr-7 py-1 text-xs font-semibold tabular-nums bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white"
                                            />
                                            <CalendarIcon size={13} className="text-slate-400 absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                                        </div>
                                    </div>
                                    <div className="flex flex-col gap-1">
                                        <label className="text-[10px] uppercase font-bold text-slate-400">{t('sales.end_date')}</label>
                                        <div className="relative">
                                            <input
                                                type="text"
                                                inputMode="numeric"
                                                maxLength={10}
                                                placeholder="MM/DD/YYYY"
                                                value={endInputText}
                                                onChange={(e) => handleUsDateInputChange('end', e.target.value)}
                                                onBlur={() => handleUsDateInputBlur('end')}
                                                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleUsDateInputBlur('end'); handleApply() } }}
                                                className="w-[122px] border border-slate-200 dark:border-slate-700 rounded-md pl-2 pr-7 py-1 text-xs font-semibold tabular-nums bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white"
                                            />
                                            <CalendarIcon size={13} className="text-slate-400 absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                                        </div>
                                    </div>
                                </div>
                                <div className="flex gap-2 self-end">
                                    <button type="button" onClick={closeDropdown} className="px-3 py-1.5 rounded-md text-xs font-medium text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800">{t('sales.cancel')}</button>
                                    <button type="button" onClick={handleApply} className={`px-3 py-1.5 rounded-md text-xs font-bold shadow-sm cursor-pointer ${isHeritage ? 'bg-[#B91C1C] hover:bg-[#991B1B] text-white' : 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'}`}>{t('sales.apply')}</button>
                                </div>
                            </div>
                        </div>
                    </div>
                </>
            )}
        </div>
    )
}
