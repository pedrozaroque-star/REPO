/**
 * @module components/inventory/orders/DailyOrderSplitCockpit
 * @description Vista de escritorio **Split Cockpit (Propuesta 5)** del módulo de Orden Diaria
 *              (`/inventory/orders`) de **Tacos Gavilan**:
 *              - 70% izquierda: hoja de captura ultra-limpia, monocroma con acentos quirúrgicos `#DA291C`.
 *              - 30% derecha: **Ticket de Orden** fijo (*sticky*) con total estimado en vivo (`USD`),
 *                desglose por categoría, progreso, extraordinarios, observaciones y acciones QuickBooks.
 *
 * @businessRules
 * - Paridad funcional 100% con el flujo previo: respeta `orderType` (`daily`/`liquids`/`uniforms`),
 *   `PAR Ideal` toggleable, `Usar PAR de:`, `Boost PAR` (`0%–25%`), `isHighLeftover`, `isNegativeAdjust`,
 *   `isHighAdjust`, `isHighFinal`, `isMultiPiecePack`, `Papelito / pza`, `Extraordinarios` (copiando
 *   costo y unidad de medida desde `mappedItems`), `Solo Rastreo` (`Flan`, `Cheesecake`), y navegación
 *   con teclado (`#input_${rowIndex}_0` / `_1` con `Enter` / `↑↓←→`).
 * - Paleta oficial Tacos Gavilan 90/8/2 (`#DA291C`, `#FFC72C`, neutros slate, punto verde solo Sync/Enviada).
 * - Compatible 100% con modo claro y oscuro (`dark:*`) y bilingüe (`ES`/`EN`).
 *
 * @dataFlow
 * - Componente puramente presentacional controlado por estado/handlers de `app/inventory/orders/page.tsx`.
 */

'use client'

import React, { useMemo, useState } from 'react'
import {
    AlertTriangle,
    ArrowLeft,
    ArrowRight,
    ArrowRightLeft,
    Check,
    ChevronLeft,
    ChevronRight,
    Download,
    Eye,
    EyeOff,
    Info,
    Plus,
    Printer,
    Save,
    Search,
    Send,
    Shirt,
    Trash2,
    X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { formatStoreDisplayName } from '@/lib/store-display'
import { isTrackOnlyOrderItem, addDays } from '@/app/inventory/orders/utils'
import type { OrderType } from '@/app/inventory/orders/actions'
import {
    classifyOrderItemCategory,
    cleanPackagingLabel,
    formatCurrencyUsd,
    isPapelitoLine,
    type OrderCategoryKey,
} from './order-ui-helpers'

export interface DailyOrderViewProps {
    storeId: string
    storeName: string
    activeMonday: string
    todayStr: string
    isCurrentWeek: boolean
    orderType: OrderType
    selectedOrderDate: string
    tomorrowDayLabel: string
    tomorrowFormatted: string
    overrideDayField: string
    setOverrideDayField: (v: string) => void
    parBoostPercent: number
    setParBoostPercent: (v: number) => void
    handleOrderDateChange: (dateStr: string) => void
    items: any[]
    orderLines: any[]
    orderableLines: any[]
    extraordinaryLines: any[]
    trackingLines: any[]
    counts: Record<string, Record<string, number>>
    countSources: Record<string, Record<string, string>>
    adjustments: Record<string, number | string>
    setAdjustments: React.Dispatch<React.SetStateAction<Record<string, number | string>>>
    setOrderLines: React.Dispatch<React.SetStateAction<any[]>>
    handleInlineLeftoverChange: (itemId: string, value: string) => void
    handleInlineLeftoverBlur: (itemId: string) => void
    handleGridKeyDown: (e: React.KeyboardEvent<HTMLInputElement>, r: number, c: number) => void
    handleAcceptSingleSuggested: (itemId: string, suggestedVal: number) => void
    showParIdealCol: boolean
    toggleParIdealCol: () => void
    showSuggestedCol: boolean
    setShowIdealInfo: (v: boolean) => void
    isLiveSaving: boolean
    hasUnsavedAdjustments: boolean
    leftoverSyncError: string | null
    setLeftoverSyncError: (v: string | null) => void
    isAutoOrderVisible: boolean
    isPilotBlind: boolean
    pilotCanClose: boolean
    closingPilotCount: boolean
    pilotSession: any
    handleClosePilotCount: () => void
    existingOrder: any
    capturedToday: number
    readyTodayCount: number
    itemsToOrder: number
    excessItems: number
    estimatedOrderCost: number
    mappedItems: any[]
    extraordinarySearch: string
    setExtraordinarySearch: (v: string) => void
    showExtraordinaryDropdown: boolean
    setShowExtraordinaryDropdown: (v: boolean) => void
    orderNotes: string
    setOrderNotes: (v: string) => void
    saving: boolean
    sendingToQb: boolean
    handleGenerateOrder: () => void
    handleSendToQb: () => void
    setShowTransferModal: (v: boolean) => void
    resolveEffectiveOrderUnitCost: (line: any) => number
    resolveEffectiveOrderLineQty: (line: any, adjustments: Record<string, number | string>, orderType: OrderType) => { isReady: boolean; finalQty: number }
    renderItemName: (name: string, className?: string) => React.ReactNode
}

const DAY_OVERRIDE_OPTIONS: Array<{ value: string; es: string; en: string }> = [
    { value: 'mon_par', es: 'Lunes', en: 'Monday' },
    { value: 'tue_par', es: 'Martes', en: 'Tuesday' },
    { value: 'wed_par', es: 'Miércoles', en: 'Wednesday' },
    { value: 'thu_par', es: 'Jueves', en: 'Thursday' },
    { value: 'fri_par', es: 'Viernes', en: 'Friday' },
    { value: 'sat_par', es: 'Sábado', en: 'Saturday' },
    { value: 'sun_par', es: 'Domingo', en: 'Sunday' },
]

export default function DailyOrderSplitCockpit(props: DailyOrderViewProps) {
    const { t, language } = useLanguage()
    const [searchQuery, setSearchQuery] = useState('')

    const {
        storeId,
        storeName,
        activeMonday,
        todayStr,
        isCurrentWeek,
        orderType,
        selectedOrderDate,
        tomorrowDayLabel,
        tomorrowFormatted,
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
        countSources,
        adjustments,
        setAdjustments,
        setOrderLines,
        handleInlineLeftoverChange,
        handleInlineLeftoverBlur,
        handleGridKeyDown,
        handleAcceptSingleSuggested,
        showParIdealCol,
        toggleParIdealCol,
        showSuggestedCol,
        setShowIdealInfo,
        isLiveSaving,
        hasUnsavedAdjustments,
        leftoverSyncError,
        setLeftoverSyncError,
        isAutoOrderVisible,
        isPilotBlind,
        pilotCanClose,
        closingPilotCount,
        pilotSession,
        handleClosePilotCount,
        existingOrder,
        capturedToday,
        readyTodayCount,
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
        handleGenerateOrder,
        handleSendToQb,
        setShowTransferModal,
        resolveEffectiveOrderUnitCost,
        resolveEffectiveOrderLineQty,
        renderItemName,
    } = props

    const q = searchQuery.trim().toLowerCase()
    const matchesQuery = (line: any) => {
        if (!q) return true
        return (
            String(line.item_name || '').toLowerCase().includes(q) ||
            String(line.unit_description || '').toLowerCase().includes(q)
        )
    }
    const visibleOrderableLines = orderableLines.filter(matchesQuery)
    const visibleExtraordinaryLines = extraordinaryLines.filter(matchesQuery)
    const visibleTrackingLines = trackingLines.filter(matchesQuery)

    const filteredExtraordinary = useMemo(
        () =>
            mappedItems.filter(item => {
                const isAlreadyAdded = orderLines.some(l => l.inventory_item_id === item.id)
                const matchesSearch = item.name.toLowerCase().includes(extraordinarySearch.toLowerCase())
                return !isAlreadyAdded && matchesSearch
            }),
        [mappedItems, orderLines, extraordinarySearch]
    )

    const categoryBreakdown = useMemo(() => {
        const totals: Record<OrderCategoryKey, number> = {
            meats: 0,
            tortillas: 0,
            salsas: 0,
            drinks: 0,
            other: 0,
        }
        for (const l of orderLines) {
            const { isReady, finalQty } = resolveEffectiveOrderLineQty(l, adjustments, orderType)
            if (!isReady || finalQty <= 0) continue
            const cost = resolveEffectiveOrderUnitCost(l)
            const amt = Number.isFinite(cost) ? finalQty * cost : 0
            totals[classifyOrderItemCategory(l.item_name)] += amt
        }
        const sum = Object.values(totals).reduce((a, b) => a + b, 0) || 1
        const entries: Array<{ key: OrderCategoryKey; label: string; value: number; pct: number; barColor: string }> = [
            { key: 'meats', label: t('bodegaOrders.catMeats'), value: totals.meats, pct: Math.round((totals.meats / sum) * 100), barColor: 'bg-[#DA291C]' },
            { key: 'tortillas', label: t('bodegaOrders.catTortillas'), value: totals.tortillas, pct: Math.round((totals.tortillas / sum) * 100), barColor: 'bg-zinc-900 dark:bg-zinc-100' },
            { key: 'salsas', label: t('bodegaOrders.catSalsas'), value: totals.salsas, pct: Math.round((totals.salsas / sum) * 100), barColor: 'bg-[#FFC72C]' },
            { key: 'drinks', label: t('bodegaOrders.catDrinks'), value: totals.drinks, pct: Math.round((totals.drinks / sum) * 100), barColor: 'bg-zinc-400 dark:bg-zinc-500' },
            { key: 'other', label: t('bodegaOrders.catOther'), value: totals.other, pct: Math.round((totals.other / sum) * 100), barColor: 'bg-zinc-300 dark:bg-zinc-600' },
        ]
        return entries.filter(e => e.value > 0)
    }, [orderLines, adjustments, orderType, resolveEffectiveOrderLineQty, resolveEffectiveOrderUnitCost, t])

    if (!isCurrentWeek) {
        return (
            <div className="p-16 text-center text-slate-500 dark:text-slate-400 flex flex-col items-center gap-4">
                <AlertTriangle className="w-10 h-10 text-amber-500" />
                <span className="text-base font-bold text-slate-700 dark:text-slate-200">{t('bodegaOrders.notCurrentWeek')}</span>
                <button
                    type="button"
                    onClick={() => handleOrderDateChange(todayStr)}
                    className="px-4 py-2 bg-[#DA291C] hover:bg-[#B81D13] text-white font-bold text-xs rounded-xl shadow-xs transition-colors cursor-pointer"
                >
                    {t('bodegaOrders.backToToday')}
                </button>
            </div>
        )
    }

    const pendingCount = Math.max(0, items.length - capturedToday)
    const pctDone = items.length ? Math.round((capturedToday / items.length) * 100) : 0
    const colSpanAll =
        7 + (showParIdealCol ? 1 : 0) + (showSuggestedCol ? 1 : 0)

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

    return (
        <div className="p-3 sm:p-4 bg-slate-50/70 dark:bg-slate-950/50 rounded-b-2xl">
            {/* Compact Status Banners (only shown when relevant) */}
            {existingOrder?.qb_estimate_number && (
                <div className="mb-3 bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/80 px-4 py-2.5 rounded-xl flex flex-wrap gap-3 items-center justify-between">
                    <div className="flex items-center gap-2.5">
                        <span className="w-6 h-6 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0">
                            <Check className="w-3.5 h-3.5" />
                        </span>
                        <div>
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="font-bold text-slate-900 dark:text-white text-xs">{t('bodegaOrders.orderSent')}</span>
                                {existingOrder?.qb_invoice_number && (
                                    <span className="text-[11px] font-bold bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 px-2 py-0.5 rounded-full">
                                        {t('bodegaOrders.qbInvoiceReconciledBadge', { number: existingOrder.qb_invoice_number })}
                                    </span>
                                )}
                            </div>
                            <p className="text-[11px] text-slate-600 dark:text-slate-400">
                                {t('bodegaOrders.orderSentDesc', { number: existingOrder.qb_estimate_number })}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={() => window.open(`/api/inventory/orders/estimate-pdf?estimateId=${existingOrder.qb_estimate_id}`, '_blank')}
                        className="inline-flex items-center gap-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 px-3 py-1.5 rounded-lg font-semibold text-xs transition-colors cursor-pointer"
                    >
                        <Download size={13} /> {t('bodegaOrders.printPdf')}
                    </button>
                </div>
            )}

            {leftoverSyncError && (
                <div className="mb-3 px-4 py-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-xl flex items-center justify-between text-xs text-red-800 dark:text-red-200 font-semibold">
                    <div className="flex items-center gap-2">
                        <AlertTriangle className="w-4 h-4 shrink-0 text-[#DA291C]" />
                        <span>{leftoverSyncError}</span>
                    </div>
                    <button
                        type="button"
                        onClick={() => setLeftoverSyncError(null)}
                        className="text-red-600 dark:text-red-300 hover:text-red-800 p-1 rounded cursor-pointer"
                    >
                        <X size={14} />
                    </button>
                </div>
            )}

            {/* ============ SPLIT 70 / 30 COCKPIT ============ */}
            <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_316px] lg:grid-cols-[minmax(0,1fr)_288px] gap-4 items-start">
                {/* LEFT: Clean Capture Sheet */}
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-2xs min-w-0">
                    {/* Single Quiet Control Strip */}
                    <div className="px-3.5 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                            {/* Date Navigation */}
                            <div className="inline-flex items-center bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg overflow-hidden h-8 text-xs">
                                <button
                                    type="button"
                                    onClick={() => handleOrderDateChange(addDays(selectedOrderDate, -1))}
                                    className="px-2 h-full hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors cursor-pointer"
                                    title={t('bodegaOrders.yesterdayShort')}
                                >
                                    <ChevronLeft size={14} />
                                </button>
                                <button
                                    type="button"
                                    onClick={() => handleOrderDateChange(todayStr)}
                                    className={`px-2.5 h-full font-bold border-x border-slate-200 dark:border-slate-800 transition-colors cursor-pointer ${
                                        selectedOrderDate === todayStr
                                            ? 'bg-red-50 dark:bg-red-950/50 text-[#DA291C]'
                                            : 'text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                                    }`}
                                >
                                    {t('bodegaOrders.today')}
                                </button>
                                <input
                                    type="date"
                                    value={selectedOrderDate}
                                    onChange={e => handleOrderDateChange(e.target.value)}
                                    className="bg-transparent text-slate-900 dark:text-slate-100 font-semibold text-xs px-2 h-full outline-none cursor-pointer tabular-nums"
                                />
                                <button
                                    type="button"
                                    onClick={() => handleOrderDateChange(addDays(selectedOrderDate, 1))}
                                    className="px-2 h-full border-l border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors cursor-pointer"
                                    title={t('bodegaOrders.tomorrowShort')}
                                >
                                    <ChevronRight size={14} />
                                </button>
                            </div>

                            {/* PAR Override Day */}
                            {orderType === 'daily' && (
                                <label className="inline-flex items-center gap-1.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 h-8 text-xs text-slate-500 dark:text-slate-400">
                                    <span className="font-semibold">{t('bodegaOrders.useParOf')}:</span>
                                    <select
                                        value={overrideDayField}
                                        onChange={e => setOverrideDayField(e.target.value)}
                                        className="bg-transparent text-slate-900 dark:text-slate-100 font-bold outline-none cursor-pointer"
                                    >
                                        <option value="auto">{t('bodegaOrders.parAutoShort', { day: tomorrowDayLabel })}</option>
                                        {DAY_OVERRIDE_OPTIONS.map(opt => (
                                            <option key={opt.value} value={opt.value}>
                                                {language === 'es' ? opt.es : opt.en}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            )}

                            {/* PAR Boost */}
                            <label className="inline-flex items-center gap-1.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 h-8 text-xs text-slate-500 dark:text-slate-400">
                                <span className="font-semibold">Boost:</span>
                                <select
                                    value={parBoostPercent}
                                    onChange={e => setParBoostPercent(Number(e.target.value))}
                                    className="bg-transparent text-slate-900 dark:text-slate-100 font-bold outline-none cursor-pointer"
                                >
                                    <option value="0">0%</option>
                                    <option value="10">+10%</option>
                                    <option value="15">+15%</option>
                                    <option value="20">+20%</option>
                                    <option value="25">+25%</option>
                                </select>
                            </label>

                            {/* Toggle PAR Ideal */}
                            <button
                                type="button"
                                onClick={toggleParIdealCol}
                                className={`inline-flex items-center gap-1.5 px-2.5 h-8 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${
                                    showParIdealCol
                                        ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-900 dark:border-slate-100'
                                        : 'bg-white dark:bg-slate-950 text-slate-500 dark:text-slate-400 border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                                }`}
                                title={t('bodegaOrders.toggleParIdeal')}
                            >
                                {showParIdealCol ? <Eye size={12} /> : <EyeOff size={12} />}
                                <span>{t('bodegaOrders.toggleParIdeal')}</span>
                            </button>
                        </div>

                        <div className="flex items-center gap-2.5">
                            {/* Search filter */}
                            <div className="relative">
                                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                                <input
                                    type="text"
                                    value={searchQuery}
                                    onChange={e => setSearchQuery(e.target.value)}
                                    placeholder={t('bodegaOrders.filterItemsPlaceholder')}
                                    className="w-36 xl:w-44 h-8 pl-8 pr-6 text-xs bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 outline-none focus:ring-2 focus:ring-[#DA291C]/30 focus:border-[#DA291C]"
                                />
                                {searchQuery && (
                                    <button
                                        type="button"
                                        onClick={() => setSearchQuery('')}
                                        className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                                    >
                                        <X size={12} />
                                    </button>
                                )}
                            </div>

                            {/* Live Sync Status */}
                            <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold whitespace-nowrap select-none">
                                <span
                                    className={`w-2 h-2 rounded-full ${
                                        isLiveSaving
                                            ? 'bg-amber-500 animate-ping'
                                            : hasUnsavedAdjustments
                                            ? 'bg-amber-500'
                                            : 'bg-emerald-500'
                                    }`}
                                />
                                <span
                                    className={
                                        hasUnsavedAdjustments && !isLiveSaving
                                            ? 'text-amber-700 dark:text-amber-300'
                                            : 'text-emerald-700 dark:text-emerald-400'
                                    }
                                >
                                    {isLiveSaving
                                        ? t('bodegaOrders.syncingLive')
                                        : hasUnsavedAdjustments
                                        ? t('bodegaOrders.unsavedAdjustmentsBadge')
                                        : t('bodegaOrders.syncedLive')}
                                </span>
                            </div>
                        </div>
                    </div>

                    {/* Subtle single-line rule notice */}
                    <div className="px-3.5 py-1.5 bg-white dark:bg-slate-900 border-b border-slate-100 dark:border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                        <span className="inline-flex items-center gap-1.5">
                            {orderType === 'uniforms' ? (
                                <>
                                    <Shirt size={12} className="text-emerald-600 shrink-0" />
                                    <span>{t('bodegaOrders.manualUniformsBanner')}</span>
                                </>
                            ) : (
                                <>
                                    <strong className="text-slate-700 dark:text-slate-200">{t('bodegaOrders.orderForDate')} {tomorrowDayLabel} ({tomorrowFormatted})</strong>
                                    <span className="text-slate-300 dark:text-slate-700">·</span>
                                    <span>{t('bodegaOrders.manualOnlyBannerDesc')}</span>
                                </>
                            )}
                        </span>
                        <span className="text-slate-400 dark:text-slate-500">{t('bodegaOrders.keyboardHint')}</span>
                    </div>

                    {/* Clean Monochromatic Data Table */}
                    <div className="overflow-x-auto">
                        <table className="w-full text-sm border-collapse">
                            <thead>
                                <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                    <th className="py-2.5 pl-4 pr-2 text-left min-w-[205px]">
                                        {t('bodegaOrders.item')} · {t('bodegaOrders.packagingCol')} · {t('bodegaOrders.costCol')}
                                    </th>
                                    {showParIdealCol && (
                                        <th className="py-2.5 px-1.5 text-center w-[58px]">
                                            <div className="inline-flex items-center gap-0.5">
                                                <span>Ideal</span>
                                                <button
                                                    type="button"
                                                    onClick={() => setShowIdealInfo(true)}
                                                    className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                                                    title={t('bodegaOrders.parIdeal')}
                                                >
                                                    <Info size={11} />
                                                </button>
                                            </div>
                                        </th>
                                    )}
                                    <th className="py-2.5 px-1.5 text-center w-[64px]">
                                        {orderType === 'daily' ? t('bodegaOrders.parTomorrow') : 'PAR'}
                                    </th>
                                    {showSuggestedCol && (
                                        <th className="py-2.5 px-1.5 text-center w-[68px]">
                                            {t('bodegaOrders.suggested')}
                                        </th>
                                    )}
                                    <th className="py-2.5 px-2 text-center w-[92px] text-[#DA291C] dark:text-red-400">
                                        {orderType === 'uniforms' ? t('bodegaOrders.inStock') : t('bodegaOrders.leftover')}
                                    </th>
                                    <th className="py-2.5 px-1.5 text-center w-[54px]">{t('bodegaOrders.orderCol')}</th>
                                    <th className="py-2.5 px-1.5 text-center w-[76px]" title={t('bodegaOrders.adjustColTooltip')}>
                                        {t('bodegaOrders.adjustCol')}
                                    </th>
                                    <th className="py-2.5 px-1.5 text-center w-[54px]">{t('bodegaOrders.finalQty')}</th>
                                    <th className="py-2.5 pl-1.5 pr-4 text-right w-[82px]">{t('bodegaOrders.amountCol')}</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                                {/* ---- Orderable items ---- */}
                                {visibleOrderableLines.map((line, rowIndex) => {
                                    const rawAdj = adjustments[line.inventory_item_id]
                                    const adjNum = rawAdj !== undefined && rawAdj !== '' ? Number(rawAdj) : undefined
                                    const hasManualAdj = adjNum !== undefined && !isNaN(adjNum)
                                    const finalQty = hasManualAdj ? adjNum : line.calculated_qty
                                    const isNegative = line.calculated_qty < 0
                                    const hasEffectiveLeftover =
                                        (line.leftover_value !== null && line.leftover_value !== undefined) ||
                                        (line.effective_leftover !== null && line.effective_leftover !== undefined)
                                    const hideFinalCell = !hasEffectiveLeftover && !(orderType !== 'daily' && hasManualAdj)
                                    const currentLeftover = counts[line.inventory_item_id]?.[selectedOrderDate]
                                    const currentCountSource =
                                        countSources[line.inventory_item_id]?.[selectedOrderDate] ?? line.count_source ?? null
                                    const isPersistedAutoCycle =
                                        orderType === 'daily' &&
                                        currentLeftover !== undefined &&
                                        currentCountSource === 'auto_cycle_v2'
                                    const isAutoBackedRow =
                                        orderType === 'daily' &&
                                        (isPersistedAutoCycle ||
                                            (currentLeftover === undefined &&
                                                line.effective_leftover !== null &&
                                                line.effective_leftover !== undefined))
                                    const par = line.par_value || 0
                                    const isTrackOnlyDaily = !line.is_extraordinary && orderType === 'daily' && isTrackOnlyOrderItem(line)
                                    const isHighLeftover =
                                        orderType !== 'uniforms' &&
                                        !line.is_extraordinary &&
                                        !isTrackOnlyDaily &&
                                        currentLeftover !== undefined &&
                                        currentLeftover !== null &&
                                        par > 0 &&
                                        ((par >= 3 && currentLeftover >= par * 1.5 && currentLeftover - par >= 4) ||
                                            (par < 3 && currentLeftover >= 8))
                                    const isExcess = currentLeftover !== undefined && currentLeftover !== null && par > 0 && currentLeftover > par
                                    const isNegativeAdjust = hasManualAdj && adjNum! < 0
                                    const isHighAdjust =
                                        !isTrackOnlyDaily &&
                                        hasManualAdj &&
                                        adjNum! >= 0 &&
                                        ((par >= 4 && adjNum! >= par * 2.5 && adjNum! - par >= 8) ||
                                            (par < 4 && par > 0 && adjNum! >= 25) ||
                                            (par === 0 && adjNum! >= 50))
                                    const isHighFinal = !isTrackOnlyDaily && par > 0 && finalQty > Math.max(par * 2.5, 30)
                                    const isMultiPiecePack =
                                        !isPapelitoLine(line) &&
                                        line.unit_measure === 'pza' &&
                                        /pack|paq|bag|bolsa|case|caja/i.test(line.unit_description || '')
                                    const unitCost = resolveEffectiveOrderUnitCost(line)
                                    const hasCost = line.purchase_unit_cost !== undefined && line.purchase_unit_cost !== null
                                    const rowAmount = !hideFinalCell && finalQty > 0 && hasCost ? finalQty * unitCost : 0
                                    const isUnfilled = currentLeftover === undefined && orderType !== 'uniforms'

                                    return (
                                        <tr
                                            key={line.inventory_item_id}
                                            className={`transition-colors ${
                                                isNegativeAdjust
                                                    ? 'bg-red-50/70 dark:bg-red-950/30'
                                                    : isHighLeftover
                                                    ? 'bg-amber-50/70 dark:bg-amber-950/25'
                                                    : isNegative
                                                    ? 'bg-red-50/30 dark:bg-red-950/15'
                                                    : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/40'
                                            }`}
                                        >
                                            {/* Producto + Empaque + Costo */}
                                            <td className="py-2 pl-4 pr-2">
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    {renderItemName(line.item_name, 'text-[13px] font-semibold text-slate-900 dark:text-slate-100 leading-tight')}
                                                    {isHighLeftover && (
                                                        <span
                                                            className="text-[9.5px] font-bold bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-700 px-1.5 py-0.5 rounded-full"
                                                            title={t('bodegaOrders.anomalyReasonHighLeftover')
                                                                .replace('{leftover}', String(currentLeftover))
                                                                .replace('{par}', String(par))
                                                                .replace('{percent}', String(Math.round(((currentLeftover - par) / par) * 100)))}
                                                        >
                                                            {t('bodegaOrders.highVsParShort')}
                                                        </span>
                                                    )}
                                                    {isExcess && !isHighLeftover && (
                                                        <span className="text-[9.5px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 px-1.5 py-0.5 rounded-full">
                                                            {t('bodegaOrders.excessBadgeShort')}
                                                        </span>
                                                    )}
                                                    {hasManualAdj && !isNegativeAdjust && !isHighAdjust && (
                                                        <span className="text-[9.5px] font-bold bg-red-50 dark:bg-red-950/60 text-[#DA291C] dark:text-red-300 border border-red-200 dark:border-red-800 px-1.5 py-0.5 rounded-full">
                                                            {t('bodegaOrders.adjustedShort')}
                                                        </span>
                                                    )}
                                                    {isPersistedAutoCycle && (
                                                        <span
                                                            title={t('bodegaOrders.autoCycleUnverifiedTooltip')}
                                                            className="text-[9.5px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 px-1.5 py-0.5 rounded-full"
                                                        >
                                                            {t('bodegaOrders.autoCycleUnverifiedChip')}
                                                        </span>
                                                    )}
                                                </div>
                                                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-tight">
                                                    <span>{cleanPackagingLabel(line.unit_description) || '—'}</span>
                                                    {hasCost && (
                                                        <>
                                                            <span className="text-slate-300 dark:text-slate-700">·</span>
                                                            <span className="tabular-nums font-medium text-slate-600 dark:text-slate-300">
                                                                ${unitCost.toFixed(2)} {isPapelitoLine(line) ? t('bodegaOrders.perPieceSuffix') : t('bodegaOrders.perPackCostSuffix')}
                                                            </span>
                                                        </>
                                                    )}
                                                    {isMultiPiecePack && (
                                                        <span className="text-[9.5px] font-semibold text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 px-1.5 rounded">
                                                            {t('bodegaOrders.countPacksHint').replace(/📦\s*/g, '')}
                                                        </span>
                                                    )}
                                                </div>
                                            </td>

                                            {/* PAR Ideal */}
                                            {showParIdealCol && (
                                                <td className="py-2 px-1.5 text-center text-xs font-medium text-slate-400 dark:text-slate-500 tabular-nums">
                                                    {(line.par_ideal_value ?? line.par_ideal) ?? '—'}
                                                </td>
                                            )}

                                            {/* PAR Mañana */}
                                            <td className="py-2 px-1.5 text-center text-[13px] font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                                                {line.par_value}
                                            </td>

                                            {/* Sugerido (legacy hidden flag preserved) */}
                                            {showSuggestedCol && (
                                                <td className="py-2 px-1.5 text-center text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                                                    {isPilotBlind ? '—' : line.suggested_leftover !== null && line.suggested_leftover !== undefined ? (
                                                        <span className="inline-flex items-center gap-1">
                                                            <span>{line.suggested_leftover}</span>
                                                            {orderType === 'daily' && (currentLeftover === undefined || isPersistedAutoCycle) && (
                                                                <button
                                                                    type="button"
                                                                    tabIndex={-1}
                                                                    onClick={() => handleAcceptSingleSuggested(line.inventory_item_id, Number(line.suggested_leftover))}
                                                                    className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 rounded px-1 cursor-pointer"
                                                                >
                                                                    <Check size={10} />
                                                                </button>
                                                            )}
                                                        </span>
                                                    ) : '—'}
                                                </td>
                                            )}

                                            {/* Sobrante Editable */}
                                            <td className="py-1.5 px-1.5 text-center">
                                                {orderType === 'uniforms' ? (
                                                    <div className="inline-flex items-center justify-center min-w-[68px] h-8 px-2 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-bold text-xs text-slate-800 dark:text-slate-100 tabular-nums">
                                                        {currentLeftover !== undefined ? currentLeftover : '—'}
                                                    </div>
                                                ) : (
                                                    <div className="inline-flex flex-col items-center">
                                                        <input
                                                            id={`input_${rowIndex}_0`}
                                                            type="number"
                                                            min="0"
                                                            placeholder={isAutoBackedRow ? String(line.effective_leftover) : '—'}
                                                            value={currentLeftover !== undefined ? currentLeftover : ''}
                                                            onChange={e => handleInlineLeftoverChange(line.inventory_item_id, e.target.value)}
                                                            onBlur={() => handleInlineLeftoverBlur(line.inventory_item_id)}
                                                            onKeyDown={e => handleGridKeyDown(e, rowIndex, 0)}
                                                            onFocus={e => e.target.select()}
                                                            className={`w-[72px] h-8 px-2 rounded-lg text-center text-sm font-bold outline-none tabular-nums transition-all ${
                                                                isHighLeftover
                                                                    ? 'bg-amber-50 dark:bg-amber-950/50 border border-amber-400 text-amber-900 dark:text-amber-100 focus:ring-2 focus:ring-amber-400/40'
                                                                    : isUnfilled
                                                                    ? 'bg-slate-50 dark:bg-slate-950 border border-dashed border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-300 dark:placeholder:text-slate-600 focus:border-solid focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20 focus:bg-white dark:focus:bg-slate-900'
                                                                    : 'bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20'
                                                            }`}
                                                        />
                                                        {!isPilotBlind && line.variance !== null && line.variance !== undefined && currentLeftover !== undefined && (
                                                            <span
                                                                className={`text-[9px] font-bold mt-0.5 tabular-nums ${
                                                                    (line as any).within_tolerance === true || line.variance === 0
                                                                        ? 'text-emerald-600'
                                                                        : Math.abs(line.variance) <= 2
                                                                        ? 'text-amber-700 dark:text-amber-400'
                                                                        : 'text-[#DA291C]'
                                                                }`}
                                                            >
                                                                {line.variance > 0 ? `+${line.variance}` : line.variance}
                                                            </span>
                                                        )}
                                                    </div>
                                                )}
                                            </td>

                                            {/* Pedir */}
                                            <td
                                                className={`py-2 px-1.5 text-center text-[13px] font-bold tabular-nums ${
                                                    isNegative
                                                        ? 'text-[#DA291C]'
                                                        : !hasEffectiveLeftover
                                                        ? 'text-slate-300 dark:text-slate-600'
                                                        : line.calculated_qty === 0
                                                        ? 'text-slate-400 dark:text-slate-500'
                                                        : 'text-slate-800 dark:text-slate-100'
                                                }`}
                                            >
                                                {isPilotBlind ? '—' : !hasEffectiveLeftover ? '—' : line.calculated_qty}
                                            </td>

                                            {/* Ajuste Editable */}
                                            <td className="py-1.5 px-1 text-center">
                                                <div className="relative inline-flex items-center justify-center">
                                                    <input
                                                        id={`input_${rowIndex}_1`}
                                                        type="text"
                                                        inputMode="decimal"
                                                        placeholder="—"
                                                        title={t('bodegaOrders.adjustColTooltip')}
                                                        disabled={isPilotBlind}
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
                                                        onKeyDown={e => handleGridKeyDown(e, rowIndex, 1)}
                                                        onFocus={e => e.target.select()}
                                                        className={`w-[58px] h-8 px-1.5 rounded-lg text-center text-xs font-bold outline-none tabular-nums transition-all ${
                                                            isNegativeAdjust
                                                                ? 'bg-red-50 dark:bg-red-950/60 border border-[#DA291C] text-[#DA291C]'
                                                                : isHighAdjust
                                                                ? 'bg-amber-50 dark:bg-amber-950/60 border border-amber-500 text-amber-900 dark:text-amber-100'
                                                                : hasManualAdj
                                                                ? 'bg-white dark:bg-slate-950 border-2 border-slate-900 dark:border-slate-200 text-slate-900 dark:text-white'
                                                                : 'bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 placeholder:text-slate-300 dark:placeholder:text-slate-600 focus:bg-white dark:focus:bg-slate-900 focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20'
                                                        }`}
                                                    />
                                                    {rawAdj !== undefined && !isPilotBlind && (
                                                        <button
                                                            type="button"
                                                            tabIndex={-1}
                                                            onClick={() => {
                                                                setAdjustments(prev => {
                                                                    const copy = { ...prev }
                                                                    delete copy[line.inventory_item_id]
                                                                    return copy
                                                                })
                                                            }}
                                                            title={t('bodegaOrders.clearAdjustmentTitle')}
                                                            className="ml-0.5 text-slate-300 hover:text-[#DA291C] p-0.5 rounded cursor-pointer"
                                                        >
                                                            <X size={11} />
                                                        </button>
                                                    )}
                                                </div>
                                                {(isNegativeAdjust || isHighAdjust) && (
                                                    <div className={`text-[9px] font-bold mt-0.5 ${isNegativeAdjust ? 'text-[#DA291C]' : 'text-amber-700 dark:text-amber-400'}`}>
                                                        {isNegativeAdjust ? t('bodegaOrders.invalidShort') : t('bodegaOrders.anomalyWarningAdjustChip').replace(/⚠️\s*/g, '')}
                                                    </div>
                                                )}
                                            </td>

                                            {/* Final */}
                                            <td className="py-2 px-1.5 text-center tabular-nums">
                                                {isPilotBlind || hideFinalCell ? (
                                                    <span className="text-slate-300 dark:text-slate-600">—</span>
                                                ) : (
                                                    <div className="inline-flex flex-col items-center">
                                                        <span className={`text-[13px] font-extrabold ${finalQty > 0 ? 'text-[#DA291C] dark:text-red-400' : 'text-slate-400 dark:text-slate-500'}`}>
                                                            {finalQty}
                                                        </span>
                                                        {isHighFinal && (
                                                            <span className="text-[8.5px] font-bold text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 px-1 rounded mt-0.5">
                                                                {t('bodegaOrders.anomalyHighFinalBadge')}
                                                            </span>
                                                        )}
                                                    </div>
                                                )}
                                            </td>

                                            {/* Importe USD */}
                                            <td className="py-2 pl-1.5 pr-4 text-right text-xs font-semibold tabular-nums text-slate-600 dark:text-slate-300">
                                                {isPilotBlind ? (
                                                    <span className="text-slate-300 dark:text-slate-600">—</span>
                                                ) : rowAmount > 0 ? (
                                                    formatCurrencyUsd(rowAmount)
                                                ) : (
                                                    <span className="text-slate-300 dark:text-slate-600">—</span>
                                                )}
                                            </td>
                                        </tr>
                                    )
                                })}

                                {/* ---- Extraordinary items ---- */}
                                {visibleExtraordinaryLines.length > 0 && (
                                    <tr className="bg-amber-50/60 dark:bg-amber-950/25">
                                        <td colSpan={colSpanAll} className="py-2 px-4 text-[10.5px] font-extrabold uppercase tracking-wider text-amber-900 dark:text-amber-300 border-y border-amber-200 dark:border-amber-800/70">
                                            {t('bodegaOrders.extraordinaryItemsHeader')} ({visibleExtraordinaryLines.length})
                                        </td>
                                    </tr>
                                )}
                                {visibleExtraordinaryLines.map((line, idx) => {
                                    const rowIndex = visibleOrderableLines.length + idx
                                    const rawAdj = adjustments[line.inventory_item_id]
                                    const adjNum = rawAdj !== undefined && rawAdj !== '' ? Number(rawAdj) : undefined
                                    const finalQty = adjNum !== undefined && !isNaN(adjNum) ? adjNum : line.calculated_qty
                                    const isNegativeAdjust = adjNum !== undefined && !isNaN(adjNum) && adjNum < 0
                                    const isHighAdjust = adjNum !== undefined && !isNaN(adjNum) && adjNum >= 50
                                    const unitCost = resolveEffectiveOrderUnitCost(line)
                                    const hasCost = line.purchase_unit_cost !== undefined && line.purchase_unit_cost !== null
                                    const rowAmount = finalQty > 0 && hasCost ? finalQty * unitCost : 0

                                    return (
                                        <tr key={line.inventory_item_id} className="bg-amber-50/20 dark:bg-amber-950/10 hover:bg-amber-50/50 dark:hover:bg-amber-950/20">
                                            <td className="py-2 pl-3 pr-2">
                                                <div className="flex items-center gap-2">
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
                                                        title={t('bodegaOrders.deleteExtraordinaryTitle')}
                                                        className="text-slate-400 hover:text-[#DA291C] p-1 rounded cursor-pointer"
                                                    >
                                                        <Trash2 size={14} />
                                                    </button>
                                                    <div>
                                                        {renderItemName(line.item_name, 'text-[13px] font-semibold text-slate-900 dark:text-slate-100 leading-tight')}
                                                        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                                            {cleanPackagingLabel(line.unit_description) || '—'}
                                                            {hasCost ? ` · $${unitCost.toFixed(2)}` : ''}
                                                        </div>
                                                    </div>
                                                </div>
                                            </td>
                                            {showParIdealCol && <td className="text-center text-slate-300 dark:text-slate-600">—</td>}
                                            <td className="text-center text-slate-300 dark:text-slate-600">—</td>
                                            {showSuggestedCol && <td className="text-center text-slate-300 dark:text-slate-600">—</td>}
                                            <td className="text-center text-slate-300 dark:text-slate-600">—</td>
                                            <td className="text-center text-slate-300 dark:text-slate-600">—</td>
                                            <td className="py-1.5 px-1 text-center">
                                                <input
                                                    id={`input_${rowIndex}_1`}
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
                                                    onKeyDown={e => handleGridKeyDown(e, rowIndex, 1)}
                                                    onFocus={e => e.target.select()}
                                                    className={`w-[58px] h-8 px-1.5 rounded-lg text-center text-xs font-bold outline-none tabular-nums ${
                                                        isNegativeAdjust
                                                            ? 'bg-red-50 dark:bg-red-950/60 border border-[#DA291C] text-[#DA291C] dark:text-red-300'
                                                            : isHighAdjust
                                                            ? 'bg-amber-50 dark:bg-amber-950/60 border border-amber-500 text-amber-900 dark:text-amber-100'
                                                            : 'bg-white dark:bg-slate-950 border-2 border-slate-900 dark:border-slate-200 text-slate-900 dark:text-white'
                                                    }`}
                                                />
                                            </td>
                                            <td className="py-2 px-1.5 text-center text-[13px] font-extrabold text-[#DA291C] dark:text-red-400 tabular-nums">
                                                {finalQty}
                                            </td>
                                            <td className="py-2 pl-1.5 pr-4 text-right text-xs font-semibold tabular-nums text-slate-600 dark:text-slate-300">
                                                {rowAmount > 0 ? formatCurrencyUsd(rowAmount) : '—'}
                                            </td>
                                        </tr>
                                    )
                                })}

                                {/* ---- Tracking-only items (Flan, Cheesecake) ---- */}
                                {visibleTrackingLines.length > 0 && (
                                    <tr className="bg-slate-50 dark:bg-slate-800/50">
                                        <td colSpan={colSpanAll} className="py-2 px-4 text-[10.5px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-y border-slate-200 dark:border-slate-700">
                                            {t('bodegaOrders.trackingOnly')} ({visibleTrackingLines.length})
                                        </td>
                                    </tr>
                                )}
                                {visibleTrackingLines.map((line, idx) => {
                                    const rowIndex = visibleOrderableLines.length + visibleExtraordinaryLines.length + idx
                                    const currentLeftover = counts[line.inventory_item_id]?.[selectedOrderDate]
                                    const currentTrackSource =
                                        countSources[line.inventory_item_id]?.[selectedOrderDate] ?? line.count_source ?? null
                                    const isPersistedAutoTrack =
                                        orderType === 'daily' &&
                                        currentLeftover !== undefined &&
                                        currentTrackSource === 'auto_cycle_v2'
                                    const isAutoBackedTrackRow =
                                        orderType === 'daily' &&
                                        (isPersistedAutoTrack ||
                                            (currentLeftover === undefined &&
                                                line.effective_leftover !== null &&
                                                line.effective_leftover !== undefined))
                                    const unitCost = resolveEffectiveOrderUnitCost(line)
                                    const hasCost = line.purchase_unit_cost !== undefined && line.purchase_unit_cost !== null
                                    return (
                                        <tr key={line.inventory_item_id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                                            <td className="py-2 pl-4 pr-2">
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    {renderItemName(line.item_name, 'text-[13px] font-semibold text-slate-600 dark:text-slate-300 leading-tight')}
                                                    {isPersistedAutoTrack && (
                                                        <span
                                                            title={t('bodegaOrders.autoCycleUnverifiedTooltip')}
                                                            className="text-[9.5px] font-bold bg-sky-50 dark:bg-sky-950/60 text-sky-800 dark:text-sky-300 border border-sky-200 dark:border-sky-800 px-1.5 py-0.5 rounded-full"
                                                        >
                                                            {t('bodegaOrders.autoCycleUnverifiedChip')}
                                                        </span>
                                                    )}
                                                </div>
                                                <div className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5">
                                                    {cleanPackagingLabel(line.unit_description) || '—'}
                                                    {hasCost ? ` · $${unitCost.toFixed(2)}` : ''}
                                                </div>
                                            </td>
                                            {showParIdealCol && (
                                                <td className="text-center text-xs text-slate-400 tabular-nums">{line.par_ideal_value || '—'}</td>
                                            )}
                                            <td className="text-center text-xs font-semibold text-slate-500 tabular-nums">{line.par_value || '—'}</td>
                                            {showSuggestedCol && <td className="text-center text-slate-300">—</td>}
                                            <td className="py-1.5 px-1.5 text-center">
                                                <div className="inline-flex flex-col items-center">
                                                    <input
                                                        id={`input_${rowIndex}_0`}
                                                        type="number"
                                                        min="0"
                                                        placeholder={isAutoBackedTrackRow ? t('bodegaOrders.autoPlaceholder', { val: line.effective_leftover }) : '—'}
                                                        value={currentLeftover !== undefined ? currentLeftover : ''}
                                                        onChange={e => handleInlineLeftoverChange(line.inventory_item_id, e.target.value)}
                                                        onBlur={() => handleInlineLeftoverBlur(line.inventory_item_id)}
                                                        onKeyDown={e => handleGridKeyDown(e, rowIndex, 0)}
                                                        onFocus={e => e.target.select()}
                                                        className={`w-[72px] h-8 px-2 rounded-lg text-center text-sm font-bold outline-none focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20 tabular-nums ${
                                                            isPersistedAutoTrack
                                                                ? 'bg-sky-50/60 dark:bg-sky-950/40 border border-sky-300 dark:border-sky-700 text-sky-800 dark:text-sky-200 italic placeholder:text-sky-700 dark:placeholder:text-sky-300 placeholder:text-[10px]'
                                                                : isAutoBackedTrackRow
                                                                ? 'bg-white dark:bg-slate-950 border border-sky-300 dark:border-sky-700 text-slate-800 dark:text-slate-100 placeholder:text-sky-700 dark:placeholder:text-sky-300 placeholder:text-[10px]'
                                                                : 'bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100'
                                                        }`}
                                                    />
                                                    {!isPilotBlind && line.variance !== null && line.variance !== undefined && currentLeftover !== undefined && (
                                                        <span
                                                            title={
                                                                line.variance >= 10
                                                                    ? t('bodegaOrders.externalRestockTitle', { val: line.variance })
                                                                    : `${line.variance > 0 ? '+' : ''}${line.variance}`
                                                            }
                                                            className={`text-[9px] font-bold mt-0.5 tabular-nums ${
                                                                line.variance >= 10 ? 'text-slate-700 dark:text-slate-300' : line.variance === 0 ? 'text-emerald-600' : 'text-amber-700 dark:text-amber-400'
                                                            }`}
                                                        >
                                                            {line.variance > 0 ? `+${line.variance}` : line.variance}
                                                        </span>
                                                    )}
                                                </div>
                                            </td>
                                            <td className="text-center text-slate-300 dark:text-slate-600">—</td>
                                            <td className="text-center text-slate-300 dark:text-slate-600">—</td>
                                            <td className="text-center text-slate-300 dark:text-slate-600">—</td>
                                            <td className="text-right pr-4 text-slate-300 dark:text-slate-600">—</td>
                                        </tr>
                                    )
                                })}
                            </tbody>
                        </table>

                        {q && visibleOrderableLines.length === 0 && visibleExtraordinaryLines.length === 0 && visibleTrackingLines.length === 0 && (
                            <div className="py-12 text-center text-xs text-slate-400">
                                {t('bodegaOrders.noMatchingItems')}
                            </div>
                        )}
                    </div>
                </div>

                {/* RIGHT: Sticky Live Tacos Gavilan Order Ticket */}
                <aside
                    style={{ position: 'sticky', top: '82px' }}
                    className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-t-4 border-t-[#DA291C] rounded-2xl shadow-sm self-start overflow-hidden flex flex-col z-10"
                >
                    {/* Ticket Header & Live USD Total */}
                    <div className="p-4 border-b border-dashed border-slate-300 dark:border-slate-700">
                        <div className="flex items-center justify-between mb-2">
                            <div className="flex items-center gap-2">
                                <img src="/logo.png" alt="Tacos Gavilan" className="w-6 h-6 object-contain" />
                                <span className="text-[11px] font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                                    {t('bodegaOrders.orderTicketTitle')}
                                </span>
                            </div>
                            <span className="text-[10px] font-mono font-bold text-slate-500 dark:text-slate-400 truncate max-w-[120px]">
                                {formatStoreDisplayName(storeName) || storeId}
                            </span>
                        </div>

                        <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                            {t('bodegaOrders.liveEstimateUsd')}
                        </div>
                        <div className="text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white tabular-nums mt-0.5">
                            {isPilotBlind ? '—' : formatCurrencyUsd(estimatedOrderCost)}
                        </div>

                        {/* 3 Compact Counters */}
                        <div className="grid grid-cols-3 gap-2 mt-3">
                            <div className="bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700/70 rounded-xl py-2 px-1 text-center">
                                <div className="text-base font-extrabold text-slate-900 dark:text-white tabular-nums leading-none">
                                    {isPilotBlind ? '—' : itemsToOrder}
                                </div>
                                <div className="text-[9.5px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 mt-1">
                                    {t('bodegaOrders.toOrderShort')}
                                </div>
                            </div>
                            <div className="bg-amber-50/80 dark:bg-amber-950/35 border border-amber-200/70 dark:border-amber-800/60 rounded-xl py-2 px-1 text-center">
                                <div className="text-base font-extrabold text-amber-800 dark:text-amber-300 tabular-nums leading-none">
                                    {isPilotBlind ? '—' : excessItems}
                                </div>
                                <div className="text-[9.5px] font-bold uppercase tracking-wide text-amber-800 dark:text-amber-300 mt-1">
                                    {t('bodegaOrders.excessShort')}
                                </div>
                            </div>
                            <div className="bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700/70 rounded-xl py-2 px-1 text-center">
                                <div className={`text-base font-extrabold tabular-nums leading-none ${pendingCount > 0 ? 'text-[#DA291C] dark:text-red-400' : 'text-emerald-600'}`}>
                                    {pendingCount}
                                </div>
                                <div className="text-[9.5px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 mt-1">
                                    {t('bodegaOrders.pendingShort')}
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Progress Bar */}
                    <div className="px-4 py-3 border-b border-slate-100 dark:border-slate-800">
                        <div className="flex items-center justify-between text-xs mb-1.5">
                            <span className="font-bold text-slate-800 dark:text-slate-200">{t('bodegaOrders.captureProgress')}</span>
                            <span className={`font-mono font-bold text-[11px] tabular-nums ${pctDone === 100 ? 'text-emerald-600' : 'text-[#DA291C] dark:text-red-400'}`}>
                                {capturedToday}/{items.length} ({pctDone}%)
                            </span>
                        </div>
                        <div className="w-full h-2 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                            <div
                                className={`h-full rounded-full transition-all duration-300 ${pctDone === 100 ? 'bg-emerald-600' : 'bg-[#DA291C]'}`}
                                style={{ width: `${pctDone}%` }}
                            />
                        </div>
                        {isAutoOrderVisible && readyTodayCount > 0 && (
                            <div className="text-[10.5px] text-slate-500 dark:text-slate-400 mt-1">
                                {t('bodegaOrders.readyForQbStatus', { ready: readyTodayCount, total: items.length })}
                            </div>
                        )}
                    </div>

                    {/* Category Breakdown */}
                    {isPilotBlind ? (
                        <div className="px-4 py-3 border-b border-slate-100 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
                            {t('bodegaOrders.blindModeBreakdownHidden')}
                        </div>
                    ) : categoryBreakdown.length > 0 && (
                        <div className="px-4 py-3 border-b border-slate-100 dark:border-slate-800">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500 mb-2">
                                {t('bodegaOrders.categoryBreakdown')}
                            </div>
                            <div className="space-y-2">
                                {categoryBreakdown.map(cat => (
                                    <div key={cat.key}>
                                        <div className="flex justify-between text-[11px] mb-1">
                                            <span className="text-slate-600 dark:text-slate-300 font-medium">{cat.label}</span>
                                            <span className="font-mono font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                                                {formatCurrencyUsd(cat.value)} <span className="text-slate-400 font-normal">({cat.pct}%)</span>
                                            </span>
                                        </div>
                                        <div className="h-1 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                                            <div className={`h-full rounded-full ${cat.barColor}`} style={{ width: `${cat.pct}%` }} />
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Extraordinary Search + Observations */}
                    <div className="px-4 py-3 space-y-2.5">
                        <div className="relative z-20">
                            <Plus className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                            <input
                                type="text"
                                placeholder={t('bodegaOrders.extraordinaryPlaceholder')}
                                value={extraordinarySearch}
                                onChange={e => {
                                    setExtraordinarySearch(e.target.value)
                                    setShowExtraordinaryDropdown(true)
                                }}
                                onFocus={() => setShowExtraordinaryDropdown(true)}
                                className="w-full pl-8 pr-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 outline-none focus:bg-white dark:focus:bg-slate-900 focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20"
                            />
                            {showExtraordinaryDropdown && extraordinarySearch.trim().length > 0 && (
                                <div className="absolute left-0 right-0 bottom-full mb-1 z-30 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl max-h-56 overflow-y-auto">
                                    {filteredExtraordinary.length > 0 ? (
                                        filteredExtraordinary.map(item => (
                                            <button
                                                key={item.id}
                                                type="button"
                                                onClick={() => addExtraordinaryItem(item)}
                                                className="w-full px-3 py-2 text-left text-xs hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 last:border-0 cursor-pointer"
                                            >
                                                <span className="font-semibold text-slate-800 dark:text-slate-100 truncate">{item.name}</span>
                                                <span className="text-[10px] text-slate-400 shrink-0">
                                                    {item.purchase_unit_cost !== null && item.purchase_unit_cost !== undefined ? `$${Number(item.purchase_unit_cost).toFixed(2)}` : item.unit_type}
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
                            className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 outline-none focus:bg-white dark:focus:bg-slate-900 focus:border-[#DA291C] focus:ring-2 focus:ring-[#DA291C]/20 resize-none"
                        />

                        {existingOrder?.qb_estimate_number && (
                            <div className="flex items-center justify-between text-[11px] pt-0.5">
                                <span className="text-slate-500 dark:text-slate-400">{t('bodegaOrders.lastEstimateQb')}</span>
                                <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400">#{existingOrder.qb_estimate_number}</span>
                            </div>
                        )}
                    </div>

                    {/* Pinned Actions */}
                    <div className="p-3.5 bg-slate-50 dark:bg-slate-800/50 border-t border-slate-200 dark:border-slate-800 space-y-2">
                        {isPilotBlind && (
                            <button
                                type="button"
                                onClick={handleClosePilotCount}
                                disabled={!pilotCanClose || closingPilotCount}
                                className="w-full flex items-center justify-center gap-2 bg-slate-900 hover:bg-slate-800 text-white py-2.5 px-4 rounded-xl font-bold text-xs disabled:opacity-40 cursor-pointer"
                            >
                                <Check size={14} /> {closingPilotCount ? '...' : t('bodegaOrders.closePilotCountBtn')}
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={handleSendToQb}
                            disabled={sendingToQb || !isCurrentWeek || isPilotBlind}
                            className="w-full flex items-center justify-center gap-2 bg-[#DA291C] hover:bg-[#B81D13] disabled:opacity-50 disabled:cursor-not-allowed text-white py-2.5 px-4 rounded-xl font-bold text-xs shadow-xs transition-colors cursor-pointer"
                        >
                            <Send size={14} />
                            <span>{sendingToQb ? t('bodegaOrders.sendingToQb') : t('bodegaOrders.sendToQb')}</span>
                        </button>
                        <div className="grid grid-cols-3 gap-1.5">
                            <button
                                type="button"
                                onClick={handleGenerateOrder}
                                disabled={saving || isPilotBlind}
                                className="flex items-center justify-center gap-1 py-2 px-1.5 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-semibold text-[11px] disabled:opacity-50 transition-colors cursor-pointer"
                                title={t('bodegaOrders.generateOrder')}
                            >
                                <Save size={12} />
                                <span className="truncate">{saving ? '...' : t('bodegaOrders.draftShort')}</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    const url = `/inventory/orders/print-sheet?storeId=${storeId}&orderType=${orderType}&week=${activeMonday}`
                                    window.open(url, '_blank')
                                }}
                                className="flex items-center justify-center gap-1 py-2 px-1.5 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-semibold text-[11px] transition-colors cursor-pointer"
                                title={t('bodegaOrders.printSheet')}
                            >
                                <Printer size={12} />
                                <span className="truncate">{t('bodegaOrders.printShort')}</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => setShowTransferModal(true)}
                                className="flex items-center justify-center gap-1 py-2 px-1.5 rounded-lg bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-semibold text-[11px] transition-colors cursor-pointer"
                                title={t('food_cost.store_transfers.open_btn')}
                            >
                                <ArrowRightLeft size={12} />
                                <span className="truncate">{t('bodegaOrders.transferShort')}</span>
                            </button>
                        </div>
                    </div>
                </aside>
            </div>
        </div>
    )
}
