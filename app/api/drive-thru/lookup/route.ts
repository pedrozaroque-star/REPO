/**
 * @module api/drive-thru/lookup
 * @description Endpoint GET para listar órdenes individuales Drive-Thru con soporte para
 *   listado completo por fecha y búsqueda por número de orden. Al hacer clic en una orden
 *   el frontend usa /api/toast-order-detail para mostrar el ticket/recibo.
 *
 * @businessRules
 * - **Modo lista (sin orderNumber)**: Lista TODAS las órdenes DT de una fecha, filtradas
 *   opcionalmente por tienda. Paginación con limit/offset para rendimiento.
 * - **Modo búsqueda (con orderNumber)**: Busca coincidencia en `dt_orders.order_number`.
 * - **Filtros opcionales**: storeId (UUID de tienda) y date (YYYY-MM-DD, business_date).
 * - **Límite default**: 200 órdenes. Soporta paginación con offset.
 * - **Ordenamiento**: Por `opened_at` descendente (la orden más reciente primero).
 * - **Retorna order_guid**: Necesario para que el frontend pueda llamar a
 *   /api/toast-order-detail?guid=X&storeId=X y mostrar el ticket/recibo.
 *
 * @dataFlow
 * - GET /api/drive-thru/lookup?date=YYYY-MM-DD&storeId=UUID&orderNumber=123&limit=200&offset=0
 *   → Consulta Supabase `dt_orders` con filtros aplicados
 *   → Ordena por opened_at DESC
 *   → Retorna { orders[], count, total }
 *
 * @notes
 * - Requiere sesión autenticada de personal vía `verifyStaffAuth` (con soporte `CRON_SECRET`).
 * - Si no se pasa date ni orderNumber, usa la fecha laboral actual (regla 6 AM `America/Los_Angeles`).
 * - Si se busca por `orderNumber` sin fecha, acota automáticamente a los últimos 35 días laborales para
 *   evitar escaneos completos sobre `dt_orders` (`231 MB`, ~414k filas).
 * - Protección `server-db-protection.md`: singleton `supabaseAdmin`, `0 SELECT *`, `maxDays <= 65`,
 *   tope `offset <= 5000`, desempate determinista `.order('id')` y bloqueo de `skipCache` masivo.
 */
import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
    DT_MAX_RANGE_DAYS,
    getLABusinessDateForTimestamp,
    isMassSkipCacheRequested,
    isValidIsoDate,
    shiftIsoDateDays,
    validateDateRangeMaxDays,
} from '@/lib/drive-thru-api'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MAX_LOOKUP_OFFSET = 5000

export async function GET(request: NextRequest) {
    const auth = await verifyStaffAuth(request)
    if (!auth.authorized) return auth.response!

    try {
        const searchParams = request.nextUrl.searchParams

        // ─── Parámetros ───
        const rawOrderNum = (searchParams.get('orderNumber') || '').trim()
        const orderNumber = rawOrderNum ? rawOrderNum.slice(0, 32) : undefined
        const rawStoreId = (searchParams.get('storeId') || '').trim()
        const storeId = rawStoreId && rawStoreId !== 'all' ? rawStoreId : undefined

        const parsedLimit = parseInt(searchParams.get('limit') || '200', 10)
        const parsedOffset = parseInt(searchParams.get('offset') || '0', 10)
        const offset = Number.isFinite(parsedOffset) ? parsedOffset : 0
        if (offset < 0 || offset > MAX_LOOKUP_OFFSET) {
            return NextResponse.json(
                { error: `Invalid offset. Must be between 0 and ${MAX_LOOKUP_OFFSET}. Narrow your date/store filter instead.` },
                { status: 400 }
            )
        }

        // Date / Range: validar estrictamente para impedir Seq Scan sobre dt_orders (231 MB)
        const rawDate = (searchParams.get('date') || '').trim()
        const rawStart = (searchParams.get('startDate') || '').trim()
        const rawEnd = (searchParams.get('endDate') || '').trim()

        let date: string | undefined = rawDate || undefined
        let startDate: string | undefined
        let endDate: string | undefined

        if (rawStart || rawEnd) {
            const effStart = rawStart || rawDate
            const effEnd = rawEnd || effStart
            const rangeCheck = validateDateRangeMaxDays(effStart, effEnd, DT_MAX_RANGE_DAYS.lookup)
            if (!rangeCheck.ok) {
                return NextResponse.json({ error: rangeCheck.error }, { status: 400 })
            }
            startDate = effStart
            endDate = effEnd
        } else if (date) {
            if (!isValidIsoDate(date)) {
                return NextResponse.json(
                    { error: 'Invalid date format. Expected valid YYYY-MM-DD.' },
                    { status: 400 }
                )
            }
        } else if (!orderNumber) {
            date = getLABusinessDateForTimestamp()
        } else {
            // Búsqueda por número de orden sin fecha explícita: acotar a últimos 35 días laborales LA
            endDate = getLABusinessDateForTimestamp()
            startDate = shiftIsoDateDays(endDate, -34)
        }

        const isMultiDay = Boolean(startDate && endDate && startDate !== endDate)
        if (isMassSkipCacheRequested(searchParams, { isMultiDay, isAllStores: !storeId })) {
            return NextResponse.json(
                { error: 'skipCache is blocked on multi-day or all-store order lookup queries.' },
                { status: 400 }
            )
        }

        const maxAllowedLimit = isMultiDay ? 500 : 1000
        const limit = Number.isFinite(parsedLimit)
            ? Math.max(1, Math.min(parsedLimit, maxAllowedLimit))
            : 200

        // Primero: contar total de resultados (columna escalar id, cero SELECT *)
        let countQuery = supabaseAdmin
            .from('dt_orders')
            .select('id', { count: 'exact', head: true })

        if (orderNumber) countQuery = countQuery.eq('order_number', orderNumber)
        if (storeId) countQuery = countQuery.eq('store_id', storeId)
        if (date) {
            countQuery = countQuery.eq('business_date', date)
        } else if (startDate && endDate) {
            countQuery = countQuery.gte('business_date', startDate).lte('business_date', endDate)
        }

        const { count: total, error: countErr } = await countQuery
        if (countErr) {
            console.error('[DT Lookup] Count error:', countErr.message)
            return NextResponse.json({ error: countErr.message }, { status: 500 })
        }

        // Segundo: obtener datos paginados con proyección escalar explícita y desempate .order('id')
        let query = supabaseAdmin
            .from('dt_orders')
            .select('id, store_id, store_name, business_date, order_guid, order_number, opened_at, closed_at, duration_seconds, half_hour_slot, hour, net_sales')

        if (orderNumber) query = query.eq('order_number', orderNumber)
        if (storeId) query = query.eq('store_id', storeId)
        if (date) {
            query = query.eq('business_date', date)
        } else if (startDate && endDate) {
            query = query.gte('business_date', startDate).lte('business_date', endDate)
        }

        const validSortFields = [
            'order_number',
            'store_name',
            'half_hour_slot',
            'opened_at',
            'closed_at',
            'duration_seconds',
            'net_sales'
        ]
        const sortByParam = searchParams.get('sortBy') || 'opened_at'
        const sortBy = validSortFields.includes(sortByParam) ? sortByParam : 'opened_at'
        const sortOrder = searchParams.get('sortOrder') || 'desc'
        const ascending = sortOrder === 'asc'

        query = query.order(sortBy, { ascending })
        if (sortBy !== 'opened_at') {
            query = query.order('opened_at', { ascending: false })
        }
        query = query.order('id', { ascending }).range(offset, offset + limit - 1)

        const { data: orders, error } = await query

        if (error) {
            console.error('[DT Lookup] Supabase error:', error.message)
            return NextResponse.json({ error: error.message }, { status: 500 })
        }

        return NextResponse.json({
            orders: orders || [],
            count: (orders || []).length,
            total: total || 0,
            date: date || null,
            offset,
            limit
        })

    } catch (error: any) {
        console.error('[DT Lookup] Error:', error)
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}
