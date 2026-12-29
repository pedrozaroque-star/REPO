/**
 * @module lib/store-hours-schedule
 * @description Evaluador puro e isomórfico (cliente y servidor) de horario abierto/cerrado y ciclo automático de
 *   sueño/despertar de pantalla por sucursal para Tacos Gavilan (Tableta de Bodega `/inventory/preparador/bodega`).
 *
 * @businessRules
 * - Cada una de las 15 sucursales tiene horarios semanales propios por día de la semana (`stores.weekly_hours`),
 *   incluyendo cierres después de medianoche (`00:00`, `01:00`, `02:00`, `03:00`, `04:00`).
 * - Precedencia oficial de horario para cualquier fecha en zona horaria `America/Los_Angeles`:
 *   1. Override específico de la sucursal en `public.phone_special_hours` (`store_id = storeId`).
 *   2. Override global en `public.phone_special_hours` (`store_id IS NULL`).
 *   3. Regla perpetua oficial de los 7 días festivos en `lib/holidays.ts` (`getOfficialStoreHolidaySchedule`):
 *      Año Nuevo (`11:00 AM`), Viernes Santo (`CLOSED`), Thanksgiving (`4:00 PM`), Black Friday (`11:00 AM`),
 *      Nochebuena (`4:00 PM`), Navidad (`CLOSED`) y Fin de Año (`4:00 PM`).
 *   4. Horario semanal regular `stores.weekly_hours[day]` (con respaldo en `opening_time` / `closing_time`).
 * - Durante madrugada (`00:00–05:59 AM PT`), si el turno de ayer cerraba entre `00:01` y `05:59` (`closeMin > 0`),
 *   la sucursal permanece abierta hasta el minuto exacto de cierre y luego entra en modo descanso sin derrame erróneo.
 *
 * @dataFlow
 * - `stores.weekly_hours` + `phone_special_hours` + `lib/holidays.ts` -> `evaluateStoreSleepWakeStatus()`
 *   -> control de `useWakeLock(!shouldSleep)` y overlay de descanso OLED en Bodega.
 *
 * @notes
 * - Cero dependencias de servidor (no importa Supabase ni APIs de Node) para ejecutarse de forma segura en el navegador
 *   y en simulaciones deterministas con `tsx`.
 * - [2026-12-29] Agregado `preOpenWakeMinutes` opcional (default `0`, tope `180`) en `evaluateStoreSleepWakeStatus()`
 *   para que Cocina Trasera (`/inventory/preparador/bodega`) despierte 45 min antes de abrir y dispare `MORNING_OPEN`
 *   sin afectar kioskos ni pantallas frontales (`isOpenNow` permanece `false` hasta la hora exacta de apertura).
 */

import { getOfficialStoreHolidaySchedule } from '@/lib/holidays'

export interface StoreWeeklySlot {
  open: string
  close: string
}

export interface SpecialHourOverrideRow {
  store_id: number | null
  event_date: string
  holiday_name: string | null
  is_closed: boolean
  open_time: string | null
  close_time: string | null
}

export interface StoreSleepWakeEvaluation {
  isOpenNow: boolean
  shouldSleep: boolean
  isPreOpenWakeWindow?: boolean
  activeScheduleDate: string
  isAfterMidnightSpillover: boolean
  todayOpen: string
  todayClose: string
  todayOpenFormattedEs: string
  todayCloseFormattedEs: string
  todayOpenFormattedEn: string
  todayCloseFormattedEn: string
  isHoliday: boolean
  isClosedAllDayHoliday: boolean
  holidayNameEs: string | null
  holidayNameEn: string | null
  nextOpenDate: string | null
  nextOpenTime: string | null
  nextOpenDayEs: string | null
  nextOpenDayEn: string | null
  nextOpenFormattedEs: string | null
  nextOpenFormattedEn: string | null
}

const DAY_NAMES_ES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado']
const DAY_NAMES_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const DAY_KEY_ALIASES: Record<string, number> = {
  '0': 0,
  sun: 0,
  sunday: 0,
  dom: 0,
  domingo: 0,
  '1': 1,
  mon: 1,
  monday: 1,
  lun: 1,
  lunes: 1,
  '2': 2,
  tue: 2,
  tues: 2,
  tuesday: 2,
  mar: 2,
  martes: 2,
  '3': 3,
  wed: 3,
  wednesday: 3,
  mie: 3,
  miercoles: 3,
  '4': 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  jue: 4,
  jueves: 4,
  '5': 5,
  fri: 5,
  friday: 5,
  vie: 5,
  viernes: 5,
  '6': 6,
  sat: 6,
  saturday: 6,
  sab: 6,
  sabado: 6,
}

function resolveDayIndex(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 6) {
    return raw
  }
  const normalized = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
  return Object.prototype.hasOwnProperty.call(DAY_KEY_ALIASES, normalized) ? DAY_KEY_ALIASES[normalized] : null
}

function isClosedToken(raw: unknown): boolean {
  const s = String(raw || '').trim().toLowerCase()
  return s === 'closed' || s === 'cerrado' || s === 'cerrada' || s === 'off'
}

export function normalizeHhMmTime(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const match = raw.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*(am|pm))?$/i)
  if (!match) return null
  let h = Number(match[1])
  const m = Number(match[2])
  const mer = match[3] ? match[3].toLowerCase() : null
  if (!Number.isFinite(h) || !Number.isFinite(m) || m < 0 || m > 59) return null
  if (mer) {
    if (h < 1 || h > 12) return null
    if (mer === 'am') h = h === 12 ? 0 : h
    else h = h === 12 ? 12 : h + 12
  } else if (h < 0 || h > 24 || (h === 24 && m > 0)) {
    return null
  }
  if (h === 24 && m === 0) h = 0
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

export function parseHhMmToMinutes(hhmm: string): number {
  const norm = normalizeHhMmTime(hhmm)
  if (!norm) return 0
  const [h, m] = norm.split(':').map(Number)
  return h * 60 + m
}

export function formatHhMm12h(hhmm: string, lang: 'es' | 'en'): string {
  if (isClosedToken(hhmm)) return lang === 'es' ? 'Cerrado' : 'Closed'
  const norm = normalizeHhMmTime(hhmm)
  if (!norm) return hhmm
  const [h, m] = norm.split(':').map(Number)
  const suffix = h >= 12 ? 'PM' : 'AM'
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`
}

export function normalizeStoreWeeklyHours(raw: unknown): Record<string, StoreWeeklySlot> {
  let source: unknown = raw
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source)
    } catch {
      return {}
    }
  }
  const toSlot = (entry: any): StoreWeeklySlot | null => {
    if (!entry || typeof entry !== 'object') return null
    if (entry.is_closed === true || isClosedToken(entry.open) || isClosedToken(entry.close)) {
      return { open: 'CLOSED', close: 'CLOSED' }
    }
    const openStr = normalizeHhMmTime(typeof entry.open === 'string' ? entry.open : null)
    const closeStr = normalizeHhMmTime(typeof entry.close === 'string' ? entry.close : null)
    if (openStr && closeStr) return { open: openStr, close: closeStr }
    return null
  }

  const out: Record<string, StoreWeeklySlot> = {}
  if (Array.isArray(source)) {
    for (const row of source) {
      const day = resolveDayIndex(row?.day)
      const slot = toSlot(row)
      if (day !== null && slot) out[String(day)] = slot
    }
    return out
  }
  if (source && typeof source === 'object') {
    for (const [k, v] of Object.entries(source as Record<string, any>)) {
      const day = resolveDayIndex(k)
      const slot = toSlot(v)
      if (day !== null && slot) out[String(day)] = slot
    }
  }
  return out
}

function splitBilingualHolidayName(rawName: string | null | undefined, dateStr: string): { es: string | null; en: string | null } {
  const official = getOfficialStoreHolidaySchedule(dateStr)
  if (official && (!rawName || rawName === official.holiday_name)) {
    return { es: official.holiday_name_es, en: official.holiday_name_en }
  }
  if (!rawName) return { es: null, en: null }
  const parts = String(rawName)
    .split(/\s+\/\s+/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length >= 2) {
    return { es: parts[0], en: parts[1] }
  }
  const clean = String(rawName).trim()
  return { es: clean || null, en: clean || null }
}

function addUtcDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function getPacificParts(now: Date): {
  dateStr: string
  yesterdayDateStr: string
  dayOfWeek: number
  yesterdayDayOfWeek: number
  currentMinutes: number
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)

  const year = parts.find((p) => p.type === 'year')?.value || '2026'
  const month = parts.find((p) => p.type === 'month')?.value || '01'
  const day = parts.find((p) => p.type === 'day')?.value || '01'
  const rawHour = Number(parts.find((p) => p.type === 'hour')?.value || '0') % 24
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || '0')

  const dateStr = `${year}-${month}-${day}`
  const yesterdayDateStr = addUtcDays(dateStr, -1)
  const dayOfWeek = new Date(`${dateStr}T12:00:00Z`).getUTCDay()
  const yesterdayDayOfWeek = (dayOfWeek + 6) % 7

  return {
    dateStr,
    yesterdayDateStr,
    dayOfWeek,
    yesterdayDayOfWeek,
    currentMinutes: rawHour * 60 + minute,
  }
}

interface EffectiveDayResult {
  isClosedAllDay: boolean
  open: string
  close: string
  isHoliday: boolean
  holidayNameEs: string | null
  holidayNameEn: string | null
}

function resolveEffectiveDayForStore(params: {
  storeIdNum: number
  regular: StoreWeeklySlot | undefined
  fallbackOpen: string
  fallbackClose: string
  dateStr: string
  specialHours: SpecialHourOverrideRow[]
}): EffectiveDayResult {
  const { storeIdNum, dateStr, specialHours, fallbackOpen, fallbackClose } = params
  const regular = params.regular || { open: fallbackOpen, close: fallbackClose }
  const regularClosed = isClosedToken(regular.open) || isClosedToken(regular.close)
  const regOpen = regularClosed ? 'CLOSED' : normalizeHhMmTime(regular.open) || fallbackOpen
  const regClose = regularClosed ? 'CLOSED' : normalizeHhMmTime(regular.close) || fallbackClose

  const storeOverride =
    specialHours.find((s) => s.event_date === dateStr && s.store_id !== null && Number(s.store_id) === storeIdNum) ||
    null
  const globalOverride =
    !storeOverride ? specialHours.find((s) => s.event_date === dateStr && s.store_id === null) || null : null
  const sp = storeOverride || globalOverride

  if (sp) {
    const openOverride = normalizeHhMmTime(sp.open_time)
    const closeOverride = normalizeHhMmTime(sp.close_time)
    const names = splitBilingualHolidayName(sp.holiday_name, dateStr)
    const isStoreSpecific = sp.store_id !== null && Number(sp.store_id) === storeIdNum
    const canReopenRegularClosed = isStoreSpecific && Boolean(openOverride) && Boolean(closeOverride)

    if (Boolean(sp.is_closed) || (regularClosed && !canReopenRegularClosed)) {
      return {
        isClosedAllDay: true,
        open: 'CLOSED',
        close: 'CLOSED',
        isHoliday: true,
        holidayNameEs: names.es,
        holidayNameEn: names.en,
      }
    }

    const effOpen = openOverride
      ? !isStoreSpecific && !regularClosed && parseHhMmToMinutes(openOverride) < parseHhMmToMinutes(regOpen)
        ? regOpen
        : openOverride
      : regOpen
    const effClose = closeOverride || regClose
    const closedByTokens = isClosedToken(effOpen) || isClosedToken(effClose)

    return {
      isClosedAllDay: closedByTokens,
      open: closedByTokens ? 'CLOSED' : effOpen,
      close: closedByTokens ? 'CLOSED' : effClose,
      isHoliday: true,
      holidayNameEs: names.es,
      holidayNameEn: names.en,
    }
  }

  const official = getOfficialStoreHolidaySchedule(dateStr)
  if (official) {
    if (official.is_closed || regularClosed) {
      return {
        isClosedAllDay: true,
        open: 'CLOSED',
        close: 'CLOSED',
        isHoliday: true,
        holidayNameEs: official.holiday_name_es,
        holidayNameEn: official.holiday_name_en,
      }
    }
    const effOpen =
      official.open_time && parseHhMmToMinutes(official.open_time) > parseHhMmToMinutes(regOpen)
        ? official.open_time
        : regOpen
    const effClose = official.close_time || regClose
    return {
      isClosedAllDay: false,
      open: effOpen,
      close: effClose,
      isHoliday: true,
      holidayNameEs: official.holiday_name_es,
      holidayNameEn: official.holiday_name_en,
    }
  }

  return {
    isClosedAllDay: regularClosed,
    open: regOpen,
    close: regClose,
    isHoliday: false,
    holidayNameEs: null,
    holidayNameEn: null,
  }
}

/**
 * Devuelve la hora de apertura efectiva (HH:MM) del día laboral actual para calibrar la cuadrícula de Bodega.
 */
export function getStoreEffectiveOpenTimeForDate(params: {
  storeId: number | string
  weeklyHours: unknown
  openingTime?: string | null
  closingTime?: string | null
  specialHours?: SpecialHourOverrideRow[]
  dateStr: string
}): string | null {
  const storeIdNum = Number(params.storeId) || 0
  const fallbackOpen = normalizeHhMmTime(params.openingTime) || '10:00'
  const fallbackClose = normalizeHhMmTime(params.closingTime) || '00:00'
  const wh = normalizeStoreWeeklyHours(params.weeklyHours)
  const dow = new Date(`${params.dateStr}T12:00:00Z`).getUTCDay()
  const res = resolveEffectiveDayForStore({
    storeIdNum,
    regular: wh[String(dow)],
    fallbackOpen,
    fallbackClose,
    dateStr: params.dateStr,
    specialHours: params.specialHours || [],
  })
  return res.isClosedAllDay ? null : res.open
}

/**
 * Evalúa si la sucursal está abierta (pantalla despierta) o cerrada (pantalla dormida) en el instante `now`
 * en hora de California (`America/Los_Angeles`), respetando `weekly_hours`, `phone_special_hours` y los 7 festivos.
 */
export function evaluateStoreSleepWakeStatus(params: {
  storeId: number | string
  weeklyHours: unknown
  openingTime?: string | null
  closingTime?: string | null
  specialHours?: SpecialHourOverrideRow[]
  now?: Date
  preOpenWakeMinutes?: number
}): StoreSleepWakeEvaluation {
  const storeIdNum = Number(params.storeId) || 0
  const fallbackOpen = normalizeHhMmTime(params.openingTime) || '10:00'
  const fallbackClose = normalizeHhMmTime(params.closingTime) || '00:00'
  const specialHours = params.specialHours || []
  const now = params.now || new Date()
  const rawPreOpenWake = Number(params.preOpenWakeMinutes ?? 0)
  const preOpenWakeMinutes = Number.isFinite(rawPreOpenWake)
    ? Math.min(180, Math.max(0, Math.round(rawPreOpenWake)))
    : 0

  const pt = getPacificParts(now)
  const wh = normalizeStoreWeeklyHours(params.weeklyHours)

  const getForDate = (dow: number, dateStr: string) =>
    resolveEffectiveDayForStore({
      storeIdNum,
      regular: wh[String(dow)],
      fallbackOpen,
      fallbackClose,
      dateStr,
      specialHours,
    })

  const findNextOpenDay = (startOffset: number) => {
    for (let offset = startOffset; offset <= 10; offset++) {
      const dStr = addUtcDays(pt.dateStr, offset)
      const dow = (pt.dayOfWeek + offset) % 7
      const sched = getForDate(dow, dStr)
      if (!sched.isClosedAllDay) {
        return { offset, dateStr: dStr, dow, sched }
      }
    }
    return null
  }

  const formatNextDayLabel = (offset: number, dow: number) => {
    if (offset === 0) return { es: 'hoy', en: 'today' }
    if (offset === 1) return { es: `mañana ${DAY_NAMES_ES[dow]}`, en: `tomorrow (${DAY_NAMES_EN[dow]})` }
    return { es: `el ${DAY_NAMES_ES[dow]}`, en: `on ${DAY_NAMES_EN[dow]}` }
  }

  // 1. Verificar turno nocturno de AYER en madrugada (00:00 – 05:59 AM PT)
  const yesterdaySched = getForDate(pt.yesterdayDayOfWeek, pt.yesterdayDateStr)
  if (!yesterdaySched.isClosedAllDay && pt.currentMinutes < 360) {
    const yOpenMin = parseHhMmToMinutes(yesterdaySched.open)
    const yCloseMin = parseHhMmToMinutes(yesterdaySched.close)
    // Si cierra entre 00:01 y 05:59 (ej. 01:00, 02:00, 03:00, 04:00), el restaurante sigue abierto hasta yCloseMin
    if (yCloseMin > 0 && yCloseMin <= 359 && yCloseMin <= yOpenMin && pt.currentMinutes < yCloseMin) {
      return {
        isOpenNow: true,
        shouldSleep: false,
        activeScheduleDate: pt.yesterdayDateStr,
        isAfterMidnightSpillover: true,
        todayOpen: yesterdaySched.open,
        todayClose: yesterdaySched.close,
        todayOpenFormattedEs: formatHhMm12h(yesterdaySched.open, 'es'),
        todayCloseFormattedEs: formatHhMm12h(yesterdaySched.close, 'es'),
        todayOpenFormattedEn: formatHhMm12h(yesterdaySched.open, 'en'),
        todayCloseFormattedEn: formatHhMm12h(yesterdaySched.close, 'en'),
        isHoliday: yesterdaySched.isHoliday,
        isClosedAllDayHoliday: false,
        holidayNameEs: yesterdaySched.holidayNameEs,
        holidayNameEn: yesterdaySched.holidayNameEn,
        nextOpenDate: null,
        nextOpenTime: null,
        nextOpenDayEs: null,
        nextOpenDayEn: null,
        nextOpenFormattedEs: null,
        nextOpenFormattedEn: null,
      }
    }
  }

  // 2. Evaluar horario de HOY
  const todaySched = getForDate(pt.dayOfWeek, pt.dateStr)

  if (todaySched.isClosedAllDay) {
    const nextOpen = findNextOpenDay(1)
    const dayLabel = nextOpen ? formatNextDayLabel(nextOpen.offset, nextOpen.dow) : { es: null, en: null }
    return {
      isOpenNow: false,
      shouldSleep: true,
      activeScheduleDate: pt.dateStr,
      isAfterMidnightSpillover: false,
      todayOpen: 'CLOSED',
      todayClose: 'CLOSED',
      todayOpenFormattedEs: 'Cerrado',
      todayCloseFormattedEs: 'Cerrado',
      todayOpenFormattedEn: 'Closed',
      todayCloseFormattedEn: 'Closed',
      isHoliday: todaySched.isHoliday,
      isClosedAllDayHoliday: todaySched.isHoliday,
      holidayNameEs: todaySched.holidayNameEs,
      holidayNameEn: todaySched.holidayNameEn,
      nextOpenDate: nextOpen?.dateStr ?? null,
      nextOpenTime: nextOpen?.sched.open ?? null,
      nextOpenDayEs: dayLabel.es,
      nextOpenDayEn: dayLabel.en,
      nextOpenFormattedEs: nextOpen ? formatHhMm12h(nextOpen.sched.open, 'es') : null,
      nextOpenFormattedEn: nextOpen ? formatHhMm12h(nextOpen.sched.open, 'en') : null,
    }
  }

  const openMin = parseHhMmToMinutes(todaySched.open)
  const closeMin = parseHhMmToMinutes(todaySched.close)
  // Cierre pasada la medianoche (ej. 00:00, 01:00, 02:00, 03:00, 04:00) implica que hoy permanece abierto desde openMin hasta 23:59
  const closesAtOrAfterMidnight = closeMin <= openMin
  const isOpenToday = closesAtOrAfterMidnight
    ? pt.currentMinutes >= openMin
    : pt.currentMinutes >= openMin && pt.currentMinutes < closeMin

  if (isOpenToday) {
    return {
      isOpenNow: true,
      shouldSleep: false,
      activeScheduleDate: pt.dateStr,
      isAfterMidnightSpillover: false,
      todayOpen: todaySched.open,
      todayClose: todaySched.close,
      todayOpenFormattedEs: formatHhMm12h(todaySched.open, 'es'),
      todayCloseFormattedEs: formatHhMm12h(todaySched.close, 'es'),
      todayOpenFormattedEn: formatHhMm12h(todaySched.open, 'en'),
      todayCloseFormattedEn: formatHhMm12h(todaySched.close, 'en'),
      isHoliday: todaySched.isHoliday,
      isClosedAllDayHoliday: false,
      holidayNameEs: todaySched.holidayNameEs,
      holidayNameEn: todaySched.holidayNameEn,
      nextOpenDate: null,
      nextOpenTime: null,
      nextOpenDayEs: null,
      nextOpenDayEn: null,
      nextOpenFormattedEs: null,
      nextOpenFormattedEn: null,
    }
  }

  // Cerrado antes de abrir hoy vs. cerrado después de cerrar hoy (ej. Azusa 11:00 PM o festivo cierre temprano 4:00 PM)
  const isBeforeOpen = pt.currentMinutes < openMin
  const isPreOpenWakeWindow =
    isBeforeOpen && preOpenWakeMinutes > 0 && pt.currentMinutes >= Math.max(0, openMin - preOpenWakeMinutes)
  const nextOpen = isBeforeOpen
    ? { offset: 0, dateStr: pt.dateStr, dow: pt.dayOfWeek, sched: todaySched }
    : findNextOpenDay(1)
  const dayLabel = nextOpen ? formatNextDayLabel(nextOpen.offset, nextOpen.dow) : { es: null, en: null }

  return {
    isOpenNow: false,
    shouldSleep: !isPreOpenWakeWindow,
    isPreOpenWakeWindow,
    activeScheduleDate: pt.dateStr,
    isAfterMidnightSpillover: false,
    todayOpen: todaySched.open,
    todayClose: todaySched.close,
    todayOpenFormattedEs: formatHhMm12h(todaySched.open, 'es'),
    todayCloseFormattedEs: formatHhMm12h(todaySched.close, 'es'),
    todayOpenFormattedEn: formatHhMm12h(todaySched.open, 'en'),
    todayCloseFormattedEn: formatHhMm12h(todaySched.close, 'en'),
    isHoliday: todaySched.isHoliday,
    isClosedAllDayHoliday: false,
    holidayNameEs: todaySched.holidayNameEs,
    holidayNameEn: todaySched.holidayNameEn,
    nextOpenDate: nextOpen?.dateStr ?? null,
    nextOpenTime: nextOpen?.sched.open ?? null,
    nextOpenDayEs: dayLabel.es,
    nextOpenDayEn: dayLabel.en,
    nextOpenFormattedEs: nextOpen ? formatHhMm12h(nextOpen.sched.open, 'es') : null,
    nextOpenFormattedEn: nextOpen ? formatHhMm12h(nextOpen.sched.open, 'en') : null,
  }
}
