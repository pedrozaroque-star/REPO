/**
 * @module lib/horarios-logic
 * @description Motor puro de reglas de negocio, fechas (America/Los_Angeles), presets, semáforos AM/PM
 * y utilidades de validación compartidas entre `/horarios`, `sync-planner-to-schedules`, `sync-ronos-absences`
 * y las suites de simulación automatizada.
 *
 * @businessRules
 * 1. Día laboral Tacos Gavilan: 06:00 AM a 05:59 AM del día siguiente (`America/Los_Angeles`).
 * 2. Bloques operativos de cobertura: AM = 06:00–17:00 (`[360, 1020)`) y PM = 17:00–05:59 día siguiente (`[1020, 1800)`).
 * 3. Regla de 4 horas mínimas: un turno cubre un bloque si intersecta al menos 240 minutos de dicho bloque.
 * 4. Ausencias oficiales (`Enfermedad`, `Vacaciones`, `Permiso`, `PTO`, `Licencia`) NUNCA cubren bloques operativos (`coversBlock = false`).
 * 5. Comodín finito del supervisor: NUNCA se consume en tiendas vacías (`empty`) o días solo con `Descanso`.
 * 6. Detección por límites de palabra para descansos (`\boff\b`, `\bdescanso\b`) para evitar falsos positivos en `"Coffee"`, `"Office"`, `"Official"`.
 * 7. Resolución de presets por `shift_label` primero y luego por `HH:mm` (elimina la colisión `Mañana` vs `Visita Sup.`).
 *
 * @dataFlow
 * - Librería pura sin dependencias de navegador ni servidor (compatible con Client Components, API Routes y `npx tsx`).
 *
 * @notes
 * - Creada durante la auditoría integral de `/horarios` (2026-12-29) para centralizar y garantizar paridad 100% entre UI, API y pruebas.
 */

export type ShiftSource = 'planner' | 'ronos' | 'manual' | 'replicated' | null | undefined

export type AbsenceType = 'sick' | 'vacation' | 'permission'

export interface HorariosShiftRecord {
  id?: string
  user_id: number | string
  store_id: number | string
  date: string
  shift_label?: string | null
  start_time?: string | null
  end_time?: string | null
  role?: string | null
  source?: ShiftSource
  source_updated_at?: string | null
  created_at?: string | null
  updated_at?: string | null
}

export interface HorariosPreset {
  id:
    | 'apertura'
    | 'am'
    | 'inter'
    | 'pm'
    | 'cierre'
    | 'cierre_fds'
    | 'visita'
    | 'enfermedad'
    | 'vacaciones'
    | 'permiso'
  /** Valor persistido en DB (`schedules.shift_label`). NO traducir al guardar. */
  label: string
  /** Clave i18n para mostrar al usuario vía `t(...)`. */
  labelKey: string
  start: string
  end: string
  isAbsence?: boolean
  absenceType?: AbsenceType
  badgeClass: string
}

export const HORARIOS_TZ = 'America/Los_Angeles'
export const BUSINESS_DAY_START_MIN = 6 * 60 // 06:00 AM
export const PM_BLOCK_START_MIN = 17 * 60 // 05:00 PM
export const BUSINESS_DAY_END_MIN = 30 * 60 // 06:00 AM siguiente día (half-open [1020, 1800) = 17:00:00–05:59:59)
export const MIN_BLOCK_COVERAGE_MINUTES = 240 // 4 horas mínimas

export const HORARIOS_PRESETS: HorariosPreset[] = [
  {
    id: 'apertura',
    label: 'Apertura',
    labelKey: 'schedule.opening',
    start: '08:00',
    end: '16:00',
    badgeClass:
      'bg-amber-100 text-amber-900 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-800',
  },
  {
    id: 'am',
    label: 'Mañana',
    labelKey: 'schedule.preset_am',
    start: '09:00',
    end: '17:00',
    badgeClass:
      'bg-emerald-100 text-emerald-900 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-200 dark:border-emerald-800',
  },
  {
    id: 'inter',
    label: 'Intermedio',
    labelKey: 'schedule.preset_mid',
    start: '14:00',
    end: '22:00',
    badgeClass:
      'bg-blue-100 text-blue-900 border border-blue-200 dark:bg-blue-950/60 dark:text-blue-200 dark:border-blue-800',
  },
  {
    id: 'pm',
    label: 'Tarde/Noche',
    labelKey: 'schedule.preset_pm',
    start: '17:00',
    end: '01:00',
    badgeClass:
      'bg-indigo-100 text-indigo-900 border border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-200 dark:border-indigo-800',
  },
  {
    id: 'cierre',
    label: 'Cierre',
    labelKey: 'schedule.closing',
    start: '17:00',
    end: '02:00',
    badgeClass:
      'bg-purple-100 text-purple-900 border border-purple-200 dark:bg-purple-950/60 dark:text-purple-200 dark:border-purple-800',
  },
  {
    id: 'cierre_fds',
    label: 'Cierre FDS',
    labelKey: 'schedule.preset_closing_wknd',
    start: '17:00',
    end: '04:00',
    badgeClass:
      'bg-fuchsia-100 text-fuchsia-900 border border-fuchsia-200 dark:bg-fuchsia-950/60 dark:text-fuchsia-200 dark:border-fuchsia-800',
  },
  {
    id: 'visita',
    label: 'Visita Sup.',
    labelKey: 'schedule.visit',
    start: '09:00',
    end: '17:00',
    badgeClass:
      'bg-cyan-50 text-cyan-800 border-2 border-dashed border-cyan-300 dark:bg-cyan-950/50 dark:text-cyan-200 dark:border-cyan-700',
  },
  {
    id: 'enfermedad',
    label: 'Enfermedad',
    labelKey: 'schedule.sick',
    start: '00:00',
    end: '00:00',
    isAbsence: true,
    absenceType: 'sick',
    badgeClass:
      'bg-rose-100 text-rose-800 border border-rose-300 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-800',
  },
  {
    id: 'vacaciones',
    label: 'Vacaciones',
    labelKey: 'schedule.vacation',
    start: '00:00',
    end: '00:00',
    isAbsence: true,
    absenceType: 'vacation',
    badgeClass:
      'bg-sky-100 text-sky-800 border border-sky-300 dark:bg-sky-950/60 dark:text-sky-200 dark:border-sky-800',
  },
  {
    id: 'permiso',
    label: 'Permiso',
    labelKey: 'schedule.permission',
    start: '00:00',
    end: '00:00',
    isAbsence: true,
    absenceType: 'permission',
    badgeClass:
      'bg-violet-100 text-violet-800 border border-violet-300 dark:bg-violet-950/60 dark:text-violet-200 dark:border-violet-800',
  },
]

export const ABSENCE_DB_LABELS = new Set(['Enfermedad', 'Vacaciones', 'Permiso'])

export const REGULAR_PRESETS = HORARIOS_PRESETS.filter(p => !p.isAbsence)
export const ABSENCE_PRESETS = HORARIOS_PRESETS.filter(p => p.isAbsence)

export function normalizeLabel(raw: string | null | undefined): string {
  return (raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
}

export function isValidDateISO(dateStr: string | null | undefined): boolean {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false
  const [y, m, d] = dateStr.split('-').map(Number)
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/** Convierte un Date instantáneo a YYYY-MM-DD en `America/Los_Angeles`. */
export function formatDateISOInLA(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: HORARIOS_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date)
}

/** Retorna la hora actual (0–23) en `America/Los_Angeles`. */
export function getHourInLA(date: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: HORARIOS_TZ,
    hour: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const h = Number(parts.find(p => p.type === 'hour')?.value ?? '0')
  return h === 24 ? 0 : h
}

/**
 * Fecha laboral vigente en Tacos Gavilan (`America/Los_Angeles`), respetando el corte de las 6:00 AM:
 * entre 00:00 y 05:59 AM PT seguimos en el día laboral anterior.
 */
export function getBusinessTodayISO(now: Date = new Date()): string {
  const laDate = formatDateISOInLA(now)
  const laHour = getHourInLA(now)
  if (laHour < 6) {
    return addDaysISO(laDate, -1)
  }
  return laDate
}

/** Suma o resta días a una cadena `YYYY-MM-DD` pura (100% inmune a DST y TZ local). */
export function addDaysISO(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  const yy = dt.getUTCFullYear()
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dt.getUTCDate()).padStart(2, '0')
  return `${yy}-${mm}-${dd}`
}

/** Retorna la diferencia `end - start` en días calendario enteros (inmune a DST). */
export function diffDaysISO(startDate: string, endDate: string): number {
  const [y1, m1, d1] = startDate.split('-').map(Number)
  const [y2, m2, d2] = endDate.split('-').map(Number)
  const ms1 = Date.UTC(y1, m1 - 1, d1)
  const ms2 = Date.UTC(y2, m2 - 1, d2)
  return Math.round((ms2 - ms1) / 86_400_000)
}

/** Retorna el lunes `YYYY-MM-DD` correspondiente a cualquier fecha `YYYY-MM-DD`. */
export function getMondayISO(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  const dow = dt.getUTCDay() // 0=Dom..6=Sab
  const delta = dow === 0 ? -6 : 1 - dow
  return addDaysISO(dateStr, delta)
}

/** Convierte una cadena `YYYY-MM-DD` a Date al mediodía local (seguro para `date-fns format()`). */
export function isoToLocalNoonDate(dateStr: string): Date {
  if (!isValidDateISO(dateStr)) return new Date(NaN)
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(y, m - 1, d, 12, 0, 0, 0)
}

/** Divide un rango `startDate..endDate` en tramos semanales (máximo hasta el domingo de cada semana). */
export function splitRangeIntoWeeks(startDate: string, endDate: string): Array<{ start: string; end: string }> {
  if (!isValidDateISO(startDate) || !isValidDateISO(endDate) || startDate > endDate) return []
  const weeks: Array<{ start: string; end: string }> = []
  let cursor = startDate
  while (cursor <= endDate) {
    const monday = getMondayISO(cursor)
    const sunday = addDaysISO(monday, 6)
    const chunkEnd = sunday < endDate ? sunday : endDate
    weeks.push({ start: cursor, end: chunkEnd })
    cursor = addDaysISO(chunkEnd, 1)
  }
  return weeks
}

/** Normaliza una cadena de tiempo `'HH:mm:ss'` / `'HH:mm'` / `'H:mm'` a `'HH:mm'` o `''` si es inválida. */
export function normalizeHHMM(timeStr: string | null | undefined): string {
  if (!timeStr) return ''
  const trimmed = String(timeStr).trim()
  const match = trimmed.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/)
  if (!match) return ''
  const h = Number(match[1])
  const m = Number(match[2])
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 24 || m < 0 || m > 59) return ''
  if (h === 24 && m > 0) return ''
  const normH = h === 24 ? 0 : h
  return `${String(normH).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/** Convierte `'HH:mm'`/`'HH:mm:ss'` a minutos `[0..1439]`, o `null` si no es válida. */
export function parseTimeToMinutes(timeStr: string | null | undefined): number | null {
  const norm = normalizeHHMM(timeStr)
  if (!norm) return null
  const [h, m] = norm.split(':').map(Number)
  return h * 60 + m
}

/** Formatea `'HH:mm'`/`'HH:mm:ss'` a reloj de 12h (`'9 AM'`, `'5:30 PM'`, `'12 AM'`). Seguro ante `NaN`/`null`. */
export function formatTime12h(timeStr: string | null | undefined): string {
  const norm = normalizeHHMM(timeStr)
  if (!norm) return ''
  const [hStr, mStr] = norm.split(':')
  const hours = Number(hStr)
  const ampm = hours >= 12 ? 'PM' : 'AM'
  const hours12 = hours % 12 || 12
  return mStr === '00' ? `${hours12} ${ampm}` : `${hours12}:${mStr} ${ampm}`
}

/** Calcula la duración en minutos entre entrada y salida (soporta cruce de medianoche; `start === end` => 0). */
export function calculateShiftDurationMinutes(startStr: string | null | undefined, endStr: string | null | undefined): number {
  const s = parseTimeToMinutes(startStr)
  const e = parseTimeToMinutes(endStr)
  if (s === null || e === null || s === e) return 0
  return e < s ? e + 24 * 60 - s : e - s
}

/** Indica si el turno cruza la medianoche (ej. `17:00` → `02:00`). */
export function crossesMidnight(startStr: string | null | undefined, endStr: string | null | undefined): boolean {
  const s = parseTimeToMinutes(startStr)
  const e = parseTimeToMinutes(endStr)
  if (s === null || e === null || s === e) return false
  return e < s
}

/** Detecta el tipo de ausencia oficial (`sick` | `vacation` | `permission`) de un turno. */
export function getAbsenceType(shift: Pick<HorariosShiftRecord, 'shift_label'> | null | undefined): AbsenceType | null {
  if (!shift) return null
  const label = normalizeLabel(shift.shift_label)
  if (!label) return null
  if (label.includes('enferm') || label.includes('sick')) return 'sick'
  if (label.includes('vacac') || label.includes('vacat') || /\bpto\b/.test(label)) return 'vacation'
  if (
    label.includes('permis') ||
    label.includes('permission') ||
    /\bleave\b/.test(label) ||
    label.includes('unpaid') ||
    label.includes('ausenc') ||
    label.includes('absence') ||
    label.includes('licencia') ||
    label.includes('bereave')
  ) {
    return 'permission'
  }
  return null
}

/** Detecta si una etiqueta representa un día libre/descanso (NO cubre turno y NO es alerta de ausencia). */
export function isDayOffLabel(labelRaw: string | null | undefined): boolean {
  const label = normalizeLabel(labelRaw)
  if (!label) return false
  return /\b(off|descanso|dia\s+libre|day\s+off)\b/.test(label)
}

/**
 * Evalúa si un turno intersecta al menos `MIN_BLOCK_COVERAGE_MINUTES` (240 min = 4 h) del bloque AM/PM.
 * - Bloque AM: `06:00–17:00` (`[360, 1020)`)
 * - Bloque PM: `17:00–05:59` día siguiente (`[1020, 1800)`)
 * - Turnos puramente de madrugada (ej. `00:00–04:00`, `01:00–05:00`) se posicionan en el cierre PM (`+24h`), NO en AM.
 */
export function coversBlock(
  shift: Pick<HorariosShiftRecord, 'shift_label' | 'start_time' | 'end_time'> | null | undefined,
  blockStartHour: number,
  blockEndHour: number
): boolean {
  if (!shift) return false
  if (getAbsenceType(shift) !== null) return false
  if (isDayOffLabel(shift.shift_label)) return false

  const rawStart = parseTimeToMinutes(shift.start_time)
  const rawEnd = parseTimeToMinutes(shift.end_time)
  if (rawStart === null || rawEnd === null || rawStart === rawEnd) return false

  let startMin = rawStart
  let endMin = rawEnd
  if (endMin < startMin) {
    endMin += 24 * 60
  } else if (startMin < BUSINESS_DAY_START_MIN && endMin <= BUSINESS_DAY_START_MIN) {
    // Turno de madrugada perteneciente al cierre PM (00:00–05:59)
    startMin += 24 * 60
    endMin += 24 * 60
  }

  const blockStart = blockStartHour * 60
  const blockEnd = blockEndHour * 60

  const overlapStart = Math.max(startMin, blockStart)
  const overlapEnd = Math.min(endMin, blockEnd)
  const overlap = Math.max(0, overlapEnd - overlapStart)
  return overlap >= MIN_BLOCK_COVERAGE_MINUTES
}

export function coversAMBlock(shift: Pick<HorariosShiftRecord, 'shift_label' | 'start_time' | 'end_time'> | null | undefined): boolean {
  return coversBlock(shift, 6, 17)
}

export function coversPMBlock(shift: Pick<HorariosShiftRecord, 'shift_label' | 'start_time' | 'end_time'> | null | undefined): boolean {
  return coversBlock(shift, 17, 30)
}

/** Retorna si el turno es operativo real (tiene horas válidas > 0 y no es ausencia ni descanso). */
export function isValidOperationalShift(shift: Pick<HorariosShiftRecord, 'shift_label' | 'start_time' | 'end_time'> | null | undefined): boolean {
  if (!shift) return false
  if (getAbsenceType(shift) !== null) return false
  if (isDayOffLabel(shift.shift_label)) return false
  return calculateShiftDurationMinutes(shift.start_time, shift.end_time) > 0
}

/** Busca el preset que mejor coincide: primero por `shift_label`, luego por `HH:mm` excluyendo ausencias y `Visita Sup.`. */
export function matchPresetByShift(
  shift: Pick<HorariosShiftRecord, 'shift_label' | 'start_time' | 'end_time'> | null | undefined
): HorariosPreset | null {
  if (!shift) return null

  const absType = getAbsenceType(shift)
  if (absType) {
    return ABSENCE_PRESETS.find(p => p.absenceType === absType) || null
  }

  const normLbl = normalizeLabel(shift.shift_label)
  if (normLbl) {
    const byLabel = REGULAR_PRESETS.find(p => normalizeLabel(p.label) === normLbl)
    if (byLabel) return byLabel
  }

  const s = normalizeHHMM(shift.start_time)
  const e = normalizeHHMM(shift.end_time)
  if (!s || !e) return null

  // Excluir 'visita' del match solo por horas para evitar colisión con 'am' (09:00–17:00)
  return REGULAR_PRESETS.find(p => p.id !== 'visita' && p.start === s && p.end === e) || null
}

/** Traduce un `shift_label` almacenado en DB a su etiqueta localizada vía `t(...)`. */
export function getShiftDisplayLabel(
  labelRaw: string | null | undefined,
  t: (key: string) => string
): string {
  const norm = normalizeLabel(labelRaw)
  if (!norm) return t('schedule.custom_label')
  if (norm === 'doble turno' || norm === 'double shift') return t('schedule.double_shift')
  if (norm === 'custom' || norm === 'personalizado') return t('schedule.custom_label')
  if (isDayOffLabel(labelRaw)) return t('schedule.off')
  const preset = HORARIOS_PRESETS.find(p => normalizeLabel(p.label) === norm)
  if (preset) return t(preset.labelKey)
  const abs = getAbsenceType({ shift_label: labelRaw })
  if (abs === 'sick') return t('schedule.sick')
  if (abs === 'vacation') return t('schedule.vacation')
  if (abs === 'permission') return t('schedule.permission')
  return labelRaw || t('schedule.custom_label')
}

/** Mapea roles de `public.users` a claves de traducción para no mostrar texto crudo de DB. */
export function getRoleLabelKey(roleRaw: string | null | undefined): string {
  const r = normalizeLabel(roleRaw)
  if (r === 'supervisor' || r === 'regional_manager') return 'schedule.role_supervisor'
  if (r.includes('asist') || r.includes('assist') || r.includes('asst')) return 'schedule.role_assistant'
  if (r.includes('manager') || r.includes('gerente')) return 'schedule.role_manager'
  if (r.includes('admin')) return 'schedule.role_admin'
  return 'schedule.role_staff'
}

/** Prioridad para ordenar colaboradores dentro de una tienda (Manager → Asistente → Supervisor → Otros). */
export function getRoleSortPriority(roleRaw: string | null | undefined): number {
  const r = normalizeLabel(roleRaw)
  if (r.includes('asist') || r.includes('assist') || r.includes('asst')) return 2
  if (r.includes('manager') || r.includes('gerente')) return 1
  if (r === 'supervisor' || r === 'regional_manager') return 3
  return 4
}

export interface DailyCoverageStatus {
  status: 'ok' | 'ok-sup' | 'bad' | 'empty'
  labelKey: string
  missingAM: boolean
  missingPM: boolean
  hasAbsence: boolean
  usedSupAM: boolean
  usedSupPM: boolean
}

/**
 * Calcula el semáforo diario AM/PM de una tienda respetando el comodín finito del supervisor.
 * Nunca consume el comodín del supervisor cuando la tienda está vacía (`empty`).
 */
export function calculateDailyStatus(
  storeShifts: HorariosShiftRecord[],
  supShift: HorariosShiftRecord | null | undefined,
  supAvailable: { am: boolean; pm: boolean }
): DailyCoverageStatus {
  const validShifts = storeShifts.filter(isValidOperationalShift)
  const absenceShifts = storeShifts.filter(s => getAbsenceType(s) !== null)

  // Tienda sin turnos válidos y sin ausencias => vacía (NO consume comodín de supervisor)
  if (validShifts.length === 0 && absenceShifts.length === 0) {
    return {
      status: 'empty',
      labelKey: 'schedule.pending',
      missingAM: true,
      missingPM: true,
      hasAbsence: false,
      usedSupAM: false,
      usedSupPM: false,
    }
  }

  let coveredAM = validShifts.some(coversAMBlock)
  let coveredPM = validShifts.some(coversPMBlock)
  let usedSupAM = false
  let usedSupPM = false

  if (supShift && isValidOperationalShift(supShift)) {
    if (!coveredAM && supAvailable.am && coversAMBlock(supShift)) {
      coveredAM = true
      usedSupAM = true
    }
    if (!coveredPM && supAvailable.pm && coversPMBlock(supShift)) {
      coveredPM = true
      usedSupPM = true
    }
  }

  const hasAbsence = absenceShifts.length > 0

  if (coveredAM && coveredPM) {
    return {
      status: usedSupAM || usedSupPM ? 'ok-sup' : 'ok',
      labelKey: usedSupAM || usedSupPM ? 'schedule.covered_by_sup_short' : 'schedule.covered',
      missingAM: false,
      missingPM: false,
      hasAbsence,
      usedSupAM,
      usedSupPM,
    }
  }

  const labelKey =
    !coveredAM && !coveredPM
      ? 'schedule.missing'
      : !coveredAM
        ? 'schedule.missing_am'
        : 'schedule.missing_pm'

  return {
    status: 'bad',
    labelKey,
    missingAM: !coveredAM,
    missingPM: !coveredPM,
    hasAbsence,
    usedSupAM,
    usedSupPM,
  }
}

/** Metadatos visuales para mostrar el origen REAL de un turno en UI (sin falsos badges RONOS). */
export function getShiftSourceBadge(source: ShiftSource): {
  key: 'planner' | 'ronos' | 'replicated' | 'manual'
  labelKey: string
  shortText: string
} | null {
  if (source === 'planner') {
    return { key: 'planner', labelKey: 'schedule.source_planner', shortText: 'Plan' }
  }
  if (source === 'ronos') {
    return { key: 'ronos', labelKey: 'schedule.source_ronos', shortText: 'RONOS' }
  }
  if (source === 'replicated') {
    return { key: 'replicated', labelKey: 'schedule.source_replicated', shortText: 'Copia' }
  }
  if (source === 'manual') {
    return { key: 'manual', labelKey: 'schedule.source_manual', shortText: 'Manual' }
  }
  return null
}

/** Verifica si un rol corresponde a liderazgo de sucursal sincronizable con `/planificador`. */
export function isStoreLeadershipRole(roleRaw: string | null | undefined): boolean {
  const r = normalizeLabel(roleRaw)
  if (!r) return false
  if (r.includes('supervisor') || r.includes('admin') || r.includes('planificador')) return false
  return ['manager', 'gerente', 'general_manager', 'asistente', 'assistant', 'assistant_manager', 'asst'].some(k =>
    r.includes(k)
  )
}
