/**
 * @module lib/inventory/conversions
 * @description Convierte cantidades de recetas a unidades de compra para estimar consumo físico de inventario.
 * @businessRules
 * - El rendimiento (`yield_percent`) convierte porciones cocidas a crudas; `raw`, empaques `cogs_*` y cualquier tipo no alimenticio son exentos de merma.
 * - `unit_measure` del insumo prevalece sobre `unit_type` (etiqueta de empaque de compra como `'Unit'`, `'PAIL'`, `'4CS'`),
 *   evitando errores de 16× a 128× cuando `unit_type` es contenedor genérico.
 * - Comparte exactamente la misma tabla canónica de normalización y conversión que `lib/inventory/recipe-calculations.ts`.
 * - Para artículos en docenas (`unit_type = '5 dz'`), cuando `quantity_per_unit` ya expresa piezas físicas (`60`), no se divide dos veces por 12.
 * - `271W Papelito Para Torta` (`fb83420e-8c32-4e85-a29d-e74de2055807`) se cuenta y pide en piezas individuales (no en cajas de 60).
 * @dataFlow Receta (cantidad y unidad) + catálogo (`unit_measure`, `unit_type`, `quantity_per_unit`, `yield_percent`) -> unidades de inventario consumidas.
 * @notes
 * - [2026-09-27] Evita dividir dos veces por 12 cuando `unit_type` es `X dz` y `quantity_per_unit` ya equivale a `X * 12` piezas.
 * - [2026-11-30] Unificado con `recipe-calculations.ts` (`normalizeMeasureUnit`, `detectMeasureFromUnitType`, `getConversionFactor`),
 *   agregado 5º parámetro opcional `inventoryUnitMeasure`, corregido `normalizeToLbs` (case-insensitive + factores exactos)
 *   y `calculateRawUsage` (guardia `NaN` + exención `cogs_*`).
 * - [2026-12-05] Corregido guard de empaque pre-porcionado para cubrir `'pza'`, `'unit'` y `null`/`""` (eliminando divergencia 4.5× vs `costs.ts`),
 *   añadido soporte compuesto `'6 lb 9 oz'` en `parseUnitString` exportado, guardia `271W Papelito Para Torta` (evita subconteo 60× en piezas),
 *   y guardia anti-fallback silencioso en `normalizeToLbs` para unidades no ponderales (`'pza'`, `'unit'`, `'gal'`).
 */
import { UnitType } from '@/types/inventory'
import {
    detectMeasureFromUnitType,
    getConversionFactor,
    normalizeMeasureUnit,
} from './recipe-calculations'

const GRAMS_PER_LB = 453.59237
const WEIGHT_OR_VOLUME_UNITS = new Set(['lb', 'oz', 'fl oz', 'kg', 'g', 'gal', 'qt', 'l', 'ml'])
const PAPELITO_TORTA_ITEM_ID = 'fb83420e-8c32-4e85-a29d-e74de2055807'

export function isPieceCountedPackItem(itemId?: string | null): boolean {
    return String(itemId || '').trim() === PAPELITO_TORTA_ITEM_ID
}

export function calculateRawUsage(
    quantity: number,
    unit: UnitType,
    itemYieldPercent: number = 100,
    recipeType: string = 'raw'
): { quantity: number; unit: UnitType } {
    const safeQty = Number(quantity)
    if (!Number.isFinite(safeQty) || safeQty === 0) {
        return { quantity: 0, unit }
    }

    const normType = String(recipeType || 'raw').trim().toLowerCase()
    // 1. Solo líneas alimenticias cocinadas ('cooked' | 'food') aplican merma de cocción;
    //    'raw', empaques 'cogs_*' y cualquier tipo no alimenticio quedan exentos.
    if (normType !== 'cooked' && normType !== 'food') {
        return { quantity: safeQty, unit }
    }

    // 2. Si es cocinado/comida, inflamos el número según el rendimiento.
    const parsedYield = Number(itemYieldPercent)
    const yieldFactor = Number.isFinite(parsedYield) && parsedYield > 0 ? parsedYield / 100 : 1
    if (yieldFactor <= 0) return { quantity: safeQty, unit }

    const rawQuantity = safeQty / yieldFactor

    return {
        quantity: Number(rawQuantity.toFixed(4)),
        unit,
    }
}

export function normalizeToLbs(quantity: number, unit: UnitType | string): number {
    const safeQty = Number(quantity)
    if (!Number.isFinite(safeQty) || safeQty === 0) return 0
    const { factor, baseUnit } = parseUnitString(String(unit || ''))
    const effectiveQty = safeQty * factor
    if (baseUnit === 'lb') return effectiveQty
    if (baseUnit === 'oz' || baseUnit === 'fl oz') return effectiveQty / 16
    if (baseUnit === 'kg') return (effectiveQty * 1000) / GRAMS_PER_LB
    if (baseUnit === 'g') return effectiveQty / GRAMS_PER_LB
    // Unidades de conteo o volumen ('pza', 'unit', 'gal', 'ml', etc.) jamás deben asumirse como 1 lb.
    return 0
}

/**
 * Parsea cadenas con prefijo numérico o pesos compuestos ("10 lb", "25 pza", "1 gal", "4.5 oz", "6 lb 9 oz").
 */
export function parseUnitString(unitString: string): { factor: number; baseUnit: string } {
    if (!unitString) return { factor: 1, baseUnit: 'pza' }

    const u = String(unitString)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim()

    // Soportar pesos compuestos como "6 lb 9 oz" o "(Bag of 6 lbs 9 oz)"
    const compoundLbOz = u.match(/(?:^|[^a-z0-9])(\d+(?:\.\d+)?)\s*(?:lb|lbs|pounds?|libras?)\s+(\d+(?:\.\d+)?)\s*(?:oz|ounces?|onzas?)\b/i)
    if (compoundLbOz) {
        const lbs = parseFloat(compoundLbOz[1])
        const oz = parseFloat(compoundLbOz[2])
        const totalLbs = lbs + oz / 16
        if (Number.isFinite(totalLbs) && totalLbs > 0) {
            return { factor: Number(totalLbs.toFixed(6)), baseUnit: 'lb' }
        }
    }

    const match = u.match(/^([\d.]+)\s*([a-z.\s]+)$/)
    if (match) {
        const factor = parseFloat(match[1])
        const normalizedBase = normalizeMeasureUnit(match[2]) || 'pza'
        return {
            factor: Number.isFinite(factor) && factor > 0 ? factor : 1,
            baseUnit: normalizedBase,
        }
    }

    const normalized = normalizeMeasureUnit(u) || 'pza'
    return { factor: 1, baseUnit: normalized }
}

/**
 * Calculates HOW MUCH of an Inventory Item (in purchase units) is used based on Recipe amount.
 * Prioritizes `inventoryUnitMeasure` (`inventory_items.unit_measure`) when provided so generic
 * container labels in `unit_type` (`'Unit'`, `'PAIL'`, `'4CS'`) never bypass weight/volume conversions.
 */
export function calculateInventoryUsage(
    recipeQuantity: number,
    recipeUnit: string,
    inventoryItemUnit: string,
    manualInvFactor?: number,
    inventoryUnitMeasure?: string | null,
    inventoryItemId?: string | null
): number {
    const safeRecipeQty = Number(recipeQuantity)
    if (!Number.isFinite(safeRecipeQty) || safeRecipeQty === 0) return 0

    const fromUnitRaw = recipeUnit || 'pza'
    const { baseUnit: safeFrom, factor: recipeFactor } = parseUnitString(fromUnitRaw)
    const effectiveRecipeQty = safeRecipeQty * recipeFactor

    // Papelito Para Torta (271W) se cuenta, pide y concilia en piezas individuales (no en cajas de 60)
    if (isPieceCountedPackItem(inventoryItemId) && (safeFrom === 'pza' || safeFrom === 'unit')) {
        return Number.isFinite(effectiveRecipeQty) ? effectiveRecipeQty : 0
    }

    const invUnitString = inventoryItemUnit || 'pza'
    const { factor: parsedInvFactor, baseUnit: parsedInvBase } = parseUnitString(invUnitString)

    // Priorizar `unit_measure` sobre `unit_type` (alineado con recipe-calculations.ts)
    const rawNormMeasure = normalizeMeasureUnit(inventoryUnitMeasure)
    let invBase = rawNormMeasure
    if (!invBase) {
        invBase = detectMeasureFromUnitType(invUnitString) || parsedInvBase
    } else if (invBase === 'pza' || invBase === 'unit') {
        const detected = detectMeasureFromUnitType(invUnitString)
        if (detected) invBase = detected
    }

    const parsedManual = Number(manualInvFactor)
    let invFactor =
        Number.isFinite(parsedManual) && parsedManual > 0
            ? parsedManual
            : parsedInvFactor > 0
                ? parsedInvFactor
                : 1

    // Guard para bolsas pre-porcionadas con unit_measure='pza'|'unit'|null, qpu=1 y unit_type='4.5 oz'
    if (
        invFactor === 1 &&
        WEIGHT_OR_VOLUME_UNITS.has(invBase) &&
        parsedInvFactor > 0 &&
        parsedInvFactor !== 1 &&
        (!rawNormMeasure || rawNormMeasure === 'pza' || rawNormMeasure === 'unit')
    ) {
        invFactor = parsedInvFactor
    }

    // Caso docenas: si unit_type es "5 dz" y quantity_per_unit es 60 (piezas físicas), no dividir dos veces por 12
    const manualDozenFactorIsPieces =
        parsedInvBase === 'dz' &&
        Number.isFinite(parsedManual) &&
        Math.abs(parsedManual - parsedInvFactor * 12) < 1e-9

    if (manualDozenFactorIsPieces && invBase === 'dz') {
        invBase = 'pza'
    }

    if (!Number.isFinite(invFactor) || invFactor <= 0) return 0

    let conversion = getConversionFactor(safeFrom, invBase)
    if ((safeFrom === 'pza' || safeFrom === 'unit') && WEIGHT_OR_VOLUME_UNITS.has(invBase)) {
        conversion = invFactor
    }

    const usage = (effectiveRecipeQty * conversion) / invFactor
    return Number.isFinite(usage) ? usage : 0
}
