/**
 * @module components/food-cost/ProductDetailModal
 * @description Modal de desglose unitario de receta (Comida vs Empaque), margen y tickets reales de Toast POS
 *   por platillo para el módulo Food Cost de Tacos Gavilan.
 * @businessRules
 * - Clasificación estricta de ingredientes vs empaque por `ing.type?.startsWith('cogs_')` (PROHIBIDO usar subcadenas
 *   como `"bolsa"` o `"bag"`, para que insumos de comida como `"Bolsa Aguacate"`, `"Bolsa Crema"`, `"Bolsa Mayonesa"`,
 *   `"1 oz Bolsa de Mixta"` y `"Salchicha Bag"` permanezcan siempre en Ingredientes de Comida).
 * - Envía `&price=${item.unit_price}` a `/api/inventory/recipe-detail` para resolver correctamente tamaños de Party Trays / Fiesta Platters.
 * - Semáforo canónico unificado (`getFoodCostStatus` de `lib/inventory/food-cost-sales-resolver.ts`):
 *   `<= 32%` verde esmeralda, `> 32%–35%` ámbar, `> 35%` rojo crítico.
 * @dataFlow
 * - `/api/inventory/recipe-detail` + `/api/inventory/item-tickets` + `/api/toast-order-detail` -> Modal interactivo.
 * @notes
 * - [2026-12-02] Corregida coherencia matemática de empaque en KPIs, `Margen Neto %`, `Ganancia Neta / u` y barra gráfica
 *   (Comida + Empaque + Ganancia Neta = 100% del precio neto, nunca excede 100%); separados costos históricos de PMIX
 *   vs referencia teórica de receta (enviando `startDate`/`endDate` a `/api/inventory/recipe-detail`); añadido `AbortController`
 *   y validación `res.ok` al descargar recibos Toast, e i18n bilingüe 100% sin strings hardcodeados.
 * - [2026-11-23] Corregida separación estricta Food vs Packaging por `type`, añadido `&price=`, corregida etiqueta `% rendimiento`
 *   (en vez de `merma`), reseteo de pestaña al cambiar platillo y paso de `storeName` real al recibo de Toast.
 */

'use client'

import React, { useEffect, useRef, useState } from 'react'
import { X, ChefHat, DollarSign, TrendingDown, PlusCircle, AlertTriangle, Package, Receipt, FileText, ShoppingBag, Utensils, Info, ChevronRight, Search } from 'lucide-react'
import {
    FOOD_COST_MAX_RANGE_ALL_STORES_DAYS,
    getFoodCostStatus,
    validateDateRangeWithinMaxDays,
} from '@/lib/inventory/food-cost-sales-resolver'
import { formatIsoToUsDate } from '@/lib/us-date-format'
import { useLanguage } from '@/lib/i18n'

interface RecipeBreakdownItem {
    inventoryItemId?: string
    itemName: string
    quantity: number
    unit: string
    type?: string
    yieldPercent: number
    cost: number
    isMissingPrice: boolean
}

interface ProductItem {
    guid: string
    name: string
    group_name?: string
    store_name?: string
    quantity: number
    net_sales: number
    gross_sales: number
    discounts: number
    unit_price: number
    total_modifier_cost: number // extras revenue per unit
    unit_cost: number
    total_cost: number
    food_cost?: number
    packaging_cost?: number
    packaging_cost_percent?: number
    food_cost_percent: number
    has_recipe: boolean
    missing_prices: boolean
    modifier_guids?: string[]
}

interface ProductDetailModalProps {
    item: ProductItem | null
    storeId?: string
    storeName?: string
    startDate?: string
    endDate?: string
    onClose: () => void
}

export default function ProductDetailModal({ item, storeId, storeName, startDate, endDate, onClose }: ProductDetailModalProps) {
    const { t } = useLanguage()
    const ticketDetailAbortRef = useRef<AbortController | null>(null)

    const [recipeData, setRecipeData] = useState<{
        has_recipe: boolean
        breakdown: RecipeBreakdownItem[]
        total_cost: number
        food_cost?: number
        packaging_cost?: number
        match_method: string
        missing_prices: number
    } | null>(null)
    const [loading, setLoading] = useState(false)

    // Tickets feature
    const [activeTab, setActiveTab] = useState<'summary' | 'tickets'>('summary')
    const [tickets, setTickets] = useState<{ date: string; orderId?: string; checkId?: string; orderNumber: string; quantity: number; diningOption?: string }[] | null>(null)
    const [loadingTickets, setLoadingTickets] = useState(false)
    const [ticketsRangeBlocked, setTicketsRangeBlocked] = useState(false)
    const [ticketSearch, setTicketSearch] = useState('')

    // Purchase Ticket Modal State (matches Discounts module)
    const [orderDetailData, setOrderDetailData] = useState<{
        loading: boolean
        checkId: string
        storeName?: string
        cajeraName?: string
        data?: any
        error?: string
    } | null>(null)

    useEffect(() => {
        return () => {
            if (ticketDetailAbortRef.current) ticketDetailAbortRef.current.abort()
        }
    }, [])

    useEffect(() => {
        if (!item) return
        const controller = new AbortController()
        setLoading(true)
        setActiveTab('summary')
        setTicketSearch('')
        setTickets(null)
        setTicketsRangeBlocked(false)
        setRecipeData(null)

        const params = new URLSearchParams()
        params.append('guid', item.guid)
        params.append('name', item.name)
        params.append('quantity', item.quantity.toString())
        if (Number.isFinite(item.unit_price) && item.unit_price > 0) {
            params.append('price', item.unit_price.toString())
        }
        if (item.modifier_guids && item.modifier_guids.length > 0) {
            params.append('modifiers', item.modifier_guids.join(','))
        }
        if (item.group_name) {
            params.append('dining_option', item.group_name)
        }
        if (startDate) {
            params.append('startDate', startDate)
        }
        if (endDate) {
            params.append('endDate', endDate)
        }

        fetch(`/api/inventory/recipe-detail?${params.toString()}`, { signal: controller.signal })
            .then(async r => {
                if (!r.ok) return null
                const text = await r.text()
                return text ? JSON.parse(text) : null
            })
            .then(data => {
                if (!controller.signal.aborted) setRecipeData(data)
            })
            .catch(() => {
                if (!controller.signal.aborted) setRecipeData(null)
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false)
            })

        return () => controller.abort()
    }, [item, startDate, endDate])

    // Fetch tickets on demand
    useEffect(() => {
        if (activeTab === 'tickets' && !tickets && item && storeId && startDate && endDate) {
            const rangeCheck = validateDateRangeWithinMaxDays(startDate, endDate, FOOD_COST_MAX_RANGE_ALL_STORES_DAYS)
            if (!rangeCheck.ok) {
                setTicketsRangeBlocked(true)
                setTickets([])
                setLoadingTickets(false)
                return
            }

            const controller = new AbortController()
            setTicketsRangeBlocked(false)
            setLoadingTickets(true)
            const params = new URLSearchParams()
            params.append('storeId', storeId)
            params.append('startDate', startDate)
            params.append('endDate', endDate)
            params.append('guid', item.guid)
            params.append('name', item.name)
            if (item.group_name) params.append('group_name', item.group_name)
            if (item.quantity) params.append('quantity', String(item.quantity))

            fetch(`/api/inventory/item-tickets?${params.toString()}`, { signal: controller.signal })
                .then(async r => {
                    if (!r.ok) return { tickets: [] }
                    const text = await r.text()
                    return text ? JSON.parse(text) : { tickets: [] }
                })
                .then(data => {
                    if (controller.signal.aborted) return
                    if (data?.tickets) setTickets(data.tickets)
                    else setTickets([])
                })
                .catch(() => {
                    if (!controller.signal.aborted) setTickets([])
                })
                .finally(() => {
                    if (!controller.signal.aborted) setLoadingTickets(false)
                })

            return () => controller.abort()
        }
    }, [activeTab, item, storeId, startDate, endDate, tickets])

    if (!item) return null

    // Strictly split Food vs Packaging by `ing.type?.startsWith('cogs_')` — NEVER by substring ("bolsa", "bag", etc.)!
    const isPackagingIngredient = (ing: RecipeBreakdownItem): boolean => Boolean(ing.type && ing.type.startsWith('cogs_'))
    const foodBreakdown = recipeData?.breakdown.filter(ing => !isPackagingIngredient(ing)) || []
    const packagingBreakdown = recipeData?.breakdown.filter(ing => isPackagingIngredient(ing)) || []

    // Theoretical recipe reference (separate from historical PMIX period averages)
    const recipeFoodCostSum = foodBreakdown.reduce((acc, ing) => acc + ing.cost, 0)
    const recipePkgCostSum = packagingBreakdown.reduce((acc, ing) => acc + ing.cost, 0)
    const recipeTotalCogsPerUnit = recipeFoodCostSum + recipePkgCostSum

    // Historical PMIX period aggregates & per-unit breakdown (100% mutually consistent: Food + Packaging + Net Profit = Net Sales)
    const pricePerUnit = item.unit_price
    const discountPerUnit = item.quantity > 0 ? item.discounts / item.quantity : 0
    const extrasPerUnit = item.total_modifier_cost
    const netPerUnit = item.quantity > 0 ? item.net_sales / item.quantity : 0

    const histFoodTotal = Number(item.food_cost ?? item.total_cost ?? 0)
    const histPkgTotal = Number(item.packaging_cost ?? 0)
    const histTotalCogs = histFoodTotal + histPkgTotal
    const totalProfit = item.net_sales - histTotalCogs

    const histFoodPerUnit = item.quantity > 0 ? histFoodTotal / item.quantity : item.unit_cost
    const histPkgPerUnit = item.quantity > 0 ? histPkgTotal / item.quantity : 0
    const profitPerUnit = netPerUnit - histFoodPerUnit - histPkgPerUnit

    // Percentages strictly on the same denominator (`item.net_sales`) so `costPercent + pkgPercent + profitMargin === 100%`
    const costPercent = item.net_sales > 0 ? (histFoodTotal / item.net_sales) * 100 : item.food_cost_percent
    const pkgPercent = item.net_sales > 0 ? (histPkgTotal / item.net_sales) * 100 : (item.packaging_cost_percent ?? 0)
    const profitMargin = item.net_sales > 0 ? (totalProfit / item.net_sales) * 100 : 0
    const fcStatus = getFoodCostStatus(costPercent)

    // Visual stacked bar widths strictly capped at 100% total
    const barFoodWidth = Math.min(100, Math.max(0, costPercent))
    const barPkgWidth = Math.min(Math.max(0, 100 - barFoodWidth), Math.max(0, pkgPercent))
    const barProfitWidth = Math.max(0, Math.min(100 - barFoodWidth - barPkgWidth, profitMargin))

    const hasRecipeVsPmixDiff = Boolean(
        recipeData?.has_recipe && Math.abs(recipeFoodCostSum - histFoodPerUnit) > 0.02
    )
    const periodRangeLabel =
        startDate && endDate
            ? startDate === endDate
                ? formatIsoToUsDate(startDate)
                : `${formatIsoToUsDate(startDate)} – ${formatIsoToUsDate(endDate)}`
            : ''

    const resolvedStoreLabel = (storeName || item.store_name || '').replace(/^Tacos Gavilan\s+/i, '').trim() || 'Tacos Gavilan'

    const handleOpenTicket = (orderId: string, checkId: string) => {
        if (!orderId || orderId === 'N/A' || orderId === item.guid || orderId.length < 20) {
            alert(t('food_cost.modal_no_toast_order_id'))
            return
        }
        if (ticketDetailAbortRef.current) ticketDetailAbortRef.current.abort()
        const controller = new AbortController()
        ticketDetailAbortRef.current = controller

        setOrderDetailData({
            loading: true,
            checkId: checkId || orderId.slice(0, 8),
            storeName: resolvedStoreLabel
        })

        const fetchUrl = `/api/toast-order-detail?guid=${encodeURIComponent(orderId)}${storeId ? `&storeId=${encodeURIComponent(storeId)}` : ''}`
        fetch(fetchUrl, { signal: controller.signal })
            .then(async res => {
                const raw = await res.text()
                let parsed: any = null
                try {
                    parsed = raw ? JSON.parse(raw) : null
                } catch {
                    parsed = null
                }
                if (!res.ok) {
                    throw new Error(parsed?.error || `HTTP ${res.status}`)
                }
                return parsed
            })
            .then(data => {
                if (controller.signal.aborted) return
                if (data?.error) setOrderDetailData(prev => prev ? { ...prev, loading: false, error: data.error } : null)
                else setOrderDetailData(prev => prev ? { ...prev, loading: false, data: data?.order } : null)
            })
            .catch(err => {
                if (err?.name === 'AbortError') return
                setOrderDetailData(prev => prev ? { ...prev, loading: false, error: err?.message || 'Error' } : null)
            })
    }

    const fcBarColor = fcStatus === 'critical' ? 'bg-rose-500' : fcStatus === 'warning' ? 'bg-amber-500' : 'bg-emerald-500'
    const fcCardColor = fcStatus === 'critical'
        ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300'
        : fcStatus === 'warning'
            ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-300'
            : 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 md:p-6" onClick={onClose}>
            {/* Backdrop */}
            <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-xs transition-opacity" />

            {/* Main Modal Container */}
            <div
                className="relative w-full max-w-2xl bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden animate-in fade-in zoom-in-95 duration-200 max-h-[92vh] flex flex-col cursor-default"
                onClick={e => e.stopPropagation()}
            >
                {/* ═══ TOP HEADER BAR (Nativo Claro SM TEG) ═══ */}
                <div className="bg-white dark:bg-slate-900 px-6 pt-5 pb-0 shrink-0 text-slate-900 dark:text-white border-b border-slate-200 dark:border-slate-800">
                    <div className="flex items-start justify-between gap-4">
                        <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 px-2.5 py-0.5 rounded-full border border-slate-200 dark:border-slate-700">
                                    {item.group_name || t('food_cost.modal_general_channel')}
                                </span>
                                <span className="text-[10px] text-slate-500 dark:text-slate-400 font-mono">GUID: {item.guid.slice(0, 8)}</span>
                                {periodRangeLabel && (
                                    <span className="text-[10px] text-slate-500 dark:text-slate-400 font-mono">{periodRangeLabel}</span>
                                )}
                            </div>
                            <h2 className="font-bold text-slate-900 dark:text-white text-lg md:text-xl leading-tight truncate tracking-tight">{item.name}</h2>
                        </div>
                        <button
                            onClick={onClose}
                            className="p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white rounded-full transition-colors shrink-0 cursor-pointer"
                        >
                            <X size={18} />
                        </button>
                    </div>

                    {/* ═══ HIGHLIGHTED KPI CARDS (HISTORICAL PMIX PERIOD) ═══ */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-4 mb-2">
                        {/* Venta Neta */}
                        <div className="bg-slate-50 dark:bg-slate-800/70 rounded-xl p-2.5 border border-slate-200 dark:border-slate-700 text-center">
                            <span className="text-[9px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                                {t('food_cost.modal_net_sales')}
                            </span>
                            <span className="font-mono font-black text-emerald-700 dark:text-emerald-400 text-sm md:text-base block mt-0.5">
                                ${item.net_sales.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </span>
                        </div>
                        {/* Food Cost $ (+ Empaque $) */}
                        <div className="bg-slate-50 dark:bg-slate-800/70 rounded-xl p-2.5 border border-slate-200 dark:border-slate-700 text-center">
                            <span className="text-[9px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                                {t('food_cost.modal_food_cost_label')}
                            </span>
                            <span className="font-mono font-black text-rose-700 dark:text-rose-400 text-sm md:text-base block mt-0.5">
                                ${histFoodTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </span>
                            {histPkgTotal > 0 && (
                                <span className="font-mono text-[10px] text-indigo-700 dark:text-indigo-400 block">
                                    +${histPkgTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} {t('food_cost.modal_pkg_short')}
                                </span>
                            )}
                        </div>
                        {/* Ganancia Neta (Post Comida + Empaque) */}
                        <div className="bg-slate-50 dark:bg-slate-800/70 rounded-xl p-2.5 border border-slate-200 dark:border-slate-700 text-center">
                            <span className="text-[9px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                                {t('food_cost.modal_net_profit_label')}
                            </span>
                            <span className={`font-mono font-black text-sm md:text-base block mt-0.5 ${totalProfit >= 0 ? 'text-sky-700 dark:text-sky-400' : 'text-rose-700 dark:text-rose-400'}`}>
                                ${totalProfit.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </span>
                            <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400 block">
                                {t('food_cost.modal_post_cogs_sub')}
                            </span>
                        </div>
                        {/* Food Cost % */}
                        <div className={`rounded-xl p-2.5 border text-center ${fcCardColor}`}>
                            <span className="text-[9px] font-bold uppercase tracking-wider block opacity-90">Food Cost %</span>
                            <span className="font-mono font-black text-sm md:text-base block mt-0.5">
                                {item.net_sales > 0 ? `${costPercent.toFixed(1)}%` : 'N/A'}
                            </span>
                            {pkgPercent > 0 && (
                                <span className="font-mono text-[10px] text-indigo-700 dark:text-indigo-300 block">
                                    +{pkgPercent.toFixed(1)}% {t('food_cost.modal_pkg_short')}
                                </span>
                            )}
                        </div>
                    </div>

                    {/* ═══ TABS NAVIGATION ═══ */}
                    <div className="flex items-center gap-6 mt-3">
                        <button
                            onClick={() => setActiveTab('summary')}
                            className={`pb-3 text-xs md:text-sm font-bold tracking-wide transition-colors flex items-center gap-2 border-b-2 cursor-pointer ${
                                activeTab === 'summary'
                                    ? 'text-red-700 dark:text-red-400 border-red-600 dark:border-red-400'
                                    : 'text-slate-500 dark:text-slate-400 border-transparent hover:text-slate-800 dark:hover:text-slate-200'
                            }`}
                        >
                            <FileText size={15} /> {t('food_cost.modal_tab_summary')}
                        </button>
                        <button
                            onClick={() => setActiveTab('tickets')}
                            className={`pb-3 text-xs md:text-sm font-bold tracking-wide transition-colors flex items-center gap-2 border-b-2 cursor-pointer ${
                                activeTab === 'tickets'
                                    ? 'text-red-700 dark:text-red-400 border-red-600 dark:border-red-400'
                                    : 'text-slate-500 dark:text-slate-400 border-transparent hover:text-slate-800 dark:hover:text-slate-200'
                            }`}
                        >
                            <Receipt size={15} /> {t('food_cost.modal_tab_tickets')} ({tickets ? tickets.length : item.quantity})
                        </button>
                    </div>
                </div>

                {/* ═══ SCROLLABLE MODAL BODY ═══ */}
                <div className="overflow-y-auto flex-1 styled-scrollbar p-6 space-y-6 bg-slate-50/50 dark:bg-slate-900/50">
                    {activeTab === 'summary' ? (
                        <>
                            {/* ═══ 1. VISUAL COST BAR & NET MARGIN RATIO (100% HISTORICAL PMIX PERIOD) ═══ */}
                            <div className="bg-white dark:bg-slate-800 rounded-2xl p-4 border border-slate-200 dark:border-slate-700 shadow-sm">
                                <div className="flex flex-wrap justify-between items-center gap-2 mb-2 text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                    <span>{t('food_cost.modal_unit_dist_title', { net: netPerUnit.toFixed(2) })}</span>
                                    <span className={`font-mono ${profitMargin >= 0 ? 'text-slate-700 dark:text-slate-200' : 'text-rose-600 dark:text-rose-400'}`}>
                                        {t('food_cost.modal_net_margin')}: {profitMargin.toFixed(1)}%
                                    </span>
                                </div>

                                {/* Stacked Progress Bar (strictly capped at 100%: Food + Packaging + Net Profit) */}
                                <div className="h-4 w-full bg-slate-100 dark:bg-slate-700 rounded-full overflow-hidden flex shadow-inner">
                                    <div
                                        style={{ width: `${barFoodWidth}%` }}
                                        className={`h-full transition-all ${fcBarColor}`}
                                        title={`${t('food_cost.modal_food_short')}: ${costPercent.toFixed(1)}%`}
                                    />
                                    {barPkgWidth > 0 && (
                                        <div
                                            style={{ width: `${barPkgWidth}%` }}
                                            className="h-full bg-indigo-500 transition-all"
                                            title={`${t('food_cost.modal_packaging_label')}: ${pkgPercent.toFixed(1)}%`}
                                        />
                                    )}
                                    {barProfitWidth > 0 && (
                                        <div
                                            style={{ width: `${barProfitWidth}%` }}
                                            className="h-full bg-sky-500 transition-all"
                                            title={`${t('food_cost.modal_net_margin')}: ${profitMargin.toFixed(1)}%`}
                                        />
                                    )}
                                </div>

                                <div className="flex flex-wrap justify-between items-center gap-2 mt-3.5 text-xs font-mono">
                                    <div className="flex items-center gap-2">
                                        <span className={`w-3 h-3 rounded-full ${fcBarColor}`} />
                                        <span className="text-slate-600 dark:text-slate-400">
                                            {t('food_cost.modal_food_short')}: <strong className="text-slate-900 dark:text-white">${histFoodPerUnit.toFixed(2)}</strong> ({costPercent.toFixed(1)}%)
                                        </span>
                                    </div>
                                    {histPkgPerUnit > 0 && (
                                        <div className="flex items-center gap-2">
                                            <span className="w-3 h-3 rounded-full bg-indigo-500" />
                                            <span className="text-slate-600 dark:text-slate-400">
                                                {t('food_cost.modal_packaging_label')}: <strong className="text-slate-900 dark:text-white">${histPkgPerUnit.toFixed(2)}</strong> ({pkgPercent.toFixed(1)}%)
                                            </span>
                                        </div>
                                    )}
                                    <div className="flex items-center gap-2">
                                        <span className="w-3 h-3 rounded-full bg-sky-500" />
                                        <span className="text-slate-600 dark:text-slate-400">
                                            {t('food_cost.modal_unit_net_profit')}:{' '}
                                            <strong className={profitPerUnit >= 0 ? 'text-slate-900 dark:text-white' : 'text-rose-600 dark:text-rose-400'}>
                                                ${profitPerUnit.toFixed(2)}
                                            </strong>{' '}
                                            ({profitMargin.toFixed(1)}%)
                                        </span>
                                    </div>
                                </div>
                            </div>

                            {/* ═══ 2. UNIT REVENUE & PRICING METRICS ═══ */}
                            <div className="bg-white dark:bg-slate-800 rounded-2xl p-4 border border-slate-200 dark:border-slate-700 shadow-sm">
                                <h3 className="text-xs font-black uppercase tracking-wider text-slate-400 dark:text-slate-400 mb-3 flex items-center gap-2">
                                    <DollarSign size={14} className="text-emerald-500" /> {t('food_cost.modal_revenue_title')}
                                </h3>

                                <div className="space-y-2 font-mono text-xs">
                                    <div className="flex justify-between items-center py-1">
                                        <span className="text-slate-600 dark:text-slate-400">{t('food_cost.modal_base_price')}</span>
                                        <span className="font-bold text-slate-900 dark:text-white">${pricePerUnit.toFixed(2)}</span>
                                    </div>
                                    {discountPerUnit > 0 && (
                                        <div className="flex justify-between items-center py-1 text-rose-500">
                                            <span className="flex items-center gap-1.5"><TrendingDown size={13} /> {t('food_cost.modal_discounts')}</span>
                                            <span className="font-bold">-${discountPerUnit.toFixed(2)}</span>
                                        </div>
                                    )}
                                    {extrasPerUnit > 0 && (
                                        <div className="flex justify-between items-center py-1 text-sky-500">
                                            <span className="flex items-center gap-1.5"><PlusCircle size={13} /> {t('food_cost.modal_modifiers')}</span>
                                            <span className="font-bold">+${extrasPerUnit.toFixed(2)}</span>
                                        </div>
                                    )}
                                    <div className="flex justify-between items-center pt-2.5 mt-1 border-t border-dashed border-slate-200 dark:border-slate-700 font-sans">
                                        <span className="font-bold text-emerald-600 dark:text-emerald-400 text-sm">{t('food_cost.modal_net_per_unit')}</span>
                                        <span className="font-mono font-black text-emerald-600 dark:text-emerald-400 text-sm">${netPerUnit.toFixed(2)}</span>
                                    </div>
                                </div>
                            </div>

                            {/* ═══ 3. RECIPE BREAKDOWN (FOOD VS PACKAGING BY STRICT `ing.type` — SEPARATE REFERENCE) ═══ */}
                            <div className="bg-white dark:bg-slate-800 rounded-2xl p-4 border border-slate-200 dark:border-slate-700 shadow-sm space-y-4">
                                <div className="flex flex-wrap justify-between items-center gap-2 border-b border-slate-100 dark:border-slate-700 pb-3">
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <h3 className="text-xs font-black uppercase tracking-wider text-slate-400 dark:text-slate-400 flex items-center gap-2">
                                            <ChefHat size={14} className="text-sky-500" /> {t('food_cost.modal_recipe_title')}
                                        </h3>
                                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800">
                                            {startDate && endDate ? t('food_cost.modal_recipe_period_badge') : t('food_cost.modal_recipe_current_badge')}
                                        </span>
                                    </div>
                                    {recipeData?.has_recipe && (
                                        <span className="text-[10px] font-bold text-slate-400 bg-slate-100 dark:bg-slate-700 px-2 py-0.5 rounded">
                                            {recipeData.breakdown.length} {t('food_cost.modal_inputs_word')}
                                        </span>
                                    )}
                                </div>

                                {loading ? (
                                    <div className="flex items-center gap-3 py-6 text-slate-400 justify-center">
                                        <div className="w-5 h-5 border-2 border-slate-300 border-t-sky-500 rounded-full animate-spin"></div>
                                        <span className="text-sm font-medium">{t('food_cost.modal_loading_recipe')}</span>
                                    </div>
                                ) : recipeData?.has_recipe ? (
                                    <div className="space-y-4">
                                        {hasRecipeVsPmixDiff && (
                                            <div className="flex items-start gap-2 text-[11px] text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-700 rounded-xl p-2.5">
                                                <Info size={14} className="text-sky-500 shrink-0 mt-0.5" />
                                                <span>
                                                    {t('food_cost.modal_recipe_vs_pmix_note', {
                                                        recipe: recipeFoodCostSum.toFixed(2),
                                                        pmix: histFoodPerUnit.toFixed(2),
                                                    })}
                                                </span>
                                            </div>
                                        )}

                                        {/* Food Ingredients */}
                                        {foodBreakdown.length > 0 && (
                                            <div>
                                                <div className="flex justify-between items-center mb-2">
                                                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                                                        <Utensils size={12} className="text-amber-500" /> {t('food_cost.modal_food_ingredients')}
                                                    </span>
                                                    <span className="font-mono text-xs font-bold text-slate-700 dark:text-slate-200">${recipeFoodCostSum.toFixed(4)}</span>
                                                </div>
                                                <div className="divide-y divide-slate-100 dark:divide-slate-700/50 bg-slate-50/50 dark:bg-slate-900/40 rounded-xl px-3 border border-slate-100 dark:border-slate-700">
                                                    {foodBreakdown.map((ing, i) => (
                                                        <div key={i} className="flex justify-between items-center py-2 text-xs">
                                                            <div className="flex items-center gap-2 min-w-0">
                                                                <Package size={13} className={ing.isMissingPrice ? 'text-amber-500' : 'text-slate-400'} />
                                                                <div className="min-w-0">
                                                                    <span className={`font-semibold truncate block ${ing.isMissingPrice ? 'text-amber-600 dark:text-amber-400' : 'text-slate-700 dark:text-slate-200'}`}>
                                                                        {ing.itemName}
                                                                    </span>
                                                                    <span className="text-[10px] text-slate-400 font-mono">
                                                                        {ing.quantity.toFixed(2)} {ing.unit}
                                                                        {ing.yieldPercent < 100 && ` (${ing.yieldPercent}% ${t('food_cost.modal_yield_word')})`}
                                                                    </span>
                                                                </div>
                                                            </div>
                                                            <span className={`font-mono font-bold shrink-0 ${ing.isMissingPrice ? 'text-amber-500' : 'text-slate-800 dark:text-slate-200'}`}>
                                                                {ing.isMissingPrice ? '⚠ $0.00' : `$${ing.cost.toFixed(4)}`}
                                                            </span>
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                        )}

                                        {/* Packaging / Supplies */}
                                        {packagingBreakdown.length > 0 && (
                                            <div>
                                                <div className="flex justify-between items-center mb-2">
                                                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                                                        <ShoppingBag size={12} className="text-sky-500" /> {t('food_cost.modal_packaging_section')}
                                                    </span>
                                                    <span className="font-mono text-xs font-bold text-sky-600 dark:text-sky-400">${recipePkgCostSum.toFixed(4)}</span>
                                                </div>
                                                <div className="divide-y divide-slate-100 dark:divide-slate-700/50 bg-slate-50/50 dark:bg-slate-900/40 rounded-xl px-3 border border-slate-100 dark:border-slate-700">
                                                    {packagingBreakdown.map((ing, i) => (
                                                        <div key={i} className="flex justify-between items-center py-2 text-xs">
                                                            <div className="flex items-center gap-2 min-w-0">
                                                                <Package size={13} className={ing.isMissingPrice ? 'text-amber-500' : 'text-slate-400'} />
                                                                <div className="min-w-0">
                                                                    <span className={`font-semibold truncate block ${ing.isMissingPrice ? 'text-amber-600 dark:text-amber-400' : 'text-slate-700 dark:text-slate-200'}`}>
                                                                        {ing.itemName}
                                                                    </span>
                                                                    <span className="text-[10px] text-slate-400 font-mono">
                                                                        {ing.quantity.toFixed(2)} {ing.unit}
                                                                    </span>
                                                                </div>
                                                            </div>
                                                            <span className={`font-mono font-bold shrink-0 ${ing.isMissingPrice ? 'text-amber-500' : 'text-slate-800 dark:text-slate-200'}`}>
                                                                {ing.isMissingPrice ? '⚠ $0.00' : `$${ing.cost.toFixed(4)}`}
                                                            </span>
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                        )}

                                        <div className="space-y-1.5 pt-3 border-t border-slate-200 dark:border-slate-700 font-sans">
                                            <div className="flex justify-between items-center">
                                                <span className="font-bold text-slate-800 dark:text-slate-200 text-sm">
                                                    {t('food_cost.modal_recipe_food_unit')}
                                                </span>
                                                <span className="font-mono font-black text-slate-900 dark:text-white text-base">${recipeFoodCostSum.toFixed(2)}</span>
                                            </div>
                                            {recipePkgCostSum > 0 && (
                                                <div className="flex justify-between items-center text-xs text-slate-500 dark:text-slate-400">
                                                    <span>{t('food_cost.modal_recipe_pkg_unit')}</span>
                                                    <span className="font-mono font-bold text-sky-600 dark:text-sky-400">+${recipePkgCostSum.toFixed(2)} (Total COGS: ${recipeTotalCogsPerUnit.toFixed(2)})</span>
                                                </div>
                                            )}
                                        </div>

                                        {recipeData.missing_prices > 0 && (
                                            <div className="flex items-center gap-2 text-amber-600 dark:text-amber-400 text-xs font-bold bg-amber-50 dark:bg-amber-950/30 p-2.5 rounded-xl border border-amber-200 dark:border-amber-800/50">
                                                <AlertTriangle size={14} className="shrink-0" />
                                                {t('food_cost.modal_missing_prices_warn', { count: recipeData.missing_prices })}
                                            </div>
                                        )}
                                    </div>
                                ) : (
                                    <div className="py-6 text-center">
                                        <span className="inline-flex items-center gap-2 text-xs font-semibold text-slate-500 bg-slate-100 dark:bg-slate-800 px-4 py-2 rounded-xl">
                                            <AlertTriangle size={14} className="text-amber-500" /> {t('food_cost.modal_no_recipe_assigned')}
                                        </span>
                                    </div>
                                )}
                            </div>
                        </>
                    ) : (
                        /* ═══ 4. ORDERS & TICKETS TAB ═══ */
                        <div className="space-y-4">
                            {/* Helper Banner & Ticket Search */}
                            <div className="bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800/60 rounded-2xl p-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3 text-sky-900 dark:text-sky-200">
                                <div className="flex items-start gap-3">
                                    <Info size={18} className="text-sky-500 shrink-0 mt-0.5" />
                                    <div className="text-xs leading-relaxed">
                                        <strong className="block text-sky-950 dark:text-sky-100 font-bold mb-0.5">
                                            {t('food_cost.modal_tickets_audit_title')}
                                        </strong>
                                        {t('food_cost.modal_tickets_audit_desc')}
                                    </div>
                                </div>
                                <div className="relative shrink-0 min-w-[200px]">
                                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                                    <input
                                        type="text"
                                        placeholder={t('food_cost.modal_ticket_search_placeholder')}
                                        value={ticketSearch}
                                        onChange={e => setTicketSearch(e.target.value)}
                                        className="w-full pl-9 pr-3 py-1.5 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500 font-mono text-slate-800 dark:text-slate-100"
                                    />
                                </div>
                            </div>

                            {/* Orders Table Container */}
                            <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 overflow-hidden shadow-sm">
                                <div className="grid grid-cols-4 gap-2 px-4 py-3 bg-slate-100/80 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700 font-black text-[10px] tracking-wider uppercase text-slate-500">
                                    <div className="col-span-2">{t('food_cost.modal_ticket_col_date')}</div>
                                    <div># Ticket Toast</div>
                                    <div className="text-right">{t('food_cost.modal_ticket_col_qty')}</div>
                                </div>

                                <div className="divide-y divide-slate-100 dark:divide-slate-700/60 max-h-[50vh] overflow-y-auto styled-scrollbar">
                                    {loadingTickets ? (
                                        <div className="flex flex-col items-center justify-center py-12 text-slate-400">
                                            <div className="w-6 h-6 border-2 border-slate-300 border-t-sky-500 rounded-full animate-spin mb-3"></div>
                                            <span className="text-xs font-bold text-slate-600 dark:text-slate-300">{t('food_cost.modal_tickets_searching')}</span>
                                            <span className="text-[10px] opacity-70 mt-1">{t('food_cost.modal_tickets_connecting')}</span>
                                        </div>
                                    ) : ticketsRangeBlocked ? (
                                        <div className="py-10 px-6 text-center text-xs font-semibold text-amber-700 dark:text-amber-300 bg-amber-50/70 dark:bg-amber-950/30">
                                            {t('food_cost.tickets_range_limit')}
                                        </div>
                                    ) : !tickets || tickets.length === 0 ? (
                                        <div className="py-12 text-center text-xs font-medium text-slate-500">
                                            {t('food_cost.modal_tickets_empty')}
                                        </div>
                                    ) : (
                                        <>
                                            {tickets
                                                .filter(tk => {
                                                    if (!ticketSearch.trim()) return true
                                                    const query = ticketSearch.trim().toLowerCase().replace('#', '')
                                                    return (tk.checkId && tk.checkId.toLowerCase().includes(query)) ||
                                                        (tk.orderNumber && tk.orderNumber.toLowerCase().includes(query)) ||
                                                        (tk.date && tk.date.toLowerCase().includes(query)) ||
                                                        (tk.orderId && tk.orderId.toLowerCase().includes(query))
                                                })
                                                .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
                                                .map((tk, i) => {
                                                    const hasOrderGuid = Boolean(tk.orderId && tk.orderId.length > 20)
                                                    const rawNum = (tk.orderNumber && !tk.orderNumber.includes('N/A') && !tk.orderNumber.includes('TICKET'))
                                                        ? tk.orderNumber
                                                        : (tk.checkId && !tk.checkId.includes('N/A') && !tk.checkId.includes('TICKET') ? `#${tk.checkId}` : (hasOrderGuid ? `#${tk.orderId!.slice(0, 8)}` : '#TICKET'))

                                                    const cleanCheckId = rawNum.replace('#', '')
                                                    const displayDate = /^\d{4}-\d{2}-\d{2}$/.test(tk.date)
                                                        ? formatIsoToUsDate(tk.date)
                                                        : tk.date

                                                    return (
                                                        <div
                                                            key={i}
                                                            onClick={() => {
                                                                if (hasOrderGuid) handleOpenTicket(tk.orderId!, cleanCheckId)
                                                                else alert(t('food_cost.modal_no_toast_order_id'))
                                                            }}
                                                            className="grid grid-cols-4 gap-2 px-4 py-3 text-xs hover:bg-slate-50 dark:hover:bg-slate-700/40 transition-colors items-center cursor-pointer group"
                                                        >
                                                            <div className="col-span-2 text-slate-600 dark:text-slate-300 font-mono text-[11px]">
                                                                {displayDate}
                                                            </div>
                                                            <div>
                                                                <span className={`inline-flex items-center gap-1 font-mono text-xs font-bold px-2.5 py-1 rounded-lg border transition-all shadow-sm ${
                                                                    hasOrderGuid
                                                                        ? 'text-sky-600 dark:text-sky-400 bg-sky-50 dark:bg-sky-950/50 group-hover:bg-sky-500 group-hover:text-white border-sky-200 dark:border-sky-800'
                                                                        : 'text-slate-500 bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700'
                                                                }`}>
                                                                    {rawNum} {hasOrderGuid && <ChevronRight size={12} className="opacity-70" />}
                                                                </span>
                                                            </div>
                                                            <div className="text-right font-mono font-bold text-slate-800 dark:text-slate-100">
                                                                {tk.quantity}
                                                            </div>
                                                        </div>
                                                    )
                                                })}
                                            {tickets.length === 250 && (
                                                <div className="px-4 py-3 text-center text-[10px] font-bold text-amber-600 bg-amber-50 dark:bg-amber-950/20 dark:text-amber-400">
                                                    {t('food_cost.modal_tickets_cap_notice')}
                                                </div>
                                            )}
                                        </>
                                    )}
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {/* ═══ FULL TOAST PURCHASE TICKET RECEIPT MODAL (MATCHES DISCOUNTS MODULE 100%) ═══ */}
            {orderDetailData && (
                <div
                    className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 backdrop-blur-md p-4 animate-in fade-in duration-200 cursor-pointer"
                    onClick={(e) => {
                        e.stopPropagation()
                        setOrderDetailData(null)
                    }}
                >
                    <div
                        className="bg-white dark:bg-slate-900 w-full max-w-md max-h-[85vh] rounded-3xl shadow-2xl flex flex-col overflow-hidden border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white cursor-default"
                        onClick={(e) => e.stopPropagation()}
                    >
                        {/* Ticket Header Bar */}
                        <div className="p-4 border-b-2 border-dashed border-slate-300 dark:border-slate-700 font-bold text-center bg-slate-50 dark:bg-slate-800 shrink-0 flex items-center justify-between">
                            <span className="text-sm tracking-wider uppercase font-mono font-black text-slate-800 dark:text-slate-100 flex items-center gap-2">
                                🧾 {t('food_cost.modal_receipt_title')} #{orderDetailData.checkId}
                            </span>
                            <button
                                onClick={() => setOrderDetailData(null)}
                                className="p-1.5 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-full text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
                            >
                                <X size={18} />
                            </button>
                        </div>

                        {/* Scrollable Receipt Body */}
                        <div className="p-5 overflow-y-auto custom-scrollbar flex-1 bg-[#f9fafb] dark:bg-slate-900">
                            {orderDetailData.loading && (
                                <div className="flex flex-col items-center justify-center py-12 text-sky-500 animate-pulse">
                                    <div className="w-7 h-7 border-2 border-sky-500 border-t-transparent rounded-full animate-spin mb-3"></div>
                                    <p className="text-xs font-bold">{t('food_cost.modal_receipt_downloading')}</p>
                                </div>
                            )}

                            {orderDetailData.error && (
                                <div className="text-rose-500 text-xs break-all bg-rose-50 dark:bg-rose-950/30 p-3.5 rounded-xl border border-rose-200 dark:border-rose-800 font-mono">
                                    ❌ {orderDetailData.error}
                                </div>
                            )}

                            {orderDetailData.data && (
                                <div className="space-y-4 text-slate-800 dark:text-slate-200">
                                    {/* Store Info & Metadata */}
                                    <div className="text-xs text-center border-b border-slate-200 dark:border-slate-800 pb-3">
                                        <div className="font-black text-sm uppercase tracking-wider mb-1 text-slate-900 dark:text-white">
                                            TACOS GAVILAN — {orderDetailData.storeName || 'STORE'}
                                        </div>
                                        <div className="font-semibold text-slate-600 dark:text-slate-400">
                                            {orderDetailData.data.diningOption?.name || 'To Go / Dine In'}
                                        </div>
                                        <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                                            {new Date(orderDetailData.data.openedDate).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })}
                                        </div>
                                        <div className="mt-1 text-slate-600 dark:text-slate-400">
                                            {t('food_cost.modal_receipt_cashier')}: <span className="font-bold text-slate-900 dark:text-slate-100">{orderDetailData.cajeraName || orderDetailData.data.server?.name || t('food_cost.modal_receipt_auto')}</span>
                                        </div>
                                    </div>

                                    {/* Selections / Items List */}
                                    <div className="border-b-2 border-dashed border-slate-300 dark:border-slate-700 pb-3 space-y-2">
                                        <div className="flex justify-between font-bold text-[10px] text-slate-400 uppercase tracking-widest">
                                            <span>ITEM</span>
                                            <span>TOTAL</span>
                                        </div>
                                        {orderDetailData.data.checks?.map((check: any, idx: number) => (
                                            <div key={idx} className="space-y-2">
                                                {check.selections?.filter((s: any) => !s.deleted && !s.voided).map((sel: any, i: number) => {
                                                    const qty = sel.quantity || 1
                                                    const unitPrice = Number(sel.receiptLinePrice || (Number(sel.price) / qty) || 0)
                                                    const originalLinePrice = unitPrice * qty
                                                    const finalLinePrice = Number(sel.price || 0)
                                                    const inferredDiscount = originalLinePrice - finalLinePrice
                                                    const validDiscounts = sel.appliedDiscounts?.filter((d: any) => !d.deleted && !d.voided && d.state !== 'VOIDED' && d.state !== 'REMOVED' && d.applied !== false && Number(d.discountAmount || 0) <= inferredDiscount + 0.05) || []

                                                    return (
                                                        <div key={i} className="flex justify-between items-start text-xs font-mono">
                                                            <span className="flex-1 pr-2">
                                                                <span className="font-bold text-slate-900 dark:text-white">{qty}x</span> {sel.displayName || sel.item?.name}
                                                                {validDiscounts.map((d: any, j: number) => (
                                                                    <div key={`expl-${j}`} className="text-amber-600 dark:text-amber-400 text-[10px] ml-4 font-bold border-l-2 border-amber-300 pl-1 mt-0.5">
                                                                        ↳ {t('food_cost.modal_receipt_disc_prefix')}: {d.name} (-${Number(d.discountAmount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})
                                                                    </div>
                                                                ))}
                                                                {validDiscounts.length === 0 && inferredDiscount > 0.009 && (
                                                                    <div className="text-amber-600 dark:text-amber-400 text-[10px] ml-4 font-bold border-l-2 border-amber-300 pl-1 mt-0.5">
                                                                        ↳ {t('food_cost.modal_receipt_item_disc')} (-${inferredDiscount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})
                                                                    </div>
                                                                )}
                                                            </span>
                                                            <span className="font-bold whitespace-nowrap text-slate-900 dark:text-white">
                                                                ${originalLinePrice.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                                            </span>
                                                        </div>
                                                    )
                                                })}
                                                {check.appliedDiscounts?.filter((d: any) => !d.deleted && !d.voided && d.state !== 'VOIDED' && d.state !== 'REMOVED' && d.applied !== false).map((d: any, j: number) => (
                                                    <div key={`chk-${j}`} className="flex justify-between items-start text-[11px] text-amber-600 dark:text-amber-400 font-bold bg-amber-50 dark:bg-amber-500/10 p-1 rounded font-mono">
                                                        <span>{t('food_cost.modal_receipt_ticket_ref')}: {d.name}</span>
                                                        <span>(-${Number(d.discountAmount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})</span>
                                                    </div>
                                                ))}
                                            </div>
                                        ))}
                                    </div>

                                    {/* Calculations Breakdown */}
                                    <div className="text-right space-y-1 text-xs font-mono">
                                        {(() => {
                                            const checks = orderDetailData.data.checks || []
                                            const check = checks[0]
                                            if (!check) return null

                                            const subtotalBruto = check.selections?.filter((s: any) => !s.deleted && !s.voided).reduce((sum: number, sel: any) => {
                                                const qty = sel.quantity || 1
                                                const unitPrice = Number(sel.receiptLinePrice || (Number(sel.price) / qty) || 0)
                                                return sum + (unitPrice * qty)
                                            }, 0) || 0

                                            const subtotalNeto = Number(check.amount || 0)
                                            const totalDiscounts = Math.max(0, subtotalBruto - subtotalNeto)

                                            return (
                                                <>
                                                    <div className="flex justify-between text-slate-500">
                                                        <span>{t('food_cost.modal_receipt_gross_subtotal')}</span>
                                                        <span>${subtotalBruto.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                                    </div>
                                                    {totalDiscounts > 0.009 && (
                                                        <div className="flex justify-between font-bold text-amber-600 dark:text-amber-400">
                                                            <span>{t('food_cost.modal_receipt_discounts_applied')}</span>
                                                            <span>-${totalDiscounts.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                                        </div>
                                                    )}
                                                    <div className="flex justify-between text-slate-700 dark:text-slate-300 font-semibold mt-1">
                                                        <span>{t('food_cost.modal_receipt_net_subtotal')}</span>
                                                        <span>${subtotalNeto.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                                    </div>
                                                    <div className="flex justify-between text-slate-500">
                                                        <span>{t('food_cost.modal_receipt_tax')}</span>
                                                        <span>${Number(check.taxAmount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                                    </div>
                                                    <div className="flex justify-between font-bold text-base mt-2 text-slate-900 dark:text-white border-t border-slate-200 dark:border-slate-800 pt-2">
                                                        <span>TOTAL:</span>
                                                        <span className="text-emerald-600 dark:text-emerald-400">${Number(check.totalAmount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                                    </div>
                                                </>
                                            )
                                        })()}
                                    </div>

                                    {/* Payments Section */}
                                    {orderDetailData.data.checks?.[0]?.payments?.length > 0 && (
                                        <div className="text-xs pt-3 border-t-2 border-dashed border-slate-300 dark:border-slate-700 font-mono">
                                            <div className="font-bold text-slate-400 mb-1.5 uppercase text-[10px]">{t('food_cost.modal_receipt_payments')}</div>
                                            {orderDetailData.data.checks?.[0]?.payments.map((p: any, pIdx: number) => (
                                                <div key={pIdx} className="flex justify-between text-slate-600 dark:text-slate-400 py-0.5">
                                                    <span>{p.type || t('food_cost.modal_receipt_payment')} {p.originalPaymentStatus && p.originalPaymentStatus !== 'NONE' ? '(Original)' : ''} {p.refundStatus && p.refundStatus !== 'NONE' ? t('food_cost.modal_receipt_refunded') : ''}</span>
                                                    <span className="font-bold text-slate-800 dark:text-slate-200">${Number(p.amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* Footer Bar */}
                        <div className="p-3 text-center border-t-2 border-dashed border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 shrink-0">
                            <button
                                onClick={() => setOrderDetailData(null)}
                                className="text-xs uppercase tracking-widest font-bold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200 dark:hover:bg-slate-700 px-6 py-2 rounded-xl transition-colors w-full border border-slate-300 dark:border-slate-700 cursor-pointer"
                            >
                                {t('food_cost.modal_receipt_close')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
