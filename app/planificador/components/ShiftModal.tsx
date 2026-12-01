/**
 * @module app/planificador/components/ShiftModal
 * @description Modal dialog for creating and editing shifts in the Tacos Gavilan schedule planner.
 * Features 7-day multi-day batch assignment, allowing restaurant managers to assign the exact
 * same shift schedule across multiple selected days of the week in a single click or tap.
 * 
 * @businessRules
 * - Workday starts at 6:00 AM and ends at 5:59 AM next day.
 * - PM shift starts at 5:00 PM per corporate standard.
 * - Employees can only be scheduled for job roles configured for them in Toast POS.
 * - Multi-day selector defaults to the day clicked by the manager, but allows toggling any of the 7 week days.
 * - Quick presets allow 1-tap selection of weekdays (Lun-Vie), weekends (Sáb-Dom), or all week.
 * - Supports multiple shifts on the same day (split shifts / 2nd shift) per employee while blocking overlapping time intervals.
 * - Full bilingual support (Spanish/English) using useLanguage().
 * 
 * @dataFlow
 * Planner page -> ShiftModal (employees, jobs, weekDays, existingShifts) -> onSave(shift | shifts[])
 * 
 * @notes
 * - Solves the friction of having to repeatedly copy or recreate the same shift day-by-day.
 * - Automatically adjusts button label to indicate the exact number of shifts being created (e.g. "Guardar 5 Turnos").
 * - Fixed Create Mode bug where adding a 2nd shift on the same day overwrote the 1st shift's ID instead of inserting a new shift.
 * - [2026-11-27] Decoupled form-initialization effect from background `existingShifts` Realtime updates via ref so open edits
 *   never reset mid-edit; fixed past-midnight `00:00..05:59` business-date resolution in Edit Mode & `resetToDefaultDay`;
 *   fixed Edit Mode day-move via `resolveEditShiftIdsForDays` so toggling off original day + picking a new day moves the shift
 *   instead of leaving an orphan; synced `jobId` when changing employee in Edit Mode.
 */

'use client'

import React, { useState, useEffect, useMemo, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { X, Trash2, Calendar, Clock, Check, Sparkles } from 'lucide-react'
import {
    toast,
    formatDateISO,
    formatTime12h,
    addDays,
    getMonday,
    getLAHoursMinutes,
    getBusinessDateISOFromTimestamp,
    buildShiftTimestampsForBusinessDate,
    findOverlappingShift,
    resolveEditShiftIdsForDays
} from '../lib/utils'
import { useLanguage } from '@/lib/i18n'

interface ShiftModalProps {
    isOpen: boolean
    onClose: () => void
    onSave: (shift: any | any[]) => void | Promise<void>
    onDelete: (id: string) => void | Promise<void>
    initialData?: any
    employees: any[]
    jobs: any[]
    defaultDate?: Date | string
    defaultEmpId?: string
    weekDays?: Date[]
    existingShifts?: any[]
}

export function ShiftModal({
    isOpen,
    onClose,
    onSave,
    onDelete,
    initialData,
    employees,
    jobs,
    defaultDate,
    defaultEmpId,
    weekDays,
    existingShifts = []
}: ShiftModalProps) {
    const { t, language } = useLanguage()

    const [empId, setEmpId] = useState(defaultEmpId || '')
    const [jobId, setJobId] = useState('')
    const [startTime, setStartTime] = useState('09:00')
    const [endTime, setEndTime] = useState('17:00')
    const [notes, setNotes] = useState('')
    const [isOpenShift, setIsOpenShift] = useState(false)
    const [selectedDayDates, setSelectedDayDates] = useState<string[]>([])

    // Compute the 7 calendar days of the target week
    const computedWeekDays = useMemo(() => {
        if (weekDays && weekDays.length === 7) return weekDays
        let baseDate: Date
        if (typeof defaultDate === 'string') {
            baseDate = new Date(defaultDate.includes('T') ? defaultDate : defaultDate + 'T12:00:00')
        } else if (defaultDate instanceof Date) {
            baseDate = defaultDate
        } else {
            baseDate = new Date()
        }
        const monday = getMonday(baseDate)
        return Array.from({ length: 7 }, (_, i) => addDays(monday, i))
    }, [weekDays, defaultDate])

    const existingShiftsRef = useRef(existingShifts)
    existingShiftsRef.current = existingShifts
    const jobsRef = useRef(jobs)
    jobsRef.current = jobs
    const computedWeekDaysRef = useRef(computedWeekDays)
    computedWeekDaysRef.current = computedWeekDays

    // Initialize or reset form state ONLY when modal opens or target shift/employee/date changes
    // (Decoupled from background `existingShifts` Realtime updates so user edits in progress are never wiped!)
    useEffect(() => {
        if (!isOpen) return
        const currentExistingShifts = existingShiftsRef.current
        const currentJobs = jobsRef.current
        const currentWeekDays = computedWeekDaysRef.current

        if (initialData) {
            // Edit Mode
            setEmpId(initialData.employee_id || '')
            setJobId(initialData.job_id || '')
            setIsOpenShift(initialData.is_open || !initialData.employee_id)
            setNotes(initialData.notes || '')

            setStartTime(getLAHoursMinutes(initialData.start_time).hhmm)
            setEndTime(getLAHoursMinutes(initialData.end_time).hhmm)

            const initialDateStr = initialData.shift_date || getBusinessDateISOFromTimestamp(initialData.start_time)
            setSelectedDayDates([initialDateStr])
        } else {
            // Create Mode (supports 1st shift OR 2nd/3rd split shift on the same day)
            let initialDateStr = ''
            if (defaultDate) {
                const d = typeof defaultDate === 'string'
                    ? new Date(defaultDate.includes('T') ? defaultDate : defaultDate + 'T12:00:00')
                    : defaultDate
                initialDateStr = formatDateISO(d)
            } else if (currentWeekDays[0]) {
                initialDateStr = formatDateISO(currentWeekDays[0])
            }

            const dayExisting = (defaultEmpId && initialDateStr && Array.isArray(currentExistingShifts))
                ? currentExistingShifts
                    .filter((s: any) => !s.is_open && String(s.employee_id) === String(defaultEmpId) && s.shift_date === initialDateStr)
                    .sort((a: any, b: any) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime())
                : []

            setEmpId(defaultEmpId || '')
            setIsOpenShift(!defaultEmpId)
            setNotes('')

            if (dayExisting.length > 0) {
                const lastShift = dayExisting[dayExisting.length - 1]
                setJobId(lastShift.job_id || (currentJobs.length > 0 ? currentJobs[0].id : ''))
                const lastEndLA = getLAHoursMinutes(lastShift.end_time)
                const lastEndMs = new Date(lastShift.end_time).getTime()

                if (lastEndLA.hour >= 6 && lastEndLA.hour < 16) {
                    setStartTime('17:00')
                    setEndTime('22:00')
                } else if (lastEndLA.hour >= 16 && lastEndLA.hour <= 20) {
                    const sugStartMs = lastEndMs + 60 * 60 * 1000
                    const sugEndMs = sugStartMs + 4 * 60 * 60 * 1000
                    setStartTime(getLAHoursMinutes(new Date(sugStartMs)).hhmm)
                    setEndTime(getLAHoursMinutes(new Date(sugEndMs)).hhmm)
                } else {
                    const sugStartMs = lastEndMs + 30 * 60 * 1000
                    const sugEndMs = sugStartMs + 4 * 60 * 60 * 1000
                    setStartTime(getLAHoursMinutes(new Date(sugStartMs)).hhmm)
                    setEndTime(getLAHoursMinutes(new Date(sugEndMs)).hhmm)
                }
            } else {
                setJobId(currentJobs.length > 0 ? currentJobs[0].id : '')
                setStartTime('09:00')
                setEndTime('17:00')
            }

            setSelectedDayDates(initialDateStr ? [initialDateStr] : [])
        }
    }, [isOpen, initialData, defaultEmpId, defaultDate])

    // Constraint Logic: Compute Available Jobs for selected Employee
    const availableJobs = useMemo(() => {
        if (isOpenShift || !empId) return jobs

        const emp = employees.find((e: any) => String(e.id) === String(empId))
        if (!emp) return jobs

        const validGuids = new Set<string>()
        if (emp.wage_data && Array.isArray(emp.wage_data)) {
            emp.wage_data.forEach((w: any) => validGuids.add(w.job_guid))
        }
        if (emp.job_references && Array.isArray(emp.job_references)) {
            emp.job_references.forEach((r: any) => validGuids.add(r.guid))
        }

        const filtered = jobs.filter((j: any) => validGuids.has(j.guid) || validGuids.has(j.id))
        const result = filtered.length > 0 ? [...filtered] : [...jobs]

        // In Edit Mode for the same employee, keep existing shift job visible even if legacy Toast job_references changed
        if (initialData?.job_id && String(empId) === String(initialData.employee_id || '')) {
            const hasInitialJob = result.some((j: any) => String(j.id) === String(initialData.job_id))
            if (!hasInitialJob) {
                const origJob = jobs.find((j: any) => String(j.id) === String(initialData.job_id))
                if (origJob) result.unshift(origJob)
            }
        }

        return result
    }, [empId, isOpenShift, employees, jobs, initialData])

    // Auto-select first valid job when employee changes (works in both Create Mode and Edit Mode reassignment!)
    useEffect(() => {
        if (!isOpen || availableJobs.length === 0) return
        const isValid = availableJobs.some((j: any) => String(j.id) === String(jobId))
        if (!isValid) {
            setJobId(availableJobs[0].id)
        }
    }, [empId, availableJobs, isOpen, jobId])

    // Day Toggle Handler
    const toggleDay = (dStr: string) => {
        setSelectedDayDates(prev => {
            if (prev.includes(dStr)) {
                if (prev.length === 1) {
                    toast.error(t('planner.modal_shift.select_day_error'))
                    return prev
                }
                return prev.filter(d => d !== dStr)
            } else {
                return [...prev, dStr].sort()
            }
        })
    }

    // Quick Day Preset Helpers
    const selectWeekdays = () => {
        const monToFri = computedWeekDays.slice(0, 5).map(d => formatDateISO(d))
        setSelectedDayDates(monToFri)
    }

    const selectWeekend = () => {
        const satSun = computedWeekDays.slice(5, 7).map(d => formatDateISO(d))
        setSelectedDayDates(satSun)
    }

    const selectAllWeek = () => {
        const allDays = computedWeekDays.map(d => formatDateISO(d))
        setSelectedDayDates(allDays)
    }

    const resetToDefaultDay = () => {
        let initialDateStr = ''
        if (initialData) {
            initialDateStr = initialData.shift_date || (initialData.start_time ? getBusinessDateISOFromTimestamp(initialData.start_time) : '')
        } else if (defaultDate) {
            const d = typeof defaultDate === 'string'
                ? new Date(defaultDate.includes('T') ? defaultDate : defaultDate + 'T12:00:00')
                : defaultDate
            initialDateStr = formatDateISO(d)
        } else if (computedWeekDays[0]) {
            initialDateStr = formatDateISO(computedWeekDays[0])
        }
        setSelectedDayDates(initialDateStr ? [initialDateStr] : [])
    }

    // Submit Handler: Saves single or multiple shifts
    const currentDayExistingShifts = useMemo(() => {
        if (isOpenShift || !empId || selectedDayDates.length !== 1 || !Array.isArray(existingShifts)) return []
        const targetDay = selectedDayDates[0]
        return existingShifts
            .filter((s: any) => !s.is_open && String(s.employee_id) === String(empId) && s.shift_date === targetDay && (!initialData || String(s.id) !== String(initialData.id)))
            .sort((a: any, b: any) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime())
    }, [isOpenShift, empId, selectedDayDates, existingShifts, initialData])

    const handleSubmit = () => {
        if (!jobId) return toast.error(t('planner.modal_shift.select_role_error'))
        if (!isOpenShift && !empId) return toast.error(t('planner.modal_shift.select_emp_error'))
        if (selectedDayDates.length === 0) return toast.error(t('planner.modal_shift.select_day_error'))
        if (startTime === endTime) return toast.error(t('planner.modal_shift.zero_duration_error'))

        const shiftsToSave: any[] = []
        const resolvedDays = resolveEditShiftIdsForDays({ selectedDayDates, initialData })

        for (const { dateStr: dStr, shiftId } of resolvedDays) {
            const { start, end } = buildShiftTimestampsForBusinessDate(dStr, startTime, endTime)

            const conflict = findOverlappingShift(existingShifts || [], {
                employee_id: isOpenShift ? null : empId,
                is_open: isOpenShift,
                start_time: start,
                end_time: end,
                excludeId: shiftId || null
            })

            if (conflict) {
                const conflictTime = `${formatTime12h(conflict.start_time)} - ${formatTime12h(conflict.end_time)}`
                toast.error(t('planner.modal_shift.overlap_error').replace('{time}', conflictTime))
                return
            }

            shiftsToSave.push({
                id: shiftId,
                employee_id: isOpenShift ? null : empId,
                job_id: jobId,
                start_time: start.toISOString(),
                end_time: end.toISOString(),
                shift_date: dStr,
                is_open: isOpenShift,
                notes,
                status: 'draft' // Any shift created or edited via ShiftModal is a draft until published
            })
        }

        if (shiftsToSave.length === 1) {
            onSave(shiftsToSave[0])
        } else {
            onSave(shiftsToSave)
        }
        onClose()
    }

    if (!isOpen) return null

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 backdrop-blur-[2px] p-3 sm:p-4">
            <motion.div
                initial={{ opacity: 0, scale: 0.97, y: 8 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.97, y: 8 }}
                transition={{ duration: 0.14 }}
                className="bg-white dark:bg-[#0F172A] rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden border border-slate-200 dark:border-slate-800 flex flex-col max-h-[92vh]"
            >
                {/* MODAL HEADER */}
                <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center bg-white dark:bg-[#0F172A] shrink-0">
                    <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-600 dark:text-slate-300 shrink-0">
                            <Calendar size={16} />
                        </div>
                        <h3 className="font-semibold text-base text-slate-900 dark:text-white tracking-tight">
                            {initialData ? t('planner.modal_shift.edit_title') : t('planner.modal_shift.new_title')}
                        </h3>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors cursor-pointer"
                        aria-label={t('planner.modal_shift.close_modal')}
                    >
                        <X size={18} />
                    </button>
                </div>

                {/* MODAL BODY (SCROLLABLE) */}
                <div className="p-5 space-y-4 overflow-y-auto custom-scrollbar flex-1">
                    {/* Open Shift Checkbox */}
                    <div className="flex items-center gap-2.5 bg-slate-50 dark:bg-slate-900/70 px-3 py-2.5 rounded-lg border border-slate-200/80 dark:border-slate-800">
                        <input
                            type="checkbox"
                            id="isOpenShift"
                            checked={isOpenShift}
                            onChange={(e) => setIsOpenShift(e.target.checked)}
                            className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                        />
                        <label htmlFor="isOpenShift" className="text-xs font-medium text-slate-700 dark:text-slate-300 select-none cursor-pointer">
                            {t('planner.modal_shift.open_shift')}
                        </label>
                    </div>

                    {/* Employee Selector */}
                    {!isOpenShift && (
                        <div>
                            <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                                {t('planner.modal_shift.employee')}
                            </label>
                            <select
                                value={empId}
                                onChange={(e) => setEmpId(e.target.value)}
                                className="w-full h-10 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 cursor-pointer"
                            >
                                <option value="">{t('planner.modal_shift.select_employee')}</option>
                                {employees.map((e: any) => (
                                    <option key={e.id} value={e.id}>
                                        {e.chosen_name || e.first_name} {e.last_name}
                                    </option>
                                ))}
                            </select>
                        </div>
                    )}

                    {/* Job Role Selector */}
                    <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                            {t('planner.modal_shift.role')}
                        </label>
                        <select
                            value={jobId}
                            onChange={(e) => setJobId(e.target.value)}
                            className="w-full h-10 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 cursor-pointer"
                        >
                            {availableJobs.map((j: any) => (
                                <option key={j.id} value={j.id}>{j.title}</option>
                            ))}
                        </select>
                    </div>

                    {/* Existing Split-Shift Context Banner */}
                    {currentDayExistingShifts.length > 0 && (
                        <div className="px-3 py-2 rounded-lg bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200/80 dark:border-blue-800/60 text-xs font-medium text-blue-800 dark:text-blue-200 flex items-center gap-2">
                            <Clock size={14} className="text-blue-600 dark:text-blue-400 shrink-0" />
                            <span className="tabular-nums">
                                {t('planner.modal_shift.existing_day_shifts_banner').replace(
                                    '{shifts}',
                                    currentDayExistingShifts.map((s: any) => `${formatTime12h(s.start_time)} - ${formatTime12h(s.end_time)}`).join(', ')
                                )}
                            </span>
                        </div>
                    )}

                    {/* Time Pickers (Start / End) */}
                    <div className="grid grid-cols-2 gap-3">
                        <div>
                            <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                                {t('planner.modal_shift.start')}
                            </label>
                            <input
                                type="time"
                                value={startTime}
                                onChange={(e) => setStartTime(e.target.value)}
                                className="w-full h-10 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-semibold tabular-nums text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                            />
                        </div>
                        <div>
                            <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                                {t('planner.modal_shift.end')}
                            </label>
                            <input
                                type="time"
                                value={endTime}
                                onChange={(e) => setEndTime(e.target.value)}
                                className="w-full h-10 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-semibold tabular-nums text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                            />
                        </div>
                    </div>

                    {/* MULTI-DAY BATCH ASSIGNMENT SECTION */}
                    <div className="pt-1">
                        <div className="flex items-center justify-between mb-2">
                            <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
                                {t('planner.modal_shift.assign_days')}
                            </label>
                            <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 tabular-nums">
                                {selectedDayDates.length} {language === 'en'
                                    ? (selectedDayDates.length === 1 ? 'day' : 'days')
                                    : (selectedDayDates.length === 1 ? 'día' : 'días')}
                            </span>
                        </div>

                        {/* 7-DAY PILL TOGGLES */}
                        <div className="grid grid-cols-7 gap-1.5">
                            {computedWeekDays.map((dayDate) => {
                                const dStr = formatDateISO(dayDate)
                                const isSelected = selectedDayDates.includes(dStr)
                                const dayName = dayDate.toLocaleDateString(language === 'en' ? 'en-US' : 'es-ES', { timeZone: 'America/Los_Angeles', weekday: 'short' }).replace('.', '').slice(0, 3)
                                const dayNum = Number(dStr.slice(8, 10))
                                const hasExistingShift = Boolean(existingShifts?.some((s: any) =>
                                    (isOpenShift ? s.is_open : String(s.employee_id) === String(empId)) && s.shift_date === dStr && (!initialData || String(s.id) !== String(initialData.id))
                                ))

                                return (
                                    <button
                                        key={dStr}
                                        type="button"
                                        onClick={() => toggleDay(dStr)}
                                        className={`flex flex-col items-center py-2 px-1 rounded-lg transition-colors border text-center relative select-none cursor-pointer ${
                                            isSelected
                                                ? 'bg-slate-900 dark:bg-blue-600 text-white border-slate-900 dark:border-blue-600 font-semibold'
                                                : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 hover:border-slate-300'
                                        }`}
                                    >
                                        {hasExistingShift && (
                                            <div
                                                className={`absolute top-1 right-1 w-1.5 h-1.5 rounded-full ${isSelected ? 'bg-amber-300' : 'bg-amber-500'}`}
                                                title={t('planner.modal_shift.already_has_shift_tip')}
                                            />
                                        )}
                                        <span className="text-[10px] uppercase font-medium tracking-tight opacity-80">{dayName}</span>
                                        <span className="text-sm font-semibold tabular-nums leading-none mt-1">{dayNum}</span>
                                    </button>
                                )
                            })}
                        </div>

                        {/* SHORTCUT PILLS */}
                        <div className="flex items-center gap-1.5 mt-2.5 overflow-x-auto no-scrollbar">
                            <button
                                type="button"
                                onClick={selectWeekdays}
                                className="px-2.5 py-1 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 rounded-md text-[11px] font-medium border border-slate-200 dark:border-slate-700 transition-colors cursor-pointer"
                            >
                                {t('planner.modal_shift.weekdays')}
                            </button>
                            <button
                                type="button"
                                onClick={selectWeekend}
                                className="px-2.5 py-1 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 rounded-md text-[11px] font-medium border border-slate-200 dark:border-slate-700 transition-colors cursor-pointer"
                            >
                                {t('planner.modal_shift.weekend')}
                            </button>
                            <button
                                type="button"
                                onClick={selectAllWeek}
                                className="px-2.5 py-1 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 rounded-md text-[11px] font-medium border border-slate-200 dark:border-slate-700 transition-colors cursor-pointer"
                            >
                                {t('planner.modal_shift.all_week')}
                            </button>
                            <button
                                type="button"
                                onClick={resetToDefaultDay}
                                className="px-2 py-1 text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 rounded-md text-[11px] font-medium transition-colors ml-auto cursor-pointer"
                            >
                                {language === 'en' ? 'Reset' : 'Restablecer'}
                            </button>
                        </div>
                    </div>

                    {/* Notes Textarea */}
                    <div>
                        <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1.5">
                            {t('planner.modal_shift.notes')}
                        </label>
                        <textarea
                            rows={2}
                            value={notes}
                            onChange={(e) => setNotes(e.target.value)}
                            className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 resize-none"
                            placeholder={t('planner.modal_shift.notes_placeholder')}
                        />
                    </div>
                </div>

                {/* MODAL FOOTER */}
                <div className="px-5 py-3.5 bg-slate-50 dark:bg-[#111827] border-t border-slate-200 dark:border-slate-800 flex justify-between items-center shrink-0">
                    {initialData ? (
                        <button
                            type="button"
                            onClick={() => { onDelete(initialData.id); onClose() }}
                            className="h-9 px-3 text-rose-600 hover:text-rose-700 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                        >
                            <Trash2 size={15} />
                            <span>{t('planner.modal_shift.delete')}</span>
                        </button>
                    ) : (
                        <div />
                    )}

                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={onClose}
                            className="h-9 px-4 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg transition-colors cursor-pointer"
                        >
                            {t('planner.modal_shift.cancel')}
                        </button>
                        <button
                            type="button"
                            onClick={handleSubmit}
                            className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500 rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer"
                        >
                            <span>
                                {selectedDayDates.length > 1
                                    ? t('planner.modal_shift.save_multiple').replace('{n}', String(selectedDayDates.length))
                                    : t('planner.modal_shift.save_single')
                                }
                            </span>
                        </button>
                    </div>
                </div>
            </motion.div>
        </div>
    )
}
