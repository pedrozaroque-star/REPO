/**
 * @module app/api/scheduler/generate-smart/route
 * @description Generador inteligente de horarios semanales basado en patrones históricos de ponchadas
 *   de los últimos 90 días en Toast POS, reglas de día de descanso obligatorio y festivos.
 *
 * @businessRules
 *   - Requiere sesión autenticada de personal autorizado (`verifyStaffAuth`) y alcance de sucursal (`authorizeStoreScope`).
 *   - Reemplaza únicamente turnos en estado `'draft'` dentro de la semana solicitada (`startDate`..`endDate`).
 *
 * @dataFlow
 *   `/planificador` -> `POST /api/scheduler/generate-smart` -> `punches` + `toast_employees` -> `shifts` (`status: 'draft'`).
 *
 * @notes
 *   - [2026-11-20] FIX CRÍTICO: Agregada validación obligatoria `verifyStaffAuth` + aislamiento `authorizeStoreScope`.
 *   - [2026-12-03] FIX CRÍTICO: Corregido bug de zona horaria UTC vs America/Los_Angeles en cortes de festivos (`combine()`),
 *     agregado soporte de Day After Thanksgiving (Black Friday 11:00 AM), overrides de `phone_special_hours` y manejo de turnos nocturnos (`finalEnd <= finalStart`).
 */

import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseClient, getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth, getServerUser, authorizeStoreScope } from '@/lib/auth-server'
import { syncToastEmployees, syncToastJobs, syncToastPunches } from '@/lib/toast-labor'
import { getOfficialStoreHolidaySchedule } from '@/lib/holidays'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const SCHEDULER_WRITE_ROLES = [
    'admin',
    'supervisor',
    'manager',
    'gerente',
    'asistente',
    'assistant',
    'general_manager',
    'planificador',
]

export async function POST(req: NextRequest) {
    const auth = await verifyStaffAuth(req, { allowedRoles: SCHEDULER_WRITE_ROLES, allowCron: false })
    if (!auth.authorized) return auth.response!

    try {
        const { storeId, startDate, endDate } = await req.json()

        if (!storeId || !startDate || !endDate) {
            return NextResponse.json({ error: 'Faltan parámetros (storeId, startDate, endDate)' }, { status: 400 })
        }

        const supabaseAdmin = await getSupabaseAdminClient()
        const userRole = (auth.user?.role || auth.user?.user_role || '').toLowerCase()
        const rawServerUser = await getServerUser(req)
        const serverUser = rawServerUser || {
            id: auth.user!.id,
            email: auth.user!.email,
            name: auth.user!.user_metadata?.full_name || auth.user!.email,
            role: userRole,
            store_id: auth.user!.user_metadata?.store_id,
            store_ids: auth.user!.user_metadata?.store_ids,
            store_scope: auth.user!.user_metadata?.store_scope,
        }
        const hasAssignedStore = Boolean(
            serverUser.store_id ||
            (Array.isArray(serverUser.store_ids) && serverUser.store_ids.length > 0) ||
            serverUser.store_scope
        )
        if (userRole !== 'planificador' || hasAssignedStore) {
            const scopeCheck = await authorizeStoreScope(serverUser, storeId, supabaseAdmin, {
                requireWrite: true,
                action: 'publish_schedule',
            })
            if (!scopeCheck.authorized) {
                return NextResponse.json({ error: scopeCheck.error }, { status: scopeCheck.status })
            }
        }

        const supabase = await getSupabaseClient()

        // --- 1. SYNC RECENT DATA (High Precision) ---
        // Parallelize for speed
        await Promise.all([
            syncToastEmployees(storeId),
            syncToastJobs(storeId)
        ])

        // Sync last 2 days only (Optimization) - Or skip entirely if Cron is running
        // await syncToastPunches(storeId, startIso, endIso) 

        // --- 2. GENERATION LOGIC ---
        // (Simplified for Speed: 45 days history is enough for recent patterns)

        // 2.1 Fetch history (90 days)
        const historyLimit = new Date()
        historyLimit.setDate(historyLimit.getDate() - 90) // Increased to 90 days
        const historyLimitStr = historyLimit.toISOString().split('T')[0]

        let punches: any[] = []
        let page = 0
        const pageSize = 1000 // Keep large page size
        let hasMore = true

        // Optimize SELECT to reduce bandwidth/parsing
        while (hasMore) {
            const { data, error } = await supabase
                .from('punches')
                .select('business_date, employee_toast_guid, clock_in, clock_out') // Optimized SELECT
                .eq('store_id', storeId)
                .gte('business_date', historyLimitStr)
                .order('toast_id', { ascending: true })
                .range(page * pageSize, (page + 1) * pageSize - 1)

            if (error) throw error
            if (data && data.length > 0) {
                punches = punches.concat(data)
                if (data.length < pageSize) hasMore = false
                else page++
            } else {
                hasMore = false
            }
        }

        // 2.2 Fetch current profiles (Source of truth for roles)
        const { data: emps, error: empErr } = await supabase
            .from('toast_employees')
            .select('id, toast_guid, v2_toast_guid, job_references, store_ids')
            .eq('deleted', false)

        if (empErr) throw empErr

        // 2.2b Fetch jobs to map GUID to ID
        const { data: jobs, error: jobErr } = await supabase
            .from('toast_jobs')
            .select('id, guid')

        if (jobErr) throw jobErr
        const jobGuidToId: Record<string, string> = {}
        jobs.forEach(j => { jobGuidToId[j.guid] = j.id })

        // 2.2c Load store numeric ID & active special holiday overrides for the requested week
        const { data: storeRow } = await supabaseAdmin
            .from('stores')
            .select('id')
            .eq('external_id', storeId)
            .maybeSingle()
        const numericStoreId: number | null = typeof storeRow?.id === 'number' ? storeRow.id : null

        const { data: specialHoursRows } = await supabaseAdmin
            .from('phone_special_hours')
            .select('store_id, event_date, is_closed, open_time, close_time')
            .eq('is_active', true)
            .gte('event_date', startDate)
            .lte('event_date', endDate)

        const resolveSpecialHolidayRule = (targetDateStr: string): {
            isClosed: boolean
            openTime: string | null
            closeTime: string | null
        } | null => {
            const rows = (specialHoursRows || []).filter((r: any) => r.event_date === targetDateStr)
            const storeOverride = numericStoreId !== null ? rows.find((r: any) => r.store_id === numericStoreId) : null
            const globalOverride = rows.find((r: any) => r.store_id === null)
            const dbRule = storeOverride || globalOverride
            if (dbRule) {
                return {
                    isClosed: Boolean(dbRule.is_closed),
                    openTime: typeof dbRule.open_time === 'string' && dbRule.open_time.trim() ? dbRule.open_time.trim().slice(0, 5) : null,
                    closeTime: typeof dbRule.close_time === 'string' && dbRule.close_time.trim() ? dbRule.close_time.trim().slice(0, 5) : null
                }
            }
            const official = getOfficialStoreHolidaySchedule(targetDateStr)
            if (official) {
                return {
                    isClosed: official.is_closed,
                    openTime: official.open_time,
                    closeTime: official.close_time
                }
            }
            return null
        }

        const empProfileMap: Record<string, any> = {}
        emps.forEach(e => {
            const profile = {
                id: e.id,
                jobGuid: e.job_references?.[0]?.guid || '',
                storeId: e.store_ids?.[0] || ''
            }
            if (e.toast_guid) empProfileMap[e.toast_guid] = profile
            if (e.v2_toast_guid) empProfileMap[e.v2_toast_guid] = profile
        })

        // 2.3 Group history by employee
        const employeeHistory: Record<string, any[]> = {}
        punches.forEach(p => {
            const guid = p.employee_toast_guid
            if (!guid) return
            if (!employeeHistory[guid]) employeeHistory[guid] = []
            employeeHistory[guid].push(p)
        })

        // 2.4 Iterate by employee first (To handle rest days rule)
        const targetStart = new Date(startDate + 'T00:00:00')
        const newShifts: any[] = []

        for (const guid in employeeHistory) {
            const history = employeeHistory[guid]
            const profile = empProfileMap[guid]
            if (!profile) continue

            // Check inactivity (20 days)
            const sorted = [...history].sort((a, b) => new Date(b.business_date).getTime() - new Date(a.business_date).getTime())
            const lastWork = new Date(sorted[0].business_date + 'T12:00:00') // Use noon to avoid TZ flip
            const diffDays = (new Date().getTime() - lastWork.getTime()) / (1000 * 3600 * 24)
            if (diffDays > 20) continue

            // Potential shifts for the week
            const empWeeklyShifts: any[] = []
            const dayFrequencies: Record<number, number> = {}

            // Calculate frequencies for all 7 days
            const counts = [0, 0, 0, 0, 0, 0, 0]
            try {
                history.forEach(p => {
                    // Use Noon to avoid TZ boundary issues when parsing business_date string
                    // But specifically get the day of week in LA 
                    const d = new Date(p.business_date + 'T12:00:00')
                    const laDay = getLADayOfWeek(d)
                    if (laDay !== undefined) counts[laDay]++
                })
            } catch (e) { console.error("Error frequency calc", e) }

            const maxFreq = Math.max(...counts)

            // Evaluate each of the 7 days
            for (let d = 0; d < 7; d++) {
                const currentDay = new Date(targetStart)
                currentDay.setDate(targetStart.getDate() + d)
                const dateStr = currentDay.toISOString().split('T')[0]

                // CRITICAL FIX: Get actual day of week in LA
                const dayOfWeek = getLADayOfWeek(currentDay)

                const thisFreq = counts[dayOfWeek]
                dayFrequencies[dayOfWeek] = thisFreq

                // Smart Rest Day (20% Threshold - existing logic)
                if (thisFreq === 0 || (maxFreq > 4 && thisFreq / maxFreq < 0.2)) continue

                // Find Moda (Time Patterns) - Recent 45 days priority
                const historyToday = history.filter(p => getLADayOfWeek(new Date(p.business_date + 'T12:00:00')) === dayOfWeek)
                const analysisSet = historyToday.filter(p => {
                    const diff = (new Date().getTime() - new Date(p.business_date + 'T12:00:00').getTime()) / (1000 * 3600 * 24)
                    return diff <= 45
                }).length > 0 ? historyToday.filter(p => (new Date().getTime() - new Date(p.business_date + 'T12:00:00').getTime()) / (1000 * 3600 * 24) <= 45) : historyToday

                const patterns: Record<string, number> = {}
                analysisSet.forEach(p => {
                    if (!p.clock_in || !p.clock_out) return
                    const s = formatTime(p.clock_in)
                    const e = formatTime(p.clock_out)
                    const k = `${s}|${e}`
                    patterns[k] = (patterns[k] || 0) + 1
                })

                let bestPattern = ''
                let maxCount = 0
                for (const k in patterns) {
                    if (patterns[k] > maxCount) {
                        maxCount = patterns[k]; bestPattern = k
                    }
                }

                if (bestPattern) {
                    const [s, e] = bestPattern.split('|')

                    // --- HOLIDAY RULES (America/Los_Angeles TZ-safe) ---
                    let finalStart = combine(dateStr, s)
                    let finalEnd = combine(dateStr, e)
                    // Overnight shifts (e.g. 17:00 -> 01:00) end on the next calendar day
                    if (new Date(finalEnd).getTime() <= new Date(finalStart).getTime()) {
                        finalEnd = new Date(new Date(finalEnd).getTime() + 24 * 3600 * 1000).toISOString()
                    }
                    let skipShift = false

                    const officialOrDbHoliday = resolveSpecialHolidayRule(dateStr)
                    const holiday = checkHoliday(new Date(dateStr + 'T12:00:00Z'))

                    const isClosedDay = officialOrDbHoliday ? officialOrDbHoliday.isClosed : Boolean(holiday.closed || holiday.factor === 0.0)
                    const earlyCloseTime = officialOrDbHoliday?.closeTime || (holiday.closeEarly ? '16:00' : null)
                    const lateOpenTime = officialOrDbHoliday?.openTime || (holiday.openLate ? '11:00' : null)

                    if (isClosedDay) {
                        // Closed Days (Christmas Day Dec 25, Good Friday, or DB override)
                        skipShift = true
                    } else {
                        if (lateOpenTime) {
                            // Start no earlier than holiday opening time in America/Los_Angeles (e.g. 11:00 AM on Jan 1 / Black Friday)
                            const opening = new Date(combine(dateStr, lateOpenTime))
                            if (new Date(finalStart) < opening) {
                                finalStart = opening.toISOString()
                            }
                        }
                        if (earlyCloseTime) {
                            // Cap end time at holiday early close in America/Los_Angeles (e.g. 16:00 / 4:00 PM on Thanksgiving / Dec 24 / Dec 31)
                            const closure = new Date(combine(dateStr, earlyCloseTime))
                            if (new Date(finalStart) >= closure) {
                                skipShift = true
                            } else if (new Date(finalEnd) > closure) {
                                finalEnd = closure.toISOString()
                            }
                        }
                        if (!skipShift) {
                            const duration = (new Date(finalEnd).getTime() - new Date(finalStart).getTime()) / 3600000
                            if (duration < 3) skipShift = true
                        }
                    }

                    if (!skipShift) {
                        empWeeklyShifts.push({
                            employee_id: profile.id,
                            store_id: storeId,
                            shift_date: dateStr,
                            day_of_week: dayOfWeek,
                            start_time: finalStart,
                            end_time: finalEnd,
                            toast_job_guid: profile.jobGuid,
                            job_id: jobGuidToId[profile.jobGuid] || null,
                            status: 'draft',
                            frequency: thisFreq // Store frequency to identify weakest day
                        })
                    }
                }
            }

            // --- MANDATORY REST DAY RULE ---
            // If the employee has 7 shifts, remove the one on the day with the lowest historical frequency
            if (empWeeklyShifts.length >= 7) {
                let weakestDayIdx = 0
                let lowestFreq = 999999

                empWeeklyShifts.forEach((s, idx) => {
                    if (s.frequency < lowestFreq) {
                        lowestFreq = s.frequency
                        weakestDayIdx = idx
                    }
                })

                // console.log(`Rest day rule: Removing shift for ${guid} on day ${empWeeklyShifts[weakestDayIdx].day_of_week} (Freq: ${lowestFreq})`)
                empWeeklyShifts.splice(weakestDayIdx, 1)
            }

            // Add cleaned shifts to the main list
            empWeeklyShifts.forEach(({ frequency, day_of_week, ...s }) => newShifts.push(s))
        }

        // --- 3. PERSISTENCE ---
        // Delete drafts for this week/store
        await supabase
            .from('shifts')
            .delete()
            .eq('store_id', storeId)
            .eq('status', 'draft')
            .gte('shift_date', startDate)
            .lte('shift_date', endDate)

        // Insert new ones
        if (newShifts.length > 0) {
            const { error: insErr } = await supabase.from('shifts').insert(newShifts)
            if (insErr) throw insErr
        }

        return NextResponse.json({ success: true, count: newShifts.length })

    } catch (error: any) {
        console.error('API Error:', error)
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}

const TIMEZONE = 'America/Los_Angeles';

// HELPERS
// Get day of week in LA (0=Sun, 6=Sat)
function getLADayOfWeek(d: Date) {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: TIMEZONE, weekday: 'narrow' });
    const day = formatter.format(d);
    // Map output to index. Note: 'narrow' might return 'S', 'M', 'T', 'W', 'T', 'F', 'S'. This is risky if strict.
    // Better: use 'short' and map
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: TIMEZONE, weekday: 'short' }).formatToParts(d);
    const weekday = parts.find(p => p.type === 'weekday')?.value;
    const map: any = { 'Sun': 0, 'Mon': 1, 'Tue': 2, 'Wed': 3, 'Thu': 4, 'Fri': 5, 'Sat': 6 };
    return map[weekday || 'Sun'];
}

function checkHoliday(d: Date) {
    // Extract parts in LA Timezone
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: TIMEZONE,
        year: 'numeric',
        month: 'numeric',
        day: 'numeric'
    }).formatToParts(d);

    const part = (type: string) => parseInt(parts.find(p => p.type === type)?.value || '0');

    const m = part('month') - 1; // 0-indexed
    const date = part('day');
    const year = part('year');

    // Helper: Get Nth Weekday of Month (e.g. 2nd Sunday)
    const getNthWeekday = (month: number, weekday: number, n: number) => {
        // We construct dates using noon to avoid TZ boundary issues
        // Javascript dates are browser-local or UTC. We need logical date.
        // Let's iterate days of the target month in LA time.
        let count = 0;
        for (let i = 1; i <= 31; i++) {
            const temp = new Date(year, month, i, 12, 0, 0);
            if (temp.getMonth() !== month) break;

            // Check day of week in LA for this operational logic
            if (getLADayOfWeek(temp) === weekday) {
                count++;
                if (count === n) return i;
            }
        }
        return 0;
    }

    // Helper: Get Last Weekday of Month (e.g. Last Monday)
    const getLastWeekday = (month: number, weekday: number) => {
        const lastDay = new Date(year, month + 1, 0).getDate();
        for (let i = lastDay; i >= 1; i--) {
            const temp = new Date(year, month, i, 12, 0, 0);
            if (getLADayOfWeek(temp) === weekday) return i;
        }
        return 0;
    }

    // --- 1. FIXED DATES ---
    // Operational Rules (Closed/Hours) + Sales Factors
    if (m === 11 && date === 24) return { factor: 0.4, closeEarly: true }
    if (m === 11 && date === 25) return { factor: 0.0, closed: true }
    if (m === 11 && date === 31) return { factor: 0.4, closeEarly: true }
    if (m === 0 && date === 1) return { factor: 0.9, openLate: true }

    if (m === 1 && date === 14) return { factor: 1.05 } // Valentines
    if (m === 4 && date === 5) return { factor: 1.25 } // Cinco Mayo
    if (m === 6 && date === 4) return { factor: 0.80 } // July 4th

    // Mexican National Holidays (Validated 2024)
    if (m === 8 && date === 15) return { factor: 0.96 } // Grito
    if (m === 8 && date === 16) return { factor: 0.90 } // Independencia
    if (m === 9 && date === 31) return { factor: 1.15 } // Halloween
    if (m === 10 && (date === 1 || date === 2)) return { factor: 1.03 } // Muertos
    if (m === 11 && date === 12) return { factor: 1.07 } // Guadalupe

    // Fixed Mexico Mother's Day (May 10)
    if (m === 4 && date === 10) return { factor: 0.93 }


    // --- 2. MOBILE DATES ---

    // Thanksgiving (4th Thu Nov) - Close 4pm & Day After Thanksgiving (Black Friday) - Open 11am
    if (m === 10) {
        const date4thThu = getNthWeekday(10, 4, 4)
        if (date === date4thThu) return { factor: 0.4, closeEarly: true }
        if (date === date4thThu + 1) return { factor: 0.9, openLate: true }
    }

    // Memorial Day (Last Mon May)
    if (m === 4) {
        const dateLastMon = getLastWeekday(4, 1)
        if (date === dateLastMon) return { factor: 1.15 }
    }

    // Labor Day (1st Mon Sep)
    if (m === 8) {
        const date1stMon = getNthWeekday(8, 1, 1)
        if (date === date1stMon) return { factor: 1.19 }
    }

    // Fathers Day (3rd Sun Jun)
    if (m === 5) {
        const date3rdSun = getNthWeekday(5, 0, 3)
        if (date === date3rdSun) return { factor: 0.88 }
    }

    // Super Bowl (2nd Sun Feb) - Approx rule
    if (m === 1) {
        const date2ndSun = getNthWeekday(1, 0, 2)
        if (date === date2ndSun) return { factor: 0.85 }
    }

    // Good Friday (Viernes Santo)
    if (m === 2 || m === 3) {
        // Easter Algorithm
        const a = year % 19
        const b = Math.floor(year / 100)
        const c = year % 100
        const d_calc = Math.floor(b / 4)
        const e = b % 4
        const f = Math.floor((b + 8) / 25)
        const g = Math.floor((b - f + 1) / 3)
        const h = (19 * a + b - d_calc - g + 15) % 30
        const i = Math.floor(c / 4)
        const k = c % 4
        const l = (32 + 2 * e + 2 * i - h - k) % 7
        const m_calc = Math.floor((a + 11 * h + 22 * l) / 451)
        const month = Math.floor((h + l - 7 * m_calc + 114) / 31) - 1
        const dayVal = ((h + l - 7 * m_calc + 114) % 31) + 1

        const easter = new Date(year, month, dayVal)
        const goodFriday = new Date(easter)
        goodFriday.setDate(easter.getDate() - 2)

        if (m === goodFriday.getMonth() && date === goodFriday.getDate()) {
            return { factor: 0.0, closed: true }
        }
    }

    return { factor: 1.0 }
}

function formatTime(iso: string) {
    const d = new Date(iso)
    // FORCE LA TIMEZONE
    const t = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: TIMEZONE, hour12: false })
    let [h, m] = t.split(':').map(Number)
    if (m < 15) m = 0
    else if (m < 45) m = 30
    else { m = 0; h = (h + 1) % 24 }
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

function combine(dateStr: string, timeStr: string) {
    // We have a date '2025-01-23' (which is the date in LA)
    // And a time '09:00' (which is the time in LA)
    // We need to return an ISO string that corresponds to '2025-01-23 09:00:00 PST'

    // Simplest robust way without 3rd party libs:
    // Create a date in browser/server current timezone
    // then adjust raw milliseconds to match the target offset.
    // BUT since we are on Vercel (UTC) or Local (Other), relying on defaults is flaky.

    // Better strategy for Vercel/Node:
    // Use the fact that `new Date(dateStr + 'T' + timeStr)` creates a date in LOCAL time of the server.
    // If the server is UTC, '2025-01-23T09:00:00' becomes 9am UTC.
    // But we want 9am PST (which is 17:00 UTC).

    // Let's format manually to an ISO string with offset, IF we knew the offset.
    // Since offset changes (DST), we use Intl to find the offset? No too complex.

    // "Fake UTC" approach for simple storage, but Shifts need real timestamptz.

    // Let's use a trick: 
    // 1. Assume the Input Date+Time is correct for LA.
    // 2. Parse it as if it were UTC '2025-01-23T09:00:00Z'.
    // 3. Add 8 hours (or 7) to shift it? No, that's reverse.

    // Correct way:
    // "I want 9am LA". 
    // If I create '2025-01-23T09:00:00' in UTC, that is 1am LA (prev day) or similar.
    // We need to find the UTC timestamp that *results* in 9am LA.

    // We can iterate/guess but that's slow. 
    // Let's rely on the fact that we can construct a string that explicit libraries parse?
    // We don't have libraries.

    // Hack consistent with `formatTime`:
    // `formatTime` extracts "09:00" from a timestamp using LA timezone.
    // So `combine` is the inverse.
    // We know the date (YYYY-MM-DD) and time (HH:mm). 
    // Let's construct a "provisional" UTC ISO string: 'YYYY-MM-DDTHH:mm:00Z'
    // Then measure what time that is in LA using Intl.
    // Then adjust the difference.

    // Target: 9:00
    // Try UTC: 9:00Z -> Is 1:00 LA (diff -8h)
    // So we need to add 8h to the UTC timestamp -> 17:00Z.

    const [h, m] = timeStr.split(':').map(Number);
    let probe = new Date(`${dateStr}T${timeStr}:00Z`); // Treat input as UTC first

    // Check what time this "UTC" instant is in LA
    const laTimeStr = new Intl.DateTimeFormat('en-GB', {
        timeZone: TIMEZONE,
        hour: 'numeric',
        minute: 'numeric',
        hour12: false
    }).format(probe); // "01:00"

    const [laH, laM] = laTimeStr.split(':').map(Number);

    // Calculate difference in minutes
    // (We treat input H as if it were on the same day, handling simple wrap around logic isn't strictly needed if we are close)
    let diffMinutes = (h * 60 + m) - (laH * 60 + laM);
    if (diffMinutes > 720) diffMinutes -= 1440; // Wrap around day
    if (diffMinutes < -720) diffMinutes += 1440;

    // Apply correction
    probe.setMinutes(probe.getMinutes() + diffMinutes);

    return probe.toISOString();
}
