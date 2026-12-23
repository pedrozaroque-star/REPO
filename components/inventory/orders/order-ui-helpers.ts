/**
 * @module components/inventory/orders/order-ui-helpers
 * @description Helpers compartidos de presentación y clasificación visual para el rediseño oficial
 *              **Tacos Gavilan** del módulo de Orden Diaria (`/inventory/orders`).
 *
 * @businessRules
 * - Paleta oficial estricta (Regla 90/8/2):
 *   * Neutros limpios (~90%): blanco, slate-50/100/200/800/900.
 *   * Rojo Tacos Gavilan Pantone 485 C (~8%): `#DA291C` (hover `#B81D13`).
 *   * Dorado Tacos Gavilan Pantone 123 C (~1%): `#FFC72C` (tinta `#92400E` sobre `#FFFBEB`).
 *   * Verde estado (~1%): `emerald-600` solo para punto de sincronización, `Enviada` y rango ideal.
 * - Clasificación por estación física exclusivamente para filtros/desglose visual; NO altera cálculos,
 *   orden de tabla ni payloads de base de datos o QuickBooks.
 * - `formatCurrencyUsd`: siempre en dólares estadounidenses (`USD`).
 *
 * @dataFlow
 * - Consumido por `DailyOrderSplitCockpit`, `DailyOrderMobileCooler`, `WeeklyConfigPanel`,
 *   `OrdersHistoryPanel` y `LeftoversMatrixPanel`.
 */

export type OrderCategoryKey = 'drinks' | 'salsas' | 'meats' | 'tortillas' | 'other'

export function classifyOrderItemCategory(name: string | null | undefined): OrderCategoryKey {
    const n = String(name || '').toLowerCase()
    if (/horchata|tamarindo|jamaica|piña|pina|champurrado|\bagua\b|cafe|café/.test(n)) {
        return 'drinks'
    }
    if (/salsa|mixta|rajas|lima|aguacate|crema|mayonesa|onion|cilantro|cebolla/.test(n)) {
        return 'salsas'
    }
    if (/asada|pastor|cabeza|lengua|buche|carnitas|pollo|chorizo|salchicha|milane[sz]a|jamon|jamón/.test(n)) {
        return 'meats'
    }
    if (/tortilla|telera|sope|mulita|quesadilla|papelito|arroz|frijol|queso|huevo|lard|manteca|cheese|flan|cheesecake/.test(n)) {
        return 'tortillas'
    }
    return 'other'
}

export function cleanPackagingLabel(raw: string | null | undefined): string {
    let s = String(raw || '').trim()
    while (s.length >= 2 && s.startsWith('(') && s.endsWith(')')) {
        let depth = 0
        let wrapsWhole = true
        for (let i = 0; i < s.length; i++) {
            if (s[i] === '(') depth++
            else if (s[i] === ')') depth--
            if (depth === 0 && i < s.length - 1) {
                wrapsWhole = false
                break
            }
        }
        if (!wrapsWhole || depth !== 0) break
        s = s.slice(1, -1).trim()
    }
    return s
}

export function formatCurrencyUsd(value: number): string {
    const rounded = Math.round((Number.isFinite(value) ? value : 0) * 100) / 100
    const safe = rounded === 0 ? 0 : rounded
    return `$${safe.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function getCleanLeftoverTraffic(
    leftover: number,
    parVal: number,
    isSaturday: boolean
): {
    pct: number | null
    pillClass: string
    cellClass: string
    isOutOfStock: boolean
} {
    if (!Number.isFinite(leftover) || !Number.isFinite(parVal)) {
        return {
            pct: null,
            pillClass: '',
            cellClass: '',
            isOutOfStock: false,
        }
    }
    if (parVal >= 8) {
        const pct = Math.round((leftover / parVal) * 100)
        const minIdeal = isSaturday ? 15 : 20
        const maxIdeal = isSaturday ? 40 : 60
        if (leftover === 0) {
            return {
                pct: 0,
                pillClass: 'bg-red-100 text-[#DA291C] dark:bg-red-950/60 dark:text-red-300',
                cellClass: 'bg-red-50/70 dark:bg-red-950/25',
                isOutOfStock: true,
            }
        }
        if (pct >= maxIdeal) {
            return {
                pct,
                pillClass: 'bg-red-50 text-[#DA291C] border border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-800',
                cellClass: 'bg-red-50/40 dark:bg-red-950/15',
                isOutOfStock: false,
            }
        }
        if (pct < minIdeal) {
            return {
                pct,
                pillClass: 'bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800',
                cellClass: 'bg-amber-50/40 dark:bg-amber-950/15',
                isOutOfStock: false,
            }
        }
        return {
            pct,
            pillClass: 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800',
            cellClass: 'bg-emerald-50/35 dark:bg-emerald-950/15',
            isOutOfStock: false,
        }
    }

    if (leftover === 0 && parVal > 0) {
        return {
            pct: 0,
            pillClass: 'bg-red-100 text-[#DA291C] dark:bg-red-950/60 dark:text-red-300',
            cellClass: 'bg-red-50/60 dark:bg-red-950/20',
            isOutOfStock: true,
        }
    }

    return {
        pct: null,
        pillClass: '',
        cellClass: '',
        isOutOfStock: false,
    }
}

export function isPapelitoLine(line: {
    inventory_item_id?: string | null
    qb_item_id?: string | null
    item_name?: string | null
    unit_description?: string | null
}): boolean {
    if (line.inventory_item_id === 'fb83420e-8c32-4e85-a29d-e74de2055807') return true
    if (String(line.qb_item_id || '') === '540') return true
    const name = String(line.item_name || '').toLowerCase()
    const desc = String(line.unit_description || '').toLowerCase()
    return name.includes('papelito') || desc.includes('271w')
}
