/**
 * @module lib/inventory/toast-sync
 * @description Sincronizador del catálogo maestro de menú y modificadores desde Toast POS (`/menus/v2/menus`)
 *   hacia `public.toast_menu_items`.
 * @businessRules
 * - Obtiene el `external_id` de referencia desde `public.stores` (con fallback a `TOAST_RESTAURANT_GUID`),
 *   nunca mediante el endpoint deshabilitado `/partners/v1/restaurants`.
 * - Preserva siempre `recipe_na` (no se sobrescribe en el upsert) y protege precios positivos ya registrados en DB
 *   si Toast devuelve `null`/`undefined`/`0` (ej. ítems con open/size pricing).
 * - Un platillo regular (`is_modifier = false`) siempre prevalece sobre un modificador (`is_modifier = true`)
 *   si comparten el mismo GUID; entre platillos regulares prevalece el menú `In Store`.
 * - No desactiva globalmente para las 15 sucursales un ítem marcado `outOfStock` en una sola tienda de referencia.
 * - Actualiza explícitamente `last_synced_at` en cada sincronización.
 * @dataFlow
 *   Toast Auth (`getAuthToken`) + `public.stores.external_id` -> `GET /menus/v2/menus` (timeout 25s + 429 cap)
 *   -> merge con precios existentes en `toast_menu_items` -> upsert por lotes (`CHUNK_SIZE = 500`).
 * @notes
 * - [2026-11-30] Reemplazado `/partners/v1/restaurants` por consulta a `public.stores.external_id`, agregado
 *   `AbortSignal.timeout(25_000)` + reintentos `429 <= 3` (Ley #6), guardia `modifierOptionReferences || []`,
 *   protección de precios y corrección de colisión modificador vs platillo regular.
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { getAuthToken } from '@/lib/toast-api'

const TOAST_API_HOST = process.env.TOAST_API_HOST || 'https://ws-api.toasttab.com'
const FETCH_TIMEOUT_MS = 25_000
const MAX_RATE_LIMIT_RETRIES = 3

interface ToastMenuResponse {
    menus?: ToastMenu[]
    modifierGroupReferences?: Record<string, ToastModifierGroupRef>
    modifierOptionReferences?: Record<string, ToastModifierOptionRef>
}

interface ToastMenu {
    name: string
    guid: string
    menuGroups?: ToastMenuGroup[]
}

interface ToastMenuGroup {
    guid: string
    name: string
    menuItems?: ToastMenuItem[]
    menuGroups?: ToastMenuGroup[]
}

interface ToastMenuItem {
    guid: string
    name: string
    price?: number | null
    plu?: string | null
    sku?: string | null
    outOfStock?: boolean
    modifierGroupReferences?: number[]
}

interface ToastModifierGroupRef {
    referenceId: number
    name: string
    guid: string
    modifierOptionReferences?: number[]
}

interface ToastModifierOptionRef {
    referenceId: number
    name: string
    guid: string
    price?: number | null
    sku?: string | null
    plu?: string | null
}

interface FlattenedMenuItem {
    guid: string
    name: string
    sku: string | null
    price: number | null
    group_name: string
    is_modifier: boolean
    active: boolean
    last_synced_at: string
}

async function fetchToastWithTimeout(url: string, headers: Record<string, string>): Promise<Response> {
    let attempt = 0
    while (true) {
        const res = await fetch(url, {
            headers,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
            attempt += 1
            const retryAfterSec = Number(res.headers.get('retry-after') || 0)
            const backoffMs = Math.min(5000, Math.max(500, (Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : attempt * 1000)))
            await new Promise((r) => setTimeout(r, backoffMs))
            continue
        }
        return res
    }
}

async function fetchToastMenuTree(
    token: string,
    restaurantGuid: string,
    existingPriceByGuid: Map<string, number>,
    syncedAtIso: string
): Promise<FlattenedMenuItem[]> {
    const url = `${TOAST_API_HOST}/menus/v2/menus`

    const res = await fetchToastWithTimeout(url, {
        Authorization: `Bearer ${token}`,
        'Toast-Restaurant-External-ID': restaurantGuid,
    })

    if (!res.ok) {
        const txt = await res.text()
        throw new Error(`Toast Menus API Error (${res.status}): ${txt.slice(0, 400)}`)
    }

    const data = (await res.json()) as ToastMenuResponse | ToastMenu[]
    const menus = Array.isArray(data) ? data : data.menus || []
    const modGroups = Array.isArray(data) ? undefined : data.modifierGroupReferences
    const modOptions = Array.isArray(data) ? undefined : data.modifierOptionReferences

    const flatItems: FlattenedMenuItem[] = []

    const resolveSafePrice = (guid: string, rawPrice: number | null | undefined): number => {
        const parsed = rawPrice !== null && rawPrice !== undefined ? Number(rawPrice) : NaN
        if (Number.isFinite(parsed) && parsed > 0) return parsed
        const existing = existingPriceByGuid.get(guid)
        if (existing !== undefined && existing > 0) return existing
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
    }

    // 1. Modificadores
    if (modGroups && modOptions) {
        Object.values(modGroups).forEach((group) => {
            const groupName = `[Mod] ${group.name}`
            const optionRefs = Array.isArray(group.modifierOptionReferences) ? group.modifierOptionReferences : []
            optionRefs.forEach((optId) => {
                const opt = modOptions[optId]
                if (opt?.guid) {
                    flatItems.push({
                        guid: opt.guid,
                        name: opt.name,
                        sku: opt.sku || opt.plu || null,
                        price: resolveSafePrice(opt.guid, opt.price),
                        group_name: groupName,
                        is_modifier: true,
                        active: true,
                        last_synced_at: syncedAtIso,
                    })
                }
            })
        })
    }

    // 2. Menús regulares
    function processItem(item: ToastMenuItem, parentName: string) {
        if (!item?.guid) return
        flatItems.push({
            guid: item.guid,
            name: item.name,
            sku: item.sku || item.plu || null,
            price: resolveSafePrice(item.guid, item.price),
            group_name: parentName,
            is_modifier: false,
            // No desactivar globalmente las 15 sucursales por un outOfStock temporal de 1 tienda de referencia
            active: true,
            last_synced_at: syncedAtIso,
        })
    }

    function processGroup(group: ToastMenuGroup, parentName: string) {
        const fullGroup = parentName ? `${parentName} > ${group.name}` : group.name
        ;(group.menuItems || []).forEach((item) => processItem(item, fullGroup))
        if (Array.isArray(group.menuGroups)) {
            group.menuGroups.forEach((subGroup) => processGroup(subGroup, fullGroup))
        }
    }

    menus.forEach((menu) => {
        if (Array.isArray(menu.menuGroups)) {
            menu.menuGroups.forEach((group) => processGroup(group, menu.name))
        }
    })

    // Prioridad determinista para deduplicar por GUID (el último en el array gana en Map):
    // 0: Modificador no In Store -> 1: Modificador In Store -> 2: Platillo regular no In Store -> 3: Platillo regular In Store
    // Garantiza que un modificador JAMÁS sobrescriba a un platillo regular con el mismo GUID.
    const priorityScore = (item: FlattenedMenuItem): number => {
        const inStore = item.group_name.toLowerCase().includes('in store') ? 1 : 0
        const regularDish = item.is_modifier ? 0 : 2
        return regularDish + inStore
    }

    flatItems.sort((a, b) => priorityScore(a) - priorityScore(b))

    return Array.from(new Map(flatItems.map((item) => [item.guid, item])).values())
}

async function getReferenceRestaurantGuid(supabase: any): Promise<string | null> {
    // 1. Fuente oficial: tabla `public.stores` (external_id activo, preferir Lynwood o primera tienda con external_id)
    const { data: stores, error } = await supabase
        .from('stores')
        .select('name, external_id')
        .not('external_id', 'is', null)
        .order('name', { ascending: true })

    if (!error && Array.isArray(stores) && stores.length > 0) {
        const validStores = stores.filter((s: any) => typeof s.external_id === 'string' && s.external_id.trim().length > 0)
        const lynwood = validStores.find((s: any) => String(s.name || '').toLowerCase().includes('lynwood'))
        if (lynwood) return lynwood.external_id.trim()
        if (validStores[0]) return validStores[0].external_id.trim()
    }

    // 2. Fallback variable de entorno
    const envGuid = (process.env.TOAST_RESTAURANT_GUID || '').trim()
    return envGuid || null
}

export async function syncMenuFromToast() {
    console.log('🔄 Starting Menu Sync from Toast...')
    const supabase = await getSupabaseAdminClient()

    try {
        const token = await getAuthToken()
        if (!token) throw new Error('Could not authenticate with Toast')

        const referenceStoreGuid = await getReferenceRestaurantGuid(supabase)
        if (!referenceStoreGuid) {
            throw new Error('No store external_id found in Supabase stores table (or TOAST_RESTAURANT_GUID) to fetch menu from.')
        }

        // Cargar precios existentes para proteger precios válidos cuando Toast devuelve null/0
        const existingPriceByGuid = new Map<string, number>()
        for (let page = 0; page < 20; page++) {
            const from = page * 1000
            const { data: existingRows, error: existingErr } = await supabase
                .from('toast_menu_items')
                .select('guid, price')
                .order('guid', { ascending: true })
                .range(from, from + 999)
            if (existingErr) throw existingErr
            const chunk = existingRows || []
            for (const row of chunk) {
                const p = Number(row.price || 0)
                if (row.guid && Number.isFinite(p) && p > 0) {
                    existingPriceByGuid.set(row.guid, p)
                }
            }
            if (chunk.length < 1000) break
        }

        const syncedAtIso = new Date().toISOString()
        const items = await fetchToastMenuTree(token, referenceStoreGuid, existingPriceByGuid, syncedAtIso)
        console.log(`📦 Found ${items.length} menu items from store ${referenceStoreGuid}. Syncing to DB...`)

        const CHUNK_SIZE = 500
        for (let i = 0; i < items.length; i += CHUNK_SIZE) {
            const chunk = items.slice(i, i + CHUNK_SIZE)
            const { error } = await supabase
                .from('toast_menu_items')
                .upsert(chunk, { onConflict: 'guid' })

            if (error) {
                console.error('❌ Batch Upsert Error:', error.message)
                throw error
            }
        }

        console.log('✅ Menu Sync Complete!')
        return { success: true, count: items.length }
    } catch (e: any) {
        console.error('❌ Menu Sync Failed:', e?.message || e)
        return { success: false, error: e?.message || 'Unknown error syncing Toast menu' }
    }
}
