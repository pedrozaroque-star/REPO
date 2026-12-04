/**
 * @module app/inventory/menu/page
 * @description Catálogo de productos del menú de Toast POS y gestión de recetas con cálculo de Food Cost,
 *   empaque por 4 canales (Comer Aquí, Para Llevar, Drive Thru, Delivery) y utilidad teórica por platillo.
 *
 * @businessRules
 * - Consume `GET /api/inventory/menu-catalog` (autenticado + RBAC estricto + paginación determinista),
 *   eliminando consultas directas de navegador a PostgREST y fallos silenciosos al expirar JWT.
 * - `foodCost` suma solo `'food' | 'raw' | 'cooked'` (incluyendo deducciones negativas en modificadores);
 *   `worstCogs = Math.max(dine_in, takeout, drive_thru, delivery)` con fallback `Drive-Thru -> Takeout`
 *   cuando no existe fila explícita `cogs_drive_thru`.
 * - `marginPercent` y `netProfit` se calculan únicamente cuando `price > 0 && foodCost > 0 && !recipe_na`
 *   (evita reportar utilidades falsas ~92% en verde para ítems solo-empaque como `Gallon Agua`).
 * - Party Trays (`!is_modifier && !recipe_na && isPartyTrayMenuItem`) calculan su receta virtual completa
 *   con `buildPartyTrayVirtualIngredients` (kit completo en los 4 canales, alineado con `costs.ts` y `costs/route.ts`)
 *   y muestran badge explícito `Virtual / Auto`.
 * - Semáforo Food Cost % (`getFoodCostStatus` sobre valor redondeado a 1 decimal): `<=32%` verde, `<=35%` ámbar, `>35%` rojo.
 * - Roles autorizados: `admin`, `supervisor`, `regional_manager`, `manager`, `gerente`, `general_manager`.
 *
 * @dataFlow
 *   `GET /api/inventory/menu-catalog` -> `calculateIngredientCost` + `buildPartyTrayVirtualIngredients` ->
 *   KPIs + filtros + tabla ordenable -> `RecipeModal` (`POST /api/inventory/recipes`) -> silent refresh.
 *   Botón "Sincronizar Ahora" -> `GET /api/cron/sync-menu` (Bearer token + timeout) -> `await fetchLocalMenu(true)`.
 *
 * @notes
 * - [2026-11-30] Auditoría integral: migración a `/api/inventory/menu-catalog`, 100% i18n en `lib/i18n.tsx`,
 *   KPIs + filtros rápidos + selector de grupo + ordenamiento por Empaques, búsqueda insensible a acentos/SKU,
 *   `formatSignedUSD`, estado diferenciado `Solo Empaque` / `Virtual / Auto` / `Insumo $0`, Dark Mode completo y A11y.
 */

'use client'

import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { RecipeModal, RecipeModalItem } from './components/RecipeModal'
import { ArrowUpDown, ArrowUp, ArrowDown, Info, X, Search, RefreshCw, AlertTriangle } from 'lucide-react'
import { calculateIngredientCost } from '@/lib/inventory/recipe-calculations'
import { buildPartyTrayVirtualIngredients, isPartyTrayMenuItem } from '@/lib/inventory/party-tray-guidelines'
import { ACTIVE_PROTEIN_LIST, getDynamicMeatModifierSpec } from '@/lib/inventory/meat-allocation'
import { getProteinScoopSpec } from '@/lib/inventory/scoop-weights'
import { formatSignedUSD, getFoodCostStatus } from '@/lib/inventory/food-cost-sales-resolver'
import { getValidBrowserTegToken } from '@/lib/supabase'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'

type StatusFilter = 'all' | 'configured' | 'pending' | 'high_fc' | 'products_only' | 'modifiers_only' | 'na_only'

interface ProcessedMenuItem {
    guid: string
    name: string
    sku: string | null
    group_name: string
    price: number
    active: boolean
    is_modifier: boolean
    recipe_na: boolean
    isPartyTray: boolean
    isDynamicMeatMod: boolean
    dynamicPortionOz: number | null
    dynamicPortionRangeLabel: string | null
    dynamicMinCost: number | null
    dynamicMaxCost: number | null
    dynamicMinFcPct: number | null
    dynamicMaxFcPct: number | null
    dynamicMinMarginPct: number | null
    dynamicMaxMarginPct: number | null
    dynamicMinProfit: number | null
    dynamicMaxProfit: number | null
    dynamicTooltip: string | null
    hasRecipe: boolean
    isCogsOnly: boolean
    statusRank: number
    ingredientCount: number | null
    cogsCount: number
    missingPriceCount: number
    recipeCost: number | null
    packagingCost: number | null
    cogsDineIn: number
    cogsTakeout: number
    cogsDriveThru: number
    cogsDelivery: number
    packagingPercent: number | null
    foodCostPercent: number | null
    marginPercent: number | null
    netProfit: number | null
}

function stripDiacritics(val?: string | null): string {
    return String(val || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
}

function getAuthHeaders(): HeadersInit {
    const token = getValidBrowserTegToken()
    return token ? { Authorization: `Bearer ${token}` } : {}
}

function SortIcon({
    column,
    sortConfig,
}: {
    column: string
    sortConfig: { key: string; direction: 'asc' | 'desc' }
}) {
    if (sortConfig.key !== column) {
        return <ArrowUpDown size={14} className="ml-1 text-slate-400 opacity-50 inline shrink-0" />
    }
    return sortConfig.direction === 'asc' ? (
        <ArrowUp size={14} className="ml-1 text-blue-600 dark:text-blue-400 inline shrink-0" />
    ) : (
        <ArrowDown size={14} className="ml-1 text-blue-600 dark:text-blue-400 inline shrink-0" />
    )
}

export default function MenuCatalogPage() {
    const { t } = useLanguage()
    const [items, setItems] = useState<ProcessedMenuItem[]>([])
    const [loading, setLoading] = useState(true)
    const [loadErrorKey, setLoadErrorKey] = useState<'load_error' | 'auth_error' | null>(null)
    const [loadErrorDetail, setLoadErrorDetail] = useState<string | null>(null)
    const [truncatedWarning, setTruncatedWarning] = useState(false)
    const [syncing, setSyncing] = useState(false)
    const [syncFeedback, setSyncFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
    const [filter, setFilter] = useState('')
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
    const [groupFilter, setGroupFilter] = useState<string>('ALL')
    const [selectedItem, setSelectedItem] = useState<RecipeModalItem | null>(null)
    const [showInfoModal, setShowInfoModal] = useState(false)
    const [sortConfig, setSortConfig] = useState<{ key: string; direction: 'asc' | 'desc' }>({
        key: 'group_name',
        direction: 'asc',
    })

    const fetchSeqRef = useRef(0)
    const abortRef = useRef<AbortController | null>(null)

    const tr = useCallback(
        (key: string, vars?: Record<string, string | number>): string => {
            let text = String(t(key) || key)
            if (vars) {
                for (const [k, v] of Object.entries(vars)) {
                    text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v))
                }
            }
            return text
        },
        [t]
    )

    const fetchLocalMenu = useCallback(async (silent = false) => {
        abortRef.current?.abort()
        const controller = new AbortController()
        abortRef.current = controller
        const seq = ++fetchSeqRef.current

        if (!silent) setLoading(true)
        setLoadErrorKey(null)
        setLoadErrorDetail(null)

        try {
            const timeoutSignal = AbortSignal.timeout(25_000)
            const combinedSignal =
                typeof (AbortSignal as any).any === 'function'
                    ? (AbortSignal as any).any([controller.signal, timeoutSignal])
                    : controller.signal

            const res = await fetch('/api/inventory/menu-catalog', {
                cache: 'no-store',
                headers: getAuthHeaders(),
                signal: combinedSignal,
            })

            if (seq !== fetchSeqRef.current) return

            if (res.status === 401 || res.status === 403) {
                setLoadErrorKey('auth_error')
                setLoadErrorDetail(`HTTP ${res.status}`)
                return
            }

            if (!res.ok) {
                const errJson = await res.json().catch(() => ({}))
                throw new Error(errJson?.error || `HTTP ${res.status}`)
            }

            const payload = await res.json()
            if (seq !== fetchSeqRef.current) return

            const menuItems: any[] = Array.isArray(payload.menuItems) ? payload.menuItems : []
            const recipes: any[] = Array.isArray(payload.recipes) ? payload.recipes : []
            const invItems: any[] = Array.isArray(payload.inventoryItems) ? payload.inventoryItems : []
            setTruncatedWarning(Boolean(payload.truncated))

            const invMap = new Map<string, any>(invItems.map((i: any) => [i.id, i]))

            const recipeCosts: Record<string, number> = {}
            const cogsDineIn: Record<string, number> = {}
            const cogsTakeout: Record<string, number> = {}
            const cogsDriveThru: Record<string, number> = {}
            const cogsDelivery: Record<string, number> = {}
            const hasExplicitDt: Record<string, boolean> = {}
            const ingredientCounts: Record<string, number> = {}
            const cogsCounts: Record<string, number> = {}
            const missingPricesByGuid: Record<string, number> = {}

            for (const r of recipes) {
                const inv = invMap.get(r.inventory_item_id)
                if (!inv) continue

                const guid = r.toast_menu_item_guid
                const rType = String(r.type || 'food').trim().toLowerCase() || 'food'
                const isPkg = rType.startsWith('cogs_')
                const rawLineCost = calculateIngredientCost(r.quantity, r.unit, inv, rType)
                const safeLineCost = Number.isFinite(rawLineCost)
                    ? isPkg && rawLineCost < 0
                        ? 0
                        : rawLineCost
                    : 0

                if (Number(inv.purchase_unit_cost || 0) <= 0) {
                    missingPricesByGuid[guid] = (missingPricesByGuid[guid] || 0) + 1
                }

                if (rType === 'food' || rType === 'raw' || rType === 'cooked') {
                    recipeCosts[guid] = (recipeCosts[guid] || 0) + safeLineCost
                    ingredientCounts[guid] = (ingredientCounts[guid] || 0) + 1
                } else if (rType === 'cogs_dine_in') {
                    cogsDineIn[guid] = (cogsDineIn[guid] || 0) + safeLineCost
                    cogsCounts[guid] = (cogsCounts[guid] || 0) + 1
                } else if (rType === 'cogs_takeout') {
                    cogsTakeout[guid] = (cogsTakeout[guid] || 0) + safeLineCost
                    cogsCounts[guid] = (cogsCounts[guid] || 0) + 1
                } else if (rType === 'cogs_drive_thru') {
                    cogsDriveThru[guid] = (cogsDriveThru[guid] || 0) + safeLineCost
                    cogsCounts[guid] = (cogsCounts[guid] || 0) + 1
                    hasExplicitDt[guid] = true
                } else if (rType === 'cogs_delivery') {
                    cogsDelivery[guid] = (cogsDelivery[guid] || 0) + safeLineCost
                    cogsCounts[guid] = (cogsCounts[guid] || 0) + 1
                }
            }

            const sortedMenu = [...menuItems].sort((a: any, b: any) => {
                const groupCompare = (a.group_name || '').localeCompare(b.group_name || '', undefined, { sensitivity: 'base' })
                if (groupCompare !== 0) return groupCompare
                return (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' })
            })

            const processed: ProcessedMenuItem[] = sortedMenu.map((i: any) => {
                const isNa = Boolean(i.recipe_na)
                const isMod = Boolean(i.is_modifier)
                const price = Number(i.price || 0)
                const safePrice = Number.isFinite(price) && price > 0 ? price : 0
                const isPartyTray = !isNa && !isMod && isPartyTrayMenuItem(i.name, i.guid)

                let cost = isNa ? 0 : (recipeCosts[i.guid] || 0)
                let ingCount = isNa ? 0 : (ingredientCounts[i.guid] || 0)
                let itemCogsCount = isNa ? 0 : (cogsCounts[i.guid] || 0)
                let itemMissingPrices = isNa ? 0 : (missingPricesByGuid[i.guid] || 0)
                let itemCogsDineIn = isNa ? 0 : (cogsDineIn[i.guid] || 0)
                let itemCogsTakeout = isNa ? 0 : (cogsTakeout[i.guid] || 0)
                let itemCogsDriveThru = isNa
                    ? 0
                    : hasExplicitDt[i.guid]
                        ? (cogsDriveThru[i.guid] || 0)
                        : (cogsTakeout[i.guid] || 0)
                let itemCogsDelivery = isNa ? 0 : (cogsDelivery[i.guid] || 0)

                if (isPartyTray) {
                    const groupLower = String(i.group_name || '').toLowerCase()
                    const isDeliveryChannel = /3rd\s*party|delivery|uber|door|grub/.test(groupLower)
                    const virtualParty = buildPartyTrayVirtualIngredients({
                        itemName: String(i.name || ''),
                        unitPrice: safePrice,
                        toastGuid: i.guid,
                        isDeliveryChannel,
                        inventoryItems: invItems,
                    })
                    let vFood = 0
                    let vTakeout = 0
                    let vFoodCount = 0
                    let vCogsCount = 0
                    let vMissing = 0
                    for (const vIng of virtualParty.ingredients) {
                        const inv = invMap.get(vIng.inventory_item_id)
                        if (!inv) continue
                        if (Number(inv.purchase_unit_cost || 0) <= 0) vMissing++
                        const vLine = calculateIngredientCost(vIng.quantity, vIng.unit, inv, vIng.type)
                        const safeVLine = Number.isFinite(vLine) && vLine >= 0 ? vLine : 0
                        if (vIng.type.startsWith('cogs_')) {
                            vTakeout += safeVLine
                            vCogsCount++
                        } else {
                            vFood += safeVLine
                            vFoodCount++
                        }
                    }
                    cost = vFood
                    ingCount = vFoodCount
                    itemCogsCount = vCogsCount
                    itemMissingPrices = vMissing
                    // Paridad exacta con `costs.ts` y `costs/route.ts`: Party Trays llevan su kit completo en los 4 canales
                    itemCogsDineIn = vTakeout
                    itemCogsTakeout = vTakeout
                    itemCogsDriveThru = vTakeout
                    itemCogsDelivery = vTakeout
                }

                const dynamicMeatSpec =
                    !isNa && ingCount === 0 && itemCogsCount === 0
                        ? getDynamicMeatModifierSpec(i.name, i.group_name, i.guid, isMod)
                        : null
                const isDynamicMeatMod = Boolean(dynamicMeatSpec)

                let dynamicMinCost: number | null = null
                let dynamicMaxCost: number | null = null
                let dynamicMinFcPct: number | null = null
                let dynamicMaxFcPct: number | null = null
                let dynamicMinMarginPct: number | null = null
                let dynamicMaxMarginPct: number | null = null
                let dynamicMinProfit: number | null = null
                let dynamicMaxProfit: number | null = null
                let dynamicTooltip: string | null = null
                let dynamicPortionRangeLabel: string | null = null

                if (dynamicMeatSpec) {
                    const meatCosts: Array<{ label: string; cost: number; portionOz: number }> = []
                    const allProteinOzs: number[] = []
                    for (const protein of ACTIVE_PROTEIN_LIST) {
                        const pDynSpec = getDynamicMeatModifierSpec(i.name, i.group_name, i.guid, isMod, protein.key)
                        const scoopSpec = getProteinScoopSpec(protein.key)
                        const portionOz = pDynSpec ? pDynSpec.portionOz : scoopSpec.tacoOz
                        allProteinOzs.push(portionOz)
                        const pInv = invMap.get(protein.id)
                        if (!pInv) continue
                        const c = calculateIngredientCost(portionOz, 'oz', pInv, 'cooked')
                        if (Number.isFinite(c) && c > 0) {
                            meatCosts.push({ label: protein.label, cost: c, portionOz })
                        }
                    }
                    if (allProteinOzs.length > 0) {
                        const minOz = Math.min(...allProteinOzs)
                        const maxOz = Math.max(...allProteinOzs)
                        dynamicPortionRangeLabel =
                            Math.abs(maxOz - minOz) < 0.05
                                ? `+${minOz.toFixed(1)} oz`
                                : `+${minOz.toFixed(1)}–${maxOz.toFixed(1)} oz`
                    }
                    if (meatCosts.length > 0) {
                        meatCosts.sort((a, b) => a.cost - b.cost)
                        dynamicMinCost = meatCosts[0].cost
                        dynamicMaxCost = meatCosts[meatCosts.length - 1].cost
                        dynamicTooltip = meatCosts
                            .map((m) => {
                                const fc = safePrice > 0 ? ` (${((m.cost / safePrice) * 100).toFixed(1)}%)` : ''
                                return `${m.label} (${m.portionOz.toFixed(1)} oz): $${m.cost.toFixed(2)}${fc}`
                            })
                            .join(' | ')
                        if (safePrice > 0) {
                            dynamicMinFcPct = (dynamicMinCost / safePrice) * 100
                            dynamicMaxFcPct = (dynamicMaxCost / safePrice) * 100
                            dynamicMinProfit = safePrice - dynamicMaxCost
                            dynamicMaxProfit = safePrice - dynamicMinCost
                            dynamicMinMarginPct = (dynamicMinProfit / safePrice) * 100
                            dynamicMaxMarginPct = (dynamicMaxProfit / safePrice) * 100
                        }
                    }
                }

                const worstCogs = Math.max(itemCogsDineIn, itemCogsTakeout, itemCogsDriveThru, itemCogsDelivery)
                const totalWorstCost = cost + worstCogs
                const hasFoodRecipe = !isNa && ingCount > 0
                const isCogsOnly = !isNa && ingCount === 0 && itemCogsCount > 0
                const hasRecipe = hasFoodRecipe || isCogsOnly || isDynamicMeatMod

                // Orden de estado limpio sin mezclar ✅ con N/A: 4=Comida, 3=Dinámico (Según Carne), 2=Solo Empaque, 1=N/A, 0=Pendiente
                const statusRank = hasFoodRecipe ? 4 : isDynamicMeatMod ? 3 : isCogsOnly ? 2 : isNa ? 1 : 0

                const fcPercent = safePrice > 0 && hasFoodRecipe && cost > 0 ? (cost / safePrice) * 100 : null
                const pkgPercent = safePrice > 0 && !isNa && worstCogs > 0 ? (worstCogs / safePrice) * 100 : null
                // Nunca calcular utilidad falsa (92% verde) si el platillo NO tiene receta de comida (ej. Gallon Agua)
                const margin = safePrice > 0 && hasFoodRecipe && cost > 0 ? ((safePrice - totalWorstCost) / safePrice) * 100 : null
                const netProfit = safePrice > 0 && hasFoodRecipe && cost > 0 ? (safePrice - totalWorstCost) : null

                return {
                    guid: String(i.guid),
                    name: String(i.name || ''),
                    sku: i.sku ? String(i.sku) : null,
                    group_name: String(i.group_name || ''),
                    price: safePrice,
                    active: i.active !== false,
                    is_modifier: isMod,
                    recipe_na: isNa,
                    isPartyTray,
                    isDynamicMeatMod,
                    dynamicPortionOz: dynamicMeatSpec ? dynamicMeatSpec.portionOz : null,
                    dynamicPortionRangeLabel,
                    dynamicMinCost,
                    dynamicMaxCost,
                    dynamicMinFcPct,
                    dynamicMaxFcPct,
                    dynamicMinMarginPct,
                    dynamicMaxMarginPct,
                    dynamicMinProfit,
                    dynamicMaxProfit,
                    dynamicTooltip,
                    hasRecipe,
                    isCogsOnly,
                    statusRank,
                    ingredientCount: isNa || !hasRecipe ? null : (hasFoodRecipe ? ingCount : itemCogsCount),
                    cogsCount: itemCogsCount,
                    missingPriceCount: itemMissingPrices,
                    recipeCost: hasFoodRecipe ? cost : null,
                    packagingCost: !isNa && worstCogs > 0 ? worstCogs : null,
                    cogsDineIn: itemCogsDineIn,
                    cogsTakeout: itemCogsTakeout,
                    cogsDriveThru: itemCogsDriveThru,
                    cogsDelivery: itemCogsDelivery,
                    packagingPercent: pkgPercent,
                    foodCostPercent: fcPercent,
                    marginPercent: margin,
                    netProfit,
                }
            })

            setItems(processed)
        } catch (err: any) {
            if (controller.signal.aborted || seq !== fetchSeqRef.current) return
            console.error('[MenuCatalog] Error fetching menu catalog:', err)
            setLoadErrorKey('load_error')
            setLoadErrorDetail(err?.message || 'Unknown error')
        } finally {
            if (seq === fetchSeqRef.current) {
                setLoading(false)
            }
        }
    }, [])

    useEffect(() => {
        fetchLocalMenu()
        return () => {
            abortRef.current?.abort()
        }
    }, [fetchLocalMenu])

    // Cerrar Info Modal con Escape
    useEffect(() => {
        if (!showInfoModal) return
        const prevOverflow = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setShowInfoModal(false)
        }
        window.addEventListener('keydown', handleKeyDown)
        return () => {
            document.body.style.overflow = prevOverflow
            window.removeEventListener('keydown', handleKeyDown)
        }
    }, [showInfoModal])

    const handleSync = async () => {
        setSyncing(true)
        setSyncFeedback(null)
        try {
            const res = await fetch('/api/cron/sync-menu', {
                cache: 'no-store',
                headers: getAuthHeaders(),
                signal: AbortSignal.timeout(55_000),
            })

            if (res.status === 401) {
                setSyncFeedback({ kind: 'error', text: tr('menu_catalog.sync.unauthorized') })
                return
            }
            if (res.status === 403) {
                setSyncFeedback({ kind: 'error', text: tr('menu_catalog.sync.forbidden') })
                return
            }

            const data = await res.json().catch(() => ({}))
            if (!res.ok) {
                throw new Error(data?.error || `HTTP ${res.status}`)
            }

            setSyncFeedback({
                kind: 'success',
                text: tr('menu_catalog.sync.success', { n: data.count ?? 0 }),
            })
            await fetchLocalMenu(true)
        } catch (e: any) {
            setSyncFeedback({
                kind: 'error',
                text: tr('menu_catalog.sync.error', { msg: e?.message || 'Unknown error' }),
            })
        } finally {
            setSyncing(false)
        }
    }

    const groupOptions = useMemo(() => {
        const set = new Set<string>()
        for (const i of items) {
            if (i.group_name) set.add(i.group_name)
        }
        return Array.from(set).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
    }, [items])

    const kpiStats = useMemo(() => {
        const total = items.length
        const na = items.filter((i) => i.recipe_na).length
        const configured = items.filter((i) => !i.recipe_na && i.hasRecipe).length
        const pending = items.filter((i) => !i.recipe_na && !i.hasRecipe).length
        const highFc = items.filter(
            (i) => i.foodCostPercent !== null && getFoodCostStatus(Number(i.foodCostPercent.toFixed(1))) === 'critical'
        ).length
        const activeTarget = total - na
        const configuredPct = activeTarget > 0 ? Math.round((configured / activeTarget) * 100) : 0
        return { total, na, configured, pending, highFc, configuredPct }
    }, [items])

    const filteredItems = useMemo(() => {
        const qNorm = stripDiacritics(filter.trim())
        return items.filter((i) => {
            if (groupFilter !== 'ALL' && i.group_name !== groupFilter) return false

            if (statusFilter === 'configured' && (i.recipe_na || !i.hasRecipe)) return false
            if (statusFilter === 'pending' && (i.recipe_na || i.hasRecipe)) return false
            if (statusFilter === 'na_only' && !i.recipe_na) return false
            if (statusFilter === 'products_only' && i.is_modifier) return false
            if (statusFilter === 'modifiers_only' && !i.is_modifier) return false
            if (
                statusFilter === 'high_fc' &&
                (i.foodCostPercent === null || getFoodCostStatus(Number(i.foodCostPercent.toFixed(1))) !== 'critical')
            ) {
                return false
            }

            if (!qNorm) return true
            return (
                stripDiacritics(i.name).includes(qNorm) ||
                stripDiacritics(i.group_name).includes(qNorm) ||
                stripDiacritics(i.sku).includes(qNorm)
            )
        })
    }, [items, filter, statusFilter, groupFilter])

    const sortedItems = useMemo(() => {
        const key = sortConfig.key as keyof ProcessedMenuItem
        return [...filteredItems].sort((a, b) => {
            const valA = a[key]
            const valB = b[key]

            const aNull = valA === null || valA === undefined
            const bNull = valB === null || valB === undefined
            if (aNull && bNull) return 0
            if (aNull) return 1
            if (bNull) return -1

            if (typeof valA === 'number' && typeof valB === 'number') {
                return sortConfig.direction === 'asc' ? valA - valB : valB - valA
            }

            const strA = String(valA)
            const strB = String(valB)
            const cmp = strA.localeCompare(strB, undefined, { sensitivity: 'base' })
            return sortConfig.direction === 'asc' ? cmp : -cmp
        })
    }, [filteredItems, sortConfig])

    const requestSort = (key: string) => {
        setSortConfig((prev) => ({
            key,
            direction: prev.key === key && prev.direction === 'asc' ? 'desc' : 'asc',
        }))
    }

    const hasActiveFilters = filter.trim() !== '' || statusFilter !== 'all' || groupFilter !== 'ALL'

    return (
        <div className="p-2 sm:p-4 max-w-full">
            {/* Header */}
            <div className="flex flex-wrap justify-between items-start gap-4 mb-5">
                <div className="min-w-0">
                    <div className="flex items-center gap-2.5">
                        <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white tracking-tight">
                            {tr('menu_catalog.title')}
                        </h1>
                        <button
                            type="button"
                            onClick={() => setShowInfoModal(true)}
                            className="p-1.5 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 rounded-full transition-colors"
                            title={tr('menu_catalog.guide.tooltip')}
                            aria-label={tr('menu_catalog.guide.tooltip')}
                        >
                            <Info size={20} />
                        </button>
                    </div>
                    <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                        {tr('menu_catalog.subtitle')}
                    </p>
                </div>

                <button
                    type="button"
                    onClick={handleSync}
                    disabled={syncing}
                    className="px-4 py-2.5 bg-purple-600 hover:bg-purple-700 text-white rounded-xl font-semibold shadow-sm hover:shadow transition-all flex items-center gap-2 disabled:opacity-50 shrink-0"
                >
                    <RefreshCw size={16} className={syncing ? 'animate-spin' : ''} />
                    {syncing ? tr('menu_catalog.syncing_btn') : tr('menu_catalog.sync_btn')}
                </button>
            </div>

            {/* Banner de error de carga */}
            {loadErrorKey && (
                <div className="mb-4 p-4 rounded-xl border border-rose-300 bg-rose-50 dark:bg-rose-950/40 dark:border-rose-800 text-rose-800 dark:text-rose-200 flex flex-wrap items-center justify-between gap-3">
                    <div className="text-sm">
                        <strong>{tr(`menu_catalog.status.${loadErrorKey}`)}</strong>
                        {loadErrorDetail && (
                            <span className="ml-2 text-xs font-mono opacity-80">({loadErrorDetail})</span>
                        )}
                    </div>
                    <button
                        type="button"
                        onClick={() => fetchLocalMenu()}
                        className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold transition-colors"
                    >
                        {tr('menu_catalog.status.retry')}
                    </button>
                </div>
            )}

            {/* Banner de resultado de sincronización Toast */}
            {syncFeedback && (
                <div
                    className={`mb-4 p-3.5 rounded-xl border flex items-center justify-between gap-3 text-sm ${
                        syncFeedback.kind === 'success'
                            ? 'bg-emerald-50 border-emerald-300 text-emerald-900 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200'
                            : 'bg-rose-50 border-rose-300 text-rose-900 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-200'
                    }`}
                >
                    <span>{syncFeedback.text}</span>
                    <button
                        type="button"
                        onClick={() => setSyncFeedback(null)}
                        aria-label={tr('recipe_modal.close_aria')}
                        className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10"
                    >
                        <X size={16} />
                    </button>
                </div>
            )}

            {truncatedWarning && (
                <div className="mb-4 p-3 rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs flex items-center gap-2">
                    <AlertTriangle size={15} />
                    <span>{tr('menu_catalog.status.truncated_warning')}</span>
                </div>
            )}

            {/* KPI Cards interactivas */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 mb-5">
                <button
                    type="button"
                    onClick={() => setStatusFilter('all')}
                    className={`text-left p-3.5 rounded-xl border transition-all bg-white dark:bg-slate-800 ${
                        statusFilter === 'all'
                            ? 'border-blue-500 ring-2 ring-blue-500/20'
                            : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'
                    }`}
                >
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {tr('menu_catalog.kpi.total_items')}
                    </p>
                    <p className="text-2xl font-bold font-mono text-slate-900 dark:text-white mt-0.5">
                        {kpiStats.total}
                    </p>
                </button>

                <button
                    type="button"
                    onClick={() => setStatusFilter('configured')}
                    className={`text-left p-3.5 rounded-xl border transition-all bg-white dark:bg-slate-800 ${
                        statusFilter === 'configured'
                            ? 'border-emerald-500 ring-2 ring-emerald-500/20'
                            : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'
                    }`}
                >
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {tr('menu_catalog.kpi.configured')}
                    </p>
                    <p className="text-2xl font-bold font-mono text-emerald-600 dark:text-emerald-400 mt-0.5">
                        {kpiStats.configured}{' '}
                        <span className="text-xs font-semibold text-slate-400">({kpiStats.configuredPct}%)</span>
                    </p>
                </button>

                <button
                    type="button"
                    onClick={() => setStatusFilter('pending')}
                    className={`text-left p-3.5 rounded-xl border transition-all bg-white dark:bg-slate-800 ${
                        statusFilter === 'pending'
                            ? 'border-amber-500 ring-2 ring-amber-500/20'
                            : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'
                    }`}
                >
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {tr('menu_catalog.kpi.pending')}
                    </p>
                    <p className="text-2xl font-bold font-mono text-amber-600 dark:text-amber-400 mt-0.5">
                        {kpiStats.pending}
                    </p>
                </button>

                <button
                    type="button"
                    onClick={() => setStatusFilter('high_fc')}
                    className={`text-left p-3.5 rounded-xl border transition-all bg-white dark:bg-slate-800 ${
                        statusFilter === 'high_fc'
                            ? 'border-rose-500 ring-2 ring-rose-500/20'
                            : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'
                    }`}
                >
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {tr('menu_catalog.kpi.high_fc')}
                    </p>
                    <p className="text-2xl font-bold font-mono text-rose-600 dark:text-rose-400 mt-0.5">
                        {kpiStats.highFc}
                    </p>
                </button>

                <button
                    type="button"
                    onClick={() => setStatusFilter('na_only')}
                    className={`text-left p-3.5 rounded-xl border transition-all bg-white dark:bg-slate-800 ${
                        statusFilter === 'na_only'
                            ? 'border-slate-500 ring-2 ring-slate-500/20'
                            : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'
                    }`}
                >
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {tr('menu_catalog.kpi.na_items')}
                    </p>
                    <p className="text-2xl font-bold font-mono text-slate-600 dark:text-slate-300 mt-0.5">
                        {kpiStats.na}
                    </p>
                </button>
            </div>

            {/* Barra de búsqueda, selector de grupo y filtros rápidos */}
            <div className="mb-4 space-y-3">
                <div className="flex flex-wrap gap-3 items-center">
                    <div className="relative flex-1 min-w-[240px] max-w-lg">
                        <Search size={17} className="absolute left-3 top-2.5 text-slate-400" />
                        <input
                            type="text"
                            placeholder={tr('menu_catalog.search_placeholder')}
                            className="w-full pl-9 pr-8 py-2 border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-white placeholder:text-slate-400 focus:ring-2 focus:ring-blue-500 outline-none text-sm"
                            value={filter}
                            onChange={(e) => setFilter(e.target.value)}
                        />
                        {filter && (
                            <button
                                type="button"
                                onClick={() => setFilter('')}
                                aria-label={tr('recipe_modal.clear_search')}
                                className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                            >
                                <X size={16} />
                            </button>
                        )}
                    </div>

                    <select
                        value={groupFilter}
                        onChange={(e) => setGroupFilter(e.target.value)}
                        aria-label={tr('menu_catalog.columns.group')}
                        className="px-3 py-2 text-sm border border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 max-w-xs"
                    >
                        <option value="ALL">{tr('menu_catalog.filters.all_groups')}</option>
                        {groupOptions.map((g) => (
                            <option key={g} value={g}>
                                {g}
                            </option>
                        ))}
                    </select>

                    {hasActiveFilters && (
                        <button
                            type="button"
                            onClick={() => {
                                setFilter('')
                                setStatusFilter('all')
                                setGroupFilter('ALL')
                            }}
                            className="px-3 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-xl transition-colors"
                        >
                            {tr('menu_catalog.filters.clear_filters')}
                        </button>
                    )}
                </div>

                {/* Pills de filtro rápido */}
                <div className="flex flex-wrap gap-1.5">
                    {(
                        [
                            ['all', 'menu_catalog.filters.all'],
                            ['products_only', 'menu_catalog.filters.products_only'],
                            ['modifiers_only', 'menu_catalog.filters.modifiers_only'],
                            ['configured', 'menu_catalog.filters.configured'],
                            ['pending', 'menu_catalog.filters.pending'],
                            ['high_fc', 'menu_catalog.filters.high_fc'],
                            ['na_only', 'menu_catalog.filters.na_only'],
                        ] as Array<[StatusFilter, string]>
                    ).map(([key, labelKey]) => (
                        <button
                            key={key}
                            type="button"
                            onClick={() => setStatusFilter(key)}
                            className={`px-3 py-1 rounded-full text-xs font-semibold transition-colors border ${
                                statusFilter === key
                                    ? 'bg-blue-600 text-white border-blue-600'
                                    : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700'
                            }`}
                        >
                            {tr(labelKey)}
                        </button>
                    ))}
                </div>
            </div>

            {/* Tabla principal */}
            <div className="bg-white dark:bg-slate-800 rounded-xl shadow border border-slate-200 dark:border-slate-700 overflow-x-auto">
                <table className="w-full text-left border-collapse">
                    <thead className="bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-700 text-xs uppercase text-slate-500 dark:text-slate-400 font-semibold select-none">
                        <tr>
                            <th
                                onClick={() => requestSort('group_name')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                            >
                                <div className="flex items-center">
                                    {tr('menu_catalog.columns.group')}{' '}
                                    <SortIcon column="group_name" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th
                                onClick={() => requestSort('name')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                            >
                                <div className="flex items-center">
                                    {tr('menu_catalog.columns.item')}{' '}
                                    <SortIcon column="name" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th
                                onClick={() => requestSort('price')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-right"
                            >
                                <div className="flex items-center justify-end">
                                    {tr('menu_catalog.columns.price')}{' '}
                                    <SortIcon column="price" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th
                                onClick={() => requestSort('recipeCost')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-right"
                            >
                                <div className="flex items-center justify-end">
                                    {tr('menu_catalog.columns.cost')}{' '}
                                    <SortIcon column="recipeCost" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th
                                onClick={() => requestSort('packagingCost')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-center"
                            >
                                <div className="flex items-center justify-center">
                                    {tr('menu_catalog.columns.packaging')}{' '}
                                    <SortIcon column="packagingCost" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th
                                onClick={() => requestSort('packagingPercent')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-center"
                            >
                                <div className="flex items-center justify-center">
                                    {tr('menu_catalog.columns.packaging_percent')}{' '}
                                    <SortIcon column="packagingPercent" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th
                                onClick={() => requestSort('foodCostPercent')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-center"
                            >
                                <div className="flex items-center justify-center">
                                    {tr('menu_catalog.columns.cost_percent')}{' '}
                                    <SortIcon column="foodCostPercent" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th
                                onClick={() => requestSort('marginPercent')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-center"
                            >
                                <div className="flex items-center justify-center">
                                    {tr('menu_catalog.columns.margin_percent')}{' '}
                                    <SortIcon column="marginPercent" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th
                                onClick={() => requestSort('netProfit')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-right"
                            >
                                <div className="flex items-center justify-end">
                                    {tr('menu_catalog.columns.profit')}{' '}
                                    <SortIcon column="netProfit" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th
                                onClick={() => requestSort('ingredientCount')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-center"
                            >
                                <div className="flex items-center justify-center">
                                    {tr('menu_catalog.columns.inputs')}{' '}
                                    <SortIcon column="ingredientCount" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th
                                onClick={() => requestSort('statusRank')}
                                className="p-3.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-center"
                            >
                                <div className="flex items-center justify-center">
                                    {tr('menu_catalog.columns.status')}{' '}
                                    <SortIcon column="statusRank" sortConfig={sortConfig} />
                                </div>
                            </th>
                            <th className="p-3.5 text-right">{tr('menu_catalog.columns.action')}</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-700 text-sm">
                        {loading ? (
                            <tr>
                                <td colSpan={12} className="p-0">
                                    <SurpriseLoader size="md" message={tr('menu_catalog.status.loading')} />
                                </td>
                            </tr>
                        ) : sortedItems.length === 0 ? (
                            <tr>
                                <td colSpan={12} className="p-8 text-center text-slate-400">
                                    {items.length === 0
                                        ? tr('menu_catalog.status.empty')
                                        : tr('menu_catalog.status.no_matches')}
                                </td>
                            </tr>
                        ) : (
                            sortedItems.map((item) => {
                                const roundedFc =
                                    item.foodCostPercent !== null ? Number(item.foodCostPercent.toFixed(1)) : null
                                const fcStatus = roundedFc !== null ? getFoodCostStatus(roundedFc) : null
                                const naBadge = tr('menu_catalog.badges.na')

                                return (
                                    <tr
                                        key={item.guid}
                                        className="hover:bg-slate-50 dark:hover:bg-slate-700/60 transition-colors"
                                    >
                                        <td className="p-3.5 text-slate-500 dark:text-slate-400 text-xs font-medium max-w-[200px]">
                                            <span className="line-clamp-2">{item.group_name}</span>
                                        </td>

                                        <td className="p-3.5 font-semibold text-slate-900 dark:text-white">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <span>{item.name}</span>
                                                {item.is_modifier && (
                                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-200 font-bold">
                                                        {tr('menu_catalog.badges.mod')}
                                                    </span>
                                                )}
                                                {item.isPartyTray && (
                                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200 font-bold">
                                                        {tr('menu_catalog.badges.virtual_auto')}
                                                    </span>
                                                )}
                                                {item.isDynamicMeatMod && (
                                                    <span
                                                        title={item.dynamicTooltip || undefined}
                                                        className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200 font-bold"
                                                    >
                                                        🥩 {tr('menu_catalog.badges.dynamic_meat')} ({item.dynamicPortionRangeLabel || `+${item.dynamicPortionOz} oz`})
                                                    </span>
                                                )}
                                                {!item.active && (
                                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300 font-semibold">
                                                        {tr('menu_catalog.badges.inactive')}
                                                    </span>
                                                )}
                                                {item.missingPriceCount > 0 && (
                                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-300 font-bold">
                                                        {tr('menu_catalog.badges.missing_price')}
                                                    </span>
                                                )}
                                            </div>
                                        </td>

                                        <td className="p-3.5 text-right font-mono text-slate-700 dark:text-slate-200">
                                            ${item.price.toFixed(2)}
                                        </td>

                                        <td className="p-3.5 text-right font-mono font-bold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                                            {item.recipe_na ? (
                                                <span className="text-slate-400 font-normal text-xs">{naBadge}</span>
                                            ) : item.recipeCost !== null ? (
                                                formatSignedUSD(item.recipeCost)
                                            ) : item.isDynamicMeatMod && item.dynamicMinCost !== null && item.dynamicMaxCost !== null ? (
                                                <span
                                                    title={item.dynamicTooltip || undefined}
                                                    className="text-xs text-amber-700 dark:text-amber-300 cursor-help"
                                                >
                                                    ${item.dynamicMinCost.toFixed(2)}–${item.dynamicMaxCost.toFixed(2)}
                                                </span>
                                            ) : (
                                                <span className="text-slate-300 dark:text-slate-600">-</span>
                                            )}
                                        </td>

                                        {/* Empaques 4 canales */}
                                        <td className="p-3.5 text-center text-xs font-mono">
                                            {item.recipe_na ? (
                                                <span className="text-slate-400">{naBadge}</span>
                                            ) : item.packagingCost !== null ? (
                                                <div className="flex flex-col gap-1 items-center">
                                                    <div className="flex flex-wrap justify-center gap-1">
                                                        {item.cogsDineIn > 0 && (
                                                            <span
                                                                className="px-1.5 py-0.5 bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 rounded border border-blue-200 dark:border-blue-800"
                                                                title={tr('menu_catalog.channels.for_here')}
                                                            >
                                                                🏠 ${item.cogsDineIn.toFixed(2)}
                                                            </span>
                                                        )}
                                                        {item.cogsTakeout > 0 && (
                                                            <span
                                                                className="px-1.5 py-0.5 bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 rounded border border-amber-200 dark:border-amber-800"
                                                                title={tr('menu_catalog.channels.to_go')}
                                                            >
                                                                🛍️ ${item.cogsTakeout.toFixed(2)}
                                                            </span>
                                                        )}
                                                        {item.cogsDriveThru > 0 && (
                                                            <span
                                                                className="px-1.5 py-0.5 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 rounded border border-emerald-200 dark:border-emerald-800"
                                                                title={tr('menu_catalog.channels.drive_thru')}
                                                            >
                                                                🚗 ${item.cogsDriveThru.toFixed(2)}
                                                            </span>
                                                        )}
                                                        {item.cogsDelivery > 0 && (
                                                            <span
                                                                className="px-1.5 py-0.5 bg-purple-50 dark:bg-purple-950/60 text-purple-700 dark:text-purple-300 rounded border border-purple-200 dark:border-purple-800"
                                                                title={tr('menu_catalog.channels.delivery')}
                                                            >
                                                                🛵 ${item.cogsDelivery.toFixed(2)}
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>
                                            ) : (
                                                <span className="text-slate-300 dark:text-slate-600">-</span>
                                            )}
                                        </td>

                                        {/* Empaque % */}
                                        <td className="p-3.5 text-center">
                                            {item.recipe_na ? (
                                                <span className="text-slate-400 text-xs">{naBadge}</span>
                                            ) : item.packagingPercent !== null ? (
                                                <span className="px-2 py-1 rounded text-xs font-mono font-bold bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                                                    {item.packagingPercent.toFixed(1)}%
                                                </span>
                                            ) : (
                                                <span className="text-slate-300 dark:text-slate-600">-</span>
                                            )}
                                        </td>

                                        {/* Food Cost % */}
                                        <td className="p-3.5 text-center whitespace-nowrap">
                                            {item.recipe_na ? (
                                                <span className="text-slate-400 text-xs">{naBadge}</span>
                                            ) : roundedFc !== null && fcStatus ? (
                                                <span
                                                    className={`px-2 py-1 rounded text-xs font-mono font-bold ${
                                                        fcStatus === 'critical'
                                                            ? 'bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300'
                                                            : fcStatus === 'warning'
                                                                ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300'
                                                                : 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                                                    }`}
                                                >
                                                    {roundedFc.toFixed(1)}%
                                                </span>
                                            ) : item.isDynamicMeatMod && item.dynamicMinFcPct !== null && item.dynamicMaxFcPct !== null ? (
                                                <span
                                                    title={item.dynamicTooltip || undefined}
                                                    className="px-2 py-1 rounded text-xs font-mono font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 cursor-help"
                                                >
                                                    {item.dynamicMinFcPct.toFixed(0)}–{item.dynamicMaxFcPct.toFixed(0)}%
                                                </span>
                                            ) : (
                                                <span className="text-slate-300 dark:text-slate-600">-</span>
                                            )}
                                        </td>

                                        {/* Utilidad % */}
                                        <td className="p-3.5 text-center whitespace-nowrap">
                                            {item.recipe_na ? (
                                                <span className="text-slate-400 text-xs">{naBadge}</span>
                                            ) : item.marginPercent !== null ? (
                                                <span
                                                    className={`px-2 py-1 rounded text-xs font-mono font-bold ${
                                                        item.marginPercent < 65
                                                            ? 'bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300'
                                                            : item.marginPercent < 68
                                                                ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300'
                                                                : 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                                                    }`}
                                                >
                                                    {item.marginPercent.toFixed(1)}%
                                                </span>
                                            ) : item.isDynamicMeatMod && item.dynamicMinMarginPct !== null && item.dynamicMaxMarginPct !== null ? (
                                                <span
                                                    title={item.dynamicTooltip || undefined}
                                                    className="px-2 py-1 rounded text-xs font-mono font-bold bg-slate-100 dark:bg-slate-700/70 text-slate-700 dark:text-slate-200 cursor-help"
                                                >
                                                    {item.dynamicMinMarginPct.toFixed(0)}–{item.dynamicMaxMarginPct.toFixed(0)}%
                                                </span>
                                            ) : (
                                                <span className="text-slate-300 dark:text-slate-600">-</span>
                                            )}
                                        </td>

                                        {/* Utilidad ($) */}
                                        <td className="p-3.5 text-right whitespace-nowrap">
                                            {item.recipe_na ? (
                                                <span className="text-slate-400 text-xs">{naBadge}</span>
                                            ) : item.netProfit !== null ? (
                                                <span
                                                    className={`font-mono font-bold ${
                                                        item.netProfit < 0
                                                            ? 'text-rose-600 dark:text-rose-400'
                                                            : 'text-emerald-600 dark:text-emerald-400'
                                                    }`}
                                                >
                                                    {formatSignedUSD(item.netProfit)}
                                                </span>
                                            ) : item.isDynamicMeatMod && item.dynamicMinProfit !== null && item.dynamicMaxProfit !== null ? (
                                                <span
                                                    title={item.dynamicTooltip || undefined}
                                                    className="font-mono font-bold text-xs text-emerald-700 dark:text-emerald-300 cursor-help"
                                                >
                                                    {formatSignedUSD(item.dynamicMinProfit)}–{formatSignedUSD(item.dynamicMaxProfit)}
                                                </span>
                                            ) : (
                                                <span className="text-slate-300 dark:text-slate-600">-</span>
                                            )}
                                        </td>

                                        {/* Insumos */}
                                        <td className="p-3.5 text-center">
                                            {item.recipe_na ? (
                                                <span className="text-slate-400 text-xs">{naBadge}</span>
                                            ) : item.isDynamicMeatMod ? (
                                                <span
                                                    title={item.dynamicTooltip || undefined}
                                                    className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 whitespace-nowrap"
                                                >
                                                    8
                                                </span>
                                            ) : item.ingredientCount !== null ? (
                                                <span
                                                    className={`px-2.5 py-1 rounded-full text-xs font-bold ${
                                                        item.isCogsOnly
                                                            ? 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-200'
                                                            : 'bg-blue-100 dark:bg-blue-900/50 text-blue-800 dark:text-blue-200'
                                                    }`}
                                                >
                                                    {item.ingredientCount}
                                                </span>
                                            ) : (
                                                <span className="text-slate-300 dark:text-slate-600">-</span>
                                            )}
                                        </td>

                                        {/* Estado */}
                                        <td className="p-3.5 text-center">
                                            {item.recipe_na ? (
                                                <span className="px-2 py-1 text-xs rounded-full bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 font-bold">
                                                    {naBadge}
                                                </span>
                                            ) : item.isDynamicMeatMod ? (
                                                <span
                                                    title={item.dynamicTooltip || undefined}
                                                    className="px-2 py-1 text-xs rounded-full bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 font-semibold whitespace-nowrap"
                                                >
                                                    {tr('menu_catalog.badges.dynamic_status')}
                                                </span>
                                            ) : item.isCogsOnly ? (
                                                <span className="px-2 py-1 text-xs rounded-full bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-200 font-semibold whitespace-nowrap">
                                                    {tr('menu_catalog.badges.cogs_only')}
                                                </span>
                                            ) : item.hasRecipe ? (
                                                <span className="px-2 py-1 text-xs rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300 font-medium">
                                                    {tr('menu_catalog.badges.ready')}
                                                </span>
                                            ) : (
                                                <span className="px-2 py-1 text-xs rounded-full bg-slate-100 dark:bg-slate-700/60 text-slate-400">
                                                    {tr('menu_catalog.badges.empty')}
                                                </span>
                                            )}
                                        </td>

                                        {/* Acción */}
                                        <td className="p-3.5 text-right whitespace-nowrap">
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    setSelectedItem({
                                                        guid: item.guid,
                                                        name: item.name,
                                                        price: item.price,
                                                        group_name: item.group_name,
                                                        is_modifier: item.is_modifier,
                                                    })
                                                }
                                                className="text-blue-600 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300 font-medium text-xs border border-blue-200 dark:border-blue-800 hover:bg-blue-50 dark:hover:bg-blue-950/50 px-3 py-1.5 rounded-lg transition-colors"
                                            >
                                                {item.isPartyTray
                                                    ? tr('menu_catalog.view_virtual')
                                                    : item.isDynamicMeatMod
                                                        ? tr('menu_catalog.view_dynamic')
                                                        : tr('menu_catalog.edit_recipe')}
                                            </button>
                                        </td>
                                    </tr>
                                )
                            })
                        )}
                    </tbody>
                </table>
            </div>

            <div className="mt-4 text-xs text-slate-500 dark:text-slate-400 text-right">
                {tr('menu_catalog.footer_stats', { n: sortedItems.length, total: items.length })}
            </div>

            {/* Modal de Receta */}
            <RecipeModal
                isOpen={!!selectedItem}
                item={selectedItem}
                onClose={() => setSelectedItem(null)}
                onSaveSuccess={() => fetchLocalMenu(true)}
            />

            {/* Guía de Uso (100% bilingüe + Dark Mode + A11y) */}
            {showInfoModal && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
                    onClick={() => setShowInfoModal(false)}
                >
                    <div
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="menu-guide-title"
                        onClick={(e) => e.stopPropagation()}
                        className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-2xl w-full max-h-[85vh] flex flex-col overflow-hidden border border-slate-200 dark:border-slate-700"
                    >
                        <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center bg-slate-50 dark:bg-slate-800/60">
                            <div className="flex items-center gap-2.5 text-blue-600 dark:text-blue-400">
                                <Info size={22} />
                                <h2 id="menu-guide-title" className="text-lg font-bold text-slate-900 dark:text-white">
                                    {tr('menu_catalog.guide.title')}
                                </h2>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowInfoModal(false)}
                                aria-label={tr('recipe_modal.close_aria')}
                                className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-full transition-colors"
                            >
                                <X size={18} />
                            </button>
                        </div>

                        <div className="p-5 sm:p-6 overflow-y-auto space-y-5 text-slate-700 dark:text-slate-300 text-sm leading-relaxed">
                            <div>
                                <h3 className="font-bold text-slate-900 dark:text-white text-base mb-1">
                                    {tr('menu_catalog.guide.what_title')}
                                </h3>
                                <p>{tr('menu_catalog.guide.what_desc')}</p>
                            </div>

                            <div className="bg-blue-50 dark:bg-blue-950/40 p-4 rounded-xl border border-blue-200 dark:border-blue-800 space-y-2">
                                <h3 className="font-bold text-blue-900 dark:text-blue-200 text-base">
                                    {tr('menu_catalog.guide.steps_title')}
                                </h3>
                                <ol className="list-decimal list-inside space-y-1.5 text-blue-900 dark:text-blue-200 text-xs sm:text-sm">
                                    <li>{tr('menu_catalog.guide.step_1')}</li>
                                    <li>{tr('menu_catalog.guide.step_2')}</li>
                                    <li>{tr('menu_catalog.guide.step_3')}</li>
                                    <li>
                                        {tr('menu_catalog.guide.step_4')}
                                        <ul className="list-disc list-inside ml-5 mt-1 space-y-1">
                                            <li>{tr('menu_catalog.guide.step_4_a')}</li>
                                            <li>{tr('menu_catalog.guide.step_4_b')}</li>
                                        </ul>
                                    </li>
                                    <li>{tr('menu_catalog.guide.step_5')}</li>
                                    <li>{tr('menu_catalog.guide.step_6')}</li>
                                </ol>
                            </div>

                            <div>
                                <h3 className="font-bold text-slate-900 dark:text-white text-base mb-2.5">
                                    {tr('menu_catalog.guide.columns_title')}
                                </h3>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                                    {(
                                        [
                                            ['col_price', 'col_price_desc'],
                                            ['col_cost', 'col_cost_desc'],
                                            ['col_pkg', 'col_pkg_desc'],
                                            ['col_fc', 'col_fc_desc'],
                                            ['col_margin', 'col_margin_desc'],
                                            ['col_inputs', 'col_inputs_desc'],
                                        ] as const
                                    ).map(([titleKey, descKey]) => (
                                        <div
                                            key={titleKey}
                                            className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-lg border border-slate-200 dark:border-slate-700"
                                        >
                                            <span className="font-bold text-slate-900 dark:text-white block mb-1">
                                                {tr(`menu_catalog.guide.${titleKey}`)}
                                            </span>
                                            <span className="text-slate-600 dark:text-slate-300">
                                                {tr(`menu_catalog.guide.${descKey}`)}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        </div>

                        <div className="p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 flex justify-end">
                            <button
                                type="button"
                                onClick={() => setShowInfoModal(false)}
                                className="px-5 py-2 bg-blue-600 text-white rounded-lg font-semibold hover:bg-blue-700 transition-colors"
                            >
                                {tr('menu_catalog.guide.got_it')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
