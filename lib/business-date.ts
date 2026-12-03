/**
 * @module business-date
 * @description Utilidades para el manejo de fechas de negocio en Tacos Gavilan bajo zona horaria America/Los_Angeles y regla laboral de 6 AM.
 * @businessRules
 * - La zona horaria operativa es estrictamente 'America/Los_Angeles' (Pacific Time).
 * - El día laboral inicia a las 6:00 AM y finaliza a las 5:59 AM del día calendario siguiente.
 * - El turno PM comprende desde las 5:00 PM (17:00) hasta las 5:59 AM del siguiente día.
 * - El turno AM (Apertura) comprende desde las 6:00 AM hasta las 4:59 PM (16:59).
 * @notes
 * - [2026-12-03] Actualizado a `Intl.DateTimeFormat.formatToParts` (100% inmune a transiciones DST,
 *   zona horaria local del servidor, Safari y espacios Unicode `\u202f` en Node 20+).
 */

function toValidDate(input: Date | string = new Date()): Date {
  const d = typeof input === 'string' ? new Date(input) : input
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d : new Date()
}

function extractLaParts(date: Date | string = new Date()): {
  year: number
  month: number
  day: number
  hour24: number
  minute: number
} {
  const d = toValidDate(date)
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d)

  const getNum = (type: Intl.DateTimeFormatPartTypes): number => {
    const val = parts.find((p) => p.type === type)?.value
    return val ? parseInt(val, 10) : 0
  }

  return {
    year: getNum('year'),
    month: getNum('month'),
    day: getNum('day'),
    hour24: getNum('hour') % 24,
    minute: getNum('minute'),
  }
}

export function getCaliforniaDate(date: Date | string = new Date()): string {
  const { year, month, day } = extractLaParts(date)
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function getCaliforniaBusinessDate(date: Date | string = new Date()): string {
  const { year, month, day, hour24 } = extractLaParts(date)
  const anchorUtc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0, 0))

  // Si es antes de las 6:00 AM en Los Ángeles, pertenece al día laboral anterior
  if (hour24 < 6) {
    anchorUtc.setUTCDate(anchorUtc.getUTCDate() - 1)
  }

  return anchorUtc.toISOString().slice(0, 10)
}

export function getCaliforniaTime(date: Date | string = new Date()): string {
  const d = toValidDate(date)
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(d)

  const hour = parts.find((p) => p.type === 'hour')?.value || '12'
  const minute = parts.find((p) => p.type === 'minute')?.value || '00'
  const dayPeriod = (parts.find((p) => p.type === 'dayPeriod')?.value || 'AM').toUpperCase()
  return `${hour.padStart(2, '0')}:${minute.padStart(2, '0')} ${dayPeriod}`
}

/**
 * Retorna el timestamp exacto en milisegundos (epoch ms) correspondiente a las 6:00:00.000 AM
 * de la jornada laboral en curso en Pacific Time (America/Los_Angeles).
 * Fundamental para que los módulos en vivo nunca arrastren órdenes de la jornada anterior.
 */
export function getBusinessDayStartMs(date: Date | string = new Date()): number {
  const bDate = getCaliforniaBusinessDate(date)
  const [year, month, day] = bDate.split('-').map(Number)
  const approxUtc = Date.UTC(year, month - 1, day, 13, 0, 0, 0)
  const laHour =
    parseInt(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hour: 'numeric',
        hourCycle: 'h23',
      }).format(approxUtc),
      10
    ) % 24
  const offsetHours = laHour - 6
  return approxUtc - offsetHours * 3600 * 1000
}

/**
 * Retorna el turno operativo actual de Tacos Gavilan:
 * - 'AM': 6:00 AM a 4:59:59 PM (16:59)
 * - 'PM': 5:00 PM (17:00) a 5:59:59 AM del siguiente día
 */
export function getCaliforniaShift(date: Date | string = new Date()): 'AM' | 'PM' {
  const { hour24 } = extractLaParts(date)
  return hour24 >= 6 && hour24 < 17 ? 'AM' : 'PM'
}

