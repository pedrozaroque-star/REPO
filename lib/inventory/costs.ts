/**
 * @module lib/inventory/costs
 * @description Motor de cálculo de costo teórico (theoretical food cost) para recetas.
 *   Toma una receta, la lista de items de inventario con sus precios actuales, y opcionalmente
 *   el dining option (canal de venta) para producir un desglose completo: `foodCost + packagingCost = totalCost`.
 *
 * @businessRules
 * - Cada ingrediente se busca en inventario por `inventory_item_id`.
 * - El costo unitario se calcula con `calculateIngredientCost()` (conversión de unidades + yield).
 * - Clasificación de costos por `ingredient.type`:
 *     • 'food' | 'raw' | 'cooked' → foodCost (permite cantidades negativas en modificadores/deltas como `Poco Arroz`, `Poco Frijol`, `1 Tortilla` y sustitución *Half Meat*).
 *     • 'cogs_dine_in'            → packagingCost SOLO para pedidos "For Here" / "Dine In"
 *     • 'cogs_delivery'           → packagingCost SOLO para Uber Eats, DoorDash, Toast Online, TakeOut, etc.
 *     • 'cogs_drive_thru'         → packagingCost SOLO para Drive-Thru (fallback a `cogs_takeout` si no hay fila válida)
 *     • 'cogs_takeout'            → packagingCost SOLO para To Go
 * - Excepción Party Trays (`virtual-party-tray`): incluye siempre su kit completo de charolas, tapas, galones, cajas y utensilios en todos los canales.
 * - Si `diningOption` no se pasa, se incluyen TODOS los tipos de packaging.
 * - Items sin precio (`purchase_unit_cost <= 0`) se marcan como `isMissingPrice`.
 *
 * @dataFlow
 *   `Recipe.ingredients[]` → `inventoryItems` Map lookup → `calculateRawUsage()` (UI)
 *                          → `calculateIngredientCost()` (costo real) → `RecipeCostResult`
 *
 * @notes
 * - [2026-06-01] Fix crítico: 'raw' y 'cooked' se clasifican como foodCost (no packagingCost).
 * - [2026-11-30] `recipeHasExplicitDriveThru` valida `itemMap.has(i.inventory_item_id)` para proteger
 *   fallback Drive-Thru → Takeout; normalización `.trim().toLowerCase()` en `ing.type`.
 * - [2026-11-30] Restaurado soporte de cantidades negativas válidas (`Number.isFinite`) en `food`/`raw`/`cooked`
 *   para modificadores de deducción (`Poco Arroz`, `Poco Frijol`, `1 Tortilla`) y deltas *Half Meat*,
 *   manteniendo guardias contra `NaN`/`Infinity` y cantidades negativas en empaques `cogs_*`.
 * - [2026-12-05] Corregido conteo de `missingPrices` ante ingredientes huérfanos (`!item`) o conversiones fallidas
 *   (`cost === 0 && safeQty !== 0`), y alineado el parseo de unidades con prefijo numérico/compuesto (`"2 lb"`, `"6 lb 9 oz"`)
 *   con `conversions.ts` (`parseUnitString`) para evitar divergencias de 2× entre costo y consumo.
 */
import { InventoryItem, Recipe, UnitType } from '@/types/inventory'
import { calculateRawUsage, parseUnitString } from './conversions'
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
        const type = String(ing.type || 'food').trim().toLowerCase() || 'food'
        // Filtrar empaque por canal antes de reportar faltantes de catálogo
        if (type.startsWith('cogs_') && effectiveDiningCogs !== undefined && recipe.id !== 'virtual-party-tray') {
            if (type !== effectiveDiningCogs) return
        }

        const item = itemMap.get(ing.inventory_item_id)
        if (!item) {
            missingPrices++
            return
        }

        // 1. Calculate Raw Usage (Apply Yield)
        // If yield is 0 or missing, default to 100% to avoid division by zero
        const parsedYield = Number(item.yield_percent)
        const yieldPct = Number.isFinite(parsedYield) && parsedYield > 0 ? parsedYield : 100

        const parsedQty = Number(ing.quantity)
        const isPackagingLine = type.startsWith('cogs_')
        // Comida (`food`/`raw`/`cooked`) permite cantidades negativas en modificadores de deducción y deltas Half Meat;
        // empaques (`cogs_*`) siempre deben ser >= 0.
        const safeQty = Number.isFinite(parsedQty)
            ? (isPackagingLine && parsedQty < 0 ? 0 : parsedQty)
            : 0

        // Alinear prefijos numéricos/compuestos en ing.unit ("2 lb", "6 lb 9 oz") con conversions.ts
        const parsedIngUnit = parseUnitString(String(ing.unit || 'pza'))
        const effectiveQty = parsedIngUnit.factor !== 1 ? safeQty * parsedIngUnit.factor : safeQty
        const effectiveUnit = (parsedIngUnit.factor !== 1 ? parsedIngUnit.baseUnit : ing.unit) as UnitType

        // This returns the amount of RAW product needed in the RECIPE'S unit
        // e.g. Recipe needs 1.5 oz Cooked -> Returns 2.46 oz Raw
        // We STILL call calculateRawUsage ONLY to show in the breakdown UI what the raw "quantity requirement" is.
        // But for COST, we use the central calculator directly.
        const rawUsage = calculateRawUsage(
            effectiveQty,
            effectiveUnit,
            yieldPct,
            type // 'raw', 'cooked', 'food' or 'cogs_*'
        )

        let isMissingPrice = false
        const parsedUnitCost = Number(item.purchase_unit_cost || 0)
        const unitCost = Number.isFinite(parsedUnitCost) ? parsedUnitCost : 0

        // Calculate Cost Using Central Logic
        const rawCost = calculateIngredientCost(effectiveQty, String(effectiveUnit || 'pza'), item, type)
        const cost = Number.isFinite(rawCost)
            ? (isPackagingLine && rawCost < 0 ? 0 : rawCost)
            : 0

        if (unitCost <= 0 || (cost === 0 && effectiveQty !== 0)) {
            isMissingPrice = true
            missingPrices++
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
