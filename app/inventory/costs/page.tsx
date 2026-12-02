'use client'

/**
 * @module app/inventory/costs/page
 * @description Reporte teórico de márgenes y costos por platillo (`/inventory/costs`) para Tacos Gavilan.
 *   Muestra Food Cost ($ y %) y Empaque ($ y %) por los 4 canales Toast (`For Here`, `To Go`, `Drive Thru`, `Delivery`)
 *   estrictamente separados con el semáforo oficial unificado.
 *
 * @businessRules
 * - Protegido en cliente con `<ProtectedRoute allowedRoles>` alineado a `tvf-access-scope` (`admin`, `administrador`,
 *   `accounting`, `contador`, `supervisor`, `manager`, `gerente`, `general_manager`).
 * - Semáforo canónico (`getFoodCostStatus` de `lib/inventory/food-cost-sales-resolver.ts`):
 *   • `<= 32%`: Saludable (Verde)
 *   • `> 32%` y `<= 35%`: Alerta (Ámbar)
 *   • `> 35%`: Crítico (Rojo)
 * - `foodCostPercent` refleja exclusivamente materia prima alimentaria (`foodCost / price * 100`);
 *   el empaque se desglosa por los 4 canales reales (`cogsDineIn`, `cogsTakeout`, `cogsDriveThru`, `cogsDelivery`)
 *   con selector interactivo (`worst` / `dine_in` / `takeout` / `drive_thru` / `delivery`).
 * - KPIs de catálogo muestran razón ponderada por precio de catálogo (`ΣCosto / ΣPrecio`) + promedio simple de referencia
 *   aclarando explícitamente que no está ponderado por volumen de ventas POS.
 * - Guardia estricta contra `0/0` (`NaN%`) cuando `totalItems === 0` o `sumPrice === 0`.
 *
 * @dataFlow
 * - `GET /api/inventory/costs` -> selector de canal / filtros / ordenamiento client-side -> tarjetas móviles y tabla bilingüe.
 *
 * @notes
 * - [2026-12-02] Envuelto en `<ProtectedRoute allowedRoles>`, agregados selector y desglose visual de los 4 canales de empaque,
 *   KPIs de catálogo aclarados (`ΣCosto / ΣPrecio` + promedio simple y nota informativa), vista móvil en tarjetas y diseño claro nativo SM TEG.
 * - [2026-11-23] Unificados umbrales `<=32% / 32-35% / >35%`, separadas columnas Food Cost vs Empaque y blindado `0/0`.
 */

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { useLanguage } from '@/lib/i18n'
import ProtectedRoute from '@/components/ProtectedRoute'
import FoodCostNavigationTabs from '@/components/food-cost/FoodCostNavigationTabs'
import { getFoodCostStatus } from '@/lib/inventory/food-cost-sales-resolver'
import {
    TrendingUp,
    Search,
    RefreshCw,
    ChevronDown,
    ChevronUp,
    Info,
    Package,
} from 'lucide-react'

const FOOD_COST_ALLOWED_ROLES = [
    'admin',
    'administrador',
    'accounting',
    'contador',
    'supervisor',
    'manager',
    'gerente',
    'general_manager',
]

type PackagingChannelView = 'worst' | 'dine_in' | 'takeout' | 'drive_thru' | 'delivery'

interface CostItem {
    guid: string
    name: string
    group_name: string
    price: number
    foodCost?: number
    theoreticalCost: number
    packagingCost?: number
    cogsDineIn?: number
    cogsTakeout?: number
    cogsDriveThru?: number
    cogsDelivery?: number
    foodCostPercent: number
    packagingPercent?: number
    margin: number
    hasRecipe: boolean
    ingredientsCount: number
    missingPrices: number
}

type SortKey =
    | 'name'
    | 'price'
    | 'theoreticalCost'
    | 'packagingCost'
    | 'margin'
    | 'foodCostPercent'
    | 'packagingPercent'

function getChannelPackagingCost(item: CostItem, channel: PackagingChannelView): number {
    switch (channel) {
        case 'dine_in':
            return Number(item.cogsDineIn ?? 0)
        case 'takeout':
            return Number(item.cogsTakeout ?? 0)
        case 'drive_thru':
            return Number(item.cogsDriveThru ?? 0)
        case 'delivery':
            return Number(item.cogsDelivery ?? 0)
        case 'worst':
        default:
            return Number(
                item.packagingCost ??
                    Math.max(
                        Number(item.cogsDineIn ?? 0),
                        Number(item.cogsTakeout ?? 0),
                        Number(item.cogsDriveThru ?? 0),
                        Number(item.cogsDelivery ?? 0)
                    )
            )
    }
}

function CostReportContent() {
    const [items, setItems] = useState<CostItem[]>([])
    const [loading, setLoading] = useState(true)
    const [filter, setFilter] = useState('')
    const [selectedChannel, setSelectedChannel] = useState<PackagingChannelView>('worst')
    const [sortConfig, setSortConfig] = useState<{ key: SortKey | ''; direction: 'asc' | 'desc' }>({
        key: 'foodCostPercent',
        direction: 'desc',
    })
    const abortRef = useRef<AbortController | null>(null)
    const { t } = useLanguage()

    const fetchReport = useCallback(async () => {
        if (abortRef.current) abortRef.current.abort()
        const controller = new AbortController()
        abortRef.current = controller
        setLoading(true)
        try {
            const res = await fetch('/api/inventory/costs', { signal: controller.signal })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const json = await res.json()
            if (!controller.signal.aborted && Array.isArray(json?.data)) {
                setItems(json.data)
            }
        } catch (e: any) {
            if (e?.name !== 'AbortError') {
                console.error('Error loading report', e)
            }
        } finally {
            if (abortRef.current === controller) {
                setLoading(false)
            }
        }
    }, [])

    useEffect(() => {
        fetchReport()
        return () => {
            if (abortRef.current) abortRef.current.abort()
        }
    }, [fetchReport])

    const requestSort = (key: SortKey) => {
        let direction: 'asc' | 'desc' = 'asc'
        if (sortConfig.key === key && sortConfig.direction === 'asc') {
            direction = 'desc'
        }
        setSortConfig({ key, direction })
    }

    const enrichedItems = useMemo(() => {
        return items.map((item) => {
            const foodCostVal = Number(item.foodCost ?? item.theoreticalCost ?? 0)
            const activePkgCost = getChannelPackagingCost(item, selectedChannel)
            const price = Number(item.price || 0)
            const activePkgPct = price > 0 && activePkgCost > 0 ? Number(((activePkgCost / price) * 100).toFixed(2)) : 0
            const activeMargin =
                item.hasRecipe && price > 0 && foodCostVal > 0
                    ? Number((price - foodCostVal - activePkgCost).toFixed(4))
                    : 0
            return {
                ...item,
                _foodCostVal: foodCostVal,
                _activePkgCost: activePkgCost,
                _activePkgPct: activePkgPct,
                _activeMargin: activeMargin,
            }
        })
    }, [items, selectedChannel])

    const sortedItems = useMemo(() => {
        const lower = filter.trim().toLowerCase()
        const filtered = lower
            ? enrichedItems.filter(
                  (item) =>
                      item.name.toLowerCase().includes(lower) ||
                      item.group_name?.toLowerCase().includes(lower)
              )
            : enrichedItems

        if (!sortConfig.key) return filtered

        return [...filtered].sort((a, b) => {
            let valA: string | number = 0
            let valB: string | number = 0
            switch (sortConfig.key) {
                case 'name':
                    valA = a.name || ''
                    valB = b.name || ''
                    break
                case 'price':
                    valA = a.price || 0
                    valB = b.price || 0
                    break
                case 'theoreticalCost':
                    valA = a._foodCostVal
                    valB = b._foodCostVal
                    break
                case 'packagingCost':
                    valA = a._activePkgCost
                    valB = b._activePkgCost
                    break
                case 'margin':
                    valA = a._activeMargin
                    valB = b._activeMargin
                    break
                case 'foodCostPercent':
                    valA = a.foodCostPercent || 0
                    valB = b.foodCostPercent || 0
                    break
                case 'packagingPercent':
                    valA = a._activePkgPct
                    valB = b._activePkgPct
                    break
            }

            if (valA < valB) return sortConfig.direction === 'asc' ? -1 : 1
            if (valA > valB) return sortConfig.direction === 'asc' ? 1 : -1
            return 0
        })
    }, [enrichedItems, filter, sortConfig])

    // KPI Calculations (catalog price-weighted ratio + simple average reference; strictly guarded against 0/0 NaN%)
    const kpis = useMemo(() => {
        const totalItems = enrichedItems.length
        const mappedItems = enrichedItems.filter((i) => i.hasRecipe).length
        const mappedWithPrice = enrichedItems.filter((i) => i.hasRecipe && i.price > 0 && i._foodCostVal > 0)

        const sumPrice = mappedWithPrice.reduce((acc, i) => acc + i.price, 0)
        const sumFoodCost = mappedWithPrice.reduce((acc, i) => acc + i._foodCostVal, 0)
        const weightedCatalogFoodPct = sumPrice > 0 ? (sumFoodCost / sumPrice) * 100 : 0
        const simpleAvgFoodPct =
            mappedWithPrice.length > 0
                ? mappedWithPrice.reduce((acc, i) => acc + (i.foodCostPercent || 0), 0) / mappedWithPrice.length
                : 0

        const itemsWithPkg = enrichedItems.filter((i) => i.price > 0 && i._activePkgCost > 0)
        const sumPkgPrice = itemsWithPkg.reduce((acc, i) => acc + i.price, 0)
        const sumPkgCost = itemsWithPkg.reduce((acc, i) => acc + i._activePkgCost, 0)
        const weightedCatalogPkgPct = sumPkgPrice > 0 ? (sumPkgCost / sumPkgPrice) * 100 : 0
        const simpleAvgPkgPct =
            itemsWithPkg.length > 0
                ? itemsWithPkg.reduce((acc, i) => acc + i._activePkgPct, 0) / itemsWithPkg.length
                : 0

        const coveragePct = totalItems > 0 ? Math.round((mappedItems / totalItems) * 100) : 0
        return {
            weightedCatalogFoodPct,
            simpleAvgFoodPct,
            weightedCatalogPkgPct,
            simpleAvgPkgPct,
            coveragePct,
            avgStatus: getFoodCostStatus(weightedCatalogFoodPct),
        }
    }, [enrichedItems])

    const channelOptions: { id: PackagingChannelView; label: string; short: string }[] = [
        { id: 'worst', label: t('inventory_costs.channel_worst'), short: 'MAX' },
        { id: 'dine_in', label: t('inventory_costs.channel_dine_in'), short: 'FH' },
        { id: 'takeout', label: t('inventory_costs.channel_takeout'), short: 'TG' },
        { id: 'drive_thru', label: t('inventory_costs.channel_drive_thru'), short: 'DT' },
        { id: 'delivery', label: t('inventory_costs.channel_delivery'), short: 'DL' },
    ]

    const renderChannelMicroPills = (item: CostItem) => {
        const channels = [
            { id: 'dine_in' as const, code: 'FH', val: Number(item.cogsDineIn ?? 0) },
            { id: 'takeout' as const, code: 'TG', val: Number(item.cogsTakeout ?? 0) },
            { id: 'drive_thru' as const, code: 'DT', val: Number(item.cogsDriveThru ?? 0) },
            { id: 'delivery' as const, code: 'DL', val: Number(item.cogsDelivery ?? 0) },
        ]
        const hasAny = channels.some((c) => c.val > 0)
        if (!hasAny) return <span className="text-slate-300 dark:text-slate-600 text-xs">—</span>
        return (
            <div className="flex flex-wrap items-center justify-center gap-1 font-mono text-[10px]">
                {channels.map((c) => {
                    const isActive = selectedChannel === c.id
                    return (
                        <span
                            key={c.id}
                            className={`px-1.5 py-0.5 rounded border tabular-nums ${
                                isActive
                                    ? 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-300 dark:border-red-700 font-bold'
                                    : c.val > 0
                                      ? 'bg-slate-50 dark:bg-slate-800/80 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                                      : 'bg-slate-50/50 dark:bg-slate-900/40 text-slate-400 dark:text-slate-600 border-slate-100 dark:border-slate-800'
                            }`}
                        >
                            {c.code}: ${c.val.toFixed(2)}
                        </span>
                    )
                })}
            </div>
        )
    }

    const resolveBadge = (item: CostItem) => {
        const itemStatus = getFoodCostStatus(item.foodCostPercent)
        if (!item.hasRecipe) {
            return {
                badgeColor: 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400',
                badgeText: t('inventory_costs.badge_no_recipe'),
                itemStatus,
            }
        }
        if (item.missingPrices > 0) {
            return {
                badgeColor:
                    'bg-amber-100 text-amber-700 border border-amber-200 dark:bg-amber-900/30 dark:text-amber-400 dark:border-amber-800',
                badgeText: t('inventory_costs.badge_missing_price'),
                itemStatus,
            }
        }
        if (itemStatus === 'critical') {
            return {
                badgeColor:
                    'bg-rose-100 text-rose-700 border border-rose-200 dark:bg-rose-900/30 dark:text-rose-400 dark:border-rose-800',
                badgeText: t('inventory_costs.badge_critical'),
                itemStatus,
            }
        }
        if (itemStatus === 'warning') {
            return {
                badgeColor:
                    'bg-amber-100 text-amber-700 border border-amber-200 dark:bg-amber-900/30 dark:text-amber-400 dark:border-amber-800',
                badgeText: t('inventory_costs.badge_warning'),
                itemStatus,
            }
        }
        return {
            badgeColor:
                'bg-emerald-100 text-emerald-700 border border-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-400 dark:border-emerald-800',
            badgeText: t('inventory_costs.badge_optimal'),
            itemStatus,
        }
    }

    return (
        <div className="p-4 md:p-6 max-w-[1600px] mx-auto space-y-5">
            <FoodCostNavigationTabs />

            {/* Clean Native SM TEG Header */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
                <div className="flex items-start gap-3">
                    <div className="bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900/50 rounded-xl p-2.5 shrink-0">
                        <TrendingUp className="w-6 h-6" />
                    </div>
                    <div>
                        <h1 className="text-xl md:text-2xl font-bold text-slate-900 dark:text-white">
                            {t('inventory_costs.title')}
                        </h1>
                        <p className="text-slate-500 dark:text-slate-400 text-xs md:text-sm mt-0.5">
                            {t('inventory_costs.subtitle')}
                        </p>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                    <div className="bg-white dark:bg-slate-900 px-4 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs flex flex-wrap items-center gap-4">
                        <div>
                            <p className="text-[10px] text-slate-500 dark:text-slate-400 font-bold uppercase tracking-wider">
                                {t('inventory_costs.catalog_weighted_food')}
                            </p>
                            <p
                                className={`text-lg font-black font-mono tabular-nums ${
                                    kpis.avgStatus === 'critical'
                                        ? 'text-rose-600 dark:text-rose-400'
                                        : kpis.avgStatus === 'warning'
                                          ? 'text-amber-600 dark:text-amber-400'
                                          : 'text-emerald-600 dark:text-emerald-400'
                                }`}
                            >
                                {kpis.weightedCatalogFoodPct.toFixed(1)}%
                            </p>
                            <p className="text-[10px] text-slate-400 font-mono">
                                {t('inventory_costs.catalog_ratio_hint', {
                                    simple: kpis.simpleAvgFoodPct.toFixed(1),
                                })}
                            </p>
                        </div>
                        <div className="hidden sm:block h-9 w-px bg-slate-200 dark:bg-slate-700" />
                        <div>
                            <p className="text-[10px] text-slate-500 dark:text-slate-400 font-bold uppercase tracking-wider">
                                {t('inventory_costs.catalog_weighted_pkg')}
                            </p>
                            <p className="text-lg font-black font-mono tabular-nums text-sky-600 dark:text-sky-400">
                                {kpis.weightedCatalogPkgPct.toFixed(1)}%
                            </p>
                            <p className="text-[10px] text-slate-400 font-mono">
                                {t('inventory_costs.catalog_ratio_hint', {
                                    simple: kpis.simpleAvgPkgPct.toFixed(1),
                                })}
                            </p>
                        </div>
                        <div className="hidden sm:block h-9 w-px bg-slate-200 dark:bg-slate-700" />
                        <div>
                            <p className="text-[10px] text-slate-500 dark:text-slate-400 font-bold uppercase tracking-wider">
                                {t('inventory_costs.recipe_coverage')}
                            </p>
                            <p className="text-lg font-black font-mono tabular-nums text-slate-800 dark:text-slate-100">
                                {kpis.coveragePct}%
                            </p>
                        </div>
                    </div>

                    <button
                        type="button"
                        onClick={fetchReport}
                        className="p-2.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl transition-colors cursor-pointer"
                        title={t('sales.refresh')}
                    >
                        <RefreshCw size={18} className={loading ? 'animate-spin' : ''} />
                    </button>
                </div>
            </div>

            {/* Catalog Unweighted Notice */}
            <div className="flex items-start gap-2.5 bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-600 dark:text-slate-300">
                <Info size={15} className="text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" />
                <span>{t('inventory_costs.catalog_notice')}</span>
            </div>

            {/* White Filter Bar: Search + 4-Channel Packaging Selector */}
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="relative flex-1 min-w-[220px]">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={16} />
                    <input
                        type="text"
                        placeholder={t('inventory_costs.search_placeholder')}
                        className="w-full pl-9 pr-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-red-500/40 focus:outline-none"
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                    />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1 text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                        <Package size={14} className="text-sky-600 dark:text-sky-400" />
                        {t('inventory_costs.channel_label')}:
                    </span>
                    <div className="flex flex-wrap items-center gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-xl border border-slate-200 dark:border-slate-700">
                        {channelOptions.map((ch) => (
                            <button
                                key={ch.id}
                                type="button"
                                onClick={() => setSelectedChannel(ch.id)}
                                className={`px-2.5 py-1 text-xs font-bold rounded-lg transition-colors cursor-pointer ${
                                    selectedChannel === ch.id
                                        ? 'bg-red-600 text-white shadow-2xs'
                                        : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700'
                                }`}
                            >
                                {ch.label}
                            </button>
                        ))}
                    </div>
                </div>
            </div>

            {/* Main Card Container */}
            <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xs border border-slate-200 dark:border-slate-800 overflow-hidden">
                {/* Mobile Card List (md:hidden) */}
                <div className="md:hidden divide-y divide-slate-100 dark:divide-slate-800">
                    {loading ? (
                        Array.from({ length: 5 }).map((_, i) => (
                            <div key={i} className="p-4 space-y-2 animate-pulse">
                                <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-2/3" />
                                <div className="h-3 bg-slate-200 dark:bg-slate-700 rounded w-1/2" />
                            </div>
                        ))
                    ) : sortedItems.length === 0 ? (
                        <div className="p-10 text-center text-sm text-slate-500">{t('inventory_costs.no_data')}</div>
                    ) : (
                        sortedItems.map((item, idx) => {
                            const { badgeColor, badgeText, itemStatus } = resolveBadge(item)
                            return (
                                <div key={`mob-${item.guid}-${idx}`} className="p-4 space-y-2.5">
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="min-w-0">
                                            <div className="font-bold text-sm text-slate-900 dark:text-white leading-snug">
                                                {item.name}
                                            </div>
                                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                                {item.group_name}
                                            </div>
                                        </div>
                                        <span
                                            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${badgeColor}`}
                                        >
                                            {badgeText}
                                        </span>
                                    </div>

                                    <div className="grid grid-cols-4 gap-2 text-xs font-mono bg-slate-50 dark:bg-slate-800/60 rounded-xl p-2.5 border border-slate-100 dark:border-slate-800">
                                        <div>
                                            <span className="text-[10px] font-sans text-slate-400 block">
                                                {t('inventory_costs.col_sale_price')}
                                            </span>
                                            <strong className="text-slate-800 dark:text-slate-100">
                                                ${(item.price || 0).toFixed(2)}
                                            </strong>
                                        </div>
                                        <div>
                                            <span className="text-[10px] font-sans text-slate-400 block">
                                                {t('inventory_costs.col_food_cost')}
                                            </span>
                                            <strong
                                                className={
                                                    itemStatus === 'critical'
                                                        ? 'text-rose-600 dark:text-rose-400'
                                                        : itemStatus === 'warning'
                                                          ? 'text-amber-600 dark:text-amber-400'
                                                          : 'text-emerald-600 dark:text-emerald-400'
                                                }
                                            >
                                                {item.hasRecipe && item._foodCostVal > 0 && item.price > 0
                                                    ? `${item.foodCostPercent.toFixed(1)}%`
                                                    : '—'}
                                            </strong>
                                        </div>
                                        <div>
                                            <span className="text-[10px] font-sans text-slate-400 block">
                                                {t('inventory_costs.col_packaging')}
                                            </span>
                                            <strong className="text-sky-600 dark:text-sky-400">
                                                {item._activePkgCost > 0
                                                    ? `$${item._activePkgCost.toFixed(2)}`
                                                    : '—'}
                                            </strong>
                                        </div>
                                        <div className="text-right">
                                            <span className="text-[10px] font-sans text-slate-400 block">
                                                {t('inventory_costs.col_margin')}
                                            </span>
                                            <strong
                                                className={
                                                    item._activeMargin < 0
                                                        ? 'text-rose-600 dark:text-rose-400'
                                                        : 'text-emerald-600 dark:text-emerald-400'
                                                }
                                            >
                                                {item.hasRecipe && item._foodCostVal > 0
                                                    ? `$${item._activeMargin.toFixed(2)}`
                                                    : '—'}
                                            </strong>
                                        </div>
                                    </div>

                                    <div className="pt-0.5">{renderChannelMicroPills(item)}</div>
                                </div>
                            )
                        })
                    )}
                </div>

                {/* Desktop Table */}
                <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-left text-sm">
                        <thead className="bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-700">
                            <tr>
                                <th
                                    onClick={() => requestSort('name')}
                                    className="px-4 py-3 font-semibold text-slate-600 dark:text-slate-300 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                                >
                                    <div className="flex items-center gap-1">
                                        {t('inventory_costs.col_item')}{' '}
                                        {sortConfig.key === 'name' &&
                                            (sortConfig.direction === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
                                    </div>
                                </th>
                                <th
                                    onClick={() => requestSort('price')}
                                    className="px-4 py-3 font-semibold text-slate-600 dark:text-slate-300 text-right cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                                >
                                    <div className="flex items-center justify-end gap-1">
                                        {t('inventory_costs.col_sale_price')}{' '}
                                        {sortConfig.key === 'price' &&
                                            (sortConfig.direction === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
                                    </div>
                                </th>
                                <th
                                    onClick={() => requestSort('theoreticalCost')}
                                    className="px-4 py-3 font-semibold text-slate-600 dark:text-slate-300 text-right cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                                >
                                    <div className="flex items-center justify-end gap-1">
                                        {t('inventory_costs.col_theo_cost')}{' '}
                                        {sortConfig.key === 'theoreticalCost' &&
                                            (sortConfig.direction === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
                                    </div>
                                </th>
                                <th
                                    onClick={() => requestSort('packagingCost')}
                                    className="px-4 py-3 font-semibold text-slate-600 dark:text-slate-300 text-right cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                                >
                                    <div className="flex items-center justify-end gap-1">
                                        {t('inventory_costs.col_packaging')}{' '}
                                        {sortConfig.key === 'packagingCost' &&
                                            (sortConfig.direction === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
                                    </div>
                                </th>
                                <th className="px-4 py-3 font-semibold text-slate-600 dark:text-slate-300 text-center">
                                    {t('inventory_costs.col_channels_breakdown')}
                                </th>
                                <th
                                    onClick={() => requestSort('margin')}
                                    className="px-4 py-3 font-semibold text-slate-600 dark:text-slate-300 text-right cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                                >
                                    <div className="flex items-center justify-end gap-1">
                                        {t('inventory_costs.col_margin')}{' '}
                                        {sortConfig.key === 'margin' &&
                                            (sortConfig.direction === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
                                    </div>
                                </th>
                                <th
                                    onClick={() => requestSort('foodCostPercent')}
                                    className="px-4 py-3 font-semibold text-slate-600 dark:text-slate-300 text-center cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                                >
                                    <div className="flex items-center justify-center gap-1">
                                        {t('inventory_costs.col_food_cost')}{' '}
                                        {sortConfig.key === 'foodCostPercent' &&
                                            (sortConfig.direction === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
                                    </div>
                                </th>
                                <th
                                    onClick={() => requestSort('packagingPercent')}
                                    className="px-4 py-3 font-semibold text-slate-600 dark:text-slate-300 text-center cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                                >
                                    <div className="flex items-center justify-center gap-1">
                                        {t('inventory_costs.col_packaging_pct')}{' '}
                                        {sortConfig.key === 'packagingPercent' &&
                                            (sortConfig.direction === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
                                    </div>
                                </th>
                                <th className="px-4 py-3 font-semibold text-slate-600 dark:text-slate-300 text-center">
                                    {t('inventory_costs.col_status')}
                                </th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                            {loading ? (
                                Array.from({ length: 5 }).map((_, i) => (
                                    <tr key={i} className="animate-pulse">
                                        <td className="px-4 py-4">
                                            <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-48" />
                                        </td>
                                        <td className="px-4 py-4">
                                            <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-16 ml-auto" />
                                        </td>
                                        <td className="px-4 py-4">
                                            <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-16 ml-auto" />
                                        </td>
                                        <td className="px-4 py-4">
                                            <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-16 ml-auto" />
                                        </td>
                                        <td className="px-4 py-4">
                                            <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-36 mx-auto" />
                                        </td>
                                        <td className="px-4 py-4">
                                            <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-16 ml-auto" />
                                        </td>
                                        <td className="px-4 py-4">
                                            <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-12 mx-auto" />
                                        </td>
                                        <td className="px-4 py-4">
                                            <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-12 mx-auto" />
                                        </td>
                                        <td className="px-4 py-4">
                                            <div className="h-6 bg-slate-200 dark:bg-slate-700 rounded-full w-20 mx-auto" />
                                        </td>
                                    </tr>
                                ))
                            ) : sortedItems.length === 0 ? (
                                <tr>
                                    <td colSpan={9} className="px-6 py-12 text-center text-slate-500">
                                        {t('inventory_costs.no_data')}
                                    </td>
                                </tr>
                            ) : (
                                sortedItems.map((item, idx) => {
                                    const { badgeColor, badgeText, itemStatus } = resolveBadge(item)
                                    return (
                                        <tr
                                            key={`${item.guid}-${idx}`}
                                            className="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors"
                                        >
                                            <td className="px-4 py-3.5">
                                                <div className="font-medium text-slate-900 dark:text-white">{item.name}</div>
                                                <div className="text-xs text-slate-400">{item.group_name}</div>
                                            </td>
                                            <td className="px-4 py-3.5 text-right font-mono text-slate-600 dark:text-slate-300">
                                                ${(item.price || 0).toFixed(2)}
                                            </td>
                                            <td className="px-4 py-3.5 text-right font-mono">
                                                {item.hasRecipe && item._foodCostVal > 0 ? (
                                                    <span className="text-slate-900 dark:text-white font-medium">
                                                        ${item._foodCostVal.toFixed(2)}
                                                    </span>
                                                ) : (
                                                    <span className="text-slate-300">-</span>
                                                )}
                                            </td>
                                            <td className="px-4 py-3.5 text-right font-mono">
                                                {item._activePkgCost > 0 ? (
                                                    <span className="text-sky-600 dark:text-sky-400 font-medium">
                                                        ${item._activePkgCost.toFixed(2)}
                                                    </span>
                                                ) : (
                                                    <span className="text-slate-300">-</span>
                                                )}
                                            </td>
                                            <td className="px-4 py-3.5 text-center">{renderChannelMicroPills(item)}</td>
                                            <td className="px-4 py-3.5 text-right font-mono">
                                                {item.hasRecipe && item._foodCostVal > 0 ? (
                                                    <span
                                                        className={
                                                            item._activeMargin < 0
                                                                ? 'text-rose-500 font-bold'
                                                                : 'text-emerald-600 dark:text-emerald-400'
                                                        }
                                                    >
                                                        ${item._activeMargin.toFixed(2)}
                                                    </span>
                                                ) : (
                                                    <span className="text-slate-300">-</span>
                                                )}
                                            </td>
                                            <td className="px-4 py-3.5 text-center font-mono">
                                                {item.hasRecipe && item._foodCostVal > 0 && item.price > 0 ? (
                                                    <span
                                                        className={`font-bold ${
                                                            itemStatus === 'critical'
                                                                ? 'text-rose-600 dark:text-rose-400'
                                                                : itemStatus === 'warning'
                                                                  ? 'text-amber-600 dark:text-amber-400'
                                                                  : 'text-emerald-600 dark:text-emerald-400'
                                                        }`}
                                                    >
                                                        {item.foodCostPercent.toFixed(1)}%
                                                    </span>
                                                ) : (
                                                    <span className="text-slate-300 text-xs">-</span>
                                                )}
                                            </td>
                                            <td className="px-4 py-3.5 text-center font-mono">
                                                {item._activePkgPct > 0 && item.price > 0 ? (
                                                    <span className="text-xs font-semibold text-sky-600 dark:text-sky-400">
                                                        {item._activePkgPct.toFixed(1)}%
                                                    </span>
                                                ) : (
                                                    <span className="text-slate-300 text-xs">-</span>
                                                )}
                                            </td>
                                            <td className="px-4 py-3.5 text-center">
                                                <span
                                                    className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${badgeColor}`}
                                                >
                                                    {badgeText}
                                                </span>
                                            </td>
                                        </tr>
                                    )
                                })
                            )}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    )
}

export default function CostReportPage() {
    return (
        <ProtectedRoute allowedRoles={FOOD_COST_ALLOWED_ROLES}>
            <CostReportContent />
        </ProtectedRoute>
    )
}
