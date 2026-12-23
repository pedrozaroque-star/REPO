/**
 * @module components/inventory/orders/DailyOrderMobileCooler
 * @description Vista móvil y tablet **Modo Cuarto Frío (Propuesta 6)** para `/inventory/orders`
 *              de **Tacos Gavilan** (`< 768 px` / `md:hidden`).
 *
 * @businessRules
 * - Diseñada para conteo rápido de pie con dedos fríos o guantes: botones táctiles `−` / `+` de `42px`,
 *   atajo `0`, `input` con `text-base` (evita zoom automático en Safari iOS), filtros por estación en
 *   pastillas horizontales (`Todos`, `Pendientes`, `Carnes`, `Aguas`, `Salsas`, `Tortillas`, `Excesos`)
 *   y barra flotante inferior posicionada arriba del dock móvil global (`calc(116px + env(safe-area-inset-bottom))`).
 * - Utiliza exactamente los mismos callbacks (`handleInlineLeftoverChange`, `handleInlineLeftoverBlur`,
 *   `handleGenerateOrder`, `handleSendToQb`, `setAdjustments`) que la vista de escritorio: cero lógica paralela.
 *
 * @dataFlow
 * - Consume `DailyOrderViewProps` desde `app/inventory/orders/page.tsx`.
 */

'use client'

import React, { useMemo, useState } from 'react'
import {
    AlertTriangle,
    ArrowRightLeft,
    Check,
    ChevronLeft,
    ChevronRight,
    Download,
    Minus,
    Plus,
    Printer,
    Save,
    Search,
    Send,
    SlidersHorizontal,
    Trash2,
    X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { isTrackOnlyOrderItem, addDays } from '@/app/inventory/orders/utils'
import type { DailyOrderViewProps } from './DailyOrderSplitCockpit'
import {
    classifyOrderItemCategory,
    cleanPackagingLabel,
    formatCurrencyUsd,
    isPapelitoLine,
} from './order-ui-helpers'

type MobileFilter = 'all' | 'pending' | 'meats' | 'drinks' | 'salsas' | 'tortillas' | 'excess'

const DAY_OVERRIDE_OPTIONS = [
    { value: 'mon_par', es: 'Lunes', en: 'Monday' },
    { value: 'tue_par', es: 'Martes', en: 'Tuesday' },
    { value: 'wed_par', es: 'Miércoles', en: 'Wednesday' },
    { value: 'thu_par', es: 'Jueves', en: 'Thursday' },
    { value: 'fri_par', es: 'Viernes', en: 'Friday' },
    { value: 'sat_par', es: 'Sábado', en: 'Saturday' },
    { value: 'sun_par', es: 'Domingo', en: 'Sunday' },
]

export default function DailyOrderMobileCooler(props: DailyOrderViewProps) {
    const { t, language } = useLanguage()
    const [activeFilter, setActiveFilter] = useState<MobileFilter>('all')
    const [searchQuery, setSearchQuery] = useState('')
    const [showOptions, setShowOptions] = useState(false)
    const [openAdjustId, setOpenAdjustId] = useState<string | null>(null)

    const {
        storeId,
        activeMonday,
        todayStr,
        isCurrentWeek,
        orderType,
        selectedOrderDate,
        tomorrowDayLabel,
        overrideDayField,
        setOverrideDayField,
        parBoostPercent,
        setParBoostPercent,
        handleOrderDateChange,
        items,
        orderLines,
        orderableLines,
        extraordinaryLines,
        trackingLines,
        counts,
        adjustments,
        setAdjustments,
        setOrderLines,
        handleInlineLeftoverChange,
        handleInlineLeftoverBlur,
        isLiveSaving,
        hasUnsavedAdjustments,
        leftoverSyncError,
        setLeftoverSyncError,
        existingOrder,
        capturedToday,
        itemsToOrder,
        excessItems,
        estimatedOrderCost,
        mappedItems,
        extraordinarySearch,
        setExtraordinarySearch,
        showExtraordinaryDropdown,
        setShowExtraordinaryDropdown,
        orderNotes,
        setOrderNotes,
        saving,
        sendingToQb,
        isPilotBlind,
        pilotCanClose,
        closingPilotCount,
        handleClosePilotCount,
        handleGenerateOrder,
        handleSendToQb,
        setShowTransferModal,
        resolveEffectiveOrderUnitCost,
        renderItemName,
    } = props

    const pendingCount = Math.max(0, items.length - capturedToday)
    const pctDone = items.length ? Math.round((capturedToday / items.length) * 100) : 0

    const filteredExtraordinary = useMemo(
        () =>
            mappedItems.filter(item => {
                const isAlreadyAdded = orderLines.some(l => l.inventory_item_id === item.id)
                const matchesSearch = item.name.toLowerCase().includes(extraordinarySearch.toLowerCase())
                return !isAlreadyAdded && matchesSearch
            }),
        [mappedItems, orderLines, extraordinarySearch]
    )

    const visibleOrderable = useMemo(() => {
        const q = searchQuery.trim().toLowerCase()
        return orderableLines.filter(line => {
            if (q && !String(line.item_name || '').toLowerCase().includes(q)) return false
            const cur = counts[line.inventory_item_id]?.[selectedOrderDate]
            const par = Number(line.par_value) || 0
            if (activeFilter === 'pending') return cur === undefined
            if (activeFilter === 'excess') return cur !== undefined && par > 0 && cur > par
            if (activeFilter === 'meats' || activeFilter === 'drinks' || activeFilter === 'salsas' || activeFilter === 'tortillas') {
                return classifyOrderItemCategory(line.item_name) === activeFilter
            }
            return true
        })
    }, [orderableLines, searchQuery, activeFilter, counts, selectedOrderDate])

    const stepLeftover = (itemId: string, delta: number) => {
        const curRaw = counts[itemId]?.[selectedOrderDate]
        const cur = curRaw !== undefined ? Number(curRaw) : 0
        const next = Math.max(0, Math.round((cur + delta) * 100) / 100)
        handleInlineLeftoverChange(itemId, String(next))
        handleInlineLeftoverBlur(itemId)
    }

    const setZeroLeftover = (itemId: string) => {
        handleInlineLeftoverChange(itemId, '0')
        handleInlineLeftoverBlur(itemId)
    }

    const addExtraordinaryItem = (item: any) => {
        const newLine = {
            inventory_item_id: item.id,
            item_name: item.name,
            unit_description: item.order_unit_description || item.unit_type,
            unit_measure: item.unit_measure || item.unit_type,
            purchase_unit_cost: item.purchase_unit_cost ?? null,
            par_value: 0,
            par_ideal_value: 0,
            leftover_value: null,
            calculated_qty: 0,
            rounding_rule: 'none',
            qb_item_id: item.qb_item_id,
            is_extraordinary: true,
        }
        setOrderLines(prev => [...prev, newLine])
        setAdjustments(prev => ({ ...prev, [item.id]: 1 }))
        setExtraordinarySearch('')
        setShowExtraordinaryDropdown(false)
    }

    if (!isCurrentWeek) {
        return (
            <div className="p-10 text-center text-slate-500 dark:text-slate-400 flex flex-col items-center gap-3">
                <AlertTriangle className="w-8 h-8 text-amber-500" />
                <span className="text-sm font-bold text-slate-700 dark:text-slate-200">{t('bodegaOrders.notCurrentWeek')}</span>
                <button
                    type="button"
                    onClick={() => handleOrderDateChange(todayStr)}
                    className="px-4 py-2 bg-[#DA291C] text-white font-bold text-xs rounded-xl cursor-pointer"
                >
                    {t('bodegaOrders.backToToday')}
                </button>
            </div>
        )
    }

    const filterPills: Array<{ key: MobileFilter; label: string; badge?: number; accent?: boolean }> = [
        { key: 'all', label: t('bodegaOrders.catAll'), badge: orderableLines.length + trackingLines.length },
        { key: 'pending', label: t('bodegaOrders.catPending'), badge: pendingCount, accent: pendingCount > 0 },
        { key: 'meats', label: t('bodegaOrders.catMeats') },
        { key: 'drinks', label: t('bodegaOrders.catDrinks') },
        { key: 'salsas', label: t('bodegaOrders.catSalsas') },
        { key: 'tortillas', label: t('bodegaOrders.catTortillas') },
        { key: 'excess', label: t('bodegaOrders.catExcess'), badge: isPilotBlind ? undefined : excessItems },
    ]

    return (
        <div className="bg-slate-50 dark:bg-slate-950 pb-28 rounded-b-2xl">
            {/* Top Progress Hairline */}
            <div className="h-1 bg-slate-200 dark:bg-slate-800">
                <div
                    className={`h-full transition-all duration-300 ${pctDone === 100 ? 'bg-emerald-600' : 'bg-[#DA291C]'}`}
                    style={{ width: `${pctDone}%` }}
                />
            </div>

            {/* Compact Control Header */}
            <div className="p-3 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                    <div className="inline-flex items-center bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl overflow-hidden h-9 min-w-0">
                        <button
                            type="button"
                            onClick={() => handleOrderDateChange(addDays(selectedOrderDate, -1))}
                            className="px-1.5 h-full text-slate-600 dark:text-slate-300 cursor-pointer shrink-0"
                            aria-label={t('bodegaOrders.yesterdayShort')}
                        >
                            <ChevronLeft size={15} />
                        </button>
                        <input
                            type="date"
                            value={selectedOrderDate}
                            onChange={e => handleOrderDateChange(e.target.value)}
                            className="bg-transparent text-slate-900 dark:text-slate-100 text-sm font-bold outline-none px-0.5 tabular-nums w-[132px] min-w-0"
                        />
                        <button
                            type="button"
                            onClick={() => handleOrderDateChange(addDays(selectedOrderDate, 1))}
                            className="px-1.5 h-full text-slate-600 dark:text-slate-300 cursor-pointer shrink-0"
                            aria-label={t('bodegaOrders.tomorrowShort')}
                        >
                            <ChevronRight size={15} />
                        </button>
                    </div>

                    <div className="flex items-center gap-1.5">
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold">
                            <span className={`w-2 h-2 rounded-full ${isLiveSaving ? 'bg-amber-500 animate-ping' : hasUnsavedAdjustments ? 'bg-amber-500' : 'bg-emerald-500'}`} />
                            <span className="text-slate-600 dark:text-slate-300 tabular-nums">{capturedToday}/{items.length}</span>
                        </span>
                        <button
                            type="button"
                            onClick={() => setShowOptions(prev => !prev)}
                            className={`inline-flex items-center gap-1 px-2.5 h-9 rounded-xl border text-xs font-bold cursor-pointer ${
                                showOptions
                                    ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-900 dark:border-slate-100'
                                    : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-700'
                            }`}
                        >
                            <SlidersHorizontal size={13} />
                            <span>{t('bodegaOrders.parOptions').split(' ')[0]}</span>
                        </button>
                    </div>
                </div>

                {/* Expandable Options Drawer (PAR override, boost, transfers, print, draft) */}
                {showOptions && (
                    <div className="p-3 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl space-y-2.5">
                        <div className="grid grid-cols-2 gap-2">
                            {orderType === 'daily' && (
                                <select
                                    value={overrideDayField}
                                    onChange={e => setOverrideDayField(e.target.value)}
                                    className="h-10 px-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-base sm:text-xs font-semibold text-slate-900 dark:text-slate-100"
                                >
                                    <option value="auto">{t('bodegaOrders.parAutoShort', { day: tomorrowDayLabel })}</option>
                                    {DAY_OVERRIDE_OPTIONS.map(opt => (
                                        <option key={opt.value} value={opt.value}>{language === 'es' ? opt.es : opt.en}</option>
                                    ))}
                                </select>
                            )}
                            <select
                                value={parBoostPercent}
                                onChange={e => setParBoostPercent(Number(e.target.value))}
                                className="h-10 px-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-base sm:text-xs font-semibold text-slate-900 dark:text-slate-100"
                            >
                                <option value="0">Boost 0%</option>
                                <option value="10">Boost +10%</option>
                                <option value="15">Boost +15%</option>
                                <option value="20">Boost +20%</option>
                                <option value="25">Boost +25%</option>
                            </select>
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                            <button
                                type="button"
                                onClick={handleGenerateOrder}
                                disabled={saving || isPilotBlind}
                                className="h-9 flex items-center justify-center gap-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
                            >
                                <Save size={13} /> {t('bodegaOrders.draftShort')}
                            </button>
                            <button
                                type="button"
                                onClick={() => window.open(`/inventory/orders/print-sheet?storeId=${storeId}&orderType=${orderType}&week=${activeMonday}`, '_blank')}
                                className="h-9 flex items-center justify-center gap-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
                            >
                                <Printer size={13} /> {t('bodegaOrders.printShort')}
                            </button>
                            <button
                                type="button"
                                onClick={() => setShowTransferModal(true)}
                                className="h-9 flex items-center justify-center gap-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
                            >
                                <ArrowRightLeft size={13} /> {t('bodegaOrders.transferShort')}
                            </button>
                        </div>
                    </div>
                )}

                {/* Search */}
                <div className="relative">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                        type="text"
                        value={searchQuery}
                        onChange={e => setSearchQuery(e.target.value)}
                        placeholder={t('bodegaOrders.filterItemsPlaceholder')}
                        className="w-full h-10 pl-9 pr-8 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-base sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 outline-none focus:bg-white focus:border-[#DA291C]"
                    />
                    {searchQuery && (
                        <button
                            type="button"
                            onClick={() => setSearchQuery('')}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 p-1 cursor-pointer"
                        >
                            <X size={14} />
                        </button>
                    )}
                </div>

                {/* Category Filter Pills (single-line scrollable) */}
                <div className="flex gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
                    {filterPills.map(p => {
                        const isOn = activeFilter === p.key
                        return (
                            <button
                                key={p.key}
                                type="button"
                                onClick={() => setActiveFilter(p.key)}
                                className={`shrink-0 px-3 py-1.5 rounded-full text-xs font-bold border transition-colors whitespace-nowrap cursor-pointer ${
                                    isOn
                                        ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 border-slate-900 dark:border-white'
                                        : p.accent
                                        ? 'bg-red-50 dark:bg-red-950/50 text-[#DA291C] dark:text-red-300 border-red-200 dark:border-red-800'
                                        : 'bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                                }`}
                            >
                                {p.label}{p.badge !== undefined ? ` (${p.badge})` : ''}
                            </button>
                        )
                    })}
                </div>
            </div>

            {/* Banners */}
            {existingOrder?.qb_estimate_number && (
                <div className="mx-3 mt-3 px-3.5 py-2.5 bg-emerald-50 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-800 rounded-xl flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 font-bold text-slate-800 dark:text-slate-100">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>QB #{existingOrder.qb_estimate_number}</span>
                    </div>
                    <button
                        type="button"
                        onClick={() => window.open(`/api/inventory/orders/estimate-pdf?estimateId=${existingOrder.qb_estimate_id}`, '_blank')}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-bold text-[11px] cursor-pointer"
                    >
                        <Download size={12} /> PDF
                    </button>
                </div>
            )}

            {leftoverSyncError && (
                <div className="mx-3 mt-3 px-3.5 py-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-xl flex items-center justify-between gap-2 text-xs font-semibold text-red-800 dark:text-red-200">
                    <span>{leftoverSyncError}</span>
                    <button type="button" onClick={() => setLeftoverSyncError(null)} className="p-1 cursor-pointer"><X size={14} /></button>
                </div>
            )}

            {/* Touch-First Product Cards */}
            <div className="p-3 space-y-2.5">
                {visibleOrderable.map(line => {
                    const currentLeftover = counts[line.inventory_item_id]?.[selectedOrderDate]
                    const isEmpty = currentLeftover === undefined && orderType !== 'uniforms'
                    const par = Number(line.par_value) || 0
                    const isTrackOnlyDaily = !line.is_extraordinary && orderType === 'daily' && isTrackOnlyOrderItem(line)
                    const isHighLeftover =
                        orderType !== 'uniforms' &&
                        !isTrackOnlyDaily &&
                        currentLeftover !== undefined &&
                        par > 0 &&
                        ((par >= 3 && currentLeftover >= par * 1.5 && currentLeftover - par >= 4) || (par < 3 && currentLeftover >= 8))
                    const rawAdj = adjustments[line.inventory_item_id]
                    const adjNum = rawAdj !== undefined && rawAdj !== '' ? Number(rawAdj) : undefined
                    const hasManualAdj = adjNum !== undefined && !isNaN(adjNum)
                    const finalQty = hasManualAdj ? adjNum : line.calculated_qty
                    const unitCost = resolveEffectiveOrderUnitCost(line)
                    const hasCost = line.purchase_unit_cost !== undefined && line.purchase_unit_cost !== null
                    const showOrderQty = !isEmpty || hasManualAdj

                    return (
                        <div
                            key={line.inventory_item_id}
                            className={`bg-white dark:bg-slate-900 rounded-2xl p-3 border-2 transition-colors ${
                                isEmpty
                                    ? 'border-[#DA291C]/80 shadow-2xs'
                                    : isHighLeftover
                                    ? 'border-amber-400 bg-amber-50/40 dark:bg-amber-950/20'
                                    : 'border-slate-200 dark:border-slate-800'
                            }`}
                        >
                            <div className="flex items-start justify-between gap-2 mb-2.5">
                                <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                        <span className={`w-2 h-2 rounded-full shrink-0 ${isEmpty ? 'bg-[#DA291C]' : isHighLeftover ? 'bg-amber-500' : 'bg-emerald-500'}`} />
                                        {renderItemName(line.item_name, 'text-sm font-bold text-slate-900 dark:text-slate-100 leading-tight')}
                                    </div>
                                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 pl-3.5">
                                        {cleanPackagingLabel(line.unit_description) || '—'}
                                        {hasCost ? ` · $${unitCost.toFixed(2)}${isPapelitoLine(line) ? ` ${t('bodegaOrders.perPieceSuffix')}` : ''}` : ''}
                                        {' · '}
                                        <strong className="text-slate-700 dark:text-slate-200">PAR {par}</strong>
                                    </div>
                                </div>
                                <div className="text-right shrink-0">
                                    <div className="text-[9.5px] font-bold uppercase tracking-wider text-slate-400">{t('bodegaOrders.orderCol')}</div>
                                    <div className={`text-xl font-extrabold tabular-nums leading-none mt-0.5 ${isPilotBlind || !showOrderQty ? 'text-slate-300 dark:text-slate-600' : finalQty > 0 ? 'text-[#DA291C] dark:text-red-400' : 'text-emerald-600'}`}>
                                        {isPilotBlind || !showOrderQty ? '—' : finalQty}
                                    </div>
                                </div>
                            </div>

                            {orderType === 'uniforms' ? (
                                <div className="h-10 rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-sm font-bold text-slate-700 dark:text-slate-200">
                                    {t('bodegaOrders.inStock')}: {currentLeftover ?? '—'}
                                </div>
                            ) : (
                                <div className="flex items-center gap-2">
                                    <button
                                        type="button"
                                        onClick={() => stepLeftover(line.inventory_item_id, -1)}
                                        className="w-11 h-11 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 flex items-center justify-center text-slate-900 dark:text-white active:scale-95 cursor-pointer shrink-0"
                                        aria-label="-1"
                                    >
                                        <Minus size={18} />
                                    </button>
                                    <input
                                        id={`mob_input_${line.inventory_item_id}`}
                                        type="number"
                                        inputMode="decimal"
                                        min="0"
                                        placeholder="—"
                                        value={currentLeftover !== undefined ? currentLeftover : ''}
                                        onChange={e => handleInlineLeftoverChange(line.inventory_item_id, e.target.value)}
                                        onBlur={() => handleInlineLeftoverBlur(line.inventory_item_id)}
                                        onFocus={e => e.target.select()}
                                        className="flex-1 min-w-0 h-11 rounded-xl border-2 border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-center text-base font-extrabold text-slate-900 dark:text-white outline-none focus:border-[#DA291C] tabular-nums"
                                    />
                                    <button
                                        type="button"
                                        onClick={() => stepLeftover(line.inventory_item_id, 1)}
                                        className="w-11 h-11 rounded-xl bg-slate-900 dark:bg-white flex items-center justify-center text-white dark:text-slate-900 active:scale-95 cursor-pointer shrink-0"
                                        aria-label="+1"
                                    >
                                        <Plus size={18} />
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setZeroLeftover(line.inventory_item_id)}
                                        className="w-10 h-11 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-extrabold text-slate-600 dark:text-slate-300 active:scale-95 cursor-pointer shrink-0"
                                    >
                                        0
                                    </button>
                                </div>
                            )}

                            {/* Optional Per-Item Manual Adjustment (Ajuste) — 1 tap to override calculated order */}
                            {(() => {
                                const isAdjustOpen = openAdjustId === line.inventory_item_id || hasManualAdj
                                const isNegativeAdjust = hasManualAdj && adjNum! < 0
                                return (
                                    <div className="mt-2 pt-2 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
                                        {!isAdjustOpen ? (
                                            <button
                                                type="button"
                                                onClick={() => setOpenAdjustId(line.inventory_item_id)}
                                                className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 hover:text-[#DA291C] cursor-pointer"
                                            >
                                                + {t('bodegaOrders.adjustCol')}
                                            </button>
                                        ) : (
                                            <div className="flex items-center gap-2 w-full">
                                                <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300 shrink-0">
                                                    {t('bodegaOrders.adjustCol')}:
                                                </span>
                                                <input
                                                    id={`mob_adj_${line.inventory_item_id}`}
                                                    type="text"
                                                    inputMode="decimal"
                                                    placeholder="—"
                                                    value={rawAdj !== undefined ? rawAdj : ''}
                                                    onChange={e => {
                                                        const v = e.target.value
                                                        if (v === '') {
                                                            setAdjustments(prev => {
                                                                const copy = { ...prev }
                                                                delete copy[line.inventory_item_id]
                                                                return copy
                                                            })
                                                        } else if (/^\d*\.?\d*$/.test(v)) {
                                                            setAdjustments(prev => ({ ...prev, [line.inventory_item_id]: v }))
                                                        }
                                                    }}
                                                    onFocus={e => e.target.select()}
                                                    className={`w-20 h-9 px-2 rounded-lg text-center text-base font-bold outline-none tabular-nums ${
                                                        isNegativeAdjust
                                                            ? 'bg-red-50 dark:bg-red-950/60 border border-[#DA291C] text-[#DA291C] dark:text-red-300'
                                                            : 'bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white focus:border-[#DA291C]'
                                                    }`}
                                                />
                                                {hasManualAdj && (
                                                    <span className="text-[10px] font-bold bg-red-50 dark:bg-red-950/60 text-[#DA291C] dark:text-red-300 border border-red-200 dark:border-red-800 px-1.5 py-0.5 rounded-full">
                                                        {t('bodegaOrders.adjustedShort')}
                                                    </span>
                                                )}
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setAdjustments(prev => {
                                                            const copy = { ...prev }
                                                            delete copy[line.inventory_item_id]
                                                            return copy
                                                        })
                                                        setOpenAdjustId(prev => (prev === line.inventory_item_id ? null : prev))
                                                    }}
                                                    title={t('bodegaOrders.clearAdjustmentTitle')}
                                                    className="ml-auto p-1.5 text-slate-400 hover:text-[#DA291C] cursor-pointer"
                                                >
                                                    <X size={14} />
                                                </button>
                                            </div>
                                        )}
                                        {!isAdjustOpen && hasManualAdj && (
                                            <span className="text-[10px] font-bold text-[#DA291C]">{t('bodegaOrders.adjustedShort')}</span>
                                        )}
                                    </div>
                                )
                            })()}
                        </div>
                    )
                })}

                {visibleOrderable.length === 0 && (
                    <div className="py-10 text-center text-xs text-slate-400">{t('bodegaOrders.noMatchingItems')}</div>
                )}

                {/* Extraordinary items on mobile */}
                {extraordinaryLines.length > 0 && activeFilter === 'all' && (
                    <div className="pt-2 space-y-2">
                        <div className="text-[10.5px] font-extrabold uppercase tracking-wider text-amber-800 dark:text-amber-300 px-1">
                            {t('bodegaOrders.extraordinaryShort')} ({extraordinaryLines.length})
                        </div>
                        {extraordinaryLines.map(line => {
                            const rawAdj = adjustments[line.inventory_item_id]
                            const val = rawAdj !== undefined && rawAdj !== '' ? Number(rawAdj) : 0
                            const unitCost = resolveEffectiveOrderUnitCost(line)
                            const hasCost = line.purchase_unit_cost !== undefined && line.purchase_unit_cost !== null
                            const rowAmount = val > 0 && hasCost ? val * unitCost : 0
                            return (
                                <div key={line.inventory_item_id} className="bg-amber-50/50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800 rounded-2xl p-3 flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2 min-w-0">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setOrderLines(prev => prev.filter(l => l.inventory_item_id !== line.inventory_item_id))
                                                setAdjustments(prev => {
                                                    const copy = { ...prev }
                                                    delete copy[line.inventory_item_id]
                                                    return copy
                                                })
                                            }}
                                            className="p-1.5 text-slate-400 hover:text-[#DA291C] cursor-pointer shrink-0"
                                        >
                                            <Trash2 size={15} />
                                        </button>
                                        <div className="min-w-0">
                                            <div className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">{line.item_name}</div>
                                            <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
                                                {cleanPackagingLabel(line.unit_description) || '—'}
                                                {hasCost ? ` · $${unitCost.toFixed(2)}` : ''}
                                                {!isPilotBlind && rowAmount > 0 ? ` · ${formatCurrencyUsd(rowAmount)}` : ''}
                                            </div>
                                        </div>
                                    </div>
                                    <input
                                        type="text"
                                        inputMode="decimal"
                                        value={rawAdj !== undefined ? rawAdj : ''}
                                        onChange={e => {
                                            const v = e.target.value
                                            if (v === '' || /^\d*\.?\d*$/.test(v)) {
                                                setAdjustments(prev => {
                                                    const copy = { ...prev }
                                                    if (v === '') delete copy[line.inventory_item_id]
                                                    else copy[line.inventory_item_id] = v
                                                    return copy
                                                })
                                            }
                                        }}
                                        placeholder={String(val)}
                                        className="w-16 h-10 rounded-xl border border-amber-400 bg-white dark:bg-slate-950 text-center text-base font-extrabold text-[#DA291C] tabular-nums"
                                    />
                                </div>
                            )
                        })}
                    </div>
                )}

                {/* Tracking-only cards (Flan, Cheesecake) */}
                {trackingLines.length > 0 && (activeFilter === 'all' || activeFilter === 'pending') && (
                    <div className="pt-2 space-y-2">
                        <div className="text-[10.5px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1">
                            {t('bodegaOrders.trackingOnly')} ({trackingLines.filter(l => activeFilter === 'all' || counts[l.inventory_item_id]?.[selectedOrderDate] === undefined).length})
                        </div>
                        {trackingLines.filter(l => activeFilter === 'all' || counts[l.inventory_item_id]?.[selectedOrderDate] === undefined).map(line => {
                            const currentLeftover = counts[line.inventory_item_id]?.[selectedOrderDate]
                            return (
                                <div key={line.inventory_item_id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3 flex items-center justify-between gap-2">
                                    <div className="min-w-0">
                                        <div className="text-sm font-bold text-slate-700 dark:text-slate-200">{line.item_name}</div>
                                        <div className="text-[11px] text-slate-400">{cleanPackagingLabel(line.unit_description)}</div>
                                    </div>
                                    <div className="flex items-center gap-1.5 shrink-0">
                                        <button type="button" onClick={() => stepLeftover(line.inventory_item_id, -1)} className="w-9 h-10 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 flex items-center justify-center cursor-pointer"><Minus size={15} /></button>
                                        <input
                                            type="number"
                                            inputMode="decimal"
                                            min="0"
                                            placeholder="—"
                                            value={currentLeftover !== undefined ? currentLeftover : ''}
                                            onChange={e => handleInlineLeftoverChange(line.inventory_item_id, e.target.value)}
                                            onBlur={() => handleInlineLeftoverBlur(line.inventory_item_id)}
                                            className="w-16 h-10 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-center text-base font-bold text-slate-900 dark:text-white tabular-nums"
                                        />
                                        <button type="button" onClick={() => stepLeftover(line.inventory_item_id, 1)} className="w-9 h-10 rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-900 flex items-center justify-center cursor-pointer"><Plus size={15} /></button>
                                    </div>
                                </div>
                            )
                        })}
                    </div>
                )}

                {/* Extraordinary Search & Notes */}
                <div className="pt-2 space-y-2">
                    <div className="relative z-20">
                        <Plus className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                            type="text"
                            placeholder={t('bodegaOrders.extraordinaryPlaceholder')}
                            value={extraordinarySearch}
                            onChange={e => {
                                setExtraordinarySearch(e.target.value)
                                setShowExtraordinaryDropdown(true)
                            }}
                            onFocus={() => setShowExtraordinaryDropdown(true)}
                            className="w-full h-10 pl-9 pr-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-base sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400"
                        />
                        {showExtraordinaryDropdown && extraordinarySearch.trim().length > 0 && (
                            <div className="absolute left-0 right-0 bottom-full mb-1 z-30 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl max-h-52 overflow-y-auto">
                                {filteredExtraordinary.length > 0 ? (
                                    filteredExtraordinary.map(item => (
                                        <button
                                            key={item.id}
                                            type="button"
                                            onClick={() => addExtraordinaryItem(item)}
                                            className="w-full px-3 py-2.5 text-left text-xs border-b border-slate-100 dark:border-slate-800 last:border-0 flex justify-between cursor-pointer"
                                        >
                                            <span className="font-semibold text-slate-800 dark:text-slate-100">{item.name}</span>
                                            <span className="text-slate-400">
                                                {item.purchase_unit_cost !== null && item.purchase_unit_cost !== undefined
                                                    ? `$${Number(item.purchase_unit_cost).toFixed(2)}`
                                                    : item.unit_type}
                                            </span>
                                        </button>
                                    ))
                                ) : (
                                    <div className="p-3 text-center text-[11px] text-slate-400">{t('bodegaOrders.noMappedItems')}</div>
                                )}
                            </div>
                        )}
                        {showExtraordinaryDropdown && (
                            <div className="fixed inset-0 z-10 bg-transparent" onClick={() => setShowExtraordinaryDropdown(false)} />
                        )}
                    </div>
                    <textarea
                        value={orderNotes}
                        onChange={e => setOrderNotes(e.target.value)}
                        placeholder={t('bodegaOrders.observationsShort')}
                        rows={2}
                        className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-base sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 resize-none"
                    />
                </div>
            </div>

            {/* Thumb-Friendly Sticky Bottom Dock (clears BOTH mobile nav dock and right-side AI FAB!) */}
            <div
                style={{
                    position: 'sticky',
                    bottom: 'calc(116px + env(safe-area-inset-bottom))',
                    marginLeft: '0px',
                    marginRight: '60px',
                }}
                className="px-3 py-2.5 rounded-2xl bg-zinc-900 text-white shadow-xl flex items-center justify-between gap-2 z-20"
            >
                <div className="flex items-center gap-2 min-w-0">
                    <div className="min-w-0">
                        <div className="text-[8.5px] font-bold uppercase tracking-wider text-zinc-400 leading-none">
                            {capturedToday}/{items.length}{isPilotBlind ? '' : ` · ${itemsToOrder}`}
                        </div>
                        <div className="text-[13px] font-extrabold text-[#FFC72C] tabular-nums truncate mt-0.5 leading-none">
                            {isPilotBlind ? '—' : formatCurrencyUsd(estimatedOrderCost)}
                        </div>
                    </div>
                </div>
                {isPilotBlind ? (
                    <button
                        type="button"
                        onClick={handleClosePilotCount}
                        disabled={!pilotCanClose || closingPilotCount}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-zinc-100 disabled:opacity-40 text-zinc-900 font-bold text-xs whitespace-nowrap shrink-0 cursor-pointer"
                    >
                        <Check size={13} />
                        <span>{closingPilotCount ? '...' : t('bodegaOrders.closePilotCountBtn')}</span>
                    </button>
                ) : (
                    <button
                        type="button"
                        onClick={handleSendToQb}
                        disabled={sendingToQb || !isCurrentWeek}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#DA291C] hover:bg-[#B81D13] disabled:opacity-50 text-white font-bold text-xs whitespace-nowrap shrink-0 cursor-pointer"
                    >
                        <Send size={13} />
                        <span>{sendingToQb ? '...' : t('bodegaOrders.sendQbShort')}</span>
                    </button>
                )}
            </div>
        </div>
    )
}
