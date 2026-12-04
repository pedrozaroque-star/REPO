/**
 * @module api/self-schedule/demand
 * @description Proporciona el mapa de demanda horaria proyectada de cocina y salón para la interfaz de auto-programación.
 * @businessRules
 * - Acceso exclusivo para administradores y supervisores (Admin/Supervisor).
 * - Calcula la demanda de personal por hora aplicando reglas de capacidad sobre las proyecciones de ventas de Intelligence V3.1.
 * - Soporta horarios de apertura y cierre dinámicos por tienda (incluyendo horarios extendidos de madrugada > 24h).
 * @dataFlow Cliente (Auto-Schedule / Demand Map) -> GET /api/self-schedule/demand -> generateSmartForecast -> JSON con desglose por hora.
 * @notes
 * - Horas de madrugada (0:00 a 5:59 AM) se indexan de 24 a 29.
 * - [2026-12-03] FIX CRÍTICO: Aplica horarios festivos oficiales (`getOfficialStoreHolidaySchedule`) + overrides de `phone_special_hours`
 *   y soporte completo de `weekly_hours` objeto/array (`normalizeWeeklyHours`).
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyAuthTokenAsync } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { generateSmartForecast } from '@/lib/intelligence'
import { addDays, format, parseISO, startOfWeek } from 'date-fns'
import { getLeadershipAvailability, LeadershipByShift, getDefaultLeadership } from '@/lib/leadership-availability'
import { getOfficialStoreHolidaySchedule } from '@/lib/holidays'
import { normalizeWeeklyHours } from '@/lib/phone-agent'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * GET /api/self-schedule/demand?weekStart=YYYY-MM-DD&storeId=xxx
 * Returns hourly demand projections for the Demand Map visualization
 */
export async function GET(request: NextRequest) {
    try {
        // 🛡️ AUTH CHECK - Admin/Supervisor only
        const authHeader = request.headers.get('Authorization')
        if (!authHeader) {
            return NextResponse.json({ error: 'Missing Authorization Header' }, { status: 401 })
        }

        const token = authHeader.replace(/^Bearer\s+/i, '').trim()
        const user = await verifyAuthTokenAsync(token, { req: request })

        if (!user) {
            return NextResponse.json({ error: 'Invalid Token' }, { status: 401 })
        }

        const roleLower = String(user.user_role || '').toLowerCase().trim()
        if (!['admin', 'supervisor', 'administrador'].includes(roleLower)) {
            return NextResponse.json({ error: 'Forbidden: Admin/Supervisor only' }, { status: 403 })
        }

        const { searchParams } = new URL(request.url)
        const weekStart = searchParams.get('weekStart')
        const storeId = searchParams.get('storeId')

        if (!weekStart || !storeId) {
            return NextResponse.json({ error: 'Missing weekStart or storeId' }, { status: 400 })
        }

        // Get store info
        const { data: store } = await supabaseAdmin
            .from('stores')
            .select('id, external_id, name, opening_time, closing_time, weekly_hours')
            .eq('external_id', storeId)
            .single()

        if (!store) {
            return NextResponse.json({ error: 'Store not found' }, { status: 404 })
        }
        const activeStore = store

        /**
         * Helper: Parse time string to unbounded hour (e.g. 01:00 -> 25)
         */
        function parseTimeUnbounded(timeStr: string | null): number {
            if (!timeStr) return 24; // Default midnight
            const [hStr] = timeStr.split(':');
            let h = parseInt(hStr, 10);
            if (h >= 0 && h <= 5) h += 24;
            return h;
        }

        const normalizedWeekly = normalizeWeeklyHours(activeStore.weekly_hours)

        function getStoreOpeningHour(dayOfWeek: number): number {
            const slot = normalizedWeekly[String(dayOfWeek)]
            if (slot && slot.open && slot.open !== 'CLOSED') {
                const v = parseTimeUnbounded(slot.open)
                return v > 24 ? v - 24 : v
            }
            const fallback = parseTimeUnbounded(activeStore.opening_time)
            return fallback > 24 ? fallback - 24 : fallback
        }

        /**
         * Get closing hour dynamically from DB config (object or array weekly_hours)
         */
        function getStoreClosingHour(dayOfWeek: number): number {
            const slot = normalizedWeekly[String(dayOfWeek)]
            if (slot && slot.close && slot.close !== 'CLOSED') {
                return parseTimeUnbounded(slot.close)
            }
            return parseTimeUnbounded(activeStore.closing_time)
        }

        // Fetch dynamic leadership availability for this store
        let leadership: LeadershipByShift
        try {
            const { byShift } = await getLeadershipAvailability(store.external_id, supabaseAdmin)
            leadership = byShift
        } catch (e) {
            console.warn('Failed to get leadership availability, using defaults')
            leadership = getDefaultLeadership()
        }

        // Generate forecast for each day of the week
        const weekStartDate = parseISO(weekStart)
        const weekEndDateStr = format(addDays(weekStartDate, 6), 'yyyy-MM-dd')

        const { data: weekSpecialHoursRows } = await supabaseAdmin
            .from('phone_special_hours')
            .select('store_id, event_date, is_closed, open_time, close_time, holiday_name')
            .eq('is_active', true)
            .gte('event_date', weekStart)
            .lte('event_date', weekEndDateStr)

        const days: {
            date: string
            hours: { hour: number; required_kitchen: number; required_foh: number; projected_sales: number }[]
            prepHour: number  // Changed from openHour - shows when prep/first shift starts
            closeHour: number
            isClosedHoliday?: boolean
            holidayName?: string | null
        }[] = []

        for (let i = 0; i < 7; i++) {
            const date = addDays(weekStartDate, i)
            const dateStr = format(date, 'yyyy-MM-dd')
            const dayOfWeek = date.getDay() // 0=Sun, 1=Mon, etc.

            const specialRows = (weekSpecialHoursRows || []).filter((r: any) => r.event_date === dateStr)
            const dbRule =
                specialRows.find((r: any) => r.store_id === store.id) ||
                specialRows.find((r: any) => r.store_id === null) ||
                null
            const officialRule = dbRule ? null : getOfficialStoreHolidaySchedule(dateStr)

            const isClosedHoliday = dbRule ? Boolean(dbRule.is_closed) : Boolean(officialRule?.is_closed)
            const holidayName = dbRule ? (dbRule.holiday_name || null) : (officialRule?.holiday_name_en || null)

            if (isClosedHoliday) {
                days.push({
                    date: dateStr,
                    hours: [],
                    prepHour: 0,
                    closeHour: 0,
                    isClosedHoliday: true,
                    holidayName
                })
                continue
            }

            let effectiveOpenHour = getStoreOpeningHour(dayOfWeek)
            let closeHour = getStoreClosingHour(dayOfWeek)
            const specialOpen = dbRule?.open_time || officialRule?.open_time || null
            const specialClose = dbRule?.close_time || officialRule?.close_time || null
            if (typeof specialOpen === 'string' && specialOpen.trim()) {
                const v = parseTimeUnbounded(specialOpen.trim().slice(0, 5))
                effectiveOpenHour = v > 24 ? v - 24 : v
            }
            if (typeof specialClose === 'string' && specialClose.trim()) {
                closeHour = parseTimeUnbounded(specialClose.trim().slice(0, 5))
            }
            const prepHour = effectiveOpenHour - 1

            try {
                const forecast = await generateSmartForecast(store.external_id, dateStr)

                if (forecast && forecast.hours) {
                    const filteredHours = forecast.hours
                        .filter(h => h.hour >= prepHour && h.hour < closeHour)
                        .map(h => ({
                            hour: h.hour,
                            required_kitchen: h.required_kitchen || 0,
                            required_foh: h.required_foh || 0,
                            projected_sales: h.projected_sales || 0
                        }))
                    days.push({
                        date: dateStr,
                        hours: filteredHours,
                        prepHour,
                        closeHour,
                        isClosedHoliday: false,
                        holidayName
                    })
                } else {
                    // No forecast available - push empty day
                    days.push({
                        date: dateStr,
                        hours: [],
                        prepHour,
                        closeHour,
                        isClosedHoliday: false,
                        holidayName
                    })
                }
            } catch (e) {
                console.warn(`Failed to get forecast for ${dateStr}:`, e)
                days.push({
                    date: dateStr,
                    hours: [],
                    prepHour,
                    closeHour,
                    isClosedHoliday: false,
                    holidayName
                })
            }
        }

        return NextResponse.json({
            success: true,
            storeName: store.name,
            storeId: store.external_id,
            weekStart,
            days,
            // Dynamic leadership availability by day and shift
            leadership: {
                am: leadership.am,
                pm: leadership.pm
            }
        })

    } catch (error: any) {
        console.error('Error fetching demand data:', error)
        return NextResponse.json({ error: error.message || 'Internal error' }, { status: 500 })
    }
}
