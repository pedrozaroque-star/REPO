/**
 * @module lib/descansos-rush-ui
 * @description Motor de presentación y cálculos en vivo para el rediseño Brand Tacos Gavilan (Opción B — Pantalla Completa 100% Ancho)
 *   del módulo `/descansos`: zoom dinámico por turno (`AM` / `PM` / `24h`), perfil horario de Presión de Ventas y Zona Rush,
 *   Radar de Rush en tiempo real (cuenta regresiva, descansos en curso, próximos en salir, cobertura en Rush y cumplimiento 5ª hora CA)
 *   y agrupación de personal por puesto (`Líderes`, `Cajeros`, `Cocina`).
 *
 * @businessRules
 * - Día laboral de Tacos Gavilan en California (`America/Los_Angeles`): inicia a las 6:00 AM (`hour = 6`) y termina a las 5:59 AM (`hour = 29.98`).
 * - Turno PM inicia a las 5:00 PM (`hour = 17`); turnos intermedios (ej. 11:00 AM – 10:00 PM) se incluyen en ambas ventanas (`AM` y `PM`)
 *   para que ningún empleado quede oculto durante el cambio de turno.
 * - Ventana de Rush detectada dinámicamente por turno con base en la curva real de `sales_projections_cache` (intensidad >= 0.78 del pico del turno).
 * - Cumplimiento 5ª hora CA: todo turno > 5h debe iniciar su primer `meal_30` antes de cumplir 5 horas (`< 300 min`).
 *
 * @dataFlow
 * - Consume turnos enriquecidos (`smartShifts`), catálogo de empleados (`toast_employees`), puestos (`toast_jobs`) y curva de demanda (`operatingHours`)
 *   desde `app/descansos/page.tsx`, devolviendo métricas puras deterministas sin mutar estado ni disparar consultas a base de datos.
 *
 * @notes
 * - Cero divisiones entre cero (`0/0` -> `100%` o `0` seguro), cero `NaN` ante arrays vacíos o cambios de medianoche.
 * - Maneja tildes y variantes en español/inglés (`Preparación`, `Cocinero`, `Cajera`, `Asst. Manager`, `Shift Leader`, `[TEMP_ROLE:*]`).
 */

import {
    getLocalHourMinute,
    normalizeRoleString,
    resolveShiftIsLeader,
    resolveShiftRoleTitle,
    getWallClockDurationHours,
} from './breaks-engine'

export type ShiftViewMode = 'am' | 'pm' | '24h'
export type UiRoleGroup = 'leaders' | 'cashiers' | 'kitchen'

export interface ShiftViewWindow {
    startHour: number
    endHour: number
    totalHours: number
}

export interface HourlyBarPoint {
    hour: number // 6..29 (business-day continuous hour where 24 = 12 AM)
    sales: number
    tickets: number
    intensity: number // 0..1 normalized against active shift peak
    isRush: boolean
    tier: 'low' | 'mid' | 'warm' | 'rush'
}

export interface HourlyRushProfile {
    bars: HourlyBarPoint[]
    rushStartHour: number | null // inclusive business hour (e.g. 12)
    rushEndHour: number | null // exclusive business hour (e.g. 14 => 12p–2p)
    rushAvgSales: number
    rushAvgTickets: number
    hasRealForecast: boolean
}

export interface ActiveBreakItem {
    shiftId: string | number
    employeeId: string
    employeeName: string
    shortName: string
    roleLabel: string
    type: 'meal_30' | 'rest_10'
    startIso: string
    endIso: string
    remainingMin: number
    elapsedPct: number
}

export interface UpcomingBreakItem {
    shiftId: string | number
    employeeId: string
    employeeName: string
    shortName: string
    roleLabel: string
    group: UiRoleGroup
    type: 'meal_30' | 'rest_10'
    startIso: string
    minutesUntil: number
}

export interface LiveRushRadarMetrics {
    rushState: 'upcoming' | 'active' | 'done' | 'scheduled'
    minutesUntilRush: number | null
    minutesLeftInRush: number | null
    rushProgressPct: number
    rushStartHour: number | null
    rushEndHour: number | null
    rushRangeLabel: string
    rushAvgSales: number
    rushAvgTickets: number
    hasRealForecast: boolean
    mealsTotal: number
    mealsBeforeRush: number
    mealsCrossingRush: number
    activeBreaksNow: ActiveBreakItem[]
    upcomingBreaks: UpcomingBreakItem[]
    cashiersTotal: number
    cashiersFreeInRush: number
    cooksTotal: number
    cooksFreeInRush: number
    leadersTotal: number
    leadersFreeInRush: number
    ca5thTotal: number
    ca5thCompliant: number
    ca5thPct: number
}

const BUSINESS_START_HOUR = 6

/** Convierte un timestamp epoch ms a hora continua del día laboral (6.0 = 6:00 AM, 24.0 = 12:00 AM, 29.98 = 5:59 AM). */
export function toBusinessDecimalHour(ms: number): number {
    const { hour, minute } = getLocalHourMinute(ms)
    const continuousH = hour < BUSINESS_START_HOUR ? hour + 24 : hour
    return continuousH + minute / 60
}

/** Selecciona el turno por defecto según la hora local actual de California (6:00 AM–4:59 PM = AM; 5:00 PM–5:59 AM = PM). */
export function getDefaultShiftViewMode(nowMs: number = Date.now()): 'am' | 'pm' {
    const { hour } = getLocalHourMinute(nowMs)
    return hour >= BUSINESS_START_HOUR && hour < 17 ? 'am' : 'pm'
}

/** Determina si un turno pertenece a la ventana visual seleccionada (`am`, `pm`, `24h`). */
export function shiftBelongsToViewMode(shift: { start_time?: string; end_time?: string } | null | undefined, mode: ShiftViewMode): boolean {
    if (!shift?.start_time) return true
    if (mode === '24h') return true

    const sMs = new Date(shift.start_time).getTime()
    const eMs = shift.end_time ? new Date(shift.end_time).getTime() : sMs + 8 * 3_600_000
    if (!Number.isFinite(sMs) || !Number.isFinite(eMs)) return true

    const sH = toBusinessDecimalHour(sMs)
    let eH = toBusinessDecimalHour(eMs)
    if (eH < sH) eH += 24

    if (mode === 'am') {
        // Turnos que inician antes de las 3:00 PM (15.0) o que tienen al menos 2 horas de presencia antes de las 5:00 PM (17.0)
        const overlapAm = Math.min(eH, 17) - Math.max(sH, 6)
        return sH < 15 || overlapAm >= 2
    }
    // mode === 'pm': turnos que inician >= 2:00 PM (14.0) o que trabajan al menos 2 horas después de las 5:00 PM (17.0)
    const overlapPm = Math.min(eH, 30) - Math.max(sH, 17)
    return sH >= 14 || overlapPm >= 2
}

/** Calcula los límites horarios óptimos de la ventana visual (`AM`, `PM`, `24h`) para maximizar el ancho de los bloques. */
export function computeShiftViewWindow(
    mode: ShiftViewMode,
    shifts: Array<{ start_time?: string; end_time?: string }>
): ShiftViewWindow {
    if (mode === '24h') {
        return { startHour: 6, endHour: 30, totalHours: 24 }
    }

    const filtered = shifts.filter(s => shiftBelongsToViewMode(s, mode))

    if (mode === 'am') {
        let minH = 8
        let maxH = 17
        for (const s of filtered) {
            if (!s.start_time || !s.end_time) continue
            const sH = toBusinessDecimalHour(new Date(s.start_time).getTime())
            let eH = toBusinessDecimalHour(new Date(s.end_time).getTime())
            if (eH < sH) eH += 24
            if (sH < minH) minH = Math.floor(sH)
            // No estirar la ventana AM hasta madrugada por un turno doble/swing (tope 18:00 = 6 PM)
            const cappedEnd = Math.min(18, Math.ceil(eH))
            if (cappedEnd > maxH && sH < 14) maxH = cappedEnd
        }
        const startHour = Math.max(6, Math.min(8, minH))
        const endHour = Math.max(17, Math.min(18, maxH))
        return { startHour, endHour, totalHours: Math.max(8, endHour - startHour) }
    }

    // mode === 'pm'
    let minH = 16
    let maxH = 26 // 2:00 AM
    for (const s of filtered) {
        if (!s.start_time || !s.end_time) continue
        const sH = toBusinessDecimalHour(new Date(s.start_time).getTime())
        let eH = toBusinessDecimalHour(new Date(s.end_time).getTime())
        if (eH < sH) eH += 24
        if (sH >= 14 && sH < minH) minH = Math.floor(sH)
        if (Math.ceil(eH) > maxH) maxH = Math.ceil(eH)
    }
    const startHour = Math.max(14, Math.min(16, minH))
    const endHour = Math.max(25, Math.min(30, maxH))
    return { startHour, endHour, totalHours: Math.max(9, endHour - startHour) }
}

/** Posición horizontal porcentual (`0..100`) de un timestamp dentro de la ventana visual activa. */
export function getPositionInWindow(isoTime: string, window: ShiftViewWindow): number {
    if (!isoTime || window.totalHours <= 0) return 0
    const ms = new Date(isoTime).getTime()
    if (!Number.isFinite(ms)) return 0
    const decH = toBusinessDecimalHour(ms)
    const pct = ((decH - window.startHour) / window.totalHours) * 100
    return Math.max(0, Math.min(100, pct))
}

/** Posición porcentual sin recortar (útil para saber si un break está visible dentro de la ventana AM/PM activa). */
export function getRawPositionInWindow(isoTime: string, window: ShiftViewWindow): number {
    if (!isoTime || window.totalHours <= 0) return -100
    const ms = new Date(isoTime).getTime()
    if (!Number.isFinite(ms)) return -100
    const decH = toBusinessDecimalHour(ms)
    return ((decH - window.startHour) / window.totalHours) * 100
}

/** Ancho porcentual de un rango [startIso, endIso] recortado a la ventana visual activa. */
export function getClippedSegmentInWindow(
    startIso: string,
    endIso: string,
    window: ShiftViewWindow
): { leftPct: number; widthPct: number; visible: boolean } {
    if (!startIso || !endIso || window.totalHours <= 0) {
        return { leftPct: 0, widthPct: 0, visible: false }
    }
    const sMs = new Date(startIso).getTime()
    const eMs = new Date(endIso).getTime()
    if (!Number.isFinite(sMs) || !Number.isFinite(eMs)) {
        return { leftPct: 0, widthPct: 0, visible: false }
    }
    const sH = toBusinessDecimalHour(sMs)
    let eH = toBusinessDecimalHour(eMs)
    if (eH < sH) eH += 24

    const clippedStart = Math.max(window.startHour, sH)
    const clippedEnd = Math.min(window.endHour, eH)
    if (clippedEnd <= clippedStart) {
        return { leftPct: 0, widthPct: 0, visible: false }
    }

    const leftPct = ((clippedStart - window.startHour) / window.totalHours) * 100
    const widthPct = ((clippedEnd - clippedStart) / window.totalHours) * 100
    return {
        leftPct: Math.max(0, Math.min(100, leftPct)),
        widthPct: Math.max(0, Math.min(100 - leftPct, widthPct)),
        visible: true,
    }
}

/** Clasifica a un empleado en uno de los 3 grupos operativos visuales (`leaders`, `cashiers`, `kitchen`). */
export function classifyEmployeeUiGroup(roleTitle: string | null | undefined): UiRoleGroup {
    const norm = normalizeRoleString(roleTitle || '')
    if (
        resolveShiftIsLeader(norm) ||
        norm.includes('lider') ||
        norm.includes('gerente') ||
        norm.includes('encargado') ||
        norm.includes('supervisor')
    ) {
        return 'leaders'
    }
    if (
        norm.includes('cashier') ||
        norm.includes('cajer') ||
        norm.includes('caja') ||
        norm.includes('front') ||
        norm.includes('frente') ||
        norm.includes('drive') ||
        norm.includes('host') ||
        norm.includes('server') ||
        norm.includes('counter')
    ) {
        return 'cashiers'
    }
    return 'kitchen'
}

const FALLBACK_CURVE: Record<number, { sales: number; tickets: number }> = {
    6: { sales: 60, tickets: 4 },
    7: { sales: 140, tickets: 9 },
    8: { sales: 240, tickets: 15 },
    9: { sales: 320, tickets: 20 },
    10: { sales: 440, tickets: 28 },
    11: { sales: 720, tickets: 44 },
    12: { sales: 1120, tickets: 66 },
    13: { sales: 1050, tickets: 62 },
    14: { sales: 580, tickets: 35 },
    15: { sales: 390, tickets: 24 },
    16: { sales: 480, tickets: 29 },
    17: { sales: 680, tickets: 41 },
    18: { sales: 920, tickets: 55 },
    19: { sales: 1280, tickets: 76 },
    20: { sales: 1210, tickets: 72 },
    21: { sales: 860, tickets: 51 },
    22: { sales: 540, tickets: 32 },
    23: { sales: 320, tickets: 19 },
    24: { sales: 180, tickets: 11 },
    25: { sales: 90, tickets: 6 },
    26: { sales: 40, tickets: 3 },
    27: { sales: 20, tickets: 1 },
    28: { sales: 10, tickets: 1 },
    29: { sales: 10, tickets: 1 },
}

/** Calcula las barras de presión de ventas y la ventana contigua de Rush (`intensity >= 0.78`) para el turno activo. */
export function computeHourlyRushProfile(
    operatingHours: Array<{ hour: number; projected_sales?: number; projected_tickets?: number }> | null | undefined,
    window: ShiftViewWindow,
    mode: ShiftViewMode
): HourlyRushProfile {
    const safeOps = Array.isArray(operatingHours) ? operatingHours : []
    const salesByBizHour = new Map<number, { sales: number; tickets: number }>()
    let hasRealForecast = false

    for (const row of safeOps) {
        const rawH = Number(row?.hour)
        if (!Number.isFinite(rawH)) continue
        const bizH = rawH < BUSINESS_START_HOUR ? rawH + 24 : rawH
        const sales = Number(row?.projected_sales || 0)
        const tickets = Number(row?.projected_tickets || 0)
        if (sales > 10) hasRealForecast = true
        salesByBizHour.set(bizH, { sales, tickets })
    }

    const readHour = (h: number) => {
        if (hasRealForecast) {
            return salesByBizHour.get(h) || { sales: 0, tickets: 0 }
        }
        return FALLBACK_CURVE[h] || { sales: 20, tickets: 1 }
    }

    // Normalizar por ventana de turno (AM: 6..16, PM: 17..29) igual que el motor
    let amMax = 0
    let pmMax = 0
    for (let h = 6; h <= 29; h++) {
        const v = readHour(h).sales
        if (h < 17) {
            if (v > amMax) amMax = v
        } else {
            if (v > pmMax) pmMax = v
        }
    }
    const globalMax = Math.max(amMax, pmMax, 1)
    if (amMax < 10) amMax = globalMax
    if (pmMax < 10) pmMax = globalMax

    const bars: HourlyBarPoint[] = []
    for (let h = window.startHour; h < window.endHour; h++) {
        const { sales, tickets } = readHour(h)
        const denom = mode === 'am' ? amMax : mode === 'pm' ? pmMax : h < 17 ? amMax : pmMax
        const intensity = denom > 0 ? Math.min(1, Math.max(0, sales / denom)) : 0
        const isRush = intensity >= 0.78
        const tier: HourlyBarPoint['tier'] = isRush
            ? 'rush'
            : intensity >= 0.58
              ? 'warm'
              : intensity >= 0.35
                ? 'mid'
                : 'low'
        bars.push({ hour: h, sales, tickets, intensity, isRush, tier })
    }

    // Encontrar la banda contigua real de Rush dentro de la franja operativa del turno:
    // - Turno AM: pico de mediodía (11:00 AM – 3:00 PM, `11 <= h < 15`), sin confundir el arranque de cena a las 4–5 PM
    // - Turno PM: pico de cena (5:00 PM – 10:00 PM, `17 <= h < 22`), priorizando >= 0.80 del pico real PM
    const effectiveRushMode: 'am' | 'pm' = mode === '24h' ? getDefaultShiftViewMode() : mode
    const rushMinH = effectiveRushMode === 'am' ? 11 : 17
    const rushMaxH = effectiveRushMode === 'am' ? 15 : 22
    const candidateBars = bars.filter(b => b.hour >= rushMinH && b.hour < rushMaxH)
    const candidatePeak = candidateBars.reduce((m, b) => Math.max(m, b.sales), 0)
    const rushThreshold = candidatePeak * 0.80

    let bestStart: number | null = null
    let bestEnd: number | null = null
    let bestScore = -1

    let runStart: number | null = null
    let runScore = 0
    for (let i = 0; i < candidateBars.length; i++) {
        const b = candidateBars[i]
        const qualifies = candidatePeak > 0 && b.sales >= rushThreshold
        if (qualifies) {
            if (runStart === null) {
                runStart = b.hour
                runScore = b.sales
            } else {
                runScore += b.sales
            }
            const nextQualifies =
                i + 1 < candidateBars.length && candidatePeak > 0 && candidateBars[i + 1].sales >= rushThreshold
            if (!nextQualifies) {
                if (runScore > bestScore) {
                    bestScore = runScore
                    bestStart = runStart
                    bestEnd = b.hour + 1
                }
                runStart = null
                runScore = 0
            }
        }
    }

    // Fallback seguro si ninguna hora alcanzó el umbral: tomar la hora pico + 1h
    if (bestStart === null && candidateBars.length > 0) {
        const peakBar = candidateBars.reduce((acc, cur) => (cur.sales > acc.sales ? cur : acc), candidateBars[0])
        if (peakBar.sales > 0) {
            bestStart = peakBar.hour
            bestEnd = Math.min(rushMaxH, peakBar.hour + 2)
        }
    }

    // Sincronizar `bar.isRush` estrictamente con la zona Rush detectada del turno activo
    if (bestStart !== null && bestEnd !== null) {
        for (const b of bars) {
            const inZone = b.hour >= bestStart && b.hour < bestEnd
            b.isRush = inZone
            if (inZone) b.tier = 'rush'
            else if (b.tier === 'rush') b.tier = 'warm'
        }
    }

    const rushBars = bestStart !== null && bestEnd !== null ? bars.filter(b => b.hour >= bestStart! && b.hour < bestEnd!) : []
    const rushAvgSales =
        rushBars.length > 0 ? Math.round(rushBars.reduce((acc, b) => acc + b.sales, 0) / rushBars.length) : 0
    const rushAvgTickets =
        rushBars.length > 0
            ? Math.round(
                  rushBars.reduce((acc, b) => acc + (b.tickets > 0 ? b.tickets : Math.round(b.sales / 17.5)), 0) /
                      rushBars.length
              )
            : 0

    return {
        bars,
        rushStartHour: bestStart,
        rushEndHour: bestEnd,
        rushAvgSales,
        rushAvgTickets,
        hasRealForecast,
    }
}

/** Formatea una hora continua de negocio (ej. `12` -> `"12p"`, `14` -> `"2p"`, `24` -> `"12a"`, `25` -> `"1a"`). */
export function formatShortBizHour(h: number): string {
    const h24 = ((h % 24) + 24) % 24
    const suffix = h24 >= 12 ? 'p' : 'a'
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12
    return `${h12}${suffix}`
}

/** Formatea una hora continua de negocio en formato limpio de columna (ej. `"8 AM"`, `"12 PM"`, `"1 AM"`). */
export function formatAxisHour(h: number): string {
    const h24 = ((h % 24) + 24) % 24
    const suffix = h24 >= 12 ? 'PM' : 'AM'
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12
    return `${h12} ${suffix}`
}

/** Formatea una hora epoch/ISO en `"10:30 AM"` estricto en zona horaria California (`America/Los_Angeles`). */
export function formatTimeLA(isoOrMs: string | number): string {
    const ms = typeof isoOrMs === 'number' ? isoOrMs : new Date(isoOrMs).getTime()
    if (!Number.isFinite(ms)) return '--:--'
    const { hour, minute } = getLocalHourMinute(ms)
    const ap = hour >= 12 ? 'PM' : 'AM'
    const h12 = hour % 12 === 0 ? 12 : hour % 12
    return `${h12}:${String(minute).padStart(2, '0')} ${ap}`
}

/** Formatea rango de Rush compacto (ej. `"12p–2p"` o `"7p–9p"`). */
export function formatRushRangeLabel(startH: number | null, endH: number | null): string {
    if (startH === null || endH === null) return '--'
    return `${formatShortBizHour(startH)}–${formatShortBizHour(endH)}`
}

/** Formatea minutos en formato humano legible (`94` -> `"1h 34m"`, `42` -> `"42m"`). */
export function formatDurationHuman(totalMinutes: number): string {
    const clamped = Math.max(0, Math.round(totalMinutes))
    const hrs = Math.floor(clamped / 60)
    const mins = clamped % 60
    if (hrs <= 0) return `${mins}m`
    if (mins === 0) return `${hrs}h`
    return `${hrs}h ${mins}m`
}

function makeShortName(fullName: string): string {
    const parts = fullName.trim().split(/\s+/).filter(Boolean)
    if (parts.length <= 1) return parts[0] || ''
    return `${parts[0]} ${parts[1][0]}.`
}

/** Calcula todas las métricas reales en vivo para las 3 tarjetas superiores del Radar de Rush (Candidata B). */
export function computeLiveRushRadar(
    visibleShifts: Array<any>,
    employees: Array<any>,
    jobs: Array<any>,
    rushProfile: HourlyRushProfile,
    currentTimeMs: number,
    isViewingToday: boolean
): LiveRushRadarMetrics {
    const nowBizH = toBusinessDecimalHour(currentTimeMs)
    const { rushStartHour, rushEndHour, rushAvgSales, rushAvgTickets, hasRealForecast } = rushProfile
    const rushRangeLabel = formatRushRangeLabel(rushStartHour, rushEndHour)

    let rushState: LiveRushRadarMetrics['rushState'] = 'scheduled'
    let minutesUntilRush: number | null = null
    let minutesLeftInRush: number | null = null
    let rushProgressPct = 0

    if (rushStartHour !== null && rushEndHour !== null) {
        if (!isViewingToday) {
            rushState = 'scheduled'
            rushProgressPct = 55
        } else if (nowBizH < rushStartHour) {
            rushState = 'upcoming'
            minutesUntilRush = Math.max(1, Math.round((rushStartHour - nowBizH) * 60))
            // Barra de avance sobre las 3 horas previas al inicio del Rush
            const leadStart = rushStartHour - 3
            rushProgressPct = Math.max(8, Math.min(96, Math.round(((nowBizH - leadStart) / 3) * 100)))
        } else if (nowBizH >= rushStartHour && nowBizH < rushEndHour) {
            rushState = 'active'
            minutesLeftInRush = Math.max(1, Math.round((rushEndHour - nowBizH) * 60))
            const totalRushH = Math.max(0.5, rushEndHour - rushStartHour)
            rushProgressPct = Math.max(10, Math.min(100, Math.round(((nowBizH - rushStartHour) / totalRushH) * 100)))
        } else {
            rushState = 'done'
            rushProgressPct = 100
        }
    }

    const empMap = new Map<string, any>(employees.map(e => [String(e.id), e]))

    let mealsTotal = 0
    let mealsBeforeRush = 0
    let mealsCrossingRush = 0
    const activeBreaksNow: ActiveBreakItem[] = []
    const upcomingBreaks: UpcomingBreakItem[] = []

    let cashiersTotal = 0
    let cashiersBusyInRush = 0
    let cooksTotal = 0
    let cooksBusyInRush = 0
    let leadersTotal = 0
    let leadersBusyInRush = 0

    let ca5thTotal = 0
    let ca5thCompliant = 0

    for (const s of visibleShifts) {
        if (!s || (s as any)._isAbsent) continue
        const emp = empMap.get(String(s.employee_id))
        const fullName = emp
            ? `${emp.first_name || ''} ${emp.last_name || ''}`.replace(/\s+/g, ' ').trim()
            : String((s as any).employee_name || 'Empleado')
        const roleTitle = resolveShiftRoleTitle(s, emp, jobs) || (s as any).job_title || 'Staff'
        const group = classifyEmployeeUiGroup(roleTitle)

        const sMs = new Date(s.start_time).getTime()
        const eMs = new Date(s.end_time).getTime()
        if (!Number.isFinite(sMs) || !Number.isFinite(eMs)) continue

        const sBizH = toBusinessDecimalHour(sMs)
        let eBizH = toBusinessDecimalHour(eMs)
        if (eBizH < sBizH) eBizH += 24
        const durHrs = getWallClockDurationHours(sMs, eMs)

        // Cobertura durante el bloque de Rush: contar solo turnos que cubren el Rush
        const worksDuringRush =
            rushStartHour !== null && rushEndHour !== null ? sBizH < rushEndHour && eBizH > rushStartHour : true

        if (worksDuringRush) {
            if (group === 'cashiers') cashiersTotal++
            else if (group === 'kitchen') cooksTotal++
            else leadersTotal++
        }

        const breaks: any[] = Array.isArray(s.breaks_schedule) ? s.breaks_schedule : []

        // Cumplimiento 5ª hora CA (solo turnos > 5.0h y excluyendo Managers que pueden estar exentos si no tienen breaks)
        const normRole = normalizeRoleString(roleTitle)
        if (durHrs > 5.0 && normRole !== 'manager') {
            ca5thTotal++
            const firstMeal = breaks
                .filter(b => b?.type === 'meal_30' && b?.start_time)
                .sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime())[0]
            if (firstMeal) {
                const diffMins = (new Date(firstMeal.start_time).getTime() - sMs) / 60_000
                if (diffMins < 300) ca5thCompliant++
            }
        }

        let mealCrossesRushOnShift = false

        for (const b of breaks) {
            if (!b?.start_time || !b?.end_time) continue
            const bStartMs = new Date(b.start_time).getTime()
            const bEndMs = new Date(b.end_time).getTime()
            if (!Number.isFinite(bStartMs) || !Number.isFinite(bEndMs) || bEndMs <= bStartMs) continue

            const bStartBizH = toBusinessDecimalHour(bStartMs)
            let bEndBizH = toBusinessDecimalHour(bEndMs)
            if (bEndBizH < bStartBizH) bEndBizH += 24

            if (b.type === 'meal_30' && worksDuringRush) {
                mealsTotal++
                if (rushStartHour !== null && rushEndHour !== null) {
                    const overlapsRush = bStartBizH < rushEndHour && bEndBizH > rushStartHour
                    if (overlapsRush) {
                        mealsCrossingRush++
                        mealCrossesRushOnShift = true
                    } else if (bEndBizH <= rushStartHour + 0.05) {
                        mealsBeforeRush++
                    }
                }
            }

            if (isViewingToday) {
                if (currentTimeMs >= bStartMs && currentTimeMs < bEndMs) {
                    const totalMin = Math.max(1, (bEndMs - bStartMs) / 60_000)
                    const remainingMin = Math.max(1, Math.ceil((bEndMs - currentTimeMs) / 60_000))
                    const elapsedPct = Math.max(5, Math.min(98, Math.round(((currentTimeMs - bStartMs) / (totalMin * 60_000)) * 100)))
                    activeBreaksNow.push({
                        shiftId: s.id,
                        employeeId: String(s.employee_id),
                        employeeName: fullName,
                        shortName: makeShortName(fullName),
                        roleLabel: roleTitle,
                        type: b.type === 'meal_30' ? 'meal_30' : 'rest_10',
                        startIso: b.start_time,
                        endIso: b.end_time,
                        remainingMin,
                        elapsedPct,
                    })
                } else if (bStartMs > currentTimeMs) {
                    const minutesUntil = Math.round((bStartMs - currentTimeMs) / 60_000)
                    if (minutesUntil <= 180) {
                        upcomingBreaks.push({
                            shiftId: s.id,
                            employeeId: String(s.employee_id),
                            employeeName: fullName,
                            shortName: makeShortName(fullName),
                            roleLabel: roleTitle,
                            group,
                            type: b.type === 'meal_30' ? 'meal_30' : 'rest_10',
                            startIso: b.start_time,
                            minutesUntil,
                        })
                    }
                }
            } else {
                // En día futuro/pasado mostrar las primeras comidas/breaks programados del turno
                upcomingBreaks.push({
                    shiftId: s.id,
                    employeeId: String(s.employee_id),
                    employeeName: fullName,
                    shortName: makeShortName(fullName),
                    roleLabel: roleTitle,
                    group,
                    type: b.type === 'meal_30' ? 'meal_30' : 'rest_10',
                    startIso: b.start_time,
                    minutesUntil: Math.round(bStartBizH * 60),
                })
            }
        }

        if (worksDuringRush && mealCrossesRushOnShift) {
            if (group === 'cashiers') cashiersBusyInRush++
            else if (group === 'kitchen') cooksBusyInRush++
            else leadersBusyInRush++
        }
    }

    activeBreaksNow.sort((a, b) => a.remainingMin - b.remainingMin)
    upcomingBreaks.sort((a, b) => new Date(a.startIso).getTime() - new Date(b.startIso).getTime())

    const ca5thPct = ca5thTotal > 0 ? Math.round((ca5thCompliant / ca5thTotal) * 100) : 100

    return {
        rushState,
        minutesUntilRush,
        minutesLeftInRush,
        rushProgressPct,
        rushStartHour,
        rushEndHour,
        rushRangeLabel,
        rushAvgSales,
        rushAvgTickets,
        hasRealForecast,
        mealsTotal,
        mealsBeforeRush,
        mealsCrossingRush,
        activeBreaksNow,
        upcomingBreaks: upcomingBreaks.slice(0, 4),
        cashiersTotal,
        cashiersFreeInRush: Math.max(0, cashiersTotal - cashiersBusyInRush),
        cooksTotal,
        cooksFreeInRush: Math.max(0, cooksTotal - cooksBusyInRush),
        leadersTotal,
        leadersFreeInRush: Math.max(0, leadersTotal - leadersBusyInRush),
        ca5thTotal,
        ca5thCompliant,
        ca5thPct,
    }
}
