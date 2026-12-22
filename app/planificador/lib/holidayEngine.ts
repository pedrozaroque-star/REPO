
/**
 * @module app/planificador/lib/holidayEngine
 * @description Motor de detección de días festivos fijos y móviles (incluyendo los 7 festivos oficiales con horario especial,
 *   Super Bowl, Domingo de Pascua y días festivos mexicanos/estadounidenses) inmune a desplazamientos de zona horaria.
 *
 * @businessRules
 * - Fechas ISO en medianoche UTC (ej. `new Date('2026-12-25')`) se extraen con `getUTC*` para evitar desplazamiento `-1 día` en `America/Los_Angeles`.
 * - Super Bowl (2.º domingo de febrero) tiene prioridad sobre San Valentín cuando coinciden (ej. `2027-02-14`).
 * - Incluye Viernes Santo (`CLOSED`, factor `0.0`) y Domingo de Pascua (`HIGH`, factor `1.10`) calculados con algoritmo gregoriano exacto en UTC.
 *
 * @dataFlow Date | string -> `checkHoliday` -> `{ factor, label, impact? }` -> `useSmartProjections`.
 *
 * @notes
 * - [2026-12-22] FIX: Parseo TZ-safe para fechas UTC medianoche, prioridad Super Bowl sobre San Valentín el 2027-02-14 y soporte explícito de Domingo de Pascua (`HIGH`).
 */

export interface HolidayEngineResult {
    factor: number
    label: string
    impact?: 'HIGH' | 'LOW' | 'NEUTRAL' | 'CLOSED'
}

function extractCalendarPartsSafe(input: Date | string): { year: number; month: number; date: number } {
    if (typeof input === 'string') {
        const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(input.trim())
        if (match) {
            return {
                year: Number(match[1]),
                month: Number(match[2]) - 1,
                date: Number(match[3]),
            }
        }
        input = new Date(input)
    }

    const isUtcMidnight =
        input.getUTCHours() === 0 &&
        input.getUTCMinutes() === 0 &&
        input.getUTCSeconds() === 0 &&
        input.getUTCMilliseconds() === 0

    if (isUtcMidnight) {
        return {
            year: input.getUTCFullYear(),
            month: input.getUTCMonth(),
            date: input.getUTCDate(),
        }
    }

    return {
        year: input.getFullYear(),
        month: input.getMonth(),
        date: input.getDate(),
    }
}

// --- HOLIDAY RULES ENGINE (Fixed + Mobile) ---
export const checkHoliday = (d: Date | string): HolidayEngineResult => {
    const { year, month: m, date } = extractCalendarPartsSafe(d)

    // Helper: Get Nth Weekday of Month (e.g. 2nd Sunday) — pure UTC math
    const getNthWeekday = (month: number, weekday: number, n: number) => {
        const firstDay = new Date(Date.UTC(year, month, 1, 12, 0, 0)).getUTCDay()
        const offset = (weekday - firstDay + 7) % 7
        const firstDate = 1 + offset
        return firstDate + (n - 1) * 7
    }

    // Helper: Get Last Weekday of Month (e.g. Last Monday) — pure UTC math
    const getLastWeekday = (month: number, weekday: number) => {
        const lastDay = new Date(Date.UTC(year, month + 1, 0, 12, 0, 0))
        const lastDate = lastDay.getUTCDate()
        const lastDayOfWeek = lastDay.getUTCDay()
        const offset = (lastDayOfWeek - weekday + 7) % 7
        return lastDate - offset
    }

    // --- 1. OPERATIONAL SPECIAL-HOURS FIXED HOLIDAYS ---
    if (m === 11 && date === 24) return { factor: 0.4, label: '🎅 Nochebuena (Cierre 4pm)', impact: 'LOW' }
    if (m === 11 && date === 25) return { factor: 0.0, label: '🎄 Navidad (Cerrado)', impact: 'CLOSED' }
    if (m === 11 && date === 31) return { factor: 0.4, label: '🎉 Fin de Año (Cierre 4pm)', impact: 'LOW' }
    if (m === 0 && date === 1) return { factor: 0.9, label: '🌅 Año Nuevo (Abre 11am)', impact: 'NEUTRAL' }

    // --- 2. PRIORITY MOBILE DATES (Super Bowl takes precedence over Valentine's Day, e.g. 2027-02-14) ---
    if (m === 1) {
        const date2ndSun = getNthWeekday(1, 0, 2)
        if (date === date2ndSun) return { factor: 0.85, label: '🏈 Super Bowl', impact: 'HIGH' }
    }

    // --- 3. OTHER FIXED DATES ---
    if (m === 1 && date === 14) return { factor: 1.05, label: '💘 San Valentin', impact: 'HIGH' }
    if (m === 4 && date === 5) return { factor: 1.25, label: '🇲🇽 5 de Mayo', impact: 'HIGH' }
    if (m === 6 && date === 4) return { factor: 0.80, label: '🎆 4 de Julio', impact: 'LOW' }

    // Mexican National Holidays (Validated 2024)
    if (m === 8 && date === 15) return { factor: 0.96, label: '🔔 Grito de Independencia', impact: 'HIGH' }
    if (m === 8 && date === 16) return { factor: 0.90, label: '🇲🇽 Día de la Independencia', impact: 'HIGH' }
    if (m === 9 && date === 31) return { factor: 1.15, label: '🎃 Halloween', impact: 'HIGH' }
    if (m === 10 && (date === 1 || date === 2)) return { factor: 1.03, label: '💀 Día de Muertos', impact: 'HIGH' }
    if (m === 11 && date === 12) return { factor: 1.07, label: '⛪ Virgen de Guadalupe', impact: 'HIGH' }

    // Fixed Mexico Mother's Day (May 10) - Priority
    if (m === 4 && date === 10) return { factor: 0.93, label: '💐 Dia de las Madres', impact: 'HIGH' }

    // --- 4. REMAINING MOBILE DATES ---

    // Thanksgiving (4th Thu Nov) & Day After Thanksgiving / Black Friday (Abre 11am)
    if (m === 10) {
        const date4thThu = getNthWeekday(10, 4, 4)
        if (date === date4thThu) return { factor: 0.35, label: '🦃 Thanksgiving (Cierre 4pm)', impact: 'LOW' }
        if (date === date4thThu + 1) return { factor: 0.78, label: '🛍️ Day After Thanksgiving (Abre 11am)', impact: 'NEUTRAL' }
    }

    // Memorial Day (Last Mon May)
    if (m === 4) {
        const dateLastMon = getLastWeekday(4, 1)
        if (date === dateLastMon) return { factor: 1.15, label: '🇺🇸 Memorial Day', impact: 'HIGH' }
    }

    // Labor Day (1st Mon Sep)
    if (m === 8) {
        const date1stMon = getNthWeekday(8, 1, 1)
        if (date === date1stMon) return { factor: 1.19, label: '🛠️ Labor Day', impact: 'HIGH' }
    }

    // Fathers Day (3rd Sun Jun)
    if (m === 5) {
        const date3rdSun = getNthWeekday(5, 0, 3)
        if (date === date3rdSun) return { factor: 0.88, label: '👨 Dia del Padre', impact: 'LOW' }
    }

    // Good Friday (Viernes Santo) & Easter Sunday (Domingo de Pascua)
    if (m === 2 || m === 3) {
        // Gregorian Easter Algorithm (Meeus/Jones/Butcher) in pure UTC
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
        const easterMonth = Math.floor((h + l - 7 * m_calc + 114) / 31) - 1 // 0-indexed
        const easterDay = ((h + l - 7 * m_calc + 114) % 31) + 1

        const easterUtc = new Date(Date.UTC(year, easterMonth, easterDay, 12, 0, 0))
        const goodFridayUtc = new Date(easterUtc.getTime() - 2 * 86_400_000)

        if (m === goodFridayUtc.getUTCMonth() && date === goodFridayUtc.getUTCDate()) {
            return { factor: 0.0, label: '✝️ Viernes Santo (Cerrado)', impact: 'CLOSED' }
        }
        if (m === easterMonth && date === easterDay) {
            return { factor: 1.10, label: '🐣 Domingo de Pascua', impact: 'HIGH' }
        }
    }

    return { factor: 1.0, label: '' }
}
