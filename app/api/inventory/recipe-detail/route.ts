/**
 * @module app/api/inventory/recipe-detail
 * @description Devuelve el desglose unitario de receta y empaque (con `type` explícito por insumo)
 *   para platillos de Toast POS, incluyendo recetas virtuales de Party Trays y asignación dinámica de proteínas.
 * @businessRules
 *   - Party Trays usan la guía oficial (`buildPartyTrayVirtualIngredients`): mitad maíz/harina cuando ambos se seleccionan,
 *     charolas térmicas, vasos, cubiertos y servilletas clasificados como `cogs_takeout` y comestibles como `'cooked'` / `'raw'`.
 *   - Cada renglón de `breakdown[]` incluye explícitamente `type: r.type || 'food'` para que `ProductDetailModal`
 *     separe Comida vs Empaque estrictamente por `ing.type.startsWith('cogs_')` (jamás por subcadenas como `"bolsa"`).
 *   - Usa `getSupabaseAdminClient()` con paginación `.order('id').range()` y columnas escalares explícitas tras `verifyStaffAuth` para compatibilidad con RLS y protección de servidor.
 * @dataFlow
 *   Toast item + modifiers + price + dining_option -> `recipes` / `party-tray-guidelines` + `parseProteinAllocation` -> `calculateRecipeCost` -> JSON.
 * @notes
 *   - [2026-11-23] Paginación de `recipes`, `inventory_items` y `toast_menu_items`, `type` incluido en cada elemento de `breakdown[]`,
 *     separación explícita `food_cost` vs `packaging_cost` y paridad con `parseProteinAllocation`.
 *   - [2026-11-30] Endurecimiento DB/API: `force-dynamic`, `maxDuration = 60`, paginación determinista `.range()` sin `SELECT *`,
 *     fragmentación `.in('guid', ...)` en lotes `<= 150`, validación estricta de `quantity` y propagación explícita de errores DB.
 *   - [2026-12-01] Paridad con `food-cost/route.ts` para `Taco Plate` con `Double Meat` (`+spec.tacoOz`) y/o `Carne Dorada`
 *     (`+spec.doradaDeltaOz`) por proteína usando `getProteinScoopSpec` (`lib/inventory/scoop-weights.ts`).
 */

import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { calculateRecipeCost } from '@/lib/inventory/costs'
import { buildPartyTrayVirtualIngredients, isPartyTrayMenuItem } from '@/lib/inventory/party-tray-guidelines'
import { ACTIVE_PROTEIN_IDS, parseProteinAllocation } from '@/lib/inventory/meat-allocation'
import { getProteinScoopSpec } from '@/lib/inventory/scoop-weights'
import {
    applyBurritoCutInHalfFoilReduction,
    computeBurritoCutInHalfContext,
    getBurritoCutInHalfWaxQtyPerUnit,
    resolveCogsTypeForDiningOption,
    WAX_EL1254_ITEM_ID,
} from '@/lib/inventory/recipe-channels'
import { Recipe, InventoryItem } from '@/types/inventory'
import { verifyStaffAuth } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const PAGE_SIZE = 1000
const MAX_PAGES = 20
const MAX_MODIFIER_GUIDS = 500
const CATALOG_CACHE_TTL_MS = 3 * 60 * 1000

const DOUBLE_MEAT_MOD_GUIDS = new Set<string>([
    '3a2da1bd-2591-4913-988c-42c5f6f4ae21', // Double Meat ([Mod] Taco Plate Add Ons)
    '367f25a8-17bf-4415-adf7-2120240513b1', // Double Meat ([Mod] Plato Add Ons)
    'c467971b-e4dd-48b8-852b-aa8440106735', // Extra Carne ([Mod] Plato Extras (In Store))
    '24f6b2aa-eaa4-4257-8097-4665254c1f3f', // Double Meat ([Mod] S.Nachos Extras)
    '1bffc1f3-86d4-4bf2-8121-ae628c2ac8cf', // Double Meat ([Mod] Super Nachos Add Ons)
    '413eecd5-aa63-40b0-b9d5-f5aa7d9288f7', // Double Meat ([Mod] Sope Add Ons)
    'f7200b40-6106-4310-8028-6b182973dd9c', // Double Carne ([Mod] Taco Extras)
])

const CARNE_DORADA_MOD_GUIDS = new Set<string>([
    '809b7c8d-f750-497f-81d6-c702c9ccc869', // Carne Dorada ([Mod] Taco Extras)
    'fca71922-7566-4944-bad9-390ffa9d54c4', // Carne Dorada ([Mod] S.Nachos Extras)
])

function normalizeModLookupText(raw: string): string {
    return String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim()
}

interface RecipeDetailCatalogSnapshot {
    recipesData: any[]
    inventoryData: InventoryItem[]
    menuItemsByGuid: Map<string, { guid: string; name: string; group_name: string | null; is_modifier: boolean; recipe_na: boolean }>
    menuItemNameByGuid: Map<string, string>
    menuGuidByLowerName: Map<string, string[]>
}

let catalogCache: { expiresAt: number; snapshot: RecipeDetailCatalogSnapshot } | null = null
let catalogInFlight: Promise<RecipeDetailCatalogSnapshot> | null = null

async function fetchAllRows<T = any>(
    buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>
): Promise<T[]> {
    const rows: T[] = []
    for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE
        const { data, error } = await buildQuery(from, from + PAGE_SIZE - 1)
        if (error) throw error
        if (!data || data.length === 0) break
        rows.push(...data)
        if (data.length < PAGE_SIZE) break
    }
    return rows
}

async function getCachedCatalogSnapshot(supabase: any): Promise<RecipeDetailCatalogSnapshot> {
    if (catalogCache && catalogCache.expiresAt > Date.now()) {
        return catalogCache.snapshot
    }
    if (!catalogInFlight) {
        catalogInFlight = (async () => {
            const [recipesData, inventoryData, menuData] = await Promise.all([
                fetchAllRows<any>((from, to) =>
                    supabase
                        .from('recipes')
                        .select('id, toast_menu_item_guid, inventory_item_id, quantity, unit, type')
                        .order('id', { ascending: true })
                        .range(from, to)
                ),
                fetchAllRows<any>((from, to) =>
                    supabase
                        .from('inventory_items')
                        .select('id, sku, name, unit_type, unit_measure, quantity_per_unit, purchase_unit_cost, yield_percent')
                        .order('id', { ascending: true })
                        .range(from, to)
                ),
                fetchAllRows<any>((from, to) =>
                    supabase
                        .from('toast_menu_items')
                        .select('guid, name, group_name, is_modifier, recipe_na')
                        .order('guid', { ascending: true })
                        .range(from, to)
                ),
            ])

            const menuItemsByGuid = new Map<string, { guid: string; name: string; group_name: string | null; is_modifier: boolean; recipe_na: boolean }>()
            const menuItemNameByGuid = new Map<string, string>()
            const menuGuidByLowerName = new Map<string, string[]>()

            for (const m of menuData) {
                if (!m?.guid) continue
                const entry = {
                    guid: String(m.guid),
                    name: String(m.name || ''),
                    group_name: m.group_name ? String(m.group_name) : null,
                    is_modifier: Boolean(m.is_modifier),
                    recipe_na: Boolean(m.recipe_na),
                }
                menuItemsByGuid.set(entry.guid, entry)
                if (entry.name) {
                    menuItemNameByGuid.set(entry.guid, entry.name)
                    const key = entry.name.trim().toLowerCase()
                    if (!menuGuidByLowerName.has(key)) menuGuidByLowerName.set(key, [])
                    menuGuidByLowerName.get(key)!.push(entry.guid)
                }
            }

            const snapshot: RecipeDetailCatalogSnapshot = {
                recipesData,
                inventoryData: inventoryData as InventoryItem[],
                menuItemsByGuid,
                menuItemNameByGuid,
                menuGuidByLowerName,
            }
            catalogCache = { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, snapshot }
            return snapshot
        })()
    }
    const loader = catalogInFlight
    try {
        return await loader
    } finally {
        if (catalogInFlight === loader) catalogInFlight = null
    }
}

export async function GET(request: NextRequest) {
    try {
        const auth = await verifyStaffAuth(request)
        if (!auth.authorized) {
            return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
        }

        const guid = request.nextUrl.searchParams.get('guid')
        const itemName = request.nextUrl.searchParams.get('name') || ''
        const quantityParam = request.nextUrl.searchParams.get('quantity')
        const parsedQuantity = quantityParam !== null && quantityParam.trim() !== '' ? Number(quantityParam) : 1
        const quantity = Number.isFinite(parsedQuantity) && parsedQuantity > 0 ? parsedQuantity : 1
        const modifiersParam = request.nextUrl.searchParams.get('modifiers')
        const modifiers = modifiersParam
            ? modifiersParam.split(',').map((s) => s.trim()).filter(Boolean).slice(0, MAX_MODIFIER_GUIDS)
            : []
        const diningOptionParam = request.nextUrl.searchParams.get('dining_option') || ''

        if (!guid) {
            return NextResponse.json({ error: 'Missing guid' }, { status: 400 })
        }

        const supabase = await getSupabaseAdminClient()

        // 1. Reuse 3-min TTL cached catalog snapshot (eliminates 3,121-row scan on every UI click)
        const {
            recipesData,
            inventoryData: invList,
            menuItemsByGuid,
            menuItemNameByGuid,
            menuGuidByLowerName,
        } = await getCachedCatalogSnapshot(supabase)

        const requestedMeta = menuItemsByGuid.get(guid)
        if (requestedMeta?.recipe_na) {
            return NextResponse.json({
                has_recipe: false,
                recipe_na: true,
                breakdown: [],
                total_cost: 0,
                food_cost: 0,
                packaging_cost: 0,
                match_method: 'recipe_na',
                missing_prices: 0,
            })
        }

        const itemMap = new Map<string, InventoryItem>(invList.map(i => [i.id, i]))

        // 2. Determine allowed COGS type based on dining option (4-channel canonical resolver + fallback DT->takeout)
        const resolvedCogsType = resolveCogsTypeForDiningOption(diningOptionParam)
        const allowedCogsType = resolvedCogsType

        const guidsWithExplicitDriveThru = new Set<string>()
        recipesData.forEach((row: any) => {
            const normalizedType = String(row.type || '').trim().toLowerCase()
            if (
                normalizedType === 'cogs_drive_thru' &&
                row.toast_menu_item_guid &&
                itemMap.has(row.inventory_item_id)
            ) {
                guidsWithExplicitDriveThru.add(String(row.toast_menu_item_guid))
            }
        })

        const recipeMap = new Map<string, Recipe>()
        recipesData.forEach((row: any) => {
            const g = row.toast_menu_item_guid
            if (!recipeMap.has(g)) {
                recipeMap.set(g, { id: g, toast_menu_item_guid: g, ingredients: [] })
            }

            const rType = String(row.type || 'food').trim().toLowerCase() || 'food'
            if (rType.startsWith('cogs_')) {
                const effectiveAllowed =
                    allowedCogsType === 'cogs_drive_thru' && !guidsWithExplicitDriveThru.has(String(g))
                        ? 'cogs_takeout'
                        : allowedCogsType
                if (rType !== effectiveAllowed) {
                    return
                }
            }

            recipeMap.get(g)!.ingredients.push({
                inventory_item_id: row.inventory_item_id,
                quantity: row.quantity,
                unit: row.unit,
                type: rType
            })
        })

        // 3. Try direct GUID match
        let recipe = recipeMap.get(guid)
        let matchMethod = 'guid'

        // 4. Fallback: name-based match & Party Tray detection (from cached catalog)
        const effectiveItemName = itemName || requestedMeta?.name || ''
        const requestedNameLower = effectiveItemName.toLowerCase()
        const isPotentialPartyTray = !requestedMeta?.is_modifier && isPartyTrayMenuItem(effectiveItemName, guid)

        if (!recipe && !isPotentialPartyTray && effectiveItemName) {
            const candidateGuids = menuGuidByLowerName.get(effectiveItemName.trim().toLowerCase()) || []
            const matchedGuid = candidateGuids.find((cand) => recipeMap.has(cand))
            if (matchedGuid) {
                recipe = recipeMap.get(matchedGuid)
                matchMethod = 'name_fallback'
            }
        }

        if (!recipe && !isPotentialPartyTray) {
            return NextResponse.json({
                has_recipe: false,
                breakdown: [],
                total_cost: 0,
                food_cost: 0,
                packaging_cost: 0,
                match_method: 'none',
                missing_prices: 0
            })
        }

        const parentNameLower = requestedNameLower
        const isPartyTray15 = parentNameLower.includes('15') && parentNameLower.includes('20') && parentNameLower.includes('people')
        const isPartyTray20 = parentNameLower.includes('20') && parentNameLower.includes('25') && parentNameLower.includes('people')
        const isPartyTray25 = parentNameLower.includes('25') && parentNameLower.includes('30') && parentNameLower.includes('people')
        const isPartyTray30 = parentNameLower.includes('30') && parentNameLower.includes('40') && parentNameLower.includes('people')
        const isPartyTray = isPotentialPartyTray || (!requestedMeta?.is_modifier && (isPartyTray15 || isPartyTray20 || isPartyTray25 || isPartyTray30))

        let skipModCostCalculation = false

        if (isPartyTray) {
            const priceParam = Number(request.nextUrl.searchParams.get('price') || 0)
            const modNames = Array.from(new Set(modifiers))
                .map((g) => menuItemNameByGuid.get(g))
                .filter((n): n is string => Boolean(n))

            const virtualParty = buildPartyTrayVirtualIngredients({
                itemName: effectiveItemName,
                unitPrice: Number.isFinite(priceParam) && priceParam > 0 ? priceParam : 0,
                toastGuid: guid,
                isDeliveryChannel: allowedCogsType === 'cogs_delivery',
                modifierTexts: modNames,
                inventoryItems: invList,
            })
            recipe = { id: 'virtual-party-tray', toast_menu_item_guid: guid, ingredients: virtualParty.ingredients }
            matchMethod = 'party_tray_heuristic'
            skipModCostCalculation = true
        }

        // 5. Dynamic Protein Allocation (Half Meat EN/ES, Extra Meat, Carne Dorada, Meat Only, Catering lb Meat)
        let finalRecipe: Recipe = recipe!
        const activeProteinIds = new Set<string>(Object.values(ACTIVE_PROTEIN_IDS))
        const isTacoPlateItem = /\btaco\s*plate\b/i.test(effectiveItemName)
        const proteinAllocation = !isPartyTray && !isTacoPlateItem && recipe && effectiveItemName
            ? parseProteinAllocation(effectiveItemName, recipe.ingredients)
            : null

        if (proteinAllocation && recipe) {
            const primaryProteinIngredient = recipe.ingredients.find(ing => activeProteinIds.has(ing.inventory_item_id))
            finalRecipe = {
                ...recipe,
                ingredients: [
                    ...recipe.ingredients.filter(ing => !activeProteinIds.has(ing.inventory_item_id)),
                    ...Array.from(proteinAllocation.portionsOz.entries()).map(([inventory_item_id, qtyOz]): Recipe['ingredients'][number] => {
                        const existingSameProtein = recipe.ingredients.find(ing => ing.inventory_item_id === inventory_item_id)
                        return {
                            inventory_item_id,
                            quantity: qtyOz,
                            unit: 'oz',
                            type: existingSameProtein?.type || primaryProteinIngredient?.type || 'cooked'
                        }
                    })
                ]
            }
        }

        // 5b. Regla "Burrito Partido en Dos / Cut in Half": sustituye 721PR aluminio por WAX EL1254
        //     pasando `menuItemNameByGuid` igual que `food-cost/route.ts` para cubrir cualquier GUID alterno.
        const burritoCutCtx =
            !isPartyTray && !skipModCostCalculation
                ? computeBurritoCutInHalfContext({
                      itemName: effectiveItemName,
                      quantity,
                      modifierGuids: modifiers,
                      menuItemNameByGuid,
                      hasModifierWaxCogs: (g) => {
                          const mr = recipeMap.get(g)
                          return Boolean(
                              mr &&
                                  mr.ingredients.some(
                                      (ing) =>
                                          ing.inventory_item_id === WAX_EL1254_ITEM_ID &&
                                          String(ing.type || '').trim().toLowerCase().startsWith('cogs_')
                                  )
                          )
                      },
                  })
                : { cutInHalfUnits: 0, cutInHalfShare: 0, fallbackWaxUnits: 0 }

        if (burritoCutCtx.cutInHalfShare > 0) {
            finalRecipe = {
                ...finalRecipe,
                ingredients: applyBurritoCutInHalfFoilReduction(finalRecipe.ingredients, burritoCutCtx.cutInHalfShare),
            }
        }

        const validBaseIngredients = finalRecipe.ingredients.filter(ing => itemMap.has(ing.inventory_item_id))
        const result = calculateRecipeCost(finalRecipe, invList, undefined, itemMap)

        let totalCost = result.totalCost
        let totalFoodCost = result.foodCost
        let totalPackagingCost = result.packagingCost
        let missingPrices = result.missingPrices

        const aggregatedBreakdown = result.breakdown.map((b, idx) => ({
            ...b,
            type: validBaseIngredients[idx]?.type || 'food'
        }))

        // 6. Integrate Modifiers (paridad con food-cost/route.ts: tope por qty, escalado 3x en Taco Plate y sin doble empaque en sub-tacos)
        if (!skipModCostCalculation && modifiers.length > 0) {
            const halfGuids = new Set([
                'ed889228-98e7-4c49-bc46-8e0718ec1fcf', 'b52ffce5-cc66-4930-bb96-70891c41643e',
                'ac491d8e-07a9-4d1d-b8dc-9b4bbe2c0ed3', '443938bb-ec20-4a64-9fa3-91d4f89de0a5',
                '6d1bfd79-8c97-4c81-8e03-729fa08ecc75', 'fbe42d67-a0f8-481f-bb28-e1717075c290',
                '8717b04b-62c0-4276-96e9-d86430b32b64', '37c0cb59-fa76-4b81-b327-cd96784d9f78'
            ])

            const isTacoPlate = isTacoPlateItem
            const isSubTacoModifier = (modGuid: string): boolean => {
                if (!isTacoPlate) return false
                const meta = menuItemsByGuid.get(modGuid)
                if (!meta) return false
                const gLower = String(meta.group_name || '').toLowerCase()
                const nLower = String(meta.name || '').toLowerCase()
                return gLower.includes('taco plate choice') || /^taco\b/.test(nLower)
            }

            // Paridad exacta con `food-cost/route.ts`: Taco Plate Double Meat (+spec.tacoOz) y Carne Dorada (+spec.doradaDeltaOz) por proteína
            let tacoPlateDoubleShare = 0
            let tacoPlateDoradaShare = 0
            if (isTacoPlate && quantity > 0) {
                const normItemNameForMods = normalizeModLookupText(effectiveItemName)
                const hasDoubleInName = /\b(?:double|doble|extra)\s*(?:meat|carne)\b/.test(normItemNameForMods)
                const doubleModCount = modifiers.reduce((acc, g) => {
                    if (DOUBLE_MEAT_MOD_GUIDS.has(g)) return acc + 1
                    const mn = normalizeModLookupText(menuItemNameByGuid.get(g) || '')
                    return /^(?:double|doble|extra)\s*(?:meat|carne)\b/.test(mn) ? acc + 1 : acc
                }, 0)
                tacoPlateDoubleShare = hasDoubleInName ? 1 : Math.min(quantity, doubleModCount) / quantity

                const hasDoradaInName = /\bcarne\s*dorada\b/.test(normItemNameForMods)
                const doradaModCount = modifiers.reduce((acc, g) => {
                    if (CARNE_DORADA_MOD_GUIDS.has(g)) return acc + 1
                    const mn = normalizeModLookupText(menuItemNameByGuid.get(g) || '')
                    return /\bcarne\s*dorada\b/.test(mn) ? acc + 1 : acc
                }, 0)
                tacoPlateDoradaShare = hasDoradaInName ? 1 : Math.min(quantity, doradaModCount) / quantity
            }
            const applyTacoPlateSubTacoMeatAddons = (
                ingredients: Recipe['ingredients']
            ): Recipe['ingredients'] => {
                if (tacoPlateDoubleShare <= 1e-6 && tacoPlateDoradaShare <= 1e-6) return ingredients
                return ingredients.map((ing) => {
                    if (!activeProteinIds.has(ing.inventory_item_id)) return ing
                    const spec = getProteinScoopSpec(ing.inventory_item_id)
                    const extraOz =
                        spec.tacoOz * tacoPlateDoubleShare + spec.doradaDeltaOz * tacoPlateDoradaShare
                    const isLb = String(ing.unit || '').trim().toLowerCase() === 'lb'
                    const delta = isLb ? extraOz / 16 : extraOz
                    return { ...ing, quantity: Number(ing.quantity || 0) + delta }
                })
            }

            const modCounts = new Map<string, number>()
            for (const g of modifiers) {
                if (halfGuids.has(g)) continue
                modCounts.set(g, (modCounts.get(g) || 0) + 1)
            }

            // Normalizar total de sub-tacos de Taco Plate a exactamente 3 * quantity
            let subTacoScale = 1
            if (isTacoPlate) {
                let rawSubTacoSum = 0
                for (const [g, c] of modCounts.entries()) {
                    if (isSubTacoModifier(g)) rawSubTacoSum += c
                }
                const targetSubTacos = quantity * 3
                if (rawSubTacoSum > 0 && rawSubTacoSum > targetSubTacos) {
                    subTacoScale = targetSubTacos / rawSubTacoSum
                }
            }

            const extraMap = new Map<string, {
                inventoryItemId: string
                itemName: string
                unit: string
                type: string
                yieldPercent: number
                isMissingPrice: boolean
                totalQty: number
                totalCost: number
            }>()

            for (const [modGuid, rawCount] of modCounts.entries()) {
                const modRecipe = recipeMap.get(modGuid)
                if (!modRecipe) continue

                const isSubTaco = isSubTacoModifier(modGuid)
                const effectiveCount = isSubTaco ? rawCount * subTacoScale : Math.min(rawCount, quantity)

                // Si parseProteinAllocation ya manejó Double/Extra meat en itemName, omitir modificadores de carne
                if (proteinAllocation && modRecipe.ingredients.length > 0 && modRecipe.ingredients.some(i => activeProteinIds.has(i.inventory_item_id))) {
                    const lowerName = effectiveItemName.toLowerCase()
                    if (!isTacoPlate && (/\b(?:extra|doble|double)\b/.test(lowerName) || proteinAllocation.portionsOz.size > 0)) {
                        continue
                    }
                }

                // En Taco Plate, si Double Meat / Carne Dorada ya se aplica sobre los sub-tacos, evitar doble conteo de carne en su receta
                if (isTacoPlate && (DOUBLE_MEAT_MOD_GUIDS.has(modGuid) || CARNE_DORADA_MOD_GUIDS.has(modGuid))) {
                    continue
                }

                // En Taco Plate, los sub-tacos NO suman empaque individual (el plato principal ya lleva el empaque completo)
                const baseSubIngs = isSubTaco
                    ? modRecipe.ingredients.filter((ing) => !String(ing.type || '').trim().toLowerCase().startsWith('cogs_'))
                    : modRecipe.ingredients
                const filteredModIngs = isSubTaco ? applyTacoPlateSubTacoMeatAddons(baseSubIngs) : baseSubIngs
                const effectiveModRecipe: Recipe = { ...modRecipe, ingredients: filteredModIngs }
                const validModIngs = filteredModIngs.filter(ing => itemMap.has(ing.inventory_item_id))
                const modRes = calculateRecipeCost(effectiveModRecipe, invList, undefined, itemMap)

                const perUnitShare = quantity > 0 ? (effectiveCount / quantity) : 0
                totalCost += modRes.totalCost * perUnitShare
                totalFoodCost += modRes.foodCost * perUnitShare
                if (!isSubTaco) {
                    totalPackagingCost += modRes.packagingCost * perUnitShare
                }
                missingPrices += modRes.missingPrices

                modRes.breakdown.forEach((modIng, mIdx) => {
                    const ingType = validModIngs[mIdx]?.type || 'food'
                    const mapKey = `${modIng.inventoryItemId}::${ingType}`
                    const existing = extraMap.get(mapKey) || {
                        inventoryItemId: modIng.inventoryItemId,
                        itemName: `[Extra] ${modIng.itemName}`,
                        unit: modIng.unit,
                        type: ingType,
                        yieldPercent: modIng.yieldPercent,
                        isMissingPrice: modIng.isMissingPrice,
                        totalQty: 0,
                        totalCost: 0
                    }

                    existing.totalQty += modIng.quantity * effectiveCount
                    existing.totalCost += modIng.cost * effectiveCount
                    extraMap.set(mapKey, existing)
                })
            }

            Array.from(extraMap.values()).forEach(groupedExtra => {
                const fractionalQty = quantity > 0 ? (groupedExtra.totalQty / quantity) : 0
                const fractionalCost = quantity > 0 ? (groupedExtra.totalCost / quantity) : 0

                aggregatedBreakdown.push({
                    inventoryItemId: groupedExtra.inventoryItemId,
                    itemName: groupedExtra.itemName,
                    quantity: fractionalQty,
                    unit: groupedExtra.unit,
                    type: groupedExtra.type,
                    yieldPercent: groupedExtra.yieldPercent,
                    cost: Number(fractionalCost.toFixed(4)),
                    isMissingPrice: groupedExtra.isMissingPrice
                })
            })
        }

        // 6b. Fallback papel WAX (EL1254) si "Partido en Dos" / "Cut in Half" vino solo en el texto sin modifier GUID
        if (!skipModCostCalculation && burritoCutCtx.fallbackWaxUnits > 0 && itemMap.has(WAX_EL1254_ITEM_ID)) {
            const waxQtyPerUnit = getBurritoCutInHalfWaxQtyPerUnit(diningOptionParam)
            const waxRecipe: Recipe = {
                id: 'burrito-cut-in-half-wax-fallback',
                toast_menu_item_guid: guid,
                ingredients: [
                    {
                        inventory_item_id: WAX_EL1254_ITEM_ID,
                        quantity: waxQtyPerUnit,
                        unit: 'pza',
                        type: allowedCogsType,
                    },
                ],
            }
            const waxRes = calculateRecipeCost(waxRecipe, invList, undefined, itemMap)
            const share = quantity > 0 ? burritoCutCtx.fallbackWaxUnits / quantity : 0
            totalCost += waxRes.totalCost * share
            totalPackagingCost += waxRes.packagingCost * share
            missingPrices += waxRes.missingPrices
            waxRes.breakdown.forEach((b) => {
                aggregatedBreakdown.push({
                    ...b,
                    itemName: `[Extra] ${b.itemName}`,
                    quantity: Number((b.quantity * share).toFixed(4)),
                    cost: Number((b.cost * share).toFixed(4)),
                    type: allowedCogsType,
                })
            })
        }

        return NextResponse.json({
            has_recipe: true,
            match_method: matchMethod,
            total_cost: Number(totalCost.toFixed(4)),
            food_cost: Number(totalFoodCost.toFixed(4)),
            packaging_cost: Number(totalPackagingCost.toFixed(4)),
            missing_prices: missingPrices,
            breakdown: aggregatedBreakdown
        })

    } catch (e: any) {
        console.error('Recipe Detail API Error:', e)
        return NextResponse.json({ error: e.message }, { status: 500 })
    }
}
