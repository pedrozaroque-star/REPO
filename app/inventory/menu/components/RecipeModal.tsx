/**
 * @module app/inventory/menu/components/RecipeModal
 * @description Modal interactivo para configurar y editar recetas de platillos del menú de Toast POS
 *   (ingredientes comestibles `food`/`raw`/`cooked`, empaques COGS por 4 canales independientes,
 *   bandera `recipe_na`, guía oficial de Party Trays y reglas automáticas de consumo).
 * @businessRules
 * - Cada empaque soporta los 4 canales canónicos (`cogs_dine_in`, `cogs_takeout`, `cogs_drive_thru`,
 *   `cogs_delivery`) con cantidad independiente (`channelQty`) por canal.
 * - Modificadores (`is_modifier = true`) permiten cantidades negativas en comida (`Poco Arroz -2.3 oz`,
 *   `Poco Frijol -2.5 oz`, `1 Tortilla -1 pza`); platillos regulares y todos los empaques exigen cantidad > 0.
 * - Si falla la carga inicial (`res.ok === false`), el botón Guardar se bloquea para impedir borrado accidental.
 * - Filtro anti-legacy oculta duplicados `qpu <= 1` de Bodega (`is_bodega = true`) cuyo SKU ya tiene registro
 *   canónico multi-pack (`qpu > 1`), sin ocultar jamás insumos de restaurante (`is_bodega = false`).
 * - El selector de unidades jamás expone `unit_type` compuesto (`'10 lb'`, `'190 ct'`, `'CS'`) ni `'pza'`
 *   en insumos de peso/volumen, eliminando distorsiones 10×–1,000×.
 * @dataFlow
 *   `GET /api/inventory/items` + `GET /api/inventory/recipes?guid=...` + `GET /api/inventory/recipe-automation-rules?guid=...`
 *   -> edición con costo y Food Cost % en vivo -> `POST /api/inventory/recipes` (RPC transaccional `save_menu_item_recipe`)
 *   + `PUT /api/inventory/recipe-automation-rules` -> `onSaveSuccess()`.
 * @notes
 * - [2026-11-30] Auditoría integral: migración 100% a `useLanguage()` (`t('recipe_modal.*')`), `AbortController`
 *   + limpieza inmediata de estado al cambiar platillo, bloqueo de Guardar durante `loading`/`loadError`,
 *   soporte explícito a `cooked` y modificadores negativos, búsqueda insensible a acentos, Food Cost % y
 *   Utilidad en vivo, Dark Mode completo y accesibilidad (`role="dialog"`, `Escape`).
 */

'use client'

import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { X, Trash2, Save, Search, RefreshCw } from 'lucide-react'
import { motion, AnimatePresence } from 'framer-motion'
import SurpriseLoader from '@/components/SurpriseLoader'
import {
    calculateIngredientCost,
    detectMeasureFromUnitType,
    normalizeMeasureUnit,
} from '@/lib/inventory/recipe-calculations'
import {
    getPartyTrayDozenCounts,
    getPartyTrayFoodTrayAllocation,
    isPartyTrayMenuItem,
    PARTY_TRAY_GUIDELINES,
    resolvePartyTraySizeWithChannel,
} from '@/lib/inventory/party-tray-guidelines'
import { formatSignedUSD, getFoodCostStatus } from '@/lib/inventory/food-cost-sales-resolver'
import { ACTIVE_PROTEIN_LIST, getDynamicMeatModifierSpec } from '@/lib/inventory/meat-allocation'
import { getProteinScoopSpec } from '@/lib/inventory/scoop-weights'
import { getValidBrowserTegToken } from '@/lib/supabase'
import { useLanguage } from '@/lib/i18n'

type ChannelKey = 'dine_in' | 'takeout' | 'drive_thru' | 'delivery'

const COGS_CHANNELS: Array<{
    key: ChannelKey
    dbType: 'cogs_dine_in' | 'cogs_takeout' | 'cogs_drive_thru' | 'cogs_delivery'
    icon: string
    labelKey: string
    activeBg: string
    activeBorder: string
    activeText: string
}> = [
    { key: 'dine_in', dbType: 'cogs_dine_in', icon: '🏠', labelKey: 'recipe_modal.channels.for_here', activeBg: 'bg-blue-100 dark:bg-blue-950/60', activeBorder: 'border-blue-400 dark:border-blue-600', activeText: 'text-blue-800 dark:text-blue-200' },
    { key: 'takeout', dbType: 'cogs_takeout', icon: '🛍️', labelKey: 'recipe_modal.channels.to_go', activeBg: 'bg-amber-100 dark:bg-amber-950/60', activeBorder: 'border-amber-400 dark:border-amber-600', activeText: 'text-amber-800 dark:text-amber-200' },
    { key: 'drive_thru', dbType: 'cogs_drive_thru', icon: '🚗', labelKey: 'recipe_modal.channels.drive_thru', activeBg: 'bg-emerald-100 dark:bg-emerald-950/60', activeBorder: 'border-emerald-400 dark:border-emerald-600', activeText: 'text-emerald-800 dark:text-emerald-200' },
    { key: 'delivery', dbType: 'cogs_delivery', icon: '🛵', labelKey: 'recipe_modal.channels.delivery', activeBg: 'bg-purple-100 dark:bg-purple-950/60', activeBorder: 'border-purple-400 dark:border-purple-600', activeText: 'text-purple-800 dark:text-purple-200' },
]

const WEIGHT_FAMILY = new Set(['oz', 'lb', 'g', 'kg'])
const VOLUME_FAMILY = new Set(['fl oz', 'ml', 'l', 'qt', 'gal'])

function stripDiacritics(value?: string | null): string {
    return String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
}

function isPackagingRecipeType(type?: string | null): boolean {
    return String(type || '').trim().toLowerCase().startsWith('cogs_')
}

/**
 * Extrae el código SKU canónico de un insumo para identificar duplicados QBO legacy (`is_bodega=true`, `qpu<=1`):
 * - Prefiere la columna explícita `sku`.
 * - Solo intenta extraer token del nombre cuando contiene al menos un dígito (jamás palabras comunes como "COVER").
 */
function extractLegacyDedupeSku(item: { sku?: string | null; name?: string | null }): string {
    const sku = String(item.sku || '').trim().toUpperCase()
    if (sku) return sku
    const tokens = String(item.name || '').trim().split(/[\s—–/]+/).filter(Boolean)
    const last = (tokens[tokens.length - 1] || '').toUpperCase()
    if (/^(?=.*\d)[A-Z0-9][A-Z0-9_-]{2,}$/.test(last)) return last
    const first = (tokens[0] || '').toUpperCase()
    if (/^(?=.*\d)[A-Z0-9][A-Z0-9_-]{2,}$/.test(first)) return first
    return ''
}

/**
 * Construye opciones seguras de unidad según la dimensión física real del insumo (`unit_measure`).
 * Nunca ofrece etiquetas de empaque compuestas (`'10 lb'`, `'190 ct'`, `'CS'`) ni `'pza'` en peso/volumen.
 */
function buildSmartUnitOptions(ing: {
    unit?: string | null
    unit_measure?: string | null
    unit_type?: string | null
}): string[] {
    let baseUnit = normalizeMeasureUnit(ing.unit_measure)
    if (!baseUnit || baseUnit === 'pza' || baseUnit === 'unit') {
        const detected = detectMeasureFromUnitType(ing.unit_type)
        if (detected) {
            baseUnit = detected
        } else if (!baseUnit) {
            baseUnit = 'pza'
        }
    }

    const isVolume = VOLUME_FAMILY.has(baseUnit)
    const isWeight = !isVolume && WEIGHT_FAMILY.has(baseUnit)

    let candidates: Array<string | null | undefined>
    if (isVolume) {
        candidates = [ing.unit, baseUnit, 'fl oz', 'oz', 'ml', 'l', 'qt', 'gal']
    } else if (isWeight) {
        candidates = [ing.unit, baseUnit, 'oz', 'lb', 'g', 'kg']
    } else {
        candidates = [ing.unit, baseUnit === 'unit' ? 'pza' : baseUnit, 'pza', 'dz']
    }

    const seen = new Set<string>()
    const result: string[] = []
    for (const raw of candidates) {
        const clean = String(raw || '').trim()
        if (!clean) continue
        const key = clean.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        result.push(clean)
    }
    return result.length > 0 ? result : ['pza']
}

function getAuthHeaders(extra?: Record<string, string>): HeadersInit {
    const token = getValidBrowserTegToken()
    return {
        ...(extra || {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }
}

export interface RecipeModalItem {
    guid: string
    name: string
    price?: number | null
    group_name?: string | null
    is_modifier?: boolean | null
}

interface RecipeModalProps {
    isOpen: boolean
    onClose: () => void
    item: RecipeModalItem | null
    onSaveSuccess: () => void
}

export function RecipeModal({ isOpen, onClose, item, onSaveSuccess }: RecipeModalProps) {
    const { t, language } = useLanguage()
    const [loading, setLoading] = useState(false)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [saving, setSaving] = useState(false)
    const [ingredients, setIngredients] = useState<any[]>([])
    const [availableItems, setAvailableItems] = useState<any[]>([])
    const [searchTerm, setSearchTerm] = useState('')
    const [isNa, setIsNa] = useState(false)
    const [itemIsModifier, setItemIsModifier] = useState(false)
    const [itemPrice, setItemPrice] = useState<number>(0)
    const [automationRules, setAutomationRules] = useState<any[]>([])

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

    const loadRecipeData = useCallback(async () => {
        if (!item?.guid) return
        abortRef.current?.abort()
        const controller = new AbortController()
        abortRef.current = controller
        const seq = ++fetchSeqRef.current

        // Limpiar estado previo de inmediato para impedir sobreescritura cruzada entre platillos
        setLoading(true)
        setLoadError(null)
        setIngredients([])
        setIsNa(false)
        setAutomationRules([])
        setSearchTerm('')
        setItemIsModifier(Boolean(item.is_modifier))
        setItemPrice(Number(item.price || 0))

        try {
            const headers = getAuthHeaders()
            const encodedGuid = encodeURIComponent(item.guid)
            const timeoutSignal = AbortSignal.timeout(20_000)
            const combinedSignal =
                typeof (AbortSignal as any).any === 'function'
                    ? (AbortSignal as any).any([controller.signal, timeoutSignal])
                    : controller.signal

            const [resItems, resRecipe, resRules] = await Promise.all([
                fetch('/api/inventory/items', { cache: 'no-store', headers, signal: combinedSignal }),
                fetch(`/api/inventory/recipes?guid=${encodedGuid}`, { cache: 'no-store', headers, signal: combinedSignal }),
                fetch(`/api/inventory/recipe-automation-rules?guid=${encodedGuid}`, { cache: 'no-store', headers, signal: combinedSignal }).catch(() => null),
            ])

            if (seq !== fetchSeqRef.current) return

            if (!resItems.ok) {
                const errJson = await resItems.json().catch(() => ({}))
                throw new Error(errJson?.error || `Items HTTP ${resItems.status}`)
            }
            if (!resRecipe.ok) {
                const errJson = await resRecipe.json().catch(() => ({}))
                throw new Error(errJson?.error || `Recipes HTTP ${resRecipe.status}`)
            }

            const [dataItems, dataRecipe] = await Promise.all([resItems.json(), resRecipe.json()])
            if (seq !== fetchSeqRef.current) return

            const allItems = Array.isArray(dataItems.items) ? dataItems.items : []
            setAvailableItems(allItems)

            const recipeList = Array.isArray(dataRecipe) ? dataRecipe : (dataRecipe.recipes || [])
            if (dataRecipe.meta) {
                setIsNa(Boolean(dataRecipe.meta.recipe_na))
                if (typeof dataRecipe.meta.is_modifier === 'boolean') {
                    setItemIsModifier(dataRecipe.meta.is_modifier)
                }
                if (Number.isFinite(Number(dataRecipe.meta.price))) {
                    setItemPrice(Number(dataRecipe.meta.price))
                }
            }

            // Agrupar por `${inventory_item_id}::${isPkg ? 'pkg' : 'food'}` para no destruir filas mixtas
            const map = new Map<string, any>()
            for (const r of recipeList) {
                if (!r?.inventory_item?.id) continue
                const invId = String(r.inventory_item.id)
                const rType = String(r.type || 'food').trim().toLowerCase()
                const isPkg = isPackagingRecipeType(rType)
                const groupKey = `${invId}::${isPkg ? 'pkg' : 'food'}`
                const baseQty = Number(r.quantity)

                if (!map.has(groupKey)) {
                    const foodType = rType === 'raw' ? 'raw' : rType === 'cooked' ? 'cooked' : 'food'
                    map.set(groupKey, {
                        rowKey: groupKey,
                        inventory_item_id: invId,
                        name: r.inventory_item.name,
                        sku: r.inventory_item.sku || null,
                        unit_type: r.inventory_item.unit_type,
                        unit_measure: r.inventory_item.unit_measure,
                        purchase_unit_cost: r.inventory_item.purchase_unit_cost,
                        quantity_per_unit: r.inventory_item.quantity_per_unit,
                        yield_percent: r.inventory_item.yield_percent,
                        is_bodega: Boolean(r.inventory_item.is_bodega),
                        quantity: Number.isFinite(baseQty) ? baseQty : 1,
                        unit: r.unit || r.inventory_item.unit_measure || 'pza',
                        type: rType,
                        food_type: isPkg ? 'food' : foodType,
                        is_packaging: isPkg,
                        channels: {
                            dine_in: rType === 'cogs_dine_in',
                            takeout: rType === 'cogs_takeout',
                            drive_thru: rType === 'cogs_drive_thru',
                            delivery: rType === 'cogs_delivery',
                        },
                        channelQty: {
                            dine_in: Number.isFinite(baseQty) ? baseQty : 1,
                            takeout: Number.isFinite(baseQty) ? baseQty : 1,
                            drive_thru: Number.isFinite(baseQty) ? baseQty : 1,
                            delivery: Number.isFinite(baseQty) ? baseQty : 1,
                        },
                    })
                } else {
                    const existing = map.get(groupKey)
                    if (isPkg) {
                        if (rType === 'cogs_dine_in') {
                            existing.channels.dine_in = true
                            existing.channelQty.dine_in = baseQty
                        } else if (rType === 'cogs_takeout') {
                            existing.channels.takeout = true
                            existing.channelQty.takeout = baseQty
                        } else if (rType === 'cogs_drive_thru') {
                            existing.channels.drive_thru = true
                            existing.channelQty.drive_thru = baseQty
                        } else if (rType === 'cogs_delivery') {
                            existing.channels.delivery = true
                            existing.channelQty.delivery = baseQty
                        }
                    }
                }
            }

            setIngredients(Array.from(map.values()))

            if (resRules && resRules.ok) {
                const rulesData = await resRules.json()
                if (seq === fetchSeqRef.current) {
                    setAutomationRules(Array.isArray(rulesData.rules) ? rulesData.rules : [])
                }
            }
        } catch (e: any) {
            if (controller.signal.aborted || seq !== fetchSeqRef.current) return
            console.error('[RecipeModal] Failed to load recipe:', e)
            setLoadError(e?.message || tr('recipe_modal.load_error'))
        } finally {
            if (seq === fetchSeqRef.current) {
                setLoading(false)
            }
        }
    }, [item?.guid, item?.is_modifier, item?.price, tr])

    useEffect(() => {
        if (isOpen && item?.guid) {
            loadRecipeData()
        } else {
            abortRef.current?.abort()
            setIngredients([])
            setAutomationRules([])
            setSearchTerm('')
            setLoadError(null)
            setIsNa(false)
        }
        return () => {
            abortRef.current?.abort()
        }
    }, [isOpen, item?.guid, loadRecipeData])

    // Cerrar con tecla Escape y bloquear scroll de fondo mientras el modal está abierto
    useEffect(() => {
        if (!isOpen) return
        const prevOverflow = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !saving) onClose()
        }
        window.addEventListener('keydown', handleKeyDown)
        return () => {
            document.body.style.overflow = prevOverflow
            window.removeEventListener('keydown', handleKeyDown)
        }
    }, [isOpen, saving, onClose])

    // SKUs canónicos multi-pack (`qpu > 1`) para ocultar únicamente duplicados legacy de Bodega (`is_bodega=true`, `qpu<=1`)
    const canonicalMultiPackSkus = useMemo(() => {
        const set = new Set<string>()
        for (const i of availableItems) {
            if (Number(i.quantity_per_unit || 1) > 1) {
                const sku = String(i.sku || '').trim().toUpperCase()
                if (sku) set.add(sku)
            }
        }
        return set
    }, [availableItems])

    const trimmedQuery = searchTerm.trim()

    const searchResults = useMemo(() => {
        if (!trimmedQuery) return []
        const qNorm = stripDiacritics(trimmedQuery)
        return availableItems
            .filter((i) => {
                const matchesQuery =
                    stripDiacritics(i.name).includes(qNorm) ||
                    stripDiacritics(i.sku).includes(qNorm)
                if (!matchesQuery) return false

                // Solo ocultar duplicados legacy de Bodega (`is_bodega=true`, `qpu<=1`) con SKU ya cubierto por multi-pack;
                // jamás ocultar artículos legítimos de restaurante (`is_bodega=false`).
                if (Boolean(i.is_bodega) && Number(i.quantity_per_unit || 1) <= 1) {
                    const tok = extractLegacyDedupeSku(i)
                    if (tok && canonicalMultiPackSkus.has(tok)) return false
                }
                return true
            })
            .slice(0, 40)
    }, [trimmedQuery, availableItems, canonicalMultiPackSkus])

    const addIngredient = (invItem: any) => {
        const safeUnit = normalizeMeasureUnit(invItem.unit_measure) || 'pza'
        const displayUnit = safeUnit === 'unit' ? 'pza' : safeUnit
        const rowKey = `${invItem.id}::food`

        setIngredients((prev) => {
            if (prev.some((i) => i.rowKey === rowKey)) {
                alert(tr('recipe_modal.already_in_recipe'))
                return prev
            }
            return [
                ...prev,
                {
                    rowKey,
                    inventory_item_id: invItem.id,
                    name: invItem.name,
                    sku: invItem.sku || null,
                    unit_type: invItem.unit_type,
                    unit_measure: invItem.unit_measure,
                    purchase_unit_cost: invItem.purchase_unit_cost,
                    quantity_per_unit: invItem.quantity_per_unit,
                    yield_percent: invItem.yield_percent,
                    is_bodega: Boolean(invItem.is_bodega),
                    quantity: 1,
                    unit: displayUnit,
                    type: 'food',
                    food_type: 'food',
                    is_packaging: false,
                    channels: { dine_in: false, takeout: true, drive_thru: false, delivery: false },
                    channelQty: { dine_in: 1, takeout: 1, drive_thru: 1, delivery: 1 },
                },
            ]
        })
        setSearchTerm('')
    }

    const removeIngredient = (rowKey: string) => {
        setIngredients((prev) => prev.filter((i) => i.rowKey !== rowKey))
    }

    const updateIngredient = (rowKey: string, field: string, value: any) => {
        setIngredients((prev) =>
            prev.map((i) => {
                if (i.rowKey !== rowKey) return i
                if (field === 'quantity' && i.is_packaging) {
                    const checkedKeys = COGS_CHANNELS.filter((ch) => Boolean(i.channels?.[ch.key])).map((ch) => ch.key)
                    const currentVals = checkedKeys.map((k) => String(i.channelQty?.[k] ?? i.quantity ?? ''))
                    const allCheckedUniform = currentVals.length > 0 && currentVals.every((v) => v === currentVals[0])
                    const nextChannelQty = { ...(i.channelQty || {}) }
                    // Solo propagar cantidad maestra si todos los canales marcados tenían la misma cantidad
                    // (protege recetas asimétricas como Tortas: 1 For Here vs 2 To Go/DT/Delivery)
                    if (allCheckedUniform) {
                        for (const k of checkedKeys) {
                            nextChannelQty[k] = value
                        }
                    }
                    return { ...i, quantity: value, channelQty: nextChannelQty }
                }
                return { ...i, [field]: value }
            })
        )
    }

    const updateChannelQty = (rowKey: string, channelKey: ChannelKey, value: string) => {
        setIngredients((prev) =>
            prev.map((i) => {
                if (i.rowKey !== rowKey) return i
                return {
                    ...i,
                    channelQty: {
                        ...(i.channelQty || { dine_in: i.quantity, takeout: i.quantity, drive_thru: i.quantity, delivery: i.quantity }),
                        [channelKey]: value,
                    },
                }
            })
        )
    }

    const toggleChannel = (rowKey: string, channel: ChannelKey) => {
        setIngredients((prev) =>
            prev.map((i) => {
                if (i.rowKey !== rowKey) return i
                const isTurningOn = !i.channels?.[channel]
                const existingVal = i.channelQty?.[channel]
                const fallbackQty = Number(i.quantity) > 0 ? i.quantity : 1
                const nextChannelQty = {
                    ...(i.channelQty || { dine_in: fallbackQty, takeout: fallbackQty, drive_thru: fallbackQty, delivery: fallbackQty }),
                    ...(isTurningOn && (existingVal === undefined || existingVal === null || String(existingVal).trim() === '')
                        ? { [channel]: fallbackQty }
                        : {}),
                }
                return {
                    ...i,
                    channels: {
                        ...i.channels,
                        [channel]: isTurningOn,
                    },
                    channelQty: nextChannelQty,
                }
            })
        )
    }

    const updateIngredientUsage = (rowKey: string, value: string) => {
        setIngredients((prev) =>
            prev.map((i) => {
                if (i.rowKey !== rowKey) return i
                if (value === 'packaging') {
                    const hasAnyChannel = COGS_CHANNELS.some((ch) => Boolean(i.channels?.[ch.key]))
                    const safeQty = Number(i.quantity) > 0 ? i.quantity : 1
                    const nextChannels = hasAnyChannel
                        ? i.channels
                        : { dine_in: false, takeout: true, drive_thru: false, delivery: false }
                    const nextChannelQty = {
                        dine_in: i.channelQty?.dine_in ?? safeQty,
                        takeout: i.channelQty?.takeout ?? safeQty,
                        drive_thru: i.channelQty?.drive_thru ?? safeQty,
                        delivery: i.channelQty?.delivery ?? safeQty,
                    }
                    return {
                        ...i,
                        rowKey: `${i.inventory_item_id}::pkg`,
                        is_packaging: true,
                        type: 'cogs_takeout',
                        channels: nextChannels,
                        channelQty: nextChannelQty,
                    }
                }
                if (value === 'raw' || value === 'cooked' || value === 'food') {
                    return {
                        ...i,
                        rowKey: `${i.inventory_item_id}::food`,
                        is_packaging: false,
                        type: value,
                        food_type: value,
                    }
                }
                return i
            })
        )
    }

    const updateAutomationRule = (ruleType: string, patch: { enabled?: boolean; fallback_equal_split?: boolean }) => {
        setAutomationRules((prev) =>
            prev.map((rule) =>
                rule.rule_type === ruleType
                    ? {
                          ...rule,
                          enabled: patch.enabled !== undefined ? patch.enabled : rule.enabled,
                          config: {
                              ...(rule.config || {}),
                              ...(patch.fallback_equal_split !== undefined
                                  ? { fallback_equal_split: patch.fallback_equal_split }
                                  : {}),
                          },
                      }
                    : rule
            )
        )
    }

    const handleSave = async () => {
        if (!item?.guid || loading || loadError) return

        // Validación previa completa antes de llamar al servidor
        const payloadIngredients: Array<{
            inventory_item_id: string
            quantity: number
            unit: string
            type: string
        }> = []

        if (!isNa) {
            if (ingredients.length === 0) {
                const confirmed = window.confirm(
                    tr('recipe_modal.validation.confirm_empty_save', { name: item.name })
                )
                if (!confirmed) return
            }

            for (const ing of ingredients) {
                const cleanUnit = String(ing.unit || '').trim()
                if (!cleanUnit) {
                    alert(tr('recipe_modal.validation.missing_unit', { name: ing.name }))
                    return
                }

                if (!ing.is_packaging) {
                    const rawStr = String(ing.quantity ?? '').trim()
                    const qVal = rawStr === '' ? NaN : Number(rawStr)
                    const invalidFood = itemIsModifier
                        ? !Number.isFinite(qVal) || qVal === 0
                        : !Number.isFinite(qVal) || qVal <= 0
                    if (invalidFood) {
                        alert(
                            tr(
                                itemIsModifier
                                    ? 'recipe_modal.validation.invalid_mod_qty'
                                    : 'recipe_modal.validation.invalid_food_qty',
                                { name: ing.name }
                            )
                        )
                        return
                    }
                    payloadIngredients.push({
                        inventory_item_id: ing.inventory_item_id,
                        quantity: qVal,
                        unit: cleanUnit,
                        type: ing.food_type || 'food',
                    })
                } else {
                    const selectedChannels = COGS_CHANNELS.filter((ch) => Boolean(ing.channels?.[ch.key]))
                    if (selectedChannels.length === 0) {
                        alert(tr('recipe_modal.validation.missing_channel', { name: ing.name }))
                        return
                    }
                    for (const ch of selectedChannels) {
                        const rawChannelVal = ing.channelQty?.[ch.key]
                        const qtyStr =
                            rawChannelVal !== undefined && rawChannelVal !== null
                                ? String(rawChannelVal).trim()
                                : String(ing.quantity ?? '').trim()
                        const chQty = qtyStr === '' ? NaN : Number(qtyStr)
                        if (!Number.isFinite(chQty) || chQty <= 0) {
                            alert(
                                tr('recipe_modal.validation.invalid_channel_qty', {
                                    channel: tr(ch.labelKey),
                                    name: ing.name,
                                })
                            )
                            return
                        }
                        payloadIngredients.push({
                            inventory_item_id: ing.inventory_item_id,
                            quantity: chQty,
                            unit: cleanUnit,
                            type: ch.dbType,
                        })
                    }
                }
            }
        }

        setSaving(true)
        try {
            const headers = getAuthHeaders({ 'Content-Type': 'application/json' })
            const res = await fetch('/api/inventory/recipes', {
                method: 'POST',
                headers,
                signal: AbortSignal.timeout(25_000),
                body: JSON.stringify({
                    toast_guid: item.guid,
                    recipe_na: isNa,
                    ingredients: payloadIngredients,
                }),
            })

            const resData = await res.json().catch(() => ({}))
            if (!res.ok) {
                throw new Error(resData?.error || tr('recipe_modal.validation.save_failed'))
            }

            // La receta principal YA se guardó atómicamente en DB: refrescar la tabla padre sin importar reglas secundarias
            onSaveSuccess()

            // Solo guardar reglas automáticas cuando NO está marcado N/A
            if (!isNa && automationRules.length > 0) {
                try {
                    const rulesRes = await fetch('/api/inventory/recipe-automation-rules', {
                        method: 'PUT',
                        headers,
                        signal: AbortSignal.timeout(20_000),
                        body: JSON.stringify({
                            toast_guid: item.guid,
                            rules: automationRules.map((rule) => ({
                                rule_type: rule.rule_type,
                                config: rule.config || {},
                                enabled: rule.enabled !== false,
                            })),
                        }),
                    })
                    if (!rulesRes.ok) {
                        const rulesErr = await rulesRes.json().catch(() => ({}))
                        alert(
                            tr('recipe_modal.rules.save_error_partial', {
                                msg: rulesErr?.error || `HTTP ${rulesRes.status}`,
                            })
                        )
                    }
                } catch (rulesEx: any) {
                    alert(
                        tr('recipe_modal.rules.save_error_partial', {
                            msg: rulesEx?.message || 'Network error',
                        })
                    )
                }
            }

            if (Array.isArray(resData.warnings) && resData.warnings.length > 0) {
                alert(
                    `${tr('recipe_modal.validation.anomalies_title')}\n\n${resData.warnings.join('\n\n')}\n\n${tr('recipe_modal.validation.anomalies_footer')}`
                )
            }

            onClose()
        } catch (e: any) {
            alert(tr('recipe_modal.validation.save_error', { msg: e?.message || 'Unknown error' }))
        } finally {
            setSaving(false)
        }
    }

    const isPartyTray = Boolean(item && !itemIsModifier && isPartyTrayMenuItem(item.name, item.guid))

    const getRowSummaryCost = (ing: any): { min: number; max: number; hasRange: boolean; single: number } => {
        if (ing.is_packaging) {
            const activeChs = COGS_CHANNELS.filter((ch) => Boolean(ing.channels?.[ch.key]))
            if (activeChs.length === 0) {
                return { min: 0, max: 0, hasRange: false, single: 0 }
            }
            const costs = activeChs.map((ch) => {
                const rawCh = ing.channelQty?.[ch.key]
                const qStr = rawCh !== undefined && rawCh !== null ? String(rawCh).trim() : ''
                const q = qStr === '' ? 0 : Number(qStr)
                return calculateIngredientCost(Number.isFinite(q) && q > 0 ? q : 0, ing.unit, ing, ch.dbType)
            })
            const min = Math.min(...costs)
            const max = Math.max(...costs)
            return { min, max, hasRange: Math.abs(max - min) > 0.0001, single: max }
        }
        const qStr = String(ing.quantity ?? '').trim()
        const qNum = qStr === '' ? 0 : Number(qStr)
        const safeFoodQty = Number.isFinite(qNum) && (itemIsModifier || qNum >= 0) ? qNum : 0
        const c = calculateIngredientCost(safeFoodQty, ing.unit, ing, ing.food_type || 'food')
        return { min: c, max: c, hasRange: false, single: c }
    }

    const totals = useMemo(() => {
        let foodTotal = 0
        const chTotals: Record<ChannelKey, number> = {
            dine_in: 0,
            takeout: 0,
            drive_thru: 0,
            delivery: 0,
        }
        let hasAnyPackagingRow = false

        for (const ing of ingredients) {
            if (!ing.is_packaging) {
                const qStr = String(ing.quantity ?? '').trim()
                const qNum = qStr === '' ? 0 : Number(qStr)
                const safeFoodQty = Number.isFinite(qNum) && (itemIsModifier || qNum >= 0) ? qNum : 0
                foodTotal += calculateIngredientCost(safeFoodQty, ing.unit, ing, ing.food_type || 'food')
            } else {
                hasAnyPackagingRow = true
                for (const ch of COGS_CHANNELS) {
                    if (!ing.channels?.[ch.key]) continue
                    const rawCh = ing.channelQty?.[ch.key]
                    const qStr = rawCh !== undefined && rawCh !== null ? String(rawCh).trim() : ''
                    const q = qStr === '' ? 0 : Number(qStr)
                    chTotals[ch.key] += calculateIngredientCost(
                        Number.isFinite(q) && q > 0 ? q : 0,
                        ing.unit,
                        ing,
                        ch.dbType
                    )
                }
            }
        }

        const maxPkg = Math.max(chTotals.dine_in, chTotals.takeout, chTotals.drive_thru, chTotals.delivery)
        const worstTotal = foodTotal + maxPkg
        const validPrice = Number.isFinite(itemPrice) && itemPrice > 0 ? itemPrice : 0
        const fcPct = validPrice > 0 && foodTotal > 0 ? (foodTotal / validPrice) * 100 : null
        const marginPct = validPrice > 0 && foodTotal > 0 ? ((validPrice - worstTotal) / validPrice) * 100 : null
        const netProfit = validPrice > 0 && foodTotal > 0 ? validPrice - worstTotal : null

        return { foodTotal, chTotals, maxPkg, worstTotal, hasAnyPackagingRow, validPrice, fcPct, marginPct, netProfit }
    }, [ingredients, itemIsModifier, itemPrice])

    const renderIngredientRow = (ing: any) => {
        const isPackaging = Boolean(ing.is_packaging)
        const usageSelectValue = isPackaging ? 'packaging' : (ing.food_type || 'food')
        const rowCost = getRowSummaryCost(ing)
        const unitOptions = buildSmartUnitOptions(ing)
        const parsedPurchaseCost = Number(ing.purchase_unit_cost)
        const hasValidPrice = Number.isFinite(parsedPurchaseCost) && parsedPurchaseCost > 0
        const parsedYield = Number(ing.yield_percent)
        const showYieldLoss = !isPackaging && usageSelectValue !== 'raw' && Number.isFinite(parsedYield) && parsedYield > 0 && parsedYield < 100
        const yieldLossDisplay = showYieldLoss ? Number((100 - parsedYield).toFixed(1)) : 0
        const activeChannelCount = isPackaging ? COGS_CHANNELS.filter((ch) => Boolean(ing.channels?.[ch.key])).length : 0

        return (
            <div
                key={ing.rowKey}
                className={`p-3 rounded-lg border transition-all ${
                    isPackaging
                        ? 'bg-indigo-50/40 dark:bg-indigo-950/30 border-indigo-200 dark:border-indigo-800/70'
                        : 'bg-white dark:bg-slate-800/50 border-slate-200 dark:border-slate-700'
                }`}
            >
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                            <p className="font-medium text-sm text-slate-800 dark:text-white truncate">{ing.name}</p>
                            {ing.sku && (
                                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300">
                                    {ing.sku}
                                </span>
                            )}
                            <span
                                className={`text-[10px] px-1.5 py-0.5 rounded font-semibold ${
                                    ing.is_bodega
                                        ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300'
                                        : 'bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-300'
                                }`}
                            >
                                {ing.is_bodega ? tr('recipe_modal.badge_bodega') : tr('recipe_modal.badge_restaurant')}
                            </span>
                        </div>
                        <div className="flex flex-wrap gap-2 text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {hasValidPrice ? (
                                <span>
                                    {tr('recipe_modal.ingredient_cost_label')} ${parsedPurchaseCost.toFixed(2)} /{' '}
                                    {ing.quantity_per_unit || 1} {ing.unit_measure || ing.unit_type || 'pza'}
                                </span>
                            ) : (
                                <span className="text-rose-600 dark:text-rose-400 font-semibold">
                                    ⚠️ {tr('recipe_modal.missing_price_tag')}
                                </span>
                            )}
                            {showYieldLoss && (
                                <span className="text-amber-600 dark:text-amber-400 font-medium">
                                    • {tr('recipe_modal.yield_loss_label')} {yieldLossDisplay}%
                                </span>
                            )}
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={() => removeIngredient(ing.rowKey)}
                        aria-label={tr('recipe_modal.delete_aria')}
                        title={tr('recipe_modal.delete_aria')}
                        className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-md transition-colors"
                    >
                        <Trash2 size={16} />
                    </button>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                    {/* Tipo de Uso */}
                    <div className="flex items-center gap-1.5">
                        <label
                            htmlFor={`usage-${ing.rowKey}`}
                            className="text-xs font-medium text-slate-500 dark:text-slate-400"
                        >
                            {tr('recipe_modal.field_usage')}
                        </label>
                        <select
                            id={`usage-${ing.rowKey}`}
                            value={usageSelectValue}
                            onChange={(e) => updateIngredientUsage(ing.rowKey, e.target.value)}
                            className="px-2 py-1 text-xs font-semibold rounded border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100"
                        >
                            <option value="food">{tr('recipe_modal.usage_food')}</option>
                            <option value="raw">{tr('recipe_modal.usage_raw')}</option>
                            <option value="cooked">{tr('recipe_modal.usage_cooked')}</option>
                            <option value="packaging">{tr('recipe_modal.usage_packaging')}</option>
                        </select>
                    </div>

                    {/* Cantidad (maestra para comida o empaque uniforme) y Unidad */}
                    <div className="flex items-center gap-1.5">
                        <label
                            htmlFor={`qty-${ing.rowKey}`}
                            className="text-xs font-medium text-slate-500 dark:text-slate-400"
                        >
                            {tr('recipe_modal.field_qty')}
                        </label>
                        <input
                            id={`qty-${ing.rowKey}`}
                            type="number"
                            step="any"
                            min={itemIsModifier && !isPackaging ? undefined : '0'}
                            value={ing.quantity}
                            onChange={(e) => updateIngredient(ing.rowKey, 'quantity', e.target.value)}
                            className="w-20 px-2 py-1 text-sm border rounded bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-600 text-slate-900 dark:text-white font-mono text-center"
                        />
                        <select
                            aria-label={tr('recipe_modal.field_unit')}
                            value={ing.unit}
                            onChange={(e) => updateIngredient(ing.rowKey, 'unit', e.target.value)}
                            className="px-2 py-1 text-sm border rounded bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-600 text-slate-900 dark:text-white"
                        >
                            {unitOptions.map((u) => (
                                <option key={u} value={u}>
                                    {u}
                                </option>
                            ))}
                        </select>
                    </div>

                    {/* Costo estimado de la fila */}
                    <div className="ml-auto text-right">
                        <span
                            className={`text-sm font-mono font-bold ${
                                rowCost.single < 0
                                    ? 'text-blue-600 dark:text-blue-400'
                                    : 'text-emerald-600 dark:text-emerald-400'
                            }`}
                        >
                            {rowCost.hasRange
                                ? `${formatSignedUSD(rowCost.min, { decimals: 3 })}–${formatSignedUSD(rowCost.max, { decimals: 3 })}`
                                : formatSignedUSD(rowCost.single, { decimals: 3 })}
                        </span>
                    </div>
                </div>

                {/* Canales independientes para Empaque */}
                {isPackaging && (
                    <div className="mt-3 pt-2 border-t border-indigo-200/70 dark:border-indigo-800/70">
                        <p className="text-[11px] font-bold text-indigo-700 dark:text-indigo-300 mb-1.5">
                            {tr('recipe_modal.channel_hint')}
                        </p>
                        <div className="flex flex-wrap gap-2">
                            {COGS_CHANNELS.map((ch) => {
                                const checked = Boolean(ing.channels?.[ch.key])
                                const chVal = ing.channelQty?.[ch.key] ?? ing.quantity
                                const chLabel = tr(ch.labelKey)
                                return (
                                    <div
                                        key={ch.key}
                                        className={`inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded border transition-colors ${
                                            checked
                                                ? `${ch.activeBg} ${ch.activeBorder} ${ch.activeText} font-semibold`
                                                : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
                                        }`}
                                    >
                                        <label className="inline-flex items-center gap-1 cursor-pointer select-none">
                                            <input
                                                type="checkbox"
                                                checked={checked}
                                                onChange={() => toggleChannel(ing.rowKey, ch.key)}
                                                className="rounded text-indigo-600 focus:ring-0"
                                            />
                                            <span>
                                                {ch.icon} {chLabel}
                                            </span>
                                        </label>
                                        {checked && (
                                            <input
                                                type="number"
                                                step="any"
                                                min="0"
                                                value={chVal}
                                                onChange={(e) => updateChannelQty(ing.rowKey, ch.key, e.target.value)}
                                                aria-label={tr('recipe_modal.channel_qty_title', { channel: chLabel })}
                                                title={tr('recipe_modal.channel_qty_title', { channel: chLabel })}
                                                className="w-16 px-1.5 py-0.5 text-xs font-mono text-center rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-white"
                                            />
                                        )}
                                    </div>
                                )
                            })}
                        </div>
                        {activeChannelCount === 0 && (
                            <p className="text-[11px] text-rose-600 dark:text-rose-400 font-bold mt-1.5">
                                {tr('recipe_modal.channel_required_error')}
                            </p>
                        )}
                    </div>
                )}
            </div>
        )
    }

    return (
        <AnimatePresence>
            {isOpen && item && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
                    onClick={() => {
                        if (!saving) onClose()
                    }}
                >
                    <motion.div
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="recipe-modal-title"
                        initial={{ opacity: 0, scale: 0.95 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.95 }}
                        onClick={(e) => e.stopPropagation()}
                        className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden border border-slate-200 dark:border-slate-700"
                    >
                        {/* Header */}
                        <div className="p-5 sm:p-6 border-b border-slate-200 dark:border-slate-800 flex justify-between items-start gap-3 bg-slate-50 dark:bg-slate-800/50">
                            <div className="min-w-0">
                                <h2
                                    id="recipe-modal-title"
                                    className="text-lg sm:text-xl font-bold text-slate-800 dark:text-white flex flex-wrap items-center gap-2"
                                >
                                    <span>🧾 {tr('recipe_modal.title_prefix')}</span>
                                    <span className="truncate">{item.name}</span>
                                    {itemIsModifier && (
                                        <span className="text-xs px-2 py-0.5 rounded bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-200 font-semibold">
                                            {tr('menu_catalog.badges.mod')}
                                        </span>
                                    )}
                                </h2>
                                <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                                    {tr('recipe_modal.subtitle')}
                                </p>
                            </div>
                            <button
                                type="button"
                                disabled={saving}
                                onClick={onClose}
                                aria-label={tr('recipe_modal.close_aria')}
                                className="p-2 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-full transition-colors disabled:opacity-40"
                            >
                                <X size={20} className="text-slate-500 dark:text-slate-300" />
                            </button>
                        </div>

                        {/* Body */}
                        <div className="p-5 sm:p-6 overflow-y-auto flex-1 space-y-5">
                            {/* Banner de error de carga (bloquea Guardar para proteger recetas existentes) */}
                            {loadError && (
                                <div className="p-4 bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-xl flex flex-wrap items-center justify-between gap-3">
                                    <div className="text-sm text-rose-800 dark:text-rose-200">
                                        <p className="font-bold">⚠️ {tr('recipe_modal.load_error')}</p>
                                        <p className="text-xs font-mono opacity-80 mt-0.5">{loadError}</p>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={loadRecipeData}
                                        className="px-3 py-1.5 text-xs font-bold bg-rose-600 hover:bg-rose-700 text-white rounded-lg flex items-center gap-1.5"
                                    >
                                        <RefreshCw size={14} /> {tr('recipe_modal.retry')}
                                    </button>
                                </div>
                            )}

                            {/* Desglose Dinámico por Carne (Double Meat / Extra Carne) */}
                            {item && (() => {
                                const dynSpec = getDynamicMeatModifierSpec(item.name, item.group_name, item.guid, itemIsModifier)
                                if (!dynSpec) return null
                                const invByIdLocal = new Map<string, any>(availableItems.map((a) => [a.id, a]))
                                const portionLabel = language === 'en' ? dynSpec.portionLabelEn : dynSpec.portionLabelEs
                                const scopeLabel = language === 'en' ? dynSpec.parentScopeEn : dynSpec.parentScopeEs
                                const rows = ACTIVE_PROTEIN_LIST.map((p) => {
                                    const inv = invByIdLocal.get(p.id)
                                    const pDynSpec = getDynamicMeatModifierSpec(item.name, item.group_name, item.guid, itemIsModifier, p.key)
                                    const scoopSpec = getProteinScoopSpec(p.key)
                                    const portionOz = pDynSpec ? pDynSpec.portionOz : scoopSpec.tacoOz
                                    const scoopStamp =
                                        Math.abs(portionOz - scoopSpec.tacoOz * 3) < 0.05
                                            ? `3×${scoopSpec.scoopStampSmall}`
                                            : Math.abs(portionOz - scoopSpec.tacoOz) < 0.05
                                                ? scoopSpec.scoopStampSmall
                                                : Math.abs(portionOz - scoopSpec.meatOnlyOz) < 0.05
                                                    ? `2×${scoopSpec.scoopStampLarge}`
                                                    : scoopSpec.scoopStampLarge
                                    const cost = inv ? calculateIngredientCost(portionOz, 'oz', inv, 'cooked') : 0
                                    const validPrice = Number.isFinite(itemPrice) && itemPrice > 0 ? itemPrice : 0
                                    const fcPct = validPrice > 0 && cost > 0 ? (cost / validPrice) * 100 : null
                                    const profit = validPrice > 0 && cost > 0 ? validPrice - cost : null
                                    return { ...p, portionOz, scoopStamp, cost, fcPct, profit, hasInv: Boolean(inv) }
                                }).filter((r) => r.hasInv).sort((a, b) => a.cost - b.cost)

                                return (
                                    <div className="p-4 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-xl space-y-3 text-xs text-amber-950 dark:text-amber-100">
                                        <div>
                                            <p className="font-bold text-sm">
                                                {tr('recipe_modal.dynamic_meat.title', { portion: portionLabel })}
                                            </p>
                                            <p className="mt-1 leading-relaxed text-amber-900 dark:text-amber-200">
                                                {tr('recipe_modal.dynamic_meat.explanation', { portion: portionLabel })}
                                            </p>
                                            <p className="mt-1 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                                                {tr('recipe_modal.dynamic_meat.scope_label')} {scopeLabel}
                                            </p>
                                        </div>
                                        {rows.length > 0 && (
                                            <div className="overflow-x-auto rounded-lg border border-amber-200 dark:border-amber-800/80 bg-white dark:bg-slate-900">
                                                <table className="w-full text-left text-xs">
                                                    <thead className="bg-amber-100/60 dark:bg-amber-900/40 text-amber-900 dark:text-amber-200 uppercase text-[10px] font-bold">
                                                        <tr>
                                                            <th className="px-3 py-2">{tr('recipe_modal.dynamic_meat.col_meat')}</th>
                                                            <th className="px-3 py-2 text-center">{tr('recipe_modal.dynamic_meat.col_portion')}</th>
                                                            <th className="px-3 py-2 text-right">{tr('recipe_modal.dynamic_meat.col_cost')}</th>
                                                            <th className="px-3 py-2 text-center">{tr('recipe_modal.dynamic_meat.col_fc')}</th>
                                                            <th className="px-3 py-2 text-right">{tr('recipe_modal.dynamic_meat.col_profit')}</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody className="divide-y divide-amber-100 dark:divide-slate-800">
                                                        {rows.map((r) => {
                                                            const roundedFc = r.fcPct !== null ? Number(r.fcPct.toFixed(1)) : null
                                                            const status = roundedFc !== null ? getFoodCostStatus(roundedFc) : null
                                                            return (
                                                                <tr key={r.id} className="text-slate-800 dark:text-slate-200">
                                                                    <td className="px-3 py-1.5 font-semibold">{r.label}</td>
                                                                    <td className="px-3 py-1.5 text-center font-mono text-slate-600 dark:text-slate-300">
                                                                        +{r.portionOz.toFixed(1)} oz{' '}
                                                                        <span className="text-[10px] text-slate-400">({r.scoopStamp})</span>
                                                                    </td>
                                                                    <td className="px-3 py-1.5 text-right font-mono font-bold">
                                                                        ${r.cost.toFixed(2)}
                                                                    </td>
                                                                    <td className="px-3 py-1.5 text-center">
                                                                        {roundedFc !== null && status ? (
                                                                            <span
                                                                                className={`px-1.5 py-0.5 rounded font-mono font-bold text-[11px] ${
                                                                                    status === 'critical'
                                                                                        ? 'bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300'
                                                                                        : status === 'warning'
                                                                                            ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300'
                                                                                            : 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                                                                                }`}
                                                                            >
                                                                                {roundedFc.toFixed(1)}%
                                                                            </span>
                                                                        ) : (
                                                                            <span className="text-slate-400">-</span>
                                                                        )}
                                                                    </td>
                                                                    <td className="px-3 py-1.5 text-right font-mono font-bold">
                                                                        {r.profit !== null ? (
                                                                            <span className={r.profit < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}>
                                                                                {formatSignedUSD(r.profit)}
                                                                            </span>
                                                                        ) : (
                                                                            <span className="text-slate-400">-</span>
                                                                        )}
                                                                    </td>
                                                                </tr>
                                                            )
                                                        })}
                                                    </tbody>
                                                </table>
                                            </div>
                                        )}
                                    </div>
                                )
                            })()}

                            {/* Guía Oficial Party Trays */}
                            {isPartyTray && (() => {
                                const groupLower = String(item.group_name || '').toLowerCase()
                                const isDeliveryCh = /3rd\s*party|delivery|uber|door|grub/.test(groupLower)
                                const ptSize = resolvePartyTraySizeWithChannel({
                                    itemName: item.name,
                                    unitPrice: itemPrice,
                                    toastGuid: item.guid,
                                    isDeliveryChannel: isDeliveryCh,
                                })
                                const ptGuide = PARTY_TRAY_GUIDELINES[ptSize]
                                const ptDozens = getPartyTrayDozenCounts(ptGuide)
                                const ptFoodTrays = getPartyTrayFoodTrayAllocation(ptSize)
                                const cateringBoxes = ptSize === '15-20' || ptSize === '20-25' ? 1 : 2
                                const panLabel = (size: 'full' | 'half' | 'third') =>
                                    size === 'full'
                                        ? tr('recipe_modal.party_tray.pan_full')
                                        : size === 'half'
                                            ? tr('recipe_modal.party_tray.pan_half')
                                            : tr('recipe_modal.party_tray.pan_third')
                                return (
                                    <div className="p-4 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 rounded-xl space-y-2 text-xs text-emerald-900 dark:text-emerald-200">
                                        <p className="font-bold text-sm">
                                            {tr('recipe_modal.party_tray.title', { size: ptSize })}
                                        </p>
                                        <p className="text-[11px] bg-emerald-100/70 dark:bg-emerald-900/40 px-2.5 py-1.5 rounded-lg border border-emerald-300/60 dark:border-emerald-700/60">
                                            ℹ️ {tr('recipe_modal.party_tray.virtual_notice')}
                                        </p>
                                        <p>
                                            <strong>{tr('recipe_modal.party_tray.food_label')}</strong>{' '}
                                            {ptGuide.meatLbs} {tr('recipe_modal.party_tray.meat_unit')}, {ptGuide.riceLbs}{' '}
                                            {tr('recipe_modal.party_tray.rice_unit')}, {ptGuide.beansLbs}{' '}
                                            {tr('recipe_modal.party_tray.beans_unit')}, {ptGuide.aguaGallons}{' '}
                                            {tr('recipe_modal.party_tray.agua_unit')},{' '}
                                            {tr('recipe_modal.party_tray.tortillas_text', {
                                                cornDz: ptDozens.cornDozens,
                                                cornPacks: ptDozens.cornPacks,
                                                flourDz: ptDozens.flourDozens,
                                                flourPacks: ptDozens.flourPacks,
                                            })}
                                            , {ptGuide.salsaRojaPacks} {tr('recipe_modal.party_tray.salsa_red')},{' '}
                                            {ptGuide.salsaVerdePacks} {tr('recipe_modal.party_tray.salsa_green')},{' '}
                                            {ptGuide.mixtaBags} {tr('recipe_modal.party_tray.mixta')}, {ptGuide.limeBags}{' '}
                                            {tr('recipe_modal.party_tray.lime')}, {ptGuide.jalapenoOz}{' '}
                                            {tr('recipe_modal.party_tray.jalapeno')}.
                                        </p>
                                        <p>
                                            <strong>{tr('recipe_modal.party_tray.trays_label')}</strong>{' '}
                                            {ptFoodTrays.counts.full > 0 ? `${ptFoodTrays.counts.full}× ${panLabel('full')}` : ''}
                                            {ptFoodTrays.counts.full > 0 && ptFoodTrays.counts.half > 0 ? ' + ' : ''}
                                            {ptFoodTrays.counts.half > 0 ? `${ptFoodTrays.counts.half}× ${panLabel('half')}` : ''}
                                            {ptFoodTrays.counts.third > 0 ? ` + ${ptFoodTrays.counts.third}× ${panLabel('third')}` : ''},{' '}
                                            {tr('recipe_modal.party_tray.tortilla_pairs_note')}, {ptGuide.aguaGallons}×{' '}
                                            {tr('recipe_modal.party_tray.empty_gallons')}, {ptGuide.plates}{' '}
                                            {tr('recipe_modal.party_tray.plates')}, {ptGuide.forks}{' '}
                                            {tr('recipe_modal.party_tray.forks')}, {ptGuide.spoons}{' '}
                                            {tr('recipe_modal.party_tray.spoons')}, {ptGuide.cups}{' '}
                                            {tr('recipe_modal.party_tray.cups')}, {ptGuide.napkinPacks}{' '}
                                            {tr('recipe_modal.party_tray.napkin_packs')}, 1×{' '}
                                            {tr('recipe_modal.party_tray.cutlery_bag')}, {cateringBoxes}×{' '}
                                            {tr('recipe_modal.party_tray.catering_box')}, 3×{' '}
                                            {tr('recipe_modal.party_tray.serving_spoons')}.
                                        </p>
                                    </div>
                                )
                            })()}

                            {/* Toggle N/A */}
                            <div className="flex flex-wrap items-center gap-3 p-3 bg-slate-100 dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700">
                                <input
                                    type="checkbox"
                                    id="recipe_na"
                                    checked={isNa}
                                    onChange={(e) => setIsNa(e.target.checked)}
                                    className="w-5 h-5 rounded text-slate-600 focus:ring-slate-500 cursor-pointer"
                                />
                                <label
                                    htmlFor="recipe_na"
                                    className="text-sm font-medium text-slate-700 dark:text-slate-200 cursor-pointer select-none"
                                >
                                    {tr('recipe_modal.na_label')}
                                </label>
                                <span className="text-xs text-slate-500 dark:text-slate-400 sm:ml-auto">
                                    {tr('recipe_modal.na_desc')}
                                </span>
                            </div>

                            {itemIsModifier && !isNa && (
                                <p className="text-xs text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 rounded-lg px-3 py-2">
                                    ℹ️ {tr('recipe_modal.modifier_neg_hint')}
                                </p>
                            )}

                            {/* Buscador de insumos */}
                            {!isNa && !loadError && (
                                <div className="relative">
                                    <label
                                        htmlFor="recipe-ingredient-search"
                                        className="block text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5"
                                    >
                                        {tr('recipe_modal.search_label')}
                                    </label>
                                    <div className="relative">
                                        <Search className="absolute left-3 top-2.5 text-slate-400" size={18} />
                                        <input
                                            id="recipe-ingredient-search"
                                            type="text"
                                            placeholder={tr('recipe_modal.search_placeholder')}
                                            value={searchTerm}
                                            onChange={(e) => setSearchTerm(e.target.value)}
                                            className="w-full pl-10 pr-9 py-2 bg-slate-100 dark:bg-slate-800 border-transparent focus:border-blue-500 focus:bg-white dark:focus:bg-slate-900 text-slate-900 dark:text-white rounded-xl transition-all outline-none border"
                                        />
                                        {searchTerm && (
                                            <button
                                                type="button"
                                                onClick={() => setSearchTerm('')}
                                                aria-label={tr('recipe_modal.clear_search')}
                                                className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                                            >
                                                <X size={16} />
                                            </button>
                                        )}
                                    </div>

                                    {trimmedQuery && (
                                        <div className="mt-1.5 bg-white dark:bg-slate-800 rounded-xl shadow-lg border border-slate-200 dark:border-slate-700 max-h-56 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-700/60">
                                            {searchResults.length === 0 ? (
                                                <div className="px-4 py-3 text-xs text-slate-500 dark:text-slate-400">
                                                    {tr('recipe_modal.no_results', { q: trimmedQuery })}
                                                </div>
                                            ) : (
                                                searchResults.map((res) => {
                                                    const costVal = Number(res.purchase_unit_cost || 0)
                                                    return (
                                                        <button
                                                            key={res.id}
                                                            type="button"
                                                            onClick={() => addIngredient(res)}
                                                            className="w-full text-left px-4 py-2.5 hover:bg-blue-50 dark:hover:bg-slate-700 flex items-center justify-between gap-2 text-sm transition-colors"
                                                        >
                                                            <div className="min-w-0">
                                                                <span className="font-medium text-slate-800 dark:text-slate-100 block truncate">
                                                                    {res.name}
                                                                </span>
                                                                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                                                                    {res.sku ? `${res.sku} · ` : ''}
                                                                    {res.quantity_per_unit || 1} {res.unit_measure || res.unit_type || 'pza'}
                                                                    {costVal > 0 ? ` · $${costVal.toFixed(2)}` : ''}
                                                                </span>
                                                            </div>
                                                            <div className="flex items-center gap-1.5 shrink-0">
                                                                {costVal <= 0 && (
                                                                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-300">
                                                                        {tr('recipe_modal.badge_zero_cost')}
                                                                    </span>
                                                                )}
                                                                <span
                                                                    className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                                                                        res.is_bodega
                                                                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300'
                                                                            : 'bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-300'
                                                                    }`}
                                                                >
                                                                    {res.is_bodega
                                                                        ? tr('recipe_modal.badge_bodega')
                                                                        : tr('recipe_modal.badge_restaurant')}
                                                                </span>
                                                            </div>
                                                        </button>
                                                    )
                                                })
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* Lista de ingredientes actuales */}
                            {loading ? (
                                <SurpriseLoader size="sm" message={tr('recipe_modal.loading_data')} />
                            ) : isNa ? (
                                <div className="text-center py-10 border-2 border-dashed border-slate-200 dark:border-slate-700 rounded-xl text-slate-400">
                                    <p className="text-sm">{tr('recipe_modal.na_notice')}</p>
                                </div>
                            ) : loadError ? null : ingredients.length === 0 ? (
                                <div className="text-center py-10 border-2 border-dashed border-slate-200 dark:border-slate-700 rounded-xl text-slate-400">
                                    <p className="text-sm">{tr('recipe_modal.empty_list')}</p>
                                </div>
                            ) : (
                                <div className="space-y-3">{ingredients.map(renderIngredientRow)}</div>
                            )}

                            {/* Reglas automáticas de consumo */}
                            {!isNa && !loadError && automationRules.length > 0 && (
                                <div className="pt-4 border-t border-slate-200 dark:border-slate-700 space-y-2.5">
                                    <div>
                                        <p className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                                            {tr('recipe_modal.rules.title')}
                                        </p>
                                        <p className="text-xs text-slate-500 dark:text-slate-400">
                                            {tr('recipe_modal.rules.subtitle')}
                                        </p>
                                        <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5">
                                            {tr('recipe_modal.rules.beta_note')}
                                        </p>
                                    </div>
                                    {automationRules.map((rule) => (
                                        <div
                                            key={rule.rule_type}
                                            className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-2"
                                        >
                                            <label className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-100 cursor-pointer">
                                                <input
                                                    type="checkbox"
                                                    checked={rule.enabled !== false}
                                                    onChange={(e) =>
                                                        updateAutomationRule(rule.rule_type, { enabled: e.target.checked })
                                                    }
                                                />
                                                <span>
                                                    {rule.rule_type === 'historical_allocation'
                                                        ? tr('recipe_modal.rules.historical_label')
                                                        : rule.rule_type === 'special_request_protein_mix'
                                                            ? tr('recipe_modal.rules.protein_mix_label')
                                                            : rule.rule_type}
                                                </span>
                                            </label>
                                            <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 cursor-pointer">
                                                <input
                                                    type="checkbox"
                                                    checked={rule.config?.fallback_equal_split !== false}
                                                    onChange={(e) =>
                                                        updateAutomationRule(rule.rule_type, {
                                                            fallback_equal_split: e.target.checked,
                                                        })
                                                    }
                                                />
                                                <span>{tr('recipe_modal.rules.fallback_note')}</span>
                                            </label>
                                        </div>
                                    ))}
                                </div>
                            )}

                            {/* Resumen de Costos y Food Cost % en vivo (oculto si N/A o error de carga) */}
                            {!isNa && !loadError && ingredients.length > 0 && (() => {
                                const fcStatus = totals.fcPct !== null ? getFoodCostStatus(totals.fcPct) : null
                                const fcColor =
                                    fcStatus === 'critical'
                                        ? 'text-rose-600 dark:text-rose-400'
                                        : fcStatus === 'warning'
                                            ? 'text-amber-600 dark:text-amber-400'
                                            : 'text-emerald-600 dark:text-emerald-400'
                                return (
                                    <div className="pt-4 border-t border-slate-200 dark:border-slate-700 space-y-2.5">
                                        <div className="flex flex-wrap justify-between items-center gap-2">
                                            <span className="font-semibold text-sm text-slate-700 dark:text-slate-300">
                                                {tr('recipe_modal.footer.total_label')}
                                            </span>
                                            <span className="text-xl font-bold font-mono text-slate-900 dark:text-white">
                                                {formatSignedUSD(totals.worstTotal, { decimals: 3 })}
                                            </span>
                                        </div>
                                        <div className="flex flex-wrap justify-between items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                                            <span>
                                                {tr('recipe_modal.footer.food_label')}{' '}
                                                <strong className="font-mono text-slate-800 dark:text-slate-200">
                                                    {formatSignedUSD(totals.foodTotal, { decimals: 3 })}
                                                </strong>{' '}
                                                · {tr('recipe_modal.footer.max_pkg_label')}{' '}
                                                <strong className="font-mono text-indigo-700 dark:text-indigo-300">
                                                    {formatSignedUSD(totals.maxPkg, { decimals: 3 })}
                                                </strong>
                                            </span>
                                            {totals.validPrice > 0 && (
                                                <div className="flex flex-wrap items-center gap-3">
                                                    <span>
                                                        {tr('recipe_modal.footer.menu_price_label')}{' '}
                                                        <strong className="font-mono text-slate-800 dark:text-slate-200">
                                                            ${totals.validPrice.toFixed(2)}
                                                        </strong>
                                                    </span>
                                                    {totals.fcPct !== null && (
                                                        <span>
                                                            {tr('recipe_modal.footer.live_fc_label')}{' '}
                                                            <strong className={`font-mono ${fcColor}`}>
                                                                {totals.fcPct.toFixed(1)}%
                                                            </strong>
                                                        </span>
                                                    )}
                                                    {totals.marginPct !== null && totals.netProfit !== null && (
                                                        <span>
                                                            {tr('recipe_modal.footer.live_margin_label')}{' '}
                                                            <strong
                                                                className={`font-mono ${
                                                                    totals.netProfit < 0
                                                                        ? 'text-rose-600 dark:text-rose-400'
                                                                        : 'text-emerald-600 dark:text-emerald-400'
                                                                }`}
                                                            >
                                                                {totals.marginPct.toFixed(1)}% (
                                                                {formatSignedUSD(totals.netProfit)})
                                                            </strong>
                                                        </span>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                        {totals.hasAnyPackagingRow && (
                                            <div className="flex flex-wrap gap-2 text-[11px] font-mono">
                                                {COGS_CHANNELS.map((ch) => (
                                                    <span
                                                        key={ch.key}
                                                        className={`px-2 py-0.5 rounded border ${ch.activeBg} ${ch.activeBorder} ${ch.activeText}`}
                                                    >
                                                        {ch.icon} {tr(ch.labelKey)}: ${totals.chTotals[ch.key].toFixed(3)}
                                                    </span>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                )
                            })()}
                        </div>

                        {/* Footer */}
                        <div className="p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 flex justify-end gap-3">
                            <button
                                type="button"
                                disabled={saving}
                                onClick={onClose}
                                className="px-4 py-2 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg font-medium transition-colors disabled:opacity-40"
                            >
                                {tr('recipe_modal.footer.cancel_btn')}
                            </button>
                            <button
                                type="button"
                                onClick={handleSave}
                                disabled={saving || loading || Boolean(loadError)}
                                className="px-6 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-bold shadow-lg shadow-blue-500/20 flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed transition-all"
                            >
                                <Save size={18} />
                                {saving
                                    ? tr('recipe_modal.footer.saving_btn')
                                    : tr('recipe_modal.footer.save_btn')}
                            </button>
                        </div>
                    </motion.div>
                </div>
            )}
        </AnimatePresence>
    )
}
