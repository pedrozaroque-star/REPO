/**
 * @module api/inventory/recipes
 *
 * @description
 * API para leer y guardar recetas de platillos del menú de Toast POS.
 * Cada receta vincula un platillo (por su Toast GUID) con ingredientes del inventario,
 * especificando cantidades, unidades y tipo (`food`, `raw`, `cooked`, `cogs_dine_in`, `cogs_takeout`, `cogs_drive_thru`, `cogs_delivery`).
 *
 * @businessRules
 * - GET: Retorna los ingredientes de la receta para un GUID de Toast específico ordenados determinísticamente,
 *   incluyendo metadatos del platillo (`recipe_na`, `is_modifier`, `price`).
 * - POST: Reemplaza la receta de forma 100% atómica mediante la función SQL transaccional `save_menu_item_recipe(...)`
 *   (bloqueo `FOR UPDATE` sobre `toast_menu_items` + validación previa de GUID, UUIDs, `unit`, `type` y unicidad).
 * - Modificadores (`is_modifier = true`) permiten cantidades negativas en comida (`food`/`raw`/`cooked`)
 *   para deducciones reales como `Poco Arroz (-2 oz)`, `Poco Frijol (-2 oz)` y `1 Tortilla (-1 pza)`;
 *   platillos regulares y todos los empaques (`cogs_*`) exigen estrictamente `quantity > 0`.
 * - La invalidación de los últimos 7 días laborales LA en `food_cost_daily_cache` ocurre automáticamente
 *   vía trigger `trg_invalidate_fc_cache_on_recipe_change` dentro de la misma transacción.
 * - **Validación post-save (CAPA A / C)**: advierte sobre desajustes de unidades (`pza` vs peso/volumen,
 *   o incompatibilidad dimensional) y costos atípicos escalados contra el precio del platillo.
 *
 * @dataFlow
 * - Lee de: `recipes`, `toast_menu_items`, `inventory_items`
 * - Escribe vía RPC atómica: `public.save_menu_item_recipe(p_toast_guid, p_recipe_na, p_ingredients)`
 * - Invalida: `food_cost_daily_cache` (trigger `trg_invalidate_fc_cache_on_recipe_change`)
 *
 * @notes
 * - [2026-07-27] Agregada validación automática post-save de 3 capas (previene bug tipo Milaneza).
 * - [2026-11-30] Migrado POST a RPC transaccional `save_menu_item_recipe` (elimina riesgo de borrado por
 *   `DELETE`+`INSERT` fuera de transacción y elimina la triple purga de caché), agregado `'gerente'` y
 *   `'regional_manager'` a `RECIPE_WRITE_ROLES`, habilitadas deducciones negativas en modificadores,
 *   y endurecida CAPA C con `normalizeMeasureUnit` + `detectMeasureFromUnitType` y chunks `.in() <= 150`.
 * - [2026-12-02] Oleada 0 Seguridad RBAC: agregado `allowedRoles` explícito en `GET` (`RECIPE_READ_ROLES`) y alineado
 *   `RECIPE_WRITE_ROLES` con `ALLOWED_FOOD_COST_ROLES` + `'regional_manager'` para proteger `purchase_unit_cost`
 *   confidencial de proveedores (consumido únicamente por `RecipeModal` en `/inventory/menu`).
 */
import { verifyStaffAuth } from '@/lib/auth-server'
import { NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { ALLOWED_FOOD_COST_ROLES } from '@/lib/inventory/tvf-access-scope'
import {
    calculateIngredientCost,
    detectMeasureFromUnitType,
    normalizeMeasureUnit,
} from '@/lib/inventory/recipe-calculations'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const RECIPE_READ_ROLES = [
    ...ALLOWED_FOOD_COST_ROLES,
    'regional_manager',
]

const RECIPE_WRITE_ROLES = [
    ...ALLOWED_FOOD_COST_ROLES,
    'regional_manager',
]

const VALID_RECIPE_TYPES = new Set([
    'food',
    'raw',
    'cooked',
    'cogs_dine_in',
    'cogs_takeout',
    'cogs_drive_thru',
    'cogs_delivery',
])

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const WEIGHT_UNITS = new Set(['lb', 'oz', 'kg', 'g'])
const VOLUME_UNITS = new Set(['gal', 'qt', 'l', 'ml', 'fl oz', 'oz'])
const IN_CHUNK_SIZE = 150

export async function GET(request: Request) {
    const auth = await verifyStaffAuth(request, { allowedRoles: RECIPE_READ_ROLES, allowCron: true })
    if (!auth.authorized) return auth.response!

    const { searchParams } = new URL(request.url)
    const guid = searchParams.get('guid')?.trim()

    if (!guid) {
        return NextResponse.json({ error: 'Missing guid' }, { status: 400 })
    }

    const supabase = await getSupabaseAdminClient()

    const [recipesResult, itemResult] = await Promise.all([
        supabase
            .from('recipes')
            .select(`
                id,
                quantity,
                unit,
                type,
                inventory_item:inventory_items (
                    id,
                    name,
                    sku,
                    unit_type,
                    yield_percent,
                    purchase_unit_cost,
                    quantity_per_unit,
                    unit_measure,
                    is_bodega
                )
            `)
            .eq('toast_menu_item_guid', guid)
            .order('id', { ascending: true }),
        supabase
            .from('toast_menu_items')
            .select('guid, name, price, is_modifier, recipe_na')
            .eq('guid', guid)
            .maybeSingle(),
    ])

    if (recipesResult.error) {
        return NextResponse.json({ error: recipesResult.error.message }, { status: 500 })
    }
    if (itemResult.error) {
        return NextResponse.json({ error: itemResult.error.message }, { status: 500 })
    }
    if (!itemResult.data) {
        return NextResponse.json({ error: 'Menu item not found' }, { status: 404 })
    }

    return NextResponse.json(
        {
            recipes: recipesResult.data || [],
            meta: {
                recipe_na: Boolean(itemResult.data.recipe_na),
                is_modifier: Boolean(itemResult.data.is_modifier),
                price: Number(itemResult.data.price || 0),
            },
        },
        {
            headers: {
                'Cache-Control': 'no-store, no-cache, must-revalidate',
            },
        }
    )
}

export async function POST(request: Request) {
    const auth = await verifyStaffAuth(request, { allowedRoles: RECIPE_WRITE_ROLES, allowCron: true })
    if (!auth.authorized) return auth.response!

    let body: any
    try {
        body = await request.json()
    } catch {
        return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }

    const toastGuid = typeof body?.toast_guid === 'string' ? body.toast_guid.trim() : ''
    const recipeNa = Boolean(body?.recipe_na)
    const rawIngredients = body?.ingredients

    if (!toastGuid || (!Array.isArray(rawIngredients) && !recipeNa)) {
        return NextResponse.json({ error: 'Invalid data: toast_guid and ingredients array are required' }, { status: 400 })
    }

    const supabase = await getSupabaseAdminClient()

    // 1. Verify menu item exists and read is_modifier / price before mutating anything
    const { data: menuItem, error: menuErr } = await supabase
        .from('toast_menu_items')
        .select('guid, name, price, is_modifier')
        .eq('guid', toastGuid)
        .maybeSingle()

    if (menuErr) {
        return NextResponse.json({ error: menuErr.message }, { status: 500 })
    }
    if (!menuItem) {
        return NextResponse.json({ error: `Menu item not found for guid: ${toastGuid}` }, { status: 404 })
    }

    const isModifier = Boolean(menuItem.is_modifier)
    const menuPrice = Number(menuItem.price || 0)

    // 2. Validate ALL ingredients strictly BEFORE invoking atomic RPC
    const payload: Array<{
        inventory_item_id: string
        quantity: number
        unit: string
        type: string
    }> = []

    if (!recipeNa && Array.isArray(rawIngredients) && rawIngredients.length > 0) {
        const seenPairs = new Set<string>()
        for (const ing of rawIngredients) {
            const invId = typeof ing?.inventory_item_id === 'string' ? ing.inventory_item_id.trim() : ''
            const rawQty = ing?.quantity
            const qtyNum = typeof rawQty === 'string' && rawQty.trim() === '' ? NaN : Number(rawQty)
            const unitStr = typeof ing?.unit === 'string' ? ing.unit.trim() : ''
            const normType = String(ing?.type || 'food').trim().toLowerCase()

            if (!invId || !UUID_REGEX.test(invId)) {
                return NextResponse.json({ error: 'Invalid or missing inventory_item_id' }, { status: 400 })
            }
            if (!unitStr) {
                return NextResponse.json({ error: `Missing unit for inventory_item_id ${invId}` }, { status: 400 })
            }
            if (!VALID_RECIPE_TYPES.has(normType)) {
                return NextResponse.json({ error: `Invalid recipe type "${ing?.type}"` }, { status: 400 })
            }

            const isCogs = normType.startsWith('cogs_')
            const invalidQty =
                rawQty === null ||
                rawQty === undefined ||
                !Number.isFinite(qtyNum) ||
                qtyNum === 0 ||
                (qtyNum < 0 && (!isModifier || isCogs))

            if (invalidQty) {
                return NextResponse.json(
                    {
                        error: isCogs || !isModifier
                            ? 'Invalid ingredient quantity: must be a finite number greater than 0'
                            : 'Invalid modifier quantity: must be a non-zero finite number',
                    },
                    { status: 400 }
                )
            }

            const pairKey = `${invId}::${normType}`
            if (seenPairs.has(pairKey)) {
                return NextResponse.json(
                    { error: `Duplicate ingredient and type combination (${invId} / ${normType})` },
                    { status: 400 }
                )
            }
            seenPairs.add(pairKey)

            payload.push({
                inventory_item_id: invId,
                quantity: qtyNum,
                unit: unitStr,
                type: normType,
            })
        }
    }

    // 3. Execute atomic transactional replacement via PostgreSQL RPC
    const { error: rpcError } = await supabase.rpc('save_menu_item_recipe', {
        p_toast_guid: toastGuid,
        p_recipe_na: recipeNa,
        p_ingredients: payload,
    })

    if (rpcError) {
        const msg = rpcError.message || 'Failed to save recipe'
        const isClientError =
            msg.startsWith('INVALID_') ||
            msg.startsWith('DUPLICATE_') ||
            msg.startsWith('MISSING_INVENTORY_ITEMS')
        const isNotFound = msg.startsWith('MENU_ITEM_NOT_FOUND')
        return NextResponse.json(
            { error: msg },
            { status: isNotFound ? 404 : isClientError ? 400 : 500 }
        )
    }

    // ============================================================
    // CAPA A / C: Validación post-save — detectar anomalías de costo y unidades
    // ============================================================
    const warnings: string[] = []
    if (!recipeNa && payload.length > 0) {
        try {
            const itemIds = Array.from(new Set(payload.map((p) => p.inventory_item_id)))
            const invMap = new Map<string, any>()
            for (let i = 0; i < itemIds.length; i += IN_CHUNK_SIZE) {
                const chunk = itemIds.slice(i, i + IN_CHUNK_SIZE)
                const { data: invChunk } = await supabase
                    .from('inventory_items')
                    .select('id, name, purchase_unit_cost, quantity_per_unit, unit_measure, unit_type, yield_percent')
                    .in('id', chunk)
                for (const row of invChunk || []) {
                    invMap.set(row.id, row)
                }
            }

            let foodCostSum = 0
            const cogsByChannel: Record<string, number> = {
                cogs_dine_in: 0,
                cogs_takeout: 0,
                cogs_drive_thru: 0,
                cogs_delivery: 0,
            }

            const highIngredientThreshold = menuPrice > 25 ? Math.max(15, menuPrice * 0.75) : 15
            const highRecipeThreshold = menuPrice > 25 ? Math.max(20, menuPrice * 0.85) : 20

            for (const ing of payload) {
                const inv = invMap.get(ing.inventory_item_id)
                if (!inv) continue

                const rType = ing.type
                const cost = calculateIngredientCost(ing.quantity, ing.unit, inv, rType)
                if (rType.startsWith('cogs_')) {
                    cogsByChannel[rType] = (cogsByChannel[rType] || 0) + cost
                } else {
                    foodCostSum += cost
                }

                // CAPA C: Detección normalizada de mismatch de unidades
                const normR = normalizeMeasureUnit(ing.unit)
                let normI = normalizeMeasureUnit(inv.unit_measure)
                if (!normI || normI === 'pza' || normI === 'unit') {
                    const detected = detectMeasureFromUnitType(inv.unit_type)
                    if (detected) normI = detected
                    else if (!normI) normI = 'pza'
                }

                const isRCount = normR === 'pza' || normR === 'unit' || normR === 'dz'
                const isICount = normI === 'pza' || normI === 'unit' || normI === 'dz'
                const isRWeight = WEIGHT_UNITS.has(normR)
                const isIWeight = WEIGHT_UNITS.has(normI)
                const isRVol = VOLUME_UNITS.has(normR)
                const isIVol = VOLUME_UNITS.has(normI)

                if ((normR === 'pza' || normR === 'unit') && !isICount) {
                    warnings.push(
                        `⚠️ UNIT MISMATCH: "${inv.name}" — recipe asks ${ing.quantity} ${ing.unit} but inventory is in ${normI}. ` +
                        `The system charges 1 full purchase unit (${inv.quantity_per_unit} ${normI}, $${cost.toFixed(2)}).`
                    )
                } else if (
                    (isRWeight && !isIWeight && !(normR === 'oz' && isIVol)) ||
                    (isRVol && !isIVol && !((normR === 'oz' || normR === 'fl oz') && isIWeight)) ||
                    (!isRCount && isICount)
                ) {
                    warnings.push(
                        `⚠️ UNIT MISMATCH: "${inv.name}" — recipe unit "${ing.unit}" is incompatible with inventory unit "${inv.unit_measure || inv.unit_type}".`
                    )
                }

                // CAPA A: Ingrediente individual demasiado caro
                if (cost > highIngredientThreshold) {
                    warnings.push(
                        `🔴 HIGH COST INGREDIENT: "${inv.name}" costs $${cost.toFixed(2)} per serving (${ing.quantity} ${ing.unit}). Verify recipe quantity and inventory unit configuration.`
                    )
                }
            }

            const worstChannelCogs = Math.max(
                cogsByChannel.cogs_dine_in || 0,
                cogsByChannel.cogs_takeout || 0,
                cogsByChannel.cogs_drive_thru || 0,
                cogsByChannel.cogs_delivery || 0
            )
            const totalRecipeCost = foodCostSum + worstChannelCogs

            if (totalRecipeCost > highRecipeThreshold) {
                warnings.push(
                    `🔴 HIGH RECIPE COST: Total theoretical cost = $${totalRecipeCost.toFixed(2)} per unit` +
                    (menuPrice > 0 ? ` (menu price $${menuPrice.toFixed(2)})` : '') +
                    `. Verify ingredient quantities and unit configurations.`
                )
            }
        } catch (validationErr: any) {
            console.error('[Recipes] ⚠️ Validation error (non-blocking):', validationErr?.message || validationErr)
        }
    }

    return NextResponse.json({ success: true, warnings })
}
