/**
 * @module IntelligenceSeasonality
 * @description Cálculos escalares de estacionalidad YoY por semana (cadena) y elevación empírica por feriado/víspera
 *              (*Lift Ratio*) para Intelligence v3.2.
 * @businessRules
 * - Solo consulta columnas escalares (`store_id, business_date, net_sales, order_count`); JAMÁS consulta `hourly_data` JSONB.
 * - Excluye los 7 festivos oficiales con horario especial, festivos mayores (`HIGH`/`LOW`/`CLOSED`), víspera de Thanksgiving
 *   y rampa navideña (`12-21..12-24, 12-26, 12-30, 12-31, 01-01`) de las bases regulares.
 * - Los *Lift Ratios* de feriados y vísperas comparan cada año únicamente contra los mismos días de semana normales previos
 *   de esa misma tienda y aplican afinidad fin-de-semana vs entre-semana (`2.0` vs `0.35`), eliminando sesgos de crecimiento YoY
 *   y cambios de día calendario (ej. Nochebuena en domingo vs jueves).
 * - Caché en RAM acotada (TTL 10 min, máx 120 entradas) que NO guarda errores de Supabase.
 * @dataFlow sales_daily_cache (escalares) -> índices estacionales y de feriado -> `lib/intelligence.ts`.
 * @notes
 * - [2026-12-23] Creado en Intelligence v3.2 tras validar en backtest de 15.7 meses (7,115 tienda-días):
 *   redujo WAPE global de `7.04%` a `5.72%`, Dic 2026 de `9.00%` (congelado) / `8.02%` (fresco) a `5.98%`,
 *   Ene 2026 de `10.32%` a `6.41%`, y festivos/vísperas de `18.61%` a `7.99%`.
 */

import { clamp } from '@/lib/forecast-statistics'
import { getComparativeDates, getHolidayImpact, getOfficialStoreHolidaySchedule } from '@/lib/holidays'

export interface ScalarSalesRow {
    store_id: string
    business_date: string
    net_sales: number
    order_count: number
}

export interface SeasonalWeekIndex {
    tixIdx: number
    chkIdx: number
    yearsUsed: number
}

export interface HolidayLiftResult {
    tixLift: number
    chkLift: number
    yearsUsed: number
    peersUsed: string[]
}

export interface StoreYoYGrowth {
    tixYoY: number
    chkYoY: number
    salesYoY: number
    matchedDays: number
    ok: boolean
}

const SEASONAL_CACHE_TTL_MS = 10 * 60 * 1000
const MAX_CACHE_ENTRIES = 120

const _seasonalCache = new Map<string, { value: SeasonalWeekIndex; ts: number }>()
const _liftCache = new Map<string, { value: HolidayLiftResult | null; ts: number }>()
const _yoyCache = new Map<string, { value: StoreYoYGrowth; ts: number }>()

function setBounded<T>(cache: Map<string, { value: T; ts: number }>, key: string, value: T) {
    if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value
        if (oldestKey !== undefined) cache.delete(oldestKey)
    }
    cache.set(key, { value, ts: Date.now() })
}

export function addDaysIso(dateStr: string, days: number): string {
    const d = new Date(`${dateStr}T12:00:00Z`)
    d.setUTCDate(d.getUTCDate() + days)
    return d.toISOString().slice(0, 10)
}

export function getUtcDayOfWeek(dateStr: string): number {
    return new Date(`${dateStr}T12:00:00Z`).getUTCDay()
}

export function isShortOrClosedHoliday(dateStr: string): boolean {
    return Boolean(getOfficialStoreHolidaySchedule(dateStr))
}

export function isMajorCalendarHoliday(dateStr: string): boolean {
    const impact = getHolidayImpact(dateStr)
    return impact === 'HIGH' || impact === 'LOW' || impact === 'CLOSED'
}

export function isChristmasRampOrEve(dateStr: string): boolean {
    const md = dateStr.slice(5)
    return md === '12-21' || md === '12-22' || md === '12-23' || md === '12-24'
        || md === '12-26' || md === '12-30' || md === '12-31' || md === '01-01'
}

export function isDayBeforeThanksgiving(dateStr: string): boolean {
    const nextRule = getOfficialStoreHolidaySchedule(addDaysIso(dateStr, 1))
    return nextRule?.holiday_key === 'thanksgiving'
}

export function isSpecialEventOrEve(dateStr: string): boolean {
    return isShortOrClosedHoliday(dateStr)
        || isMajorCalendarHoliday(dateStr)
        || isChristmasRampOrEve(dateStr)
        || isDayBeforeThanksgiving(dateStr)
}

function indexRows(rows: ScalarSalesRow[]) {
    const byKey = new Map<string, ScalarSalesRow>()
    const byDate = new Map<string, ScalarSalesRow[]>()
    for (const r of rows) {
        if (!Number.isFinite(r.net_sales) || r.net_sales <= 100 || !Number.isFinite(r.order_count) || r.order_count <= 10) continue
        byKey.set(`${r.store_id}|${r.business_date}`, r)
        const list = byDate.get(r.business_date) || []
        list.push(r)
        byDate.set(r.business_date, list)
    }
    return { byKey, byDate }
}

/**
 * Pure computation of chain-wide same-week seasonal index from scalar rows.
 * Compares each prior year's matching Mon–Sun week against the 8 preceding clean weeks (same-store matched).
 */
export function computeSeasonalIndexFromRows(
    targetDateStr: string,
    rows: ScalarSalesRow[],
    baseWeeks = 8
): SeasonalWeekIndex {
    const { byKey, byDate } = indexRows(rows)
    let weightSum = 0
    let tixSum = 0
    let chkSum = 0
    let yearsUsed = 0

    for (let yr = 1; yr <= 2; yr++) {
        const peerTarget = addDaysIso(targetDateStr, -364 * yr)
        const pd = getUtcDayOfWeek(peerTarget)
        const wkStart = addDaysIso(peerTarget, -(pd === 0 ? 6 : pd - 1))

        let sNum = 0, tNum = 0, sDen = 0, tDen = 0, daysMatched = 0
        for (let i = 0; i < 7; i++) {
            const dt = addDaysIso(wkStart, i)
            if (isShortOrClosedHoliday(dt)) continue
            const dayRows = byDate.get(dt)
            if (!dayRows || dayRows.length === 0) continue

            let dsN = 0, dtN = 0, dsD = 0, dtD = 0, storesMatched = 0
            for (const r of dayRows) {
                const baseObs: ScalarSalesRow[] = []
                let probe = addDaysIso(dt, -7)
                let scanned = 0
                while (baseObs.length < baseWeeks && scanned < baseWeeks + 6) {
                    scanned++
                    if (probe < wkStart && !isSpecialEventOrEve(probe)) {
                        const prev = byKey.get(`${r.store_id}|${probe}`)
                        if (prev) baseObs.push(prev)
                    }
                    probe = addDaysIso(probe, -7)
                }
                if (baseObs.length < 4) continue
                dsN += r.net_sales
                dtN += r.order_count
                dsD += baseObs.reduce((sum, x) => sum + x.net_sales, 0) / baseObs.length
                dtD += baseObs.reduce((sum, x) => sum + x.order_count, 0) / baseObs.length
                storesMatched++
            }
            if (storesMatched >= 8 && dsD > 0 && dtD > 0) {
                sNum += dsN; tNum += dtN; sDen += dsD; tDen += dtD
                daysMatched++
            }
        }
        if (daysMatched >= 4 && sDen > 0 && tDen > 0 && tNum > 0) {
            const w = yr === 1 ? 2 : 1
            tixSum += w * clamp(tNum / tDen, 0.82, 1.25)
            chkSum += w * clamp((sNum / tNum) / (sDen / tDen), 0.90, 1.15)
            weightSum += w
            yearsUsed++
        }
    }

    if (weightSum <= 0) return { tixIdx: 1, chkIdx: 1, yearsUsed: 0 }
    return {
        tixIdx: tixSum / weightSum,
        chkIdx: chkSum / weightSum,
        yearsUsed,
    }
}

/**
 * Pure computation of weekday-normalized holiday/eve lift ratio from scalar rows.
 * Uses only peer dates strictly prior to `targetDateStr`.
 */
export function computeHolidayLiftFromRows(
    targetDateStr: string,
    peerDates: string[],
    rows: ScalarSalesRow[],
    baselineCount = 4
): HolidayLiftResult | null {
    const { byKey, byDate } = indexRows(rows)
    const targetDow = getUtcDayOfWeek(targetDateStr)
    const targetIsWknd = targetDow === 0 || targetDow >= 5
    const targetMs = Date.parse(`${targetDateStr}T12:00:00Z`)

    const obs: Array<{ tix: number; chk: number; w: number; peer: string }> = []
    for (const peer of peerDates) {
        if (peer >= targetDateStr) continue
        const dayRows = byDate.get(peer)
        if (!dayRows || dayRows.length === 0) continue

        let sNum = 0, tNum = 0, sDen = 0, tDen = 0, matched = 0
        for (const r of dayRows) {
            const baseObs: ScalarSalesRow[] = []
            let probe = addDaysIso(peer, -7)
            let scanned = 0
            while (baseObs.length < baselineCount && scanned < 12) {
                scanned++
                if (!isSpecialEventOrEve(probe)) {
                    const prev = byKey.get(`${r.store_id}|${probe}`)
                    if (prev) baseObs.push(prev)
                }
                probe = addDaysIso(probe, -7)
            }
            if (baseObs.length < 2) continue
            sNum += r.net_sales
            tNum += r.order_count
            sDen += baseObs.reduce((sum, x) => sum + x.net_sales, 0) / baseObs.length
            tDen += baseObs.reduce((sum, x) => sum + x.order_count, 0) / baseObs.length
            matched++
        }
        if (matched < 6 || sDen <= 0 || tDen <= 0 || tNum <= 0) continue

        const diffYears = Math.max(1, Math.round((targetMs - Date.parse(`${peer}T12:00:00Z`)) / (365.25 * 86_400_000)))
        const recencyWeight = diffYears === 1 ? 3 : diffYears === 2 ? 2 : 1
        const peerDow = getUtcDayOfWeek(peer)
        const peerIsWknd = peerDow === 0 || peerDow >= 5
        // Prefer peers sharing weekday/weekend class (e.g. Tue/Wed Dec 24 over Sun Dec 24)
        const parityWeight = peerIsWknd === targetIsWknd ? 2.0 : 0.35

        obs.push({
            tix: clamp(tNum / tDen, 0.15, 2.0),
            chk: clamp((sNum / tNum) / (sDen / tDen), 0.85, 1.30),
            w: recencyWeight * parityWeight,
            peer,
        })
    }

    if (obs.length === 0) return null
    const wSum = obs.reduce((sum, item) => sum + item.w, 0)
    return {
        tixLift: obs.reduce((sum, item) => sum + item.tix * item.w, 0) / wSum,
        chkLift: obs.reduce((sum, item) => sum + item.chk * item.w, 0) / wSum,
        yearsUsed: obs.length,
        peersUsed: obs.map(item => item.peer),
    }
}

async function fetchScalarRange(supabase: any, startDate: string, endDate: string): Promise<ScalarSalesRow[]> {
    const out: ScalarSalesRow[] = []
    let cursor = startDate
    while (cursor <= endDate) {
        const chunkEnd = addDaysIso(cursor, 44) <= endDate ? addDaysIso(cursor, 44) : endDate
        const { data, error } = await supabase
            .from('sales_daily_cache')
            .select('store_id, business_date, net_sales, order_count')
            .gte('business_date', cursor)
            .lte('business_date', chunkEnd)
            .gt('net_sales', 100)
            .limit(1000)
        if (error) throw new Error(`Seasonal scalar fetch failed (${cursor}..${chunkEnd}): ${error.message}`)
        for (const r of data || []) {
            out.push({
                store_id: String(r.store_id),
                business_date: String(r.business_date),
                net_sales: Number(r.net_sales) || 0,
                order_count: Number(r.order_count) || 0,
            })
        }
        cursor = addDaysIso(chunkEnd, 1)
    }
    return out
}

export async function getChainSeasonalIndex(
    supabase: any,
    targetDateStr: string,
    bypassCache = false
): Promise<SeasonalWeekIndex> {
    if (!bypassCache) {
        const cached = _seasonalCache.get(targetDateStr)
        if (cached && Date.now() - cached.ts < SEASONAL_CACHE_TTL_MS) return cached.value
    }

    const rows: ScalarSalesRow[] = []
    for (let yr = 1; yr <= 2; yr++) {
        const peerTarget = addDaysIso(targetDateStr, -364 * yr)
        const pd = getUtcDayOfWeek(peerTarget)
        const wkStart = addDaysIso(peerTarget, -(pd === 0 ? 6 : pd - 1))
        const wkEnd = addDaysIso(wkStart, 6)
        const rangeStart = addDaysIso(wkStart, -(12 * 7)) // 8 base weeks + buffer for skipped holidays
        rows.push(...await fetchScalarRange(supabase, rangeStart, wkEnd))
    }

    const result = computeSeasonalIndexFromRows(targetDateStr, rows, 8)
    setBounded(_seasonalCache, targetDateStr, result)
    return result
}

export function resolveHolidayPeerDates(targetDateStr: string): string[] {
    if (isDayBeforeThanksgiving(targetDateStr)) {
        const tgPeers = getComparativeDates(addDaysIso(targetDateStr, 1)) || []
        return tgPeers.filter(d => d < addDaysIso(targetDateStr, 1)).map(d => addDaysIso(d, -1))
    }
    const calendarPeers = (getComparativeDates(targetDateStr) || []).filter(d => d < targetDateStr)
    if (calendarPeers.length > 0) return calendarPeers
    if (isChristmasRampOrEve(targetDateStr)) {
        const yr = Number(targetDateStr.slice(0, 4))
        const md = targetDateStr.slice(5)
        return [yr - 1, yr - 2, yr - 3].map(y => `${y}-${md}`)
    }
    return []
}

export async function getChainHolidayLiftRatio(
    supabase: any,
    targetDateStr: string,
    bypassCache = false
): Promise<HolidayLiftResult | null> {
    if (!bypassCache) {
        const cached = _liftCache.get(targetDateStr)
        if (cached && Date.now() - cached.ts < SEASONAL_CACHE_TTL_MS) return cached.value
    }

    const peerDates = resolveHolidayPeerDates(targetDateStr)
    if (peerDates.length === 0) {
        setBounded(_liftCache, targetDateStr, null)
        return null
    }

    // Collect only the exact dates needed: each peer + its 10 preceding same-weekdays
    const neededDates = new Set<string>()
    for (const peer of peerDates) {
        if (peer >= targetDateStr) continue
        neededDates.add(peer)
        for (let w = 1; w <= 10; w++) neededDates.add(addDaysIso(peer, -7 * w))
    }

    const allNeeded = Array.from(neededDates).sort()
    const rows: ScalarSalesRow[] = []
    // Keep `.in(...)` batches well below 100 dates to stay fast on Postgres ci_small
    for (let i = 0; i < allNeeded.length; i += 40) {
        const slice = allNeeded.slice(i, i + 40)
        const { data, error } = await supabase
            .from('sales_daily_cache')
            .select('store_id, business_date, net_sales, order_count')
            .in('business_date', slice)
            .gt('net_sales', 100)
            .limit(1000)
        if (error) throw new Error(`Holiday lift fetch failed: ${error.message}`)
        for (const r of data || []) {
            rows.push({
                store_id: String(r.store_id),
                business_date: String(r.business_date),
                net_sales: Number(r.net_sales) || 0,
                order_count: Number(r.order_count) || 0,
            })
        }
    }

    const result = computeHolidayLiftFromRows(targetDateStr, peerDates, rows, 4)
    setBounded(_liftCache, targetDateStr, result)
    return result
}

export async function getStoreYoYGrowth(
    supabase: any,
    storeId: string,
    cutoffDateStr: string,
    bypassCache = false
): Promise<StoreYoYGrowth> {
    const key = `${storeId}|${cutoffDateStr}`
    if (!bypassCache) {
        const cached = _yoyCache.get(key)
        if (cached && Date.now() - cached.ts < SEASONAL_CACHE_TTL_MS) return cached.value
    }

    const nowStart = addDaysIso(cutoffDateStr, -27)
    const prevStart = addDaysIso(nowStart, -364)
    const prevEnd = addDaysIso(cutoffDateStr, -364)

    const [nowRes, prevRes] = await Promise.all([
        supabase
            .from('sales_daily_cache')
            .select('business_date, net_sales, order_count')
            .eq('store_id', storeId)
            .gte('business_date', nowStart)
            .lte('business_date', cutoffDateStr)
            .gt('net_sales', 100),
        supabase
            .from('sales_daily_cache')
            .select('business_date, net_sales, order_count')
            .eq('store_id', storeId)
            .gte('business_date', prevStart)
            .lte('business_date', prevEnd)
            .gt('net_sales', 100),
    ])
    if (nowRes.error) throw new Error(`Store YoY current fetch failed: ${nowRes.error.message}`)
    if (prevRes.error) throw new Error(`Store YoY prior fetch failed: ${prevRes.error.message}`)

    const nowMap = new Map<string, { s: number; t: number }>()
    for (const r of nowRes.data || []) {
        nowMap.set(String(r.business_date), { s: Number(r.net_sales) || 0, t: Number(r.order_count) || 0 })
    }
    const prevMap = new Map<string, { s: number; t: number }>()
    for (const r of prevRes.data || []) {
        prevMap.set(String(r.business_date), { s: Number(r.net_sales) || 0, t: Number(r.order_count) || 0 })
    }

    let sNow = 0, tNow = 0, sPrev = 0, tPrev = 0, matchedDays = 0
    for (let i = 0; i < 28; i++) {
        const dNow = addDaysIso(cutoffDateStr, -i)
        const dPrev = addDaysIso(dNow, -364)
        if (isShortOrClosedHoliday(dNow) || isShortOrClosedHoliday(dPrev)) continue
        const a = nowMap.get(dNow)
        const b = prevMap.get(dPrev)
        if (!a || !b || a.t <= 10 || b.t <= 10) continue
        sNow += a.s; tNow += a.t; sPrev += b.s; tPrev += b.t
        matchedDays++
    }

    const ok = matchedDays >= 14 && sPrev > 0 && tPrev > 0 && tNow > 0
    const result: StoreYoYGrowth = ok
        ? {
            tixYoY: clamp(tNow / tPrev, 0.80, 1.30),
            salesYoY: clamp(sNow / sPrev, 0.80, 1.35),
            chkYoY: clamp((sNow / tNow) / (sPrev / tPrev), 0.90, 1.15),
            matchedDays,
            ok: true,
        }
        : { tixYoY: 1, chkYoY: 1, salesYoY: 1, matchedDays, ok: false }

    setBounded(_yoyCache, key, result)
    return result
}
