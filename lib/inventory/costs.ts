/**
 * @module lib/inventory/costs
 *
 * MODULE:
 * Motor de cálculo de costo teórico (theoretical food cost) para recetas.
 * Toma una receta, la lista de items de inventario con sus precios actuales,
 * y opcionalmente el dining option (canal de venta) para producir un desglose
 * completo de costo: foodCost + packagingCost = totalCost.
 *
 * BUSINESS RULES:
 * - Cada ingrediente se busca en inventario por `inventory_item_id`.
 * - El costo unitario se calcula con `calculateIngredientCost()` (lógica central
 *   de conversión de unidades + yield).
 * - Clasificación de costos por `ingredient.type`:
 *     • 'food' | 'raw' | 'cooked' → foodCost (costo de materia prima / alimento)
 *     • 'cogs_dine_in'            → packagingCost SOLO para pedidos "For Here" / "Dine In"
 *     • 'cogs_delivery'           → packagingCost SOLO para Uber Eats, DoorDash, etc.
 *     • 'cogs_drive_thru'         → packagingCost SOLO para Drive-Thru (fallback a `cogs_takeout` si no hay fila válida)
 *     • 'cogs_takeout'            → packagingCost SOLO para To Go (ni dine-in, drive-thru ni delivery)
 * - Si `diningOption` no se pasa, se incluyen TODOS los tipos de packaging.
 * - Items sin precio (`purchase_unit_cost <= 0`) se marcan como `isMissingPrice`.
 *
 * CRITICAL BUG FIX (2026-06-01):
 * Los tipos 'raw' y 'cooked' estaban siendo clasificados erróneamente como
 * packaging en vez de food. Esto causaba que productos como Party Trays
 * reportaran $0.00 de foodCost (toda la carne iba a packagingCost).
 * Fix: `isFood = (type === 'food' || type === 'raw' || type === 'cooked')`.
 *
 * DATA FLOW:
 * Recipe.ingredients[] → inventoryItems Map lookup → calculateRawUsage() (para UI)
 *                      → calculateIngredientCost() (para costo real)
 *                      → classify food vs packaging → aggregate → RecipeCostResult
 *
 * Dependencias:
 * - `./conversions` → `calculateRawUsage` (yield adjustment)
 * - `./recipe-calculations` → `calculateIngredientCost` (unit conversion + pricing)
 * - `@/types/inventory` → `InventoryItem`, `Recipe`
 *
 * NOTES:
 * - `calculateRawUsage()` se llama SOLO para mostrar la cantidad cruda en el
 *   breakdown de la UI. El costo real lo calcula `calculateIngredientCost()`.
 * - Los valores de retorno se redondean a 4 decimales para evitar errores
 *   de punto flotante en acumulaciones grandes.
 * - [2026-11-30] `recipeHasExplicitDriveThru` valida `itemMap.has(i.inventory_item_id)` para evitar
 *   que filas huérfanas rompan el fallback Drive-Thru → Takeout; normalización `.trim().toLowerCase()`
 *   en `ing.type` y guardias `Number.isFinite` contra contaminación por `NaN`.
 */
import { InventoryItem, Recipe } from '@/types/inventory'
import { calculateRawUsage } from './conversions'
import { calculateIngredientCost } from './recipe-calculations'
import { resolveCogsTypeForDiningOption } from './recipe-channels'

export interface CostBreakdown {
    inventoryItemId: string
    itemName: string
    quantity: number
    unit: string
    yieldPercent: number
    cost: number
    isMissingPrice: boolean
}

export interface RecipeCostResult {
    totalCost: number
    foodCost: number
    packagingCost: number
    breakdown: CostBreakdown[]
    missingPrices: number // Count of items with 0 or missing price
}

/**
 * Calculates the theoretical cost of a recipe based on its ingredients and their current inventory prices.
 * Optionally filters packaging based on the dining option (e.g. 'for here', 'to go', 'uber eats').
 */
export function calculateRecipeCost(
    recipe: Recipe,
    inventoryItems: InventoryItem[],
    diningOption?: string,
    precomputedItemMap?: Map<string, InventoryItem>
): RecipeCostResult {
    let totalCost = 0
    let foodCost = 0
    let packagingCost = 0
    let missingPrices = 0
    const breakdown: CostBreakdown[] = []

    // Map for fast lookup (reutiliza mapa preconstruido si el caller itera miles de recetas)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const itemMap = precomputedItemMap ?? new Map<string, InventoryItem>(inventoryItems.map((i: any) => [i.id, i]))

    const resolvedDiningCogs =
        diningOption !== undefined ? resolveCogsTypeForDiningOption(diningOption) : undefined
    const recipeHasExplicitDriveThru =
        resolvedDiningCogs === 'cogs_drive_thru' &&
        recipe.ingredients.some(
            (i) =>
                String(i.type || '').trim().toLowerCase() === 'cogs_drive_thru' &&
                itemMap.has(i.inventory_item_id)
        )
    const effectiveDiningCogs =
        resolvedDiningCogs === 'cogs_drive_thru' && !recipeHasExplicitDriveThru
            ? 'cogs_takeout'
            : resolvedDiningCogs

    recipe.ingredients.forEach(ing => {
        const item = itemMap.get(ing.inventory_item_id)
        if (!item) return

        // --- Filter Packaging by Dining Option (4 canales canónicos: dine_in, takeout, drive_thru, delivery) ---
        // Excepción: `virtual-party-tray` incluye siempre su kit completo de charolas, tapas, galones, cajas y utensilios en todos los canales
        const type = String(ing.type || 'food').trim().toLowerCase() || 'food'
        if (type.startsWith('cogs_') && effectiveDiningCogs !== undefined && recipe.id !== 'virtual-party-tray') {
            if (type !== effectiveDiningCogs) return
        }

        // 1. Calculate Raw Usage (Apply Yield)
        // If yield is 0 or missing, default to 100% to avoid division by zero
        const parsedYield = Number(item.yield_percent)
        const yieldPct = Number.isFinite(parsedYield) && parsedYield > 0 ? parsedYield : 100

        const parsedQty = Number(ing.quantity)
        const safeQty = Number.isFinite(parsedQty) && parsedQty >= 0 ? parsedQty : 0

        // This returns the amount of RAW product needed in the RECIPE'S unit
        // e.g. Recipe needs 1.5 oz Cooked -> Returns 2.46 oz Raw
        // We STILL call calculateRawUsage ONLY to show in the breakdown UI what the raw "quantity requirement" is.
        // But for COST, we use the central calculator directly.
        const rawUsage = calculateRawUsage(
            safeQty,
            ing.unit,
            yieldPct,
            type // 'raw', 'cooked', 'food' or 'cogs_*'
        )

        let isMissingPrice = false
        const parsedUnitCost = Number(item.purchase_unit_cost || 0)
        const unitCost = Number.isFinite(parsedUnitCost) ? parsedUnitCost : 0

        // Calculate Cost Using Central Logic
        const rawCost = calculateIngredientCost(safeQty, ing.unit, item, type)
        const cost = Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : 0

        if (unitCost <= 0 || (cost === 0 && safeQty > 0)) {
             // If calculation fails entirely due to missing data or unit cost is missing
             if (unitCost <= 0) { // Only increment missing price if the unit cost is genuinely 0
                isMissingPrice = true
                missingPrices++
             }
         }

        const safeBreakdownQty = Number.isFinite(rawUsage.quantity) ? rawUsage.quantity : 0

        breakdown.push({
            inventoryItemId: item.id,
            itemName: item.name,
            quantity: safeBreakdownQty,
            unit: rawUsage.unit,
            yieldPercent: yieldPct,
            cost: Number(cost.toFixed(4)),
            isMissingPrice
        })

        // 'food', 'raw', 'cooked' are all food ingredients
        // Only 'cogs_*' types (cogs_dine_in, cogs_takeout, cogs_drive_thru, cogs_delivery) are packaging/supplies
        const isFood = (type === 'food' || type === 'raw' || type === 'cooked')
        if (isFood) {
            foodCost += cost
        } else {
            packagingCost += cost
        }
        totalCost += cost
    })

    return {
        totalCost: Number(totalCost.toFixed(4)),
        foodCost: Number(foodCost.toFixed(4)),
        packagingCost: Number(packagingCost.toFixed(4)),
        breakdown,
        missingPrices
    }
}
