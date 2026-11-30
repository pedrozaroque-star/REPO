'use client'

/**
 * @module app/inventory/menu/page
 * @description Catálogo de productos y modificadores del menú de Toast POS con cálculo en vivo
 *   de Food Cost, COGS de empaque por canal (Dine-In, Takeout, Drive-Thru, Delivery) y margen teórico.
 *
 * @businessRules
 *   - Los ingredientes con `type` `'food'`, `'raw'` y `'cooked'` pertenecen todos a Food Cost.
 *   - Los ingredientes `'cogs_dine_in'`, `'cogs_takeout'`, `'cogs_drive_thru'` y `'cogs_delivery'` pertenecen a empaque/COGS.
 *   - Los Party Trays generan sus ingredientes virtuales mediante `buildPartyTrayVirtualIngredients` (reseteando `cogs_dine_in` a 0).
 *
 * @dataFlow
 *   `toast_menu_items` + `recipes` + `inventory_items` (paginados determinísticamente `.range()`, columnas escalares) -> `calculateIngredientCost()` -> tabla ordenable + `RecipeModal`.
 *
 * @notes
 *   - [2026-11-20] FIX: Incluido `'raw'` y `'cooked'` junto a `'food'` y pasado `r.type` a `calculateIngredientCost()`
 *     para paridad exacta con `lib/inventory/costs.ts`.
 *   - [2026-11-30] Paginación determinista `.range()` (`MAX_PAGES = 20`) sin `SELECT *`, manejo visible de errores DB,
 *     reset de `itemCogsDineIn = 0` en Party Trays y guía modal bilingüe actualizada a 4 canales COGS.
 */

import { useState, useEffect } from 'react'
import { supabase } from '@/lib/supabase'
import { RecipeModal } from './components/RecipeModal'
import { ArrowUpDown, ArrowUp, ArrowDown, Info, X } from 'lucide-react'
import { calculateIngredientCost } from '@/lib/inventory/recipe-calculations'
import { buildPartyTrayVirtualIngredients, isPartyTrayMenuItem } from '@/lib/inventory/party-tray-guidelines'
import { getFoodCostStatus } from '@/lib/inventory/food-cost-sales-resolver'
import { useLanguage } from '@/lib/i18n'

const PAGE_SIZE = 1000
const MAX_PAGES = 20

async function fetchAllPages<T>(
    buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
    const rows: T[] = []
    for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE
        const { data, error } = await buildQuery(from, from + PAGE_SIZE - 1)
        if (error) throw new Error(error.message)
        if (!data || data.length === 0) break
        rows.push(...data)
        if (data.length < PAGE_SIZE) break
    }
    return rows
}

export default function MenuCatalogPage() {
    const [items, setItems] = useState<any[]>([])
    const [loading, setLoading] = useState(true)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [syncing, setSyncing] = useState(false)
    const [filter, setFilter] = useState('')
    const [showInfoModal, setShowInfoModal] = useState(false)
    const [selectedItem, setSelectedItem] = useState<any>(null)
    const [sortConfig, setSortConfig] = useState<{ key: string, direction: 'asc' | 'desc' } | null>({ key: 'foodCostPercent', direction: 'desc' })

    const { t, language } = useLanguage()
    const isEn = language === 'en'

    useEffect(() => {
        fetchLocalMenu()
    }, [])

    async function fetchLocalMenu(silent = false) { // Accept silent flag
        if (!silent) setLoading(true)
        setLoadError(null)

        try {
            // Fetch Menu Items, Recipes, and Inventory Items with deterministic pagination & explicit scalar columns
            const [menuItems, recipes, allInventoryItems] = await Promise.all([
                fetchAllPages<any>((from, to) =>
                    supabase
                        .from('toast_menu_items')
                        .select('guid, name, sku, price, group_name, is_modifier, active, recipe_na')
                        .order('guid', { ascending: true })
                        .range(from, to)
                ),
                fetchAllPages<any>((from, to) =>
                    supabase
                        .from('recipes')
                        .select('id, toast_menu_item_guid, inventory_item_id, quantity, unit, type')
                        .order('id', { ascending: true })
                        .range(from, to)
                ),
                fetchAllPages<any>((from, to) =>
                    supabase
                        .from('inventory_items')
                        .select('id, name, purchase_unit_cost, quantity_per_unit, yield_percent, unit_measure, unit_type')
                        .order('id', { ascending: true })
                        .range(from, to)
                )
            ])

            const invMap = new Map<string, any>(allInventoryItems.map((inv: any) => [inv.id, inv]))

            // Calculate Costs per Item
            const itemCosts: Record<string, number> = {} // Only Food
            const cogsDineIn: Record<string, number> = {}
            const cogsTakeout: Record<string, number> = {}
            const cogsDriveThru: Record<string, number> = {}
            const cogsDelivery: Record<string, number> = {}
            const ingredientCounts: Record<string, number> = {} // Only Food

            recipes.forEach((r: any) => {
                const guid = r.toast_menu_item_guid
                const inv = invMap.get(r.inventory_item_id)
                if (inv) {
                    const type = String(r.type || 'food').trim().toLowerCase() || 'food'
                    const rawCost = calculateIngredientCost(r.quantity, r.unit, inv, type)
                    const ingredientCost = Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : 0

                    if (type === 'food' || type === 'raw' || type === 'cooked') {
                        ingredientCounts[guid] = (ingredientCounts[guid] || 0) + 1
                        itemCosts[guid] = (itemCosts[guid] || 0) + ingredientCost
                    } else if (type === 'cogs_dine_in') {
                        cogsDineIn[guid] = (cogsDineIn[guid] || 0) + ingredientCost
                    } else if (type === 'cogs_takeout') {
                        cogsTakeout[guid] = (cogsTakeout[guid] || 0) + ingredientCost
                    } else if (type === 'cogs_drive_thru') {
                        cogsDriveThru[guid] = (cogsDriveThru[guid] || 0) + ingredientCost
                    } else if (type === 'cogs_delivery') {
                        cogsDelivery[guid] = (cogsDelivery[guid] || 0) + ingredientCost
                    }
                }
            })

            menuItems.sort((a, b) => {
                const groupCmp = String(a.group_name || '').localeCompare(String(b.group_name || ''))
                if (groupCmp !== 0) return groupCmp
                return String(a.name || '').localeCompare(String(b.name || ''))
            })

            // Merge status
            const mergedItems = menuItems.map(i => {
                const isPartyTray = !i.is_modifier && isPartyTrayMenuItem(i.name, i.guid)
                let cost = itemCosts[i.guid] || 0
                let itemCogsDineIn = cogsDineIn[i.guid] || 0
                let itemCogsTakeout = cogsTakeout[i.guid] || 0
                let itemCogsDriveThru = cogsDriveThru[i.guid] || 0
                let itemCogsDelivery = cogsDelivery[i.guid] || 0
                let ingCount = ingredientCounts[i.guid] || 0

                if (isPartyTray && invMap.size > 0) {
                    const groupLower = String(i.group_name || '').toLowerCase()
                    const virtualParty = buildPartyTrayVirtualIngredients({
                        itemName: String(i.name || ''),
                        unitPrice: Number(i.price) || 0,
                        toastGuid: i.guid,
                        isDeliveryChannel: groupLower.includes('3rd party') || groupLower.includes('delivery'),
                        inventoryItems: allInventoryItems,
                    })
                    let vFood = 0
                    let vTakeout = 0
                    let vCount = 0
                    virtualParty.ingredients.forEach(vIng => {
                        const inv = invMap.get(vIng.inventory_item_id)
                        if (!inv) return
                        const c = calculateIngredientCost(vIng.quantity, vIng.unit, inv, vIng.type)
                        const safeC = Number.isFinite(c) && c >= 0 ? c : 0
                        if (vIng.type.startsWith('cogs_')) {
                            vTakeout += safeC
                        } else {
                            vFood += safeC
                            vCount += 1
                        }
                    })
                    cost = vFood
                    itemCogsDineIn = 0
                    itemCogsTakeout = vTakeout
                    itemCogsDriveThru = vTakeout
                    itemCogsDelivery = vTakeout
                    ingCount = vCount
                }

                const price = Number(i.price) || 0
                const isNa = !!i.recipe_na

                const worstCogs = Math.max(itemCogsDineIn, itemCogsTakeout, itemCogsDriveThru, itemCogsDelivery)
                const totalWorstCost = cost + worstCogs

                const foodCostPercent = (price > 0 && cost > 0 && !isNa) ? (cost / price) * 100 : null
                const packagingPercent = (price > 0 && worstCogs > 0 && !isNa) ? (worstCogs / price) * 100 : null
                const margin = (price > 0 && (cost > 0 || worstCogs > 0) && !isNa) ? ((price - totalWorstCost) / price) * 100 : null
                const netProfit = (price > 0 && (cost > 0 || worstCogs > 0) && !isNa) ? (price - totalWorstCost) : null

                return {
                    ...i,
                    hasRecipe: ingCount > 0 || isNa,
                    isNa,
                    ingredientCount: ingCount,
                    recipeCost: cost,
                    foodCost: cost,
                    packagingCost: worstCogs,
                    cogsDineIn: itemCogsDineIn,
                    cogsTakeout: itemCogsTakeout,
                    cogsDriveThru: itemCogsDriveThru,
                    cogsDelivery: itemCogsDelivery,
                    marginPercent: margin, // can be null
                    foodCostPercent,      // pure food cost %, can be null
                    packagingPercent,     // packaging %, can be null
                    netProfit             // can be null
                }
            })
            setItems(mergedItems)
        } catch (err: any) {
            console.error('Menu Catalog Fetch Error:', err)
            setLoadError(
                err?.message ||
                    (isEn
                        ? 'Failed to load menu catalog and recipes. Please retry.'
                        : 'Error al cargar el catálogo de menú y recetas. Intenta nuevamente.')
            )
        } finally {
            setLoading(false)
        }
    }

    async function handleSync() {
        setSyncing(true)
        try {
            const res = await fetch('/api/cron/sync-menu')
            if (!res.ok) throw new Error('Error syncing')
            const data = await res.json()
            alert(
                isEn
                    ? `Sync completed: ${data.count} items processed.`
                    : `Sincronización Completada: ${data.count} items procesados.`
            )
            fetchLocalMenu() // Refresh list
        } catch (e) {
            alert(isEn ? 'Error syncing with Toast.' : 'Error al sincronizar con Toast.')
        } finally {
            setSyncing(false)
        }
    }

    const filteredItems = items.filter(i =>
        (i.name?.toLowerCase().includes(filter.toLowerCase()) || i.group_name?.toLowerCase().includes(filter.toLowerCase()))
    )

    // Sorting Logic
    const sortedItems = [...filteredItems].sort((a, b) => {
        if (!sortConfig) return 0
        const { key, direction } = sortConfig

        let valA = a[key]
        let valB = b[key]

        // Handle null/undefined (Always push to bottom/end regardless of direction)
        if (valA === null || valA === undefined) {
            if (valB === null || valB === undefined) return 0
            // valA is null, valB is not. We want A AFTER B.
            return 1
        }
        if (valB === null || valB === undefined) {
            // valB is null, valA is not. We want B AFTER A.
            return -1
        }

        // Handle numeric values
        if (typeof valA === 'number' && typeof valB === 'number') {
            return direction === 'asc' ? valA - valB : valB - valA
        }

        // Handle string comparison (case insensitive)
        if (typeof valA === 'string') valA = valA.toLowerCase()
        if (typeof valB === 'string') valB = valB.toLowerCase()

        if (valA < valB) return direction === 'asc' ? -1 : 1
        if (valA > valB) return direction === 'asc' ? 1 : -1
        return 0
    })

    const requestSort = (key: string) => {
        let direction: 'asc' | 'desc' = 'asc'
        if (sortConfig && sortConfig.key === key && sortConfig.direction === 'asc') {
            direction = 'desc'
        }
        setSortConfig({ key, direction })
    }

    const SortIcon = ({ columnKey }: { columnKey: string }) => {
        if (sortConfig?.key !== columnKey) return <ArrowUpDown size={14} className="ml-1 text-slate-300 opacity-0 group-hover:opacity-100 transition-opacity" />
        return sortConfig.direction === 'asc'
            ? <ArrowUp size={14} className="ml-1 text-indigo-500" />
            : <ArrowDown size={14} className="ml-1 text-indigo-500" />
    }

    return (
        <div className="p-8">
            <div className="flex justify-between items-center mb-6">
                <div>
                    <h1 className="text-2xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
                        {t('menu_catalog.title')}
                        <button
                            onClick={() => setShowInfoModal(true)}
                            className="p-1 text-slate-400 hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-full transition-all"
                            title={isEn ? 'User guide' : 'Guía de uso'}
                        >
                            <Info size={18} />
                        </button>
                    </h1>
                    <p className="text-slate-500">{t('menu_catalog.subtitle')}</p>
                </div>
                <div className="flex gap-4">
                    <button
                        onClick={handleSync}
                        disabled={syncing}
                        className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded shadow flex items-center gap-2 disabled:opacity-50"
                    >
                        {syncing ? t('menu_catalog.syncing_btn') : `🔄 ${t('menu_catalog.sync_btn')}`}
                    </button>
                </div>
            </div>

            {loadError && (
                <div className="mb-4 rounded-lg border border-rose-200 bg-rose-50 dark:border-rose-800 dark:bg-rose-950/40 px-4 py-3 text-sm text-rose-800 dark:text-rose-200 flex items-center justify-between gap-4">
                    <span>
                        ⚠️ {isEn ? 'Error loading menu catalog:' : 'Error al cargar el catálogo:'} {loadError}
                    </span>
                    <button
                        onClick={() => fetchLocalMenu()}
                        className="px-3 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold shrink-0"
                    >
                        {isEn ? 'Retry' : 'Reintentar'}
                    </button>
                </div>
            )}

            <div className="bg-white dark:bg-slate-800 rounded-lg shadow border border-slate-200 dark:border-slate-700 overflow-hidden">
                <div className="p-4 border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50">
                    <input
                        type="text"
                        placeholder={t('menu_catalog.search_placeholder') as string}
                        className="w-full max-w-md px-3 py-2 border rounded-md dark:bg-slate-800 dark:border-slate-700"
                        value={filter}
                        onChange={e => setFilter(e.target.value)}
                    />
                </div>

                <div className="overflow-x-auto max-h-[75vh] overflow-y-auto relative">
                    <table className="w-full text-left text-sm relative border-collapse">
                        <thead className="sticky top-0 z-20 bg-slate-100 dark:bg-slate-900 text-slate-600 dark:text-slate-400 uppercase text-xs font-semibold shadow-md ring-1 ring-slate-200 dark:ring-slate-700">
                            <tr>
                                <th
                                    className="px-4 py-3 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 group"
                                    onClick={() => requestSort('group_name')}
                                >
                                    <div className="flex items-center">{t('menu_catalog.columns.group')} <SortIcon columnKey="group_name" /></div>
                                </th>
                                <th
                                    className="px-4 py-3 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 group"
                                    onClick={() => requestSort('name')}
                                >
                                    <div className="flex items-center">{t('menu_catalog.columns.item')} <SortIcon columnKey="name" /></div>
                                </th>
                                <th
                                    className="px-4 py-3 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 group text-right"
                                    onClick={() => requestSort('price')}
                                >
                                    <div className="flex items-center justify-end">{t('menu_catalog.columns.price')} <SortIcon columnKey="price" /></div>
                                </th>
                                <th
                                    className="px-4 py-3 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 group text-right"
                                    onClick={() => requestSort('recipeCost')}
                                >
                                    <div className="flex items-center justify-end">{t('menu_catalog.columns.cost')} <SortIcon columnKey="recipeCost" /></div>
                                </th>
                                <th className="px-4 py-3 text-right">
                                    <div className="flex items-center justify-end">{t('menu_catalog.columns.packaging')}</div>
                                </th>
                                <th
                                    className="px-4 py-3 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 group text-right"
                                    onClick={() => requestSort('packagingPercent')}
                                >
                                    <div className="flex items-center justify-end">{t('menu_catalog.columns.packaging_percent')} <SortIcon columnKey="packagingPercent" /></div>
                                </th>
                                <th
                                    className="px-4 py-3 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 group text-right"
                                    onClick={() => requestSort('foodCostPercent')}
                                >
                                    <div className="flex items-center justify-end">{t('menu_catalog.columns.cost_percent')} <SortIcon columnKey="foodCostPercent" /></div>
                                </th>
                                <th
                                    className="px-4 py-3 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 group text-right"
                                    onClick={() => requestSort('marginPercent')}
                                >
                                    <div className="flex items-center justify-end">{t('menu_catalog.columns.margin_percent')} <SortIcon columnKey="marginPercent" /></div>
                                </th>
                                <th
                                    className="px-4 py-3 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 group text-right"
                                    onClick={() => requestSort('netProfit')}
                                >
                                    <div className="flex items-center justify-end">{t('menu_catalog.columns.profit')} <SortIcon columnKey="netProfit" /></div>
                                </th>
                                <th
                                    className="px-4 py-3 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 group text-center"
                                    onClick={() => requestSort('ingredientCount')}
                                >
                                    <div className="flex items-center justify-center">{t('menu_catalog.columns.inputs')} <SortIcon columnKey="ingredientCount" /></div>
                                </th>
                                <th
                                    className="px-4 py-3 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 group text-center"
                                    onClick={() => requestSort('hasRecipe')}
                                >
                                    <div className="flex items-center justify-center">{t('menu_catalog.columns.status')} <SortIcon columnKey="hasRecipe" /></div>
                                </th>
                                <th className="px-4 py-3 text-right">{t('menu_catalog.columns.action')}</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
                            {loading ? (
                                <tr><td colSpan={12} className="p-8 text-center text-slate-500">{t('menu_catalog.status.loading')}</td></tr>
                            ) : sortedItems.length === 0 ? (
                                <tr><td colSpan={12} className="p-8 text-center text-slate-500">{t('menu_catalog.status.empty')}</td></tr>
                            ) : (
                                sortedItems.map(item => (
                                    <tr key={item.guid} className="hover:bg-slate-50 dark:hover:bg-slate-750">
                                        <td className="px-4 py-3 text-slate-500 text-xs">{item.group_name}</td>
                                        <td className="px-4 py-3 font-medium text-slate-900 dark:text-slate-100 flex items-center gap-2">
                                            {item.name}
                                            {item.group_name?.startsWith('[Mod]') && (
                                                <span className="bg-purple-100 text-purple-700 text-[10px] px-1.5 py-0.5 rounded border border-purple-200 uppercase tracking-wide">
                                                    Mod
                                                </span>
                                            )}
                                        </td>
                                        <td className="px-4 py-3 text-right text-slate-600 font-medium">
                                            ${item.price != null && Number.isFinite(Number(item.price)) ? Number(item.price).toFixed(2) : '0.00'}
                                        </td>

                                        {/* Costo Receta */}
                                        <td className="px-4 py-3 text-right text-slate-500">
                                            {item.isNa ? (
                                                <span className="text-xs text-slate-400 italic">N/A</span>
                                            ) : item.recipeCost > 0 ? (
                                                `$${item.recipeCost.toFixed(2)}`
                                            ) : '-'}
                                        </td>

                                        {/* Costo COGS */}
                                        <td className="px-4 py-3 text-right text-slate-500 text-xs">
                                            {item.isNa ? (
                                                <span className="text-xs text-slate-400 italic">N/A</span>
                                            ) : (item.cogsDineIn > 0 || item.cogsTakeout > 0 || item.cogsDriveThru > 0 || item.cogsDelivery > 0) ? (
                                                <div className="flex flex-col items-end gap-1">
                                                    <div className="flex flex-wrap justify-end gap-1">
                                                        {item.cogsDineIn > 0 && <span className="bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 text-[10px] px-1.5 py-0.5 rounded shadow-sm border border-slate-200 dark:border-slate-700 font-mono" title="For Here">🏠 ${item.cogsDineIn.toFixed(2)}</span>}
                                                        {item.cogsTakeout > 0 && <span className="bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 text-[10px] px-1.5 py-0.5 rounded shadow-sm border border-slate-200 dark:border-slate-700 font-mono" title="To Go">🛍️ ${item.cogsTakeout.toFixed(2)}</span>}
                                                        {item.cogsDriveThru > 0 && <span className="bg-amber-50 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300 text-[10px] px-1.5 py-0.5 rounded shadow-sm border border-amber-200 dark:border-amber-800 font-mono" title="Drive Thru">🚗 ${item.cogsDriveThru.toFixed(2)}</span>}
                                                    </div>
                                                    <div>
                                                        {item.cogsDelivery > 0 && <span className="bg-indigo-50 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300 text-[10px] px-1.5 py-0.5 rounded shadow-sm border border-indigo-200 dark:border-indigo-800 font-mono font-bold" title="Uber/DD/Online">🛵 ${item.cogsDelivery.toFixed(2)}</span>}
                                                    </div>
                                                </div>
                                            ) : (
                                                <span className="text-slate-300">-</span>
                                            )}
                                        </td>

                                        {/* Empaque % */}
                                        <td className="px-4 py-3 text-right">
                                            {item.isNa ? (
                                                <span className="text-xs text-slate-400 italic">N/A</span>
                                            ) : item.packagingPercent !== null && item.packagingPercent > 0 ? (
                                                <span className="font-mono text-xs font-semibold text-sky-600 dark:text-sky-400">
                                                    {item.packagingPercent.toFixed(1)}%
                                                </span>
                                            ) : '-'}
                                        </td>

                                        {/* Food Cost % (Pure Food) */}
                                        <td className="px-4 py-3 text-right">
                                            {item.isNa ? (
                                                <span className="text-xs text-slate-400 italic">N/A</span>
                                            ) : item.recipeCost > 0 && item.price > 0 && item.foodCostPercent !== null ? (
                                                <span className={`font-mono text-xs font-bold ${
                                                    getFoodCostStatus(item.foodCostPercent) === 'critical'
                                                        ? 'text-rose-600 dark:text-rose-400'
                                                        : getFoodCostStatus(item.foodCostPercent) === 'warning'
                                                            ? 'text-amber-500 dark:text-amber-400'
                                                            : 'text-emerald-600 dark:text-emerald-400'
                                                }`}>
                                                    {item.foodCostPercent.toFixed(1)}%
                                                </span>
                                            ) : '-'}
                                        </td>

                                        {/* Utilidad % (Margen) */}
                                        <td className="px-4 py-3 text-right">
                                            {item.isNa ? (
                                                <span className="text-xs text-slate-400 italic">N/A</span>
                                            ) : (item.recipeCost > 0 || item.packagingCost > 0) && item.price > 0 && item.marginPercent !== null ? (
                                                <span className={`font-bold text-xs ${item.marginPercent < 65 ? 'text-rose-600 dark:text-rose-400' : item.marginPercent < 68 ? 'text-amber-500 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                                                    {item.marginPercent.toFixed(1)}%
                                                </span>
                                            ) : '-'}
                                        </td>

                                        {/* Utilidad ($) */}
                                        <td className="px-4 py-3 text-right">
                                            {item.isNa ? (
                                                <span className="text-xs text-slate-400 italic">N/A</span>
                                            ) : (item.recipeCost > 0 || item.packagingCost > 0) && item.price > 0 && item.netProfit !== null ? (
                                                <span className={`font-mono font-bold ${item.netProfit < 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                                                    ${item.netProfit.toFixed(2)}
                                                </span>
                                            ) : '-'}
                                        </td>

                                        <td className="px-4 py-3 text-center text-slate-500">
                                            {item.isNa ? (
                                                <span className="text-xs text-slate-400 italic">N/A</span>
                                            ) : item.ingredientCount > 0 ? (
                                                <span className="font-semibold text-slate-700 dark:text-slate-300">{item.ingredientCount}</span>
                                            ) : (
                                                <span className="text-slate-300">-</span>
                                            )}
                                        </td>
                                        <td className="px-4 py-3">
                                            {item.isNa ? (
                                                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-slate-100 text-slate-600 border border-slate-200">
                                                    N/A
                                                </span>
                                            ) : item.hasRecipe ? (
                                                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-emerald-100 text-emerald-800 border border-emerald-200">
                                                    ✅
                                                </span>
                                            ) : (
                                                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-slate-100 text-slate-500">
                                                    -
                                                </span>
                                            )}
                                        </td>
                                        <td className="px-4 py-3 text-right">
                                            <button
                                                onClick={() => setSelectedItem(item)}
                                                className="text-indigo-600 hover:text-indigo-900 font-semibold text-xs border border-indigo-200 hover:border-indigo-400 bg-indigo-50 hover:bg-indigo-100 px-3 py-1 rounded transition-colors"
                                            >
                                                {t('menu_catalog.edit_recipe')}
                                            </button>
                                        </td>
                                    </tr>
                                ))
                            )}
                        </tbody>
                    </table>
                </div>
                <div className="p-2 text-xs text-center text-slate-400 border-t border-slate-200 dark:border-slate-700">
                    {(t('menu_catalog.footer_stats') as string).replace('{n}', sortedItems.length.toString())}
                </div>
            </div>


            <RecipeModal
                isOpen={!!selectedItem}
                onClose={() => setSelectedItem(null)}
                item={selectedItem}
                onSaveSuccess={() => {
                    fetchLocalMenu(true) // Silent refresh!
                    // alert remove
                }}
            />

            {/* ============ INFORMATION MODAL (i) ============ */}
            {showInfoModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm overflow-y-auto">
                    <div className="relative bg-white rounded-2xl max-w-3xl w-full max-h-[85vh] overflow-y-auto shadow-2xl border border-slate-100 flex flex-col">
                        {/* Header */}
                        <div className="sticky top-0 bg-white px-6 py-4 border-b border-slate-200 flex items-center justify-between z-10">
                            <div className="flex items-center gap-2">
                                <span className="text-xl">ℹ️</span>
                                <h3 className="text-lg font-black text-slate-800 uppercase tracking-wider font-sans">
                                    {isEn ? 'Recipes & Costs Guide (Toast Menu)' : 'Guía de Recetas y Costos (Menú Toast)'}
                                </h3>
                            </div>
                            <button
                                onClick={() => setShowInfoModal(false)}
                                className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-all"
                            >
                                <X size={20} />
                            </button>
                        </div>

                        {/* Content */}
                        <div className="p-6 space-y-6 text-sm text-slate-600 leading-relaxed font-sans max-h-[60vh] overflow-y-auto">
                            {/* INTRODUCCION */}
                            <div className="bg-indigo-50/50 border border-indigo-100 p-4 rounded-xl">
                                <h4 className="font-bold text-indigo-900 text-sm flex items-center gap-1.5 mb-1.5">
                                    {isEn ? '🍳 What is this module for?' : '🍳 ¿Para qué sirve este Módulo?'}
                                </h4>
                                <p className="text-indigo-900/80">
                                    {isEn ? (
                                        <>
                                            Here you manage the <strong>Recipes</strong> for every product sold across our restaurants. Link each Toast POS menu item with your <strong>Warehouse / Inventory Supplies</strong> (real ingredients and packaging) to accurately and automatically calculate <strong>Food Cost</strong>, packaging cost across all 4 service channels, and real profit margins.
                                        </>
                                    ) : (
                                        <>
                                            En esta pantalla administras las <strong>Recetas</strong> de cada producto que vendes en los restaurantes. Sirve para relacionar los platillos del menú (Toast POS) con tus <strong>Insumos de Bodega</strong> (ingredientes reales y empaques) y así calcular de manera precisa y automática el <strong>Food Cost (Costo de Comida)</strong>, el empaque por canal y el margen real de ganancias.
                                        </>
                                    )}
                                </p>
                            </div>

                            {/* PASO A PASO */}
                            <div>
                                <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                    {isEn ? '🚀 How to configure a Recipe (Step by Step)' : '🚀 ¿Cómo configurar una Receta? (Paso a Paso)'}
                                </h4>
                                {isEn ? (
                                    <ol className="list-decimal pl-5 space-y-1.5">
                                        <li><strong>Sync with POS:</strong> If you added a new Toast POS item or changed a selling price, click <strong>Sync Now</strong> to refresh the catalog.</li>
                                        <li><strong>Select a Product:</strong> Search by item name or filter by group (tacos, drinks, combos, etc.).</li>
                                        <li><strong>Edit Recipe:</strong> Click <strong>&quot;Edit Recipe&quot;</strong> on the right side of the item to open the recipe editor.</li>
                                        <li><strong>Add Supplies:</strong> Pick each ingredient or packaging item from your warehouse/inventory list (e.g. carne asada, onion, tortilla, containers).</li>
                                        <li><strong>Enter Quantities:</strong> Define the exact quantity required per serving using the supply unit of measure (e.g. 0.20 lb meat, 1 tortilla, etc.).</li>
                                        <li><strong>Classify Ingredient Type (Food vs. 4-Channel COGS):</strong>
                                            <ul className="list-disc pl-5 mt-1 space-y-1 text-slate-500">
                                                <li><strong>Food:</strong> Edible ingredients counted directly toward Food Cost.</li>
                                                <li><strong>Dine-In / Takeout / Drive-Thru / Delivery (Packaging COGS):</strong> Plates, napkins, containers, cups, or bags per service channel. Separating all four channels gives you accurate packaging cost and profitability for each service type.</li>
                                            </ul>
                                        </li>
                                        <li><strong>Save Changes:</strong> Saving updates unit costs, packaging per channel, and margins immediately.</li>
                                    </ol>
                                ) : (
                                    <ol className="list-decimal pl-5 space-y-1.5">
                                        <li><strong>Sincroniza con el POS:</strong> Si acabas de agregar un platillo nuevo en Toast POS o cambió un precio de venta, presiona <strong>Sincronizar Ahora</strong> para actualizar la lista.</li>
                                        <li><strong>Selecciona un Producto:</strong> Busca el platillo usando la barra de búsqueda o filtra por grupo (tacos, bebidas, combos, etc.).</li>
                                        <li><strong>Edita la Receta:</strong> Haz clic en el botón <strong>&quot;Editar Receta&quot;</strong> a la derecha del producto. Se abrirá la ventana de composición.</li>
                                        <li><strong>Agrega Insumos:</strong> Selecciona de la lista de tus insumos de bodega el ingrediente o empaque correspondiente (ej. carne asada, cebolla, tortilla, contenedores, etc.).</li>
                                        <li><strong>Ingresa las Cantidades:</strong> Define la cantidad exacta necesaria para preparar una porción del producto, utilizando la unidad de medida del insumo (ej. 0.20 libras de carne, 1 unidad de tortilla, etc.).</li>
                                        <li><strong>Clasifica el Tipo de Ingrediente (Comida vs. COGS de 4 Canales):</strong>
                                            <ul className="list-disc pl-5 mt-1 space-y-1 text-slate-500">
                                                <li><strong>Alimento (Food):</strong> Ingredientes comestibles que entran directamente en el cálculo de Food Cost de comida.</li>
                                                <li><strong>Dine-In / Takeout / Drive-Thru / Delivery (Empaques):</strong> Platones, servilletas, contenedores, vasos o bolsas específicas por canal de servicio. Al separarlo en los cuatro canales, el sistema calcula el costo real y rentabilidad según el tipo de servicio.</li>
                                            </ul>
                                        </li>
                                        <li><strong>Guarda Cambios:</strong> Al presionar guardar, el costo unitario de cada ingrediente se sumará y verás actualizados los costos y márgenes de ganancia al instante.</li>
                                    </ol>
                                )}
                            </div>

                            {/* SIGNIFICA CADA COSA */}
                            <div>
                                <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                    {isEn ? '📋 What does each table column mean?' : '📋 ¿Qué significa cada columna de la Tabla?'}
                                </h4>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                                    <div className="border border-slate-100 p-3 rounded-lg">
                                        <span className="font-bold text-slate-800 block mb-0.5">{isEn ? 'Price' : 'Precio'}</span>
                                        {isEn
                                            ? 'Current customer selling price synced from Toast POS.'
                                            : 'El precio de venta actual al cliente cargado desde Toast POS.'}
                                    </div>
                                    <div className="border border-slate-100 p-3 rounded-lg">
                                        <span className="font-bold text-indigo-600 block mb-0.5">{isEn ? 'Cost' : 'Costo'}</span>
                                        {isEn
                                            ? 'Food preparation cost (sum of edible ingredients based on current vendor purchase prices).'
                                            : 'El costo de preparación del platillo (la suma del costo de los insumos de comida según los precios de compra vigentes a proveedores).'}
                                    </div>
                                    <div className="border border-slate-100 p-3 rounded-lg">
                                        <span className="font-bold text-slate-700 block mb-0.5">{isEn ? 'Packaging' : 'Empaques'}</span>
                                        {isEn
                                            ? 'Packaging cost across all four service channels: Dine-In (For Here), Takeout (To Go), Drive-Thru, and Delivery (Uber/DD).'
                                            : 'El costo de empaques para los cuatro canales: comedor (For Here), para llevar (To Go), Drive-Thru y Delivery (Uber/DD).'}
                                    </div>
                                    <div className="border border-slate-100 p-3 rounded-lg bg-red-50/20">
                                        <span className="font-bold text-red-600 block mb-0.5">{isEn ? 'Cost % (Food Cost %)' : 'Costo % (Food Cost %)'}</span>
                                        {isEn
                                            ? 'Food cost as a percentage of selling price. If an item sells for $10 and food costs $3, Food Cost is 30%.'
                                            : 'El porcentaje de costo de comida contra el precio de venta. Si el platillo se vende en $10 y cuesta hacerlo $3, tu costo es 30%.'}
                                    </div>
                                    <div className="border border-slate-100 p-3 rounded-lg bg-emerald-50/20">
                                        <span className="font-bold text-emerald-600 block mb-0.5">{isEn ? 'Margin % & Profit ($)' : 'Utilidad % y Utilidad ($)'}</span>
                                        {isEn
                                            ? 'Net profit margin in both percentage and USD per dish sold (accounting for food + highest-cost packaging channel).'
                                            : 'El margen de utilidad neto de tu ganancia tanto en porcentaje como en dólares físicos por plato vendido (considerando comida + canal de empaque más alto).'}
                                    </div>
                                    <div className="border border-slate-100 p-3 rounded-lg">
                                        <span className="font-bold text-slate-800 block mb-0.5">{isEn ? 'Ingredients' : 'Insumos'}</span>
                                        {isEn
                                            ? 'Total food ingredients in the recipe. A green checkmark ✅ means the recipe is configured.'
                                            : 'El conteo total de ingredientes que contiene la receta. Si tiene un check verde ✅, la receta está lista.'}
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* Footer */}
                        <div className="bg-slate-50 px-6 py-4 border-t border-slate-200 flex justify-end">
                            <button
                                onClick={() => setShowInfoModal(false)}
                                className="bg-indigo-600 hover:bg-indigo-700 text-white font-bold px-5 py-2.5 rounded-xl shadow-sm transition-all"
                            >
                                {isEn ? 'Got it' : 'Entendido'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
