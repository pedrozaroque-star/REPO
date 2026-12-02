/**
 * @module app/api/inventory/items/route
 * @description API CRUD para el catálogo maestro de insumos de inventario (`inventory_items`) y sus categorías (`inventory_categories`).
 * @businessRules
 * - GET devuelve todos los insumos ordenados alfabéticamente usando paginación determinista `.range()` (sin tope silencioso de 1,000 filas) junto con sus categorías.
 * - POST crea insumos nuevos validando campos requeridos, costos >= 0, `quantity_per_unit > 0` y `yield_percent` (`1..100`).
 * - PUT realiza actualización parcial segura (jamás resetea campos omitidos como `is_bodega`, `yield_percent`, `quantity_per_unit`, `unit_measure` o `sku`).
 * @dataFlow
 * - UI Inventario / Food Cost / RecipeModal -> GET/POST/PUT `/api/inventory/items` -> `inventory_items` + `inventory_categories` (Supabase).
 * @notes
 * - [2026-11-19] Reemplazado `select('*')` por columnas escalares explícitas.
 * - [2026-11-23] `Cache-Control: no-store`, `getSupabaseAdminClient()` tras `verifyStaffAuth`, validación estricta de `0` y `yield_percent`.
 * - [2026-11-30] Agregado `force-dynamic` + `maxDuration = 60`, paginación determinista `.order('id').range()`,
 *   `'gerente'` y `'regional_manager'` en `INVENTORY_WRITE_ROLES`, proyección explícita en POST/PUT,
 *   `PUT` no destructivo y manejo de `400`/`404` en JSON/UUID.
 * - [2026-12-02] Oleada 0 Seguridad RBAC: agregado `allowedRoles` explícito en `GET` (`INVENTORY_READ_ROLES`) y alineado
 *   `INVENTORY_WRITE_ROLES` con `ALLOWED_FOOD_COST_ROLES` + `'regional_manager'` para impedir que roles operativos no autorizados
 *   (`asistente`, `shift_leader`, etc.) lean o alteren `purchase_unit_cost` confidencial (sin afectar Orden Diaria, Traslados ni Cocina).
 */
import { NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import { ALLOWED_FOOD_COST_ROLES } from '@/lib/inventory/tvf-access-scope'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const INVENTORY_READ_ROLES = [
    ...ALLOWED_FOOD_COST_ROLES,
    'regional_manager',
]

const INVENTORY_WRITE_ROLES = [
    ...ALLOWED_FOOD_COST_ROLES,
    'regional_manager',
]

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAGE_SIZE = 1000
const MAX_PAGES = 20

const INVENTORY_ITEM_SELECT = `
    id,
    name,
    sku,
    category_id,
    unit_type,
    quantity_per_unit,
    unit_measure,
    purchase_unit_cost,
    yield_percent,
    alert_threshold,
    is_bodega,
    category:inventory_categories(name)
`

function parseCreateItemPayload(body: Record<string, any>) {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const unitType = typeof body.unit_type === 'string' ? body.unit_type.trim() : ''
    const categoryId = typeof body.category_id === 'string' ? body.category_id.trim() : ''

    if (!name || !unitType || !categoryId) {
        return { error: 'Missing required fields' }
    }

    const rawCost = body.cost !== undefined ? body.cost : body.purchase_unit_cost
    const parsedCost =
        rawCost !== undefined && rawCost !== null && String(rawCost).trim() !== ''
            ? Number(rawCost)
            : null
    if (parsedCost !== null && (!Number.isFinite(parsedCost) || parsedCost < 0)) {
        return { error: 'Invalid cost: must be a non-negative number' }
    }

    const parsedQtyPerUnit =
        body.quantity_per_unit !== undefined &&
        body.quantity_per_unit !== null &&
        String(body.quantity_per_unit).trim() !== ''
            ? Number(body.quantity_per_unit)
            : 1
    if (!Number.isFinite(parsedQtyPerUnit) || parsedQtyPerUnit <= 0) {
        return { error: 'Invalid quantity_per_unit: must be greater than 0' }
    }

    const parsedYield =
        body.yield_percent !== undefined &&
        body.yield_percent !== null &&
        String(body.yield_percent).trim() !== ''
            ? Number(body.yield_percent)
            : 100
    if (!Number.isFinite(parsedYield) || parsedYield < 1 || parsedYield > 100) {
        return { error: 'Invalid yield_percent: must be between 1 and 100' }
    }

    const parsedThreshold =
        body.alert_threshold !== undefined &&
        body.alert_threshold !== null &&
        String(body.alert_threshold).trim() !== ''
            ? Number(body.alert_threshold)
            : null
    if (parsedThreshold !== null && (!Number.isFinite(parsedThreshold) || parsedThreshold < 0)) {
        return { error: 'Invalid alert_threshold: must be a non-negative number' }
    }

    const sku = typeof body.sku === 'string' && body.sku.trim() !== '' ? body.sku.trim() : null
    const unitMeasure =
        typeof body.unit_measure === 'string' && body.unit_measure.trim() !== ''
            ? body.unit_measure.trim()
            : 'pza'

    return {
        values: {
            name,
            sku,
            unit_type: unitType,
            quantity_per_unit: parsedQtyPerUnit,
            unit_measure: unitMeasure,
            category_id: categoryId,
            purchase_unit_cost: parsedCost,
            yield_percent: parsedYield,
            alert_threshold: parsedThreshold,
            is_bodega: Boolean(body.is_bodega),
        },
    }
}

function parseUpdateItemPayload(body: Record<string, any>) {
    const patch: Record<string, any> = {}

    if (body.name !== undefined) {
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        if (!name) return { error: 'Invalid name: cannot be empty' }
        patch.name = name
    }

    if (body.unit_type !== undefined) {
        const unitType = typeof body.unit_type === 'string' ? body.unit_type.trim() : ''
        if (!unitType) return { error: 'Invalid unit_type: cannot be empty' }
        patch.unit_type = unitType
    }

    if (body.category_id !== undefined) {
        const categoryId = typeof body.category_id === 'string' ? body.category_id.trim() : ''
        if (!categoryId) return { error: 'Invalid category_id: cannot be empty' }
        patch.category_id = categoryId
    }

    if (body.cost !== undefined || body.purchase_unit_cost !== undefined) {
        const rawCost = body.cost !== undefined ? body.cost : body.purchase_unit_cost
        const parsedCost =
            rawCost !== null && String(rawCost).trim() !== '' ? Number(rawCost) : null
        if (parsedCost !== null && (!Number.isFinite(parsedCost) || parsedCost < 0)) {
            return { error: 'Invalid cost: must be a non-negative number' }
        }
        patch.purchase_unit_cost = parsedCost
    }

    if (body.quantity_per_unit !== undefined) {
        const parsedQpu =
            body.quantity_per_unit !== null && String(body.quantity_per_unit).trim() !== ''
                ? Number(body.quantity_per_unit)
                : NaN
        if (!Number.isFinite(parsedQpu) || parsedQpu <= 0) {
            return { error: 'Invalid quantity_per_unit: must be greater than 0' }
        }
        patch.quantity_per_unit = parsedQpu
    }

    if (body.yield_percent !== undefined) {
        const parsedYield =
            body.yield_percent !== null && String(body.yield_percent).trim() !== ''
                ? Number(body.yield_percent)
                : NaN
        if (!Number.isFinite(parsedYield) || parsedYield < 1 || parsedYield > 100) {
            return { error: 'Invalid yield_percent: must be between 1 and 100' }
        }
        patch.yield_percent = parsedYield
    }

    if (body.alert_threshold !== undefined) {
        const parsedThreshold =
            body.alert_threshold !== null && String(body.alert_threshold).trim() !== ''
                ? Number(body.alert_threshold)
                : null
        if (parsedThreshold !== null && (!Number.isFinite(parsedThreshold) || parsedThreshold < 0)) {
            return { error: 'Invalid alert_threshold: must be a non-negative number' }
        }
        patch.alert_threshold = parsedThreshold
    }

    if (body.sku !== undefined) {
        patch.sku = typeof body.sku === 'string' && body.sku.trim() !== '' ? body.sku.trim() : null
    }

    if (body.unit_measure !== undefined) {
        const unitMeasure = typeof body.unit_measure === 'string' ? body.unit_measure.trim() : ''
        if (!unitMeasure) return { error: 'Invalid unit_measure: cannot be empty' }
        patch.unit_measure = unitMeasure
    }

    if (body.is_bodega !== undefined) {
        patch.is_bodega = Boolean(body.is_bodega)
    }

    if (Object.keys(patch).length === 0) {
        return { error: 'No valid fields provided for update' }
    }

    return { values: patch }
}

export async function GET(request: Request) {
    const auth = await verifyStaffAuth(request, { allowedRoles: INVENTORY_READ_ROLES, allowCron: true })
    if (!auth.authorized) return auth.response!

    const supabase = await getSupabaseAdminClient()

    const items: any[] = []
    for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE
        const { data, error } = await supabase
            .from('inventory_items')
            .select(INVENTORY_ITEM_SELECT)
            .order('name', { ascending: true })
            .order('id', { ascending: true })
            .range(from, from + PAGE_SIZE - 1)

        if (error) {
            return NextResponse.json({ error: error.message }, { status: 500 })
        }
        const chunk = data || []
        items.push(...chunk)
        if (chunk.length < PAGE_SIZE) break
    }

    const { data: categories, error: categoriesError } = await supabase
        .from('inventory_categories')
        .select('id, name')
        .order('name', { ascending: true })

    if (categoriesError) {
        return NextResponse.json({ error: categoriesError.message }, { status: 500 })
    }

    return NextResponse.json(
        { items, categories: categories || [] },
        {
            headers: {
                'Cache-Control': 'no-store, no-cache, must-revalidate',
            },
        }
    )
}

export async function POST(request: Request) {
    const auth = await verifyStaffAuth(request, { allowedRoles: INVENTORY_WRITE_ROLES, allowCron: true })
    if (!auth.authorized) return auth.response!

    let body: any
    try {
        body = await request.json()
    } catch {
        return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }

    const parsed = parseCreateItemPayload(body || {})
    if (parsed.error || !parsed.values) {
        return NextResponse.json({ error: parsed.error || 'Invalid payload' }, { status: 400 })
    }

    const supabase = await getSupabaseAdminClient()
    const { data, error } = await supabase
        .from('inventory_items')
        .insert(parsed.values)
        .select(INVENTORY_ITEM_SELECT)
        .single()

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json(data)
}

export async function PUT(request: Request) {
    const auth = await verifyStaffAuth(request, { allowedRoles: INVENTORY_WRITE_ROLES, allowCron: true })
    if (!auth.authorized) return auth.response!

    let body: any
    try {
        body = await request.json()
    } catch {
        return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
    }

    const id = typeof body?.id === 'string' ? body.id.trim() : ''
    if (!id || !UUID_REGEX.test(id)) {
        return NextResponse.json({ error: 'Invalid or missing item id' }, { status: 400 })
    }

    const parsed = parseUpdateItemPayload(body || {})
    if (parsed.error || !parsed.values) {
        return NextResponse.json({ error: parsed.error || 'Invalid payload' }, { status: 400 })
    }

    const supabase = await getSupabaseAdminClient()
    const { data, error } = await supabase
        .from('inventory_items')
        .update({
            ...parsed.values,
            updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select(INVENTORY_ITEM_SELECT)
        .maybeSingle()

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
    if (!data) {
        return NextResponse.json({ error: 'Inventory item not found' }, { status: 404 })
    }

    return NextResponse.json(data)
}
