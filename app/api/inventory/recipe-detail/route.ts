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
 *   - [2026-12-02] Paridad 100% con `food-cost/route.ts`: soporte opcional `startDate`/`endDate` vía `inventory_price_history`
 *     (con caché acotada por fecha), `nonGrillSideExtraIngredients` (Milanesa/Salchicha/Jamón), mezcla empírica autoservicio
 *     `AGUA_FRESCA_EMPIRICAL_MIX`, deducciones `"No ..."` (TVF parity), fallback `3b` de sub-tacos en `Taco Plate`,
 *     limpieza NFD/`(...)` en fallback por nombre, fix `type: 'raw'` en proteínas sustitutas Extra/Half + Half Meat legacy,
 *     y soporte para la fila sintética `delivery-armor-catering-box-231880`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { calculateRecipeCost } from '@/lib/inventory/costs'
import { buildPartyTrayVirtualIngredients, isPartyTrayMenuItem } from '@/lib/inventory/party-tray-guidelines'
import { ACTIVE_DAILY_ORDER_ITEM_IDS } from '@/lib/inventory/daily-order-consumption-engine'
import {
    DELIVERY_ARMOR_CATERING_BOX_DISPLAY_NAME,
    DELIVERY_ARMOR_CATERING_BOX_FALLBACK_COST,
    DELIVERY_ARMOR_CATERING_BOX_PMIX_GUID,
    PARTY_TRAY_CATERING_BOX_ITEM_ID,
} from '@/lib/inventory/delivery-catering-boxes-cogs'
import { addDaysIso, buildLAInstant, isValidIsoDate } from '@/lib/inventory/food-cost-sales-resolver'
import { ACTIVE_PROTEIN_IDS, detectNonGrillSideProteinKind, parseProteinAllocation } from '@/lib/inventory/meat-allocation'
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

const HALF_MEAT_MAPPING: Record<string, string> = {
    'ed889228-98e7-4c49-bc46-8e0718ec1fcf': ACTIVE_PROTEIN_IDS.asada,    // Half Asada (In Store)
    'b52ffce5-cc66-4930-bb96-70891c41643e': ACTIVE_PROTEIN_IDS.buche,    // Half Buche (In Store)
    'ac491d8e-07a9-4d1d-b8dc-9b4bbe2c0ed3': ACTIVE_PROTEIN_IDS.cabeza,   // Half Cabeza (In Store)
    '443938bb-ec20-4a64-9fa3-91d4f89de0a5': ACTIVE_PROTEIN_IDS.carnitas, // Half Carnitas (In Store)
    '6d1bfd79-8c97-4c81-8e03-729fa08ecc75': ACTIVE_PROTEIN_IDS.chorizo,  // Half Chorizo (In Store)
    'fbe42d67-a0f8-481f-bb28-e1717075c290': ACTIVE_PROTEIN_IDS.lengua,   // Half Lengua (In Store)
    '8717b04b-62c0-4276-96e9-d86430b32b64': ACTIVE_PROTEIN_IDS.pastor,   // Half Pastor (In Store)
    '37c0cb59-fa76-4b81-b327-cd96784d9f78': ACTIVE_PROTEIN_IDS.pollo,    // Half Pollo (In Store)
}

const SUB_TACO_GUIDS = new Set<string>([
    '6141b8b8-8707-4632-a837-81cfccffc0e6', // Taco Asada
    'a29735c2-48a6-4f65-86c1-e2f27614f718', // Taco Pastor
    '87bbf158-caf5-4d15-b747-d8af3185c802', // Taco Pollo
    '2073726e-5ec6-417d-a6d2-ae367e663c04', // Taco Cabeza
    '24d8b7d3-a261-42a3-bdbb-d44345d51548', // Taco Lengua
    'f6c84203-de05-485b-b1db-c80ff297d211', // Taco Chorizo
    '51886888-6e37-477b-8147-9741c7145d0b', // Taco Carnitas
    'f97a828f-18d0-48aa-ad0d-2b26d0ff59a1', // Taco Buche
    '7b591175-fa2c-455a-83cf-2627cd11fcad', // Taco Vegetariano
    '805f478f-ccde-4f29-9382-cf2fbd52fb81', // Taco Asada (alt)
    'b269208e-224e-4d32-b6b6-b5348a4e60e6', // Taco Pastor (alt)
    'cf155144-c32d-4e59-a8de-2df89174e5af', // Taco Pollo (alt)
    '7a6f5b1f-0ae1-4f32-b12b-db59a4f7ae2b', // Taco Cabeza (alt)
    'd2cc407f-0e92-4fd3-8dcd-2b9f80e95ef9', // Taco Lengua (alt)
    '8d294851-8467-4f2f-8516-3a257a8dc303', // Taco Chorizo (alt)
    '1bf17785-6d16-453f-b456-4ba6db53ad32', // Taco Carnitas (alt)
    '51e161dc-41cb-4c5c-a3a4-4b16f936bbad', // Taco Buche (alt)
    '5bcb26d6-53ee-4c9c-9f72-bf66faba53bd', // Taco Vegetariano (alt)
])

const AGUA_FRESCA_EMPIRICAL_MIX: ReadonlyArray<{ id: string; share: number }> = [
    { id: ACTIVE_DAILY_ORDER_ITEM_IDS.horchata, share: 0.516 },  // 001W Horchata (51.6%)
    { id: ACTIVE_DAILY_ORDER_ITEM_IDS.jamaica, share: 0.233 },   // 003W Jamaica (23.3%)
    { id: ACTIVE_DAILY_ORDER_ITEM_IDS.pina, share: 0.154 },      // 004W Piña (15.4%)
    { id: ACTIVE_DAILY_ORDER_ITEM_IDS.tamarindo, share: 0.097 }, // 002W Tamarindo (9.7%)
]
const AGUA_FRESCA_ITEM_IDS = new Set<string>(AGUA_FRESCA_EMPIRICAL_MIX.map((a) => a.id))
const GENERIC_HORCHATA_SELF_SERVE_GUIDS = new Set<string>([
    '9b752302-33fb-4994-b592-92775203d772', // Medium Horchata
    '04c3493c-4f2c-4e95-b3ba-6872acaf2846', // Large Horchata (primary)
    '717ae4d3-04a7-4a24-83f7-e89111102a1e', // Large Horchata (alt)
])
const GALLON_AGUA_GUIDS = new Set<string>([
    '213d3816-21f2-4297-9d79-82c9a79069d9', // Gallon Agua
    '439d0ba1-cbca-4f78-a1db-122e26ee26ee', // Gallon Agua Fresca
])

const NO_QUESO_FRESCO_MOD_GUID = '88c87efd-953c-417b-9c04-b3bc18849be2'
const NO_MODIFIER_DEDUCTION_RULES: ReadonlyArray<{
    itemIds: readonly string[]
    explicitGuids?: ReadonlySet<string>
    pattern: RegExp
}> = [
    {
        itemIds: [ACTIVE_DAILY_ORDER_ITEM_IDS.quesoFresco],
        explicitGuids: new Set([NO_QUESO_FRESCO_MOD_GUID]),
        pattern: /^(?:no|sin)\s+queso\s+fresco\b/,
    },
    {
        itemIds: [ACTIVE_DAILY_ORDER_ITEM_IDS.aguacate],
        pattern: /^(?:no|sin)\s+(?:guacamole|guac|aguacate|avocado)\b/,
    },
    {
        itemIds: [ACTIVE_DAILY_ORDER_ITEM_IDS.arroz],
        pattern: /^(?:no|sin)\s+(?:rice|arroz)\b|^solo\s+frijol(?:es)?\b|^meat\s*only\b/,
    },
    {
        itemIds: [ACTIVE_DAILY_ORDER_ITEM_IDS.crema],
        pattern: /^(?:no|sin)\s+(?:sour\s*cream|crema)\b/,
    },
    {
        itemIds: [ACTIVE_DAILY_ORDER_ITEM_IDS.frijolMolido, ACTIVE_DAILY_ORDER_ITEM_IDS.frijolEntero],
        pattern: /^(?:no|sin)\s+(?:(?:refried\s+)?beans?|frijol(?:es)?)\b|^solo\s+arroz\b|^meat\s*only\b/,
    },
    {
        itemIds: [ACTIVE_DAILY_ORDER_ITEM_IDS.quesoRayado],
        pattern: /^(?:no|sin)\s+(?:jack(?:\s+cheese)?|cheese|queso(?!\s+fresco|\s+amarillo|\s+cotija))\b/,
    },
    {
        itemIds: [ACTIVE_DAILY_ORDER_ITEM_IDS.quesoCotija],
        pattern: /^(?:no|sin)\s+(?:cotija(?:\s+cheese)?|cheese|queso(?!\s+fresco|\s+amarillo|\s+jack))\b/,
    },
    {
        itemIds: [ACTIVE_DAILY_ORDER_ITEM_IDS.amarilloCheese],
        pattern: /^(?:no|sin)\s+(?:nacho\s+cheese|queso\s+amarillo|amarillo\s+cheese|cheese|queso(?!\s+fresco|\s+cotija|\s+jack))\b/,
    },
    {
        itemIds: [ACTIVE_DAILY_ORDER_ITEM_IDS.mayonesa],
        pattern: /^(?:no|sin)\s+(?:mayo(?:nnaise)?|mayonesa)\b/,
    },
]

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
const PRICE_HISTORY_CACHE_MAX = 12
const priceHistoryCache = new Map<string, { expiresAt: number; prices: Map<string, { price: number; qty?: number }> }>()
const priceHistoryInFlight = new Map<string, Promise<Map<string, { price: number; qty?: number }>>>()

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
                    const key = normalizeModLookupText(entry.name)
                    if (key) {
                        if (!menuGuidByLowerName.has(key)) menuGuidByLowerName.set(key, [])
                        menuGuidByLowerName.get(key)!.push(entry.guid)
                    }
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

async function getHistoricalPriceMapForDate(
    supabase: any,
    pricingEndDate: string
): Promise<Map<string, { price: number; qty?: number }>> {
    const cached = priceHistoryCache.get(pricingEndDate)
    if (cached && cached.expiresAt > Date.now()) {
        return cached.prices
    }
    const existing = priceHistoryInFlight.get(pricingEndDate)
    if (existing) return existing

    const loader = (async () => {
        const targetDate = buildLAInstant(addDaysIso(pricingEndDate, 1), 5, 59).toISOString()
        const historyData = await fetchAllRows<any>((from, to) =>
            supabase
                .from('inventory_price_history')
                .select('inventory_item_id, purchase_unit_cost, quantity_per_unit, effective_date')
                .lte('effective_date', targetDate)
                .order('effective_date', { ascending: false })
                .order('id', { ascending: false })
                .range(from, to)
        )
        const latestValidPrices = new Map<string, { price: number; qty?: number }>()
        for (const h of historyData) {
            const priceNum = Number(h.purchase_unit_cost)
            if (!latestValidPrices.has(h.inventory_item_id) && Number.isFinite(priceNum) && priceNum > 0) {
                latestValidPrices.set(h.inventory_item_id, {
                    price: priceNum,
                    qty: h.quantity_per_unit && Number(h.quantity_per_unit) > 0 ? Number(h.quantity_per_unit) : undefined,
                })
            }
        }
        if (priceHistoryCache.size >= PRICE_HISTORY_CACHE_MAX) {
            const oldestKey = priceHistoryCache.keys().next().value
            if (oldestKey !== undefined) priceHistoryCache.delete(oldestKey)
        }
        priceHistoryCache.set(pricingEndDate, {
            expiresAt: Date.now() + CATALOG_CACHE_TTL_MS,
            prices: latestValidPrices,
        })
        return latestValidPrices
    })()

    priceHistoryInFlight.set(pricingEndDate, loader)
    try {
        return await loader
    } finally {
        if (priceHistoryInFlight.get(pricingEndDate) === loader) {
            priceHistoryInFlight.delete(pricingEndDate)
        }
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
        const startDateParam = (request.nextUrl.searchParams.get('startDate') || '').trim()
        const endDateParam = (request.nextUrl.searchParams.get('endDate') || '').trim()
        const pricingEndDate = isValidIsoDate(endDateParam)
            ? endDateParam
            : isValidIsoDate(startDateParam)
                ? startDateParam
                : null

        if (!guid) {
            return NextResponse.json({ error: 'Missing guid' }, { status: 400 })
        }

        const supabase = await getSupabaseAdminClient()

        // 1. Reuse 3-min TTL cached catalog snapshot (eliminates 3,121-row scan on every UI click)
        const {
            recipesData,
            inventoryData: rawInvList,
            menuItemsByGuid,
            menuItemNameByGuid,
            menuGuidByLowerName,
        } = await getCachedCatalogSnapshot(supabase)

        // 1b. Aplicar precios históricos ("La Máquina del Tiempo") si se proporcionó startDate/endDate
        const historicalPriceMap = pricingEndDate
            ? await getHistoricalPriceMapForDate(supabase, pricingEndDate)
            : null
        const invList: InventoryItem[] = historicalPriceMap && historicalPriceMap.size > 0
            ? rawInvList.map((item) => {
                  const hist = historicalPriceMap.get(item.id)
                  return hist
                      ? {
                            ...item,
                            purchase_unit_cost: hist.price,
                            quantity_per_unit: hist.qty ?? item.quantity_per_unit,
                        }
                      : item
              })
            : rawInvList

        const itemMap = new Map<string, InventoryItem>(invList.map(i => [i.id, i]))

        // 1c. Soporte fila sintética de Entrega Blindada (`delivery-armor-catering-box-231880`)
        if (guid === DELIVERY_ARMOR_CATERING_BOX_PMIX_GUID) {
            const cateringBoxItem = itemMap.get(PARTY_TRAY_CATERING_BOX_ITEM_ID)
            const hasValidPrice = Boolean(cateringBoxItem && Number(cateringBoxItem.purchase_unit_cost) > 0)
            const rawUnitCost = hasValidPrice
                ? Number(cateringBoxItem!.purchase_unit_cost) /
                  Math.max(1, Number(cateringBoxItem!.quantity_per_unit || 1))
                : DELIVERY_ARMOR_CATERING_BOX_FALLBACK_COST
            const boxUnitCost = Number(rawUnitCost.toFixed(4))
            return NextResponse.json({
                has_recipe: true,
                match_method: 'delivery_armor_catering_box',
                pricing_mode: pricingEndDate ? 'historical' : 'current',
                pricing_date: pricingEndDate,
                total_cost: boxUnitCost,
                food_cost: 0,
                packaging_cost: boxUnitCost,
                missing_prices: hasValidPrice ? 0 : 1,
                breakdown: [
                    {
                        inventoryItemId: PARTY_TRAY_CATERING_BOX_ITEM_ID,
                        itemName: cateringBoxItem?.name || DELIVERY_ARMOR_CATERING_BOX_DISPLAY_NAME,
                        quantity: 1,
                        unit: 'pza',
                        type: 'cogs_delivery',
                        yieldPercent: 100,
                        cost: boxUnitCost,
                        isMissingPrice: !hasValidPrice,
                    },
                ],
            })
        }

        const requestedMeta = menuItemsByGuid.get(guid)
        if (requestedMeta?.recipe_na) {
            return NextResponse.json({
                has_recipe: false,
                recipe_na: true,
                pricing_mode: pricingEndDate ? 'historical' : 'current',
                pricing_date: pricingEndDate,
                breakdown: [],
                total_cost: 0,
                food_cost: 0,
                packaging_cost: 0,
                match_method: 'recipe_na',
                missing_prices: 0,
            })
        }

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

        // 4. Fallback: name-based match (NFD + remoción de sufijos `(...)`) & Party Tray detection
        const findRecipeByNormalizedName = (rawName: string): Recipe | undefined => {
            const exactNorm = normalizeModLookupText(rawName)
            const strippedLastParen = normalizeModLookupText(rawName.replace(/\s*\(.*\)\s*$/, ''))
            const strippedAllParens = normalizeModLookupText(
                rawName.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ')
            )
            for (const candKey of [exactNorm, strippedLastParen, strippedAllParens]) {
                if (!candKey) continue
                const candidateGuids = menuGuidByLowerName.get(candKey) || []
                const matchedGuid = candidateGuids.find((cand) => recipeMap.has(cand))
                if (matchedGuid) return recipeMap.get(matchedGuid)
            }
            return undefined
        }

        const effectiveItemName = itemName || requestedMeta?.name || ''
        const requestedNameLower = effectiveItemName.toLowerCase()
        const isPotentialPartyTray = !requestedMeta?.is_modifier && isPartyTrayMenuItem(effectiveItemName, guid)

        if (!recipe && !isPotentialPartyTray && effectiveItemName) {
            const matchedByName = findRecipeByNormalizedName(effectiveItemName)
            if (matchedByName) {
                recipe = matchedByName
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
                isDeliveryChannel: allowedCogsType === 'cogs_delivery' || /\bonline\b/i.test(diningOptionParam),
                modifierTexts: modNames,
                inventoryItems: invList,
            })
            recipe = { id: 'virtual-party-tray', toast_menu_item_guid: guid, ingredients: virtualParty.ingredients }
            matchMethod = 'party_tray_heuristic'
            skipModCostCalculation = true
        }

        // 5. Dynamic Protein Allocation (Half Meat EN/ES, Extra Meat, Carne Dorada, Meat Only, Catering lb Meat)
        //    + nonGrillSideExtraIngredients (Milanesa / Salchicha / Jamón) + fix 'raw' en sustitutos
        let finalRecipe: Recipe = recipe!
        const activeProteinIds = new Set<string>(Object.values(ACTIVE_PROTEIN_IDS))
        const isTacoPlateItem = /\btaco\s*plate\b/i.test(effectiveItemName)
        const proteinAllocation = !isPartyTray && !isTacoPlateItem && recipe && effectiveItemName
            ? parseProteinAllocation(effectiveItemName, recipe.ingredients)
            : null
        const nonGrillSideKind =
            !isPartyTray && /side\s*(?:order\s*)?carne/i.test(effectiveItemName)
                ? detectNonGrillSideProteinKind(effectiveItemName)
                : null
        const nonGrillSideExtraIngredients: Recipe['ingredients'] =
            nonGrillSideKind === 'milanesa'
                ? [{ inventory_item_id: ACTIVE_DAILY_ORDER_ITEM_IDS.milanesa, quantity: 3, unit: 'pza', type: 'food' }]
                : nonGrillSideKind === 'salchicha'
                    ? [{ inventory_item_id: ACTIVE_DAILY_ORDER_ITEM_IDS.salchicha, quantity: 2.3, unit: 'oz', type: 'food' }]
                    : nonGrillSideKind === 'jamon'
                        ? [{ inventory_item_id: ACTIVE_DAILY_ORDER_ITEM_IDS.jamon, quantity: 4.2, unit: 'oz', type: 'food' }]
                        : []

        if (proteinAllocation && recipe) {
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
                            // Solo preservar 'raw' si es la misma proteína cruda de la receta base (desayunos de Chorizo);
                            // proteínas sustitutas o extras (ej. Extra/Half Asada sobre Chorizo) siempre aplican merma ('cooked').
                            type: existingSameProtein?.type || 'cooked',
                        }
                    }),
                    ...nonGrillSideExtraIngredients,
                ]
            }
        } else if (!isPartyTray && recipe && nonGrillSideExtraIngredients.length > 0) {
            finalRecipe = {
                ...recipe,
                ingredients: [
                    ...recipe.ingredients.filter(ing => !activeProteinIds.has(ing.inventory_item_id)),
                    ...nonGrillSideExtraIngredients,
                ],
            }
        }

        // 5a. Aguas Frescas: mezcla empírica autoservicio (51.6/23.3/15.4/9.7%) en For Here / To Go y Gallon Agua sin sabor
        if (!isPartyTray && finalRecipe) {
            const normItemNameForAgua = normalizeModLookupText(effectiveItemName)
            const isSelfServeCupChannel =
                allowedCogsType === 'cogs_dine_in' || allowedCogsType === 'cogs_takeout'
            const isGenericHorchataCup =
                isSelfServeCupChannel &&
                (GENERIC_HORCHATA_SELF_SERVE_GUIDS.has(guid) || /^(?:medium|large)\s+horchata\b/.test(normItemNameForAgua))

            if (isGenericHorchataCup) {
                const existingAguaIng = finalRecipe.ingredients.find((ing) => AGUA_FRESCA_ITEM_IDS.has(ing.inventory_item_id))
                const netLiquidOz =
                    existingAguaIng && Number(existingAguaIng.quantity) > 0
                        ? Number(existingAguaIng.quantity)
                        : /^medium\b/.test(normItemNameForAgua)
                            ? 14
                            : 20
                finalRecipe = {
                    ...finalRecipe,
                    ingredients: [
                        ...finalRecipe.ingredients.filter((ing) => !AGUA_FRESCA_ITEM_IDS.has(ing.inventory_item_id)),
                        ...AGUA_FRESCA_EMPIRICAL_MIX.map((m) => ({
                            inventory_item_id: m.id,
                            quantity: Number((netLiquidOz * m.share).toFixed(4)),
                            unit: 'oz' as const,
                            type: 'food' as const,
                        })),
                    ],
                }
            } else if (GALLON_AGUA_GUIDS.has(guid) || /^gallon\s+agua\b/.test(normItemNameForAgua)) {
                const hasFlavorModRecipe = modifiers.some((mg) => {
                    const mr = recipeMap.get(mg)
                    return Boolean(mr && mr.ingredients.some((ing) => AGUA_FRESCA_ITEM_IDS.has(ing.inventory_item_id)))
                })
                const hasBaseAguaIng = finalRecipe.ingredients.some((ing) => AGUA_FRESCA_ITEM_IDS.has(ing.inventory_item_id))
                if (!hasFlavorModRecipe && !hasBaseAguaIng) {
                    const explicitFlavorId =
                        /\bhorchata\b/.test(normItemNameForAgua)
                            ? ACTIVE_DAILY_ORDER_ITEM_IDS.horchata
                            : /\bjamaica\b/.test(normItemNameForAgua)
                                ? ACTIVE_DAILY_ORDER_ITEM_IDS.jamaica
                                : /\bpina\b/.test(normItemNameForAgua)
                                    ? ACTIVE_DAILY_ORDER_ITEM_IDS.pina
                                    : /\btamarindo\b/.test(normItemNameForAgua)
                                        ? ACTIVE_DAILY_ORDER_ITEM_IDS.tamarindo
                                        : null
                    const gallonFoodIngs = explicitFlavorId
                        ? [{ inventory_item_id: explicitFlavorId, quantity: 128, unit: 'oz' as const, type: 'food' as const }]
                        : AGUA_FRESCA_EMPIRICAL_MIX.map((m) => ({
                              inventory_item_id: m.id,
                              quantity: Number((128 * m.share).toFixed(4)),
                              unit: 'oz' as const,
                              type: 'food' as const,
                          }))
                    finalRecipe = {
                        ...finalRecipe,
                        ingredients: [...finalRecipe.ingredients, ...gallonFoodIngs],
                    }
                }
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

        // 5c. Legacy "Half Meat" substitutions (cuando proteinAllocation es null, topado contra quantity y sin heredar 'raw')
        if (!proteinAllocation && !isPartyTray && !skipModCostCalculation && recipe && modifiers.length > 0 && quantity > 0) {
            const halfModsFound = modifiers.filter((g) => g in HALF_MEAT_MAPPING)
            const cappedHalfCount = Math.min(halfModsFound.length, quantity)
            if (cappedHalfCount > 0) {
                const primaryMeatIng = recipe.ingredients.find((ing) => activeProteinIds.has(ing.inventory_item_id))
                if (primaryMeatIng) {
                    const halfScale = cappedHalfCount / halfModsFound.length
                    const portionsToRemove = cappedHalfCount * 0.5
                    const primarySpec = getProteinScoopSpec(primaryMeatIng.inventory_item_id)
                    const isPrimaryLb = String(primaryMeatIng.unit || '').trim().toLowerCase() === 'lb'
                    const primaryQtyOz = isPrimaryLb
                        ? Number(primaryMeatIng.quantity || 0) * 16
                        : Number(primaryMeatIng.quantity || 0)
                    const isWeighedLbDish = primaryQtyOz > primarySpec.meatOnlyOz * 1.25
                    const isSmallScoopDish = primaryQtyOz <= Math.max(primarySpec.tacoOz * 1.4, 2.0)
                    const isDoubleLargeDish = !isWeighedLbDish && primaryQtyOz >= primarySpec.burritoOz * 1.75

                    const deltaIngredients: Recipe['ingredients'] = [
                        {
                            ...primaryMeatIng,
                            quantity: -(Number(primaryMeatIng.quantity || 0) * portionsToRemove),
                        },
                    ]
                    halfModsFound.forEach((modGuid) => {
                        const subProteinId = HALF_MEAT_MAPPING[modGuid]
                        const subSpec = getProteinScoopSpec(subProteinId)
                        const subHalfQty = (isWeighedLbDish
                            ? Number(primaryMeatIng.quantity || 0) * 0.5
                            : (() => {
                                const subBaseOz = isSmallScoopDish
                                    ? subSpec.tacoOz
                                    : isDoubleLargeDish
                                        ? subSpec.meatOnlyOz
                                        : subSpec.burritoOz
                                return isPrimaryLb ? (subBaseOz * 0.5) / 16 : subBaseOz * 0.5
                            })()) * halfScale
                        const existingSubProtein = recipe.ingredients.find(
                            (ing) => ing.inventory_item_id === subProteinId
                        )
                        deltaIngredients.push({
                            inventory_item_id: subProteinId,
                            quantity: subHalfQty,
                            unit: primaryMeatIng.unit,
                            type: isWeighedLbDish ? (existingSubProtein?.type || 'cooked') : 'cooked',
                        })
                    })

                    const validDeltaIngs = deltaIngredients.filter((ing) => itemMap.has(ing.inventory_item_id))
                    const deltaRes = calculateRecipeCost(
                        { id: 'half-meat-legacy-delta', toast_menu_item_guid: guid, ingredients: deltaIngredients },
                        invList,
                        undefined,
                        itemMap
                    )
                    const perUnitFoodDelta = deltaRes.foodCost / quantity
                    totalFoodCost += perUnitFoodDelta
                    totalCost += perUnitFoodDelta
                    deltaRes.breakdown.forEach((b, dIdx) => {
                        aggregatedBreakdown.push({
                            ...b,
                            itemName: `[Half] ${b.itemName}`,
                            quantity: Number((b.quantity / quantity).toFixed(4)),
                            cost: Number((b.cost / quantity).toFixed(4)),
                            type: validDeltaIngs[dIdx]?.type || 'cooked',
                        })
                    })
                }
            }
        }

        // 6. Integrate Modifiers (paridad con food-cost/route.ts: tope por qty, escalado 3x en Taco Plate y sin doble empaque en sub-tacos)
        const canonicalizeSubTacoKey = (raw: string) =>
            normalizeModLookupText(raw)
                .replace(/\s*\(in\s+store\)\s*/g, '')
                .replace(/\bchicken\b/g, 'pollo')
                .replace(/\b(?:vegetar\w*|veggie|vegie)\b/g, 'vegetariano')
                .trim()

        const isTacoPlate = isTacoPlateItem
        let tacoPlateDoubleShare = 0
        let tacoPlateDoradaShare = 0
        if (!skipModCostCalculation && isTacoPlate && quantity > 0) {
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

        let resolvedSubTacoUnits = 0
        const resolvedSubTacoByNormName = new Map<string, number>()

        if (!skipModCostCalculation && modifiers.length > 0) {
            const halfGuids = new Set<string>(Object.keys(HALF_MEAT_MAPPING))

            const isSubTacoModifier = (modGuid: string): boolean => {
                if (!isTacoPlate) return false
                if (SUB_TACO_GUIDS.has(modGuid)) return true
                const meta = menuItemsByGuid.get(modGuid)
                if (!meta) return false
                const gLower = String(meta.group_name || '').toLowerCase()
                const nLower = String(meta.name || '').toLowerCase()
                return gLower.includes('taco plate choice') || /^taco\b/.test(nLower)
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

                if (isSubTaco) {
                    resolvedSubTacoUnits += effectiveCount
                    const subKey = canonicalizeSubTacoKey(menuItemNameByGuid.get(modGuid) || '')
                    if (subKey) {
                        resolvedSubTacoByNormName.set(subKey, (resolvedSubTacoByNormName.get(subKey) || 0) + effectiveCount)
                    }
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

        // 6a. Fallback 3b de sub-tacos en Taco Plate cuando < 3 sub-tacos por plato se resolvieron vía modifier GUIDs
        const expectedSubTacoUnits = quantity * 3
        if (
            !skipModCostCalculation &&
            isTacoPlate &&
            quantity > 0 &&
            resolvedSubTacoUnits < expectedSubTacoUnits - 1e-6
        ) {
            const parenTokens: string[] = []
            for (const m of effectiveItemName.matchAll(/\(([^)]+)\)/g)) {
                m[1].split(',').map((s) => s.trim()).filter(Boolean).forEach((tok) => parenTokens.push(tok))
            }
            const tacoTokens = parenTokens
                .map(canonicalizeSubTacoKey)
                .filter((tok) => /^taco\s+(asada|pastor|pollo|cabeza|lengua|chorizo|carnitas|buche|vegetariano)$/.test(tok))
            const slotMultiplier = tacoTokens.length > 0 && tacoTokens.length < 3 ? (3 / tacoTokens.length) : 1
            const expectedByTok = new Map<string, number>()
            tacoTokens.forEach((tok) => {
                expectedByTok.set(tok, (expectedByTok.get(tok) || 0) + quantity * slotMultiplier)
            })
            let remainingUnresolved = Math.max(0, expectedSubTacoUnits - resolvedSubTacoUnits)
            expectedByTok.forEach((expectedUnits, normalizedTok) => {
                if (remainingUnresolved <= 1e-6) return
                const alreadyResolved = resolvedSubTacoByNormName.get(normalizedTok) || 0
                const effectiveTacoQty = Math.min(remainingUnresolved, Math.max(0, expectedUnits - alreadyResolved))
                if (effectiveTacoQty <= 1e-6) return
                const subTacoRecipe = findRecipeByNormalizedName(normalizedTok)
                if (!subTacoRecipe) return
                remainingUnresolved -= effectiveTacoQty
                const foodOnlyIngs = subTacoRecipe.ingredients.filter((ing) => {
                    const t = String(ing.type || 'cooked').trim().toLowerCase()
                    return t === 'food' || t === 'raw' || t === 'cooked'
                })
                const enrichedIngs = applyTacoPlateSubTacoMeatAddons(foodOnlyIngs)
                const validSubIngs = enrichedIngs.filter((ing) => itemMap.has(ing.inventory_item_id))
                const subRes = calculateRecipeCost(
                    { ...subTacoRecipe, ingredients: enrichedIngs },
                    invList,
                    undefined,
                    itemMap
                )
                const perUnitShare = quantity > 0 ? effectiveTacoQty / quantity : 0
                totalFoodCost += subRes.foodCost * perUnitShare
                totalCost += subRes.foodCost * perUnitShare
                missingPrices += subRes.missingPrices
                subRes.breakdown.forEach((b, sIdx) => {
                    aggregatedBreakdown.push({
                        ...b,
                        itemName: `[Extra] ${b.itemName}`,
                        quantity: Number((b.quantity * perUnitShare).toFixed(4)),
                        cost: Number((b.cost * perUnitShare).toFixed(4)),
                        type: validSubIngs[sIdx]?.type || 'food',
                    })
                })
            })
        }

        // 6b. Deducciones "No ..." (No Queso Fresco, No Aguacate, No Arroz, No Crema, No Frijol, No Cheese/Cotija/Amarillo, No Mayo)
        if (!skipModCostCalculation && finalRecipe && quantity > 0) {
            const nameWithoutInStore = effectiveItemName.replace(/\(\s*in\s+store\s*\)/gi, '')
            const parenNormTokens: string[] = []
            for (const m of nameWithoutInStore.matchAll(/\(([^)]+)\)/g)) {
                for (const rawTok of m[1].split(',')) {
                    const cleanTok = normalizeModLookupText(rawTok)
                    if (cleanTok) parenNormTokens.push(cleanTok)
                }
            }

            const deductedItemIds = new Set<string>()
            for (const rule of NO_MODIFIER_DEDUCTION_RULES) {
                const matchingBaseIngs = finalRecipe.ingredients.filter((ing) => {
                    if (!rule.itemIds.includes(ing.inventory_item_id)) return false
                    if (deductedItemIds.has(ing.inventory_item_id)) return false
                    const t = String(ing.type || 'cooked').trim().toLowerCase()
                    return (t === 'food' || t === 'raw' || t === 'cooked') && Number(ing.quantity) > 0
                })
                if (matchingBaseIngs.length === 0) continue

                let hasDbNegativeModForRule = false
                let removedCount = modifiers.reduce((acc, g) => {
                    const mn = normalizeModLookupText(menuItemNameByGuid.get(g) || '')
                    const matchesRule = Boolean(rule.explicitGuids?.has(g) || (mn && rule.pattern.test(mn)))
                    if (!matchesRule) return acc
                    const existingModRec = recipeMap.get(g)
                    if (
                        existingModRec &&
                        existingModRec.ingredients.some(
                            (ing) => rule.itemIds.includes(ing.inventory_item_id) && Number(ing.quantity) < 0
                        )
                    ) {
                        hasDbNegativeModForRule = true
                        return acc
                    }
                    return acc + 1
                }, 0)

                if (!hasDbNegativeModForRule && removedCount === 0 && parenNormTokens.some((tok) => rule.pattern.test(tok))) {
                    removedCount = quantity
                }

                const cappedRemoved = Math.min(quantity, removedCount)
                if (cappedRemoved > 0) {
                    const validDeductIngs = matchingBaseIngs.filter((ing) => itemMap.has(ing.inventory_item_id))
                    const deductUnitRes = calculateRecipeCost(
                        {
                            id: 'no-modifier-deduction',
                            toast_menu_item_guid: guid,
                            ingredients: matchingBaseIngs,
                        },
                        invList,
                        undefined,
                        itemMap
                    )
                    const share = cappedRemoved / quantity
                    totalFoodCost -= deductUnitRes.foodCost * share
                    totalCost -= deductUnitRes.foodCost * share
                    deductUnitRes.breakdown.forEach((b, dIdx) => {
                        aggregatedBreakdown.push({
                            ...b,
                            itemName: `[Sin] ${b.itemName}`,
                            quantity: Number((-(b.quantity * share)).toFixed(4)),
                            cost: Number((-(b.cost * share)).toFixed(4)),
                            type: validDeductIngs[dIdx]?.type || 'food',
                        })
                    })
                    matchingBaseIngs.forEach((ing) => deductedItemIds.add(ing.inventory_item_id))
                }
            }
        }

        // 6c. Fallback papel WAX (EL1254) si "Partido en Dos" / "Cut in Half" vino solo en el texto sin modifier GUID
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

        const clampedFoodCost = Math.max(0, totalFoodCost)
        const clampedPackagingCost = Math.max(0, totalPackagingCost)
        const clampedTotalCost = clampedFoodCost + clampedPackagingCost

        return NextResponse.json({
            has_recipe: true,
            match_method: matchMethod,
            pricing_mode: pricingEndDate ? 'historical' : 'current',
            pricing_date: pricingEndDate,
            total_cost: Number(clampedTotalCost.toFixed(4)),
            food_cost: Number(clampedFoodCost.toFixed(4)),
            packaging_cost: Number(clampedPackagingCost.toFixed(4)),
            missing_prices: missingPrices,
            breakdown: aggregatedBreakdown
        })

    } catch (e: any) {
        console.error('Recipe Detail API Error:', e)
        return NextResponse.json({ error: e.message }, { status: 500 })
    }
}
