/**
 * @module lib/us-date-format
 * @description Utilidades puras para formateo y parseo estricto de fechas en formato oficial de EE. UU.
 *   (`MM/DD/YYYY` y `MM/DD`), independientes del idioma del navegador o sistema operativo.
 *
 * @businessRules
 *   - Tacos Gavilan opera exclusivamente en California, EE. UU.: toda fecha visible al usuario o capturada
 *     en formularios debe mostrarse en formato estadounidense (`MM/DD/YYYY`, ej. `12/01/2026`), jamás
 *     en formato europeo/latino (`DD/MM/YYYY` como `01/12/2026` que inyecta `<input type="date">` en Chrome en español).
 *   - Internamente las APIs, URLs y PostgreSQL siguen usando ISO canónico (`YYYY-MM-DD`).
 *
 * @dataFlow
 *   ISO (`YYYY-MM-DD`) / `Date` <-> `MM/DD/YYYY` (`UsDateInput`, `DateRangeFilter`, reportes TVF y Traslados).
 */

/**
 * Validates that year/month/day represent a real calendar date (e.g. rejects 02/30/2026).
 */
export function isValidCalendarParts(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false
  const dt = new Date(year, month - 1, day, 0, 0, 0, 0)
  return (
    !Number.isNaN(dt.getTime()) &&
    dt.getFullYear() === year &&
    dt.getMonth() === month - 1 &&
    dt.getDate() === day
  )
}

/**
 * Converts ISO `YYYY-MM-DD` to strict US format `MM/DD/YYYY`.
 */
export function formatIsoToUsDate(iso: string | null | undefined): string {
  const s = String(iso || '').trim()
  if (!s) return ''
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return s
  return `${m[2]}/${m[3]}/${m[1]}`
}

/**
 * Converts ISO `YYYY-MM-DD` to compact US format `MM/DD` (e.g. `12/01`).
 */
export function formatIsoToUsShort(iso: string | null | undefined): string {
  const s = String(iso || '').trim()
  if (!s) return ''
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return s
  return `${m[2]}/${m[3]}`
}

/**
 * Converts a local JS `Date` to strict US format `MM/DD/YYYY`.
 */
export function formatDateObjToUs(d: Date | null | undefined): string {
  if (!d || Number.isNaN(d.getTime())) return ''
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const yyyy = d.getFullYear()
  return `${mm}/${dd}/${yyyy}`
}

/**
 * Parses a US date string (`MM/DD/YYYY`, `M/D/YYYY`, or pasted ISO `YYYY-MM-DD`) into canonical ISO `YYYY-MM-DD`.
 * Returns `null` if invalid or incomplete.
 */
export function parseUsDateToIso(raw: string | null | undefined): string | null {
  const s = String(raw || '').trim()
  if (!s) return null

  // Allow pasting canonical ISO YYYY-MM-DD
  const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
  if (isoMatch) {
    const y = Number(isoMatch[1])
    const m = Number(isoMatch[2])
    const d = Number(isoMatch[3])
    if (!isValidCalendarParts(y, m, d)) return null
    return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  }

  // Strict US MM/DD/YYYY (supports 1 or 2 digits for M/D on blur)
  const usMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s)
  if (!usMatch) return null
  const m = Number(usMatch[1])
  const d = Number(usMatch[2])
  const y = Number(usMatch[3])
  if (!isValidCalendarParts(y, m, d)) return null
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/**
 * Parses a US date string (`MM/DD/YYYY` or ISO `YYYY-MM-DD`) into a local midnight `Date`.
 */
export function parseUsDateToLocalDate(raw: string | null | undefined): Date | null {
  const iso = parseUsDateToIso(raw)
  if (!iso) return null
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(y, m - 1, d, 0, 0, 0, 0)
  return Number.isNaN(dt.getTime()) ? null : dt
}

/**
 * Applies a friendly `MM/DD/YYYY` typing mask while never trapping Backspace on slashes.
 * Also converts pasted ISO `YYYY-MM-DD` directly into `MM/DD/YYYY`.
 */
export function formatUsDateTypingMask(raw: string): string {
  const trimmed = raw.trim()
  const isoPaste = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
  if (isoPaste) {
    return `${isoPaste[2]}/${isoPaste[3]}/${isoPaste[1]}`
  }

  const digits = raw.replace(/\D/g, '').slice(0, 8)
  if (digits.length <= 2) {
    return raw.endsWith('/') && digits.length === 2 ? `${digits}/` : digits
  }
  if (digits.length <= 4) {
    const base = `${digits.slice(0, 2)}/${digits.slice(2)}`
    return raw.endsWith('/') && digits.length === 4 ? `${base}/` : base
  }
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`
}
