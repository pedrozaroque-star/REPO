/**
 * @module api/ventas/monthly/route
 * @description Endpoint seguro y paginado para el reporte Mensual de `/ventas/reportes`.
 *   Sustituye la lectura directa en navegador de `sales_daily_cache` para garantizar aislamiento
 *   estricto del lado servidor (`resolveVentasStoreScope`) en sesiones de `manager`.
 *
 * @businessRules
 * - Requiere autenticación live (`getServerUser`) para `admin`, `supervisor` y `manager`.
 * - Roles globales pueden consultar `'all'` o cualquier sucursal; `manager` solo puede consultar su propia sucursal.
 * - Valida fechas ISO (`YYYY-MM-DD`) y acota el rango a un máximo de `62` días (cubre mes completo + 6 días previos para el domingo).
 * - Proyección escalar/acotada explícita + paginación determinista `.order('business_date').order('store_id').range(...)`.
 *
 * @dataFlow
 * - Client (`/ventas/reportes` tab Mensual) -> `GET /api/ventas/monthly` -> `resolveVentasStoreScope` -> `sales_daily_cache` -> JSON `{ data }`.
 *
 * @notes
 * - [2026-12-29] Creado como parte del aislamiento estricto por sucursal para cuentas `manager` en el módulo Ventas.
 */

import { NextResponse } from 'next/server'
import { getServerUser } from '@/lib/auth-server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { diffCalendarDays, isValidIsoDate } from '@/lib/inventory/food-cost-sales-resolver'
import { resolveVentasStoreScope } from '@/lib/ventas-store-scope'

export const dynamic = 'force-dynamic'

const MONTHLY_ALLOWED_ROLES = ['admin', 'administrador', 'supervisor', 'manager', 'gerente', 'general_manager']
const PAGE_SIZE = 1000
const MAX_PAGES = 20

export async function GET(request: Request) {
    try {
        const user = await getServerUser(request)
        if (!user) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        }

        const role = (user.role || '').trim().toLowerCase()
        if (!MONTHLY_ALLOWED_ROLES.includes(role)) {
            return NextResponse.json({ error: 'Forbidden: Admins, Supervisors & Managers Only' }, { status: 403 })
        }

        const { searchParams } = new URL(request.url)
        const rawStoreId = (searchParams.get('storeId') || 'all').trim() || 'all'
        const startDate = (searchParams.get('start') || '').trim()
        const endDate = (searchParams.get('end') || '').trim()

        if (!startDate || !endDate) {
            return NextResponse.json({ error: 'Missing start or end date' }, { status: 400 })
        }
        if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate) || startDate > endDate) {
            return NextResponse.json({ error: 'Invalid date range (YYYY-MM-DD required, start <= end)' }, { status: 400 })
        }
        if (diffCalendarDays(startDate, endDate) > 62) {
            return NextResponse.json({ error: 'Date range exceeds maximum of 62 days' }, { status: 400 })
        }

        const supabase = await getSupabaseAdminClient()
        const scope = await resolveVentasStoreScope(user, rawStoreId, supabase)
        if (!scope.ok) {
            return NextResponse.json({ error: scope.error }, { status: scope.status })
        }

        let storeGuidFilter: string | null = null
        if (!scope.isGlobal) {
            storeGuidFilter = scope.storeExternalId!
        } else if (rawStoreId.toLowerCase() !== 'all') {
            if (/^\d+$/.test(rawStoreId)) {
                const { data: st } = await supabase
                    .from('stores')
                    .select('external_id')
                    .eq('id', Number(rawStoreId))
                    .maybeSingle()
                if (!st?.external_id) {
                    return NextResponse.json({ error: 'Store not found' }, { status: 404 })
                }
                storeGuidFilter = st.external_id
            } else {
                storeGuidFilter = rawStoreId
            }
        }

        const rows: any[] = []
        for (let page = 0; page < MAX_PAGES; page++) {
            const offset = page * PAGE_SIZE
            let q = supabase
                .from('sales_daily_cache')
                .select('business_date, store_id, net_sales, order_count, guest_count, hourly_data, uber_sales, doordash_sales, grubhub_sales, ebt_amount, ebt_count')
                .gte('business_date', startDate)
                .lte('business_date', endDate)
                .order('business_date', { ascending: true })
                .order('store_id', { ascending: true })
                .range(offset, offset + PAGE_SIZE - 1)

            if (storeGuidFilter) {
                q = q.eq('store_id', storeGuidFilter)
            }

            const { data, error } = await q
            if (error) {
                console.error('[VentasMonthly] DB read error:', error.message)
                return NextResponse.json({ error: 'Failed to load monthly sales data' }, { status: 502 })
            }
            if (!data || data.length === 0) break
            rows.push(...data)
            if (data.length < PAGE_SIZE) break
        }

        return NextResponse.json({
            data: rows,
            meta: {
                storeId: storeGuidFilter || 'all',
                start: startDate,
                end: endDate,
                rowCount: rows.length,
            },
        })
    } catch (e: any) {
        console.error('[VentasMonthly] API Error:', e)
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 })
    }
}
