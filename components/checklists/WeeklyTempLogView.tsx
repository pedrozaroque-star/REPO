'use client'

/**
 * @module components/checklists/WeeklyTempLogView
 * @description Vista semanal interactiva e imprimible (Letter Landscape) de la Bitácora Diaria de Temperaturas
 *              de Tacos Gavilan, diseñada para reemplazar y superar `temperaturas.xlsx` y `temperaturas - Google Sheets.pdf`.
 * @businessRules
 * - Muestra los 7 días de la semana (`LUN/MON` – `DOM/SUN`) con lecturas `1 (AM)` y `2 (PM)` para todos los equipos
 *   de `temperaturas_v1` (5 Refrigeradores, Walk-In, 7 Vaporeras — 26 lecturas).
 * - Respeta los umbrales oficiales: Frío `≤ 40°F`, Congelador `≤ 32°F`, Caliente `≥ 140°F`, y excluye `N/A` del puntaje.
 * - Soporta tanto registros `v2` (`__temp_entries`) sin colisiones como los 4,346 registros históricos planos (`v1`).
 * - Cumple reglas de nombres limpios de sucursal sin `#` y orden alfabético A–Z (`lib/store-display.ts`).
 * - Cumple protección DB: proyección explícita de columnas escalares + rango acotado a exactamente 7 días + `limit(40)`.
 * @dataFlow
 * - Supabase (`assistant_checklists` filtrado por `store_id`, `checklist_type = 'temperaturas'`, `monday..sunday`)
 *   -> Resolución con `resolveTemperatureReading` -> Vista móvil día-por-día / Tabla 7 días desktop + Print PDF.
 * @notes
 * - [2026-12-29] Creado con identidad visual Gavilán Heritage 1992 (sin estilos oscuros "tipo IA").
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
    ChevronLeft,
    ChevronRight,
    Printer,
    Snowflake,
    Flame,
    ThermometerSnowflake,
    Plus,
    CalendarDays,
    Clock,
    AlertTriangle,
    CheckCircle2,
    MessageSquare,
} from 'lucide-react'
import { getSupabaseClient } from '@/lib/supabase'
import { useLanguage } from '@/lib/i18n'
import { formatStoreDisplayName } from '@/lib/store-display'
import { getTempThresholds } from '@/lib/checklistValidators'
import { getBusinessDateISO } from '@/lib/checklistPermissions'
import { getLAShift } from '@/lib/inspection-helpers'
import SurpriseLoader from '@/components/SurpriseLoader'
import type { Section } from '@/hooks/useDynamicChecklist'
import {
    resolveEquipmentReading,
    resolveEquipmentNotesMap,
    getWeekStartMondayISO,
    getWeekDaysMondayToSunday,
    formatWeekRangeLabel,
    formatTempTime12h,
} from '@/lib/temperature-helpers'

export interface StoreOption {
    id: string
    name: string
    code?: string
}

interface WeeklyChecklistRow {
    id: number
    store_id: number
    user_name: string | null
    checklist_date: string
    shift: string | null
    score: number | null
    start_time: string | null
    end_time: string | null
    comments: string | null
    answers: Record<string, any>
    estatus_manager: string | null
    created_at: string | null
}

interface WeeklyTempLogViewProps {
    sections: Section[]
    stores: StoreOption[]
    selectedStoreId: string
    onStoreChange: (storeId: string) => void
    initialDateISO?: string
    onSwitchToCapture?: () => void
}

export default function WeeklyTempLogView({
    sections,
    stores,
    selectedStoreId,
    onStoreChange,
    initialDateISO,
    onSwitchToCapture,
}: WeeklyTempLogViewProps) {
    const router = useRouter()
    const { t, language } = useLanguage()
    const lang: 'es' | 'en' = language === 'en' ? 'en' : 'es'

    const todayISO = useMemo(() => getBusinessDateISO(), [])
    const [anchorDate, setAnchorDate] = useState<string>(() =>
        getWeekStartMondayISO(initialDateISO || getBusinessDateISO())
    )
    const [logs, setLogs] = useState<WeeklyChecklistRow[]>([])
    const [loading, setLoading] = useState(false)
    const [errorMsg, setErrorMsg] = useState<string | null>(null)
    const [mobileDayIso, setMobileDayIso] = useState<string>(initialDateISO || todayISO)
    const reqCounterRef = useRef(0)

    const weekDays = useMemo(() => getWeekDaysMondayToSunday(anchorDate), [anchorDate])
    const weekStartISO = weekDays[0]?.iso || anchorDate
    const weekEndISO = weekDays[6]?.iso || anchorDate

    // Mantener día móvil sincronizado al cambiar semana
    useEffect(() => {
        if (!weekDays.some(d => d.iso === mobileDayIso)) {
            const matchToday = weekDays.find(d => d.iso === todayISO)
            setMobileDayIso(matchToday ? matchToday.iso : weekDays[0].iso)
        }
    }, [weekDays, mobileDayIso, todayISO])

    // Cargar registros semanales (proyección explícita, rango 7 días, límite 40)
    useEffect(() => {
        if (!selectedStoreId) {
            setLogs([])
            setLoading(false)
            return
        }

        const currentReq = ++reqCounterRef.current
        const loadWeek = async () => {
            setLoading(true)
            setErrorMsg(null)
            try {
                const supabase = await getSupabaseClient()
                const storeNum = parseInt(selectedStoreId, 10)
                if (!Number.isFinite(storeNum)) {
                    setLogs([])
                    return
                }

                const { data, error } = await supabase
                    .from('assistant_checklists')
                    .select('id, store_id, user_name, checklist_date, shift, score, start_time, end_time, comments, answers, estatus_manager, created_at')
                    .eq('checklist_type', 'temperaturas')
                    .eq('store_id', storeNum)
                    .gte('checklist_date', weekStartISO)
                    .lte('checklist_date', weekEndISO)
                    .order('id', { ascending: false })
                    .limit(40)

                if (currentReq !== reqCounterRef.current) return
                if (error) throw error
                setLogs((data as WeeklyChecklistRow[]) || [])
            } catch (err: any) {
                if (currentReq !== reqCounterRef.current) return
                console.error('[WeeklyTempLogView] Error loading week:', err)
                setErrorMsg(err?.message || t('temperatures.load_error'))
            } finally {
                if (currentReq === reqCounterRef.current) setLoading(false)
            }
        }

        loadWeek()
    }, [selectedStoreId, weekStartISO, weekEndISO, t])

    // Indexar el registro más reciente por fecha y turno (`AM` / `PM`), contando duplicados y
    // detectando filas históricas pre-2026 con `shift: null` (infiriendo turno desde hora LA cuando existe).
    const { slotMap, slotCounts } = useMemo(() => {
        const map = new Map<string, WeeklyChecklistRow>()
        const counts = new Map<string, number>()
        for (const row of logs) {
            const rawShift = (row.shift || '').toUpperCase().trim()
            const hasExplicitShift = rawShift === 'AM' || rawShift === 'PM'
            const hasTime = Boolean((row.start_time || row.end_time || '').trim())
            const shiftKey: 'AM' | 'PM' = hasExplicitShift
                ? (rawShift as 'AM' | 'PM')
                : hasTime
                  ? getLAShift(row.start_time || row.end_time)
                  : 'AM'
            const key = `${row.checklist_date}|${shiftKey}`
            counts.set(key, (counts.get(key) || 0) + 1)
            if (!map.has(key)) {
                map.set(key, row)
            }
        }
        return { slotMap: map, slotCounts: counts }
    }, [logs])

    const getSlotLog = (iso: string, shift: 'AM' | 'PM') => slotMap.get(`${iso}|${shift}`) || null
    const getSlotCount = (iso: string, shift: 'AM' | 'PM') => slotCounts.get(`${iso}|${shift}`) || 0
    const isShiftMissingOrInferred = (row: WeeklyChecklistRow | null): 'missing' | 'inferred' | null => {
        if (!row) return null
        const rawShift = (row.shift || '').toUpperCase().trim()
        if (rawShift === 'AM' || rawShift === 'PM') return null
        return (row.start_time || row.end_time || '').trim() ? 'inferred' : 'missing'
    }

    // Métricas semanales (13 equipos · 1 lectura c/u)
    const weeklyStats = useMemo(() => {
        let completedSlots = 0
        let okCount = 0
        let alertCount = 0
        let naCount = 0

        for (const day of weekDays) {
            for (const shift of ['AM', 'PM'] as const) {
                const row = slotMap.get(`${day.iso}|${shift}`)
                if (!row) continue
                completedSlots++
                for (const sec of sections) {
                    const r = resolveEquipmentReading(row.answers, sec)
                    if (r.status === 'ok') okCount++
                    else if (r.status === 'alert') alertCount++
                    else if (r.status === 'na') naCount++
                }
            }
        }

        const evalTotal = okCount + alertCount
        const compliance = evalTotal > 0 ? Math.round((okCount / evalTotal) * 100) : null
        return { completedSlots, okCount, alertCount, naCount, compliance }
    }, [weekDays, slotMap, sections])

    // Notas agregadas por sección a lo largo de la semana (para la fila NOTAS estilo Excel)
    const sectionNotesMap = useMemo(() => {
        const out: Record<string, Array<{ dayShort: string; shift: 'AM' | 'PM'; text: string }>> = {}
        for (const sec of sections) {
            const secId = String(sec.id)
            const collected: Array<{ dayShort: string; shift: 'AM' | 'PM'; text: string }> = []
            for (const day of weekDays) {
                for (const shift of ['AM', 'PM'] as const) {
                    const row = slotMap.get(`${day.iso}|${shift}`)
                    if (!row) continue
                    const notesObj = resolveEquipmentNotesMap(row.answers)
                    if (notesObj[secId]) {
                        collected.push({
                            dayShort: lang === 'en' ? day.shortEn : day.shortEs,
                            shift,
                            text: notesObj[secId],
                        })
                    }
                }
            }
            out[secId] = collected
        }
        return out
    }, [sections, weekDays, slotMap, lang])

    const selectedStoreObj = useMemo(
        () => stores.find(s => String(s.id) === String(selectedStoreId)),
        [stores, selectedStoreId]
    )
    const selectedStoreLabel = selectedStoreObj ? formatStoreDisplayName(selectedStoreObj.name) : ''

    const shiftWeek = (deltaWeeks: number) => {
        const d = new Date(`${weekStartISO}T12:00:00Z`)
        d.setUTCDate(d.getUTCDate() + deltaWeeks * 7)
        const nextIso = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
        setAnchorDate(nextIso)
    }

    const handleGoThisWeek = () => {
        setAnchorDate(getWeekStartMondayISO(todayISO))
        setMobileDayIso(todayISO)
    }

    const handlePrint = () => {
        if (typeof window !== 'undefined') window.print()
    }

    const activeMobileDay = weekDays.find(d => d.iso === mobileDayIso) || weekDays[0]

    const renderZoneIcon = (zone: 'freezer' | 'cold' | 'hot', size = 14) => {
        if (zone === 'freezer') return <ThermometerSnowflake size={size} className="text-sky-600 dark:text-sky-400 shrink-0" />
        if (zone === 'cold') return <Snowflake size={size} className="text-blue-600 dark:text-blue-400 shrink-0" />
        return <Flame size={size} className="text-amber-600 dark:text-amber-400 shrink-0" />
    }

    const renderReadingCell = (row: WeeklyChecklistRow | null, sec: Section, compact = false) => {
        if (!row) {
            return <span className="text-stone-300 dark:text-stone-700 text-[11px] font-medium">—</span>
        }
        const reading = resolveEquipmentReading(row.answers, sec)
        if (reading.status === 'pending') {
            return <span className="text-stone-300 dark:text-stone-700 text-[11px] font-medium">—</span>
        }
        const legacySummary =
            reading.legacyDetails && reading.legacyDetails.length > 0
                ? ' | ' + reading.legacyDetails.map(d => `${d.label}: ${d.value === 'NA' ? 'N/A' : `${d.value}°F`}`).join(', ')
                : ''
        const hasLegacyDiff = Boolean(reading.legacyDetails && reading.legacyDetails.length > 0)
        const title = `${row.user_name || ''} · ${formatTempTime12h(reading.checkedAt || row.end_time || row.start_time)}${legacySummary} (${t('temperatures.weekly_view_log')})`
        if (reading.status === 'na') {
            return (
                <button
                    type="button"
                    onClick={() => router.push(`/checklists?id=${row.id}`)}
                    title={title}
                    className={`w-full rounded px-1 py-0.5 font-bold italic tabular-nums bg-stone-100 dark:bg-stone-800 text-stone-500 dark:text-stone-400 hover:bg-stone-200 dark:hover:bg-stone-700 cursor-pointer transition-colors ${compact ? 'text-[10px]' : 'text-xs'}`}
                >
                    N/A{hasLegacyDiff ? '*' : ''}
                </button>
            )
        }
        if (reading.status === 'alert') {
            return (
                <button
                    type="button"
                    onClick={() => router.push(`/checklists?id=${row.id}`)}
                    title={title}
                    className={`w-full rounded px-1 py-0.5 font-black tabular-nums bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 ring-1 ring-inset ring-red-300 dark:ring-red-800 hover:bg-red-200 dark:hover:bg-red-900/60 cursor-pointer transition-colors ${compact ? 'text-[11px]' : 'text-xs'}`}
                >
                    {reading.value}°{hasLegacyDiff ? '*' : ''}
                </button>
            )
        }
        return (
            <button
                type="button"
                onClick={() => router.push(`/checklists?id=${row.id}`)}
                title={title}
                className={`w-full rounded px-1 py-0.5 font-bold tabular-nums bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 cursor-pointer transition-colors ${compact ? 'text-[11px]' : 'text-xs'}`}
            >
                {reading.value}°{hasLegacyDiff ? '*' : ''}
            </button>
        )
    }

    const printedAt = useMemo(() => {
        try {
            return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'es-MX', {
                timeZone: 'America/Los_Angeles',
                dateStyle: 'medium',
                timeStyle: 'short',
            }).format(new Date())
        } catch {
            return todayISO
        }
    }, [lang, todayISO])

    return (
        <div className="space-y-4 tg-weekly-temp-root">
            {/* PRINT-ONLY OFFICIAL HEADER */}
            <div className="hidden print:flex items-center justify-between border-b-2 border-[#B91C1C] pb-1 mb-1.5">
                <div className="flex items-center gap-2.5">
                    <img src="/logo.png" alt="Tacos Gavilan" className="w-9 h-9 object-contain" />
                    <div>
                        <div className="text-[10px] font-black uppercase tracking-[0.2em] text-[#B91C1C]">
                            Tacos Gavilan · Daily Temperature Log
                        </div>
                        <h2 className="text-base font-black text-stone-900 leading-tight">
                            {t('temperatures.weekly_title')} — {selectedStoreLabel}
                        </h2>
                    </div>
                </div>
                <div className="text-right text-xs text-stone-700">
                    <div className="font-bold">{formatWeekRangeLabel(weekStartISO, lang)}</div>
                    <div className="text-[10px] text-stone-500">
                        {t('temperatures.weekly_printed_on')}: {printedAt}
                    </div>
                </div>
            </div>

            {/* CONTROLS BAR (hidden when printing) */}
            <div className="print:hidden bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 p-3.5 sm:p-4 shadow-2xs space-y-3">
                <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
                    {/* Store selector */}
                    <div className="flex items-center gap-2 min-w-0 flex-1 max-w-xs">
                        <label className="sr-only" htmlFor="weekly-temp-store">
                            {t('temperatures.store_label')}
                        </label>
                        <select
                            id="weekly-temp-store"
                            value={selectedStoreId}
                            onChange={(e) => onStoreChange(e.target.value)}
                            className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-sm font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15"
                        >
                            <option value="">{t('temperatures.select_store')}</option>
                            {stores.map(s => (
                                <option key={s.id} value={s.id}>
                                    {formatStoreDisplayName(s.name)}
                                </option>
                            ))}
                        </select>
                    </div>

                    {/* Week Navigator */}
                    <div className="flex items-center justify-between md:justify-center gap-1.5 bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 rounded-xl p-1">
                        <button
                            type="button"
                            onClick={() => shiftWeek(-1)}
                            aria-label={t('temperatures.weekly_prev')}
                            className="w-9 h-9 rounded-lg flex items-center justify-center text-stone-600 dark:text-stone-300 hover:bg-white dark:hover:bg-stone-800 transition-colors cursor-pointer"
                        >
                            <ChevronLeft size={18} />
                        </button>
                        <div className="px-2 sm:px-3 text-center">
                            <div className="flex items-center justify-center gap-1.5 text-xs sm:text-sm font-bold text-[#1C1917] dark:text-stone-100 whitespace-nowrap">
                                <CalendarDays size={14} className="text-[#B91C1C] shrink-0" />
                                <span>{formatWeekRangeLabel(weekStartISO, lang)}</span>
                            </div>
                        </div>
                        <button
                            type="button"
                            onClick={() => shiftWeek(1)}
                            aria-label={t('temperatures.weekly_next')}
                            className="w-9 h-9 rounded-lg flex items-center justify-center text-stone-600 dark:text-stone-300 hover:bg-white dark:hover:bg-stone-800 transition-colors cursor-pointer"
                        >
                            <ChevronRight size={18} />
                        </button>
                    </div>

                    {/* Actions */}
                    <div className="flex items-center gap-2 shrink-0">
                        <button
                            type="button"
                            onClick={handleGoThisWeek}
                            className="min-h-[40px] px-3 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-stone-700 dark:text-stone-200 hover:bg-stone-50 dark:hover:bg-stone-800 transition-colors cursor-pointer whitespace-nowrap"
                        >
                            {t('temperatures.weekly_this_week')}
                        </button>
                        <button
                            type="button"
                            onClick={handlePrint}
                            disabled={!selectedStoreId}
                            className="min-h-[40px] px-3.5 py-1.5 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] disabled:opacity-40 text-white text-xs font-bold flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer whitespace-nowrap"
                        >
                            <Printer size={14} />
                            <span>{t('temperatures.weekly_print')}</span>
                        </button>
                    </div>
                </div>

                {/* Compact Legend */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] font-medium text-stone-600 dark:text-stone-400 pt-2 border-t border-stone-100 dark:border-stone-800">
                    <span className="inline-flex items-center gap-1.5">
                        <span className="w-3 h-3 rounded bg-emerald-100 border border-emerald-300 dark:bg-emerald-950/60 dark:border-emerald-700" />
                        {t('temperatures.weekly_legend_ok')}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                        <span className="w-3 h-3 rounded bg-red-100 border border-red-300 dark:bg-red-950/60 dark:border-red-700" />
                        {t('temperatures.weekly_legend_alert')}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                        <span className="w-3 h-3 rounded bg-stone-100 border border-stone-300 dark:bg-stone-800 dark:border-stone-600" />
                        {t('temperatures.weekly_legend_na')}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                        <span className="text-stone-400">—</span>
                        {t('temperatures.weekly_legend_empty')}
                    </span>
                </div>
            </div>

            {/* KPI SUMMARY STRIP */}
            {selectedStoreId && !loading && !errorMsg && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 sm:gap-3 print:grid-cols-4 print:gap-2">
                    <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 border-l-4 border-l-[#B91C1C] p-3 print:p-2 print:rounded-lg">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('temperatures.weekly_completed')}
                        </div>
                        <div className="text-xl sm:text-2xl font-black text-[#1C1917] dark:text-stone-100 tabular-nums mt-0.5 print:text-base">
                            {weeklyStats.completedSlots}/14
                        </div>
                    </div>
                    <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 border-l-4 border-l-emerald-600 p-3 print:p-2 print:rounded-lg">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('temperatures.weekly_avg_score')}
                        </div>
                        <div className="text-xl sm:text-2xl font-black text-emerald-700 dark:text-emerald-400 tabular-nums mt-0.5 print:text-base">
                            {weeklyStats.compliance !== null ? `${weeklyStats.compliance}%` : '—'}
                        </div>
                    </div>
                    <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 border-l-4 border-l-red-500 p-3 print:p-2 print:rounded-lg">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('temperatures.weekly_alerts')}
                        </div>
                        <div className={`text-xl sm:text-2xl font-black tabular-nums mt-0.5 print:text-base ${weeklyStats.alertCount > 0 ? 'text-red-600 dark:text-red-400' : 'text-stone-400 dark:text-stone-500'}`}>
                            {weeklyStats.alertCount}
                        </div>
                    </div>
                    <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 border-l-4 border-l-[#C98A1A] p-3 print:p-2 print:rounded-lg">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('temperatures.weekly_na')}
                        </div>
                        <div className="text-xl sm:text-2xl font-black text-stone-700 dark:text-stone-300 tabular-nums mt-0.5 print:text-base">
                            {weeklyStats.naCount}
                        </div>
                    </div>
                </div>
            )}

            {/* STATES */}
            {!selectedStoreId ? (
                <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 p-10 text-center">
                    <CalendarDays size={36} className="mx-auto text-stone-300 dark:text-stone-600 mb-3" />
                    <p className="text-sm font-bold text-stone-600 dark:text-stone-300">
                        {t('temperatures.weekly_no_store')}
                    </p>
                </div>
            ) : loading ? (
                <div className="py-12">
                    <SurpriseLoader size="sm" message={t('temperatures.loading_weekly')} />
                </div>
            ) : errorMsg ? (
                <div className="bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-2xl p-6 text-center">
                    <AlertTriangle size={28} className="mx-auto text-red-600 dark:text-red-400 mb-2" />
                    <p className="text-sm font-bold text-red-700 dark:text-red-300">{errorMsg}</p>
                </div>
            ) : (
                <>
                    {/* MOBILE DAY-BY-DAY VIEW (< lg, hidden when printing) */}
                    <div className="lg:hidden print:hidden space-y-3">
                        {/* Day pill selector */}
                        <div className="flex gap-1.5 overflow-x-auto pb-1 no-scrollbar">
                            {weekDays.map(day => {
                                const hasAM = Boolean(getSlotLog(day.iso, 'AM'))
                                const hasPM = Boolean(getSlotLog(day.iso, 'PM'))
                                const isActive = day.iso === activeMobileDay.iso
                                const isToday = day.iso === todayISO
                                return (
                                    <button
                                        key={day.iso}
                                        type="button"
                                        onClick={() => setMobileDayIso(day.iso)}
                                        className={`min-w-[58px] px-2.5 py-2 rounded-xl border text-center transition-all shrink-0 cursor-pointer ${
                                            isActive
                                                ? 'bg-[#B91C1C] border-[#B91C1C] text-white shadow-xs'
                                                : isToday
                                                  ? 'bg-[#FAF8F4] dark:bg-stone-900 border-[#C98A1A] text-[#1C1917] dark:text-stone-100'
                                                  : 'bg-white dark:bg-stone-900 border-[#E7E2D8] dark:border-stone-800 text-stone-700 dark:text-stone-300'
                                        }`}
                                    >
                                        <div className="text-[10px] font-black uppercase">
                                            {lang === 'en' ? day.shortEn : day.shortEs}
                                        </div>
                                        <div className="text-sm font-black tabular-nums leading-tight">{day.dayNum}</div>
                                        <div className="flex items-center justify-center gap-1 mt-1">
                                            <span
                                                className={`w-1.5 h-1.5 rounded-full ${
                                                    hasAM
                                                        ? isActive ? 'bg-emerald-300' : 'bg-emerald-500'
                                                        : isActive ? 'bg-white/30' : 'bg-stone-200 dark:bg-stone-700'
                                                }`}
                                            />
                                            <span
                                                className={`w-1.5 h-1.5 rounded-full ${
                                                    hasPM
                                                        ? isActive ? 'bg-emerald-300' : 'bg-emerald-500'
                                                        : isActive ? 'bg-white/30' : 'bg-stone-200 dark:bg-stone-700'
                                                }`}
                                            />
                                        </div>
                                    </button>
                                )
                            })}
                        </div>

                        {/* Day AM/PM Header Card */}
                        {(() => {
                            const amLog = getSlotLog(activeMobileDay.iso, 'AM')
                            const pmLog = getSlotLog(activeMobileDay.iso, 'PM')
                            const amCount = getSlotCount(activeMobileDay.iso, 'AM')
                            const pmCount = getSlotCount(activeMobileDay.iso, 'PM')
                            const amShiftMeta = isShiftMissingOrInferred(amLog)
                            const pmShiftMeta = isShiftMissingOrInferred(pmLog)
                            return (
                                <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 overflow-hidden shadow-2xs">
                                    <div className="px-4 py-3 bg-[#FAF8F4] dark:bg-stone-950 border-b border-[#E7E2D8] dark:border-stone-800 flex items-center justify-between gap-2">
                                        <div>
                                            <h3 className="text-sm font-black text-[#1C1917] dark:text-stone-100">
                                                {lang === 'en' ? activeMobileDay.labelEn : activeMobileDay.labelEs} · {activeMobileDay.iso}
                                            </h3>
                                            <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-stone-500 dark:text-stone-400 mt-0.5">
                                                <span className="inline-flex items-center gap-1">
                                                    <strong className="text-stone-700 dark:text-stone-300">
                                                        {amShiftMeta === 'missing' ? '?' : 'AM'}:
                                                    </strong>{' '}
                                                    {amLog ? `${formatTempTime12h(amLog.end_time || amLog.start_time)} (${amLog.user_name?.split(' ')[0] || '—'})` : '—'}
                                                    {amCount > 1 && (
                                                        <span
                                                            title={`${amCount} ${lang === 'en' ? 'logs in this shift (showing latest)' : 'registros en este turno (mostrando el más reciente)'}`}
                                                            className="px-1 py-0 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800 text-[9px] font-black tabular-nums"
                                                        >
                                                            ×{amCount}
                                                        </span>
                                                    )}
                                                </span>
                                                <span className="inline-flex items-center gap-1">
                                                    <strong className="text-stone-700 dark:text-stone-300">
                                                        {pmShiftMeta === 'missing' ? '?' : 'PM'}:
                                                    </strong>{' '}
                                                    {pmLog ? `${formatTempTime12h(pmLog.end_time || pmLog.start_time)} (${pmLog.user_name?.split(' ')[0] || '—'})` : '—'}
                                                    {pmCount > 1 && (
                                                        <span
                                                            title={`${pmCount} ${lang === 'en' ? 'logs in this shift (showing latest)' : 'registros en este turno (mostrando el más reciente)'}`}
                                                            className="px-1 py-0 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800 text-[9px] font-black tabular-nums"
                                                        >
                                                            ×{pmCount}
                                                        </span>
                                                    )}
                                                </span>
                                            </div>
                                        </div>
                                        {onSwitchToCapture && activeMobileDay.iso === todayISO && (
                                            <button
                                                type="button"
                                                onClick={onSwitchToCapture}
                                                className="px-3 py-1.5 rounded-xl bg-[#B91C1C] text-white text-xs font-bold flex items-center gap-1 shrink-0 cursor-pointer"
                                            >
                                                <Plus size={13} />
                                                <span>{t('temperatures.weekly_capture_now')}</span>
                                            </button>
                                        )}
                                    </div>

                                    <div className="divide-y divide-stone-100 dark:divide-stone-800">
                                        {sections.map(sec => {
                                            const zone = getTempThresholds(sec.questions[0]?.original_text || sec.questions[0]?.text || '', sec.original_title || sec.title).type
                                            const amNotes = amLog ? resolveEquipmentNotesMap(amLog.answers)[String(sec.id)] : ''
                                            const pmNotes = pmLog ? resolveEquipmentNotesMap(pmLog.answers)[String(sec.id)] : ''
                                            const amReading = amLog ? resolveEquipmentReading(amLog.answers, sec) : null
                                            const pmReading = pmLog ? resolveEquipmentReading(pmLog.answers, sec) : null
                                            const contentsLabel = sec.questions.map(q => q.text).join(' · ')
                                            return (
                                                <div key={sec.id} className="p-3 space-y-2">
                                                    <div className="grid grid-cols-[1fr_58px_58px] items-center gap-2">
                                                        <div className="min-w-0">
                                                            <div className="flex items-center gap-1.5 flex-wrap">
                                                                {renderZoneIcon(zone, 14)}
                                                                <span className="text-xs font-black uppercase tracking-wide text-[#1C1917] dark:text-stone-100">
                                                                    {sec.title}
                                                                </span>
                                                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-stone-100 dark:bg-stone-800 text-stone-500 dark:text-stone-400">
                                                                    {zone === 'freezer' ? '≤32°F' : zone === 'cold' ? '≤40°F' : '≥140°F'}
                                                                </span>
                                                            </div>
                                                            {contentsLabel && (
                                                                <p className="text-[10px] font-medium text-stone-500 dark:text-stone-400 leading-snug mt-0.5">
                                                                    {contentsLabel}
                                                                </p>
                                                            )}
                                                        </div>
                                                        <div className="text-center">
                                                            <div className="text-[9px] font-bold uppercase text-stone-400 mb-0.5">AM</div>
                                                            {renderReadingCell(amLog, sec)}
                                                        </div>
                                                        <div className="text-center">
                                                            <div className="text-[9px] font-bold uppercase text-stone-400 mb-0.5">PM</div>
                                                            {renderReadingCell(pmLog, sec)}
                                                        </div>
                                                    </div>

                                                    {(amReading?.legacyDetails?.length || pmReading?.legacyDetails?.length) ? (
                                                        <div className="px-2 py-1 rounded-lg bg-stone-50 dark:bg-stone-800/60 border border-stone-200 dark:border-stone-700 text-[10px] text-stone-600 dark:text-stone-300 space-y-0.5">
                                                            {amReading?.legacyDetails && amReading.legacyDetails.length > 0 && (
                                                                <div>
                                                                    <strong>AM:</strong>{' '}
                                                                    {amReading.legacyDetails.map(d => `${d.label}: ${d.value === 'NA' ? 'N/A' : `${d.value}°F`}`).join(' · ')}
                                                                </div>
                                                            )}
                                                            {pmReading?.legacyDetails && pmReading.legacyDetails.length > 0 && (
                                                                <div>
                                                                    <strong>PM:</strong>{' '}
                                                                    {pmReading.legacyDetails.map(d => `${d.label}: ${d.value === 'NA' ? 'N/A' : `${d.value}°F`}`).join(' · ')}
                                                                </div>
                                                            )}
                                                        </div>
                                                    ) : null}

                                                    {(amNotes || pmNotes) && (
                                                        <div className="mt-1 p-2 rounded-lg bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 text-[11px] text-stone-600 dark:text-stone-300 space-y-1">
                                                            {amNotes && (
                                                                <div className="flex items-start gap-1.5">
                                                                    <MessageSquare size={12} className="shrink-0 mt-0.5 text-[#C98A1A]" />
                                                                    <span><strong>AM:</strong> {amNotes}</span>
                                                                </div>
                                                            )}
                                                            {pmNotes && (
                                                                <div className="flex items-start gap-1.5">
                                                                    <MessageSquare size={12} className="shrink-0 mt-0.5 text-[#B91C1C]" />
                                                                    <span><strong>PM:</strong> {pmNotes}</span>
                                                                </div>
                                                            )}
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

                    {/* DESKTOP & PRINT 7-DAY OFFICIAL GRID (mirrors temperaturas.xlsx + PDF, upgraded!) */}
                    <div className="hidden lg:block print:block bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 shadow-2xs overflow-hidden print:rounded-none print:border-stone-400 print:shadow-none">
                        <div className="overflow-x-auto print:overflow-visible">
                            <table className="w-full border-collapse text-left">
                                <thead>
                                    <tr className="bg-[#FAF8F4] dark:bg-stone-950 border-b border-[#E7E2D8] dark:border-stone-800 print:bg-stone-100">
                                        <th
                                            rowSpan={2}
                                            className="sticky left-0 z-10 bg-[#FAF8F4] dark:bg-stone-950 print:static print:bg-stone-100 px-3 py-2 text-[11px] font-black uppercase tracking-wider text-[#1C1917] dark:text-stone-100 border-r border-[#E7E2D8] dark:border-stone-800 min-w-[235px] print:min-w-[205px] print:text-[9px] print:px-1.5"
                                        >
                                            {t('temperatures.weekly_equipment_col')}
                                        </th>
                                        {weekDays.map(day => (
                                            <th
                                                key={day.iso}
                                                colSpan={2}
                                                className={`px-1 py-1.5 text-center border-r border-[#E7E2D8] dark:border-stone-800 last:border-r-0 ${
                                                    day.iso === todayISO
                                                        ? 'bg-red-50/70 dark:bg-red-950/30 print:bg-stone-100'
                                                        : ''
                                                }`}
                                            >
                                                <div className="text-[10px] font-black uppercase tracking-wide text-[#1C1917] dark:text-stone-100 print:text-[8.5px]">
                                                    {day.bilingualHeader}
                                                </div>
                                                <div className="text-[10px] font-semibold text-stone-500 dark:text-stone-400 tabular-nums print:text-[8px]">
                                                    {day.iso.slice(5)}
                                                </div>
                                            </th>
                                        ))}
                                    </tr>
                                    <tr className="bg-stone-50 dark:bg-stone-900 border-b-2 border-[#B91C1C]/40 dark:border-red-900/50">
                                        {weekDays.map(day => (
                                            <React.Fragment key={`${day.iso}-sub`}>
                                                <th className="px-1 py-1 text-center text-[10px] font-bold text-stone-600 dark:text-stone-400 border-r border-stone-200 dark:border-stone-800 w-[44px] print:w-[34px] print:text-[8px]">
                                                    1
                                                </th>
                                                <th className="px-1 py-1 text-center text-[10px] font-bold text-stone-600 dark:text-stone-400 border-r border-[#E7E2D8] dark:border-stone-800 last:border-r-0 w-[44px] print:w-[34px] print:text-[8px]">
                                                    2
                                                </th>
                                            </React.Fragment>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {sections.map(sec => {
                                        const secId = String(sec.id)
                                        const zone = getTempThresholds(sec.questions[0]?.original_text || sec.questions[0]?.text || '', sec.original_title || sec.title).type
                                        const unitNotes = sectionNotesMap[secId] || []
                                        const contentsLabel = sec.questions.map(q => q.text).join(' · ')
                                        return (
                                            <React.Fragment key={sec.id}>
                                                {/* Single merged row per equipment unit (mirrors temperaturas.xlsx / PDF) */}
                                                <tr className="border-t border-[#E7E2D8] dark:border-stone-800 hover:bg-stone-50/60 dark:hover:bg-stone-800/30">
                                                    <td className="sticky left-0 z-10 bg-white dark:bg-stone-900 print:static px-3 py-1.5 border-r border-[#E7E2D8] dark:border-stone-800 print:px-1.5 print:py-1 align-middle">
                                                        <div className="flex items-center justify-between gap-2">
                                                            <span className="inline-flex items-center gap-1.5 text-[11px] font-black uppercase tracking-wide text-[#1C1917] dark:text-stone-100 print:text-[8.5px]">
                                                                {renderZoneIcon(zone, 13)}
                                                                <span>{sec.title}</span>
                                                            </span>
                                                            <span className="text-[9.5px] font-bold text-stone-500 dark:text-stone-400 tabular-nums shrink-0 print:text-[7.5px]">
                                                                {zone === 'freezer' ? '≤32°F' : zone === 'cold' ? '≤40°F' : '≥140°F'}
                                                            </span>
                                                        </div>
                                                        {contentsLabel && (
                                                            <div className="text-[10px] font-medium text-stone-500 dark:text-stone-400 leading-tight mt-0.5 print:text-[6.8px] print:leading-tight">
                                                                {contentsLabel}
                                                            </div>
                                                        )}
                                                    </td>
                                                    {weekDays.map(day => {
                                                        const amLog = getSlotLog(day.iso, 'AM')
                                                        const pmLog = getSlotLog(day.iso, 'PM')
                                                        return (
                                                            <React.Fragment key={`${sec.id}-${day.iso}`}>
                                                                <td className="px-0.5 py-1 text-center align-middle border-r border-stone-100 dark:border-stone-800 print:py-0.5">
                                                                    {renderReadingCell(amLog, sec, true)}
                                                                </td>
                                                                <td className="px-0.5 py-1 text-center align-middle border-r border-[#E7E2D8] dark:border-stone-800 last:border-r-0 print:py-0.5">
                                                                    {renderReadingCell(pmLog, sec, true)}
                                                                </td>
                                                            </React.Fragment>
                                                        )
                                                    })}
                                                </tr>

                                                {/* Per-equipment NOTAS row (13 units + 13 compact notes fit spaciously on 1 Letter Landscape page!) */}
                                                <tr className={`border-t border-stone-100 dark:border-stone-800/60 ${unitNotes.length === 0 ? 'hidden print:table-row' : 'bg-amber-50/30 dark:bg-amber-950/10'}`}>
                                                    <td className="px-3 py-0.5 text-[9.5px] font-bold uppercase text-stone-500 dark:text-stone-400 border-r border-[#E7E2D8] dark:border-stone-800 print:text-[6.5px] print:px-1.5 print:py-0.5 print:leading-none">
                                                        {t('temperatures.weekly_notes_label')}
                                                    </td>
                                                    <td
                                                        colSpan={14}
                                                        className="px-2 py-0.5 text-[10px] text-stone-700 dark:text-stone-300 print:text-[6.5px] print:py-0.5 print:h-3.5 print:leading-none"
                                                    >
                                                        {unitNotes.length > 0 ? (
                                                            <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                                                                {unitNotes.map((n, i) => (
                                                                    <span key={i}>
                                                                        <strong className="text-[#B91C1C] dark:text-red-400">
                                                                            {n.dayShort} {n.shift}:
                                                                        </strong>{' '}
                                                                        {n.text}
                                                                    </span>
                                                                ))}
                                                            </div>
                                                        ) : (
                                                            <span className="text-transparent print:text-stone-300">—</span>
                                                        )}
                                                    </td>
                                                </tr>
                                            </React.Fragment>
                                        )
                                    })}

                                    {/* HORA QUE SE TOMÓ row (mirrors Excel/PDF bottom row!) */}
                                    <tr className="border-t-2 border-[#B91C1C]/40 bg-[#FAF8F4] dark:bg-stone-950 print:bg-stone-100">
                                        <td className="sticky left-0 z-10 bg-[#FAF8F4] dark:bg-stone-950 print:static print:bg-stone-100 px-3 py-2 text-[10px] font-black uppercase tracking-wider text-[#1C1917] dark:text-stone-100 border-r border-[#E7E2D8] dark:border-stone-800 print:text-[8px] print:px-1.5">
                                            <span className="inline-flex items-center gap-1.5">
                                                <Clock size={12} className="text-[#B91C1C]" />
                                                {t('temperatures.weekly_time_row')}
                                            </span>
                                        </td>
                                        {weekDays.map(day => {
                                            const amLog = getSlotLog(day.iso, 'AM')
                                            const pmLog = getSlotLog(day.iso, 'PM')
                                            const amCount = getSlotCount(day.iso, 'AM')
                                            const pmCount = getSlotCount(day.iso, 'PM')
                                            const amMeta = isShiftMissingOrInferred(amLog)
                                            const pmMeta = isShiftMissingOrInferred(pmLog)
                                            return (
                                                <React.Fragment key={`time-${day.iso}`}>
                                                    <td className="px-0.5 py-1.5 text-center border-r border-stone-200 dark:border-stone-800 align-top print:py-0.5">
                                                        <div className="inline-flex items-center justify-center gap-0.5 text-[9px] font-bold uppercase text-stone-400 print:text-[6.5px]">
                                                            <span
                                                                title={
                                                                    amMeta === 'missing'
                                                                        ? (lang === 'en' ? 'Shift missing in legacy log' : 'Turno no registrado en log histórico')
                                                                        : amMeta === 'inferred'
                                                                          ? (lang === 'en' ? 'Shift inferred from LA time' : 'Turno inferido por hora LA')
                                                                          : undefined
                                                                }
                                                            >
                                                                {amMeta === 'missing' ? (lang === 'en' ? 'N/S' : 'S/T') : amMeta === 'inferred' ? 'AM*' : 'AM'}
                                                            </span>
                                                            {amCount > 1 && (
                                                                <span
                                                                    title={`${amCount} ${lang === 'en' ? 'logs in this shift (showing latest)' : 'registros en este turno (mostrando el más reciente)'}`}
                                                                    className="px-1 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[8px] font-black tabular-nums leading-tight"
                                                                >
                                                                    {amCount}
                                                                </span>
                                                            )}
                                                        </div>
                                                        <div className="text-[9px] font-bold text-stone-700 dark:text-stone-200 tabular-nums leading-tight print:text-[7px]">
                                                            {amLog ? formatTempTime12h(amLog.end_time || amLog.start_time).replace(' AM', 'a').replace(' PM', 'p') : '—'}
                                                        </div>
                                                    </td>
                                                    <td className="px-0.5 py-1.5 text-center border-r border-[#E7E2D8] dark:border-stone-800 last:border-r-0 align-top print:py-0.5">
                                                        <div className="inline-flex items-center justify-center gap-0.5 text-[9px] font-bold uppercase text-stone-400 print:text-[6.5px]">
                                                            <span
                                                                title={
                                                                    pmMeta === 'missing'
                                                                        ? (lang === 'en' ? 'Shift missing in legacy log' : 'Turno no registrado en log histórico')
                                                                        : pmMeta === 'inferred'
                                                                          ? (lang === 'en' ? 'Shift inferred from LA time' : 'Turno inferido por hora LA')
                                                                          : undefined
                                                                }
                                                            >
                                                                {pmMeta === 'missing' ? (lang === 'en' ? 'N/S' : 'S/T') : pmMeta === 'inferred' ? 'PM*' : 'PM'}
                                                            </span>
                                                            {pmCount > 1 && (
                                                                <span
                                                                    title={`${pmCount} ${lang === 'en' ? 'logs in this shift (showing latest)' : 'registros en este turno (mostrando el más reciente)'}`}
                                                                    className="px-1 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[8px] font-black tabular-nums leading-tight"
                                                                >
                                                                    {pmCount}
                                                                </span>
                                                            )}
                                                        </div>
                                                        <div className="text-[9px] font-bold text-stone-700 dark:text-stone-200 tabular-nums leading-tight print:text-[7px]">
                                                            {pmLog ? formatTempTime12h(pmLog.end_time || pmLog.start_time).replace(' AM', 'a').replace(' PM', 'p') : '—'}
                                                        </div>
                                                    </td>
                                                </React.Fragment>
                                            )
                                        })}
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                    </div>

                    {/* Empty week helper banner */}
                    {logs.length === 0 && (
                        <div className="print:hidden bg-white dark:bg-stone-900 rounded-2xl border border-dashed border-[#E7E2D8] dark:border-stone-700 p-6 text-center space-y-2">
                            <CheckCircle2 size={24} className="mx-auto text-stone-300 dark:text-stone-600" />
                            <p className="text-sm font-bold text-stone-600 dark:text-stone-300">
                                {t('temperatures.weekly_no_data')}
                            </p>
                        </div>
                    )}

                    {/* PRINT-ONLY SIGNATURE FOOTER */}
                    <div className="hidden print:grid grid-cols-2 gap-12 pt-3 mt-1.5 text-[9.5px] text-stone-700">
                        <div className="border-t border-stone-500 pt-1 text-center font-bold">
                            {t('temperatures.weekly_sig_manager')}
                        </div>
                        <div className="border-t border-stone-500 pt-1 text-center font-bold">
                            {t('temperatures.weekly_sig_supervisor')}
                        </div>
                    </div>
                </>
            )}
        </div>
    )
}
