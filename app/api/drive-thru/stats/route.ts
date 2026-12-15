/**
 * @module api/drive-thru/stats
 * @description Endpoint GET que retorna las estadísticas de Drive-Thru por media hora (half-hour slots)
 *   para una tienda específica en una fecha dada.
 *
 * @businessRules
 * - **Media hora (Half-hour slots)**: Cada slot es un intervalo de 30 minutos: "06:00", "06:30", "07:00", etc.
 * - **Umbrales de velocidad**: 🟢 ≤210s, 🟡 211-300s, 🔴 >300s
 * - **dayTotal**: Suma de order_count de todos los slots del día.
 * - **dayAvg**: Promedio ponderado de duración del día = Σ(avg_duration × order_count) / Σ(order_count).
 * - **Orden**: Los slots se retornan ordenados por slot_index ASC (cronológico).
 *
 * @dataFlow
 * - GET /api/drive-thru/stats?storeId=UUID&date=YYYY-MM-DD
 *   → Consulta Supabase `dt_halfhour_stats` WHERE store_id = storeId AND business_date = date
 *   → Ordena por slot_index ASC
 *   → Calcula dayTotal y dayAvg
 *   → Retorna { slots[], dayTotal, dayAvg, date, storeId }
 *
 * @notes
 * - storeId es obligatorio. Si no se provee, retorna 400.
 * - date es opcional; default = hoy según regla de las 6 AM (`America/Los_Angeles`). También soporta `startDate..endDate` acotado a `maxDays <= 95`.
 * - Requiere sesión autenticada de personal vía `verifyStaffAuth` (con soporte `CRON_SECRET`).
 * - Protección `server-db-protection.md`: singleton `supabaseAdmin`, `0 SELECT *` en `dt_halfhour_stats`,
 *   candado `maxDays <= 95`, bloqueo de `skipCache` masivo y `maxDuration = 60`.
 */
import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
    DT_MAX_RANGE_DAYS,
    getLABusinessDateForTimestamp,
    isMassSkipCacheRequested,
    validateDateRangeMaxDays,
} from '@/lib/drive-thru-api'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function GET(request: NextRequest) {
    const auth = await verifyStaffAuth(request)
    if (!auth.authorized) return auth.response!

    try {
        const searchParams = request.nextUrl.searchParams

        // ─── Parámetros ───
        const storeId = (searchParams.get('storeId') || '').trim()
        if (!storeId) {
            return NextResponse.json(
                { error: 'Missing required parameter: storeId' },
                { status: 400 }
            )
        }

        // date / startDate..endDate: YYYY-MM-DD, default = hoy según regla 6 AM America/Los_Angeles
        const rawDate = (searchParams.get('date') || '').trim()
        const rawStart = (searchParams.get('startDate') || '').trim()
        const rawEnd = (searchParams.get('endDate') || '').trim()

        const startDate = rawStart || rawDate || getLABusinessDateForTimestamp()
        const endDate = rawEnd || startDate

        const rangeCheck = validateDateRangeMaxDays(startDate, endDate, DT_MAX_RANGE_DAYS.stats)
        if (!rangeCheck.ok) {
            return NextResponse.json({ error: rangeCheck.error }, { status: 400 })
        }

        const isMultiDay = startDate !== endDate
        if (isMassSkipCacheRequested(searchParams, { isMultiDay, isAllStores: storeId === 'all' })) {
            return NextResponse.json(
                { error: 'skipCache is blocked on multi-day or all-store stats queries.' },
                { status: 400 }
            )
        }

        // ─── Consultar Supabase con proyección escalar explícita (0 SELECT *) ───
        const slots: any[] = []
        let page = 0
        const pageSize = 1000
        const MAX_PAGES = 10
        let hasMore = true

        while (hasMore && page < MAX_PAGES) {
            let query = supabaseAdmin
                .from('dt_halfhour_stats')
                .select('id, store_id, store_name, business_date, slot, slot_index, order_count, avg_duration_sec, min_duration_sec, max_duration_sec, min_order_number, max_order_number, cars_per_hour_rate, total_sales')
                .eq('store_id', storeId)

            if (isMultiDay) {
                query = query.gte('business_date', startDate).lte('business_date', endDate)
            } else {
                query = query.eq('business_date', startDate)
            }

            const { data, error } = await query
                .order('business_date', { ascending: true })
                .order('slot_index', { ascending: true })
                .order('id', { ascending: true })
                .range(page * pageSize, (page + 1) * pageSize - 1)

            if (error) {
                console.error('[DT Stats] Supabase error:', error.message)
                return NextResponse.json({ error: error.message }, { status: 500 })
            }

            if (data && data.length > 0) {
                slots.push(...data)
                if (data.length < pageSize) hasMore = false
                else page++
            } else {
                hasMore = false
            }
        }

        // ─── Calcular dayTotal y dayAvg (promedio ponderado, guardia anti-0/0 y NaN) ───
        let dayTotal = 0
        let weightedSum = 0

        for (const slot of slots) {
            const count = Number(slot.order_count) || 0
            const avg = Number(slot.avg_duration_sec) || 0
            if (count > 0 && Number.isFinite(avg)) {
                dayTotal += count
                weightedSum += avg * count
            }
        }

        const dayAvg = dayTotal > 0 ? Math.round(weightedSum / dayTotal) : 0

        // Mapear campos de base de datos a los nombres esperados por el frontend
        const mappedSlots = slots.map((slot: any) => ({
            slot_label: slot.slot,
            slot_index: slot.slot_index,
            order_count: slot.order_count,
            avg_duration: slot.avg_duration_sec,
            min_duration: slot.min_duration_sec,
            max_duration: slot.max_duration_sec,
            store_id: slot.store_id,
            store_name: slot.store_name,
            business_date: slot.business_date
        }))

        return NextResponse.json({
            slots: mappedSlots,
            dayTotal,
            dayAvg,
            date: startDate,
            endDate,
            storeId
        })

    } catch (error: any) {
        console.error('[DT Stats] Error:', error)
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}
