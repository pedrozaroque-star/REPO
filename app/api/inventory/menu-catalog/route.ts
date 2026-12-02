/**
 * @module app/api/inventory/menu-catalog
 * @description Endpoint autenticado con RBAC estricto que entrega el catálogo de menú de Toast POS
 *   (`toast_menu_items`), recetas (`recipes`) e insumos (`inventory_items`) para `/inventory/menu`.
 * @businessRules
 * - Restringido exclusivamente a roles autorizados de gestión/recetas (`admin`, `supervisor`,
 *   `regional_manager`, `manager`, `gerente`, `general_manager`).
 * - Elimina consultas directas de navegador a PostgREST para evitar fugas por token expirado
 *   (caída silenciosa a rol `anon` devolviendo `[]`) y blindar costos confidenciales de proveedor.
 * - Paginación determinista `.order().range()` con columnas escalares explícitas (cero `SELECT *`).
 * @dataFlow
 *   `/inventory/menu` -> `GET /api/inventory/menu-catalog` (`verifyStaffAuth` + `supabaseAdmin`) -> JSON (`no-store`).
 * @notes
 * - [2026-11-30] Creado como parte de la auditoría integral de `/inventory/menu` (Ley #1 y #4 de protección de servidor).
 */

import { NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MENU_CATALOG_READ_ROLES = [
    'admin',
    'supervisor',
    'regional_manager',
    'manager',
    'gerente',
    'general_manager',
]

const PAGE_SIZE = 1000
const MAX_PAGES = 20

async function fetchAllScalarPages<T = any>(
    buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>
): Promise<{ rows: T[]; truncated: boolean }> {
    const rows: T[] = []
    let truncated = false
    for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE
        const { data, error } = await buildQuery(from, from + PAGE_SIZE - 1)
        if (error) throw error
        const chunk = data || []
        rows.push(...chunk)
        if (chunk.length < PAGE_SIZE) break
        if (page === MAX_PAGES - 1) truncated = true
    }
    return { rows, truncated }
}

export async function GET(request: Request) {
    const auth = await verifyStaffAuth(request, { allowedRoles: MENU_CATALOG_READ_ROLES, allowCron: true })
    if (!auth.authorized) {
        return (
            auth.response ||
            NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
        )
    }

    try {
        const supabase = await getSupabaseAdminClient()
        const [menuRes, recipeRes, invRes] = await Promise.all([
            fetchAllScalarPages<any>((from, to) =>
                supabase
                    .from('toast_menu_items')
                    .select('guid, name, sku, price, group_name, is_modifier, active, recipe_na, last_synced_at')
                    .order('group_name', { ascending: true })
                    .order('guid', { ascending: true })
                    .range(from, to)
            ),
            fetchAllScalarPages<any>((from, to) =>
                supabase
                    .from('recipes')
                    .select('id, toast_menu_item_guid, inventory_item_id, quantity, unit, type')
                    .order('id', { ascending: true })
                    .range(from, to)
            ),
            fetchAllScalarPages<any>((from, to) =>
                supabase
                    .from('inventory_items')
                    .select('id, sku, name, purchase_unit_cost, quantity_per_unit, unit_measure, unit_type, yield_percent, is_bodega')
                    .order('id', { ascending: true })
                    .range(from, to)
            ),
        ])

        return NextResponse.json(
            {
                menuItems: menuRes.rows,
                recipes: recipeRes.rows,
                inventoryItems: invRes.rows,
                truncated: menuRes.truncated || recipeRes.truncated || invRes.truncated,
            },
            {
                headers: {
                    'Cache-Control': 'no-store, no-cache, must-revalidate',
                },
            }
        )
    } catch (e: any) {
        console.error('[menu-catalog] Error loading catalog:', e?.message || e)
        return NextResponse.json(
            { error: e?.message || 'Failed to load menu catalog' },
            { status: 500 }
        )
    }
}
