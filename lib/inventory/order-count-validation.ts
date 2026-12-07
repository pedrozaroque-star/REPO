/**
 * @module inventory/order-count-validation
 * @description Verifica que todos los artículos de Orden Diaria tengan sobrante físico capturado para la fecha.
 * @businessRules Cero es un conteo válido; ausencia, nulo, cadena vacía o valor no numérico bloquea guardar y enviar la orden.
 * @dataFlow store_order_template/inventory_items + inventory_counts → lista de artículos sin conteo.
 * @notes Valida en servidor contra DB para evitar que una pantalla desactualizada envíe una orden parcial.
 *   - [2026-12-05] Alineada detección de `AUTO_CYCLE_V2` con `isHumanPhysicalCountRow` (`/auto_cycle/i` en `notes`),
 *     bloqueada coerción de `""`/`null`/`undefined` a `0`, añadido soporte de respaldo por UUID (`stores.external_id`)
 *     en `inventory_counts.store_id`, importación canónica de `EXTERNAL_TRACK_ONLY_DESSERT_IDS` y paginación/fragmentación
 *     segura `.range()` + `.in()` (`<= 150`) conforme a `server-db-protection.md`.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { EXTERNAL_TRACK_ONLY_DESSERT_IDS } from './automation-pilot'

const DESSERT_IDS = Array.from(EXTERNAL_TRACK_ONLY_DESSERT_IDS)
const PAGE_SIZE = 1000
const MAX_PAGES = 10
const IN_CHUNK_SIZE = 150

/**
 * Valida una fila individual de `inventory_counts` como conteo físico válido.
 * Rechaza `null`, `undefined`, cadenas vacías (`""`/`"   "`) y valores negativos/no finitos.
 * Cuando `requireManual` es `true`, rechaza cualquier registro `AUTO_CYCLE_V2` (por `counted_by` o `/auto_cycle/i` en `notes`).
 */
export function isValidDailyCountRow(
    row: {
        quantity_on_hand?: unknown
        counted_by?: string | null
        notes?: string | null
    },
    options?: { requireManual?: boolean }
): boolean {
    const rawQty = row.quantity_on_hand
    if (rawQty === null || rawQty === undefined) return false
    if (typeof rawQty === 'string' && rawQty.trim() === '') return false
    const numericQty = Number(rawQty)
    if (!Number.isFinite(numericQty) || numericQty < 0) return false
    if (options?.requireManual) {
        const by = String(row.counted_by || '').trim().toUpperCase()
        const notes = String(row.notes || '').trim()
        if (by === 'AUTO_CYCLE_V2' || /auto_cycle/i.test(notes)) return false
    }
    return true
}

async function fetchPaginatedRows<T>(
    buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>
): Promise<T[]> {
    const out: T[] = []
    for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE
        const to = from + PAGE_SIZE - 1
        const { data, error } = await buildQuery(from, to)
        if (error) throw error
        if (!data || data.length === 0) break
        out.push(...data)
        if (data.length < PAGE_SIZE) break
    }
    return out
}

export async function getMissingDailyCounts(
    db: SupabaseClient,
    storeId: string | number,
    date: string,
    options?: { requireManual?: boolean }
) {
    const template = await fetchPaginatedRows<any>((from, to) =>
        db
            .from('store_order_template')
            .select('id, inventory_item_id, inventory_items:inventory_item_id(name)')
            .eq('store_id', storeId)
            .eq('order_type', 'daily')
            .order('id', { ascending: true })
            .range(from, to)
    )

    const required = new Map<string, string>()
    if (template.length > 0) {
        for (const row of template) {
            const item = row.inventory_items as unknown as { name: string } | null
            if (row.inventory_item_id) required.set(row.inventory_item_id, item?.name || row.inventory_item_id)
        }
    } else {
        const fallback = await fetchPaginatedRows<any>((from, to) =>
            db
                .from('inventory_items')
                .select('id,name')
                .not('excel_reference', 'is', null)
                .order('id', { ascending: true })
                .range(from, to)
        )
        for (const item of fallback) required.set(item.id, item.name)
    }
    const { data: desserts, error: dessertError } = await db
        .from('inventory_items')
        .select('id,name')
        .in('id', DESSERT_IDS)
    if (dessertError) throw dessertError
    for (const item of desserts || []) required.set(item.id, item.name)

    const ids = [...required.keys()]
    if (!ids.length) throw new Error('No hay artículos configurados para Orden Diaria.')

    // Soportar store_id almacenado tanto como ID numérico en texto ("14") como UUID externo de Toast
    const storeTokens = new Set<string>([String(storeId).trim()])
    try {
        const numericId = Number(storeId)
        if (Number.isFinite(numericId) && numericId > 0) {
            const { data: storeRow } = await db
                .from('stores')
                .select('external_id')
                .eq('id', numericId)
                .maybeSingle()
            if (storeRow?.external_id) storeTokens.add(String(storeRow.external_id).trim())
        } else if (String(storeId).trim().length > 0) {
            const { data: storeRow } = await db
                .from('stores')
                .select('id')
                .eq('external_id', String(storeId).trim())
                .maybeSingle()
            if (storeRow?.id !== null && storeRow?.id !== undefined) storeTokens.add(String(storeRow.id).trim())
        }
    } catch {
        // Respaldo seguro si el cliente DB de prueba no expone la tabla stores
    }
    const storeTokenList = Array.from(storeTokens).filter(Boolean)

    const counts: any[] = []
    for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) {
        const chunk = ids.slice(i, i + IN_CHUNK_SIZE)
        const batch = await fetchPaginatedRows<any>((from, to) => {
            let q = db
                .from('inventory_counts')
                .select('id, inventory_item_id, quantity_on_hand, counted_by, notes')
                .eq('count_date', date)
                .in('inventory_item_id', chunk)
                .order('id', { ascending: true })
                .range(from, to)
            q = storeTokenList.length === 1
                ? q.eq('store_id', storeTokenList[0])
                : q.in('store_id', storeTokenList)
            return q
        })
        counts.push(...batch)
    }

    const captured = new Set(
        counts
            .filter((row) => isValidDailyCountRow(row, options))
            .map((row) => row.inventory_item_id)
    )
    return ids.filter((id) => !captured.has(id)).map((id) => ({ id, name: required.get(id)! }))
}
