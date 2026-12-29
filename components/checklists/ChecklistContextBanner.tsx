'use client'

/**
 * @module components/checklists/ChecklistContextBanner
 * @description Banner compartido de auto-detección y confirmación de 1 toque (Sucursal · Fecha · Turno · Hora LA · Usuario)
 *              para los **6 checklists del asistente** de Tacos Gavilan (`temperaturas`, `daily`, `sobrante`,
 *              `recorrido`, `cierre`, `apertura`), bajo la identidad visual Gavilán Heritage 1992.
 * @businessRules
 * - Auto-detecta sucursal, fecha laboral (`06:00 AM–05:59 AM LA`), turno (`AM` / `PM` corte `05:00 PM LA`),
 *   hora actual en `America/Los_Angeles` y usuario autenticado.
 * - Ejecuta una única consulta ligera opcional a `public.schedules` (`limit(1)`, columnas escalares explícitas:
 *   `id, store_id, shift_label, start_time, end_time`) para mostrar el turno programado de hoy como confirmación.
 *   Si no hay horario o falla offline, degrada suavemente sin bloquear la captura ni lanzar tormentas de reintentos.
 * - Al confirmar (`1 toque`), se colapsa a una franja compacta de 1 sola línea maximizando el espacio vertical en móvil.
 * - Nombres de sucursal siempre limpios sin `#` (`formatStoreDisplayName`) y controles claros en modo día (`dark:*` para oscuro).
 * @dataFlow
 * - Props controladas + consulta escalar opcional a `schedules` -> Confirmación 1 toque -> Estado `confirmed` en el formulario padre.
 * @notes
 * - [2026-12-29] Creado como fuente única de contexto operativo para los 6 checklists del asistente.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
    CalendarDays,
    CheckCircle2,
    Clock,
    MapPin,
    Pencil,
    ShieldCheck,
    User as UserIcon,
} from 'lucide-react'
import { getSupabaseClient } from '@/lib/supabase'
import { useLanguage } from '@/lib/i18n'
import { formatStoreDisplayName, getInternalStoreNameById } from '@/lib/store-display'
import { formatTempTime12h } from '@/lib/temperature-helpers'

export interface ContextStoreOption {
    id: string
    name: string
    code?: string
}

interface ScheduleHintRow {
    id: number | string
    store_id: number | string | null
    shift_label: string | null
    start_time: string | null
    end_time: string | null
}

export interface ChecklistContextBannerProps {
    user: any
    stores: ContextStoreOption[]
    storeId: string
    onStoreChange: (storeId: string) => void
    checklistDate: string
    onDateChange: (dateISO: string) => void
    shift: 'AM' | 'PM'
    onShiftChange: (shift: 'AM' | 'PM') => void
    liveTime12h: string
    defaultShiftLabel?: string
    confirmed: boolean
    onConfirmChange: (confirmed: boolean) => void
    mode?: 'create' | 'edit'
    pulseConfirm?: boolean
    storeDisabled?: boolean
    storesLoading?: boolean
    storeSelectRef?: React.RefObject<HTMLSelectElement | null>
    authorOverride?: string
    bannerId?: string
}

const formatScheduleTimeShort = (timeStr?: string | null): string => {
    if (!timeStr) return ''
    const formatted = formatTempTime12h(timeStr)
    return formatted && formatted !== '—' ? formatted : timeStr.slice(0, 5)
}

export default function ChecklistContextBanner({
    user,
    stores,
    storeId,
    onStoreChange,
    checklistDate,
    onDateChange,
    shift,
    onShiftChange,
    liveTime12h,
    defaultShiftLabel,
    confirmed,
    onConfirmChange,
    mode = 'create',
    pulseConfirm = false,
    storeDisabled = false,
    storesLoading = false,
    storeSelectRef,
    authorOverride,
    bannerId = 'checklist-context-banner',
}: ChecklistContextBannerProps) {
    const { t, language } = useLanguage()
    const lang: 'es' | 'en' = language === 'en' ? 'en' : 'es'

    const [scheduleHint, setScheduleHint] = useState<ScheduleHintRow | null>(null)
    const [scheduleChecked, setScheduleChecked] = useState<boolean>(false)
    const reqRef = useRef<number>(0)

    const isEdit = mode === 'edit'

    // Lightweight optional schedule hint for today's auto-detected shift (limit 1, explicit scalar cols)
    useEffect(() => {
        if (isEdit || !user?.id || !checklistDate) {
            setScheduleHint(null)
            setScheduleChecked(false)
            return
        }

        const currentReq = ++reqRef.current
        let cancelled = false

        const fetchScheduleHint = async () => {
            try {
                const supabase = await getSupabaseClient()
                const { data, error } = await supabase
                    .from('schedules')
                    .select('id, store_id, shift_label, start_time, end_time')
                    .eq('user_id', user.id)
                    .eq('date', checklistDate)
                    .order('start_time', { ascending: true })
                    .limit(1)

                if (cancelled || currentReq !== reqRef.current) return
                if (error) {
                    console.warn('[ChecklistContextBanner] Schedule hint unavailable:', error.message)
                    setScheduleHint(null)
                } else {
                    setScheduleHint(data && data.length > 0 ? (data[0] as ScheduleHintRow) : null)
                }
            } catch (err) {
                if (!cancelled && currentReq === reqRef.current) {
                    console.warn('[ChecklistContextBanner] Schedule hint failed softly:', err)
                    setScheduleHint(null)
                }
            } finally {
                if (!cancelled && currentReq === reqRef.current) {
                    setScheduleChecked(true)
                }
            }
        }

        fetchScheduleHint()
        return () => {
            cancelled = true
        }
    }, [isEdit, user?.id, checklistDate])

    const selectedStoreObj = useMemo(
        () => stores.find(s => String(s.id) === String(storeId)),
        [stores, storeId]
    )
    const selectedStoreLabel = selectedStoreObj
        ? formatStoreDisplayName(selectedStoreObj.name)
        : getInternalStoreNameById(storeId) || ''

    const displayUserName =
        authorOverride || user?.name || user?.full_name || user?.email || '—'

    const shortDateLabel = useMemo(() => {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((checklistDate || '').trim())
        if (!m) return checklistDate
        const utcNoon = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0))
        return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'es-MX', {
            timeZone: 'UTC',
            day: '2-digit',
            month: 'short',
        })
            .format(utcNoon)
            .replace(/\./g, '')
    }, [checklistDate, lang])

    const scheduleHintText = useMemo(() => {
        if (!scheduleHint) return null
        const label = scheduleHint.shift_label || defaultShiftLabel || shift
        const start = formatScheduleTimeShort(scheduleHint.start_time)
        const end = formatScheduleTimeShort(scheduleHint.end_time)
        return t('checklist_ctx.schedule_hint')
            .replace('{label}', label)
            .replace('{start}', start || '—')
            .replace('{end}', end || '—')
    }, [scheduleHint, defaultShiftLabel, shift, t])

    const handleConfirmClick = () => {
        if (!storeId) {
            storeSelectRef?.current?.focus()
            return
        }
        onConfirmChange(true)
    }

    // COLLAPSED 1-LINE SUMMARY BAR (once confirmed!)
    if (confirmed && storeId) {
        return (
            <div
                id={bannerId}
                className="rounded-2xl border border-emerald-200 dark:border-emerald-900/70 bg-white dark:bg-stone-900 px-3 py-2 sm:px-4 shadow-2xs flex items-center justify-between gap-2 scroll-mt-20"
            >
                <div className="flex items-center gap-2 min-w-0 flex-1">
                    <CheckCircle2 size={16} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-bold text-[#1C1917] dark:text-stone-100 min-w-0">
                        <span className="truncate">{selectedStoreLabel}</span>
                        <span className="text-stone-300 dark:text-stone-600">·</span>
                        <span className="tabular-nums whitespace-nowrap">{shortDateLabel}</span>
                        <span className="text-stone-300 dark:text-stone-600">·</span>
                        <span className="px-1.5 py-0.5 rounded bg-[#FAF8F4] dark:bg-stone-800 border border-[#E7E2D8] dark:border-stone-700 text-[10px] font-black text-[#B91C1C] dark:text-red-400">
                            {shift}
                        </span>
                        <span className="hidden sm:inline text-stone-300 dark:text-stone-600">·</span>
                        <span className="hidden sm:inline text-stone-500 dark:text-stone-400 font-semibold tabular-nums whitespace-nowrap">
                            {liveTime12h}
                        </span>
                        <span className="hidden md:inline text-stone-300 dark:text-stone-600">·</span>
                        <span className="hidden md:inline text-stone-600 dark:text-stone-300 font-semibold truncate max-w-[160px]">
                            {displayUserName}
                        </span>
                    </div>
                </div>
                <button
                    type="button"
                    onClick={() => onConfirmChange(false)}
                    className="shrink-0 min-h-[34px] px-2.5 py-1 rounded-xl bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-700 text-[11px] font-bold text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 inline-flex items-center gap-1 transition-colors cursor-pointer"
                >
                    <Pencil size={12} />
                    <span>{t('checklist_ctx.edit_btn')}</span>
                </button>
            </div>
        )
    }

    // EXPANDED HERITAGE 1992 AUTO-DETECT & CONFIRM CARD
    return (
        <section
            id={bannerId}
            className={`rounded-2xl border bg-white dark:bg-stone-900 p-3.5 sm:p-4 shadow-2xs space-y-3 transition-all scroll-mt-20 ${
                pulseConfirm
                    ? 'border-[#B91C1C] ring-2 ring-[#B91C1C]/40 animate-pulse'
                    : 'border-[#E7E2D8] dark:border-stone-800'
            }`}
        >
            {/* Top Status Row */}
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#FAF8F4] dark:bg-stone-950 border border-[#C98A1A]/40 text-[10px] font-black uppercase tracking-wider text-[#9A6710] dark:text-amber-300">
                        <ShieldCheck size={12} className="shrink-0" />
                        <span>{t('checklist_ctx.auto_detected')}</span>
                    </span>
                    {!isEdit && scheduleHintText && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-[10px] font-bold text-emerald-800 dark:text-emerald-300">
                            <Clock size={10} className="shrink-0" />
                            <span>
                                {t('checklist_ctx.scheduled_badge')}: {scheduleHintText}
                            </span>
                        </span>
                    )}
                    {!isEdit && scheduleChecked && !scheduleHint && (
                        <span className="text-[10px] font-semibold text-stone-400 dark:text-stone-500">
                            {t('checklist_ctx.no_schedule_hint')}
                        </span>
                    )}
                </div>

                {/* Live LA Time + User pill */}
                <div className="flex items-center gap-2 text-[11px] font-semibold text-stone-600 dark:text-stone-300 shrink-0">
                    <span className="inline-flex items-center gap-1 tabular-nums">
                        <Clock size={12} className="text-[#C98A1A]" />
                        <span>{liveTime12h}</span>
                    </span>
                    <span className="hidden sm:inline-flex items-center gap-1 text-stone-500 dark:text-stone-400 max-w-[160px]">
                        <UserIcon size={12} />
                        <span className="truncate">{displayUserName}</span>
                    </span>
                </div>
            </div>

            {pulseConfirm && !confirmed && (
                <p className="text-xs font-bold text-[#B91C1C] dark:text-red-400">
                    {t('checklist_ctx.confirm_required')}
                </p>
            )}

            {/* Editable Fields Grid */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {/* Store */}
                <div className="space-y-1">
                    <label
                        htmlFor={`${bannerId}-store`}
                        className="flex items-center gap-1 text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400"
                    >
                        <MapPin size={11} className="text-[#B91C1C]" />
                        <span>{t('checklist_ctx.store_label')} *</span>
                    </label>
                    {storeDisabled || isEdit ? (
                        <div className="min-h-[42px] px-3 py-2 rounded-xl bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-700 text-sm font-bold text-[#1C1917] dark:text-stone-100 flex items-center">
                            <span className="truncate">{selectedStoreLabel || '—'}</span>
                        </div>
                    ) : (
                        <select
                            ref={storeSelectRef}
                            id={`${bannerId}-store`}
                            value={storeId}
                            onChange={(e) => {
                                onStoreChange(e.target.value)
                                onConfirmChange(false)
                            }}
                            disabled={storesLoading && stores.length === 0}
                            className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-sm font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15"
                        >
                            <option value="">{t('checklist_ctx.select_store')}</option>
                            {stores.map(s => (
                                <option key={s.id} value={s.id}>
                                    {formatStoreDisplayName(s.name)}
                                </option>
                            ))}
                        </select>
                    )}
                </div>

                {/* Date */}
                <div className="space-y-1">
                    <label
                        htmlFor={`${bannerId}-date`}
                        className="flex items-center gap-1 text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400"
                    >
                        <CalendarDays size={11} className="text-[#B91C1C]" />
                        <span>{t('checklist_ctx.date_label')} *</span>
                    </label>
                    <input
                        id={`${bannerId}-date`}
                        type="date"
                        value={checklistDate}
                        onChange={(e) => {
                            onDateChange(e.target.value)
                            onConfirmChange(false)
                        }}
                        className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-sm font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15"
                    />
                </div>

                {/* Shift AM / PM 1-tap toggle */}
                <div className="space-y-1">
                    <span className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400">
                        {t('checklist_ctx.shift_label')} *
                    </span>
                    <div className="grid grid-cols-2 p-1 rounded-xl bg-[#F2EDE4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 min-h-[42px]">
                        <button
                            type="button"
                            onClick={() => {
                                onShiftChange('AM')
                                onConfirmChange(false)
                            }}
                            className={`rounded-lg text-xs font-bold transition-all cursor-pointer ${
                                shift === 'AM'
                                    ? 'bg-[#B91C1C] text-white shadow-xs'
                                    : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-stone-100'
                            }`}
                        >
                            {t('checklist_ctx.shift_am')}
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                onShiftChange('PM')
                                onConfirmChange(false)
                            }}
                            className={`rounded-lg text-xs font-bold transition-all cursor-pointer ${
                                shift === 'PM'
                                    ? 'bg-[#B91C1C] text-white shadow-xs'
                                    : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-stone-100'
                            }`}
                        >
                            {t('checklist_ctx.shift_pm')}
                        </button>
                    </div>
                </div>
            </div>

            {/* Footer: User line on mobile + 1-tap Confirm Button */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 pt-2 border-t border-stone-100 dark:border-stone-800">
                <div className="flex items-center gap-1.5 text-xs text-stone-600 dark:text-stone-300 min-w-0">
                    <UserIcon size={13} className="text-stone-400 shrink-0" />
                    <span className="text-stone-500 dark:text-stone-400">
                        {t('checklist_ctx.user_label')}:
                    </span>
                    <strong className="truncate text-[#1C1917] dark:text-stone-100">
                        {displayUserName}
                    </strong>
                </div>

                <button
                    type="button"
                    onClick={handleConfirmClick}
                    disabled={!storeId}
                    className="w-full sm:w-auto min-h-[40px] px-4 py-2 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] disabled:opacity-45 text-white text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 shadow-xs transition-all active:scale-[0.98] cursor-pointer"
                >
                    <CheckCircle2 size={15} />
                    <span>{isEdit ? t('checklist_ctx.done_btn') : t('checklist_ctx.confirm_btn')}</span>
                </button>
            </div>
        </section>
    )
}
