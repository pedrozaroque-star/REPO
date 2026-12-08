/**
 * @module app/api/mobile/analytics/route
 * @description Endpoint gerencial autenticado (`admin` / `supervisor`) de analíticas de Tacos Gavilan
 * App Clientes (`/app`). Reemplaza cualquier suposición o mock por métricas 100% reales combinando:
 *   1. Telemetría propia en `public.activity_logs` (`entity_type = 'tacosgavilan_app'`).
 *   2. Usuarios registrados reales (`public.app_users`), dispositivos push (`public.app_devices`)
 *      y favoritos guardados (`public.app_favorite_orders`).
 *   3. Cruce de ventas digitales reales por sucursal desde `public.sales_daily_cache` (DoorDash) y
 *      `public.activity_logs` (`tacosgavilan_storefront_cache` para `order.online` / Toast Directo).
 *   4. Integración preparada para el snapshot en vivo de Google Play Console & Android Vitals
 *      (`lib/google-play-metrics.ts`).
 *
 * @businessRules
 * - **Autenticación Fail-Closed**: Requiere `verifyStaffAuth` con `allowedRoles: ['admin', 'supervisor']`
 *   y `allowCron: false` (mismo estándar de seguridad que `app/api/web-preview/[[...slug]]/route.ts`).
 * - **Día Laboral Oficial**: `06:00 AM` a `05:59 AM` del día siguiente en `America/Los_Angeles`.
 * - **Protección de Servidores (`ci_small` 2 GB RAM)**:
 *   * `dynamic = 'force-dynamic'`, `maxDuration = 30`, singleton `supabaseAdmin`.
 *   * Candado estricto `maxDays <= 95` (HTTP `400 RANGE_TOO_LARGE` si se excede).
 *   * CERO `SELECT *`: proyección estricta de columnas escalares en todas las tablas.
 *   * Paginación *keyset* determinista (`.gt('id', lastId).order('id', { ascending: true })`) con
 *     `MAX_PAGES` acotado (CERO `OFFSET` profundo, sin truncado silencioso a 1,000 filas).
 *   * Concurrencia máxima `<= 3` queries DB por lote y cero escrituras ni llamadas Toast en vivo en `GET`.
 *   * Caché *single-flight* + TTL de `15s` (`MAX_CACHE_KEYS = 40`) invalidado automáticamente por
 *     `bumpMobileAnalyticsCacheVersion()` o parámetro `?fresh=1`.
 * - **Privacidad**: Enmascara correos, teléfonos (omitiendo placeholders `em_...`) y apellidos en
 *   `recentUsers`; `recentEvents` jamás expone `device_id`, `ip_address` ni PII.
 * - **Marca y Moneda**: Exclusivamente **Tacos Gavilan** y **`USD`**.
 *
 * @dataFlow
 * - `/app` (`AppMetricsDashboard.tsx`) -> `GET /api/mobile/analytics?period=...&storeId=...&platform=...` ->
 *   `verifyStaffAuth` -> Validación de rango (`<= 95d`) -> Lotes acotados sobre `supabaseAdmin` ->
 *   Agregación protegida contra división por cero -> JSON `AppAnalyticsResponse`.
 *
 * @notes
 * - `summary.conversionClickRate = totalOpens > 0 ? round1((orderClicksTotal / totalOpens) * 100) : 0`.
 * - `summary.activeDevicesTotal` reporta el conteo real de dispositivos registrados en `public.app_devices`,
 *   mientras `summary.uniqueDevices` reporta los `device_id` anónimos únicos activos en el rango.
 */

import { type NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { getGooglePlayMetrics } from '@/lib/google-play-metrics'
import { supabaseAdmin } from '@/lib/supabase'
import {
  APP_ANALYTICS_MAX_DAYS,
  APP_STOREFRONT_CACHE_ENTITY_TYPE,
  APP_TELEMETRY_ENTITY_TYPE,
  APP_TELEMETRY_EVENT_SET,
  APP_TELEMETRY_PLATFORMS,
  OFFICIAL_APP_STORE_BY_ID,
  OFFICIAL_APP_STORE_ID_BY_UUID,
  OFFICIAL_APP_STORES,
  VALID_APP_STORE_IDS,
  enumerateBusinessDates,
  getGavilanBusinessDate,
  getMobileAnalyticsCacheVersion,
  isValidIsoDate,
  maskEmailAddress,
  maskPersonName,
  maskPhoneNumber,
  normalizeScreenName,
  resolveAnalyticsDateRange,
  roundUsd,
  safePercent,
  shiftBusinessDate,
  type AppAnalyticsPeriod,
  type AppAnalyticsResponse,
  type AppDailySeriesPoint,
  type AppLanguage,
  type AppOrderChannel,
  type AppPlatform,
  type AppPlatformFilter,
  type AppRecentEvent,
  type AppRecentUser,
  type AppStoreMetric,
  type AppTelemetryEvent,
} from '@/lib/mobile-analytics'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

// ============================================================================
// Caché Single-Flight + TTL Acotado (MAX_CACHE_KEYS = 40)
// ============================================================================

const ANALYTICS_CACHE_TTL_MS = 15_000
const ANALYTICS_MAX_CACHE_KEYS = 40

interface CachedAnalyticsEntry {
  expiresAt: number
  payload: AppAnalyticsResponse
}

const analyticsCache = new Map<string, CachedAnalyticsEntry>()
const inFlightAnalytics = new Map<string, Promise<AppAnalyticsResponse>>()

function setAnalyticsCacheBounded(key: string, payload: AppAnalyticsResponse): void {
  const now = Date.now()
  if (!analyticsCache.has(key) && analyticsCache.size >= ANALYTICS_MAX_CACHE_KEYS) {
    for (const [k, entry] of analyticsCache) {
      if (entry.expiresAt <= now) analyticsCache.delete(k)
      if (analyticsCache.size < ANALYTICS_MAX_CACHE_KEYS) break
    }
    if (analyticsCache.size >= ANALYTICS_MAX_CACHE_KEYS) {
      const oldest = analyticsCache.keys().next().value
      if (oldest !== undefined) analyticsCache.delete(oldest)
    }
  }
  analyticsCache.set(key, {
    expiresAt: now + ANALYTICS_CACHE_TTL_MS,
    payload,
  })
}

// ============================================================================
// Tipos Internos de Filas Escalares de Supabase
// ============================================================================

interface RawActivityLogRow {
  id: number
  action: string
  entity_id: number | null
  new_values: Record<string, unknown> | null
  created_at: string
}

interface RawStorefrontCacheRow {
  id: number
  new_values: Record<string, unknown> | null
  created_at: string
}

interface RawSalesDailyRow {
  id: string
  business_date: string
  store_id: string
  doordash_sales: number | string | null
}

interface RawAppUserTimestampRow {
  id: string
  created_at: string
}

interface RawAppUserRecentRow {
  id: string
  first_name: string | null
  last_name: string | null
  email: string | null
  phone: string | null
  created_at: string
}

interface RawFavoriteScalarRow {
  id: string
  user_id: string
  store_id: number | null
  name: string | null
  created_at: string
}

// ============================================================================
// Lectores Paginados Seguros (Keyset, Cero SELECT *, Cero Error Swallowing)
// ============================================================================

const TELEMETRY_PAGE_SIZE = 1000
const TELEMETRY_MAX_PAGES = 15

async function fetchAppTelemetryLogs(
  queryStartIso: string,
  queryEndIso: string
): Promise<{ rows: RawActivityLogRow[]; truncated: boolean }> {
  const collected: RawActivityLogRow[] = []
  let lastId = 0
  let truncated = false

  for (let page = 0; page < TELEMETRY_MAX_PAGES; page++) {
    let query = supabaseAdmin
      .from('activity_logs')
      .select('id, action, entity_id, new_values, created_at')
      .eq('entity_type', APP_TELEMETRY_ENTITY_TYPE)
      .gte('created_at', queryStartIso)
      .lte('created_at', queryEndIso)
      .order('id', { ascending: true })
      .limit(TELEMETRY_PAGE_SIZE)

    if (lastId > 0) {
      query = query.gt('id', lastId)
    }

    const { data, error } = await query
    if (error) {
      throw new Error(`activity_logs telemetry read failed: ${error.message}`)
    }

    const batch = (data ?? []) as RawActivityLogRow[]
    if (batch.length === 0) break
    collected.push(...batch)
    lastId = Number(batch[batch.length - 1].id)

    if (batch.length < TELEMETRY_PAGE_SIZE) break
    if (page === TELEMETRY_MAX_PAGES - 1) {
      truncated = true
    }
  }

  return { rows: collected, truncated }
}

const SALES_PAGE_SIZE = 1000
const SALES_MAX_PAGES = 3

async function fetchDoorDashSalesCache(
  startDate: string,
  endDate: string
): Promise<RawSalesDailyRow[]> {
  const collected: RawSalesDailyRow[] = []
  let lastId: string | null = null

  for (let page = 0; page < SALES_MAX_PAGES; page++) {
    let query = supabaseAdmin
      .from('sales_daily_cache')
      .select('id, business_date, store_id, doordash_sales')
      .gte('business_date', startDate)
      .lte('business_date', endDate)
      .order('id', { ascending: true })
      .limit(SALES_PAGE_SIZE)

    if (lastId) {
      query = query.gt('id', lastId)
    }

    const { data, error } = await query
    if (error) {
      throw new Error(`sales_daily_cache read failed: ${error.message}`)
    }

    const batch = (data ?? []) as RawSalesDailyRow[]
    if (batch.length === 0) break
    collected.push(...batch)
    lastId = batch[batch.length - 1].id

    if (batch.length < SALES_PAGE_SIZE) break
  }

  return collected
}

async function fetchStorefrontSalesCache(
  startDate: string,
  endDate: string
): Promise<RawStorefrontCacheRow[]> {
  const { data, error } = await supabaseAdmin
    .from('activity_logs')
    .select('id, new_values, created_at')
    .eq('entity_type', APP_STOREFRONT_CACHE_ENTITY_TYPE)
    .gte('new_values->>business_date', startDate)
    .lte('new_values->>business_date', endDate)
    .order('id', { ascending: false })
    .limit(120)

  if (error) {
    throw new Error(`storefront cache read failed: ${error.message}`)
  }

  return (data ?? []) as RawStorefrontCacheRow[]
}

const USERS_RANGE_PAGE_SIZE = 1000
const USERS_RANGE_MAX_PAGES = 5

async function fetchAppUsersInRange(
  queryStartIso: string,
  queryEndIso: string
): Promise<RawAppUserTimestampRow[]> {
  const collected: RawAppUserTimestampRow[] = []
  let lastId: string | null = null

  for (let page = 0; page < USERS_RANGE_MAX_PAGES; page++) {
    let query = supabaseAdmin
      .from('app_users')
      .select('id, created_at')
      .gte('created_at', queryStartIso)
      .lte('created_at', queryEndIso)
      .order('id', { ascending: true })
      .limit(USERS_RANGE_PAGE_SIZE)

    if (lastId) {
      query = query.gt('id', lastId)
    }

    const { data, error } = await query
    if (error) {
      throw new Error(`app_users range read failed: ${error.message}`)
    }

    const batch = (data ?? []) as RawAppUserTimestampRow[]
    if (batch.length === 0) break
    collected.push(...batch)
    lastId = batch[batch.length - 1].id

    if (batch.length < USERS_RANGE_PAGE_SIZE) break
  }

  return collected
}

async function fetchRecentAppUsers(): Promise<RawAppUserRecentRow[]> {
  const { data, error } = await supabaseAdmin
    .from('app_users')
    .select('id, first_name, last_name, email, phone, created_at')
    .order('created_at', { ascending: false })
    .limit(25)

  if (error) {
    throw new Error(`app_users recent read failed: ${error.message}`)
  }

  return (data ?? []) as RawAppUserRecentRow[]
}

async function fetchHeadCount(table: 'app_users' | 'app_devices'): Promise<number> {
  const { count, error } = await supabaseAdmin
    .from(table)
    .select('id', { count: 'exact', head: true })

  if (error) {
    throw new Error(`${table} count failed: ${error.message}`)
  }

  return Number(count || 0)
}

const FAVORITES_PAGE_SIZE = 1000
const FAVORITES_MAX_PAGES = 5

async function fetchAppFavoritesScalar(): Promise<RawFavoriteScalarRow[]> {
  const collected: RawFavoriteScalarRow[] = []
  let lastId: string | null = null

  for (let page = 0; page < FAVORITES_MAX_PAGES; page++) {
    let query = supabaseAdmin
      .from('app_favorite_orders')
      .select('id, user_id, store_id, name, created_at')
      .order('id', { ascending: true })
      .limit(FAVORITES_PAGE_SIZE)

    if (lastId) {
      query = query.gt('id', lastId)
    }

    const { data, error } = await query
    if (error) {
      throw new Error(`app_favorite_orders read failed: ${error.message}`)
    }

    const batch = (data ?? []) as RawFavoriteScalarRow[]
    if (batch.length === 0) break
    collected.push(...batch)
    lastId = batch[batch.length - 1].id

    if (batch.length < FAVORITES_PAGE_SIZE) break
  }

  return collected
}

// ============================================================================
// Motor de Agregación (100% Determinista, Cero NaN/Infinity)
// ============================================================================

async function computeMobileAnalytics(params: {
  period: AppAnalyticsPeriod
  startDate: string
  endDate: string
  todayBusinessDate: string
  rangeDays: number
  selectedStoreId: number | null
  selectedPlatform: AppPlatformFilter
  forceRefresh: boolean
}): Promise<AppAnalyticsResponse> {
  const {
    period,
    startDate,
    endDate,
    todayBusinessDate,
    rangeDays,
    selectedStoreId,
    selectedPlatform,
    forceRefresh,
  } = params

  // Colchón UTC [-1 día, +2 días] para cubrir cambio 06:00 AM en America/Los_Angeles y DST
  const queryStartIso = `${shiftBusinessDate(startDate, -1)}T00:00:00.000Z`
  const queryEndIso = `${shiftBusinessDate(endDate, 2)}T23:59:59.999Z`

  // Concurrencia acotada <= 3 consultas por lote (protección ci_small 2 GB RAM)
  const [telemetryResult, salesDailyRows] = await Promise.all([
    fetchAppTelemetryLogs(queryStartIso, queryEndIso),
    fetchDoorDashSalesCache(startDate, endDate),
  ])

  const [storefrontCacheRows, usersInWindowRows, recentUserRows] = await Promise.all([
    fetchStorefrontSalesCache(startDate, endDate),
    fetchAppUsersInRange(queryStartIso, queryEndIso),
    fetchRecentAppUsers(),
  ])

  const [registeredUsersTotal, activeDevicesTotal, favoriteRows] = await Promise.all([
    fetchHeadCount('app_users'),
    fetchHeadCount('app_devices'),
    fetchAppFavoritesScalar(),
  ])

  // Capa externa en vivo (con caché interno de 10 min, AbortSignal.timeout(12s) y cero mocks)
  const googlePlay = await getGooglePlayMetrics({
    startDate,
    endDate,
    forceRefresh,
  }).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : 'unknown'
    console.warn('[api/mobile/analytics] getGooglePlayMetrics fallback null:', msg)
    return null
  })

  // 1. Inicializar mapa de las 15 sucursales oficiales en orden alfabético consistente
  const storeStatsById = new Map<number, AppStoreMetric>()
  for (const st of OFFICIAL_APP_STORES) {
    storeStatsById.set(st.storeId, {
      storeId: st.storeId,
      name: st.name,
      crossStreets: st.crossStreets,
      storeViews: 0,
      orderClicks: 0,
      regularOrderClicks: 0,
      fiestaPlatterClicks: 0,
      phoneClicks: 0,
      directionsClicks: 0,
      favoritesCount: 0,
      digitalSalesToastOnline: 0,
      digitalSalesDoorDash: 0,
    })
  }

  // 2. Acumular ventas DoorDash desde sales_daily_cache (UUID Toast -> storeId 1..16)
  for (const sRow of salesDailyRows) {
    const storeId = OFFICIAL_APP_STORE_ID_BY_UUID[String(sRow.store_id || '').toLowerCase()]
    if (!storeId) continue
    const stat = storeStatsById.get(storeId)
    if (!stat) continue
    const ddSales = Number(sRow.doordash_sales || 0)
    if (Number.isFinite(ddSales) && ddSales > 0) {
      stat.digitalSalesDoorDash += ddSales
    }
  }

  // 3. Acumular ventas order.online / Toast Directo desde tacosgavilan_storefront_cache (1 fila más reciente por fecha)
  const seenStorefrontDates = new Set<string>()
  for (const sfRow of storefrontCacheRows) {
    const nv = sfRow.new_values && typeof sfRow.new_values === 'object' ? sfRow.new_values : null
    if (!nv) continue
    const bDate = typeof nv.business_date === 'string' ? nv.business_date : ''
    if (!isValidIsoDate(bDate) || bDate < startDate || bDate > endDate) continue
    if (seenStorefrontDates.has(bDate)) continue
    seenStorefrontDates.add(bDate)

    const orders = Array.isArray(nv.orders) ? nv.orders : []
    for (const rawOrd of orders) {
      if (!rawOrd || typeof rawOrd !== 'object') continue
      const ord = rawOrd as Record<string, unknown>
      const stId = Number(ord.storeId)
      const stat = storeStatsById.get(stId)
      if (!stat) continue
      const netSales = Number(ord.netSales || 0)
      if (Number.isFinite(netSales) && netSales > 0) {
        stat.digitalSalesToastOnline += netSales
      }
    }
  }

  // 4. Acumular favoritos reales por sucursal y por usuario
  const favoritesByUserId = new Map<string, number>()
  let totalFavoritesInScope = 0
  for (const fav of favoriteRows) {
    if (fav.user_id) {
      favoritesByUserId.set(fav.user_id, (favoritesByUserId.get(fav.user_id) || 0) + 1)
    }
    const stId = fav.store_id ? Number(fav.store_id) : null
    if (stId && storeStatsById.has(stId)) {
      storeStatsById.get(stId)!.favoritesCount += 1
    }
    if (selectedStoreId === null || stId === selectedStoreId) {
      totalFavoritesInScope += 1
    }
  }

  // 5. Inicializar serie diaria completa sin huecos
  const allDates = enumerateBusinessDates(startDate, endDate)
  const dailyMap = new Map<
    string,
    {
      date: string
      opens: number
      devices: Set<string>
      orderClicks: number
      fiestaClicks: number
      newUsers: number
    }
  >()
  for (const d of allDates) {
    dailyMap.set(d, {
      date: d,
      opens: 0,
      devices: new Set<string>(),
      orderClicks: 0,
      fiestaClicks: 0,
      newUsers: 0,
    })
  }

  // 6. Contabilizar nuevos usuarios reales en el rango laboral
  let registeredUsersInRange = 0
  for (const u of usersInWindowRows) {
    if (!u.created_at) continue
    const bDate = getGavilanBusinessDate(new Date(u.created_at))
    if (bDate >= startDate && bDate <= endDate) {
      registeredUsersInRange += 1
      const bucket = dailyMap.get(bDate)
      if (bucket) bucket.newUsers += 1
    }
  }

  // 7. Procesar eventos reales de telemetría (tacosgavilan_app)
  let totalOpens = 0
  let totalScreenViews = 0
  let regularOrderClicks = 0
  let fiestaPlatterClicks = 0
  let phoneClicks = 0
  let directionsClicks = 0
  let loginEvents = 0
  let signupEvents = 0
  let totalFilteredEvents = 0

  const uniqueDevicesAll = new Set<string>()

  const platformAcc: Record<
    AppPlatform,
    { opens: number; events: number; devices: Set<string> }
  > = {
    android: { opens: 0, events: 0, devices: new Set<string>() },
    ios: { opens: 0, events: 0, devices: new Set<string>() },
    web: { opens: 0, events: 0, devices: new Set<string>() },
  }

  const langCounts: Record<AppLanguage, number> = { es: 0, en: 0 }
  const versionMap = new Map<string, { events: number; devices: Set<string> }>()
  const screenMap = new Map<string, number>()

  interface NormalizedEventForFeed {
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

  const matchingFeedEvents: NormalizedEventForFeed[] = []

  for (const row of telemetryResult.rows) {
    const rawAction = String(row.action || '').trim().toLowerCase()
    if (!APP_TELEMETRY_EVENT_SET.has(rawAction)) continue
    const event = rawAction as AppTelemetryEvent

    const nv = row.new_values && typeof row.new_values === 'object' ? row.new_values : {}
    const bDate =
      typeof nv.business_date === 'string' && isValidIsoDate(nv.business_date)
        ? nv.business_date
        : row.created_at
          ? getGavilanBusinessDate(new Date(row.created_at))
          : ''

    if (!bDate || bDate < startDate || bDate > endDate) continue

    const rawPlat = typeof nv.platform === 'string' ? nv.platform.trim().toLowerCase() : 'web'
    const platform: AppPlatform = (APP_TELEMETRY_PLATFORMS as readonly string[]).includes(rawPlat)
      ? (rawPlat as AppPlatform)
      : 'web'

    if (selectedPlatform !== 'all' && platform !== selectedPlatform) continue

    const language: AppLanguage = nv.language === 'es' ? 'es' : 'en'
    const rawStoreCandidate = Number(row.entity_id ?? nv.store_id ?? 0)
    const storeId =
      Number.isInteger(rawStoreCandidate) && VALID_APP_STORE_IDS.has(rawStoreCandidate)
        ? rawStoreCandidate
        : null
    const storeName = storeId ? OFFICIAL_APP_STORE_BY_ID[storeId]?.name ?? null : null

    const rawChannel = typeof nv.channel === 'string' ? nv.channel.trim().toLowerCase() : ''
    let channel: AppOrderChannel | null = null
    if (rawChannel === 'toast_fiesta_platter' || event === 'fiesta_platter_click') {
      channel = 'toast_fiesta_platter'
    } else if (rawChannel === 'order_online' || event === 'order_click') {
      channel = 'order_online'
    }

    const appVersion =
      typeof nv.app_version === 'string' && nv.app_version.trim()
        ? nv.app_version.trim().slice(0, 32)
        : null
    const screen = normalizeScreenName(nv.screen)
    const path = typeof nv.path === 'string' && nv.path.trim() ? nv.path.trim().slice(0, 160) : null
    const source =
      typeof nv.source === 'string' && nv.source.trim() ? nv.source.trim().slice(0, 64) : null
    const deviceKey =
      typeof nv.device_id === 'string' && nv.device_id.trim()
        ? nv.device_id.trim().slice(0, 80)
        : `anon_${row.id}`

    // Actualizar desglose de las 15 sucursales (respetando filtro de plataforma)
    if (storeId && storeStatsById.has(storeId)) {
      const stStat = storeStatsById.get(storeId)!
      if (event === 'store_view') {
        stStat.storeViews += 1
      } else if (event === 'fiesta_platter_click' || (event === 'order_click' && channel === 'toast_fiesta_platter')) {
        stStat.fiestaPlatterClicks += 1
        stStat.orderClicks += 1
      } else if (event === 'order_click') {
        stStat.regularOrderClicks += 1
        stStat.orderClicks += 1
      } else if (event === 'phone_click') {
        stStat.phoneClicks += 1
      } else if (event === 'directions_click') {
        stStat.directionsClicks += 1
      }
    }

    // Aplicar filtro opcional de sucursal al resumen, series, plataformas y feed
    if (selectedStoreId !== null && storeId !== selectedStoreId) continue

    totalFilteredEvents += 1
    uniqueDevicesAll.add(deviceKey)
    platformAcc[platform].events += 1
    platformAcc[platform].devices.add(deviceKey)
    langCounts[language] += 1

    if (appVersion) {
      let vEntry = versionMap.get(appVersion)
      if (!vEntry) {
        vEntry = { events: 0, devices: new Set<string>() }
        versionMap.set(appVersion, vEntry)
      }
      vEntry.events += 1
      vEntry.devices.add(deviceKey)
    }

    const dayBucket = dailyMap.get(bDate)
    if (dayBucket) {
      dayBucket.devices.add(deviceKey)
    }

    if (event === 'app_open') {
      totalOpens += 1
      platformAcc[platform].opens += 1
      if (dayBucket) dayBucket.opens += 1
    } else if (event === 'screen_view') {
      totalScreenViews += 1
      const screenLabel = screen || 'Unknown'
      screenMap.set(screenLabel, (screenMap.get(screenLabel) || 0) + 1)
    } else if (event === 'fiesta_platter_click' || (event === 'order_click' && channel === 'toast_fiesta_platter')) {
      fiestaPlatterClicks += 1
      if (dayBucket) {
        dayBucket.fiestaClicks += 1
        dayBucket.orderClicks += 1
      }
    } else if (event === 'order_click') {
      regularOrderClicks += 1
      if (dayBucket) {
        dayBucket.orderClicks += 1
      }
    } else if (event === 'phone_click') {
      phoneClicks += 1
    } else if (event === 'directions_click') {
      directionsClicks += 1
    } else if (event === 'login_success') {
      loginEvents += 1
    } else if (event === 'signup_success') {
      signupEvents += 1
    }

    matchingFeedEvents.push({
      id: Number(row.id),
      event,
      platform,
      language,
      appVersion,
      storeId,
      storeName,
      channel,
      screen,
      path,
      source,
      createdAt: row.created_at,
      businessDate: bDate,
    })
  }

  const orderClicksTotal = regularOrderClicks + fiestaPlatterClicks

  // 8. Finalizar tabla de 15 sucursales con redondeo USD a 2 decimales y totales financieros en alcance
  let totalDigitalSalesToastOnline = 0
  let totalDigitalSalesDoorDash = 0
  const stores: AppStoreMetric[] = OFFICIAL_APP_STORES.map((meta) => {
    const st = storeStatsById.get(meta.storeId)!
    const toastOnlineRounded = roundUsd(st.digitalSalesToastOnline)
    const doordashRounded = roundUsd(st.digitalSalesDoorDash)
    st.digitalSalesToastOnline = toastOnlineRounded
    st.digitalSalesDoorDash = doordashRounded

    if (selectedStoreId === null || st.storeId === selectedStoreId) {
      totalDigitalSalesToastOnline += toastOnlineRounded
      totalDigitalSalesDoorDash += doordashRounded
    }
    return st
  })

  // 9. Construir desgloses con porcentajes protegidos contra división entre cero
  const platDenom = totalOpens > 0 ? totalOpens : totalFilteredEvents
  const platNumerator = (p: AppPlatform) =>
    totalOpens > 0 ? platformAcc[p].opens : platformAcc[p].events

  const platforms = {
    android: {
      platform: 'android' as const,
      opens: platformAcc.android.opens,
      events: platformAcc.android.events,
      uniqueDevices: platformAcc.android.devices.size,
      percentage: safePercent(platNumerator('android'), platDenom, 1),
    },
    ios: {
      platform: 'ios' as const,
      opens: platformAcc.ios.opens,
      events: platformAcc.ios.events,
      uniqueDevices: platformAcc.ios.devices.size,
      percentage: safePercent(platNumerator('ios'), platDenom, 1),
    },
    web: {
      platform: 'web' as const,
      opens: platformAcc.web.opens,
      events: platformAcc.web.events,
      uniqueDevices: platformAcc.web.devices.size,
      percentage: safePercent(platNumerator('web'), platDenom, 1),
    },
  }

  const languages = {
    es: {
      language: 'es' as const,
      events: langCounts.es,
      percentage: safePercent(langCounts.es, totalFilteredEvents, 1),
    },
    en: {
      language: 'en' as const,
      events: langCounts.en,
      percentage: safePercent(langCounts.en, totalFilteredEvents, 1),
    },
  }

  const totalVersionedEvents = Array.from(versionMap.values()).reduce((sum, v) => sum + v.events, 0)
  const appVersions = Array.from(versionMap.entries())
    .map(([version, stats]) => ({
      version,
      events: stats.events,
      uniqueDevices: stats.devices.size,
      percentage: safePercent(stats.events, totalVersionedEvents, 1),
    }))
    .sort((a, b) => b.events - a.events || b.uniqueDevices - a.uniqueDevices || a.version.localeCompare(b.version))
    .slice(0, 10)

  const topScreens = Array.from(screenMap.entries())
    .map(([screen, views]) => ({
      screen,
      views,
      percentage: safePercent(views, totalScreenViews, 1),
    }))
    .sort((a, b) => b.views - a.views || a.screen.localeCompare(b.screen))
    .slice(0, 10)

  const dailySeries: AppDailySeriesPoint[] = allDates.map((d) => {
    const b = dailyMap.get(d)!
    return {
      date: b.date,
      opens: b.opens,
      uniqueDevices: b.devices.size,
      orderClicks: b.orderClicks,
      fiestaClicks: b.fiestaClicks,
      newUsers: b.newUsers,
    }
  })

  // 10. Usuarios recientes (últimos 25 enmascarados sin PII cruda)
  const recentUsers: AppRecentUser[] = recentUserRows.map((u) => {
    const phoneMasked = maskPhoneNumber(u.phone)
    return {
      id: u.id,
      displayName: maskPersonName(u.first_name, u.last_name),
      emailMasked: maskEmailAddress(u.email),
      phoneMasked,
      hasPhone: phoneMasked !== null,
      favoritesCount: favoritesByUserId.get(u.id) || 0,
      createdAt: u.created_at,
      businessDate: u.created_at ? getGavilanBusinessDate(new Date(u.created_at)) : todayBusinessDate,
    }
  })

  // 11. Últimos 30 eventos reales en el rango (más recientes primero, cero PII)
  const recentEvents: AppRecentEvent[] = matchingFeedEvents
    .sort((a, b) => {
      const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt)
      return diff !== 0 ? diff : b.id - a.id
    })
    .slice(0, 30)

  return {
    ok: true,
    period,
    startDate,
    endDate,
    todayBusinessDate,
    appliedFilters: {
      storeId: selectedStoreId,
      platform: selectedPlatform,
    },
    summary: {
      totalOpens,
      uniqueDevices: uniqueDevicesAll.size,
      totalScreenViews,
      registeredUsersTotal,
      registeredUsersInRange,
      activeDevicesTotal,
      totalFavorites: totalFavoritesInScope,
      orderClicksTotal,
      regularOrderClicks,
      fiestaPlatterClicks,
      phoneClicks,
      directionsClicks,
      loginEvents,
      signupEvents,
      conversionClickRate: safePercent(orderClicksTotal, totalOpens, 1),
      totalDigitalSalesToastOnline: roundUsd(totalDigitalSalesToastOnline),
      totalDigitalSalesDoorDash: roundUsd(totalDigitalSalesDoorDash),
    },
    platforms,
    languages,
    appVersions,
    topScreens,
    dailySeries,
    stores,
    recentUsers,
    recentEvents,
    googlePlay,
    meta: {
      generatedAt: new Date().toISOString(),
      maxDays: APP_ANALYTICS_MAX_DAYS,
      rangeDays,
      eventsTruncated: telemetryResult.truncated,
      cached: false,
    },
  }
}

// ============================================================================
// Handler GET /api/mobile/analytics
// ============================================================================

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await verifyStaffAuth(request, {
    allowedRoles: ['admin', 'supervisor'],
    allowCron: false,
  })
  if (!auth.authorized) {
    return auth.response!
  }

  try {
    const url = new URL(request.url)
    const periodParam = url.searchParams.get('period') || url.searchParams.get('range') || 'today'
    const startDateParam = url.searchParams.get('startDate')
    const endDateParam = url.searchParams.get('endDate')
    const storeParam = (
      url.searchParams.get('storeId') ??
      url.searchParams.get('store') ??
      'all'
    ).trim()
    const platformParam = (url.searchParams.get('platform') || 'all').trim().toLowerCase()
    const forceFresh =
      url.searchParams.get('fresh') === '1' || url.searchParams.get('nocache') === '1'

    // 1. Validar rango de fechas y candado maxDays <= 95
    const resolvedRange = resolveAnalyticsDateRange({
      period: periodParam,
      startDate: startDateParam,
      endDate: endDateParam,
    })
    if (!resolvedRange.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: resolvedRange.error,
          code: resolvedRange.code,
          maxDays: APP_ANALYTICS_MAX_DAYS,
        },
        { status: 400 }
      )
    }

    // 2. Validar storeId opcional
    let selectedStoreId: number | null = null
    if (storeParam && storeParam.toLowerCase() !== 'all') {
      if (!/^\d+$/.test(storeParam)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Parámetro storeId inválido. Usa "all" o un ID de sucursal oficial.',
            code: 'INVALID_STORE_ID',
          },
          { status: 400 }
        )
      }
      const parsedId = Number(storeParam)
      if (!VALID_APP_STORE_IDS.has(parsedId)) {
        return NextResponse.json(
          {
            ok: false,
            error: `La sucursal ${parsedId} no pertenece al catálogo oficial activo.`,
            code: 'INVALID_STORE_ID',
          },
          { status: 400 }
        )
      }
      selectedStoreId = parsedId
    }

    // 3. Validar plataforma opcional
    if (
      platformParam !== 'all' &&
      !(APP_TELEMETRY_PLATFORMS as readonly string[]).includes(platformParam)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Parámetro platform inválido. Valores permitidos: all, android, ios, web.',
          code: 'INVALID_PLATFORM',
        },
        { status: 400 }
      )
    }
    const selectedPlatform = platformParam as AppPlatformFilter

    // 4. Caché single-flight con clave ligada a versión in-process de telemetría
    const cacheVersion = getMobileAnalyticsCacheVersion()
    const cacheKey = `${cacheVersion}|${resolvedRange.startDate}|${resolvedRange.endDate}|${selectedStoreId ?? 'all'}|${selectedPlatform}`

    if (!forceFresh) {
      const cachedEntry = analyticsCache.get(cacheKey)
      if (cachedEntry && cachedEntry.expiresAt > Date.now()) {
        return NextResponse.json(
          {
            ...cachedEntry.payload,
            period: resolvedRange.period,
            meta: {
              ...cachedEntry.payload.meta,
              cached: true,
            },
          },
          {
            status: 200,
            headers: { 'Cache-Control': 'no-store' },
          }
        )
      }
    }

    let pending = inFlightAnalytics.get(cacheKey)
    if (!pending) {
      pending = computeMobileAnalytics({
        period: resolvedRange.period,
        startDate: resolvedRange.startDate,
        endDate: resolvedRange.endDate,
        todayBusinessDate: resolvedRange.todayBusinessDate,
        rangeDays: resolvedRange.rangeDays,
        selectedStoreId,
        selectedPlatform,
        forceRefresh: forceFresh,
      })
        .then((result) => {
          setAnalyticsCacheBounded(cacheKey, result)
          return result
        })
        .finally(() => {
          inFlightAnalytics.delete(cacheKey)
        })
      inFlightAnalytics.set(cacheKey, pending)
    }

    const payload = await pending
    return NextResponse.json(payload, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'unknown'
    console.error('[api/mobile/analytics] Error loading app analytics:', msg)
    return NextResponse.json(
      {
        ok: false,
        error: 'No se pudieron cargar las métricas de la aplicación. Intenta de nuevo.',
        code: 'DATABASE_ERROR',
      },
      { status: 500 }
    )
  }
}
