/**
 * @module lib/basecamp-task-title
 * @description Motor inteligente de normalización y renombrado de títulos para tareas (To-dos) de Basecamp
 *              en Tacos Gavilan al replicar pedidos/casos entre las 15 sucursales.
 *
 * @businessRules
 * - Nombres internos oficiales para títulos de Basecamp (15 sucursales activas):
 *   * `LA Broadway` (#5) se abrevia como **`Broadway`** (sin prefijo `LA`).
 *   * `LA Central` (#6) se abrevia como **`Central`** (sin prefijo `LA`).
 *   * `Huntington Park` (#11) usa **`Huntington Park`** (reconociendo también `HP` en títulos origen).
 *   * Las demás sucursales usan su nombre canónico (`Azusa`, `Bell`, `Downey`, `Hollywood`,
 *     `La Puente`, `Lynwood`, `Norwalk`, `Rialto`, `Santa Ana`, `Slauson`, `South Gate`, `West Covina`).
 * - Al replicar una tarea (ej. `"Slauson - escobas"` desde sesión de Manager de Lynwood):
 *   1. Detecta y reemplaza cualquier prefijo de sucursal origen (incluyendo abreviaturas, typos reales
 *      y cualquier separador `-`, `/`, `,`, `:`, `=`, `–`, `—`).
 *   2. Estandariza al formato `"<Tienda> - <Descripción>"` asegurando mayúscula inicial en la descripción
 *      (`"Lynwood - Escobas"`), suavizando textos 100% en MAYÚSCULAS y preservando siglas técnicas
 *      (`HDMI`, `HME`, `PIN`, `KDS`, `POS`, `LED`, `TV`, `QR`, `USB`, `Wi-Fi`, etc.) y marcas
 *      (`Uber Eats`, `DoorDash`, `Toast`, `Drive-Thru`).
 *   3. Detecta de forma no bloqueante si las notas copiadas aún mencionan la tienda origen o si ya existe
 *      un pedido abierto similar para la misma tienda destino.
 *
 * @dataFlow
 * - Consumido por `components/basecamp/ToolTodos.tsx` al ejecutar `handleReplicateTask`.
 * - También incluye un catálogo de respaldo para las 15 tiendas (`BASECAMP_STORES`) y helper
 *   `mergeStoresWithBasecampCatalog` para enriquecerlo en vivo con `public.stores` (`supervisor_id`).
 *
 * @notes
 * - Las abreviaturas de 2 letras (`HP`, `LP`, `SA`, `SG`, `WC`, `LW`, `HW`, `NW`, `DW`) solo coinciden
 *   al inicio del título cuando van seguidas de separador (`-`, `/`, `,`, `:`, `=`) o fin de cadena,
 *   evitando falsos positivos con palabras normales en español/inglés.
 */

export interface BasecampStoreOption {
  id: number
  /** Nombre limpio para el prefijo del título en Basecamp (ej. "Broadway", "Central", "Lynwood") */
  label: string
  /** Nombre oficial en `public.stores` (ej. "LA Broadway", "LA Central", "Lynwood") */
  dbName: string
  code: string
  supervisorUserId: number | null
  aliases: string[]
}

export const BASECAMP_STORES: readonly BasecampStoreOption[] = [
  { id: 4, label: 'Azusa', dbName: 'Azusa', code: 'AZUSA', supervisorUserId: 54, aliases: ['azusa'] },
  { id: 13, label: 'Bell', dbName: 'Bell', code: 'BELL', supervisorUserId: 48, aliases: ['teg bell', 'bell'] },
  {
    id: 5,
    label: 'Broadway',
    dbName: 'LA Broadway',
    code: 'LABROADWY',
    supervisorUserId: 52,
    aliases: ['la broadway', 'l.a. broadway', 'los angeles broadway', 'broadway', 'bwy'],
  },
  {
    id: 6,
    label: 'Central',
    dbName: 'LA Central',
    code: 'LACENTRAL',
    supervisorUserId: 52,
    aliases: ['la central', 'l.a. central', 'los angeles central', 'central'],
  },
  { id: 16, label: 'Downey', dbName: 'Downey', code: 'DOWNEY', supervisorUserId: 48, aliases: ['downey', 'dw'] },
  { id: 8, label: 'Hollywood', dbName: 'Hollywood', code: 'HOLLYWOOD', supervisorUserId: 52, aliases: ['hollywood', 'hw'] },
  {
    id: 11,
    label: 'Huntington Park',
    dbName: 'Huntington Park',
    code: 'HPARK',
    supervisorUserId: 53,
    aliases: ['huntington park', 'huntingtonpark', 'h park', 'h. park', 'hpark', 'h.p.', 'hp'],
  },
  {
    id: 10,
    label: 'La Puente',
    dbName: 'La Puente',
    code: 'LAPUENTE',
    supervisorUserId: 53,
    aliases: ['la puente', 'lapuente', 'lp'],
  },
  { id: 14, label: 'Lynwood', dbName: 'Lynwood', code: 'LYNWOOD', supervisorUserId: 48, aliases: ['lynwood', 'lw'] },
  { id: 12, label: 'Norwalk', dbName: 'Norwalk', code: 'NORWALK', supervisorUserId: 53, aliases: ['norwalk', 'nw'] },
  { id: 1, label: 'Rialto', dbName: 'Rialto', code: 'RIALTO', supervisorUserId: 54, aliases: ['rialto'] },
  {
    id: 9,
    label: 'Santa Ana',
    dbName: 'Santa Ana',
    code: 'SANTAANA',
    supervisorUserId: 53,
    aliases: ['santa ana', 'sant ana', 'sta ana', 'sta. ana', 'santaana', 'sa'],
  },
  {
    id: 7,
    label: 'Slauson',
    dbName: 'Slauson',
    code: 'SLAUSON',
    supervisorUserId: 52,
    aliases: ['la slauson', 'l.a. slauson', 'los angeles slauson', 'slauson'],
  },
  {
    id: 15,
    label: 'South Gate',
    dbName: 'South Gate',
    code: 'SOUTHGATE',
    supervisorUserId: 48,
    aliases: ['south gate', 'southgate', 'sg'],
  },
  {
    id: 3,
    label: 'West Covina',
    dbName: 'West Covina',
    code: 'WCOVINA',
    supervisorUserId: 54,
    aliases: ['west covina', 'westcovina', 'w covina', 'w. covina', 'wc'],
  },
] as const

/** Extra non-store location prefixes recognized when stripping an existing prefix */
const EXTRA_LOCATION_ALIASES: Array<{ label: string; aliases: string[] }> = [
  { label: 'La Bodega', aliases: ['la bodega', 'bodega central', 'bodega', 'warehouse'] },
]

export interface ParsedBasecampTaskTitle {
  detectedStoreId: number | null
  detectedStoreLabel: string | null
  rawPrefix: string | null
  body: string
  formattedBody: string
}

function stripDiacritics(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Formatea el nombre de una tienda de `public.stores` al nombre limpio para títulos de Basecamp:
 * quita "LA " a `LA Broadway` -> `Broadway` y `LA Central` -> `Central`.
 */
export function formatStoreNameForBasecampTitle(rawName?: string | null, storeId?: number | string | null): string {
  const numId = storeId != null && String(storeId).trim() !== '' ? Number(storeId) : NaN
  if (Number.isFinite(numId)) {
    const known = BASECAMP_STORES.find((s) => s.id === numId)
    if (known) return known.label
  }
  const clean = String(rawName || '').trim()
  if (!clean) return ''
  const norm = stripDiacritics(clean).toLowerCase().replace(/\s+/g, ' ')
  if (norm === 'la broadway' || norm === 'l.a. broadway' || norm === 'broadway') return 'Broadway'
  if (norm === 'la central' || norm === 'l.a. central' || norm === 'central') return 'Central'
  const byDbName = BASECAMP_STORES.find(
    (s) =>
      stripDiacritics(s.dbName).toLowerCase() === norm ||
      stripDiacritics(s.label).toLowerCase() === norm
  )
  return byDbName ? byDbName.label : clean
}

/**
 * Combina el catálogo base de 15 sucursales con las filas vivas de `public.stores`
 * (para mantener `supervisor_id` siempre actualizado desde Supabase).
 */
export function mergeStoresWithBasecampCatalog(
  dbStores?: Array<{ id: number | string; name?: string | null; code?: string | null; supervisor_id?: number | string | null }> | null
): BasecampStoreOption[] {
  const byId = new Map<number, BasecampStoreOption>()
  for (const s of BASECAMP_STORES) {
    byId.set(s.id, { ...s, aliases: [...s.aliases] })
  }
  for (const row of dbStores || []) {
    const id = Number(row.id)
    if (!Number.isFinite(id) || id <= 0) continue
    const supId =
      row.supervisor_id != null && Number.isFinite(Number(row.supervisor_id))
        ? Number(row.supervisor_id)
        : null
    const existing = byId.get(id)
    if (existing) {
      byId.set(id, {
        ...existing,
        dbName: String(row.name || existing.dbName).trim() || existing.dbName,
        code: String(row.code || existing.code).trim() || existing.code,
        supervisorUserId: supId ?? existing.supervisorUserId,
      })
    } else if (row.name) {
      const label = formatStoreNameForBasecampTitle(row.name, id)
      const normLabel = stripDiacritics(label).toLowerCase()
      const normDb = stripDiacritics(String(row.name)).toLowerCase()
      byId.set(id, {
        id,
        label,
        dbName: String(row.name).trim(),
        code: String(row.code || '').trim(),
        supervisorUserId: supId,
        aliases: Array.from(new Set([normDb, normLabel].filter(Boolean))),
      })
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.label.localeCompare(b.label, 'es'))
}

/** Siglas técnicas que deben conservarse siempre en MAYÚSCULAS */
const UPPERCASE_ACRONYMS: Readonly<Record<string, string>> = {
  hdmi: 'HDMI',
  hme: 'HME',
  pin: 'PIN',
  kds: 'KDS',
  pos: 'POS',
  led: 'LED',
  tv: 'TV',
  qr: 'QR',
  usb: 'USB',
  ac: 'AC',
  ups: 'UPS',
  wifi: 'Wi-Fi',
  'wi-fi': 'Wi-Fi',
  ip: 'IP',
  vpn: 'VPN',
  sim: 'SIM',
  atm: 'ATM',
  hvac: 'HVAC',
  sop: 'SOP',
  sku: 'SKU',
  csv: 'CSV',
  pdf: 'PDF',
  nvr: 'NVR',
  dvr: 'DVR',
  poe: 'PoE',
  rj45: 'RJ45',
  bbq: 'BBQ',
  ada: 'ADA',
  sms: 'SMS',
  url: 'URL',
  api: 'API',
  gps: 'GPS',
  'a/c': 'A/C',
  usa: 'USA',
  id: 'ID',
  cpu: 'CPU',
  ram: 'RAM',
  teg: 'TEG',
}

/** Marcas / nombres propios compuestos a restaurar cuando vienen en minúsculas o TODO MAYÚSCULAS */
const BRAND_CASING_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /\buber\s+eats\b/gi, replacement: 'Uber Eats' },
  { re: /\bdoor\s*dash\b/gi, replacement: 'DoorDash' },
  { re: /\bgrub\s*hub\b/gi, replacement: 'Grubhub' },
  { re: /\bdrive[\s-]+thru\b/gi, replacement: 'Drive-Thru' },
  { re: /\bquick\s*books\b/gi, replacement: 'QuickBooks' },
  { re: /\bbasecamp\b/gi, replacement: 'Basecamp' },
  { re: /\bamazon\b/gi, replacement: 'Amazon' },
]

function capitalizeFirstLetter(text: string): string {
  const idx = text.search(/\p{L}/u)
  if (idx < 0) return text
  return text.slice(0, idx) + text.charAt(idx).toLocaleUpperCase('es-US') + text.slice(idx + 1)
}

/**
 * Normaliza la descripción/cuerpo de un título replicado:
 * - Limpia separadores sobrantes al inicio y espacios dobles.
 * - Si todo el texto venía en MAYÚSCULAS (`"ISOPROPYL ALCOHOL"`), lo convierte a oración limpia.
 * - Garantiza la primera letra en mayúscula (`"escobas"` -> `"Escobas"`).
 * - Preserva siglas técnicas (`HDMI`, `HME`, `PIN`, `KDS`, `POS`, `LED`, `Wi-Fi`, etc.) y marcas.
 */
export function formatReplicatedTaskBody(rawBody: string): string {
  let clean = String(rawBody || '')
    .replace(/^[\s\-–—\/,:|=]+/, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (!clean) return ''

  const lettersOnly = clean.replace(/[^\p{L}]/gu, '')
  const isAllCaps =
    lettersOnly.length >= 4 &&
    lettersOnly === lettersOnly.toLocaleUpperCase('es-US') &&
    lettersOnly !== lettersOnly.toLocaleLowerCase('es-US')

  if (isAllCaps) {
    clean = clean.toLocaleLowerCase('es-US')
  }

  // Restore technical acronyms as standalone words (preserving surrounding punctuation)
  clean = clean.replace(/(^|[\s(\/,-])([A-Za-z0-9\/-]+)(?=$|[\s)\/,.-])/g, (full, lead, token) => {
    const key = token.toLowerCase()
    const canonical = UPPERCASE_ACRONYMS[key]
    return canonical ? `${lead}${canonical}` : full
  })

  // Restore compound brand casing (Uber Eats, DoorDash, Drive-Thru, etc.)
  for (const { re, replacement } of BRAND_CASING_PATTERNS) {
    clean = clean.replace(re, replacement)
  }

  return capitalizeFirstLetter(clean)
}

interface AliasEntry {
  storeId: number | null
  label: string
  alias: string
  aliasNormalized: string
  isShortCode: boolean
}

function buildSortedAliasEntries(stores: readonly BasecampStoreOption[]): AliasEntry[] {
  const entries: AliasEntry[] = []
  for (const s of stores) {
    for (const alias of s.aliases) {
      const norm = stripDiacritics(alias).toLowerCase().replace(/\s+/g, ' ').trim()
      if (!norm) continue
      const letters = norm.replace(/[^a-z]/g, '')
      entries.push({
        storeId: s.id,
        label: s.label,
        alias,
        aliasNormalized: norm,
        isShortCode: letters.length <= 2 || norm === 'bwy',
      })
    }
  }
  for (const extra of EXTRA_LOCATION_ALIASES) {
    for (const alias of extra.aliases) {
      const norm = stripDiacritics(alias).toLowerCase().replace(/\s+/g, ' ').trim()
      if (!norm) continue
      entries.push({
        storeId: null,
        label: extra.label,
        alias,
        aliasNormalized: norm,
        isShortCode: false,
      })
    }
  }
  // Longest aliases first so "LA Broadway" matches before "Broadway" and "Huntington Park" before "HP"
  entries.sort((a, b) => b.aliasNormalized.length - a.aliasNormalized.length)
  return entries
}

const DEFAULT_ALIAS_ENTRIES = buildSortedAliasEntries(BASECAMP_STORES)

/**
 * Analiza un título de Basecamp, extrae el prefijo de tienda origen (si existe)
 * y devuelve el cuerpo formateado listo para re-prefijar con otra tienda.
 */
export function parseBasecampTaskTitle(
  rawTitle: string,
  stores?: readonly BasecampStoreOption[]
): ParsedBasecampTaskTitle {
  const trimmed = String(rawTitle || '').replace(/\s+/g, ' ').trim()
  if (!trimmed) {
    return {
      detectedStoreId: null,
      detectedStoreLabel: null,
      rawPrefix: null,
      body: '',
      formattedBody: '',
    }
  }

  const entries = stores && stores.length > 0 ? buildSortedAliasEntries(stores) : DEFAULT_ALIAS_ENTRIES
  // Build accent-stripped twin preserving 1:1 char index mapping for standard Latin chars
  const stripped = stripDiacritics(trimmed)

  for (const entry of entries) {
    const aliasPattern = entry.aliasNormalized
      .split(' ')
      .map((part) => escapeRegex(part))
      .join('\\s+')

    // Short 2-letter codes require an explicit separator (`- / , : = |`) or end-of-string
    // Full store names accept explicit separator OR space followed by the task description
    const regex = entry.isShortCode
      ? new RegExp(`^(${aliasPattern})(?:\\s*([\\-–—\\/,:=|]+)\\s*(.*)|\\s*$)`, 'i')
      : new RegExp(`^(${aliasPattern})(?:\\s*([\\-–—\\/,:=|]+)\\s*(.*)|\\s+(.+)|\\s*$)`, 'i')

    const match = stripped.match(regex)
    if (!match) continue

    const matchedPrefixLen = match[1].length
    const hasExplicitSeparator = Boolean(match[2])
    const restStartIndex = (() => {
      if (hasExplicitSeparator) {
        const afterPrefix = stripped.slice(matchedPrefixLen)
        const sepMatch = afterPrefix.match(/^\s*[\-–—\/,:=|]+\s*/)
        return matchedPrefixLen + (sepMatch ? sepMatch[0].length : 0)
      }
      const afterPrefix = stripped.slice(matchedPrefixLen)
      const wsMatch = afterPrefix.match(/^\s+/)
      return matchedPrefixLen + (wsMatch ? wsMatch[0].length : 0)
    })()

    const restRaw = trimmed.slice(restStartIndex).trim()

    // Guard against English ingredient phrase "Bell pepper" when no explicit separator is present
    if (entry.aliasNormalized === 'bell' && !hasExplicitSeparator && /^peppers?\b/i.test(restRaw)) {
      continue
    }

    return {
      detectedStoreId: entry.storeId,
      detectedStoreLabel: entry.label,
      rawPrefix: trimmed.slice(0, matchedPrefixLen).trim(),
      body: restRaw,
      formattedBody: formatReplicatedTaskBody(restRaw),
    }
  }

  return {
    detectedStoreId: null,
    detectedStoreLabel: null,
    rawPrefix: null,
    body: trimmed,
    formattedBody: formatReplicatedTaskBody(trimmed),
  }
}

/**
 * Construye el nuevo título replicado para la tienda destino (o prefijo libre).
 * Ejemplo: `buildReplicatedTaskTitle("Slauson - escobas", "Lynwood")` -> `"Lynwood - Escobas"`.
 */
export function buildReplicatedTaskTitle(
  rawTitle: string,
  targetStoreLabel: string | null,
  stores?: readonly BasecampStoreOption[]
): string {
  const parsed = parseBasecampTaskTitle(rawTitle, stores)
  const cleanTarget = String(targetStoreLabel || '').replace(/\s+/g, ' ').trim()

  if (!cleanTarget) {
    return parsed.formattedBody || String(rawTitle || '').trim()
  }

  // Capitalize first letter of custom prefixes (e.g. "bodega" -> "Bodega") while keeping canonical store labels intact
  const formattedPrefix = capitalizeFirstLetter(cleanTarget)

  if (!parsed.formattedBody) {
    return `${formattedPrefix} - `
  }
  return `${formattedPrefix} - ${parsed.formattedBody}`
}

/**
 * Detecta si la nota HTML replicada todavía menciona explícitamente la tienda origen
 * cuando se está cambiando hacia otra tienda diferente.
 */
export function findMentionedOldStoreInNotes(
  html: string | null | undefined,
  sourceStoreId: number | null,
  targetStoreId: number | null,
  stores?: readonly BasecampStoreOption[]
): string | null {
  if (!html || !sourceStoreId || sourceStoreId === targetStoreId) return null
  const catalog = stores && stores.length > 0 ? stores : BASECAMP_STORES
  const srcStore = catalog.find((s) => s.id === sourceStoreId)
  if (!srcStore) return null

  // Strip tags, URLs, and HTML entities before checking plain text
  const plainText = stripDiacritics(
    String(html)
      .replace(/<[^>]+>/g, ' ')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  ).toLowerCase()

  if (!plainText) return null

  const candidateAliases = srcStore.aliases.filter((a) => {
    const clean = stripDiacritics(a).replace(/[^a-z]/gi, '')
    return clean.length >= 4 // Avoid noisy 2-3 letter matches inside arbitrary notes
  })

  for (const alias of candidateAliases) {
    const pattern = stripDiacritics(alias)
      .toLowerCase()
      .split(/\s+/)
      .map(escapeRegex)
      .join('\\s+')
    const re = new RegExp(`(?:^|[^a-z0-9])${pattern}(?:$|[^a-z0-9])`, 'i')
    if (re.test(plainText)) {
      return srcStore.label
    }
  }
  return null
}

const DUPLICATE_STOP_WORDS = new Set([
  'de',
  'del',
  'la',
  'el',
  'los',
  'las',
  'para',
  'por',
  'con',
  'sin',
  'en',
  'un',
  'una',
  'y',
  'o',
  'the',
  'for',
  'of',
  'and',
  'to',
  'a',
])

function extractCoreTokens(text: string): string[] {
  return stripDiacritics(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !DUPLICATE_STOP_WORDS.has(tok))
}

/**
 * Busca de forma ligera (en memoria, 0 queries a DB) si ya existe una tarea abierta
 * en la misma lista para esa misma sucursal con un artículo/asunto equivalente.
 */
export function findSimilarOpenTaskForStore(
  openTasks: Array<{ id: string; task_name?: string; title?: string; is_completed?: boolean }>,
  targetStoreLabel: string | null,
  formattedBody: string,
  sourceTaskId?: string | null,
  stores?: readonly BasecampStoreOption[]
): { id: string; title: string } | null {
  if (!targetStoreLabel || !formattedBody || !Array.isArray(openTasks) || openTasks.length === 0) {
    return null
  }
  const targetNorm = stripDiacritics(targetStoreLabel).toLowerCase().trim()
  const targetTokens = extractCoreTokens(formattedBody)
  if (targetTokens.length === 0) return null
  const targetTokenSet = new Set(targetTokens)

  for (const tk of openTasks) {
    if (!tk || tk.is_completed) continue
    if (sourceTaskId && tk.id === sourceTaskId) continue
    const title = String(tk.task_name || tk.title || '').trim()
    if (!title) continue

    const parsed = parseBasecampTaskTitle(title, stores)
    if (!parsed.detectedStoreLabel) continue
    if (stripDiacritics(parsed.detectedStoreLabel).toLowerCase().trim() !== targetNorm) continue

    const candidateTokens = extractCoreTokens(parsed.formattedBody)
    if (candidateTokens.length === 0) continue

    const candidateSet = new Set(candidateTokens)
    let shared = 0
    for (const tok of targetTokenSet) {
      if (candidateSet.has(tok)) shared++
    }
    const maxLen = Math.max(targetTokenSet.size, candidateSet.size)
    if (shared > 0 && shared / maxLen >= 0.75) {
      return { id: tk.id, title }
    }
  }
  return null
}
