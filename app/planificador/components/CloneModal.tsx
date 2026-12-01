'use client'

import React, { useState, useEffect } from 'react'
import { motion } from 'framer-motion'
import { Copy, X, Calendar, AlertTriangle, Check, Loader2 } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { addCalendarDaysISO, formatDateISO, formatDateNice, getMonday, laWallClockToDate } from '../lib/utils'

export function CloneModal({
    isOpen,
    onClose,
    onConfirm,
    weekStart,
    isProcessing
}: {
    isOpen: boolean
    onClose: () => void
    onConfirm: (sourceWeekStart: Date, overwrite: boolean) => Promise<void>
    weekStart: Date
    isProcessing: boolean
}) {
    const { t, language } = useLanguage()
    const [selectedOption, setSelectedOption] = useState<string>('7') // '7', '14', '21', '28', 'custom'
    const [customDate, setCustomDate] = useState<string>('')
    const [overwriteMode, setOverwriteMode] = useState<boolean>(true) // default to overwrite

    useEffect(() => {
        if (isOpen) {
            setSelectedOption('7')
            setCustomDate('')
            setOverwriteMode(true)
        }
    }, [isOpen])

    if (!isOpen) return null

    const weekStartISO = formatDateISO(weekStart)
    const getSourceWeekStart = (): Date => {
        if (selectedOption === 'custom') {
            if (!customDate) return laWallClockToDate(addCalendarDaysISO(weekStartISO, -7), 12, 0)
            return getMonday(laWallClockToDate(customDate, 12, 0))
        }
        const offsetDays = parseInt(selectedOption, 10)
        return laWallClockToDate(addCalendarDaysISO(weekStartISO, -offsetDays), 12, 0)
    }

    const sourceWeekStart = getSourceWeekStart()
    const sourceWeekStartISO = formatDateISO(sourceWeekStart)
    const sourceWeekEndISO = addCalendarDaysISO(sourceWeekStartISO, 6)
    const locale = language === 'en' ? 'en-US' : 'es-ES'

    const handleConfirm = async () => {
        await onConfirm(sourceWeekStart, overwriteMode)
    }

    return (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-950/50 backdrop-blur-[2px] p-4">
            <motion.div
                initial={{ opacity: 0, scale: 0.97, y: 10 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.97, y: 10 }}
                transition={{ duration: 0.15 }}
                className="bg-white dark:bg-[#0F172A] rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden border border-slate-200 dark:border-slate-800"
            >
                {/* Header */}
                <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                        <div className="w-9 h-9 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0">
                            <Copy size={17} />
                        </div>
                        <div className="min-w-0">
                            <h3 className="text-base font-semibold text-slate-900 dark:text-white leading-tight truncate">
                                {t('planner.modals.clone.title')}
                            </h3>
                            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                                {t('planner.modals.clone.subtitle')}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={isProcessing}
                        className="w-8 h-8 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors cursor-pointer shrink-0"
                    >
                        <X size={18} />
                    </button>
                </div>

                {/* Body */}
                <div className="p-5 space-y-5">
                    {/* Source Week Select */}
                    <div className="space-y-2">
                        <label className="text-xs font-semibold text-slate-600 dark:text-slate-300 block">
                            {t('planner.modals.clone.source_label')}
                        </label>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <select
                                value={selectedOption}
                                onChange={(e) => setSelectedOption(e.target.value)}
                                disabled={isProcessing}
                                className="w-full h-10 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-3 text-sm font-medium text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 cursor-pointer"
                            >
                                <option value="7">{t('planner.modals.clone.weeks_1')}</option>
                                <option value="14">{t('planner.modals.clone.weeks_2')}</option>
                                <option value="21">{t('planner.modals.clone.weeks_3')}</option>
                                <option value="28">{t('planner.modals.clone.weeks_4')}</option>
                                <option value="custom">{t('planner.modals.clone.weeks_custom')}</option>
                            </select>

                            {selectedOption === 'custom' && (
                                <input
                                    type="date"
                                    value={customDate}
                                    onChange={(e) => setCustomDate(e.target.value)}
                                    disabled={isProcessing}
                                    className="w-full h-10 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-3 text-sm font-medium text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                                />
                            )}
                        </div>

                        {/* Calculated Source Range Info */}
                        <div className="p-3 bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 rounded-xl flex items-start gap-2.5">
                            <Calendar className="text-blue-600 dark:text-blue-400 mt-0.5 shrink-0" size={15} />
                            <div className="text-xs">
                                <p className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                                    {formatDateNice(sourceWeekStartISO, locale)} – {formatDateNice(sourceWeekEndISO, locale)}
                                </p>
                                <p className="text-slate-500 dark:text-slate-400 mt-0.5">
                                    {selectedOption === 'custom' && !customDate
                                        ? (language === 'en' ? 'Select a date to pick the source week.' : 'Selecciona una fecha para ubicar la semana.')
                                        : (language === 'en' ? 'Assigned shifts from this week will be copied as drafts.' : 'Se copiarán los turnos asignados de este periodo como borrador.')
                                    }
                                </p>
                            </div>
                        </div>
                    </div>

                    {/* Conflict Mode */}
                    <div className="space-y-2">
                        <label className="text-xs font-semibold text-slate-600 dark:text-slate-300 block">
                            {t('planner.modals.clone.conflict_label')}
                        </label>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <button
                                type="button"
                                onClick={() => setOverwriteMode(true)}
                                disabled={isProcessing}
                                className={`p-3.5 rounded-xl border text-left flex flex-col gap-2 transition-colors cursor-pointer ${
                                    overwriteMode
                                        ? 'bg-rose-50/70 dark:bg-rose-950/30 border-rose-400 dark:border-rose-700 text-rose-800 dark:text-rose-300'
                                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                                }`}
                            >
                                <AlertTriangle className={overwriteMode ? 'text-rose-600 dark:text-rose-400' : 'text-slate-400'} size={17} />
                                <p className="text-xs font-semibold leading-snug">
                                    {t('planner.modals.clone.conflict_overwrite')}
                                </p>
                            </button>

                            <button
                                type="button"
                                onClick={() => setOverwriteMode(false)}
                                disabled={isProcessing}
                                className={`p-3.5 rounded-xl border text-left flex flex-col gap-2 transition-colors cursor-pointer ${
                                    !overwriteMode
                                        ? 'bg-blue-50/70 dark:bg-blue-950/30 border-blue-500 dark:border-blue-600 text-blue-800 dark:text-blue-300'
                                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                                }`}
                            >
                                <Copy className={!overwriteMode ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400'} size={17} />
                                <p className="text-xs font-semibold leading-snug">
                                    {t('planner.modals.clone.conflict_merge')}
                                </p>
                            </button>
                        </div>
                    </div>
                </div>

                {/* Footer Actions */}
                <div className="px-5 py-3.5 bg-slate-50 dark:bg-[#111827] border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={isProcessing}
                        className="h-9 px-4 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-lg font-medium text-xs hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50 cursor-pointer"
                    >
                        {t('planner.modals.clone.cancel')}
                    </button>
                    <button
                        type="button"
                        onClick={handleConfirm}
                        disabled={isProcessing || (selectedOption === 'custom' && !customDate)}
                        className={`h-9 px-4 text-white rounded-lg font-semibold text-xs transition-colors flex items-center gap-1.5 cursor-pointer ${
                            overwriteMode
                                ? 'bg-rose-600 hover:bg-rose-700'
                                : 'bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500'
                        } disabled:opacity-50 disabled:cursor-not-allowed`}
                    >
                        {isProcessing ? (
                            <>
                                <Loader2 size={14} className="animate-spin" />
                                <span>{language === 'en' ? 'Processing...' : 'Procesando...'}</span>
                            </>
                        ) : (
                            <>
                                <Check size={14} />
                                <span>{t('planner.modals.clone.confirm')}</span>
                            </>
                        )}
                    </button>
                </div>
            </motion.div>
        </div>
    )
}
