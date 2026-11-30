/**
 * @module inventory/menu/components/RecipeModal
 * @description Editor de recetas del catálogo Toast. Permite asignar ingredientes de Bodega,
 *              restaurante y, en fases posteriores, reglas automáticas de consumo.
 * @businessRules Los insumos de Bodega también pueden ser ingredientes de una venta Toast;
 *                no se deben ocultar del editor por su origen de abastecimiento.
 * @dataFlow toast_menu_items → recipes → inventario, Food Cost y consumo teórico.
 * @notes [2026-09-23] Se eliminó el filtro que impedía seleccionar artículos de Bodega,
 *        como Galones Vacíos y carnes, desde una receta.
 *        [2026-11-23] FIX CRÍTICO: `is_packaging` ahora solo es `true` cuando `r.type?.startsWith('cogs_')`
 *        (nunca para `'raw'` ni `'cooked'`), preservando `'raw'`/`'cooked'`/`'food'` al guardar,
 *        pasando `ing.type` como 4to argumento a `calculateIngredientCost`, e inspeccionando
 *        `ing.unit_measure` (con fallback seguro a `unit_type`) en el selector de unidades.
 *        [2026-11-30] Soporte completo 4 canales COGS (`dine_in`, `takeout`, `drive_thru`, `delivery`)
 *        con cantidades independientes por canal (`channelQty`), filtro anti-duplicados QBO `qpu=1` en búsqueda,
 *        y desglose separado de Comida vs Empaque por canal en el pie del modal.
 */
'use client'

import { useState, useEffect } from 'react'
import { X, Plus, Trash2, Save, Search, AlertCircle } from 'lucide-react'
import { motion, AnimatePresence } from 'framer-motion'
import { calculateIngredientCost } from '@/lib/inventory/recipe-calculations'
import { getPartyTrayDozenCounts, getPartyTrayFoodTrayAllocation, isPartyTrayMenuItem, PARTY_TRAY_GUIDELINES, resolvePartyTraySizeWithChannel } from '@/lib/inventory/party-tray-guidelines'
import { useLanguage } from '@/lib/i18n'

type CogsChannelKey = 'dine_in' | 'takeout' | 'drive_thru' | 'delivery'

const COGS_CHANNELS: Array<{ key: CogsChannelKey; recipeType: string; icon: string; label: string }> = [
    { key: 'dine_in', recipeType: 'cogs_dine_in', icon: '🏠', label: 'For Here' },
    { key: 'takeout', recipeType: 'cogs_takeout', icon: '🛍️', label: 'To Go' },
    { key: 'drive_thru', recipeType: 'cogs_drive_thru', icon: '🚗', label: 'Drive Thru' },
    { key: 'delivery', recipeType: 'cogs_delivery', icon: '🛵', label: 'Uber/DD' },
]

function isPackagingRecipeType(type?: string | null): boolean {
    return typeof type === 'string' && type.trim().toLowerCase().startsWith('cogs_')
}

function extractLeadingSkuToken(item: { sku?: string | null; name?: string | null }): string {
    const sku = String(item.sku || '').trim().toUpperCase()
    if (sku) return sku
    const first = String(item.name || '').trim().split(/[\s—–-]+/)[0] || ''
    return /^[A-Z0-9][A-Z0-9_-]{2,}$/.test(first.toUpperCase()) ? first.toUpperCase() : ''
}

function buildSmartUnitOptions(ing: { unit?: string; unit_measure?: string; unit_type?: string }): string[] {
    const rawMeasure = String(ing.unit_measure || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase()
    const rawType = String(ing.unit_type || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase()

    const isWeight =
        ['lb', 'lbs', 'pound', 'pounds', 'libra', 'libras', 'oz', 'ounce', 'ounces', 'onza', 'onzas', 'kg', 'kgs', 'kilo', 'kilos', 'g', 'gr', 'gram', 'grams', 'gramo', 'gramos'].includes(rawMeasure) ||
        (/(?:^|[\s\d/(-])(?:lb|lbs|pounds?|libras?|oz|ounces?|onzas?|kg|kgs|kilos?|g|gr|grams?|gramos?)(?:$|[\s/.,)-])/i.test(rawType) &&
            !/(?:^|[\s\d/(-])fl\.?\s*oz/i.test(rawType))

    const isVolume =
        ['gal', 'gals', 'gallon', 'gallons', 'galon', 'galones', 'fl oz', 'floz', 'l', 'lt', 'lts', 'ltr', 'ltrs', 'liter', 'liters', 'litro', 'litros', 'ml', 'mls', 'milliliter', 'milliliters', 'mililitro', 'mililitros'].includes(rawMeasure) ||
        /(?:^|[\s\d/(-])(?:fl\.?\s*oz|gal|gals|gallons?|galon(?:es)?|ml|mls|milliliters?|mililitros?|lt|lts|ltr|ltrs|liters?|litres?|litros?)(?:$|[\s/.,)-])/i.test(rawType) ||
        /^l$/i.test(rawType)

    let candidates: Array<string | undefined>
    if (isWeight) {
        candidates = [ing.unit, ing.unit_measure, 'oz', 'lb', 'g', 'kg', ing.unit_type, 'pza']
    } else if (isVolume) {
        candidates = [ing.unit, ing.unit_measure, 'fl oz', 'oz', 'ml', 'l', 'gal', ing.unit_type, 'pza']
    } else {
        candidates = [ing.unit, ing.unit_measure, 'pza', 'dz', ing.unit_type]
    }

    const seen = new Set<string>()
    const result: string[] = []
    for (const c of candidates) {
        const clean = typeof c === 'string' ? c.trim() : ''
        if (clean && !seen.has(clean)) {
            seen.add(clean)
            result.push(clean)
        }
    }
    return result.length > 0 ? result : ['pza']
}

interface RecipeModalProps {
    isOpen: boolean
    onClose: () => void
    item: { guid: string, name: string } | null
    onSaveSuccess: () => void
}

// Helper removed in favor of calculateIngredientCost from recipe-calculations

export function RecipeModal({ isOpen, onClose, item, onSaveSuccess }: RecipeModalProps) {
    const { language } = useLanguage()
    const isEn = language === 'en'
    const [loading, setLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [ingredients, setIngredients] = useState<any[]>([]) // Current recipe ingredients
    const [availableItems, setAvailableItems] = useState<any[]>([]) // All inventory items for dropdown
    const [automationRules, setAutomationRules] = useState<any[]>([])

    const [isNa, setIsNa] = useState(false)

    // For search/add
    const [searchTerm, setSearchTerm] = useState('')

    useEffect(() => {
        if (isOpen && item) {
            fetchData()
        }
    }, [isOpen, item])

    async function fetchData() {
        setLoading(true)
        try {
            // 1. Load available inventory items (no-store so recent price/unit edits reflect immediately)
            const resItems = await fetch('/api/inventory/items', { cache: 'no-store' })
            const dataItems = await resItems.json()
            const allItems = dataItems.items || []
            // Una venta de restaurante puede consumir artículos de Bodega (p. ej. carnes,
            // concentrados y Galones Vacíos); excluirlos impedía mapear recetas operativas.
            setAvailableItems(allItems)

            // 2. Load existing recipe
            const resRecipe = await fetch(`/api/inventory/recipes?guid=${item?.guid}`, { cache: 'no-store' })
            const data = await resRecipe.json()

            // Handle new response format vs old format for backward compat
            const recipeList = Array.isArray(data) ? data : (data.recipes || [])
            const meta = Array.isArray(data) ? { recipe_na: false } : (data.meta || {})

            setIsNa(!!meta.recipe_na)

            // Map to local state — CRITICAL: only `cogs_*` types are packaging; preserve `'raw'`, `'cooked'`, `'food'`!
            const map = new Map<string, any>()
            ;(recipeList || []).forEach((r: any) => {
                if (!r?.inventory_item?.id) return
                const id = r.inventory_item.id
                const rType = typeof r.type === 'string' && r.type.trim() ? r.type.trim() : 'food'
                const isPkg = isPackagingRecipeType(rType)

                if (!map.has(id)) {
                    const baseQty = r.quantity
                    map.set(id, {
                        inventory_item_id: id,
                        name: r.inventory_item.name,
                        unit_type: r.inventory_item.unit_type,
                        quantity: baseQty,
                        unit: r.unit,
                        purchase_unit_cost: r.inventory_item.purchase_unit_cost,
                        quantity_per_unit: r.inventory_item.quantity_per_unit,
                        unit_measure: r.inventory_item.unit_measure,
                        yield_percent: r.inventory_item.yield_percent,
                        type: rType,
                        food_type: isPkg ? 'food' : rType,
                        is_packaging: isPkg,
                        channels: {
                            dine_in: rType === 'cogs_dine_in',
                            takeout: rType === 'cogs_takeout',
                            drive_thru: rType === 'cogs_drive_thru',
                            delivery: rType === 'cogs_delivery',
                        },
                        channelQty: {
                            dine_in: rType === 'cogs_dine_in' ? baseQty : baseQty,
                            takeout: rType === 'cogs_takeout' ? baseQty : baseQty,
                            drive_thru: rType === 'cogs_drive_thru' ? baseQty : baseQty,
                            delivery: rType === 'cogs_delivery' ? baseQty : baseQty,
                        },
                    })
                } else {
                    const itemConf = map.get(id)
                    if (isPkg) {
                        itemConf.is_packaging = true
                        if (rType === 'cogs_dine_in') {
                            itemConf.channels.dine_in = true
                            itemConf.channelQty.dine_in = r.quantity
                        }
                        if (rType === 'cogs_takeout') {
                            itemConf.channels.takeout = true
                            itemConf.channelQty.takeout = r.quantity
                            itemConf.quantity = r.quantity
                        }
                        if (rType === 'cogs_drive_thru') {
                            itemConf.channels.drive_thru = true
                            itemConf.channelQty.drive_thru = r.quantity
                        }
                        if (rType === 'cogs_delivery') {
                            itemConf.channels.delivery = true
                            itemConf.channelQty.delivery = r.quantity
                        }
                    } else {
                        itemConf.is_packaging = false
                        itemConf.type = rType
                        itemConf.food_type = rType
                    }
                }
            })
            setIngredients(Array.from(map.values()))

            // 3. Las reglas variables complementan, pero no reemplazan, ingredientes fijos.
            const rulesResponse = await fetch(`/api/inventory/recipe-automation-rules?guid=${item?.guid}`)
            if (rulesResponse.ok) {
                const rulesData = await rulesResponse.json()
                setAutomationRules(rulesData.rules || [])
            } else {
                // La migración puede no haberse aplicado todavía; el editor fijo sigue disponible.
                setAutomationRules([])
            }

        } catch (e) {
            console.error(e)
            alert('Error loading data')
        } finally {
            setLoading(false)
        }
    }

    function addIngredient(invItem: any) {
        if (isNa) return // Prevent adding if N/A

        if (ingredients.find(i => i.inventory_item_id === invItem.id)) {
            alert('Este insumo ya está en la receta.')
            return
        }

        setIngredients([...ingredients, {
            inventory_item_id: invItem.id,
            name: invItem.name,
            unit_type: invItem.unit_type,
            quantity: 1, // default
            unit: invItem.unit_measure || invItem.unit_type || 'pza', // default to measure unit to avoid charging whole case
            // Cost Data
            purchase_unit_cost: invItem.purchase_unit_cost,
            quantity_per_unit: invItem.quantity_per_unit,
            unit_measure: invItem.unit_measure,
            yield_percent: invItem.yield_percent,
            type: 'food',
            food_type: 'food',
            is_packaging: false,
            channels: { dine_in: false, takeout: false, drive_thru: false, delivery: false },
            channelQty: { dine_in: 1, takeout: 1, drive_thru: 1, delivery: 1 }
        }])
        setSearchTerm('')
    }

    function removeIngredient(invId: string) {
        setIngredients(ingredients.filter(i => i.inventory_item_id !== invId))
    }

    function updateIngredient(invId: string, field: string, value: any) {
        setIngredients(ingredients.map(i => {
            if (i.inventory_item_id !== invId) return i
            if (field === 'quantity' && i.is_packaging) {
                const prevQty = String(i.quantity)
                const nextChannelQty = { ...(i.channelQty || {}) }
                for (const ch of COGS_CHANNELS) {
                    if (
                        nextChannelQty[ch.key] === undefined ||
                        String(nextChannelQty[ch.key]) === prevQty
                    ) {
                        nextChannelQty[ch.key] = value
                    }
                }
                return { ...i, quantity: value, channelQty: nextChannelQty }
            }
            return { ...i, [field]: value }
        }))
    }

    function updateIngredientChannel(invId: string, channel: CogsChannelKey, value: boolean) {
        setIngredients(ingredients.map(i => {
            if (i.inventory_item_id !== invId) return i
            const existingQty = i.channelQty?.[channel]
            return {
                ...i,
                channels: { ...i.channels, [channel]: value },
                channelQty: {
                    ...(i.channelQty || {}),
                    [channel]: existingQty !== undefined && existingQty !== '' ? existingQty : i.quantity,
                },
            }
        }))
    }

    function updateIngredientChannelQty(invId: string, channel: CogsChannelKey, value: string) {
        setIngredients(ingredients.map(i => {
            if (i.inventory_item_id !== invId) return i
            return {
                ...i,
                channelQty: {
                    ...(i.channelQty || {}),
                    [channel]: value,
                },
            }
        }))
    }

    function updateAutomationRule(ruleType: string, enabled: boolean) {
        setAutomationRules(current => {
            const existing = current.find(rule => rule.rule_type === ruleType)
            if (existing) return current.map(rule => rule.rule_type === ruleType ? { ...rule, enabled } : rule)
            return [...current, {
                rule_type: ruleType,
                enabled,
                config: ruleType === 'historical_allocation'
                    ? { strategy: 'store_history_then_equal_split' }
                    : { strategy: 'special_request_then_store_history_then_equal_split' }
            }]
        })
    }

    function updateIngredientUsage(invId: string, usageValue: string) {
        setIngredients(ingredients.map(i => {
            if (i.inventory_item_id !== invId) return i
            if (usageValue === 'packaging') {
                return { ...i, is_packaging: true, type: 'cogs_takeout' }
            }
            if (usageValue === 'raw') {
                return { ...i, is_packaging: false, type: 'raw', food_type: 'raw' }
            }
            const restoredFoodType =
                i.food_type && i.food_type !== 'raw' && !isPackagingRecipeType(i.food_type)
                    ? i.food_type
                    : 'food'
            return { ...i, is_packaging: false, type: restoredFoodType, food_type: restoredFoodType }
        }))
    }

    async function handleSave() {
        const flatIngredients: any[] = []

        if (!isNa) {
            const missingChannelPkg = ingredients.find(
                ing =>
                    ing.is_packaging &&
                    !ing.channels.dine_in &&
                    !ing.channels.takeout &&
                    !ing.channels.drive_thru &&
                    !ing.channels.delivery
            )
            if (missingChannelPkg) {
                alert(
                    isEn
                        ? `Select at least one channel (For Here, To Go, Drive Thru, or Uber/DD) for packaging "${missingChannelPkg.name}".`
                        : `Selecciona al menos un canal (For Here, To Go, Drive Thru o Uber/DD) para el empaque "${missingChannelPkg.name}".`
                )
                return
            }

            for (const ing of ingredients) {
                if (!ing.is_packaging) {
                    const rawQtyStr = String(ing.quantity ?? '').trim()
                    const qVal = rawQtyStr === '' ? NaN : Number(rawQtyStr)
                    if (!Number.isFinite(qVal) || qVal <= 0) {
                        alert(
                            isEn
                                ? `Enter a valid quantity greater than 0 for "${ing.name}".`
                                : `Ingresa una cantidad válida mayor a 0 para "${ing.name}".`
                        )
                        return
                    }
                    const preservedType =
                        ing.type && !isPackagingRecipeType(ing.type)
                            ? ing.type
                            : (ing.food_type && !isPackagingRecipeType(ing.food_type) ? ing.food_type : 'food')
                    flatIngredients.push({
                        inventory_item_id: ing.inventory_item_id,
                        quantity: qVal,
                        unit: ing.unit,
                        type: preservedType
                    })
                } else {
                    for (const ch of COGS_CHANNELS) {
                        if (ing.channels?.[ch.key]) {
                            const rawChannelVal = ing.channelQty?.[ch.key]
                            const rawStr =
                                rawChannelVal !== undefined && rawChannelVal !== null
                                    ? String(rawChannelVal).trim()
                                    : String(ing.quantity ?? '').trim()
                            const qVal = rawStr === '' ? NaN : Number(rawStr)
                            if (!Number.isFinite(qVal) || qVal <= 0) {
                                alert(
                                    isEn
                                        ? `Enter a valid quantity greater than 0 for packaging "${ing.name}" in channel "${ch.label}".`
                                        : `Ingresa una cantidad válida mayor a 0 para el empaque "${ing.name}" en el canal "${ch.label}".`
                                )
                                return
                            }
                            flatIngredients.push({
                                inventory_item_id: ing.inventory_item_id,
                                quantity: qVal,
                                unit: ing.unit,
                                type: ch.recipeType,
                            })
                        }
                    }
                }
            }
        }

        setSaving(true)
        try {
            const payload = {
                toast_guid: item?.guid,
                ingredients: flatIngredients,
                recipe_na: isNa
            }

            const res = await fetch('/api/inventory/recipes', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            })

            if (!res.ok) {
                const errData = await res.json().catch(() => ({}))
                throw new Error(errData.error || 'Failed to save')
            }

            // Guardar reglas variables después de que los componentes fijos se validen.
            if (automationRules.length > 0) {
                const rulesRes = await fetch('/api/inventory/recipe-automation-rules', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ toast_guid: item?.guid, rules: automationRules })
                })
                if (!rulesRes.ok) {
                    const errData = await rulesRes.json().catch(() => ({}))
                    throw new Error(errData.error || 'No se pudieron guardar las reglas automáticas. Verifica que la migración SQL esté aplicada.')
                }
            }

            // Check for anomaly warnings from the validation layer
            const resData = await res.json().catch(() => ({}))
            if (resData.warnings && resData.warnings.length > 0) {
                const warningMsg = resData.warnings.map((w: string) => `• ${w}`).join('\n\n')
                alert(
                    `⚠️ RECIPE SAVED — but anomalies detected:\n\n${warningMsg}\n\n` +
                    `Please verify ingredient quantities and inventory unit configurations.`
                )
            }

            onSaveSuccess()
            onClose()
        } catch (e: any) {
            console.error(e)
            alert(`Error saving recipe: ${e.message}`)
        } finally {
            setSaving(false)
        }
    }

    // Hide legacy QBO qpu=1 duplicate packaging rows when a canonical multi-pack SKU (qpu > 1) exists
    const canonicalMultiPackSkus = new Set<string>()
    for (const av of availableItems) {
        if (Number(av.quantity_per_unit) > 1) {
            const tok = extractLeadingSkuToken(av)
            if (tok) canonicalMultiPackSkus.add(tok)
        }
    }

    const searchResults = searchTerm
        ? availableItems.filter(i => {
              const q = searchTerm.toLowerCase().trim()
              const matchesQuery =
                  String(i.name || '').toLowerCase().includes(q) ||
                  String(i.sku || '').toLowerCase().includes(q)
              if (!matchesQuery) return false
              if (Number(i.quantity_per_unit || 1) <= 1) {
                  const tok = extractLeadingSkuToken(i)
                  if (tok && canonicalMultiPackSkus.has(tok)) return false
              }
              return true
          })
        : []

    function renderIngredientRow(ing: any) {
        const unitOptions = buildSmartUnitOptions(ing)
        const effectiveType = ing.is_packaging ? 'cogs_takeout' : (ing.type || ing.food_type || 'food')
        const activePkgCosts = ing.is_packaging
            ? COGS_CHANNELS.filter(ch => ing.channels?.[ch.key]).map(ch => {
                  const rawCh = ing.channelQty?.[ch.key]
                  const parsed = rawCh !== undefined && rawCh !== null && String(rawCh).trim() !== ''
                      ? Number(rawCh)
                      : Number(ing.quantity)
                  const safeQty = Number.isFinite(parsed) && parsed > 0 ? parsed : 0
                  return calculateIngredientCost(safeQty, ing.unit, ing, ch.recipeType)
              })
            : []
        const recipeCost = ing.is_packaging
            ? (activePkgCosts.length > 0 ? Math.max(...activePkgCosts) : calculateIngredientCost(ing.quantity, ing.unit, ing, 'cogs_takeout'))
            : calculateIngredientCost(ing.quantity, ing.unit, ing, effectiveType)
        const minPkgCost = activePkgCosts.length > 0 ? Math.min(...activePkgCosts) : recipeCost
        const hasDiffPkgCosts = ing.is_packaging && activePkgCosts.length > 1 && Math.abs(recipeCost - minPkgCost) > 0.0005
        const usageSelectValue = ing.is_packaging ? 'packaging' : (effectiveType === 'raw' ? 'raw' : 'food')

        return (
            <div key={ing.inventory_item_id} className={`p-4 rounded-xl border shadow-sm mb-3 ${ing.is_packaging ? 'bg-indigo-50/30 border-indigo-200' : 'bg-white dark:bg-slate-800/50 border-slate-200 dark:border-slate-700'}`}>
                <div className="flex gap-4 items-start">
                    <div className="flex-1">
                        <div className="flex justify-between items-start mb-2">
                            <div>
                                <p className="font-bold text-slate-800 dark:text-white text-base">{ing.name}</p>
                                <div className="flex gap-4 mt-1">
                                    <p className="text-xs text-slate-500">
                                        Costo Insumo: <span className="font-mono text-slate-700 dark:text-slate-300 font-medium">${ing.purchase_unit_cost?.toFixed(2)}</span> / {ing.unit_type}
                                    </p>
                                    {ing.yield_percent < 100 && (
                                        <p className="text-xs text-amber-600 dark:text-amber-500">
                                            Merma: {100 - ing.yield_percent}%
                                        </p>
                                    )}
                                </div>
                            </div>
                            <button
                                onClick={() => removeIngredient(ing.inventory_item_id)}
                                className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-lg transition-colors cursor-pointer"
                            >
                                <Trash2 size={18} />
                            </button>
                        </div>

                        {/* ROW 2: TOGGLE TIPO & CANTIDAD */}
                        <div className="flex flex-wrap items-center gap-4 mt-3 bg-slate-50/50 p-3 rounded-lg border border-slate-100 dark:bg-slate-900/30 dark:border-slate-800">
                            <div className="flex items-center gap-2">
                                <label className="text-xs font-semibold text-slate-600 dark:text-slate-400 uppercase tracking-widest">Uso</label>
                                <select 
                                    value={usageSelectValue} 
                                    onChange={e => updateIngredientUsage(ing.inventory_item_id, e.target.value)}
                                    className="px-3 py-1.5 bg-white border border-slate-300 dark:bg-slate-800 dark:border-slate-600 rounded-md text-sm font-medium focus:ring-2 focus:ring-indigo-500"
                                >
                                    <option value="food">🍽️ Comida</option>
                                    <option value="raw">🥩 Comida (Peso Crudo)</option>
                                    <option value="packaging">📦 Empaque</option>
                                </select>
                            </div>

                            <div className="h-6 w-px bg-slate-200 dark:bg-slate-700 hidden sm:block"></div>

                            <div className="flex items-center gap-2">
                                <label className="text-xs font-semibold text-slate-600 dark:text-slate-400 uppercase tracking-widest">Cant</label>
                                <input
                                    type="number"
                                    step="any"
                                    min="0"
                                    value={ing.quantity}
                                    onChange={e => updateIngredient(ing.inventory_item_id, 'quantity', e.target.value)}
                                    className="w-20 px-2 py-1.5 bg-white border border-slate-300 dark:bg-slate-800 dark:border-slate-600 rounded-md text-right font-mono text-sm focus:ring-2 focus:ring-indigo-500"
                                />
                                <select
                                    value={ing.unit}
                                    onChange={e => updateIngredient(ing.inventory_item_id, 'unit', e.target.value)}
                                    className="max-w-[120px] px-2 py-1.5 bg-white border border-slate-300 dark:bg-slate-800 dark:border-slate-600 rounded-md text-sm cursor-pointer"
                                >
                                    {unitOptions.map(u => (
                                        <option key={u} value={u}>{u}</option>
                                    ))}
                                </select>
                            </div>

                            <div className="ml-auto">
                                 <p className="text-sm font-mono font-bold text-indigo-700 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-900/30 px-3 py-1 rounded-md border border-indigo-100 dark:border-indigo-800/50">
                                    = {hasDiffPkgCosts ? `$${minPkgCost.toFixed(3)}–$${recipeCost.toFixed(3)}` : `$${recipeCost.toFixed(3)}`}
                                 </p>
                            </div>
                        </div>

                        {/* ROW 3: CHANNELS (IF PACKAGING) */}
                        <AnimatePresence>
                            {ing.is_packaging && (
                                <motion.div 
                                    initial={{ height: 0, opacity: 0 }}
                                    animate={{ height: 'auto', opacity: 1 }}
                                    exit={{ height: 0, opacity: 0 }}
                                    className="mt-3 overflow-hidden"
                                >
                                    <p className="text-xs text-indigo-600 dark:text-indigo-400 font-medium mb-2 flex items-center gap-1">📍 Selecciona canales y cantidad exacta por canal (puedes variar cant. entre For Here, To Go, Drive Thru y Delivery):</p>
                                    <div className="flex flex-wrap gap-2">
                                        {COGS_CHANNELS.map(ch => {
                                            const active = !!ing.channels?.[ch.key]
                                            return (
                                                <div
                                                    key={ch.key}
                                                    className={`flex items-center gap-1.5 text-sm border px-2.5 py-1.5 rounded-full shadow-sm transition-colors ${active ? 'bg-indigo-50 border-indigo-300 text-indigo-800 dark:bg-indigo-900/40 dark:border-indigo-500/50 dark:text-indigo-200' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50 dark:bg-slate-800 dark:border-slate-600 dark:text-slate-300'}`}
                                                >
                                                    <label className="flex items-center gap-1.5 cursor-pointer">
                                                        <input
                                                            type="checkbox"
                                                            checked={active}
                                                            onChange={e => updateIngredientChannel(ing.inventory_item_id, ch.key, e.target.checked)}
                                                            className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 bg-transparent"
                                                        />
                                                        <span>{ch.icon} {ch.label}</span>
                                                    </label>
                                                    {active && (
                                                        <input
                                                            type="number"
                                                            step="any"
                                                            min="0"
                                                            title={`Cantidad en ${ch.label}`}
                                                            value={ing.channelQty?.[ch.key] ?? ing.quantity}
                                                            onClick={e => e.stopPropagation()}
                                                            onChange={e => updateIngredientChannelQty(ing.inventory_item_id, ch.key, e.target.value)}
                                                            className="w-14 ml-1 px-1.5 py-0.5 bg-white dark:bg-slate-900 border border-indigo-200 dark:border-indigo-600 rounded text-right font-mono text-xs text-indigo-900 dark:text-indigo-100 focus:ring-1 focus:ring-indigo-500"
                                                        />
                                                    )}
                                                </div>
                                            )
                                        })}
                                    </div>
                                    {ing.is_packaging && !ing.channels.dine_in && !ing.channels.takeout && !ing.channels.drive_thru && !ing.channels.delivery && (
                                        <p className="text-xs text-red-500 mt-2 font-medium">⚠️ Debes seleccionar al menos un canal para que se guarde este empaque.</p>
                                    )}
                                </motion.div>
                            )}
                        </AnimatePresence>
                    </div>
                </div>
            </div>
        )
    }

    if (!isOpen || !item) return null

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
            <motion.div
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                className="bg-white dark:bg-slate-800 w-full max-w-2xl rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-700 overflow-hidden flex flex-col max-h-[90vh]"
            >
                {/* Header */}
                <div className="p-6 border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 flex justify-between items-start">
                    <div>
                        <h2 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
                            🧾 Receta: <span className="text-indigo-600 dark:text-indigo-400">{item.name}</span>
                        </h2>
                        <p className="text-sm text-slate-500 mt-1">Define qué ingredientes componen este producto.</p>
                    </div>
                    <button onClick={onClose} className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200">
                        <X size={24} />
                    </button>
                </div>

                {/* Body */}
                <div className="flex-1 overflow-y-auto p-6 space-y-6">
                    {loading ? (
                        <div className="flex justify-center py-10"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600"></div></div>
                    ) : (
                        <>
                            {item && isPartyTrayMenuItem(item.name, item.guid) && (() => {
                                const ptSize = resolvePartyTraySizeWithChannel({ itemName: item.name, toastGuid: item.guid })
                                const ptGuide = PARTY_TRAY_GUIDELINES[ptSize]
                                const ptDozens = getPartyTrayDozenCounts(ptGuide)
                                const ptTrays = getPartyTrayFoodTrayAllocation(ptGuide)
                                const trayDesc = ptTrays.lines
                                    .map((l) => `${l.quantity}× ${l.panSize === 'full' ? 'Charola Completa (RC1174+RL990)' : l.panSize === 'half' ? 'Charola Mediana 1/2 (RC1150+RL970)' : 'Charola 1/3 (RC1124+RL940)'}`)
                                    .join(' + ')
                                return (
                                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 dark:border-emerald-800/60 dark:bg-emerald-950/30 text-xs text-emerald-950 dark:text-emerald-100 space-y-1.5">
                                        <p className="font-bold text-sm">🍱 Guía Oficial Party Tray ({ptSize} Personas — Receta Virtual Dinámica)</p>
                                        <p>
                                            <strong>Alimentos y Bebidas:</strong> {ptGuide.meatLbs} lbs Carne a elegir · {ptGuide.riceLbs} lbs Arroz · {ptGuide.beansLbs} lbs Frijol · {ptGuide.aguaGallons} Galones Agua Fresca ·{' '}
                                            <strong>{ptDozens.cornDozens} docenas Maíz ({ptGuide.cornPacks} paq)</strong> o <strong>{ptDozens.flourDozens} docenas Harina 8&quot; ({ptGuide.flourPacks} paq)</strong>.
                                        </p>
                                        <p>
                                            <strong>Charolas y Desechables:</strong> {trayDesc} · RC478+709DO (1 par / 60 tortillas) · {ptGuide.salsaRojaPacks} Salsa Roja · {ptGuide.salsaVerdePacks} Salsa Verde · {ptGuide.mixtaBags} Mixta · {ptGuide.limeBags} Limón · {ptGuide.jalapenoOz} oz Jalapeño · {ptGuide.plates} Platos · {ptGuide.forks} Tenedores · {ptGuide.spoons} Cucharas · {ptGuide.cups} Vasos · {ptGuide.napkinPacks} paq Servilletas · {ptSize === '15-20' || ptSize === '20-25' ? '1' : '2'}× Caja Catering (231880) · 3× Cuchara Servir 10&quot; (10SPOON).
                                        </p>
                                    </div>
                                )
                            })()}

                            {/* N/A Toggle */}
                            <div className="flex items-center gap-3 bg-slate-50 dark:bg-slate-900/50 p-3 rounded-lg border border-slate-200 dark:border-slate-700">
                                <input
                                    type="checkbox"
                                    id="recipe_na"
                                    checked={isNa}
                                    onChange={e => setIsNa(e.target.checked)}
                                    className="w-5 h-5 text-indigo-600 rounded focus:ring-indigo-500 border-gray-300"
                                />
                                <label htmlFor="recipe_na" className="text-sm font-medium text-slate-700 dark:text-slate-300">
                                    No aplica costo de receta (N/A)
                                </label>
                                <span className="text-xs text-slate-500 ml-auto">
                                    Marcar para excluir de cálculos de costo.
                                </span>
                            </div>

                            {/* Search Box (Conditionall hidden if NA) */}
                            {!isNa && (
                                <div className="space-y-3 bg-white dark:bg-slate-800 p-4 rounded-xl border border-slate-200 dark:border-slate-700 shadow-sm relative z-20">
                                    <div className="relative">
                                        <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-2 uppercase tracking-wide">Buscar Insumo</label>
                                        <Search className="absolute left-3 top-[32px] text-slate-400" size={18} />
                                        <input
                                            type="text"
                                            placeholder="Buscar ingrediente o empaque (ej: Carne, Tomate, Charola)..."
                                            value={searchTerm}
                                            onChange={e => setSearchTerm(e.target.value)}
                                            className="w-full pl-10 pr-4 py-2.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 focus:ring-2 focus:ring-indigo-500 focus:bg-white focus:outline-none text-sm font-medium transition-colors"
                                        />
                                            
                                        {/* Autocomplete Results */}
                                        {searchResults.length > 0 && (
                                            <div className="absolute top-full left-0 right-0 mt-1 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-xl max-h-48 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-700/50">
                                                {searchResults.map(res => (
                                                    <button
                                                        key={res.id}
                                                        onClick={() => addIngredient(res)}
                                                        className="w-full text-left px-4 py-3 hover:bg-slate-50 dark:hover:bg-slate-700 flex justify-between items-center group transition-colors"
                                                    >
                                                        <span className="font-medium text-slate-800 dark:text-slate-200 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                                                            {res.sku ? <span className="font-mono text-xs text-indigo-500 mr-1.5">[{res.sku}]</span> : null}
                                                            {res.name}
                                                        </span>
                                                        <span className="text-xs text-slate-500 bg-slate-100 dark:bg-slate-900 px-2 py-1 rounded font-mono shrink-0">
                                                            {res.quantity_per_unit > 1 ? `${res.quantity_per_unit} ${res.unit_measure || 'pza'}/${res.unit_type}` : res.unit_type}
                                                        </span>
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                </div>
                            )}

                            {/* Ingredient List */}
                            <div className="space-y-4 relative z-10">
                                {isNa ? (
                                    <div className="bg-slate-50 border border-slate-200 dark:bg-slate-900/50 dark:border-slate-700 rounded-lg p-6 text-center">
                                        <p className="text-slate-500 text-sm italic">Receta marcada como N/A. No se calculará costo.</p>
                                    </div>
                                ) : ingredients.length === 0 ? (
                                    <div className="border-2 border-dashed border-slate-200 dark:border-slate-700 rounded-xl p-8 text-center text-slate-400">
                                        <p>Add ingredients or packages by searching above ☝️</p>
                                    </div>
                                ) : (
                                    <div>
                                        {/* List all items unified */}
                                        {ingredients.map((ing) => renderIngredientRow(ing))}
                                    </div>
                                )}
                            </div>

                            {/* Automation Rules */}
                            {!isNa && (
                                <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 dark:border-amber-900/60 dark:bg-amber-950/20">
                                    <h3 className="font-bold text-amber-950 dark:text-amber-100">⚙️ Reglas automáticas de consumo</h3>
                                    <p className="mt-1 text-xs text-amber-800 dark:text-amber-200">Los ingredientes de arriba son fijos. Estas reglas resuelven sabores o carnes cuando Toast no trae el detalle completo.</p>
                                    <div className="mt-3 space-y-2">
                                        {[
                                            ['historical_allocation', 'Prorratear sabores por historial de la tienda'],
                                            ['special_request_protein_mix', 'Interpretar special request y repartir mezcla de carnes automáticamente']
                                        ].map(([type, label]) => {
                                            const rule = automationRules.find(item => item.rule_type === type)
                                            return <label key={type} className="flex items-start gap-2 rounded-lg bg-white/80 p-3 text-sm text-slate-700 dark:bg-slate-900/50 dark:text-slate-200">
                                                <input type="checkbox" checked={rule?.enabled === true} onChange={event => updateAutomationRule(type, event.target.checked)} className="mt-0.5 rounded border-amber-400 text-amber-600 focus:ring-amber-500" />
                                                <span>{label}<small className="block mt-0.5 text-xs text-slate-500">Sin información suficiente, usa reparto parejo como último recurso.</small></span>
                                            </label>
                                        })}
                                    </div>
                                </div>
                            )}

                            {/* Total Footer: Food Cost + 4-Channel COGS */}
                            {ingredients.length > 0 && (() => {
                                const foodTotal = ingredients
                                    .filter(ing => !ing.is_packaging)
                                    .reduce((sum, ing) => sum + calculateIngredientCost(ing.quantity, ing.unit, ing, ing.type || ing.food_type || 'food'), 0)
                                const pkgByCh: Record<CogsChannelKey, number> = { dine_in: 0, takeout: 0, drive_thru: 0, delivery: 0 }
                                for (const ing of ingredients) {
                                    if (!ing.is_packaging) continue
                                    for (const ch of COGS_CHANNELS) {
                                        if (ing.channels?.[ch.key]) {
                                            const rawCh = ing.channelQty?.[ch.key]
                                            const parsed =
                                                rawCh !== undefined && rawCh !== null && String(rawCh).trim() !== ''
                                                    ? Number(rawCh)
                                                    : Number(ing.quantity)
                                            const q = Number.isFinite(parsed) && parsed > 0 ? parsed : 0
                                            pkgByCh[ch.key] += calculateIngredientCost(q, ing.unit, ing, ch.recipeType)
                                        }
                                    }
                                }
                                const maxPkg = Math.max(pkgByCh.dine_in, pkgByCh.takeout, pkgByCh.drive_thru, pkgByCh.delivery)
                                return (
                                    <div className="mt-4 p-4 bg-indigo-50 dark:bg-indigo-900/20 rounded-xl border border-indigo-100 dark:border-indigo-800/50 space-y-2">
                                        <div className="flex justify-between items-center">
                                            <div>
                                                <span className="font-semibold text-indigo-900 dark:text-indigo-200 block">Costo Total (Comida + Peor Canal Empaque):</span>
                                                <span className="text-xs text-slate-600 dark:text-slate-400 font-mono">
                                                    🍽️ Comida: ${foodTotal.toFixed(3)} · 📦 Máx Empaque: ${maxPkg.toFixed(3)}
                                                </span>
                                            </div>
                                            <span className="text-xl font-bold font-mono text-indigo-600 dark:text-indigo-400">
                                                ${(foodTotal + maxPkg).toFixed(3)}
                                            </span>
                                        </div>
                                        {maxPkg > 0 && (
                                            <div className="flex flex-wrap gap-2 pt-2 border-t border-indigo-200/60 dark:border-indigo-800/60 text-xs font-mono">
                                                <span className="px-2 py-0.5 rounded bg-white/80 dark:bg-slate-900/60 text-slate-700 dark:text-slate-300">🏠 For Here: ${pkgByCh.dine_in.toFixed(3)}</span>
                                                <span className="px-2 py-0.5 rounded bg-white/80 dark:bg-slate-900/60 text-slate-700 dark:text-slate-300">🛍️ To Go: ${pkgByCh.takeout.toFixed(3)}</span>
                                                <span className="px-2 py-0.5 rounded bg-white/80 dark:bg-slate-900/60 text-slate-700 dark:text-slate-300">🚗 Drive Thru: ${pkgByCh.drive_thru.toFixed(3)}</span>
                                                <span className="px-2 py-0.5 rounded bg-white/80 dark:bg-slate-900/60 text-slate-700 dark:text-slate-300">🛵 Uber/DD: ${pkgByCh.delivery.toFixed(3)}</span>
                                            </div>
                                        )}
                                    </div>
                                )
                            })()}

                        </>
                    )}
                </div>

                {/* Footer */}
                <div className="p-4 border-t border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-900/50 flex justify-end gap-3">
                    <button onClick={onClose} className="px-4 py-2 text-slate-600 dark:text-slate-400 hover:bg-slate-100 font-medium rounded-lg text-sm">
                        Cancelar
                    </button>
                    <button
                        onClick={handleSave}
                        disabled={saving}
                        className="px-6 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg shadow font-medium flex items-center gap-2 disabled:opacity-50 text-sm"
                    >
                        {saving ? 'Saving...' : <><Save size={16} /> Save Recipe</>}
                    </button>
                </div>
            </motion.div>
        </div>
    )
}
