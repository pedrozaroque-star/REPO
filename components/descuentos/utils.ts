/**
 * @module components/descuentos/utils
 * @description Utilidades puras del cliente para el módulo de **Auditoría de Descuentos**
 *   de **Tacos Gavilan**: formato seguro de moneda USD, porcentajes, fechas EE. UU. (`MM/DD/YYYY`),
 *   zona horaria `America/Los_Angeles` (regla laboral de 6:00 AM), nombres de sucursal A–Z sin `#`,
 *   exportación CSV segura contra *formula injection* y referencia textual para verificación CCTV.
 *
 * @businessRules
 * - Moneda estrictamente `USD` (`$1,234.56`); valores inválidos (`null`, `NaN`, `Infinity`) devuelven `$0.00`.
 * - Fechas siempre mostradas en formato estadounidense (`MM/DD/YYYY`) y horas en `America/Los_Angeles` (`PT`).
 * - Día laboral inicia a las `06:00 AM PT` y termina a las `05:59 AM PT` del día siguiente (`lib/business-date.ts`).
 * - Nombres de sucursal limpios y ordenados alfabéticamente A–Z vía `lib/store-display.ts` (uso interno).
 * - Exportaciones CSV incluyen UTF-8 BOM y neutralizan prefijos de fórmulas (`=`, `+`, `-`, `@`, `\t`, `\r`).
 *
 * @dataFlow
 * - Consumido por `components/descuentos/*` y `app/admin/auditoria-descuentos/page.tsx`.
 */

import { getCaliforniaBusinessDate } from '@/lib/business-date'
import {
  formatStoreDisplayName,
  sortStoresAlphabetically,
  type StoreDisplayInput,
} from '@/lib/store-display'
import { formatIsoToUsDate, formatIsoToUsShort, isValidCalendarParts } from '@/lib/us-date-format'
import type { AllowedStoreOption, DatePresetId } from './types'

const USD_FORMATTER = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

const INT_FORMATTER = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 0,
})

const ISO_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/

/**
 * Formats a numeric value safely as USD (`$1,234.56`). Returns `$0.00` for null/NaN/Infinity.
 */
export function formatUsd(value: number | null | undefined): string {
  const num = Number(value)
  if (!Number.isFinite(num) || Math.abs(num) < 0.0005) {
    return '$0.00'
  }
  return USD_FORMATTER.format(num)
}

/**
 * Formats a discount amount as a signed USD value (`-$X.XX` for positive discounts,
 * `+$X.XX` for negative reversals, `$0.00` for zero/invalid).
 */
export function formatSignedUsd(value: number | null | undefined): string {
  const num = Number(value)
  if (!Number.isFinite(num) || Math.abs(num) < 0.005) {
    return '$0.00'
  }
  const abs = USD_FORMATTER.format(Math.abs(num))
  return num > 0 ? `-${abs}` : `+${abs}`
}

/**
 * Formats a percentage safely (`X.XX%`). Returns `'—'` when null/undefined/NaN/Infinity.
 */
export function formatPct(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined) return '—'
  const num = Number(value)
  if (!Number.isFinite(num)) return '—'
  return `${num.toFixed(digits)}%`
}

/**
 * Formats an integer count safely with `en-US` thousands separators.
 */
export function formatCount(value: number | null | undefined): string {
  const num = Number(value)
  if (!Number.isFinite(num)) return '0'
  return INT_FORMATTER.format(Math.round(num))
}

/**
 * Validates canonical ISO date strings (`YYYY-MM-DD`).
 */
export function isValidIsoYmd(raw: string | null | undefined): boolean {
  const s = String(raw || '').trim()
  const match = ISO_YMD_RE.exec(s)
  if (!match) return false
  return isValidCalendarParts(Number(match[1]), Number(match[2]), Number(match[3]))
}

/**
 * Safely parses timestamps returned by Supabase/Toast (`Z`, `-07:00`, `-08:00`, `+00`,
 * space-separated Postgres timestamptz, or naive ISO UTC) without throwing or yielding `Invalid Date`.
 */
export function parseSafeTimestamp(raw: string | null | undefined): Date | null {
  if (!raw) return null
  let s = String(raw).trim()
  if (!s) return null

  // If date-only YYYY-MM-DD, anchor at noon UTC so date never shifts across PT midnight
  if (ISO_YMD_RE.test(s)) {
    const dt = new Date(`${s}T12:00:00Z`)
    return Number.isNaN(dt.getTime()) ? null : dt
  }

  // Normalize Postgres space separator "YYYY-MM-DD HH:mm:ss..." -> "YYYY-MM-DDTHH:mm:ss..."
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s)) {
    s = s.replace(/\s+/, 'T')
  }

  // Normalize short timezone offsets like "+00" or "-08" -> "+00:00" / "-08:00"
  s = s.replace(/([+-]\d{2})$/, '$1:00')
  // Normalize compact offsets like "+0000" / "-0700" -> "+00:00" / "-07:00"
  s = s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')

  // If no explicit timezone designator (Z or ±HH:MM), treat as UTC (Toast/Supabase naive timestamps)
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(s)) {
    s = `${s}Z`
  }

  const dt = new Date(s)
  return Number.isNaN(dt.getTime()) ? null : dt
}

function getLaDateTimeParts(dt: Date): {
  month: string
  day: string
  year: string
  hour: string
  minute: string
  dayPeriod: string
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(dt)

  const pick = (type: Intl.DateTimeFormatPartTypes, fallback = ''): string =>
    parts.find((p) => p.type === type)?.value || fallback

  return {
    month: pick('month', '01').padStart(2, '0'),
    day: pick('day', '01').padStart(2, '0'),
    year: pick('year', '2026'),
    hour: pick('hour', '12').padStart(2, '0'),
    minute: pick('minute', '00').padStart(2, '0'),
    dayPeriod: pick('dayPeriod', 'AM').toUpperCase(),
  }
}

/**
 * Formats an ISO timestamp strictly in Pacific Time (`hh:mm AM/PM PT`).
 */
export function formatLaTime(iso: string | null | undefined): string {
  const dt = parseSafeTimestamp(iso)
  if (!dt) return '--:--'
  const { hour, minute, dayPeriod } = getLaDateTimeParts(dt)
  return `${hour}:${minute} ${dayPeriod} PT`
}

/**
 * Formats an ISO timestamp strictly as US `MM/DD/YYYY hh:mm AM/PM PT`.
 */
export function formatLaDateTimeUs(iso: string | null | undefined): string {
  const dt = parseSafeTimestamp(iso)
  if (!dt) return '—'
  const { month, day, year, hour, minute, dayPeriod } = getLaDateTimeParts(dt)
  return `${month}/${day}/${year} ${hour}:${minute} ${dayPeriod} PT`
}

/**
 * Formats ISO `YYYY-MM-DD` to strict US `MM/DD/YYYY`.
 */
export function formatUsDate(ymd: string | null | undefined): string {
  if (!ymd) return '—'
  return formatIsoToUsDate(ymd)
}

/**
 * Formats ISO `YYYY-MM-DD` to compact US `MM/DD`.
 */
export function formatUsShortDate(ymd: string | null | undefined): string {
  if (!ymd) return '—'
  return formatIsoToUsShort(ymd)
}

/**
 * Returns the active Tacos Gavilan business date (`YYYY-MM-DD`) in `America/Los_Angeles`
 * applying the strict 6:00 AM cutoff (immune to the browser's OS timezone).
 */
export function getTodayBusinessDateLA(reference?: Date | string): string {
  return getCaliforniaBusinessDate(reference)
}

/**
 * Shifts an ISO `YYYY-MM-DD` date safely using UTC noon to avoid DST off-by-one errors.
 */
export function shiftIsoDate(ymd: string, deltaDays: number): string {
  if (!isValidIsoYmd(ymd)) return getTodayBusinessDateLA()
  const [y, m, d] = ymd.split('-').map(Number)
  const anchor = new Date(Date.UTC(y, m - 1, d, 12, 0, 0, 0))
  anchor.setUTCDate(anchor.getUTCDate() + deltaDays)
  return anchor.toISOString().slice(0, 10)
}

/**
 * Computes inclusive day span between two ISO `YYYY-MM-DD` dates.
 */
export function countInclusiveDays(startDate: string, endDate: string): number {
  if (!isValidIsoYmd(startDate) || !isValidIsoYmd(endDate)) return 0
  const [sy, sm, sd] = startDate.split('-').map(Number)
  const [ey, em, ed] = endDate.split('-').map(Number)
  const sMs = Date.UTC(sy, sm - 1, sd, 12, 0, 0, 0)
  const eMs = Date.UTC(ey, em - 1, ed, 12, 0, 0, 0)
  if (eMs < sMs) return 0
  return Math.round((eMs - sMs) / 86_400_000) + 1
}

/**
 * Computes canonical ISO date ranges for quick preset pills, anchored on `todayLa`.
 */
export function getDatePresetRange(
  preset: DatePresetId,
  todayLa: string = getTodayBusinessDateLA()
): { startDate: string; endDate: string } {
  const safeToday = isValidIsoYmd(todayLa) ? todayLa : getTodayBusinessDateLA()
  const [ty, tm] = safeToday.split('-').map(Number)

  switch (preset) {
    case 'today':
      return { startDate: safeToday, endDate: safeToday }
    case 'yesterday': {
      const y = shiftIsoDate(safeToday, -1)
      return { startDate: y, endDate: y }
    }
    case 'last_7':
      return { startDate: shiftIsoDate(safeToday, -6), endDate: safeToday }
    case 'month': {
      const first = `${String(ty).padStart(4, '0')}-${String(tm).padStart(2, '0')}-01`
      return { startDate: first, endDate: safeToday }
    }
    case 'last_month': {
      const firstPrev = new Date(Date.UTC(ty, tm - 2, 1, 12, 0, 0, 0))
      const lastPrev = new Date(Date.UTC(ty, tm - 1, 0, 12, 0, 0, 0))
      return {
        startDate: firstPrev.toISOString().slice(0, 10),
        endDate: lastPrev.toISOString().slice(0, 10),
      }
    }
  }
}

/**
 * Cleans internal store names for Tacos Gavilan UI (strips `#14`, `Sucursal #`, brand prefix).
 */
export function cleanStoreName(nameOrStore: StoreDisplayInput): string {
  return formatStoreDisplayName(nameOrStore)
}

/**
 * Sorts store options strictly A–Z using clean internal display names without `#`.
 */
export function sortStoreOptions<T extends AllowedStoreOption>(stores: readonly T[]): T[] {
  return sortStoresAlphabetically(stores, (s) => s.name)
}

/**
 * Escapes a single CSV cell per RFC 4180 and neutralizes spreadsheet formula injection.
 */
export function escapeCsvCell(raw: unknown): string {
  let str = raw === null || raw === undefined ? '' : String(raw)
  if (FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`
  }
  const escaped = str.replace(/"/g, '""')
  return `"${escaped}"`
}

/**
 * Triggers a browser CSV download encoded in UTF-8 with BOM (Excel-safe for accents/ES names).
 */
export function downloadCsvFile(
  filename: string,
  headers: readonly string[],
  rows: readonly (readonly unknown[])[]
): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const lines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((row) => row.map(escapeCsvCell).join(',')),
  ]
  const csv = `\uFEFF${lines.join('\r\n')}`
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename.endsWith('.csv') ? filename : `${filename}.csv`
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * Formats a concise copy-paste reference string for security camera (CCTV) cross-checks.
 */
export function buildCctvRefText(ticket: {
  checkId?: string | null
  orderId?: string | null
  storeName?: string | null
  openedDate?: string | null
  businessDate?: string | null
  cashier?: string | null
  totalAmount?: number | null
}): string {
  const parts = ['Tacos Gavilan']
  if (ticket.storeName) parts.push(cleanStoreName(ticket.storeName))
  if (ticket.checkId) parts.push(`Check #${ticket.checkId}`)
  if (ticket.orderId && ticket.orderId !== 'N/A') parts.push(`Order ${ticket.orderId}`)
  if (ticket.openedDate) {
    parts.push(formatLaDateTimeUs(ticket.openedDate))
  } else if (ticket.businessDate) {
    parts.push(formatUsDate(ticket.businessDate))
  }
  if (ticket.cashier) parts.push(`Cashier: ${ticket.cashier}`)
  if (ticket.totalAmount !== null && ticket.totalAmount !== undefined) {
    parts.push(`Discount: ${formatSignedUsd(ticket.totalAmount)}`)
  }
  return parts.join(' | ')
}

/**
 * Returns the localized display label for the currently selected discount focus value.
 */
export function getFocusDisplayLabel(focus: string, t: (key: string) => string): string {
  if (!focus || focus === 'all') return t('descuentos.kpi_all_discounts')
  if (focus === 'senior') return t('descuentos.focus_seniors')
  if (focus === 'employee') return t('descuentos.focus_employee')
  if (focus === 'first_responder') return t('descuentos.focus_first_responder')
  return focus
}
