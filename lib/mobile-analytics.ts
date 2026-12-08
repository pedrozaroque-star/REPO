/**
 * @module lib/mobile-analytics
 * @description Contrato compartido de tipos TypeScript, constantes canónicas de las 15 sucursales,
 * sanitizadores sin PII y utilidades de fecha laboral (`America/Los_Angeles`, 06:00 AM – 05:59 AM)
 * para la telemetría (`POST /api/mobile/track`) y el panel gerencial de métricas (`GET /api/mobile/analytics`)
 * de Tacos Gavilan App Clientes.
 *
 * @businessRules
 * - **Día Laboral Oficial**: Inicia a las `06:00 AM` y termina a las `05:59 AM` del día siguiente
 *   en zona horaria `America/Los_Angeles` (Pacific Time con manejo automático de DST).
 * - **Tope de Consulta (`maxDays`)**: Máximo `95` días calendario inclusivos por solicitud para proteger
 *   Supabase `ci_small` (`2 GB RAM`) y Vercel Serverless Functions.
 * - **Privacidad y Cero PII en Telemetría**: Los eventos de `tacosgavilan_app` utilizan únicamente un
 *   `device_id` anónimo; los correos y teléfonos de `app_users` se enmascaran antes de exponerse al UI.
 * - **Marca y Catálogo Oficial**: Marca estrictamente **Tacos Gavilan**, moneda **`USD`**, y 15 sucursales
 *   activas (`id` en `{1, 3..16}`) con nombres internos gerenciales + entrecalles desde `lib/customer-store-names.ts`.
 *
 * @dataFlow
 * - Clientes nativos (Android/iOS) y Web/PWA -> `AppTrackPayload` -> `POST /api/mobile/track` -> `public.activity_logs`.
 * - Panel Gerencial `/app` (`AppMetricsDashboard.tsx`) -> `GET /api/mobile/analytics` -> `AppAnalyticsResponse`.
 *
 * @notes
 * - Módulo 100% isomórfico (sin dependencias de Node/DB) para importarse de forma segura tanto en
 *   Server Routes (`app/api/mobile/*`) como en Client Components (`components/app-clientes/*`).
 * - Incluye contador in-process `bumpMobileAnalyticsCacheVersion` para invalidar caché local inmediata
 *   cuando llegan nuevos eventos en el mismo worker.
 */

import { CANONICAL_CUSTOMER_STORES_BY_ID } from '@/lib/customer-store-names'
import type { GooglePlayMetricsSnapshot } from '@/lib/google-play-metrics'

export type { GooglePlayMetricsSnapshot }

// ============================================================================
// Constantes Canónicas
// ============================================================================

export const APP_TELEMETRY_ENTITY_TYPE = 'tacosgavilan_app' as const
export const APP_STOREFRONT_CACHE_ENTITY_TYPE = 'tacosgavilan_storefront_cache' as const
export const APP_ANALYTICS_MAX_DAYS = 95
export const APP_TRACK_MAX_PAYLOAD_BYTES = 8 * 1024 // 8 KB

export const APP_TELEMETRY_EVENTS = [
  'app_open',
  'screen_view',
  'store_view',
  'order_click',
  'fiesta_platter_click',
  'phone_click',
  'directions_click',
  'favorite_add',
  'favorite_remove',
  'login_success',
  'signup_success',
  'language_change',
  'support_click',
] as const

export type AppTelemetryEvent = (typeof APP_TELEMETRY_EVENTS)[number]

export const APP_TELEMETRY_EVENT_SET: ReadonlySet<string> = new Set(APP_TELEMETRY_EVENTS)

export const APP_TELEMETRY_PLATFORMS = ['android', 'ios', 'web'] as const
export type AppPlatform = (typeof APP_TELEMETRY_PLATFORMS)[number]
export type AppPlatformFilter = 'all' | AppPlatform

export const APP_TELEMETRY_LANGUAGES = ['es', 'en'] as const
export type AppLanguage = (typeof APP_TELEMETRY_LANGUAGES)[number]

export const APP_ORDER_CHANNELS = ['order_online', 'toast_fiesta_platter'] as const
export type AppOrderChannel = (typeof APP_ORDER_CHANNELS)[number]

export const APP_ANALYTICS_PERIODS = [
  'today',
  'yesterday',
  'week',
  'last_week',
  'last_7',
  'month',
  'last_month',
  'quarter',
  'custom',
] as const

export type AppAnalyticsPeriod = (typeof APP_ANALYTICS_PERIODS)[number]

// ============================================================================
// Catálogo Oficial de las 15 Sucursales (Orden Alfabético Operativo Interno)
// ============================================================================

export interface OfficialAppStoreMeta {
  storeId: number
  toastUuid: string
  name: string
  crossStreets: string
  crossStreetsEs: string
}

const STORE_TOAST_UUID_BY_ID: Readonly<Record<number, string>> = {
  1: 'acf15327-54c8-4da4-8d0d-3ac0544dc422',
  3: '5f4a006e-9a6e-4bcf-b5bd-7f5e9d801a02',
  4: 'e0345b1f-d6d6-40b2-bd06-5f9f4fd944e8',
  5: '475bc112-187d-4b9c-884d-1f6a041698ce',
  6: '8685e942-3f07-403a-afb6-faec697cd2cb',
  7: '9625621e-1b5e-48d7-87ae-7094fab5a4fd',
  8: '5fbb58f5-283c-4ea4-9415-04100ee6978b',
  9: '3c2d8251-c43c-43b8-8306-387e0a4ed7c2',
  10: '3a803939-eb13-4def-a1a4-462df8e90623',
  11: '47256ade-2cd4-4073-9632-84567ad9e2c8',
  12: '42ed15a6-106b-466a-9076-1e8f72451f6b',
  13: 'a83901db-2431-4283-834e-9502a2ba4b3b',
  14: '80a1ec95-bc73-402e-8884-e5abbe9343e6',
  15: '95866cfc-eeb8-4af9-9586-f78931e1ea04',
  16: 'b7f63b01-f089-4ad7-a346-afdb1803dc1a',
}

export const OFFICIAL_APP_STORES: readonly OfficialAppStoreMeta[] = Object.values(
  CANONICAL_CUSTOMER_STORES_BY_ID
)
  .map((meta) => ({
    storeId: meta.id,
    toastUuid: STORE_TOAST_UUID_BY_ID[meta.id] || '',
    name: meta.internalName,
    crossStreets: meta.crossStreetsEn,
    crossStreetsEs: meta.crossStreetsEs,
  }))
  .sort((a, b) => a.name.localeCompare(b.name, 'en'))

export const OFFICIAL_APP_STORE_BY_ID: Readonly<Record<number, OfficialAppStoreMeta>> =
  OFFICIAL_APP_STORES.reduce<Record<number, OfficialAppStoreMeta>>((acc, store) => {
    acc[store.storeId] = store
    return acc
  }, {})

export const OFFICIAL_APP_STORE_ID_BY_UUID: Readonly<Record<string, number>> =
  OFFICIAL_APP_STORES.reduce<Record<string, number>>((acc, store) => {
    if (store.toastUuid) {
      acc[store.toastUuid.toLowerCase()] = store.storeId
    }
    return acc
  }, {})

export const VALID_APP_STORE_IDS: ReadonlySet<number> = new Set(
  OFFICIAL_APP_STORES.map((s) => s.storeId)
)

// ============================================================================
// Contratos de API (POST /api/mobile/track & GET /api/mobile/analytics)
// ============================================================================

/** Cuerpo JSON esperado por `POST /api/mobile/track` (máx. 8 KB, cero PII). */
export interface AppTrackPayload {
  event: AppTelemetryEvent
  platform?: AppPlatform
  app_version?: string | null
  device_id?: string | null
  language?: AppLanguage
  store_id?: number | null
  channel?: AppOrderChannel | null
  screen?: string | null
  path?: string | null
  /** Origen opcional del botón o tarjeta (sin PII, ej. 'home_cta', 'store_card'). */
  source?: string | null
}

/** Respuesta exitosa de `POST /api/mobile/track`. */
export interface AppTrackResponse {
  ok: true
  event: AppTelemetryEvent
  business_date: string
  platform: AppPlatform
  store_id: number | null
  skipped?: 'bot'
}

export interface AppPlatformMetric {
  platform: AppPlatform
  opens: number
  events: number
  uniqueDevices: number
  percentage: number
}

export interface AppLanguageMetric {
  language: AppLanguage
  events: number
  percentage: number
}

export interface AppVersionMetric {
  version: string
  events: number
  uniqueDevices: number
  percentage: number
}

export interface AppScreenMetric {
  screen: string
  views: number
  percentage: number
}

export interface AppDailySeriesPoint {
  date: string
  opens: number
  uniqueDevices: number
  orderClicks: number
  fiestaClicks: number
  newUsers: number
}

export interface AppStoreMetric {
  storeId: number
  name: string
  crossStreets: string
  storeViews: number
  orderClicks: number
  regularOrderClicks: number
  fiestaPlatterClicks: number
  phoneClicks: number
  directionsClicks: number
  favoritesCount: number
  digitalSalesToastOnline: number
  digitalSalesDoorDash: number
}

export interface AppRecentUser {
  id: string
  displayName: string
  emailMasked: string | null
  phoneMasked: string | null
  hasPhone: boolean
  favoritesCount: number
  createdAt: string
  businessDate: string
}

export interface AppRecentEvent {
  id: number
  event: AppTelemetryEvent
  platform: AppPlatform
  language: AppLanguage
  appVersion: string | null
  storeId: number | null
  storeName: string | null
  channel: AppOrderChannel | null
  screen: string | null
  path: string | null
  source: string | null
  createdAt: string
  businessDate: string
}

export interface AppAnalyticsSummary {
  totalOpens: number
  uniqueDevices: number
  totalScreenViews: number
  registeredUsersTotal: number
  registeredUsersInRange: number
  activeDevicesTotal: number
  totalFavorites: number
  orderClicksTotal: number
  regularOrderClicks: number
  fiestaPlatterClicks: number
  phoneClicks: number
  directionsClicks: number
  loginEvents: number
  signupEvents: number
  conversionClickRate: number
  totalDigitalSalesToastOnline: number
  totalDigitalSalesDoorDash: number
}

/**
 * Snapshot en vivo de Google Play Console & Android Vitals provisto por `lib/google-play-metrics.ts`.
 */
export type AppGooglePlayMetricsPayload = GooglePlayMetricsSnapshot | null

/** Respuesta completa de `GET /api/mobile/analytics`. */
export interface AppAnalyticsResponse {
  ok: true
  period: AppAnalyticsPeriod
  startDate: string
  endDate: string
  todayBusinessDate: string
  appliedFilters: {
    storeId: number | null
    platform: AppPlatformFilter
  }
  summary: AppAnalyticsSummary
  platforms: {
    android: AppPlatformMetric
    ios: AppPlatformMetric
    web: AppPlatformMetric
  }
  languages: {
    es: AppLanguageMetric
    en: AppLanguageMetric
  }
  appVersions: AppVersionMetric[]
  topScreens: AppScreenMetric[]
  dailySeries: AppDailySeriesPoint[]
  stores: AppStoreMetric[]
  recentUsers: AppRecentUser[]
  recentEvents: AppRecentEvent[]
  googlePlay: AppGooglePlayMetricsPayload
  meta: {
    generatedAt: string
    maxDays: number
    rangeDays: number
    eventsTruncated: boolean
    cached: boolean
  }
}

// ============================================================================
// Invalidación In-Process de Caché Analítica (mismo worker Node/Vercel)
// ============================================================================

const ANALYTICS_CACHE_VERSION_KEY = '__tegMobileAnalyticsCacheVersion_v1'

export function getMobileAnalyticsCacheVersion(): number {
  const host = globalThis as unknown as Record<string, unknown>
  const val = host[ANALYTICS_CACHE_VERSION_KEY]
  return typeof val === 'number' && Number.isFinite(val) ? val : 0
}

export function bumpMobileAnalyticsCacheVersion(): number {
  const host = globalThis as unknown as Record<string, unknown>
  const next = getMobileAnalyticsCacheVersion() + 1
  host[ANALYTICS_CACHE_VERSION_KEY] = next
  return next
}

// ============================================================================
// Utilidades de Fecha Laboral (America/Los_Angeles — 06:00 AM a 05:59 AM)
// ============================================================================

const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * Valida estrictamente un string `YYYY-MM-DD` verificando que represente una fecha real del calendario.
 */
export function isValidIsoDate(dateStr: string | null | undefined): dateStr is string {
  if (!dateStr || typeof dateStr !== 'string') return false
  const m = ISO_DATE_REGEX.exec(dateStr.trim())
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0))
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  )
}

/**
 * Calcula la fecha laboral oficial de Tacos Gavilan (`YYYY-MM-DD`) en `America/Los_Angeles`.
 * El día laboral inicia a las `06:00 AM` y termina a las `05:59:59 AM` del día siguiente.
 */
export function getGavilanBusinessDate(now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
    }).formatToParts(now)

    const map: Record<string, string> = {}
    for (const p of parts) {
      if (p.type !== 'literal') {
        map[p.type] = p.value
      }
    }

    const year = parseInt(map.year, 10)
    const month = parseInt(map.month, 10)
    const day = parseInt(map.day, 10)
    // En algunos motores ICU medianoche con hour12:false regresa "24"
    const hour = parseInt(map.hour, 10) % 24

    const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0))
    if (hour < 6) {
      dt.setUTCDate(dt.getUTCDate() - 1)
    }
    return dt.toISOString().slice(0, 10)
  } catch {
    return now.toISOString().slice(0, 10)
  }
}

/**
 * Desplaza una fecha `YYYY-MM-DD` en días calendario exactos (UTC mediodía para evitar drift DST).
 */
export function shiftBusinessDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
  dt.setUTCDate(dt.getUTCDate() + deltaDays)
  return dt.toISOString().slice(0, 10)
}

/**
 * Cuenta los días calendario inclusivos entre `startDate` y `endDate` (ej. mismo día = 1).
 */
export function countInclusiveDays(startDate: string, endDate: string): number {
  const [sy, sm, sd] = startDate.split('-').map(Number)
  const [ey, em, ed] = endDate.split('-').map(Number)
  const startMs = Date.UTC(sy, sm - 1, sd, 12, 0, 0)
  const endMs = Date.UTC(ey, em - 1, ed, 12, 0, 0)
  return Math.round((endMs - startMs) / 86_400_000) + 1
}

/**
 * Genera el arreglo cronológico ordenado de fechas `YYYY-MM-DD` desde `startDate` hasta `endDate`.
 */
export function enumerateBusinessDates(startDate: string, endDate: string): string[] {
  const dates: string[] = []
  const total = countInclusiveDays(startDate, endDate)
  const safeCap = Math.min(Math.max(0, total), APP_ANALYTICS_MAX_DAYS + 5)
  for (let i = 0; i < safeCap; i++) {
    dates.push(shiftBusinessDate(startDate, i))
  }
  return dates
}

export type ResolvedDateRangeResult =
  | {
      ok: true
      period: AppAnalyticsPeriod
      startDate: string
      endDate: string
      todayBusinessDate: string
      rangeDays: number
    }
  | {
      ok: false
      code: 'INVALID_DATE' | 'RANGE_TOO_LARGE'
      error: string
    }

/**
 * Resuelve y valida el rango de fechas laborales de `GET /api/mobile/analytics`
 * respetando el candado estricto `maxDays <= 95`.
 */
export function resolveAnalyticsDateRange(params: {
  period?: string | null
  startDate?: string | null
  endDate?: string | null
  now?: Date
}): ResolvedDateRangeResult {
  const todayBiz = getGavilanBusinessDate(params.now ?? new Date())
  const rawPeriod = (params.period || 'today').trim().toLowerCase()
  const rawStart = params.startDate?.trim() || ''
  const rawEnd = params.endDate?.trim() || ''

  let startDate = todayBiz
  let endDate = todayBiz
  let resolvedPeriod: AppAnalyticsPeriod = 'today'

  if (rawStart || rawEnd) {
    if (!isValidIsoDate(rawStart) || !isValidIsoDate(rawEnd)) {
      return {
        ok: false,
        code: 'INVALID_DATE',
        error: 'Both startDate and endDate must be valid YYYY-MM-DD calendar dates.',
      }
    }
    startDate = rawStart <= rawEnd ? rawStart : rawEnd
    endDate = rawStart <= rawEnd ? rawEnd : rawStart
    resolvedPeriod = (
      APP_ANALYTICS_PERIODS.includes(rawPeriod as AppAnalyticsPeriod)
        ? rawPeriod
        : 'custom'
    ) as AppAnalyticsPeriod
  } else if (rawPeriod === 'today') {
    resolvedPeriod = 'today'
    startDate = todayBiz
    endDate = todayBiz
  } else if (rawPeriod === 'yesterday') {
    resolvedPeriod = 'yesterday'
    startDate = shiftBusinessDate(todayBiz, -1)
    endDate = startDate
  } else if (rawPeriod === 'last_7' || rawPeriod === '7d') {
    resolvedPeriod = 'last_7'
    startDate = shiftBusinessDate(todayBiz, -6)
    endDate = todayBiz
  } else if (rawPeriod === '30d') {
    resolvedPeriod = 'custom'
    startDate = shiftBusinessDate(todayBiz, -29)
    endDate = todayBiz
  } else if (rawPeriod === 'week') {
    resolvedPeriod = 'week'
    const [y, m, d] = todayBiz.split('-').map(Number)
    const dow = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay() // 0=Sun, 1=Mon
    const diffToMon = dow === 0 ? -6 : 1 - dow
    startDate = shiftBusinessDate(todayBiz, diffToMon)
    endDate = todayBiz
  } else if (rawPeriod === 'last_week') {
    resolvedPeriod = 'last_week'
    const [y, m, d] = todayBiz.split('-').map(Number)
    const dow = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay()
    const diffToThisMon = dow === 0 ? -6 : 1 - dow
    startDate = shiftBusinessDate(todayBiz, diffToThisMon - 7)
    endDate = shiftBusinessDate(todayBiz, diffToThisMon - 1)
  } else if (rawPeriod === 'month') {
    resolvedPeriod = 'month'
    startDate = `${todayBiz.slice(0, 7)}-01`
    endDate = todayBiz
  } else if (rawPeriod === 'last_month') {
    resolvedPeriod = 'last_month'
    const [y, m] = todayBiz.split('-').map(Number)
    const prevMonthEnd = new Date(Date.UTC(y, m - 1, 0, 12, 0, 0)).toISOString().slice(0, 10)
    startDate = `${prevMonthEnd.slice(0, 7)}-01`
    endDate = prevMonthEnd
  } else if (rawPeriod === 'quarter') {
    resolvedPeriod = 'quarter'
    const [y, m] = todayBiz.split('-').map(Number)
    const qStartMonth = Math.floor((m - 1) / 3) * 3 + 1
    startDate = `${y}-${String(qStartMonth).padStart(2, '0')}-01`
    endDate = todayBiz
  } else if (rawPeriod === 'custom') {
    return {
      ok: false,
      code: 'INVALID_DATE',
      error: 'Custom period requires valid startDate and endDate query parameters (YYYY-MM-DD).',
    }
  } else {
    return {
      ok: false,
      code: 'INVALID_DATE',
      error: `Unsupported period value "${rawPeriod}".`,
    }
  }

  const rangeDays = countInclusiveDays(startDate, endDate)
  if (!Number.isFinite(rangeDays) || rangeDays < 1) {
    return {
      ok: false,
      code: 'INVALID_DATE',
      error: 'Invalid date range.',
    }
  }
  if (rangeDays > APP_ANALYTICS_MAX_DAYS) {
    return {
      ok: false,
      code: 'RANGE_TOO_LARGE',
      error: `Date range of ${rangeDays} days exceeds the maximum allowed window of ${APP_ANALYTICS_MAX_DAYS} days.`,
    }
  }

  return {
    ok: true,
    period: resolvedPeriod,
    startDate,
    endDate,
    todayBusinessDate: todayBiz,
    rangeDays,
  }
}

// ============================================================================
// Matemáticas Seguras (Cero NaN / Infinity) y Sanitización / Privacidad
// ============================================================================

/**
 * Calcula un porcentaje seguro protegido contra división entre cero, NaN e Infinity.
 */
export function safePercent(numerator: number, denominator: number, decimals = 1): number {
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    denominator <= 0 ||
    numerator <= 0
  ) {
    return 0
  }
  const factor = Math.pow(10, Math.max(0, Math.min(4, decimals)))
  const raw = (numerator / denominator) * 100
  if (!Number.isFinite(raw)) return 0
  return Math.round(raw * factor) / factor
}

/**
 * Redondea montos monetarios en USD a 2 decimales de forma segura.
 */
export function roundUsd(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.round(value * 100) / 100
}

/**
 * Sanitiza texto genérico de telemetría eliminando caracteres de control y etiquetas HTML.
 */
export function sanitizeTelemetryString(raw: unknown, maxLen = 120): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw
    .replace(/[\x00-\x1F\x7F<>]/g, '')
    .trim()
    .slice(0, maxLen)
  return clean.length > 0 ? clean : null
}

/**
 * Normaliza el nombre de pantalla para agrupar consistentemente (`home` -> `Home`, `stores` -> `Stores`).
 */
export function normalizeScreenName(raw: unknown): string | null {
  const clean = sanitizeTelemetryString(raw, 64)
  if (!clean) return null
  const lower = clean.toLowerCase().replace(/^\/+/, '').replace(/^tabs\//, '')
  const canonical: Record<string, string> = {
    index: 'Home',
    home: 'Home',
    inicio: 'Home',
    menu: 'Menu',
    stores: 'Stores',
    sucursales: 'Stores',
    locations: 'Stores',
    favorites: 'Favorites',
    favoritos: 'Favorites',
    account: 'Account',
    cuenta: 'Account',
    profile: 'Account',
    login: 'Login',
    auth: 'Login',
    fiesta: 'Fiesta Platter',
    'fiesta-platter': 'Fiesta Platter',
    fiesta_platter: 'Fiesta Platter',
    support: 'Support',
    ayuda: 'Support',
  }
  if (canonical[lower]) return canonical[lower]
  return clean
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
}

/**
 * Enmascara un correo electrónico para mostrarlo con privacidad en el panel gerencial.
 * Ej: `carlos@tacosgavilan.com` -> `c•••s@tacosgavilan.com`.
 */
export function maskEmailAddress(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const clean = raw.trim().toLowerCase()
  const atIdx = clean.indexOf('@')
  if (atIdx <= 0 || atIdx === clean.length - 1) return null
  const local = clean.slice(0, atIdx)
  const domain = clean.slice(atIdx + 1)
  if (local.length <= 1) {
    return `${local}•••@${domain}`
  }
  if (local.length === 2) {
    return `${local[0]}•••@${domain}`
  }
  return `${local[0]}•••${local[local.length - 1]}@${domain}`
}

/**
 * Enmascara un teléfono real de cliente e ignora el placeholder técnico `em_...`.
 * Ej: `+14243295019` -> `(•••) •••-5019`.
 */
export function maskPhoneNumber(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('em_')) return null
  const digits = trimmed.replace(/\D/g, '')
  if (digits.length < 4) return null
  const last4 = digits.slice(-4)
  return `(•••) •••-${last4}`
}

/**
 * Formatea un nombre corto amigable con privacidad (`Carlos P.`).
 */
export function maskPersonName(
  firstName: string | null | undefined,
  lastName: string | null | undefined
): string {
  const f = (firstName || '').trim()
  const l = (lastName || '').trim()
  if (!f && !l) return 'Cliente App'
  if (f && l) {
    return `${f.slice(0, 24)} ${l.charAt(0).toUpperCase()}.`
  }
  return (f || l).slice(0, 24)
}
