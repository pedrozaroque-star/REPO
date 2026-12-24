
/**
 * @module SalesForecastIntelligence
 * @description Motor canónico de proyección diaria y horaria de ventas para Tacos Gavilan.
 * @businessRules
 * - El día operativo comprende de 6:00 AM a 5:59 AM del día siguiente.
 * - La venta se proyecta como tráfico (tickets) por ticket promedio cuando existen datos confiables.
 * - Una proyección guardada permanece congelada salvo recálculo explícito.
 * @dataFlow sales_daily_cache + stores + eventos + clima -> forecast diario -> curva horaria y dotación.
 * @notes
 * - La curva horaria se normaliza al total diario para impedir inflación por huecos o doble conteo después de medianoche.
 * - [2026-12-23] Intelligence v3.2:
 *   1. Exporta `INTELLIGENCE_MODEL_VERSION = 'Intelligence v3.2'`; preserva siempre `manual_override === true`.
 *   2. Excluye festivos cortos/cerrados, festivos mayores, víspera de Thanksgiving, rampa navideña y días con `tickets = 0` o venta <25% de la mediana en `recentComparables` (elimina el desplome de -31.7% del 7 ene 2027).
 *   3. Usa `outlierSafeWeightedMean` (decay exponencial 0.85, sin recortar picos alcistas al P90) y `weightedAverageCheck`.
 *   4. Aplica índice estacional YoY por semana de cadena (`getChainSeasonalIndex`) y mezcla 65/35 con el mismo día de semana del año anterior escalado por crecimiento YoY de 28 días de la tienda.
 *   5. En festivos/vísperas/rampa navideña usa *Lift Ratio* normalizado al día de semana con afinidad entre-semana/fin-de-semana (`getChainHolidayLiftRatio`), eliminando el bug `historyPoints.length >= 4` (siempre falso en 2026).
 *   6. Corrige `_memCache` (saltado con `forceRecalculate`, tope de 300 entradas y nunca cachea errores DB), claves fantasma post-medianoche (`"24": 0` vs `"0": 400`), y fallback de tickets (`$18.50` en lugar de `$25`, `0` personal si ventas = `0`).
 *   Backtest real 15.7 meses (7,115 tienda-días): WAPE `7.04% -> 5.72%`, Dic 2026 `9.00% (congelado) / 8.02% (fresco) -> 5.98%`, Ene 2026 `10.32% -> 6.41%`, festivos/vísperas `18.61% -> 7.99%`.
 */

import { subYears } from 'date-fns'
import { clamp, empiricalConfidenceBand, median, outlierSafeWeightedMean, safeRatio, weightedAverageCheck } from '@/lib/forecast-statistics'
import { getOfficialStoreHolidaySchedule } from '@/lib/holidays'
import { normalizeStoreWeeklyHours } from '@/lib/store-hours-schedule'
import {
    addDaysIso,
    getChainHolidayLiftRatio,
    getChainSeasonalIndex,
    getStoreYoYGrowth,
    isSpecialEventOrEve,
} from '@/lib/intelligence-seasonality'

export const INTELLIGENCE_MODEL_VERSION = 'Intelligence v3.2'
/** Official rollout boundary: dates before this Monday stay locked on their historical v3.1 cache. */
export const INTELLIGENCE_V32_START_DATE = '2026-12-21'

export function isAcceptedCachedModelForDate(model: string | null | undefined, businessDate: string): boolean {
    if (model === INTELLIGENCE_MODEL_VERSION) return true
    if (businessDate < INTELLIGENCE_V32_START_DATE && model === 'Intelligence v3.1') return true
    return false
}

/**
 * Calcula las tendencias específicas por día de la semana (`specificTrendFactor` y `specificTicketTrend`)
 * evitando el sesgo holiday-vs-regular cuando `usesHolidayPeers === true` (ej. 1 de enero o cierres de 4 PM):
 * en lugar de dividir días recientes regulares contra días festivos históricos (lo cual inflaba +15%),
 * compara días regulares recientes contra los mismos días regulares del año anterior (YoY), o devuelve 1.0.
 */
export function computeHolidaySafeSpecificTrends(params: {
    usesHolidayPeers: boolean
    targetDayOfWeek: number
    recentTrendData: any[]
    lastYearTrendData: any[]
    historyPoints: any[]
    getTickets: (row: any) => number
}): { specificTrendFactor: number; specificTicketTrend: number } {
    const {
        usesHolidayPeers,
        targetDayOfWeek,
        recentTrendData,
        lastYearTrendData,
        historyPoints,
        getTickets,
    } = params

    let specificTrendFactor = 1.0
    let specificTicketTrend = 1.0

    if (!recentTrendData || recentTrendData.length === 0) {
        return { specificTrendFactor, specificTicketTrend }
    }

    const recentSameWeekdays = recentTrendData.filter((d: any) => {
        const dt = new Date(d.business_date)
        if (dt.getUTCDay() !== targetDayOfWeek) return false
        if (usesHolidayPeers && getOfficialStoreHolidaySchedule(String(d.business_date))) return false
        return true
    })

    let sumRecentSales = 0
    let countRecentSales = 0
    let sumRecentTickets = 0
    let countRecentTickets = 0
    recentSameWeekdays.forEach((d: any) => {
        const sales = Number(d.net_sales)
        if (Number.isFinite(sales) && sales > 100) {
            sumRecentSales += sales
            countRecentSales++
        }
        const dayTickets = getTickets(d)
        if (dayTickets > 10) {
            sumRecentTickets += dayTickets
            countRecentTickets++
        }
    })

    const comparatorPoints = usesHolidayPeers
        ? (lastYearTrendData || []).filter((h: any) => {
              const dt = new Date(h.business_date)
              return (
                  dt.getUTCDay() === targetDayOfWeek &&
                  !getOfficialStoreHolidaySchedule(String(h.business_date))
              )
          })
        : (historyPoints || [])

    let sumHistSales = 0
    let countHistSales = 0
    let sumHistTickets = 0
    let countHistTickets = 0
    comparatorPoints.forEach((h: any) => {
        const sales = Number(h.net_sales)
        if (Number.isFinite(sales) && sales > 100) {
            sumHistSales += sales
            countHistSales++
        }
        const tickets = getTickets(h)
        if (tickets > 10) {
            sumHistTickets += tickets
            countHistTickets++
        }
    })

    if (countRecentSales > 0 && countHistSales > 0) {
        specificTrendFactor = (sumRecentSales / countRecentSales) / (sumHistSales / countHistSales)
    }
    if (countRecentTickets > 0 && countHistTickets > 0) {
        specificTicketTrend = (sumRecentTickets / countRecentTickets) / (sumHistTickets / countHistTickets)
    }

    return { specificTrendFactor, specificTicketTrend }
}

// --- CONSTANTS FROM INTELLIGENCE MINING (2025 Analysis) ---
export const CAPACITY_RULES = {
    // Front of House: Throughput limit driven by transaction count
    // Changed to 7 tickets/hour (Feb 2026 calibration)
    CASHIER_TICKETS_PER_HOUR_MEDIAN: 7.0,

    // Back of House: Production throughput driven by sales volume
    // Changed from $250 to $280 per cook/hour (Feb 2026 calibration)
    KITCHEN_SALES_PER_HOUR_MEDIAN: 280.0,

    // Baseline minimums from POOL (SL + Asst are separate)
    // Only 1 cook + 1 cashier needed from pool to open
    MIN_CASHIERS: 1,
    MIN_KITCHEN: 1  // Changed from 2 (Feb 2026) - SL + Asst cover the rest
}

import { supabase } from '@/lib/supabase'

function getSupabase() {
    return supabase // Use anon client (Has proven read access)
}

export interface OperatingHour {
    hour: number
    projected_sales: number
    projected_tickets: number
    required_kitchen: number
    required_foh: number
    reasoning: string
}

export interface DayForecast {
    date: string
    store_id: string
    total_sales: number
    base_sales?: number
    growth_factor_applied: number
    weather_adjustment?: boolean
    hours: OperatingHour[]
    // v3.0 Transparency Fields (Guest-Centric Model)
    base_tickets?: number          // Historical ticket count used as base
    avg_check_used?: number        // Current average check (últimas 4 semanas)
    ticket_growth_factor?: number  // Traffic growth factor (tickets only, immune to price inflation)
    holiday_multiplier?: number    // Holiday impact multiplier (1.0 = no impact)
    weather_factor?: number        // Weather factor (1.0 = no impact)
    methodology?: string           // 'ticket-based' | 'dollar-fallback'
    confidence_low?: number
    confidence_high?: number
    sample_size?: number
}

function priorSundayForV32(targetDateStr: string, maxCutoffStr: string): string {
    const dt = new Date(`${targetDateStr}T12:00:00Z`)
    const dow = dt.getUTCDay()
    const daysBack = dow === 0 ? 7 : dow
    const priorSun = addDaysIso(targetDateStr, -daysBack)
    return priorSun < maxCutoffStr ? priorSun : maxCutoffStr
}

function ticketCount(row: any): number {
    const direct = Number(row?.order_count ?? row?.total_tickets)
    if (Number.isFinite(direct) && direct > 0) return direct
    if (!row?.hourly_tickets || typeof row.hourly_tickets !== 'object') return 0
    return Object.values(row.hourly_tickets).reduce<number>((sum, value) => {
        const numeric = Number(value)
        return sum + (Number.isFinite(numeric) && numeric > 0 ? numeric : 0)
    }, 0)
}

// Bounded fast memory cache to avoid blasting Supabase on multi-day/multi-store requests
const _memCache = new Map<string, { data: any, time: number }>();
const MEM_CACHE_MAX_ENTRIES = 300;
async function _cachedQuery(key: string, queryFn: () => Promise<any>, bypass: boolean = false) {
    if (!bypass) {
        const now = Date.now();
        const cached = _memCache.get(key);
        if (cached && now - cached.time < 60000) return cached.data;
    }
    const data = await queryFn();
    if (_memCache.size >= MEM_CACHE_MAX_ENTRIES) {
        const oldestKey = _memCache.keys().next().value;
        if (oldestKey !== undefined) _memCache.delete(oldestKey);
    }
    _memCache.set(key, { data, time: Date.now() });
    return data;
}

/**
 * GENERATE HYBRID FORECAST
 * ------------------------
 * 1. Historical Base: Looks at Same Day Last Year (match Day of Week, not just date)
 * 2. Trend Adjustment: Calculates 2026 vs 2025 growth for the last 4 weeks.
 * 3. Granularity: Reconstructs hourly curve from historical hourly percents.
 */
export async function generateSmartForecast(storeId: string, targetDateStr: string, forceRecalculate: boolean = false, options?: { usePureAiBaseline?: boolean; reuseQueryCache?: boolean }): Promise<DayForecast> {
    const supabase = getSupabase()
    const bypassQueryCache = forceRecalculate && !options?.reuseQueryCache
    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDateStr)
        || Number.isNaN(new Date(`${targetDateStr}T12:00:00Z`).getTime())) {
        throw new Error('targetDateStr must be a real YYYY-MM-DD date')
    }
    // FORCE NOON to avoid Timezone Shift (e.g. UTC midnight -> Previous Day 4pm PST)
    const targetDate = new Date(targetDateStr + 'T12:00:00')

    let lockedTotalSales = null;
    let lockedHourlyData = null;

    if (!forceRecalculate) {
        // 🌟 MASTER FIX: SINGLE SOURCE OF TRUTH (CACHE PRIORITY) 🌟
        // Before doing any complex math, check if we already have a locked/cached projection.
        const { data: cachedProj } = await supabase
            .from('sales_projections_cache')
            .select('total_sales, hourly_data, meta')
            .eq('store_id', storeId)
            .eq('business_date', targetDateStr)
            .single()

        const isManualCache = cachedProj?.meta?.manual_override === true
        const isCurrentModelCache = isAcceptedCachedModelForDate(cachedProj?.meta?.model, targetDateStr)
        const isAcceptedCache = Boolean(cachedProj && (isManualCache || isCurrentModelCache))
        const cachedTotalNum = Number(cachedProj?.total_sales ?? 0)

        if (
            cachedProj &&
            isAcceptedCache &&
            cachedTotalNum === 0 &&
            (cachedProj.meta?.closed === true || isManualCache) &&
            !(options?.usePureAiBaseline && isManualCache && Number(cachedProj.meta?.ai_base_sales) > 0)
        ) {
            return {
                date: targetDateStr,
                store_id: storeId,
                total_sales: 0,
                growth_factor_applied: 0,
                weather_adjustment: false,
                methodology: cachedProj.meta?.methodology || 'closed-holiday',
                hours: []
            }
        }

        if (cachedProj && isAcceptedCache && Number.isFinite(cachedTotalNum) && cachedTotalNum > 0) {
            const hasAiHourly = Boolean(cachedProj.meta?.ai_hourly_data && Object.keys(cachedProj.meta.ai_hourly_data).length > 0)
            const usePureAi = Boolean(options?.usePureAiBaseline && isManualCache && Number(cachedProj.meta?.ai_base_sales) > 0)
            lockedTotalSales = usePureAi ? Number(cachedProj.meta.ai_base_sales) : cachedTotalNum
            const candidateHourly = (usePureAi && hasAiHourly) ? cachedProj.meta.ai_hourly_data : cachedProj.hourly_data
            const storedHourlyTickets = (usePureAi && hasAiHourly) ? cachedProj.meta?.ai_hourly_tickets : cachedProj.meta?.ai_hourly_tickets
            if (candidateHourly && Object.keys(candidateHourly).length > 0) {
                lockedHourlyData = candidateHourly
            }

            // If we have BOTH total and hourly, we can bypass the entire expensive calculation!
            if (lockedTotalSales > 0 && lockedHourlyData) {
                console.log(`🔒 [INTELLIGENCE] Using fully cached projection for ${storeId} on ${targetDateStr}: $${lockedTotalSales}`)

                // Reconstruct hours array (recover saved ai_hourly_tickets when available)
                const hours: OperatingHour[] = []
                const cachedEntries = Array.isArray(lockedHourlyData)
                    ? lockedHourlyData.map((row: any) => [row?.hour, row?.projected_sales, row?.projected_tickets] as const)
                    : Object.entries(lockedHourlyData).map(([hour, sales]) => [hour, sales, storedHourlyTickets?.[hour]] as const)
                cachedEntries.forEach(([hStr, pSales, pTickets]) => {
                    const hour = Number(hStr)
                    const sales = Number(pSales)
                    if (!Number.isFinite(hour) || hour < 6 || hour > 29 || !Number.isFinite(sales) || sales < 0) return
                    const cachedTickets = Number(pTickets)
                    const avgCheck = Number(cachedProj.meta?.avg_check_used)
                    const hasValidTicket = pTickets !== null && pTickets !== undefined && pTickets !== '' && Number.isFinite(cachedTickets) && cachedTickets >= 0
                    const tickets = hasValidTicket
                        ? cachedTickets
                        : sales / (Number.isFinite(avgCheck) && avgCheck > 0 ? avgCheck : 18.50)
                    const reqK = sales > 0 ? Math.max(CAPACITY_RULES.MIN_KITCHEN, Math.ceil(sales / CAPACITY_RULES.KITCHEN_SALES_PER_HOUR_MEDIAN)) : 0
                    const reqF = sales > 0 ? Math.max(CAPACITY_RULES.MIN_CASHIERS, Math.ceil(tickets / CAPACITY_RULES.CASHIER_TICKETS_PER_HOUR_MEDIAN)) : 0

                    hours.push({
                        hour,
                        projected_sales: sales,
                        projected_tickets: tickets,
                        required_kitchen: reqK,
                        required_foh: reqF,
                        reasoning: 'Loaded from Single Source of Truth Cache'
                    })
                })
                hours.sort((a, b) => a.hour - b.hour)
                
                const cachedHourTotal = hours.reduce((sum, hour) => sum + hour.projected_sales, 0)
                if (hours.length === 0 || Math.abs(cachedHourTotal - lockedTotalSales) > Math.max(1, lockedTotalSales * 0.001)) {
                    // A partial or legacy curve cannot be a single source of truth: rebuild it below.
                    lockedHourlyData = null
                } else return {
                    date: targetDateStr,
                    store_id: storeId,
                    total_sales: lockedTotalSales,
                    base_sales: Number(cachedProj.meta?.base_sales) || undefined,
                    base_tickets: Number(cachedProj.meta?.base_tickets) || undefined,
                    avg_check_used: Number(cachedProj.meta?.avg_check_used) || undefined,
                    ticket_growth_factor: Number(cachedProj.meta?.ticket_growth_factor) || undefined,
                    holiday_multiplier: Number(cachedProj.meta?.holiday_multiplier) || undefined,
                    weather_factor: Number(cachedProj.meta?.weather_factor) || undefined,
                    weather_adjustment: Boolean(cachedProj.meta?.weather_adjusted),
                    methodology: cachedProj.meta?.methodology,
                    confidence_low: Number(cachedProj.meta?.confidence_low) || undefined,
                    confidence_high: Number(cachedProj.meta?.confidence_high) || undefined,
                    sample_size: Number(cachedProj.meta?.sample_size) || undefined,
                    growth_factor_applied: Number(cachedProj.meta?.growth_factor) || 1.0,
                    hours
                }
            } else if (lockedTotalSales > 0) {
                // We have a total, but no hourly curve (e.g. overridden in Planificador without saving curve).
                // We must continue the calculation to get the historical curve, but we will force the TOTAL to equal lockedTotalSales.
                console.log(`🔒 [INTELLIGENCE] Found cached total for ${storeId} on ${targetDateStr}: $${lockedTotalSales}. Calculating curve...`)
            }
        }
    }

    // 1. Find Historical Comp Date (Same Weekday, Last Year)
    // subYears(targetDate, 1) gives same date last year, matches day-of-week closely but not perfectly due to leap years/shifts.
    // Better strategy: Same Week Number, Same Weekday of previous year.
    // Simplifying for now: Date - 364 days (52 weeks * 7) ensures same weekday.
    const baseDate = new Date(targetDate)
    baseDate.setDate(baseDate.getDate() - 364)
    const baseDateStr = baseDate.toISOString().split('T')[0]

    // 2. Fetch Historical Data (Multi-Year Weighted Average)
    // STRATEGY: 
    // A. Check for "Apples-to-Apples" Holiday Mapping (e.g. Super Bowl vs Super Bowl)
    // B. Default to Same Weekday (Year-1, Year-2, Year-3)

    const { getComparativeDates, getHolidayName, getHolidayImpact, getHolidayEarlyClose, getHolidayLateOpen } = await import('@/lib/holidays')
    const specialEventPeers = getComparativeDates(targetDateStr)
    const holidayName = getHolidayName(targetDateStr)
    let holidayImpact = getHolidayImpact(targetDateStr)
    let earlyCloseHour = getHolidayEarlyClose(targetDateStr)
    let lateOpenHour = getHolidayLateOpen(targetDateStr)
    let reopenedBySpecialOverride = false

    // Also honor dynamic store-specific or chain-wide overrides in public.phone_special_hours
    try {
        const [{ data: specialRows }, { data: storeIdRow }] = await Promise.all([
            supabase
                .from('phone_special_hours')
                .select('store_id, is_closed, open_time, close_time')
                .eq('event_date', targetDateStr),
            supabase
                .from('stores')
                .select('id')
                .eq('external_id', storeId)
                .maybeSingle(),
        ])
        if (specialRows && specialRows.length > 0) {
            const storeSpecific = storeIdRow?.id
                ? specialRows.find((r: any) => Number(r.store_id) === Number(storeIdRow.id))
                : null
            const globalSpecial = specialRows.find((r: any) => r.store_id === null || r.store_id === undefined)
            const matchedSpecial = storeSpecific || globalSpecial
            if (matchedSpecial) {
                if (matchedSpecial.is_closed === true) {
                    holidayImpact = 'CLOSED'
                } else {
                    if (holidayImpact === 'CLOSED') {
                        holidayImpact = null
                    }
                    reopenedBySpecialOverride = true
                    if (matchedSpecial.open_time) {
                        const [oh, om = 0] = String(matchedSpecial.open_time).split(':').map(Number)
                        if (Number.isInteger(oh) && oh >= 0 && oh <= 23) {
                            lateOpenHour = oh
                        }
                    }
                    if (matchedSpecial.close_time) {
                        const [ch, cm = 0] = String(matchedSpecial.close_time).split(':').map(Number)
                        if (Number.isInteger(ch) && ch >= 0 && ch <= 23) {
                            earlyCloseHour = cm > 0 ? ch + 1 : ch
                        }
                    }
                }
            }
        }
    } catch {
        // Proceed with static/dynamic calendar rules in lib/holidays.ts if table unavailable
    }

    // CLOSED HOLIDAY CHECK (Abort Early — e.g. Viernes Santo, Navidad Dec 25, or store-specific closure)
    if (holidayImpact === 'CLOSED') {
        return {
            date: targetDateStr,
            store_id: storeId,
            total_sales: 0,
            growth_factor_applied: 0,
            weather_adjustment: false,
            methodology: `closed${holidayName ? ` | ${holidayName}` : ''}`,
            hours: [] // No operations
        }
    }

    // ... (rest of code)

    // 3. Make sure to update the loop logic far below (using multi_replace doesn't let me jump around easily with context)
    // I will target the imports block first, then I'll make a second call for the loop.
    // Wait, I can't do multiple discontinuous edits unless I use multi_replace.
    // I will use MultiReplaceFileContent.


    let baseSales = 0
    let baseTickets = 0 // v3.0: Historical ticket count base
    let currentAvgCheck = 0 // v3.0: Current average check (last 4 weeks same weekday)
    let hourlySalesDist: Record<string, number> = {}
    let hourlyTicketDist: Record<string, number> = {}

    const compDays: string[] = []

    const targetMonth = targetDate.getUTCMonth() // 0-11
    const targetDayOfMonth = targetDate.getUTCDate()

    // CHRISTMAS EXCEPTION: SURGICAL (Only Critical Days)
    // - Dec 23 (Peak Rush)
    // - Dec 24 (Christmas Eve)
    // - Dec 25 (Christmas)
    // - Dec 30 (Pre-NYE Rush)
    // - Dec 31 (NYE)
    // - Jan 1 (New Year)
    // For intermediate days (e.g. Dec 27, 28), standard Day-of-Week is safer to capture Weekend trends.

    const isCriticalHoliday = (targetMonth === 11 && [23, 24, 25, 30, 31].includes(targetDayOfMonth)) ||
        (targetMonth === 0 && targetDayOfMonth === 1)

    if (specialEventPeers && specialEventPeers.length > 0) {
        // CASE A: SPECIAL EVENT (Use manual peers)
        // Apply "Weekend Adjustment": If moving from Weekend (Hist) to Weekday (Target), penalize.

        const targetDay = new Date(targetDate).getUTCDay() // 0=Sun, 6=Sat
        const isTargetWeekend = targetDay === 0 || targetDay >= 5

        specialEventPeers.forEach(dStr => {
            const peerDate = new Date(dStr)
            const peerDay = peerDate.getUTCDay()
            const isPeerWeekend = peerDay === 0 || peerDay >= 5

            // let adjFactor = 1.0 (Logic applied later via loop)
            compDays.push(dStr)
        })
    } else {
        // CASE B: STANDARD LOOKBACK
        const yearsBack = 3
        for (let i = 1; i <= yearsBack; i++) {
            if (isCriticalHoliday) {
                // FIXED DATE MAPPING (e.g. Dec 23 2025 -> Dec 23 2024)
                const d = subYears(targetDate, i)
                compDays.push(d.toISOString().split('T')[0])
            } else {
                // WEEKDAY MAPPING (e.g. Tue -> Tue)
                const d = new Date(targetDate)
                d.setDate(d.getDate() - (i * 364))
                compDays.push(d.toISOString().split('T')[0])
            }
        }
    }

    const historyPoints = await _cachedQuery(`hist_${storeId}_${compDays.join(',')}`, async () => {
        const { data, error } = await supabase
            .from('sales_daily_cache')
            .select('business_date, net_sales, order_count, hourly_data, hourly_tickets')
            .eq('store_id', storeId)
            .in('business_date', compDays)
            .gt('net_sales', 100)
        if (error) throw new Error(`History peer query failed: ${error.message}`)
        return data || []
    }, bypassQueryCache);

    if (historyPoints && historyPoints.length > 0) {
        // Calculate Weighted Average
        let totalWeight = 0
        let weightedSales = 0
        let weightedTickets = 0 // v3.0: Ticket-based base
        const weightedHrS: Record<string, number> = {}
        const weightedHrT: Record<string, number> = {}



        // weights: index 0 (1yr ago) = 3, index 1 (2yrs ago) = 2, index 2 = 1
        historyPoints.forEach((pt: any) => {
            // Determine recency
            const ptDate = new Date(pt.business_date)
            const ytDate = new Date(targetDate) // Target

            // WEEKEND ADJUSTMENT LOGIC (Repetitive but safe)
            const ptDay = ptDate.getUTCDay()
            const ytDay = ytDate.getUTCDay()
            const isPtWeekend = ptDay === 0 || ptDay >= 5
            const isYtWeekend = ytDay === 0 || ytDay >= 5

            let dayShiftFactor = 1.0
            // Only apply if it's a Special Event Peer (we can infer this if diffYears isn't exact 52 weeks, or just always apply?)
            // Always applying it is dangerous for normal days (comparing apples to apples usually).
            // But compDays were selected carefully.
            // If we are in "Holiday Mode" (specialEventPeers exists), apply it.

            if (specialEventPeers && specialEventPeers.length > 0) {
                if (isYtWeekend && !isPtWeekend) dayShiftFactor = 1.20
                else if (!isYtWeekend && isPtWeekend) dayShiftFactor = 0.80
            }

            const diffYears = Math.round((ytDate.getTime() - ptDate.getTime()) / (1000 * 60 * 60 * 24 * 365))

            let weight = 1
            if (diffYears === 1) weight = 3
            if (diffYears === 2) weight = 2

            // CORRECTION: Apply DayShift ONLY to value, not to weight!
            // We want to say: "This historical point counts fully (weight), but its value should be adjusted down/up".

            totalWeight += weight // Denominator keeps full weight
            weightedSales += (pt.net_sales * dayShiftFactor * weight) // Numerator gets adjusted value
            weightedTickets += (ticketCount(pt) * dayShiftFactor * weight)


            if (pt.hourly_data) {
                Object.entries(pt.hourly_data).forEach(([h, v]) => {
                    weightedHrS[h] = (weightedHrS[h] || 0) + (Number(v) * dayShiftFactor * weight)
                })
            }
            if (pt.hourly_tickets) {
                Object.entries(pt.hourly_tickets).forEach(([h, v]) => {
                    weightedHrT[h] = (weightedHrT[h] || 0) + (Number(v) * dayShiftFactor * weight)
                })
            }
        })

        baseSales = weightedSales / totalWeight
        baseTickets = totalWeight > 0 ? weightedTickets / totalWeight : 0 // v3.0: Historical ticket count base

        // Normalize hourly
        Object.keys(weightedHrS).forEach(h => hourlySalesDist[h] = weightedHrS[h] / totalWeight)
        Object.keys(weightedHrT).forEach(h => hourlyTicketDist[h] = weightedHrT[h] / totalWeight)



    } else {
        // Strict 0 triggers safety net
        baseSales = 0
    }

    // V3.2 clean recent comparable anchor: up to 8 completed, NORMAL same-weekdays strictly before targetDate
    // (and capped at yesterday LA so future-dated forecasts never shrink to 3–4 samples or read open days).
    // Excludes official short/closed holidays, major calendar holidays, pre-Thanksgiving, Christmas ramp,
    // zero-ticket rows, and partial-sync outages (<25% of store median).
    const laTodayParts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date())
    const laPart = (t: string) => laTodayParts.find(p => p.type === t)?.value || ''
    const laTodayStr = `${laPart('year')}-${laPart('month')}-${laPart('day')}`
    const laYesterdayStr = addDaysIso(laTodayStr, -1)
    const targetPrevDay = addDaysIso(targetDateStr, -1)
    const effectiveRecentCutoff = targetPrevDay < laYesterdayStr ? targetPrevDay : laYesterdayStr

    const cleanProbeDates: string[] = []
    let probeCursor = addDaysIso(targetDateStr, -7)
    for (let step = 0; step < 26 && cleanProbeDates.length < 12; step++) {
        if (probeCursor <= effectiveRecentCutoff && !isSpecialEventOrEve(probeCursor)) {
            cleanProbeDates.push(probeCursor)
        }
        probeCursor = addDaysIso(probeCursor, -7)
    }

    const rawRecentRows = cleanProbeDates.length > 0
        ? await _cachedQuery(`recentClean_${storeId}_${cleanProbeDates.join(',')}`, async () => {
            const { data, error } = await supabase
                .from('sales_daily_cache')
                .select('business_date, net_sales, order_count, hourly_data, hourly_tickets')
                .eq('store_id', storeId)
                .in('business_date', cleanProbeDates)
                .gt('net_sales', 100)
            if (error) throw new Error(`Recent comparable query failed: ${error.message}`)
            return data || []
        }, bypassQueryCache)
        : []

    const rawWithTickets = rawRecentRows.filter((row: any) => Number(row.net_sales) > 100 && ticketCount(row) > 10)
    const probeMedianSales = rawWithTickets.length > 0 ? median(rawWithTickets.map((r: any) => Number(r.net_sales))) : 0
    const recentComparables = rawWithTickets
        .filter((row: any) => probeMedianSales <= 0 || Number(row.net_sales) >= probeMedianSales * 0.25)
        .sort((a: any, b: any) => b.business_date.localeCompare(a.business_date))
        .slice(0, 8)
        .sort((a: any, b: any) => a.business_date.localeCompare(b.business_date))

    // Preserve annual holiday/eve peer curves before overwriting hourly distributions with clean weeks
    const histHolidaySales = baseSales
    const histHolidayTickets = baseTickets
    const histHolidayHourlySales: Record<string, number> = { ...hourlySalesDist }
    const histHolidayHourlyTickets: Record<string, number> = { ...hourlyTicketDist }

    // V3.2: determine whether this date is a holiday/eve/Christmas-ramp date needing lift ratio
    const isTargetSpecialDate = isSpecialEventOrEve(targetDateStr)
    const holidayLift = isTargetSpecialDate
        ? await getChainHolidayLiftRatio(supabase, targetDateStr, bypassQueryCache)
        : null
    const usesHolidayLift = Boolean(holidayLift && recentComparables.length >= 3)
    const usesHolidayPeers = Boolean(!usesHolidayLift && specialEventPeers?.length && historyPoints.length >= 4)

    const RECENT_DECAY = 0.85
    if (recentComparables.length >= 3 && !usesHolidayPeers) {
        const len = recentComparables.length
        const observations = recentComparables.map((row: any, index: number) => ({
            value: Number(row.net_sales),
            weight: Math.pow(RECENT_DECAY, len - 1 - index),
        }))
        const ticketObservations = recentComparables.map((row: any, index: number) => ({
            value: ticketCount(row),
            weight: Math.pow(RECENT_DECAY, len - 1 - index),
        }))
        baseSales = outlierSafeWeightedMean(observations)
        const recentTicketBase = outlierSafeWeightedMean(ticketObservations)
        if (recentTicketBase > 0) baseTickets = recentTicketBase

        // Rebuild hourly distributions cleanly from recentComparables (drop stale keys from older historyPoints)
        const freshHourlySales: Record<string, number> = {}
        const freshHourlyTickets: Record<string, number> = {}
        const hourKeys = new Set<string>()
        recentComparables.forEach((row: any) => {
            Object.keys(row.hourly_data || {}).forEach(key => hourKeys.add(key))
            Object.keys(row.hourly_tickets || {}).forEach(key => hourKeys.add(key))
        })
        for (const hour of hourKeys) {
            const sObs = recentComparables
                .map((row: any, index: number) => ({ value: Number(row.hourly_data?.[hour] || 0), weight: Math.pow(RECENT_DECAY, len - 1 - index) }))
                .filter((o: { value: number; weight: number }) => Number.isFinite(o.value) && o.value > 0)
            const tObs = recentComparables
                .map((row: any, index: number) => ({ value: Number(row.hourly_tickets?.[hour] || 0), weight: Math.pow(RECENT_DECAY, len - 1 - index) }))
                .filter((o: { value: number; weight: number }) => Number.isFinite(o.value) && o.value > 0)
            if (sObs.length > 0) freshHourlySales[hour] = outlierSafeWeightedMean(sObs)
            if (tObs.length > 0) freshHourlyTickets[hour] = outlierSafeWeightedMean(tObs)
        }
        if (Object.keys(freshHourlySales).length > 0) {
            for (const k of Object.keys(hourlySalesDist)) delete hourlySalesDist[k]
            Object.assign(hourlySalesDist, freshHourlySales)
        }
        if (Object.keys(freshHourlyTickets).length > 0) {
            for (const k of Object.keys(hourlyTicketDist)) delete hourlyTicketDist[k]
            Object.assign(hourlyTicketDist, freshHourlyTickets)
        }
    }

    // --- SAFETY NET: FALLBACK TO RECENT TREND IF NO HISTORY ---
    if (baseSales === 0) {
        // Fetch last 4 same-weekdays (e.g. last 4 Tuesdays)
        // We go back 4 weeks from targetDate
        const recentDates: string[] = []
        for (let i = 1; i <= 4; i++) {
            const d = new Date(targetDate)
            d.setDate(d.getDate() - (i * 7))
            recentDates.push(d.toISOString().split('T')[0])
        }

        const recentHistory = await _cachedQuery(`recent4_${storeId}_${recentDates.join(',')}`, async () => {
            const { data, error } = await supabase
                .from('sales_daily_cache')
                .select('business_date, net_sales, order_count, hourly_data, hourly_tickets')
                .eq('store_id', storeId)
                .in('business_date', recentDates)
                .gt('net_sales', 100)
            if (error) throw new Error(`Fallback recent4 query failed: ${error.message}`)
            return data || []
        }, bypassQueryCache);

        if (recentHistory && recentHistory.length > 0) {
            // Calculate Average
            let totalS = 0
            const avgHourlyS: Record<string, number> = {}
            const avgHourlyT: Record<string, number> = {}

            recentHistory.forEach((day: any) => {
                totalS += day.net_sales

                // Sum Hourly
                if (day.hourly_data) {
                    Object.entries(day.hourly_data).forEach(([h, val]) => {
                        avgHourlyS[h] = (avgHourlyS[h] || 0) + Number(val)
                    })
                }
                if (day.hourly_tickets) {
                    Object.entries(day.hourly_tickets).forEach(([h, val]) => {
                        avgHourlyT[h] = (avgHourlyT[h] || 0) + Number(val)
                    })
                }
            })

            // Average it out
            baseSales = totalS / recentHistory.length
            baseTickets = recentHistory.reduce((sum: number, day: any) => sum + ticketCount(day), 0) / recentHistory.length

            Object.keys(avgHourlyS).forEach(h => avgHourlyS[h] = avgHourlyS[h] / recentHistory.length)
            Object.keys(avgHourlyT).forEach(h => avgHourlyT[h] = avgHourlyT[h] / recentHistory.length)

            hourlySalesDist = avgHourlyS
            hourlyTicketDist = avgHourlyT

            // console.log(`   ℹ️ Values inferred from ${recentHistory.length} recent weeks (No historical match).`)
        }
    }

    // 3. Calculate Dynamic Growth Factor (Hybrid Trend: 28-Day Stability + 7-Day Immediacy)
    let growthFactor = 1.0

    // NEW STABILITY ANCHOR: Lock the trend analysis to the Sunday BEFORE the target week.
    // This ensures that whether we generate a forecast on Monday morning or Friday night
    // for this same week, the "recent trend" data snapshot remains identical, freezing the projection.
    const dayOfWeek = targetDate.getUTCDay() // 0 = Sunday, 1 = Monday, etc.
    // If target is Sunday (0), we want the Sunday 7 days ago to avoid incomplete data. 
    // If target is Monday (1), we want Sunday (target - 1).
    const daysToPriorSunday = dayOfWeek === 0 ? 7 : dayOfWeek

    const dRecentEnd = new Date(targetDate)
    dRecentEnd.setDate(dRecentEnd.getDate() - daysToPriorSunday)

    // Range A: 28 Days (Stability)
    const dRecentStart = new Date(dRecentEnd)
    dRecentStart.setDate(dRecentStart.getDate() - 28)

    // Range B: 7 Days (Immediate Reactivity)
    const dShortStart = new Date(dRecentEnd)
    dShortStart.setDate(dShortStart.getDate() - 7)

    // Last Year Ranges
    const dLastYearEnd = new Date(dRecentEnd)
    dLastYearEnd.setDate(dLastYearEnd.getDate() - 364)
    const dLastYearStart = new Date(dLastYearEnd)
    dLastYearStart.setDate(dLastYearStart.getDate() - 28)
    const dLastYearShort = new Date(dLastYearEnd)
    dLastYearShort.setDate(dLastYearShort.getDate() - 7)

    // FETCH 28-DAY DATA
    const dRecStartStr = dRecentStart.toISOString().split('T')[0]
    const dRecEndStr = dRecentEnd.toISOString().split('T')[0]
    const dLYStartStr = dLastYearStart.toISOString().split('T')[0]
    const dLYEndStr = dLastYearEnd.toISOString().split('T')[0]

    const salesRecent28 = await _cachedQuery(`rec28_${storeId}_${dRecStartStr}_${dRecEndStr}`, async () => {
        const { data, error } = await supabase
            .from('sales_daily_cache')
            .select('net_sales, business_date, order_count, hourly_tickets')
            .eq('store_id', storeId)
            .gte('business_date', dRecStartStr)
            .lte('business_date', dRecEndStr)
        if (error) throw new Error(`Recent 28d trend query failed: ${error.message}`)
        return data || []
    }, bypassQueryCache);

    // ... (Keep the fix for salesLastYearSafe below) ...

    const salesLastYearSafe = await _cachedQuery(`ly28_${storeId}_${dLYStartStr}_${dLYEndStr}`, async () => {
        let { data, error } = await supabase
            .from('sales_daily_cache')
            .select('net_sales, business_date, order_count, hourly_tickets')
            .eq('store_id', storeId)
            .gte('business_date', dLYStartStr)
            .lte('business_date', dLYEndStr)

        if (error) {
            // Fallback: Fetch ONLY net_sales if ticket columns are unavailable
            const { data: retryData, error: retryErr } = await supabase
                .from('sales_daily_cache')
                .select('net_sales, business_date')
                .eq('store_id', storeId)
                .gte('business_date', dLYStartStr)
                .lte('business_date', dLYEndStr)
            if (retryErr) throw new Error(`Last year 28d trend query failed: ${retryErr.message}`)
            data = retryData as any
        }
        return data || []
    }, bypassQueryCache);

    // Compute 28-Day Growth
    // --- TREND ANALYSIS (Sales & Tickets) ---
    // We calculate separate trends because Sales Growth != Traffic Growth (Inflation/Price Hikes)

    // 1. Sales Growth Factors
    const sumRecent28 = salesRecent28?.reduce((a: any, b: any) => a + b.net_sales, 0) || 0
    const sumLastYear28 = salesLastYearSafe?.reduce((a: any, b: any) => a + b.net_sales, 0) || 0
    let salesGrowth28 = 1.0
    if (sumLastYear28 > 1000) salesGrowth28 = sumRecent28 / sumLastYear28

    const sumRecentShort = salesRecent28?.filter((s: any) => s.business_date >= dShortStart.toISOString().split('T')[0])
        .reduce((a: any, b: any) => a + b.net_sales, 0) || 0
    const sumLastYearShort = salesLastYearSafe?.filter((s: any) => s.business_date >= dLastYearShort.toISOString().split('T')[0])
        .reduce((a: any, b: any) => a + b.net_sales, 0) || 0
    let salesGrowthShort = 1.0
    if (sumLastYearShort > 1000) salesGrowthShort = sumRecentShort / sumLastYearShort

    // 2. Ticket Growth Factors
    const sumTicketsRecent28 = salesRecent28?.reduce((a: number, b: any) => a + ticketCount(b), 0) || 0
    const sumTicketsLastYear28 = (salesLastYearSafe as any[])?.reduce((a: number, b: any) => a + ticketCount(b), 0) || 0
    let ticketGrowth28 = 1.0
    if (sumTicketsLastYear28 > 100) ticketGrowth28 = sumTicketsRecent28 / sumTicketsLastYear28

    const sumTicketsRecentShort = salesRecent28?.filter((s: any) => s.business_date >= dShortStart.toISOString().split('T')[0])
        .reduce((a: number, b: any) => a + ticketCount(b), 0) || 0
    const sumTicketsLastYearShort = (salesLastYearSafe as any[])?.filter((s: any) => s.business_date >= dLastYearShort.toISOString().split('T')[0])
        .reduce((a: number, b: any) => a + ticketCount(b), 0) || 0
    let ticketGrowthShort = 1.0
    if (sumTicketsLastYearShort > 100) ticketGrowthShort = sumTicketsRecentShort / sumTicketsLastYearShort



    // WEIGHTED MERGE: SEGMENTED TREND LOGIC (NEW v2)
    // Instead of global 28-day trend, we look at THIS specific weekday's recent performance.
    // If Mondays are tanking but Saturdays are booming, we shouldn't lift Monday's forecast.

    // 1. Filter history for SAME WEEKDAY only (e.g. only Mondays)
    const targetDayOfWeek = targetDate.getUTCDay() // 0-6
    const safeHistory = historyPoints || []
    const sameWeekdayHistory = safeHistory.filter((h: any) => {
        const d = new Date(h.business_date)
        return d.getUTCDay() === targetDayOfWeek
    })

    // 2. Sort by date desc
    sameWeekdayHistory.sort((a: any, b: any) => new Date(b.business_date).getTime() - new Date(a.business_date).getTime())

    // 3. Take last 4 instances (Last 4 Mondays)
    const recent4SameDays = sameWeekdayHistory.slice(0, 4) // Today is 2026, historyPoints includes 2025 comp. 
    // WAIT! historyPoints ONLY has the Comp Dates (Year -1, -2, -3). It does NOT have "Last Week".
    // We need to fetch "Last 4 Weeks" ACTUALS to calculate trend.
    // The previous code had "sumRecent28". Let's reuse that but filter carefully.

    // RE-FETCH RECENT TREND DATA (last 28 complete days = four same weekdays).
    // Anchored to the exact same 'dRecentEnd' (Prior Sunday) so intra-week days don't shift the trend.
    const trendStartDate = new Date(dRecentEnd)
    trendStartDate.setDate(trendStartDate.getDate() - 28 + 1) // +1 because the query is .gte

    const tsDStr = trendStartDate.toISOString().split('T')[0]
    const teDStr = dRecentEnd.toISOString().split('T')[0]
    const recentTrendData = await _cachedQuery(`trend_${storeId}_${tsDStr}_${teDStr}`, async () => {
        const { data, error } = await supabase
            .from('sales_daily_cache')
            .select('business_date, net_sales, order_count, hourly_tickets')
            .eq('store_id', storeId)
            .gte('business_date', tsDStr)
            .lte('business_date', teDStr)
        if (error) throw new Error(`Recent trend query failed: ${error.message}`)
        return data || []
    }, bypassQueryCache);

    // Calculate Trend specific to Day of Week (holiday-safe: never divide regular recent days by historical holiday peers)
    const { specificTrendFactor, specificTicketTrend } = computeHolidaySafeSpecificTrends({
        usesHolidayPeers,
        targetDayOfWeek,
        recentTrendData: recentTrendData || [],
        lastYearTrendData: (salesLastYearSafe as any[]) || [],
        historyPoints: historyPoints || [],
        getTickets: ticketCount,
    })

    // Blend: 60% Specific Trend, 40% Global Trend
    let globalGrowth = 1.0
    if (sumLastYear28 > 1000 && sumRecent28 > 1000) {
        globalGrowth = sumRecent28 / sumLastYear28
    }

    // V2.2 Calibration: Increased Global weight and Raised Floor
    let growthFactorSales = (specificTrendFactor * 0.6) + (globalGrowth * 0.4)

    // Safety Bounds (Dampened to prevent extreme drops)
    growthFactorSales = Math.min(Math.max(growthFactorSales, 0.92), 1.50)

    // --- SPECIAL RULE: SHORT DAYS (Early Close) ---
    // If the day is physically shorter multiple hours, high growth is unlikely realized.
    // Cap growth at 5% for short days to be conservative.
    if (earlyCloseHour !== null) {
        growthFactorSales = Math.min(growthFactorSales, 1.05)
    }

    // v3.0: Calculate TICKET growth separately (immune to price inflation)
    // Blend: 60% specific weekday ticket trend + 40% global ticket trend
    let globalTicketGrowth = ticketGrowth28 > 0 ? ticketGrowth28 : 1.0
    let growthFactorTickets = (specificTicketTrend * 0.6) + (globalTicketGrowth * 0.4)
    // v3.0: Tighter clamp for tickets (prevents outliers like Slauson +20%)
    growthFactorTickets = Math.min(Math.max(growthFactorTickets, 0.92), 1.15)
    if (earlyCloseHour !== null) {
        growthFactorTickets = Math.min(growthFactorTickets, 1.05)
    }

    // V3.2: In primary mode, do NOT double-count flat 28d trend on top of the clean 8-week base;
    // instead apply the backtested chain same-week seasonal index (or holiday lift ratio) + YoY blend below.
    if (recentComparables.length >= 3 && !usesHolidayPeers) {
        growthFactorSales = 1.0
        growthFactorTickets = 1.0
    }

    // V3.2: Compute dollar-weighted currentAvgCheck from the last 4 CLEAN same-weekday actuals
    {
        const cleanCheckRows = recentComparables.length >= 2
            ? recentComparables.slice(-4)
            : (recentTrendData?.filter((d: any) => {
                const dt = new Date(d.business_date)
                return dt.getUTCDay() === targetDayOfWeek && !isSpecialEventOrEve(String(d.business_date))
            }) || [])
        const fallbackCheck = safeRatio(baseSales, baseTickets, 18.50)
        currentAvgCheck = weightedAverageCheck(cleanCheckRows.map((day: any) => ({
            sales: Number(day.net_sales),
            tickets: ticketCount(day)
        })), fallbackCheck)
    }

    // --- WEATHER INTEL ---
    const { getStoreWeatherForecast } = await import('@/lib/weather')
    let weatherFactor = 1.0
    let weatherNote = null

    try {
        const weather = await getStoreWeatherForecast(storeId, targetDateStr)
        if (weather) {
            // v3.0: Use graduated weatherFactor from weather module (0.70/0.85/0.95/1.0)
            weatherFactor = (weather as any).weatherFactor ?? (weather.isSevere ? 0.95 : 1.0)
            if (weatherFactor < 1.0) {
                weatherNote = `Weather: ${weather.condition} (${weather.precipProb}% precip) → factor ${weatherFactor}`
            }
        }
    } catch (e) {
        // Ignore weather errors, proceed with baseline
    }

    // v3.0: EVENT INTELLIGENCE — Query events for this date
    let eventMultiplier = 1.0
    let eventMethodology = ''
    try {
        const { getEventMultiplier } = await import('@/lib/event-intelligence')
        const isHolidayComp = usesHolidayLift || usesHolidayPeers || earlyCloseHour !== null || lateOpenHour !== null
        const eventResult = await getEventMultiplier(storeId, targetDateStr, isHolidayComp)
        eventMultiplier = eventResult.multiplier
        eventMethodology = eventResult.methodology
    } catch (e) {
        // Event intelligence is optional — if table doesn't exist yet, proceed without it
    }

    // --- HOLIDAY LOGIC: VALENTINE'S DAY ---
    // if (targetMonth === 1 && targetDayOfMonth === 14) {
    //    // Feb 14th - Historical analysis shows inconsistent boost (2021-2025 avg ~+7%)
    //    // Changed from 15% to 7% (Feb 2026 calibration based on 5-year average)
    //    baseSales *= 1.07
    //    Object.keys(hourlySalesDist).forEach(h => hourlySalesDist[h] *= 1.07)
    //    Object.keys(hourlyTicketDist).forEach(h => hourlyTicketDist[h] *= 1.05)
    // }

    // v3.0: TICKET-BASED PROJECTION FORMULA
    // Instead of: baseSales($$) × growthFactor($$)
    // We use:     baseTickets × ticketGrowth × currentAvgCheck × eventMultiplier × weatherFactor
    // This is IMMUNE to price inflation because tickets and avg check are separated
    let projectedTotal: number
    let projectionMethodology = 'dollar-fallback'
    let effectiveHolidayLiftUsed: number | undefined = undefined

    if (baseTickets > 0 && currentAvgCheck > 0 && usesHolidayLift && holidayLift) {
        // V3.2 HOLIDAY / EVE / CHRISTMAS-RAMP: Weekday-normalized empirical lift ratio applied to clean base
        const coreTotal = (baseTickets * holidayLift.tixLift) * (currentAvgCheck * holidayLift.chkLift)
        projectedTotal = coreTotal * eventMultiplier * weatherFactor
        growthFactorTickets = holidayLift.tixLift
        growthFactorSales = holidayLift.tixLift * holidayLift.chkLift
        effectiveHolidayLiftUsed = holidayLift.tixLift * holidayLift.chkLift
        projectionMethodology = `ticket-holiday-lift (${holidayLift.yearsUsed}y)`
    } else if (baseTickets > 0 && currentAvgCheck > 0 && recentComparables.length >= 3 && !usesHolidayPeers) {
        // V3.2 REGULAR DAY: 65% clean EWMA × chain same-week seasonal index + 35% prior-year same-DOW × store 28d YoY
        const seasonal = await getChainSeasonalIndex(supabase, targetDateStr, bypassQueryCache)
        const seasonalPred = (baseTickets * seasonal.tixIdx) * (currentAvgCheck * seasonal.chkIdx)

        let combinedTotal = seasonalPred
        let yoyApplied = false
        const prevYearDate = addDaysIso(targetDateStr, -364)
        if (!isSpecialEventOrEve(prevYearDate)) {
            const yoyCutoff = priorSundayForV32(targetDateStr, laYesterdayStr)
            const [prevDayRes, storeYoY] = await Promise.all([
                supabase
                    .from('sales_daily_cache')
                    .select('business_date, net_sales, order_count')
                    .eq('store_id', storeId)
                    .eq('business_date', prevYearDate)
                    .gt('net_sales', 100)
                    .maybeSingle(),
                getStoreYoYGrowth(supabase, storeId, yoyCutoff, bypassQueryCache),
            ])
            const prevDay = prevDayRes?.data
            if (prevDay && Number(prevDay.order_count) > 10 && storeYoY.ok) {
                const prevCheck = Number(prevDay.net_sales) / Number(prevDay.order_count)
                const yoyPred = Number(prevDay.order_count) * storeYoY.tixYoY * prevCheck * storeYoY.chkYoY
                combinedTotal = (0.65 * seasonalPred) + (0.35 * yoyPred)
                yoyApplied = true
            }
        }

        projectedTotal = combinedTotal * eventMultiplier * weatherFactor
        growthFactorTickets = seasonal.tixIdx
        growthFactorSales = safeRatio(combinedTotal, baseTickets * currentAvgCheck, seasonal.tixIdx * seasonal.chkIdx)
        projectionMethodology = yoyApplied ? 'ticket-seasonal-yoy' : 'ticket-seasonal'
    } else if (baseTickets > 0 && currentAvgCheck > 0) {
        // Fallback ticket-based (e.g. brand new store <3 clean weeks or >=4 full holiday peers)
        projectedTotal = baseTickets * growthFactorTickets * currentAvgCheck * eventMultiplier * weatherFactor
        projectionMethodology = 'ticket-based'
    } else {
        // FALLBACK: Dollar-based (v2 legacy) — only when ticket data is unavailable
        projectedTotal = baseSales * growthFactorSales * eventMultiplier * weatherFactor
        projectionMethodology = 'dollar-fallback'
    }

    let overrideMultiplier = 1.0;

    if (!forceRecalculate && lockedTotalSales !== null && lockedTotalSales > 0) {
        console.log(`🔒 [INTELLIGENCE] Overriding calculated total ($${projectedTotal}) with Locked Cache ($${lockedTotalSales})`)
        if (projectedTotal > 0) {
            overrideMultiplier = lockedTotalSales / projectedTotal;
        } else {
            // Safety: if projection was 0 but cache has value, we can't multiply by 0. 
            // We just let the gap filler handle it or assign evenly if no history.
        }
        projectedTotal = lockedTotalSales;
    }

    // --- FETCH STORE OPERATING HOURS (WEEKLY AWARE) ---
    // We fetch both standard and weekly_hours to apply specific day logic.
    let dbOpenHour: number | null = null
    let dbCloseHour: number | null = null // Optional logic if we want to trim end
    let isWeeklyDayClosed = false
    const parseOperatingHour = (time: string, closing: boolean): number | null => {
        const [hour, minute = 0] = time.split(':').map(Number)
        if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return null
        return closing && minute > 0 ? hour + 1 : hour
    }

    try {
        const { data: storeInfo } = await supabase
            .from('stores')
            .select('opening_time, closing_time, weekly_hours')
            .eq('external_id', storeId)
            .single()

        if (storeInfo) {
            // 1. Default to standard hours
            if (storeInfo.opening_time) dbOpenHour = parseOperatingHour(storeInfo.opening_time, false)
            if (storeInfo.closing_time) dbCloseHour = parseOperatingHour(storeInfo.closing_time, true)

            // 2. Check for Day-Specific Override in weekly_hours (supports BOTH object and array formats + 'CLOSED')
            const [y, m, d] = targetDateStr.split('-').map(Number)
            const dayOfWeek = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay() // 0-6 Sun-Sat
            const normalizedWeekly = normalizeStoreWeeklyHours(storeInfo.weekly_hours)
            const dayConfig = normalizedWeekly[String(dayOfWeek)]

            if (dayConfig) {
                if (dayConfig.open === 'CLOSED' || dayConfig.close === 'CLOSED') {
                    isWeeklyDayClosed = true
                } else {
                    const parsedOpen = parseOperatingHour(dayConfig.open, false)
                    const parsedClose = parseOperatingHour(dayConfig.close, true)
                    if (parsedOpen !== null) dbOpenHour = parsedOpen
                    if (parsedClose !== null) dbCloseHour = parsedClose
                }
            }
        }
    } catch (err) {
        // Ignore error, fallback to default/history
    }

    if (isWeeklyDayClosed && !reopenedBySpecialOverride) {
        return {
            date: targetDateStr,
            store_id: storeId,
            total_sales: 0,
            growth_factor_applied: 0,
            weather_adjustment: false,
            methodology: 'closed | weekly_hours',
            hours: [],
        }
    }

    // 4. Build Hourly Projection
    const hours: OperatingHour[] = []

    const normalizeHour = (hour: number | null): number | null => {
        if (hour === null || !Number.isFinite(hour)) return null
        return hour < 6 ? hour + 24 : hour
    }
    const configuredOpen = normalizeHour(dbOpenHour) ?? 6
    let configuredClose = dbCloseHour ?? 30
    if (configuredClose <= configuredOpen) configuredClose += 24
    const effectiveOpen = Math.max(configuredOpen, normalizeHour(lateOpenHour) ?? configuredOpen)
    const effectiveClose = Math.min(configuredClose, normalizeHour(earlyCloseHour) ?? configuredClose)
    const regularHours: number[] = []
    const activeHours: number[] = []
    for (let hour = 6; hour < 30; hour++) {
        if (hour >= configuredOpen && hour < configuredClose) regularHours.push(hour)
        if (hour >= effectiveOpen && hour < effectiveClose) activeHours.push(hour)
    }

    const historicalValue = (distribution: Record<string, number>, hour: number): number => {
        const extended = Number(distribution[String(hour)])
        const clock = Number(distribution[String(hour >= 24 ? hour - 24 : hour)])
        const extValid = Number.isFinite(extended) && extended > 0
        const clkValid = Number.isFinite(clock) && clock > 0
        if (extValid) return extended
        if (clkValid) return clock
        return 0
    }

    // Special Operating Window Adjustment (e.g., Thanksgiving / Christmas Eve / NYE early close at 4:00 PM [hour < 16],
    // or Day After Thanksgiving / New Year's Day late open at 11:00 AM [hour >= 11]).
    // Prevents stuffing a full 24h day's projected sales into shortened hours when baseline comes from regular 8-week comparables.
    const hasLockedOverride = !forceRecalculate && lockedTotalSales !== null && lockedTotalSales > 0
    if (!usesHolidayPeers && !usesHolidayLift && !hasLockedOverride && (earlyCloseHour !== null || lateOpenHour !== null)) {
        const fullRegularSalesSum = regularHours.reduce((sum, hour) => sum + historicalValue(hourlySalesDist, hour), 0)
        const activeWindowSalesSum = activeHours.reduce((sum, hour) => sum + historicalValue(hourlySalesDist, hour), 0)
        const windowRatio = fullRegularSalesSum > 0
            ? Math.min(1.0, Math.max(0.05, activeWindowSalesSum / fullRegularSalesSum))
            : (activeHours.length / Math.max(1, regularHours.length))
        const windowProjectedTotal = projectedTotal * windowRatio

        const windowTag = [
            lateOpenHour !== null ? `late-open ${lateOpenHour}:00` : '',
            earlyCloseHour !== null ? `early-close ${earlyCloseHour}:00` : '',
        ].filter(Boolean).join(' & ')

        if ((earlyCloseHour !== null || lateOpenHour !== null) && historyPoints.length >= 2 && (histHolidayTickets > 0 || histHolidaySales > 0)) {
            const peerHolidayTotal = (histHolidayTickets > 0 && currentAvgCheck > 0)
                ? (histHolidayTickets * currentAvgCheck * weatherFactor * eventMultiplier)
                : (histHolidaySales * weatherFactor * eventMultiplier)
            projectedTotal = (windowProjectedTotal * 0.5) + (peerHolidayTotal * 0.5)

            for (const hour of activeHours) {
                const regS = historicalValue(hourlySalesDist, hour)
                const holS = historicalValue(histHolidayHourlySales, hour)
                if (holS > 0 || regS > 0) {
                    hourlySalesDist[String(hour)] = (regS * 0.5) + (holS * 0.5)
                }
                const regT = historicalValue(hourlyTicketDist, hour)
                const holT = historicalValue(histHolidayHourlyTickets, hour)
                if (holT > 0 || regT > 0) {
                    hourlyTicketDist[String(hour)] = (regT * 0.5) + (holT * 0.5)
                }
            }
            projectionMethodology += ` | ${windowTag}`
        } else {
            projectedTotal = windowProjectedTotal
            projectionMethodology += ` | ${windowTag}`
        }
    }

    // When a short/late-open holiday uses V3.2 empirical lift ratio, blend the holiday peer curve (if available)
    // inside activeHours WITHOUT altering the lift-calibrated daily total.
    if (usesHolidayLift && !hasLockedOverride && (earlyCloseHour !== null || lateOpenHour !== null) && historyPoints.length >= 2) {
        for (const hour of activeHours) {
            const regS = historicalValue(hourlySalesDist, hour)
            const holS = historicalValue(histHolidayHourlySales, hour)
            if (holS > 0 || regS > 0) hourlySalesDist[String(hour)] = holS > 0 && regS > 0 ? (regS * 0.5) + (holS * 0.5) : (holS || regS)
            const regT = historicalValue(hourlyTicketDist, hour)
            const holT = historicalValue(histHolidayHourlyTickets, hour)
            if (holT > 0 || regT > 0) hourlyTicketDist[String(hour)] = holT > 0 && regT > 0 ? (regT * 0.5) + (holT * 0.5) : (holT || regT)
        }
    }

    // Complete gaps in the weight vector before normalization. This preserves the daily total.
    const salesWeights = activeHours.map(hour => historicalValue(hourlySalesDist, hour))
    const ticketWeights = activeHours.map(hour => historicalValue(hourlyTicketDist, hour))
    for (let index = 0; index < activeHours.length; index++) {
        if (salesWeights[index] <= 0 && index > 0 && salesWeights[index - 1] > 0) salesWeights[index] = salesWeights[index - 1] * 0.85
        if (ticketWeights[index] <= 0 && index > 0 && ticketWeights[index - 1] > 0) ticketWeights[index] = ticketWeights[index - 1] * 0.85
    }
    const salesWeightTotal = salesWeights.reduce((sum, value) => sum + value, 0)
    const ticketWeightTotal = ticketWeights.reduce((sum, value) => sum + value, 0)
    const projectedTicketsTotal = currentAvgCheck > 0
        ? safeRatio(projectedTotal, currentAvgCheck, 0)
        : baseTickets * growthFactorTickets * eventMultiplier * weatherFactor

    for (let index = 0; index < activeHours.length; index++) {
        const h = activeHours[index]
        const uniformWeight = activeHours.length > 0 ? 1 / activeHours.length : 0
        const salesRatio = salesWeightTotal > 0 ? salesWeights[index] / salesWeightTotal : uniformWeight
        const ticketRatio = ticketWeightTotal > 0 ? ticketWeights[index] / ticketWeightTotal : salesRatio
        const projSales = projectedTotal * salesRatio
        const projTickets = projectedTicketsTotal * ticketRatio

        // APPLY INTELLIGENCE RULES
        // Cashiers: Based on tickets
        let reqCashiers = Math.ceil(projTickets / CAPACITY_RULES.CASHIER_TICKETS_PER_HOUR_MEDIAN)
        if (reqCashiers < CAPACITY_RULES.MIN_CASHIERS && projSales > 0) reqCashiers = CAPACITY_RULES.MIN_CASHIERS
        if (projSales === 0) reqCashiers = 0 // Closed

        // Kitchen: Based on Sales
        let reqKitchen = Math.ceil(projSales / CAPACITY_RULES.KITCHEN_SALES_PER_HOUR_MEDIAN)
        if (reqKitchen < CAPACITY_RULES.MIN_KITCHEN && projSales > 0) reqKitchen = CAPACITY_RULES.MIN_KITCHEN
        if (projSales === 0) reqKitchen = 0 // Closed

        hours.push({
            hour: h,
            projected_sales: projSales,
            projected_tickets: projTickets, // Using ticket count logic
            required_foh: reqCashiers, // Renamed from required_cashiers
            required_kitchen: reqKitchen,
            reasoning: `Based on ${projTickets.toFixed(0)} tix & $${projSales.toFixed(0)} sales`
        })
    }

    const finalTotalSales = hours.reduce((acc, h) => acc + h.projected_sales, 0)

    const confidenceScale = safeRatio(finalTotalSales, baseSales, 1)
    const confidence = empiricalConfidenceBand(
        recentComparables.map((row: any) => Number(row.net_sales) * confidenceScale),
        finalTotalSales
    )

    return {
        date: targetDateStr,
        store_id: storeId,
        total_sales: finalTotalSales,
        base_sales: baseSales,
        growth_factor_applied: growthFactorSales,
        weather_adjustment: weatherFactor < 1.0,
        hours,
        // v3.0 Transparency Fields
        base_tickets: baseTickets > 0 ? baseTickets : undefined,
        avg_check_used: currentAvgCheck > 0 ? currentAvgCheck : undefined,
        ticket_growth_factor: growthFactorTickets,
        holiday_multiplier: effectiveHolidayLiftUsed !== undefined ? effectiveHolidayLiftUsed : (eventMultiplier !== 1.0 ? eventMultiplier : undefined),
        weather_factor: weatherFactor !== 1.0 ? weatherFactor : undefined,
        methodology: projectionMethodology + (eventMethodology ? ` | ${eventMethodology}` : ''),
        confidence_low: confidence.low,
        confidence_high: confidence.high,
        sample_size: confidence.sampleSize,
    }
}
