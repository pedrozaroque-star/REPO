/**
 * @module app/planificador/components/EmployeeRow
 * @description Fila semanal interactiva por empleado en el Planificador de Tacos Gavilan (vista Desktop).
 * Renderiza uno o múltiples turnos por día (split shifts / doble turno), alertas de Overtime de California,
 * superposición de ponchadas reales y breaks de Toast POS, reordenamiento, botón '+' para turnos adicionales,
 * énfasis sutil de la columna del día actual (`isToday`) e indicador continuo parpadeante + globo informativo
 * (`Portal`) cuando el empleado no recibe correos del sistema o presenta desajustes de puesto/salario vs SimplifyHR.
 *
 * @businessRules
 * - Soporta múltiples turnos en el mismo `shift_date` ordenados cronológicamente por `start_time`.
 * - Cuando un empleado tiene 2+ turnos el mismo día, cada ponchada real (`punches`) se asocia únicamente
 *   al turno cuyo `start_time` sea más cercano al `clock_in` para evitar duplicar entradas/breaks en ambos bloques.
 * - Los Gerentes Generales (`Manager` puro) ocultan salario por privacidad ejecutiva.
 * - Empleados con `healthAlert` (correo bloqueado/lleno/inexistente o discrepancia de puesto/salario vs SimplifyHR)
 *   se muestran enfatizados y parpadeando continuamente con globo interactivo al pasar el mouse.
 *
 * @dataFlow
 * `app/planificador/page.tsx` -> `EmployeeRow` (+ `healthAlert` de `/api/planner/employee-health`) -> `ShiftModal` / `handleDrop`
 *
 * @notes
 * - El botón `+` usa `type="button"` y `e.stopPropagation()` para garantizar apertura limpia en modo creación
 *   incluso debajo de un turno ya existente en la misma celda.
 * - [2026-11-27] Protegido contra `totals` indefinido durante altas instantáneas de empleados prestados,
 *   normalizadas comparaciones de `job_id` como `String` y llave de celda estable `formatDateISO(day)`.
 * - [2026-11-30] Rediseño editorial de precisión + globo de cumplimiento en `createPortal` (cero recorte en filas
 *   inferiores) + columna del día actual sutilmente enmarcada.
 */

import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { Reorder, useDragControls } from 'framer-motion'
import {
    GripVertical,
    Plus,
    Mail,
    Phone,
    MailWarning,
    AlertTriangle,
    Briefcase,
    DollarSign,
    ArrowRight,
} from 'lucide-react'
import { formatDateISO, formatTime12h, getBusinessTodayISO, stringToColor } from '../lib/utils'
import { useLanguage } from '@/lib/i18n'
import type { EmployeeHealthAlert, PlannerHealthIssue } from '@/lib/planner-employee-health'

export function EmployeeRow({
    emp,
    totals,
    weekDays,
    getShiftsForCell,
    jobs,
    weeklyStats,
    punches,
    handleDragStart,
    handleDrop,
    setModalConfig,
    healthAlert,
    reorderDisabled = false,
}: {
    emp: any
    totals: any
    weekDays: Date[]
    getShiftsForCell: any
    jobs: any[]
    weeklyStats: any
    punches: any[]
    handleDragStart: any
    handleDrop: any
    setModalConfig: any
    healthAlert?: EmployeeHealthAlert | null
    reorderDisabled?: boolean
}) {
    const controls = useDragControls()
    const { t, language } = useLanguage()
    const isEn = language === 'en'
    const safeTotals = totals || { totalHours: 0, totalWage: 0, totalOT: 0 }
    const todayISO = getBusinessTodayISO()

    // Viewport-safe Portal Balloon ("Globo") hover state
    const profileTriggerRef = useRef<HTMLTableCellElement | null>(null)
    const popoverRef = useRef<HTMLDivElement | null>(null)
    const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const [popoverPos, setPopoverPos] = useState<{ top: number; left: number; arrowTop: number } | null>(null)

    const computePopoverPosition = useCallback((measuredHeight?: number) => {
        const el = profileTriggerRef.current
        if (!el || typeof window === 'undefined') return null
        const rect = el.getBoundingClientRect()
        const issuesCount = healthAlert?.issues?.length || 0
        const cardWidth = issuesCount > 0 ? 340 : 264
        const margin = 14
        const maxAllowedHeight = Math.max(160, window.innerHeight - margin * 2)
        const estHeight = Math.min(
            maxAllowedHeight,
            measuredHeight ?? (issuesCount > 0 ? Math.min(480, 210 + issuesCount * 105) : 165)
        )
        const idealTop = rect.top + rect.height / 2 - Math.min(estHeight * 0.38, 100)
        const clampedTop = Math.max(margin, Math.min(idealTop, window.innerHeight - estHeight - margin))
        const left = Math.max(margin, Math.min(rect.right + 10, window.innerWidth - cardWidth - margin))
        const arrowTop = Math.max(18, Math.min(rect.top + rect.height / 2 - clampedTop, estHeight - 24))
        return { top: clampedTop, left, arrowTop }
    }, [healthAlert])

    const openPopover = () => {
        if (closeTimerRef.current) {
            clearTimeout(closeTimerRef.current)
            closeTimerRef.current = null
        }
        const next = computePopoverPosition()
        if (next) setPopoverPos(next)
    }

    const scheduleClosePopover = () => {
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
        closeTimerRef.current = setTimeout(() => {
            setPopoverPos(null)
        }, 140)
    }

    useEffect(() => {
        return () => {
            if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
        }
    }, [])

    // Refine vertical clamping against actual rendered height (zero clipping on top & bottom rows)
    const isPopoverOpen = Boolean(popoverPos)
    useLayoutEffect(() => {
        if (!isPopoverOpen || !popoverRef.current) return
        const actualHeight = popoverRef.current.getBoundingClientRect().height
        if (!Number.isFinite(actualHeight) || actualHeight <= 0) return
        const refined = computePopoverPosition(actualHeight)
        if (!refined) return
        setPopoverPos(prev => {
            if (!prev) return prev
            if (
                Math.abs(prev.top - refined.top) < 2 &&
                Math.abs(prev.left - refined.left) < 2 &&
                Math.abs(prev.arrowTop - refined.arrowTop) < 2
            ) {
                return prev
            }
            return refined
        })
    }, [isPopoverOpen, computePopoverPosition])

    // Auto-dismiss detached balloon on table/window scroll or resize (preserving scroll inside the balloon's own issue list)
    useEffect(() => {
        if (!isPopoverOpen || typeof window === 'undefined') return
        const handleViewportChange = (e: Event) => {
            if (e.type === 'scroll' && popoverRef.current && e.target instanceof Node && popoverRef.current.contains(e.target)) {
                return
            }
            setPopoverPos(null)
        }
        window.addEventListener('scroll', handleViewportChange, true)
        window.addEventListener('resize', handleViewportChange)
        return () => {
            window.removeEventListener('scroll', handleViewportChange, true)
            window.removeEventListener('resize', handleViewportChange)
        }
    }, [isPopoverOpen])

    // Helper to get employee payrate / wage rate
    const getEmployeeWageRate = () => {
        if (!emp.wage_data || !Array.isArray(emp.wage_data) || emp.wage_data.length === 0) {
            return null
        }
        const primaryJobGuid = emp.job_references?.[0]?.guid
        if (primaryJobGuid) {
            const primaryWage = emp.wage_data.find((w: any) => w.job_guid === primaryJobGuid)
            if (primaryWage) return primaryWage.wage
        }
        return emp.wage_data[0].wage
    }

    const primaryJobGuid = emp.job_references?.[0]?.guid
    const primaryJob = jobs.find((j: any) => j.guid === primaryJobGuid || String(j.id) === String(primaryJobGuid))
    const primaryTitle = primaryJob?.title || ''
    const primaryColor = primaryTitle ? stringToColor(primaryTitle) : '#475569'
    const primaryTitleLower = primaryTitle.toLowerCase()
    const isPureManager =
        primaryTitleLower.includes('manager') &&
        !primaryTitleLower.includes('assist') &&
        !primaryTitleLower.includes('asst') &&
        !primaryTitleLower.includes('asistente') &&
        !primaryTitleLower.includes('shift')

    const initials = `${emp.first_name?.[0] || ''}${emp.last_name?.[0] || ''}`.toUpperCase() || '?'

    const hasAlert = Boolean(healthAlert && healthAlert.issues && healthAlert.issues.length > 0)
    const isCriticalAlert = hasAlert && healthAlert!.severity === 'critical'
    const extraIssueCount = hasAlert ? Math.max(0, healthAlert!.issues.length - 1) : 0
    const primaryAlertTag = hasAlert
        ? isEn
            ? healthAlert!.primaryTagEn
            : healthAlert!.primaryTagEs
        : ''

    const renderIssueIcon = (issue: PlannerHealthIssue) => {
        if (issue.category === 'email') return <MailWarning size={14} className="text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
        if (issue.category === 'wage') return <DollarSign size={14} className="text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
        return <Briefcase size={14} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
    }

    const stickyCellClasses = hasAlert
        ? isCriticalAlert
            ? 'bg-rose-50/90 dark:bg-rose-950/35 group-hover:bg-rose-100/80 dark:group-hover:bg-rose-950/50 border-r border-b border-rose-200/90 dark:border-rose-900/70 shadow-[inset_3px_0_0_#e11d48,2px_0_8px_-4px_rgba(225,29,72,0.18)]'
            : 'bg-amber-50/85 dark:bg-amber-950/30 group-hover:bg-amber-100/75 dark:group-hover:bg-amber-950/45 border-r border-b border-amber-200/90 dark:border-amber-900/70 shadow-[inset_3px_0_0_#d97706,2px_0_8px_-4px_rgba(217,119,6,0.16)]'
        : 'bg-white dark:bg-[#0B0F17] group-hover:bg-slate-50/90 dark:group-hover:bg-[#111827] border-r border-b border-slate-200 dark:border-slate-800 shadow-[2px_0_8px_-4px_rgba(15,23,42,0.08)] dark:shadow-[2px_0_10px_-4px_rgba(0,0,0,0.45)]'

    return (
        <Reorder.Item
            key={emp.id}
            value={emp}
            as="tr"
            dragListener={false}
            dragControls={controls}
            className={`group transition-colors relative ${
                hasAlert
                    ? isCriticalAlert
                        ? 'hover:bg-rose-50/40 dark:hover:bg-rose-950/15'
                        : 'hover:bg-amber-50/40 dark:hover:bg-amber-950/15'
                    : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/30'
            }`}
            initial={{ backgroundColor: 'transparent', boxShadow: 'none' }}
            animate={{ backgroundColor: 'transparent', boxShadow: 'none' }}
            whileDrag={{
                backgroundColor: 'rgba(241, 245, 249, 0.95)',
                boxShadow: '0 12px 28px -8px rgba(15, 23, 42, 0.18)',
                zIndex: 50
            }}
        >
            {/* Sticky Employee Column */}
            <td
                ref={profileTriggerRef}
                onMouseEnter={openPopover}
                onMouseLeave={scheduleClosePopover}
                className={`sticky left-0 z-10 group-hover:z-[28] px-3 py-2 transition-colors w-[252px] align-middle cursor-help ${stickyCellClasses}`}
            >
                <div className="flex items-center gap-2.5 relative">
                    {/* Grip Handle */}
                    <div
                        onPointerDown={(e) => {
                            setPopoverPos(null)
                            if (!reorderDisabled) controls.start(e)
                        }}
                        className={`py-1 -ml-1 touch-none shrink-0 transition-colors ${
                            reorderDisabled
                                ? 'text-slate-200 dark:text-slate-700 cursor-not-allowed'
                                : 'text-slate-300 dark:text-slate-600 hover:text-slate-600 dark:hover:text-slate-300 cursor-grab active:cursor-grabbing'
                        }`}
                    >
                        <GripVertical size={14} />
                    </div>

                    {/* Flat Editorial Avatar (with continuous radar ping ring when flagged) */}
                    <div
                        className={`w-8 h-8 rounded-full flex items-center justify-center font-semibold text-[11px] tracking-tight relative shrink-0 border ${
                            hasAlert
                                ? isCriticalAlert
                                    ? 'ring-2 ring-rose-500/80 ring-offset-1 ring-offset-rose-50 dark:ring-offset-rose-950 animate-pulse'
                                    : 'ring-2 ring-amber-500/80 ring-offset-1 ring-offset-amber-50 dark:ring-offset-amber-950 animate-pulse'
                                : ''
                        }`}
                        style={{
                            backgroundColor: hasAlert
                                ? isCriticalAlert
                                    ? '#ffe4e6'
                                    : '#fef3c7'
                                : `${primaryColor}14`,
                            color: hasAlert
                                ? isCriticalAlert
                                    ? '#be123c'
                                    : '#b45309'
                                : primaryColor,
                            borderColor: hasAlert
                                ? isCriticalAlert
                                    ? '#fda4af'
                                    : '#fcd34d'
                                : `${primaryColor}30`,
                        }}
                    >
                        {initials}
                        {hasAlert ? (
                            <span className="absolute -top-1 -right-1 flex h-3 w-3">
                                <span
                                    className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-80 ${
                                        isCriticalAlert ? 'bg-rose-500' : 'bg-amber-500'
                                    }`}
                                />
                                <span
                                    className={`relative inline-flex rounded-full h-3 w-3 ring-2 ring-white dark:ring-[#0B0F17] ${
                                        isCriticalAlert ? 'bg-rose-600' : 'bg-amber-500'
                                    }`}
                                />
                            </span>
                        ) : safeTotals.totalOT > 0 ? (
                            <span
                                className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 bg-rose-500 rounded-full ring-2 ring-white dark:ring-[#0B0F17]"
                                title={`${safeTotals.totalOT.toFixed(1)}h OT`}
                            />
                        ) : null}
                    </div>

                    {/* Name, Role, Blinking Compliance Alert Badge & Tabular Weekly Totals */}
                    <div className="flex flex-col min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5 min-w-0">
                            <p
                                className={`font-semibold text-[13px] leading-snug truncate ${
                                    hasAlert
                                        ? isCriticalAlert
                                            ? 'text-rose-950 dark:text-rose-100'
                                            : 'text-amber-950 dark:text-amber-100'
                                        : 'text-slate-900 dark:text-slate-100'
                                }`}
                            >
                                {emp.chosen_name || emp.first_name} {emp.last_name}
                            </p>
                            {safeTotals.totalOT > 0 && (
                                <span className="px-1.5 py-px rounded text-[10px] font-semibold bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border border-rose-200/80 dark:border-rose-800/60 tabular-nums shrink-0">
                                    {safeTotals.totalOT.toFixed(1)}h OT
                                </span>
                            )}
                        </div>

                        {/* Continuously blinking alert pill when employee has email/job/wage issues */}
                        {hasAlert && (
                            <div className="mt-0.5 flex items-center gap-1 min-w-0">
                                <span
                                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold tracking-tight leading-none shadow-2xs animate-pulse max-w-full ${
                                        isCriticalAlert
                                            ? 'bg-rose-600 text-white'
                                            : 'bg-amber-500 text-white'
                                    }`}
                                >
                                    {healthAlert!.emailBlocked ? (
                                        <MailWarning size={10} className="shrink-0" />
                                    ) : (
                                        <AlertTriangle size={10} className="shrink-0" />
                                    )}
                                    <span className="truncate">
                                        {primaryAlertTag}
                                        {extraIssueCount > 0 ? ` +${extraIssueCount}` : ''}
                                    </span>
                                </span>
                            </div>
                        )}

                        <div className="flex items-center gap-1.5 mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 min-w-0">
                            {primaryTitle && (
                                <span className="inline-flex items-center gap-1 min-w-0">
                                    <span
                                        className="w-1.5 h-1.5 rounded-full shrink-0"
                                        style={{ backgroundColor: primaryColor }}
                                    />
                                    <span className="truncate font-medium">{primaryTitle}</span>
                                </span>
                            )}
                        </div>

                        <div className="flex items-center gap-1.5 mt-0.5 text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                            <span className="font-semibold text-slate-700 dark:text-slate-200">
                                {safeTotals.totalHours.toFixed(1)}h
                            </span>
                            {!isPureManager && (
                                <>
                                    <span className="text-slate-300 dark:text-slate-700">·</span>
                                    <span>
                                        ${safeTotals.totalWage.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                    </span>
                                </>
                            )}
                        </div>
                    </div>
                </div>

                {/* Viewport-Clamped Portal Hover Callout ("Globo") — Zero Clipping on Any Row */}
                {popoverPos && typeof document !== 'undefined' && createPortal(
                    <div
                        ref={popoverRef}
                        onMouseEnter={() => {
                            if (closeTimerRef.current) {
                                clearTimeout(closeTimerRef.current)
                                closeTimerRef.current = null
                            }
                        }}
                        onMouseLeave={scheduleClosePopover}
                        style={{ top: popoverPos.top, left: popoverPos.left }}
                        className="fixed z-[180] pointer-events-auto"
                    >
                        <div className="relative">
                            {/* Left Speech-Bubble Arrow ("Globo") */}
                            <span
                                style={{ top: popoverPos.arrowTop - 6 }}
                                className={`absolute -left-[6px] w-3 h-3 rotate-45 border-l border-b ${
                                    hasAlert
                                        ? isCriticalAlert
                                            ? 'bg-white dark:bg-slate-900 border-rose-300 dark:border-rose-700'
                                            : 'bg-white dark:bg-slate-900 border-amber-300 dark:border-amber-700'
                                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                                }`}
                            />

                            <div
                                className={`bg-white dark:bg-slate-900 rounded-xl shadow-[0_18px_42px_-10px_rgba(15,23,42,0.28)] border overflow-hidden max-h-[calc(100vh-28px)] flex flex-col ${
                                    hasAlert
                                        ? isCriticalAlert
                                            ? 'w-[340px] border-rose-300 dark:border-rose-700'
                                            : 'w-[340px] border-amber-300 dark:border-amber-700'
                                        : 'w-[264px] border-slate-200 dark:border-slate-700'
                                }`}
                            >
                                {/* Alert Header & Detailed Discrepancy List */}
                                {hasAlert && healthAlert && (
                                    <div
                                        className={`px-3.5 py-2.5 border-b ${
                                            isCriticalAlert
                                                ? 'bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-800/70'
                                                : 'bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800/70'
                                        }`}
                                    >
                                        <div className="flex items-start gap-2">
                                            <span
                                                className={`mt-0.5 p-1 rounded-md shrink-0 ${
                                                    isCriticalAlert
                                                        ? 'bg-rose-600 text-white'
                                                        : 'bg-amber-500 text-white'
                                                }`}
                                            >
                                                {healthAlert.emailBlocked ? (
                                                    <MailWarning size={13} />
                                                ) : (
                                                    <AlertTriangle size={13} />
                                                )}
                                            </span>
                                            <div className="min-w-0">
                                                <p
                                                    className={`text-xs font-bold leading-snug ${
                                                        isCriticalAlert
                                                            ? 'text-rose-900 dark:text-rose-200'
                                                            : 'text-amber-900 dark:text-amber-200'
                                                    }`}
                                                >
                                                    {healthAlert.emailBlocked
                                                        ? t('planner.health.popover_header_email')
                                                        : t('planner.health.popover_header_hr')}
                                                </p>
                                                <p
                                                    className={`text-[11px] leading-snug mt-0.5 ${
                                                        isCriticalAlert
                                                            ? 'text-rose-700/90 dark:text-rose-300/90'
                                                            : 'text-amber-800/90 dark:text-amber-300/90'
                                                    }`}
                                                >
                                                    {t('planner.health.popover_subtitle')}
                                                </p>
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {hasAlert && healthAlert && (
                                    <div className="px-3.5 py-2.5 space-y-2 max-h-[260px] overflow-y-auto custom-scrollbar border-b border-slate-100 dark:border-slate-800">
                                        {healthAlert.issues.map((issue, idx) => (
                                            <div
                                                key={`${issue.code}-${idx}`}
                                                className={`rounded-lg p-2.5 border text-left ${
                                                    issue.severity === 'critical'
                                                        ? 'bg-rose-50/55 dark:bg-rose-950/25 border-rose-200/80 dark:border-rose-800/60'
                                                        : 'bg-amber-50/55 dark:bg-amber-950/25 border-amber-200/80 dark:border-amber-800/60'
                                                }`}
                                            >
                                                <div className="flex items-start gap-2">
                                                    {renderIssueIcon(issue)}
                                                    <div className="min-w-0 flex-1">
                                                        <p className="text-[12px] font-bold text-slate-900 dark:text-white leading-tight">
                                                            {isEn ? issue.titleEn : issue.titleEs}
                                                        </p>
                                                        <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-0.5 leading-snug">
                                                            {isEn ? issue.detailEn : issue.detailEs}
                                                        </p>

                                                        {/* Toast POS vs SimplifyHR comparison pills */}
                                                        {(issue.currentValue || issue.expectedValue) && issue.category !== 'email' && (
                                                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10.5px] tabular-nums">
                                                                <span className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-semibold">
                                                                    {t('planner.health.toast_label')}: {issue.currentValue || '—'}
                                                                </span>
                                                                <ArrowRight size={11} className="text-slate-400 shrink-0" />
                                                                <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-300 font-bold">
                                                                    {t('planner.health.simplify_label')}: {issue.expectedValue || '—'}
                                                                </span>
                                                            </div>
                                                        )}

                                                        {/* Suggested email fix */}
                                                        {issue.suggestedEmail && (
                                                            <div className="mt-1.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 text-[10.5px] text-emerald-800 dark:text-emerald-300 font-semibold select-all">
                                                                <span>{t('planner.health.suggested_label')}:</span>
                                                                <span className="underline">{issue.suggestedEmail}</span>
                                                            </div>
                                                        )}

                                                        <p className="text-[10.5px] font-semibold text-slate-700 dark:text-slate-200 mt-1.5 leading-snug">
                                                            <span className="text-slate-500 dark:text-slate-400 font-medium">
                                                                {t('planner.health.action_label')}:{' '}
                                                            </span>
                                                            {isEn ? issue.actionEn : issue.actionEs}
                                                        </p>
                                                    </div>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}

                                {/* Standard Contact Info Footer (100% preserved) */}
                                <div className="p-3.5">
                                    <div className="flex items-center gap-2.5 mb-2.5 pb-2 border-b border-slate-100 dark:border-slate-800">
                                        <div
                                            className="w-8 h-8 rounded-full flex items-center justify-center font-semibold text-xs shrink-0 border"
                                            style={{
                                                backgroundColor: `${primaryColor}14`,
                                                color: primaryColor,
                                                borderColor: `${primaryColor}30`
                                            }}
                                        >
                                            {initials}
                                        </div>
                                        <div className="min-w-0">
                                            <h4 className="font-semibold text-slate-900 dark:text-white text-[13px] leading-tight truncate">
                                                {emp.first_name} {emp.last_name}
                                            </h4>
                                            {getEmployeeWageRate() !== null && !isPureManager && (
                                                <p className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
                                                    {t('planner.payrate')}: ${Number(getEmployeeWageRate()).toFixed(2)}/hr
                                                </p>
                                            )}
                                        </div>
                                    </div>
                                    <div className="space-y-1.5">
                                        <div
                                            className={`flex items-center gap-2 text-xs ${
                                                healthAlert?.emailBlocked
                                                    ? 'text-rose-700 dark:text-rose-300 font-semibold'
                                                    : 'text-slate-600 dark:text-slate-300'
                                            }`}
                                        >
                                            {healthAlert?.emailBlocked ? (
                                                <MailWarning size={13} className="text-rose-500 shrink-0" />
                                            ) : (
                                                <Mail size={13} className="text-slate-400 shrink-0" />
                                            )}
                                            <span className="truncate select-all">
                                                {emp.email || t('planner.health.no_email_short')}
                                            </span>
                                        </div>
                                        <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                                            <Phone size={13} className="text-slate-400 shrink-0" />
                                            <span className="select-all tabular-nums">
                                                {emp.phone || t('planner.health.no_phone_short')}
                                            </span>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>,
                    document.body
                )}
            </td>

            {/* 7 Day Cells */}
            {weekDays.map((day: Date, dayIdx: number) => {
                const dayISO = formatDateISO(day)
                const isWeekend = dayIdx >= 5
                const isToday = dayISO === todayISO
                const cellShifts = [...(getShiftsForCell(emp.id, day) || [])].sort(
                    (a: any, b: any) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime()
                )
                const cellDateStr = cellShifts[0]?.shift_date
                const dayPunches = (punches && punches.length > 0 && cellDateStr)
                    ? punches.filter((p: any) => p.employee_toast_guid === emp.toast_guid && p.business_date === cellDateStr)
                    : []

                // Map each punch to the closest shift in the cell so split shifts don't duplicate morning punches on evening shifts
                const punchesByShiftId = new Map<string, any[]>()
                if (cellShifts.length === 1 && dayPunches.length > 0) {
                    punchesByShiftId.set(String(cellShifts[0].id), [dayPunches[0]])
                } else if (cellShifts.length > 1 && dayPunches.length > 0) {
                    dayPunches.forEach((p: any) => {
                        const pMs = p.clock_in ? new Date(p.clock_in).getTime() : NaN
                        let bestShift = cellShifts[0]
                        if (Number.isFinite(pMs)) {
                            let bestDiff = Infinity
                            for (const cs of cellShifts) {
                                const diff = Math.abs(new Date(cs.start_time).getTime() - pMs)
                                if (diff < bestDiff) {
                                    bestDiff = diff
                                    bestShift = cs
                                }
                            }
                        }
                        const key = String(bestShift.id)
                        punchesByShiftId.set(key, [...(punchesByShiftId.get(key) || []), p])
                    })
                }

                return (
                    <td
                        key={`${emp.id}-${dayISO}`}
                        className={`group/cell border-r border-b p-1.5 relative transition-colors align-top ${
                            isToday
                                ? 'bg-blue-50/45 dark:bg-blue-950/20 border-r-blue-200/80 dark:border-r-blue-900/60 border-b-slate-200/80 dark:border-b-slate-800/90 shadow-[inset_1px_0_0_rgba(37,99,235,0.14),inset_-1px_0_0_rgba(37,99,235,0.14)]'
                                : isWeekend
                                    ? 'bg-slate-50/45 dark:bg-slate-900/20 border-slate-200/80 dark:border-slate-800/90'
                                    : 'bg-transparent border-slate-200/80 dark:border-slate-800/90'
                        }`}
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={(e) => handleDrop(e, emp.id, day)}
                    >
                        <div className="w-full min-h-[56px] h-full flex flex-col gap-1">
                            {cellShifts.map((shift: any) => {
                                const job = jobs.find((j: any) => String(j.id) === String(shift.job_id))
                                const jobTitle = job?.title || (isEn ? 'Role' : 'Rol')
                                const roleColor = stringToColor(jobTitle)
                                const sStats = weeklyStats[shift.id] || { totalOT: 0, dailyOT: 0, weeklyOT: 0 }
                                const isPublished = shift.status === 'published'

                                // Live Punch Match
                                const matchedPunch = (punchesByShiftId.get(String(shift.id)) || [])[0] || null
                                const formatRealTime = (isoString?: string) => (isoString ? formatTime12h(isoString) : null)
                                const realIn = formatRealTime(matchedPunch?.clock_in)
                                const realOut = formatRealTime(matchedPunch?.clock_out)
                                const sortedBreaks =
                                    matchedPunch?.breaks && Array.isArray(matchedPunch.breaks) && matchedPunch.breaks.length > 0
                                        ? [...matchedPunch.breaks].sort(
                                              (a: any, b: any) => new Date(a.inDate).getTime() - new Date(b.inDate).getTime()
                                          )
                                        : []

                                return (
                                    <div
                                        key={shift.id}
                                        draggable
                                        onDragStart={(e) => handleDragStart(e, shift)}
                                        onClick={() => setModalConfig({ isOpen: true, data: shift, targetDate: day, targetEmpId: emp.id })}
                                        className={`relative overflow-hidden rounded-md border pl-2.5 pr-2 py-1.5 cursor-grab active:cursor-grabbing transition-colors group/card select-none ${
                                            isPublished
                                                ? 'bg-white dark:bg-slate-800/90 border-slate-200/90 dark:border-slate-700/80 hover:border-slate-300 dark:hover:border-slate-500 shadow-[0_1px_2px_rgba(15,23,42,0.04)]'
                                                : 'bg-amber-50/50 dark:bg-amber-950/20 border-dashed border-amber-400/90 dark:border-amber-600/70 hover:border-amber-500'
                                        }`}
                                        style={
                                            isPublished
                                                ? { backgroundColor: `${roleColor}0A` }
                                                : undefined
                                        }
                                    >
                                        {/* Crisp internal 3px vertical role stripe (no curved parenthesis artifact) */}
                                        <span
                                            className="absolute inset-y-0 left-0 w-[3px]"
                                            style={{ backgroundColor: roleColor }}
                                        />

                                        <div className="flex flex-col gap-0.5 min-w-0">
                                            {/* Scheduled time row */}
                                            <div className="flex items-center justify-between gap-1 min-w-0">
                                                <span
                                                    className={`text-[12px] font-semibold leading-tight tracking-tight tabular-nums truncate ${
                                                        isPublished
                                                            ? 'text-slate-900 dark:text-slate-100'
                                                            : 'text-slate-700 dark:text-slate-200'
                                                    }`}
                                                >
                                                    {formatTime12h(shift.start_time)} – {formatTime12h(shift.end_time)}
                                                </span>
                                                {!isPublished && (
                                                    <span
                                                        className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"
                                                        title={t('planner.header.draft_label')}
                                                    />
                                                )}
                                            </div>

                                            {/* Dedicated Overtime pill row (never overflows or clips) */}
                                            {sStats.totalOT > 0 && (
                                                <div className="mt-0.5">
                                                    <span
                                                        className="inline-flex items-center px-1.5 py-px rounded text-[10px] font-semibold tabular-nums bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border border-rose-200/80 dark:border-rose-800/60 leading-tight"
                                                        title="Overtime"
                                                    >
                                                        {sStats.totalOT.toFixed(1)}h OT
                                                    </span>
                                                </div>
                                            )}

                                            {/* Actual Toast punch + breaks */}
                                            {(realIn || realOut || sortedBreaks.length > 0) && (
                                                <div className="mt-1 pt-1 border-t border-slate-200/70 dark:border-slate-700/70 flex flex-col gap-0.5 min-w-0">
                                                    {(realIn || realOut) && (
                                                        <div
                                                            className="flex items-center gap-1 text-[10.5px] font-medium text-sky-700 dark:text-sky-400 tabular-nums leading-tight min-w-0"
                                                            title={isEn ? 'Actual Clock In / Out' : 'Entrada / Salida Real'}
                                                        >
                                                            <span className="w-1.5 h-1.5 rounded-full bg-sky-500/80 shrink-0" />
                                                            <span className="truncate">
                                                                {realIn || '--'} – {realOut || '--'}
                                                            </span>
                                                        </div>
                                                    )}

                                                    {sortedBreaks.map((rk: any, idx: number) => {
                                                        const bIn = formatRealTime(rk.inDate)
                                                        const bOut = formatRealTime(rk.outDate)
                                                        if (!bIn) return null
                                                        const typeLabel = rk.paid ? 'BRK' : 'LUN'
                                                        const tagColor = rk.paid
                                                            ? 'text-amber-600 dark:text-amber-400'
                                                            : 'text-blue-600 dark:text-blue-400'
                                                        return (
                                                            <div
                                                                key={idx}
                                                                className="flex items-center gap-1 text-[10px] text-slate-500 dark:text-slate-400 tabular-nums leading-tight min-w-0"
                                                                title={rk.paid ? (isEn ? 'Break (Paid)' : 'Break (Pagado)') : (isEn ? 'Lunch (Unpaid)' : 'Lunch (No Pagado)')}
                                                            >
                                                                <span className={`font-semibold text-[9px] w-[22px] shrink-0 ${tagColor}`}>
                                                                    {typeLabel}
                                                                </span>
                                                                <span className="truncate">
                                                                    {bIn}–{bOut || '--'}
                                                                </span>
                                                            </div>
                                                        )
                                                    })}
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                )
                            })}

                            {/* Add Shift Button (always accessible for empty cells & split shifts) */}
                            <button
                                type="button"
                                onClick={(e) => {
                                    e.stopPropagation()
                                    setModalConfig({ isOpen: true, data: null, targetDate: day, targetEmpId: emp.id })
                                }}
                                title={cellShifts.length > 0 ? t('planner.mobile.add_second_shift') : t('planner.mobile.assign_shift')}
                                className={`w-full rounded-md flex items-center justify-center transition-colors cursor-pointer ${
                                    cellShifts.length > 0
                                        ? 'h-5 text-slate-300 dark:text-slate-600 opacity-0 group-hover/cell:opacity-100 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-blue-600 dark:hover:text-blue-400'
                                        : 'flex-1 min-h-[54px] text-transparent group-hover/cell:text-slate-400 hover:bg-slate-100/70 dark:hover:bg-slate-800/50 hover:!text-blue-600 dark:hover:!text-blue-400'
                                }`}
                            >
                                <Plus size={cellShifts.length > 0 ? 12 : 16} />
                            </button>
                        </div>
                    </td>
                )
            })}
        </Reorder.Item>
    )
}
