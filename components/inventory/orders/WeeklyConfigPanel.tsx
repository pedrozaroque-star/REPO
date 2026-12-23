/**
 * @module components/inventory/orders/WeeklyConfigPanel
 * @description Panel rediseñado de **Configuración Semanal (PAR)** para `/inventory/orders`
 *              de **Tacos Gavilan**, con paleta oficial 90/8/2 (`#DA291C`, `#FFC72C`, neutros slate),
 *              celdas amplias (`min-w-[60px]` para que `145`/`660` jamás se recorten), soporte `dark:*`
 *              y paridad funcional del 100% (`handleBaseChange`/`Blur`, candado automático hacia la
 *              próxima semana, copiar día → día, copiar semana anterior, usar/recalcular PAR Ideal,
 *              guardado en vivo y cerrar semana).
 */

'use client'

import React from 'react'
import { Check, Copy, RefreshCcw, Save, X } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { addDays } from '@/app/inventory/orders/utils'
import type { OrderType } from '@/app/inventory/orders/actions'
import { cleanPackagingLabel, getCleanLeftoverTraffic } from './order-ui-helpers'

interface WeekDayItem {
    key: string
    baseField: string
    offset: number
    dateStr: string
    label: string
}

interface WeeklyConfigPanelProps {
    orderType: OrderType
    activeMonday: string
    todayStr: string
    isCurrentWeek: boolean
    loading: boolean
    savingPar: boolean
    recalculatingParIdeal: boolean
    isLiveSaving: boolean
    hasBaseChanges: boolean
    items: any[]
    bases: Record<string, any>
    originalBases: Record<string, any>
    nextWeekBases: Record<string, any>
    parIdeal: Record<string, any>
    counts: Record<string, Record<string, number>>
    weekDays: WeekDayItem[]
    fieldIndexMap: Record<string, number>
    capturedSunday: number
    weeklyRightView: 'leftovers' | 'par_ideal'
    setWeeklyRightView: (v: 'leftovers' | 'par_ideal') => void
    copySrcDay: string
    setCopySrcDay: (v: string) => void
    copyTgtDay: string
    setCopyTgtDay: (v: string) => void
    handleSavePar: () => void
    handleUndoBases: () => void
    handleCopyPreviousWeek: () => void
    handleCopyParIdeal: () => void
    handleRecalcParIdeal: () => void
    handleCopyDayPar: (src: string, tgt: string) => void
    handleCloseWeek: () => void
    handleBaseChange: (itemId: string, field: string, value: string) => void
    handleBaseBlur: (itemId: string, field: string) => void
    handleLiquidsParChange: (itemId: string, value: string) => void
    handleLiquidsParBlur: (itemId: string) => void
    handleGridKeyDown: (e: React.KeyboardEvent<HTMLInputElement>, r: number, c: number) => void
    renderItemName: (name: string, className?: string) => React.ReactNode
}

export default function WeeklyConfigPanel(props: WeeklyConfigPanelProps) {
    const { t } = useLanguage()
    const {
        orderType,
        activeMonday,
        todayStr,
        isCurrentWeek,
        loading,
        savingPar,
        recalculatingParIdeal,
        isLiveSaving,
        hasBaseChanges,
        items,
        bases,
        originalBases,
        nextWeekBases,
        parIdeal,
        counts,
        weekDays,
        fieldIndexMap,
        capturedSunday,
        weeklyRightView,
        setWeeklyRightView,
        copySrcDay,
        setCopySrcDay,
        copyTgtDay,
        setCopyTgtDay,
        handleSavePar,
        handleUndoBases,
        handleCopyPreviousWeek,
        handleCopyParIdeal,
        handleRecalcParIdeal,
        handleCopyDayPar,
        handleCloseWeek,
        handleBaseChange,
        handleBaseBlur,
        handleLiquidsParChange,
        handleLiquidsParBlur,
        handleGridKeyDown,
        renderItemName,
    } = props

    return (
        <div>
            {/* Clean Header */}
            <div className="px-5 pt-4 pb-3 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div>
                    <h2 className="text-lg font-extrabold text-slate-900 dark:text-white tracking-tight">
                        {t('bodegaOrders.weeklyConfigTitle')}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-2">
                        <span>{t('bodegaOrders.weeklyConfigSubtitle')}</span>
                        <span className="text-slate-300 dark:text-slate-700">·</span>
                        <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-400">
                            <span className={`w-2 h-2 rounded-full ${isLiveSaving ? 'bg-amber-500 animate-ping' : 'bg-emerald-500'}`} />
                            {isLiveSaving ? t('bodegaOrders.syncingLive') : t('bodegaOrders.liveAutoSaveActive')}
                        </span>
                    </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={handleCopyPreviousWeek}
                        disabled={loading}
                        className="inline-flex items-center gap-1.5 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 px-3 py-1.5 rounded-lg font-semibold text-xs disabled:opacity-50 transition-colors cursor-pointer"
                    >
                        <Copy size={13} /> {t('bodegaOrders.copyPrevWeek')}
                    </button>
                    <button
                        type="button"
                        onClick={handleCopyParIdeal}
                        disabled={loading}
                        className="inline-flex items-center gap-1.5 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 px-3 py-1.5 rounded-lg font-semibold text-xs disabled:opacity-50 transition-colors cursor-pointer"
                    >
                        <RefreshCcw size={13} /> {t('bodegaOrders.copyFromParIdeal')}
                    </button>
                    {orderType === 'daily' && (
                        <button
                            type="button"
                            onClick={handleRecalcParIdeal}
                            disabled={loading || recalculatingParIdeal}
                            className="inline-flex items-center gap-1.5 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 px-3 py-1.5 rounded-lg font-semibold text-xs disabled:opacity-50 transition-colors cursor-pointer"
                        >
                            <RefreshCcw size={13} className={recalculatingParIdeal ? 'animate-spin' : ''} />
                            {recalculatingParIdeal ? t('bodegaOrders.recalculatingParIdeal') : t('bodegaOrders.recalcParIdealBtn').replace(/✨\s*/g, '')}
                        </button>
                    )}
                    {hasBaseChanges && (
                        <button
                            type="button"
                            onClick={handleUndoBases}
                            className="inline-flex items-center gap-1 bg-white dark:bg-slate-900 hover:bg-red-50 dark:hover:bg-red-950/40 border border-red-200 dark:border-red-800 text-[#DA291C] dark:text-red-300 px-3 py-1.5 rounded-lg font-semibold text-xs cursor-pointer"
                        >
                            <X size={13} /> {t('bodegaOrders.undoDiscard')}
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={handleSavePar}
                        disabled={savingPar || !hasBaseChanges}
                        className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg font-bold text-xs transition-colors ${
                            hasBaseChanges
                                ? 'bg-[#DA291C] hover:bg-[#B81D13] text-white cursor-pointer shadow-xs'
                                : 'bg-slate-100 dark:bg-slate-800 text-slate-400 border border-slate-200 dark:border-slate-700 cursor-not-allowed'
                        }`}
                    >
                        <Save size={13} /> {savingPar ? t('bodegaOrders.savingPar') : t('bodegaOrders.savePar')}
                    </button>
                </div>
            </div>

            {/* Secondary Tool Strip (Copy PAR Day + Right View Switcher + Close Week) */}
            {orderType === 'daily' && (
                <div className="px-5 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2.5">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-bold text-slate-500 dark:text-slate-400">
                            {t('bodegaOrders.copyParLabel').replace(/📋\s*/g, '')}
                        </span>
                        <select
                            value={copySrcDay}
                            onChange={e => setCopySrcDay(e.target.value)}
                            className="h-8 px-2.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 font-semibold text-xs outline-none cursor-pointer"
                        >
                            <option value="mon_par">{t('bodegaOrders.dayLabels.mon_par')}</option>
                            <option value="tue_par">{t('bodegaOrders.dayLabels.tue_par')}</option>
                            <option value="wed_par">{t('bodegaOrders.dayLabels.wed_par')}</option>
                            <option value="thu_par">{t('bodegaOrders.dayLabels.thu_par')}</option>
                            <option value="fri_par">{t('bodegaOrders.dayLabels.fri_par')}</option>
                            <option value="sat_par">{t('bodegaOrders.dayLabels.sat_par')}</option>
                        </select>
                        <span className="text-slate-400">→</span>
                        <select
                            value={copyTgtDay}
                            onChange={e => setCopyTgtDay(e.target.value)}
                            className="h-8 px-2.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 font-semibold text-xs outline-none cursor-pointer"
                        >
                            <option value="">{t('bodegaOrders.copyParSelectTarget')}</option>
                            <option value="weekdays">{t('bodegaOrders.dayLabels.weekdays')}</option>
                            <option value="mon_par">{t('bodegaOrders.dayLabels.mon_par')}</option>
                            <option value="tue_par">{t('bodegaOrders.dayLabels.tue_par')}</option>
                            <option value="wed_par">{t('bodegaOrders.dayLabels.wed_par')}</option>
                            <option value="thu_par">{t('bodegaOrders.dayLabels.thu_par')}</option>
                            <option value="fri_par">{t('bodegaOrders.dayLabels.fri_par')}</option>
                            <option value="sat_par">{t('bodegaOrders.dayLabels.sat_par')}</option>
                        </select>
                        <button
                            type="button"
                            disabled={!copyTgtDay || copySrcDay === copyTgtDay}
                            onClick={() => handleCopyDayPar(copySrcDay, copyTgtDay)}
                            className="h-8 px-3 rounded-lg bg-slate-900 dark:bg-slate-100 hover:bg-slate-800 dark:hover:bg-white disabled:bg-slate-200 dark:disabled:bg-slate-800 disabled:text-slate-400 text-white dark:text-slate-900 font-bold text-xs transition-colors cursor-pointer disabled:cursor-not-allowed"
                        >
                            {t('bodegaOrders.copyParBtn')}
                        </button>
                    </div>

                    <div className="flex items-center gap-2">
                        <div className="inline-flex bg-slate-200/70 dark:bg-slate-800 p-0.5 rounded-lg text-xs">
                            <button
                                type="button"
                                onClick={() => setWeeklyRightView('leftovers')}
                                className={`px-3 py-1 rounded-md font-bold transition-colors cursor-pointer ${
                                    weeklyRightView === 'leftovers'
                                        ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-white shadow-2xs'
                                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                                }`}
                            >
                                {t('bodegaOrders.showLeftovers')}
                            </button>
                            <button
                                type="button"
                                onClick={() => setWeeklyRightView('par_ideal')}
                                className={`px-3 py-1 rounded-md font-bold transition-colors cursor-pointer ${
                                    weeklyRightView === 'par_ideal'
                                        ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-white shadow-2xs'
                                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                                }`}
                            >
                                {t('bodegaOrders.showParIdeal')}
                            </button>
                        </div>

                        {isCurrentWeek && capturedSunday === items.length && items.length > 0 && (
                            <button
                                type="button"
                                onClick={handleCloseWeek}
                                disabled={loading}
                                className="inline-flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white px-3.5 py-1.5 rounded-lg font-bold text-xs cursor-pointer"
                            >
                                <Check size={13} /> {t('bodegaOrders.closeWeek')}
                            </button>
                        )}
                    </div>
                </div>
            )}

            {/* Clean Monochromatic Weekly Table (wide inputs so 3-digit numbers never clip!) */}
            <div className="overflow-auto max-h-[calc(100vh-280px)] bg-white dark:bg-slate-900">
                <table className="w-full text-sm text-left border-collapse whitespace-nowrap">
                    <thead>
                        <tr className="bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700">
                            <th
                                rowSpan={2}
                                className="sticky left-0 top-0 z-30 bg-slate-50 dark:bg-slate-800 px-4 py-2.5 font-bold text-xs uppercase tracking-wider text-slate-600 dark:text-slate-300 min-w-[205px] border-r border-slate-200 dark:border-slate-700"
                            >
                                {t('bodegaOrders.item')}
                            </th>
                            {orderType === 'daily' ? (
                                <>
                                    <th
                                        colSpan={7}
                                        className="sticky top-0 z-20 bg-slate-50 dark:bg-slate-800 text-center font-bold text-[10.5px] uppercase tracking-wider text-slate-700 dark:text-slate-200 py-1.5 border-b border-slate-200 dark:border-slate-700"
                                    >
                                        {t('bodegaOrders.parActualHeader')}
                                    </th>
                                    <th rowSpan={2} className="sticky top-0 z-20 bg-slate-200 dark:bg-slate-700 w-[2px] p-0" />
                                    <th
                                        colSpan={7}
                                        className="sticky top-0 z-20 bg-slate-50 dark:bg-slate-800 text-center font-bold text-[10.5px] uppercase tracking-wider text-[#DA291C] dark:text-red-400 py-1.5 border-b border-slate-200 dark:border-slate-700"
                                    >
                                        {weeklyRightView === 'leftovers' ? t('bodegaOrders.showLeftovers') : t('bodegaOrders.parIdealHeader')}
                                    </th>
                                </>
                            ) : (
                                <>
                                    <th className="sticky top-0 z-20 bg-slate-50 dark:bg-slate-800 text-center font-bold text-[10.5px] uppercase tracking-wider text-slate-700 dark:text-slate-200 py-1.5 border-b border-slate-200 dark:border-slate-700 w-36">
                                        {t('bodegaOrders.parActualHeader')}
                                    </th>
                                    <th rowSpan={2} className="sticky top-0 z-20 bg-slate-200 dark:bg-slate-700 w-[2px] p-0" />
                                    <th className="sticky top-0 z-20 bg-slate-50 dark:bg-slate-800 text-center font-bold text-[10.5px] uppercase tracking-wider text-slate-500 dark:text-slate-400 py-1.5 border-b border-slate-200 dark:border-slate-700 w-28">
                                        {t('bodegaOrders.parIdealHeader')}
                                    </th>
                                </>
                            )}
                        </tr>
                        <tr className="bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700">
                            {orderType === 'daily' ? (
                                <>
                                    {weekDays.map(d => (
                                        <th key={`bh_${d.key}`} className="sticky top-[29px] z-20 bg-slate-50 dark:bg-slate-800 py-1.5 px-1 text-center min-w-[66px] text-[10.5px] font-bold text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-700">
                                            {d.label}
                                            <span className="block font-normal text-[9.5px] text-slate-400 tabular-nums">{d.dateStr.slice(5)}</span>
                                        </th>
                                    ))}
                                    {weekDays.map(d => (
                                        <th key={`pih_${d.key}`} className="sticky top-[29px] z-20 bg-slate-50 dark:bg-slate-800 py-1.5 px-1 text-center min-w-[66px] text-[10.5px] font-bold text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-700">
                                            {d.label}
                                            <span className="block font-normal text-[9.5px] text-slate-400 tabular-nums">
                                                {weeklyRightView === 'leftovers' ? d.dateStr.slice(5) : 'Ideal'}
                                            </span>
                                        </th>
                                    ))}
                                </>
                            ) : (
                                <>
                                    <th className="sticky top-[29px] z-20 bg-slate-50 dark:bg-slate-800 py-1.5 text-center text-[10.5px] font-bold text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-700">PAR</th>
                                    <th className="sticky top-[29px] z-20 bg-slate-50 dark:bg-slate-800 py-1.5 text-center text-[10.5px] font-bold text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-700">Ideal</th>
                                </>
                            )}
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                        {items.map((item, rowIndex) => {
                            const b = bases[item.id]
                            return (
                                <tr key={item.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors">
                                    <td className="sticky left-0 z-10 bg-white dark:bg-slate-900 px-4 py-2 border-r border-slate-200 dark:border-slate-800">
                                        <div className="flex flex-col">
                                            <span className="text-[10px] text-slate-400 dark:text-slate-500 font-medium leading-tight">
                                                {cleanPackagingLabel(item.order_unit_description)}
                                            </span>
                                            {renderItemName(item.excel_reference || item.name, 'text-xs font-semibold text-slate-900 dark:text-slate-100')}
                                        </div>
                                    </td>
                                    {orderType === 'daily' ? (
                                        <>
                                            {weekDays.map((d, colIndex) => {
                                                const val = b ? b[d.baseField] : undefined
                                                const piVal = parIdeal[item.id] ? parIdeal[item.id][d.baseField] : undefined
                                                const isOver = val !== undefined && piVal !== undefined && piVal !== null && val > piVal
                                                const isUnder = val !== undefined && piVal !== undefined && piVal !== null && val < piVal
                                                const dayOffset = fieldIndexMap[d.baseField] ?? 0
                                                const fieldDateStr = addDays(activeMonday, dayOffset)
                                                const hasLeftover = counts[item.id]?.[fieldDateStr] !== undefined && counts[item.id]?.[fieldDateStr] !== null
                                                const isPastDay = fieldDateStr < todayStr
                                                const isLocked = hasLeftover || isPastDay
                                                const nextWeekVal = nextWeekBases[item.id] ? nextWeekBases[item.id][d.baseField] : undefined

                                                return (
                                                    <td key={`bc_${item.id}_${d.key}`} className="p-1 text-center">
                                                        <input
                                                            id={`input_${rowIndex}_${colIndex}`}
                                                            type="number"
                                                            value={val !== undefined && val !== null ? val : ''}
                                                            onChange={e => handleBaseChange(item.id, d.baseField, e.target.value)}
                                                            onBlur={() => handleBaseBlur(item.id, d.baseField)}
                                                            onKeyDown={e => handleGridKeyDown(e, rowIndex, colIndex)}
                                                            onFocus={e => e.target.select()}
                                                            className={`w-[58px] h-8 px-1 text-center rounded-lg text-xs font-bold outline-none tabular-nums transition-all ${
                                                                isOver
                                                                    ? 'bg-white dark:bg-slate-950 border border-slate-400 dark:border-slate-500 text-slate-900 dark:text-white focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20'
                                                                    : isUnder
                                                                    ? 'bg-amber-50/70 dark:bg-amber-950/35 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20'
                                                                    : 'bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100 focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20'
                                                            }`}
                                                        />
                                                        {isLocked && nextWeekVal !== undefined && nextWeekVal !== val && (
                                                            <div
                                                                className="text-[9.5px] font-bold text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded px-1 py-0.5 mt-0.5"
                                                                title={t('bodegaOrders.nextWeekTooltip')}
                                                            >
                                                                {t('bodegaOrders.nextWeekShort', { val: nextWeekVal })}
                                                            </div>
                                                        )}
                                                    </td>
                                                )
                                            })}
                                            <td className="bg-slate-200 dark:bg-slate-700 p-0 w-[2px]" />
                                            {weekDays.map(d => {
                                                if (weeklyRightView === 'leftovers') {
                                                    const itemCounts = counts[item.id] || {}
                                                    const leftover = itemCounts[d.dateStr]
                                                    const hasVal = leftover !== undefined && leftover !== null
                                                    const origB = originalBases[item.id] || b
                                                    const parVal = origB ? Number(origB[d.baseField]) || 0 : b ? Number(b[d.baseField]) || 0 : 0
                                                    if (!hasVal) {
                                                        return (
                                                            <td key={`cnt_${item.id}_${d.key}`} className="text-center text-slate-300 dark:text-slate-700 text-xs px-1">
                                                                —
                                                            </td>
                                                        )
                                                    }
                                                    const traffic = getCleanLeftoverTraffic(leftover, parVal, d.key === 'sat')
                                                    return (
                                                        <td key={`cnt_${item.id}_${d.key}`} className={`px-1 py-1 text-center ${traffic.cellClass}`}>
                                                            <div className="inline-flex items-center justify-center gap-1 tabular-nums">
                                                                <span className={`text-xs font-extrabold ${traffic.isOutOfStock ? 'text-[#DA291C]' : 'text-slate-900 dark:text-slate-100'}`}>
                                                                    {leftover}
                                                                </span>
                                                                {traffic.pct !== null && (
                                                                    <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full ${traffic.pillClass}`}>
                                                                        {traffic.isOutOfStock && parVal < 8 ? '0' : `${traffic.pct}%`}
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </td>
                                                    )
                                                }
                                                const piVal = parIdeal[item.id] ? parIdeal[item.id][d.baseField] : null
                                                return (
                                                    <td key={`pi_${item.id}_${d.key}`} className="text-center text-xs font-medium text-slate-400 dark:text-slate-500 tabular-nums px-1">
                                                        {piVal || '—'}
                                                    </td>
                                                )
                                            })}
                                        </>
                                    ) : (
                                        <>
                                            {(() => {
                                                const val = b ? b.mon_par : undefined
                                                const piVal = parIdeal[item.id] ? parIdeal[item.id].mon_par : undefined
                                                const hasNumVal = val !== undefined && val !== null && val !== ''
                                                const hasPiVal = piVal !== undefined && piVal !== null
                                                const isOver = hasNumVal && hasPiVal && Number(val) > Number(piVal)
                                                const isUnder = hasNumVal && hasPiVal && Number(val) < Number(piVal)
                                                return (
                                                    <td className="p-1.5 text-center">
                                                        <input
                                                            id={`input_${rowIndex}_0`}
                                                            type="number"
                                                            value={val !== undefined && val !== null ? val : ''}
                                                            onChange={e => handleLiquidsParChange(item.id, e.target.value)}
                                                            onBlur={() => handleLiquidsParBlur(item.id)}
                                                            onKeyDown={e => handleGridKeyDown(e, rowIndex, 0)}
                                                            onFocus={e => e.target.select()}
                                                            className={`w-20 h-8 px-2 text-center rounded-lg text-xs font-bold outline-none tabular-nums transition-all ${
                                                                isOver
                                                                    ? 'bg-white dark:bg-slate-950 border border-slate-400 dark:border-slate-500 text-slate-900 dark:text-white focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20'
                                                                    : isUnder
                                                                    ? 'bg-amber-50/70 dark:bg-amber-950/35 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20'
                                                                    : 'bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20'
                                                            }`}
                                                        />
                                                    </td>
                                                )
                                            })()}
                                            <td className="bg-slate-200 dark:bg-slate-700 p-0 w-[2px]" />
                                            <td className="text-center text-xs font-medium text-slate-400 dark:text-slate-500 tabular-nums">
                                                {parIdeal[item.id]?.mon_par || '—'}
                                            </td>
                                        </>
                                    )}
                                </tr>
                            )
                        })}
                    </tbody>
                </table>
            </div>
        </div>
    )
}
