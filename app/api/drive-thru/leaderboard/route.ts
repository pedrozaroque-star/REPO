/**
 * @module api/drive-thru/leaderboard
 * @description Endpoint GET que retorna el leaderboard (ranking) de Drive-Thru para todas las tiendas.
 *   Muestra el promedio de tiempo DT por tienda, ordenado del más rápido al más lento.
 *
 * @businessRules
 * - **Umbrales de velocidad**: 🟢 ≤210s (3.5 min), 🟡 211-300s (5 min), 🔴 >300s
 * - **Business Date**: Día laboral 6 AM → 5:59 AM siguiente (zona America/Los_Angeles).
 * - **Slot (opcional)**: Si se provee un slot (ej: "14:30"), el leaderboard se filtra solo a esa media hora.
 *   Si no se provee, se usa el acumulado del día completo.
 * - **Global Avg**: Promedio ponderado de duración entre TODAS las tiendas (total_duration / total_cars).
 * - **Total Cars**: Suma de order_count de todas las tiendas para la fecha/slot indicado.
 *
 * @dataFlow
 * - GET /api/drive-thru/leaderboard?date=YYYY-MM-DD&slot=HH:MM
 *   → getLeaderboard(date, slot) de @/lib/drive-thru-api
 *   → Consulta dt_halfhour_stats agrupando por store
 *   → Retorna entries[] ordenados por avg_duration ASC
 *
 * @notes
 * - Requiere sesión autenticada de personal vía `verifyStaffAuth` (con soporte `CRON_SECRET`).
 * - Si date no se provee, se usa la fecha laboral de hoy según regla de las 6:00 AM (`America/Los_Angeles`).
 * - Protección `server-db-protection.md`: candado `maxDays <= 95`, bloqueo de `skipCache` masivo y `maxDuration = 60`.
 */
import { NextRequest, NextResponse } from 'next/server'
import {
    DT_MAX_RANGE_DAYS,
    HALF_HOUR_SLOTS,
    getLABusinessDateForTimestamp,
    getLeaderboard,
    isMassSkipCacheRequested,
    validateDateRangeMaxDays,
} from '@/lib/drive-thru-api'
import { verifyStaffAuth } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function GET(request: NextRequest) {
    const auth = await verifyStaffAuth(request)
    if (!auth.authorized) return auth.response!

    try {
        const searchParams = request.nextUrl.searchParams

        // ─── Parámetros ───
        // date / startDate: YYYY-MM-DD, default = hoy según regla 6 AM America/Los_Angeles
        const date = (searchParams.get('startDate') || searchParams.get('date') || '').trim() || getLABusinessDateForTimestamp()
        const rawEndDate = (searchParams.get('endDate') || '').trim()
        const endDate = rawEndDate || undefined
        const effectiveEnd = endDate || date

        const rangeCheck = validateDateRangeMaxDays(date, effectiveEnd, DT_MAX_RANGE_DAYS.leaderboard)
        if (!rangeCheck.ok) {
            return NextResponse.json({ error: rangeCheck.error }, { status: 400 })
        }

        if (isMassSkipCacheRequested(searchParams, { isMultiDay: effectiveEnd !== date, isAllStores: true })) {
            return NextResponse.json(
                { error: 'skipCache is blocked on multi-store leaderboard queries to protect database stability.' },
                { status: 400 }
            )
        }

        // slot: HH:MM (opcional), ej: "14:30"
        const rawSlot = (searchParams.get('slot') || '').trim()
        const slot = rawSlot || undefined
        if (slot && !HALF_HOUR_SLOTS.includes(slot)) {
            return NextResponse.json(
                { error: `Invalid slot format "${slot}". Expected half-hour HH:MM slot (e.g. "06:00", "14:30").` },
                { status: 400 }
            )
        }

        // ─── Obtener leaderboard ───
        const entries = await getLeaderboard(date, slot, endDate)

        // ─── Calcular globalAvg y totalCars (con guardia anti-NaN / 0/0) ───
        let totalDuration = 0
        let totalCars = 0

        for (const entry of entries) {
            const count = Number(entry.order_count) || 0
            const avgSec = Number(entry.avg_duration_sec) || 0
            if (count > 0 && Number.isFinite(avgSec)) {
                totalCars += count
                totalDuration += avgSec * count
            }
        }

        const globalAvg = totalCars > 0 ? Math.round(totalDuration / totalCars) : 0

        return NextResponse.json({
            entries,
            globalAvg,
            totalCars,
            date,
            endDate: effectiveEnd,
            slot: slot || null
        })

    } catch (error: any) {
        console.error('[DT Leaderboard] Error:', error)
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}
