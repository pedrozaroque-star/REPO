/**
 * @module lib/google-play-metrics
 * @description Cliente servidor unificado de métricas de Google Play Store, Google Play Console
 * (Android Vitals / Play Developer Reporting API v1beta1, Android Publisher API v3, GCS Bulk Reports Export)
 * y Google Analytics 4 (Data API v1beta) para la app oficial **Tacos Gavilan** (`com.tacosgavilan.mobile`).
 *
 * @businessRules
 * - **Cero mocks ni datos inventados**: Si una API oficial de Google no tiene credenciales vinculadas o
 *   Google Play aún no reporta un campo (p. ej. calificación en una app recién publicada), regresa `null`
 *   y `apiConnected: false` con la lista exacta de configuración faltante (`missingConfig`).
 * - **Capa 1 (En vivo sin credenciales)**: Consulta la ficha pública real de Google Play Store
 *   (`play.google.com/store/apps/details?id=com.tacosgavilan.mobile`) para obtener estado de publicación,
 *   versión publicada, SDK objetivo/mínimo, fecha de actualización, notas de versión, insignia de descargas,
 *   calificación promedio, histograma de estrellas y conteo de reseñas.
 * - **Capa 2 (Service Account RS256 nativo con `node:crypto`)**: Firma aserciones JWT OAuth2 sin
 *   dependencias pesadas externas usando `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` (o `GOOGLE_SERVICE_ACCOUNT_JSON` /
 *   `GOOGLE_PLAY_SERVICE_ACCOUNT_PATH` / `GOOGLE_APPLICATION_CREDENTIALS`) para consultar:
 *     1) **Android Vitals** (`playdeveloperreporting.googleapis.com/v1beta1`): `crashRate`, `userPerceivedCrashRate`,
 *        `anrRate`, `userPerceivedAnrRate`, `slowStartRate`, `slowRenderingRate`, `lmkRate`, `excessiveWakeupRate`,
 *        `stuckBackgroundWakelockRate` y top `errorIssues`.
 *     2) **Android Publisher v3** (`androidpublisher.googleapis.com/androidpublisher/v3`): track de producción
 *        (versión, `versionCode`, estado, porcentaje de *rollout*) y reseñas reales de usuarios.
 *     3) **GCS Bulk Reports Export** (`GOOGLE_PLAY_GCS_BUCKET` = `pubsite_prod_rev_*`): descargas CSV mensuales
 *        (decodificación UTF-16LE / UTF-8) para `installs`, `uninstalls`, `upgrades`, `activeDevices`,
 *        `storeListingVisitors`, `storeListingAcquisitions` y `conversionRatePct`.
 * - **Capa 3 (Opcional GA4)**: Si existe `GA4_PROPERTY_ID` + Service Account con permiso `analytics.readonly`,
 *   consulta `analyticsdata.googleapis.com/v1beta` para usuarios activos, sesiones y vistas de pantalla.
 * - **Protección de servidores y cuota**: Toda petición externa usa `AbortSignal.timeout(12000)`,
 *   concurrencia acotada (`<= 2`) y caché en memoria con TTL de `10 minutos` (máximo 24 entradas).
 * - **Marca y moneda**: Exclusivamente **Tacos Gavilan** (`USD`).
 *
 * @dataFlow
 * - `GET /api/mobile/analytics` -> `getGooglePlayMetrics({ startDate, endDate, forceRefresh })`
 *   -> Caché en memoria (10 min TTL) -> Capa 1 (Google Play Store público) + Capa 2 (Google APIs vía JWT RS256)
 *   + Capa 3 (GA4 opcional) -> `GooglePlayMetricsSnapshot`.
 *
 * @notes
 * - `ds:5` de Google Play Store utiliza serialización protobuf dispersa: los campos >111 pueden venir en índices
 *   densos del arreglo (`root[140]`) o en un objeto final desbordado por número de campo 1-indexed (`tail["141"]`).
 *   El helper `getProtoField(root, zeroBasedIndex)` soporta ambos formatos automáticamente.
 * - Auditoría real de credenciales (2026-12-07): `.env.local` contiene `GOOGLE_REFRESH_TOKEN` únicamente con
 *   scope `https://www.googleapis.com/auth/business.manage` (Google Business Profile); no existe todavía
 *   `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`, `GOOGLE_PLAY_GCS_BUCKET` ni `GA4_PROPERTY_ID`. `tacosgavilan.com`
 *   tiene embebido `GTM-WW2N58Z`.
 * - Para importar solo tipos desde archivos cliente/isomórficos (como `lib/mobile-analytics.ts`), usar
 *   `import type { GooglePlayMetricsSnapshot } from '@/lib/google-play-metrics'`.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'

// ============================================================================
// Constantes Oficiales — Tacos Gavilan en Google Play
// ============================================================================

export const GOOGLE_PLAY_PACKAGE_NAME = 'com.tacosgavilan.mobile' as const
export const GOOGLE_PLAY_DEVELOPER_ID = '6256417699767812078' as const
export const GOOGLE_PLAY_APP_ID = '4975972200539868998' as const
export const GOOGLE_PLAY_STORE_URL =
  `https://play.google.com/store/apps/details?id=${GOOGLE_PLAY_PACKAGE_NAME}` as const
export const GOOGLE_PLAY_CONSOLE_URL =
  `https://play.google.com/console/developers/${GOOGLE_PLAY_DEVELOPER_ID}/app/${GOOGLE_PLAY_APP_ID}/app-dashboard?authuser=carlos@tacosgavilan.com` as const

export const GOOGLE_PLAY_FETCH_TIMEOUT_MS = 12_000
export const GOOGLE_PLAY_CACHE_TTL_MS = 10 * 60 * 1000 // 10 minutos
export const GOOGLE_PLAY_CACHE_TTL_SECONDS = 600
const GOOGLE_PLAY_MAX_CACHE_ENTRIES = 24
const GOOGLE_PLAY_MAX_GCS_MONTHS = 4

/** Umbrales oficiales de "bad behavior" (mal comportamiento) de Android Vitals en Google Play Console (%). */
export const ANDROID_VITALS_THRESHOLDS_PCT = {
  userPerceivedCrashRate: 1.09,
  userPerceivedAnrRate: 0.47,
  excessiveWakeupRate: 0.1,
  stuckBackgroundWakelockRate: 0.1,
} as const

/** Contenedor Google Tag Manager verificado en el sitio público `tacosgavilan.com` (solo referencia). */
const DETECTED_PUBLIC_WEB_GTM_ID = 'GTM-WW2N58Z'

// OAuth 2.0 Scopes oficiales de Google
const SCOPE_PLAY_REPORTING = 'https://www.googleapis.com/auth/playdeveloperreporting'
const SCOPE_ANDROID_PUBLISHER = 'https://www.googleapis.com/auth/androidpublisher'
const SCOPE_GCS_READ_ONLY = 'https://www.googleapis.com/auth/devstorage.read_only'
const SCOPE_GA4_READ_ONLY = 'https://www.googleapis.com/auth/analytics.readonly'

// ============================================================================
// Tipos Exportados (Contrato para API y UI)
// ============================================================================

export interface GooglePlayMetricsQuery {
  /** Fecha inicio inclusiva `YYYY-MM-DD`. */
  startDate: string
  /** Fecha fin inclusiva `YYYY-MM-DD`. */
  endDate: string
  /** Paquete Android (por defecto `com.tacosgavilan.mobile`). */
  packageName?: string
  /** Si es `true`, ignora el caché en memoria de 10 minutos y consulta en vivo. */
  forceRefresh?: boolean
}

export interface GooglePlayRatingHistogram {
  1: number
  2: number
  3: number
  4: number
  5: number
}

/** Capa 1: Metadatos públicos reales en vivo desde Google Play Store (cero credenciales requeridas). */
export interface GooglePlayStorePublicListing {
  fetched: boolean
  published: boolean | null
  httpStatus: number | null
  packageName: string
  storeUrl: string
  consoleUrl: string
  title: string | null
  developerName: string | null
  developerId: string | null
  category: string | null
  contentRating: string | null
  priceText: string | null
  version: string | null
  targetSdk: number | null
  minAndroidVersion: string | null
  releasedOn: string | null
  releasedAtIso: string | null
  updatedOn: string | null
  updatedAtIso: string | null
  whatsNew: string | null
  downloadsBadge: string | null
  minInstalls: number | null
  publicInstallsExact: number | null
  averageRating: number | null
  displayRating: string | null
  ratingsCount: number | null
  reviewsCount: number | null
  ratingHistogram: GooglePlayRatingHistogram | null
  iconUrl: string | null
  privacyPolicyUrl: string | null
  error: string | null
}

export interface GooglePlayVitalMetric {
  /** Porcentaje en escala 0..100 (ej. `0.42` = `0.42%`) o `null` si Google no tiene datos aún. */
  ratePct: number | null
  /** Promedio móvil ponderado de 28 días en escala 0..100, o `null`. */
  rate28dPct: number | null
  /** Usuarios distintos evaluados en el periodo. */
  distinctUsers: number | null
  /** Umbral oficial de mal comportamiento de Google Play (escala 0..100), si aplica. */
  badBehaviorThresholdPct: number | null
  /** `true` si la tasa supera el umbral oficial de Google Play; `null` si no hay datos/umbral. */
  exceedsThreshold: boolean | null
}

export interface GooglePlayErrorIssue {
  id: string
  type: 'CRASH' | 'ANR' | 'UNKNOWN'
  cause: string | null
  location: string | null
  distinctUsers: number | null
  errorReportCount: number | null
  firstAppVersion: string | null
  lastAppVersion: string | null
  issueUri: string | null
}

/** Capa 2A: Google Play Developer Reporting API v1beta1 (Android Vitals). */
export interface GooglePlayVitalsData {
  connected: boolean
  freshnessDate: string | null
  crashRate: GooglePlayVitalMetric | null
  userPerceivedCrashRate: GooglePlayVitalMetric | null
  anrRate: GooglePlayVitalMetric | null
  userPerceivedAnrRate: GooglePlayVitalMetric | null
  slowStartRate: GooglePlayVitalMetric | null
  slowRenderingRate: GooglePlayVitalMetric | null
  lmkRate: GooglePlayVitalMetric | null
  excessiveWakeupRate: GooglePlayVitalMetric | null
  stuckBackgroundWakelockRate: GooglePlayVitalMetric | null
  topErrorIssues: GooglePlayErrorIssue[]
  error: string | null
}

export interface GooglePlayTrackRelease {
  track: string
  status: string | null
  versionName: string | null
  versionCodes: number[]
  rolloutFraction: number | null
  releaseNotes: string | null
}

export interface GooglePlayReviewItem {
  reviewId: string
  authorName: string | null
  starRating: number | null
  comment: string | null
  lastModifiedIso: string | null
  appVersionName: string | null
  appVersionCode: number | null
  device: string | null
  androidOsVersion: number | null
  developerReply: string | null
  developerReplyIso: string | null
}

/** Capa 2B: Google Play Android Publisher API v3 (Tracks + Reviews). */
export interface GooglePlayPublisherData {
  connected: boolean
  productionTrack: GooglePlayTrackRelease | null
  tracks: GooglePlayTrackRelease[]
  reviews: GooglePlayReviewItem[]
  reviewsCountFetched: number
  error: string | null
}

export interface GooglePlayGcsDailyPoint {
  date: string
  installs: number
  uninstalls: number
  upgrades: number
  activeDevices: number | null
  storeListingVisitors: number | null
  storeListingAcquisitions: number | null
}

/** Capa 2C: Google Play Console GCS Export (`pubsite_prod_rev_*`). */
export interface GooglePlayGcsStatsData {
  connected: boolean
  bucket: string | null
  installs: number | null
  uninstalls: number | null
  upgrades: number | null
  activeDevices: number | null
  currentDeviceInstalls: number | null
  storeListingVisitors: number | null
  storeListingAcquisitions: number | null
  conversionRatePct: number | null
  dailySeries: GooglePlayGcsDailyPoint[]
  filesParsed: string[]
  error: string | null
}

/** Capa 3 (Opcional): Google Analytics 4 Data API v1beta. */
export interface GoogleAnalytics4Data {
  connected: boolean
  propertyId: string | null
  detectedWebGtmId: string | null
  activeUsers: number | null
  newUsers: number | null
  sessions: number | null
  screenPageViews: number | null
  engagedSessions: number | null
  engagementRatePct: number | null
  averageSessionDurationSec: number | null
  missingConfig: string[]
  error: string | null
}

export interface GooglePlayUnlockableMetric {
  id: string
  source: 'play_public_store' | 'play_reporting' | 'play_publisher' | 'play_gcs_export' | 'ga4'
  metricKey: string
  titleEs: string
  titleEn: string
  descriptionEs: string
  descriptionEn: string
  availableNow: boolean
  requiredEnv: string[]
}

export interface GooglePlayCredentialsAudit {
  serviceAccountConfigured: boolean
  serviceAccountSourceEnv: string | null
  serviceAccountEmailHint: string | null
  gcsBucketConfigured: boolean
  ga4PropertyConfigured: boolean
  existingGoogleOAuthDetected: boolean
  existingGoogleOAuthNote: string
}

/** Snapshot completo devuelto por `getGooglePlayMetrics` y embebido en `GET /api/mobile/analytics`. */
export interface GooglePlayMetricsSnapshot {
  packageName: string
  developerId: string
  appId: string
  startDate: string
  endDate: string
  fetchedAt: string
  cached: boolean
  cacheTtlSeconds: number
  /** `true` solo si al menos una API oficial autenticada de Google Play Console respondió OK. */
  apiConnected: boolean
  /** Variables de entorno faltantes para habilitar las APIs de Google Play Console. */
  missingConfig: string[]
  /** Auditoría transparente (sin secretos) de credenciales Google detectadas en el entorno. */
  credentialsAudit: GooglePlayCredentialsAudit
  /** Capa 1: Ficha pública real en Google Play Store (en vivo sin credenciales). */
  storeListing: GooglePlayStorePublicListing
  /** Capa 2A: Android Vitals (Play Developer Reporting API v1beta1). */
  vitals: GooglePlayVitalsData
  /** Capa 2B: Releases/Tracks y Reseñas (Android Publisher API v3). */
  publisher: GooglePlayPublisherData
  /** Capa 2C: Exportación mensual CSV de Play Console en GCS (`pubsite_prod_rev_*`). */
  gcsStats: GooglePlayGcsStatsData
  /** Capa 3 (Opcional): Google Analytics 4 Data API v1beta. */
  ga4: GoogleAnalytics4Data
  /** Catálogo completo de mediciones que entrega Google y su estado actual de disponibilidad. */
  unlockableMetrics: GooglePlayUnlockableMetric[]
}

// ============================================================================
// Caché en Memoria (TTL 10 min + Tokens OAuth JWT)
// ============================================================================

interface CachedSnapshotEntry {
  expiresAt: number
  snapshot: GooglePlayMetricsSnapshot
}

interface CachedAccessTokenEntry {
  token: string
  expiresAt: number
}

const SNAPSHOT_CACHE_KEY = '__tegGooglePlayMetricsCache_v1'
const TOKEN_CACHE_KEY = '__tegGooglePlayTokenCache_v1'

function getSnapshotCache(): Map<string, CachedSnapshotEntry> {
  const host = globalThis as unknown as Record<string, unknown>
  let map = host[SNAPSHOT_CACHE_KEY] as Map<string, CachedSnapshotEntry> | undefined
  if (!map) {
    map = new Map<string, CachedSnapshotEntry>()
    host[SNAPSHOT_CACHE_KEY] = map
  }
  return map
}

function getTokenCache(): Map<string, CachedAccessTokenEntry> {
  const host = globalThis as unknown as Record<string, unknown>
  let map = host[TOKEN_CACHE_KEY] as Map<string, CachedAccessTokenEntry> | undefined
  if (!map) {
    map = new Map<string, CachedAccessTokenEntry>()
    host[TOKEN_CACHE_KEY] = map
  }
  return map
}

/** Limpia el caché en memoria del módulo (útil para pruebas o invalidación manual). */
export function clearGooglePlayMetricsCache(): void {
  getSnapshotCache().clear()
}

// ============================================================================
// Utilidades Generales (Fechas, Matemáticas Seguras, Concurrencia, HTML/CSV)
// ============================================================================

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

interface SimpleDateParts {
  year: number
  month: number
  day: number
}

function parseIsoDate(dateStr: string): SimpleDateParts | null {
  const m = ISO_DATE_RE.exec((dateStr || '').trim())
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0))
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null
  }
  return { year, month, day }
}

function formatDateParts(p: SimpleDateParts): string {
  const y = String(p.year).padStart(4, '0')
  const m = String(p.month).padStart(2, '0')
  const d = String(p.day).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function shiftDateParts(p: SimpleDateParts, deltaDays: number): SimpleDateParts {
  const dt = new Date(Date.UTC(p.year, p.month - 1, p.day + deltaDays, 12, 0, 0))
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  }
}

function compareDateParts(a: SimpleDateParts, b: SimpleDateParts): number {
  if (a.year !== b.year) return a.year - b.year
  if (a.month !== b.month) return a.month - b.month
  return a.day - b.day
}

function getTodayPacificIso(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date())
    const y = parts.find((p) => p.type === 'year')?.value
    const m = parts.find((p) => p.type === 'month')?.value
    const d = parts.find((p) => p.type === 'day')?.value
    if (y && m && d) return `${y}-${m}-${d}`
  } catch {
    // fallback UTC below
  }
  return new Date().toISOString().slice(0, 10)
}

function roundTo(value: number, decimals: number): number | null {
  if (!Number.isFinite(value)) return null
  const factor = Math.pow(10, decimals)
  return Math.round(value * factor) / factor
}

function safePercent(numerator: number, denominator: number, decimals = 2): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return null
  }
  return roundTo((numerator / denominator) * 100, decimals)
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null
  }
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(/,/g, '')
    if (!cleaned) return null
    const parsed = Number(cleaned)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>
    if (obj.decimalValue && typeof obj.decimalValue === 'object') {
      return toFiniteNumber((obj.decimalValue as Record<string, unknown>).value)
    }
    if ('value' in obj) {
      return toFiniteNumber(obj.value)
    }
  }
  return null
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec)
      return Number.isFinite(code) ? String.fromCharCode(code) : ''
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function maskEmailForAudit(email: string): string {
  const trimmed = email.trim()
  const at = trimmed.indexOf('@')
  if (at <= 2) return '***@***'
  return `${trimmed.slice(0, 3)}***${trimmed.slice(at)}`
}

/** Ejecutor con límite estricto de concurrencia (respeta regla <= 2 llamadas externas simultáneas). */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const limit = Math.max(1, Math.min(concurrency, items.length || 1))

  async function runWorker() {
    while (cursor < items.length) {
      const idx = cursor++
      results[idx] = await worker(items[idx], idx)
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Unknown error')
  // Nunca filtrar posibles secretos o tokens largos en mensajes de error
  return raw.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]').slice(0, 260)
}

// ============================================================================
// Service Account Discovery & Native RS256 JWT Signer (`node:crypto`)
// ============================================================================

interface ServiceAccountCredentials {
  clientEmail: string
  privateKey: string
  tokenUri: string
  projectId: string | null
  sourceEnv: string
}

function parseServiceAccountJson(raw: string, sourceEnv: string): ServiceAccountCredentials | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  let jsonText = trimmed
  if (!trimmed.startsWith('{')) {
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim()
      if (decoded.startsWith('{')) {
        jsonText = decoded
      }
    } catch {
      return null
    }
  }

  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>
    const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : ''
    const privateKeyRaw = typeof parsed.private_key === 'string' ? parsed.private_key : ''
    const privateKey = privateKeyRaw.replace(/\\n/g, '\n').trim()
    const tokenUri =
      typeof parsed.token_uri === 'string' && parsed.token_uri.startsWith('https://')
        ? parsed.token_uri.trim()
        : 'https://oauth2.googleapis.com/token'
    const projectId = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : null

    if (!clientEmail || !privateKey.includes('PRIVATE KEY')) {
      return null
    }
    return { clientEmail, privateKey, tokenUri, projectId, sourceEnv }
  } catch {
    return null
  }
}

function loadServiceAccountFromEnv(
  preferredEnvNames: readonly string[]
): ServiceAccountCredentials | null {
  for (const envName of preferredEnvNames) {
    const val = process.env[envName]
    if (!val || !val.trim()) continue

    // Si es una variable *_PATH o GOOGLE_APPLICATION_CREDENTIALS, intenta leer archivo local
    if (
      envName.endsWith('_PATH') ||
      envName === 'GOOGLE_APPLICATION_CREDENTIALS'
    ) {
      try {
        const filePath = val.trim()
        if (fs.existsSync(filePath)) {
          const content = fs.readFileSync(filePath, 'utf8')
          const creds = parseServiceAccountJson(content, envName)
          if (creds) return creds
        }
      } catch {
        continue
      }
      continue
    }

    const creds = parseServiceAccountJson(val, envName)
    if (creds) return creds
  }
  return null
}

/**
 * Genera y firma un JWT RS256 RFC 7515 con `node:crypto` nativo (cero librerías externas)
 * y lo intercambia por un Access Token OAuth2 en Google.
 */
async function getGoogleServiceAccountAccessToken(
  creds: ServiceAccountCredentials,
  scope: string
): Promise<string> {
  const cacheKey = `${creds.clientEmail}|${scope}`
  const tokenCache = getTokenCache()
  const cached = tokenCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.token
  }

  const nowSec = Math.floor(Date.now() / 1000)
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString(
    'base64url'
  )
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iss: creds.clientEmail,
      scope,
      aud: creds.tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
    'utf8'
  ).toString('base64url')

  const signingInput = `${headerB64}.${payloadB64}`
  const signer = crypto.createSign('RSA-SHA256')
  signer.update(signingInput)
  signer.end()
  const signatureB64 = signer.sign(creds.privateKey, 'base64url')
  const assertion = `${signingInput}.${signatureB64}`

  const res = await fetch(creds.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
  })

  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string
    expires_in?: number
    error?: string
    error_description?: string
  }

  if (!res.ok || !data.access_token) {
    const detail = data.error_description || data.error || `HTTP ${res.status}`
    throw new Error(`Google OAuth JWT exchange failed (${detail})`)
  }

  const expiresInSec = typeof data.expires_in === 'number' && data.expires_in > 120 ? data.expires_in : 3600
  tokenCache.set(cacheKey, {
    token: data.access_token,
    expiresAt: Date.now() + (expiresInSec - 120) * 1000,
  })
  return data.access_token
}

// ============================================================================
// CAPA 1: Google Play Store Public Listing (En vivo sin credenciales)
// ============================================================================

/**
 * Lee un campo del arreglo protobuf `ds:5` de Google Play Store.
 * Soporta tanto arreglos densos (`root[zeroBasedIndex]`) como el objeto disperso final
 * donde Google coloca los campos altos bajo su número de campo 1-indexed (`tail[String(idx + 1)]`).
 */
function getProtoField(root: unknown[], zeroBasedIndex: number): unknown {
  if (!Array.isArray(root) || root.length === 0) return undefined
  const tail = root[root.length - 1]
  const tailIsOverflowObj =
    tail !== null && typeof tail === 'object' && !Array.isArray(tail)

  if (zeroBasedIndex < root.length) {
    if (zeroBasedIndex === root.length - 1 && tailIsOverflowObj) {
      return (tail as Record<string, unknown>)[String(zeroBasedIndex + 1)]
    }
    const direct = root[zeroBasedIndex]
    if (direct !== undefined) return direct
  }

  if (tailIsOverflowObj) {
    return (tail as Record<string, unknown>)[String(zeroBasedIndex + 1)]
  }
  return undefined
}

function getNested(value: unknown, pathIndices: readonly number[]): unknown {
  let curr: unknown = value
  for (const idx of pathIndices) {
    if (!Array.isArray(curr) || idx < 0 || idx >= curr.length) return undefined
    curr = curr[idx]
  }
  return curr
}

function extractEpochSecToIso(val: unknown): string | null {
  const sec = toFiniteNumber(val)
  if (sec === null || sec < 1_000_000_000 || sec > 4_102_444_800) return null
  const dt = new Date(sec * 1000)
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString()
}

function parseJsonLdSoftwareApp(html: string): Record<string, unknown> | null {
  const ldRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  while ((match = ldRe.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>
      if (parsed && parsed['@type'] === 'SoftwareApplication') {
        return parsed
      }
    } catch {
      // ignorar bloques LD+JSON malformados
    }
  }
  return null
}

function parseDs5AppRoot(html: string): unknown[] | null {
  const ds5Re =
    /AF_initDataCallback\(\{key:\s*'ds:5'[\s\S]*?data:([\s\S]*?),\s*sideChannel:\s*\{\}\}\);/
  const match = html.match(ds5Re)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[1]) as unknown
    const root = getNested(parsed, [1, 2])
    return Array.isArray(root) ? root : null
  } catch {
    return null
  }
}

export async function fetchGooglePlayPublicListing(
  packageName: string = GOOGLE_PLAY_PACKAGE_NAME
): Promise<GooglePlayStorePublicListing> {
  const storeUrl = `https://play.google.com/store/apps/details?id=${encodeURIComponent(packageName)}`
  const baseEmpty: GooglePlayStorePublicListing = {
    fetched: false,
    published: null,
    httpStatus: null,
    packageName,
    storeUrl,
    consoleUrl: GOOGLE_PLAY_CONSOLE_URL,
    title: null,
    developerName: null,
    developerId: null,
    category: null,
    contentRating: null,
    priceText: null,
    version: null,
    targetSdk: null,
    minAndroidVersion: null,
    releasedOn: null,
    releasedAtIso: null,
    updatedOn: null,
    updatedAtIso: null,
    whatsNew: null,
    downloadsBadge: null,
    minInstalls: null,
    publicInstallsExact: null,
    averageRating: null,
    displayRating: null,
    ratingsCount: null,
    reviewsCount: null,
    ratingHistogram: null,
    iconUrl: null,
    privacyPolicyUrl: null,
    error: null,
  }

  try {
    const res = await fetch(`${storeUrl}&hl=en&gl=US`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
    })

    if (res.status === 404) {
      return {
        ...baseEmpty,
        fetched: true,
        published: false,
        httpStatus: 404,
      }
    }

    if (!res.ok) {
      return {
        ...baseEmpty,
        httpStatus: res.status,
        error: `Google Play Store returned HTTP ${res.status}`,
      }
    }

    const html = await res.text()
    const jsonLd = parseJsonLdSoftwareApp(html)
    const root = parseDs5AppRoot(html)

    if (!jsonLd && !root) {
      return {
        ...baseEmpty,
        fetched: true,
        published: null,
        httpStatus: res.status,
        error: 'Google Play Store HTML did not contain parseable app metadata',
      }
    }

    // Campos básicos desde ds:5 con respaldo en JSON-LD
    const titleRaw = root ? getNested(getProtoField(root, 0), [0]) : undefined
    const title =
      typeof titleRaw === 'string' && titleRaw.trim()
        ? titleRaw.trim()
        : typeof jsonLd?.name === 'string'
          ? jsonLd.name.trim()
          : null

    const contentRatingRaw = root ? getNested(getProtoField(root, 9), [0]) : undefined
    const contentRating =
      typeof contentRatingRaw === 'string' && contentRatingRaw.trim()
        ? contentRatingRaw.trim()
        : typeof jsonLd?.contentRating === 'string'
          ? jsonLd.contentRating.trim()
          : null

    const releasedBlock = root ? getProtoField(root, 10) : undefined
    const releasedOnRaw = getNested(releasedBlock, [0])
    const releasedOn = typeof releasedOnRaw === 'string' ? releasedOnRaw.trim() : null
    const releasedAtIso = extractEpochSecToIso(getNested(releasedBlock, [1, 0]))

    // Descargas (campo 14 -> índice 13): ["0+", 0, 0, "0+"] o ["10,000,000+", 10000000, 12440636, "10M+"]
    const downloadsBlock = root ? getProtoField(root, 13) : undefined
    const downloadsBadgeRaw = getNested(downloadsBlock, [0])
    const downloadsBadge =
      typeof downloadsBadgeRaw === 'string' && downloadsBadgeRaw.trim()
        ? downloadsBadgeRaw.trim()
        : null
    const minInstallsRaw = toFiniteNumber(getNested(downloadsBlock, [1]))
    const minInstalls = minInstallsRaw !== null && minInstallsRaw >= 0 ? Math.floor(minInstallsRaw) : null
    const exactInstallsRaw = toFiniteNumber(getNested(downloadsBlock, [2]))
    const publicInstallsExact =
      exactInstallsRaw !== null && exactInstallsRaw >= 0 ? Math.floor(exactInstallsRaw) : null

    // Calificaciones y reseñas (campo 52 -> índice 51): null si aún no tiene calificaciones
    const ratingBlock = root ? getProtoField(root, 51) : undefined
    let displayRating: string | null = null
    let averageRating: number | null = null
    let ratingsCount: number | null = null
    let reviewsCount: number | null = null
    let ratingHistogram: GooglePlayRatingHistogram | null = null

    if (Array.isArray(ratingBlock)) {
      const disp = getNested(ratingBlock, [0, 0])
      const avg = toFiniteNumber(getNested(ratingBlock, [0, 1]))
      const rCount = toFiniteNumber(getNested(ratingBlock, [2, 1]))
      const revCount = toFiniteNumber(getNested(ratingBlock, [3, 1]))
      if (typeof disp === 'string' && disp.trim()) displayRating = disp.trim()
      if (avg !== null && avg >= 0 && avg <= 5) averageRating = roundTo(avg, 2)
      if (rCount !== null && rCount >= 0) ratingsCount = Math.floor(rCount)
      if (revCount !== null && revCount >= 0) reviewsCount = Math.floor(revCount)

      const h1 = toFiniteNumber(getNested(ratingBlock, [1, 1, 1]))
      const h2 = toFiniteNumber(getNested(ratingBlock, [1, 2, 1]))
      const h3 = toFiniteNumber(getNested(ratingBlock, [1, 3, 1]))
      const h4 = toFiniteNumber(getNested(ratingBlock, [1, 4, 1]))
      const h5 = toFiniteNumber(getNested(ratingBlock, [1, 5, 1]))
      if (h1 !== null && h2 !== null && h3 !== null && h4 !== null && h5 !== null) {
        ratingHistogram = {
          1: Math.floor(h1),
          2: Math.floor(h2),
          3: Math.floor(h3),
          4: Math.floor(h4),
          5: Math.floor(h5),
        }
      }
    } else if (jsonLd?.aggregateRating && typeof jsonLd.aggregateRating === 'object') {
      const agg = jsonLd.aggregateRating as Record<string, unknown>
      const avg = toFiniteNumber(agg.ratingValue)
      const cnt = toFiniteNumber(agg.ratingCount)
      if (avg !== null && avg >= 0 && avg <= 5) {
        averageRating = roundTo(avg, 2)
        displayRating = avg.toFixed(1)
      }
      if (cnt !== null && cnt >= 0) ratingsCount = Math.floor(cnt)
    }

    // Desarrollador (índice 68)
    const devBlock = root ? getProtoField(root, 68) : undefined
    const devNameRaw = getNested(devBlock, [0])
    const devIdRaw = getNested(devBlock, [2])
    const authorLd =
      jsonLd?.author && typeof jsonLd.author === 'object'
        ? (jsonLd.author as Record<string, unknown>).name
        : undefined
    const developerName =
      typeof devNameRaw === 'string' && devNameRaw.trim()
        ? devNameRaw.trim()
        : typeof authorLd === 'string'
          ? authorLd.trim()
          : null
    const developerId =
      typeof devIdRaw === 'string' && devIdRaw.trim() ? devIdRaw.trim() : null

    // Categoría (índice 79)
    const catRaw = root ? getNested(getProtoField(root, 79), [0, 0, 0]) : undefined
    const category =
      typeof catRaw === 'string' && catRaw.trim()
        ? catRaw.trim()
        : typeof jsonLd?.applicationCategory === 'string'
          ? jsonLd.applicationCategory.trim()
          : null

    // Precio desde JSON-LD
    let priceText: string | null = null
    const offers = Array.isArray(jsonLd?.offers) ? jsonLd.offers : []
    const firstOffer = offers[0] as Record<string, unknown> | undefined
    if (firstOffer) {
      const pNum = toFiniteNumber(firstOffer.price)
      const currency = typeof firstOffer.priceCurrency === 'string' ? firstOffer.priceCurrency : 'USD'
      if (pNum === 0) priceText = 'Free'
      else if (pNum !== null) priceText = `$${pNum.toFixed(2)} ${currency}`
    }

    // Ícono (índice 95) y Política de Privacidad (índice 99)
    const iconRaw = root ? getNested(getProtoField(root, 95), [0, 3, 2]) : undefined
    const iconUrl =
      typeof iconRaw === 'string' && iconRaw.startsWith('http')
        ? iconRaw
        : typeof jsonLd?.image === 'string' && jsonLd.image.startsWith('http')
          ? jsonLd.image
          : null
    const privacyRaw = root ? getNested(getProtoField(root, 99), [0, 5, 2]) : undefined
    const privacyPolicyUrl =
      typeof privacyRaw === 'string' && privacyRaw.startsWith('http') ? privacyRaw : null

    // Versión, Target SDK y Min Android (campo 141 -> índice 140)
    // Estructura real: [[["2.1.0"]], [[[36]], [[[24, "7.0"]]]]]
    const versionBlock = root ? getProtoField(root, 140) : undefined
    const versionRaw = getNested(versionBlock, [0, 0, 0])
    const version =
      typeof versionRaw === 'string' && versionRaw.trim() ? versionRaw.trim() : null
    const targetSdkNum = toFiniteNumber(
      getNested(versionBlock, [1, 0, 0, 0]) ?? getNested(versionBlock, [1, 0, 0])
    )
    const targetSdk = targetSdkNum !== null && targetSdkNum > 0 ? Math.floor(targetSdkNum) : null
    const minAndroidRaw =
      getNested(versionBlock, [1, 1, 0, 0, 1]) ?? getNested(versionBlock, [1, 1, 0, 1])
    const minAndroidVersion =
      typeof minAndroidRaw === 'string' && minAndroidRaw.trim() ? minAndroidRaw.trim() : null

    // Notas de versión / What's New (campo 145 -> índice 144)
    const whatsNewRaw = root ? getNested(getProtoField(root, 144), [1, 1]) : undefined
    const whatsNew =
      typeof whatsNewRaw === 'string' && whatsNewRaw.trim()
        ? decodeHtmlEntities(whatsNewRaw)
        : null

    // Fecha de actualización (campo 146 -> índice 145)
    const updatedBlock = root ? getProtoField(root, 145) : undefined
    const updatedOnRaw = getNested(updatedBlock, [0, 0])
    const updatedOn =
      typeof updatedOnRaw === 'string' && updatedOnRaw.trim()
        ? updatedOnRaw.trim()
        : releasedOn
    const updatedAtIso =
      extractEpochSecToIso(getNested(updatedBlock, [0, 1, 0])) || releasedAtIso

    return {
      fetched: true,
      published: true,
      httpStatus: res.status,
      packageName,
      storeUrl,
      consoleUrl: GOOGLE_PLAY_CONSOLE_URL,
      title,
      developerName,
      developerId,
      category,
      contentRating,
      priceText,
      version,
      targetSdk,
      minAndroidVersion,
      releasedOn,
      releasedAtIso,
      updatedOn,
      updatedAtIso,
      whatsNew,
      downloadsBadge,
      minInstalls,
      publicInstallsExact,
      averageRating,
      displayRating,
      ratingsCount,
      reviewsCount,
      ratingHistogram,
      iconUrl,
      privacyPolicyUrl,
      error: null,
    }
  } catch (err) {
    return {
      ...baseEmpty,
      error: sanitizeErrorMessage(err),
    }
  }
}

// ============================================================================
// CAPA 2A: Google Play Developer Reporting API v1beta1 (Android Vitals)
// ============================================================================

interface ReportingMetricRow {
  startTime?: SimpleDateParts
  metrics?: Array<{
    metric?: string
    decimalValue?: { value?: string }
  }>
}

function aggregateReportingMetric(
  rows: ReportingMetricRow[],
  rateField: string,
  rolling28dField: string | null,
  thresholdPct: number | null
): GooglePlayVitalMetric | null {
  if (!Array.isArray(rows) || rows.length === 0) return null

  let weightedSum = 0
  let usersWeightSum = 0
  let simpleSum = 0
  let simpleCount = 0
  let totalUsers = 0
  let hasUsers = false
  let latest28d: number | null = null

  for (const row of rows) {
    const metrics = Array.isArray(row.metrics) ? row.metrics : []
    let rowRate: number | null = null
    let rowUsers: number | null = null

    for (const m of metrics) {
      if (m.metric === rateField) {
        rowRate = toFiniteNumber(m.decimalValue?.value)
      } else if (m.metric === 'distinctUsers') {
        rowUsers = toFiniteNumber(m.decimalValue?.value)
      } else if (rolling28dField && m.metric === rolling28dField) {
        const r28 = toFiniteNumber(m.decimalValue?.value)
        if (r28 !== null) latest28d = roundTo(r28 * 100, 3)
      }
    }

    if (rowUsers !== null && rowUsers >= 0) {
      totalUsers += rowUsers
      hasUsers = true
    }
    if (rowRate !== null && rowRate >= 0) {
      simpleSum += rowRate
      simpleCount += 1
      if (rowUsers !== null && rowUsers > 0) {
        weightedSum += rowRate * rowUsers
        usersWeightSum += rowUsers
      }
    }
  }

  let ratePct: number | null = null
  if (usersWeightSum > 0) {
    ratePct = roundTo((weightedSum / usersWeightSum) * 100, 3)
  } else if (simpleCount > 0) {
    ratePct = roundTo((simpleSum / simpleCount) * 100, 3)
  }

  if (ratePct === null && latest28d === null && !hasUsers) {
    return null
  }

  const evaluationPct = ratePct ?? latest28d
  const exceedsThreshold =
    thresholdPct !== null && evaluationPct !== null ? evaluationPct > thresholdPct : null

  return {
    ratePct,
    rate28dPct: latest28d,
    distinctUsers: hasUsers ? Math.round(totalUsers) : null,
    badBehaviorThresholdPct: thresholdPct,
    exceedsThreshold,
  }
}

async function fetchPlayReportingVitals(
  creds: ServiceAccountCredentials,
  packageName: string,
  startParts: SimpleDateParts,
  endParts: SimpleDateParts
): Promise<GooglePlayVitalsData> {
  const empty: GooglePlayVitalsData = {
    connected: false,
    freshnessDate: null,
    crashRate: null,
    userPerceivedCrashRate: null,
    anrRate: null,
    userPerceivedAnrRate: null,
    slowStartRate: null,
    slowRenderingRate: null,
    lmkRate: null,
    excessiveWakeupRate: null,
    stuckBackgroundWakelockRate: null,
    topErrorIssues: [],
    error: null,
  }

  try {
    const token = await getGoogleServiceAccountAccessToken(creds, SCOPE_PLAY_REPORTING)
    const base = `https://playdeveloperreporting.googleapis.com/v1beta1/apps/${encodeURIComponent(packageName)}`

    // 1. Verificar freshnessInfo para no solicitar fechas más recientes que los datos disponibles (evita 400)
    const metaRes = await fetch(`${base}/crashRateMetricSet`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
    })

    if (!metaRes.ok) {
      const errBody = await metaRes.text().catch(() => '')
      return {
        ...empty,
        error: `Play Developer Reporting API HTTP ${metaRes.status}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`,
      }
    }

    const metaJson = (await metaRes.json().catch(() => ({}))) as {
      freshnessInfo?: {
        freshnesses?: Array<{
          aggregationPeriod?: string
          latestEndTime?: SimpleDateParts
        }>
      }
    }

    const dailyFreshness = metaJson.freshnessInfo?.freshnesses?.find(
      (f) => f.aggregationPeriod === 'DAILY'
    )?.latestEndTime

    // El intervalo de Play Reporting es semiabierto [startTime, endTime)
    let endExclusive = shiftDateParts(endParts, 1)
    let freshnessDate: string | null = null

    if (
      dailyFreshness &&
      typeof dailyFreshness.year === 'number' &&
      typeof dailyFreshness.month === 'number' &&
      typeof dailyFreshness.day === 'number'
    ) {
      freshnessDate = formatDateParts(shiftDateParts(dailyFreshness, -1))
      if (compareDateParts(endExclusive, dailyFreshness) > 0) {
        endExclusive = dailyFreshness
      }
    }

    let startClamped = startParts
    if (compareDateParts(startClamped, endExclusive) >= 0) {
      startClamped = shiftDateParts(endExclusive, -1)
    }

    const timelineSpec = {
      aggregationPeriod: 'DAILY',
      startTime: startClamped,
      endTime: endExclusive,
    }

    // 2. Consultar los metricSets con concurrencia <= 2
    interface MetricSetQueryJob {
      key: string
      endpoint: string
      metrics: string[]
      optional?: boolean
    }

    const jobs: MetricSetQueryJob[] = [
      {
        key: 'crash',
        endpoint: `${base}/crashRateMetricSet:query`,
        metrics: [
          'crashRate',
          'userPerceivedCrashRate',
          'crashRate28dUserWeighted',
          'userPerceivedCrashRate28dUserWeighted',
          'distinctUsers',
        ],
      },
      {
        key: 'anr',
        endpoint: `${base}/anrRateMetricSet:query`,
        metrics: [
          'anrRate',
          'userPerceivedAnrRate',
          'anrRate28dUserWeighted',
          'userPerceivedAnrRate28dUserWeighted',
          'distinctUsers',
        ],
      },
      {
        key: 'slowStart',
        endpoint: `${base}/slowStartRateMetricSet:query`,
        metrics: ['slowStartRate', 'slowStartRate28dUserWeighted', 'distinctUsers'],
        optional: true,
      },
      {
        key: 'lmk',
        endpoint: `${base}/lmkRateMetricSet:query`,
        metrics: ['userPerceivedLmkRate', 'userPerceivedLmkRate28dUserWeighted', 'distinctUsers'],
        optional: true,
      },
      {
        key: 'excessiveWakeup',
        endpoint: `${base}/excessiveWakeupRateMetricSet:query`,
        metrics: ['excessiveWakeupRate', 'excessiveWakeupRate28dUserWeighted', 'distinctUsers'],
        optional: true,
      },
      {
        key: 'stuckWakelock',
        endpoint: `${base}/stuckBackgroundWakelockRateMetricSet:query`,
        metrics: ['stuckBgWakelockRate', 'stuckBgWakelockRate28dUserWeighted', 'distinctUsers'],
        optional: true,
      },
      {
        // Nota Google Play: slowRenderingRateMetricSet aplica solo a juegos; si no aplica devuelve vacío/400 sin afectar el resto
        key: 'slowRendering',
        endpoint: `${base}/slowRenderingRateMetricSet:query`,
        metrics: ['slowRenderingRate20Fps', 'slowRenderingRate20Fps28dUserWeighted', 'distinctUsers'],
        optional: true,
      },
    ]

    const rowsByKey: Record<string, ReportingMetricRow[]> = {}

    await mapWithConcurrency(jobs, 2, async (job) => {
      try {
        const res = await fetch(job.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            timelineSpec,
            metrics: job.metrics,
            pageSize: 100,
          }),
          signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
        })
        if (!res.ok) {
          rowsByKey[job.key] = []
          return
        }
        const payload = (await res.json().catch(() => ({}))) as {
          rows?: ReportingMetricRow[]
        }
        rowsByKey[job.key] = Array.isArray(payload.rows) ? payload.rows : []
      } catch {
        rowsByKey[job.key] = []
      }
    })

    // 3. Top Error Issues (Crashes / ANRs agrupados)
    let topErrorIssues: GooglePlayErrorIssue[] = []
    try {
      const qs = new URLSearchParams({
        pageSize: '10',
        'interval.startTime.year': String(startClamped.year),
        'interval.startTime.month': String(startClamped.month),
        'interval.startTime.day': String(startClamped.day),
        'interval.endTime.year': String(endExclusive.year),
        'interval.endTime.month': String(endExclusive.month),
        'interval.endTime.day': String(endExclusive.day),
      })
      const issuesRes = await fetch(`${base}/errorIssues:search?${qs.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
      })
      if (issuesRes.ok) {
        const issuesJson = (await issuesRes.json().catch(() => ({}))) as {
          errorIssues?: Array<Record<string, unknown>>
        }
        const rawList = Array.isArray(issuesJson.errorIssues) ? issuesJson.errorIssues : []
        topErrorIssues = rawList.slice(0, 10).map((item, idx) => {
          const rawType = typeof item.type === 'string' ? item.type.toUpperCase() : ''
          const type: 'CRASH' | 'ANR' | 'UNKNOWN' =
            rawType.includes('CRASH') ? 'CRASH' : rawType.includes('ANR') ? 'ANR' : 'UNKNOWN'
          const nameStr = typeof item.name === 'string' ? item.name : `issue-${idx + 1}`
          const id = nameStr.includes('/') ? nameStr.split('/').pop() || nameStr : nameStr
          const firstVer = item.firstAppVersion as Record<string, unknown> | undefined
          const lastVer = item.lastAppVersion as Record<string, unknown> | undefined
          return {
            id,
            type,
            cause: typeof item.cause === 'string' ? item.cause : null,
            location: typeof item.location === 'string' ? item.location : null,
            distinctUsers: toFiniteNumber(item.distinctUsers),
            errorReportCount: toFiniteNumber(item.errorReportCount),
            firstAppVersion:
              typeof firstVer?.versionCode === 'string' || typeof firstVer?.versionCode === 'number'
                ? String(firstVer.versionCode)
                : null,
            lastAppVersion:
              typeof lastVer?.versionCode === 'string' || typeof lastVer?.versionCode === 'number'
                ? String(lastVer.versionCode)
                : null,
            issueUri: typeof item.issueUri === 'string' ? item.issueUri : null,
          }
        })
      }
    } catch {
      topErrorIssues = []
    }

    return {
      connected: true,
      freshnessDate,
      crashRate: aggregateReportingMetric(rowsByKey.crash || [], 'crashRate', 'crashRate28dUserWeighted', null),
      userPerceivedCrashRate: aggregateReportingMetric(
        rowsByKey.crash || [],
        'userPerceivedCrashRate',
        'userPerceivedCrashRate28dUserWeighted',
        ANDROID_VITALS_THRESHOLDS_PCT.userPerceivedCrashRate
      ),
      anrRate: aggregateReportingMetric(rowsByKey.anr || [], 'anrRate', 'anrRate28dUserWeighted', null),
      userPerceivedAnrRate: aggregateReportingMetric(
        rowsByKey.anr || [],
        'userPerceivedAnrRate',
        'userPerceivedAnrRate28dUserWeighted',
        ANDROID_VITALS_THRESHOLDS_PCT.userPerceivedAnrRate
      ),
      slowStartRate: aggregateReportingMetric(
        rowsByKey.slowStart || [],
        'slowStartRate',
        'slowStartRate28dUserWeighted',
        null
      ),
      slowRenderingRate: aggregateReportingMetric(
        rowsByKey.slowRendering || [],
        'slowRenderingRate20Fps',
        'slowRenderingRate20Fps28dUserWeighted',
        null
      ),
      lmkRate: aggregateReportingMetric(
        rowsByKey.lmk || [],
        'userPerceivedLmkRate',
        'userPerceivedLmkRate28dUserWeighted',
        null
      ),
      excessiveWakeupRate: aggregateReportingMetric(
        rowsByKey.excessiveWakeup || [],
        'excessiveWakeupRate',
        'excessiveWakeupRate28dUserWeighted',
        ANDROID_VITALS_THRESHOLDS_PCT.excessiveWakeupRate
      ),
      stuckBackgroundWakelockRate: aggregateReportingMetric(
        rowsByKey.stuckWakelock || [],
        'stuckBgWakelockRate',
        'stuckBgWakelockRate28dUserWeighted',
        ANDROID_VITALS_THRESHOLDS_PCT.stuckBackgroundWakelockRate
      ),
      topErrorIssues,
      error: null,
    }
  } catch (err) {
    return {
      ...empty,
      error: sanitizeErrorMessage(err),
    }
  }
}

// ============================================================================
// CAPA 2B: Google Play Android Publisher API v3 (Tracks & Reviews)
// ============================================================================

async function fetchAndroidPublisherData(
  creds: ServiceAccountCredentials,
  packageName: string
): Promise<GooglePlayPublisherData> {
  const empty: GooglePlayPublisherData = {
    connected: false,
    productionTrack: null,
    tracks: [],
    reviews: [],
    reviewsCountFetched: 0,
    error: null,
  }

  try {
    const token = await getGoogleServiceAccountAccessToken(creds, SCOPE_ANDROID_PUBLISHER)
    const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`
    const authHeaders = { Authorization: `Bearer ${token}` }

    const errors: string[] = []
    let tracks: GooglePlayTrackRelease[] = []
    let reviews: GooglePlayReviewItem[] = []
    let anySuccess = false

    // 1. Reviews (solo lectura, no requiere edit)
    try {
      const revRes = await fetch(`${base}/reviews?maxResults=25`, {
        headers: authHeaders,
        signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
      })
      if (revRes.ok) {
        anySuccess = true
        const revJson = (await revRes.json().catch(() => ({}))) as {
          reviews?: Array<Record<string, unknown>>
        }
        const rawReviews = Array.isArray(revJson.reviews) ? revJson.reviews : []
        reviews = rawReviews.map((r) => {
          const comments = Array.isArray(r.comments) ? (r.comments as Array<Record<string, unknown>>) : []
          const userComment = comments.find((c) => c.userComment)?.userComment as
            | Record<string, unknown>
            | undefined
          const devComment = comments.find((c) => c.developerComment)?.developerComment as
            | Record<string, unknown>
            | undefined

          const lastModSec = (userComment?.lastModified as Record<string, unknown> | undefined)?.seconds
          const devModSec = (devComment?.lastModified as Record<string, unknown> | undefined)?.seconds

          return {
            reviewId: typeof r.reviewId === 'string' ? r.reviewId : '',
            authorName: typeof r.authorName === 'string' ? r.authorName : null,
            starRating: toFiniteNumber(userComment?.starRating),
            comment: typeof userComment?.text === 'string' ? userComment.text.trim() : null,
            lastModifiedIso: extractEpochSecToIso(lastModSec),
            appVersionName:
              typeof userComment?.appVersionName === 'string' ? userComment.appVersionName : null,
            appVersionCode: toFiniteNumber(userComment?.appVersionCode),
            device: typeof userComment?.device === 'string' ? userComment.device : null,
            androidOsVersion: toFiniteNumber(userComment?.androidOsVersion),
            developerReply: typeof devComment?.text === 'string' ? devComment.text.trim() : null,
            developerReplyIso: extractEpochSecToIso(devModSec),
          }
        })
      } else {
        errors.push(`Reviews HTTP ${revRes.status}`)
      }
    } catch (e) {
      errors.push(`Reviews: ${sanitizeErrorMessage(e)}`)
    }

    // 2. Tracks (requiere abrir edit efímero de solo lectura y eliminarlo en finally)
    let editId: string | null = null
    try {
      const createEditRes = await fetch(`${base}/edits`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
      })

      if (createEditRes.ok) {
        const editJson = (await createEditRes.json().catch(() => ({}))) as { id?: string }
        editId = typeof editJson.id === 'string' ? editJson.id : null
        if (editId) {
          const tracksRes = await fetch(`${base}/edits/${encodeURIComponent(editId)}/tracks`, {
            headers: authHeaders,
            signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
          })
          if (tracksRes.ok) {
            anySuccess = true
            const tracksJson = (await tracksRes.json().catch(() => ({}))) as {
              tracks?: Array<{
                track?: string
                releases?: Array<{
                  name?: string
                  status?: string
                  versionCodes?: Array<string | number>
                  userFraction?: number
                  releaseNotes?: Array<{ language?: string; text?: string }>
                }>
              }>
            }
            const rawTracks = Array.isArray(tracksJson.tracks) ? tracksJson.tracks : []
            tracks = rawTracks.map((t) => {
              const releases = Array.isArray(t.releases) ? t.releases : []
              // Priorizar el release completado o en progreso
              const activeRel =
                releases.find((rel) => rel.status === 'completed' || rel.status === 'inProgress') ||
                releases[0]
              const codes = Array.isArray(activeRel?.versionCodes)
                ? activeRel.versionCodes
                    .map((c) => toFiniteNumber(c))
                    .filter((n): n is number => n !== null)
                : []
              const notesArr = Array.isArray(activeRel?.releaseNotes) ? activeRel.releaseNotes : []
              const noteObj =
                notesArr.find((n) => n.language?.toLowerCase().startsWith('es')) ||
                notesArr.find((n) => n.language?.toLowerCase().startsWith('en')) ||
                notesArr[0]

              const rollout =
                typeof activeRel?.userFraction === 'number' && Number.isFinite(activeRel.userFraction)
                  ? activeRel.userFraction
                  : activeRel?.status === 'completed'
                    ? 1
                    : null

              return {
                track: typeof t.track === 'string' ? t.track : 'unknown',
                status: typeof activeRel?.status === 'string' ? activeRel.status : null,
                versionName: typeof activeRel?.name === 'string' ? activeRel.name : null,
                versionCodes: codes,
                rolloutFraction: rollout,
                releaseNotes: typeof noteObj?.text === 'string' ? noteObj.text.trim() : null,
              }
            })
          } else {
            errors.push(`Tracks HTTP ${tracksRes.status}`)
          }
        }
      } else {
        errors.push(`Edits HTTP ${createEditRes.status}`)
      }
    } catch (e) {
      errors.push(`Tracks: ${sanitizeErrorMessage(e)}`)
    } finally {
      if (editId) {
        // Limpieza obligatoria del edit efímero
        await fetch(`${base}/edits/${encodeURIComponent(editId)}`, {
          method: 'DELETE',
          headers: authHeaders,
          signal: AbortSignal.timeout(6000),
        }).catch(() => undefined)
      }
    }

    const productionTrack =
      tracks.find((t) => t.track.toLowerCase() === 'production') || null

    return {
      connected: anySuccess,
      productionTrack,
      tracks,
      reviews,
      reviewsCountFetched: reviews.length,
      error: anySuccess ? null : errors.join(' | ') || 'Android Publisher API unavailable',
    }
  } catch (err) {
    return {
      ...empty,
      error: sanitizeErrorMessage(err),
    }
  }
}

// ============================================================================
// CAPA 2C: Google Play Console GCS Export (`pubsite_prod_rev_*`)
// ============================================================================

function decodeGooglePlayCsvBuffer(buf: Buffer): string {
  if (buf.length >= 2) {
    // UTF-16LE BOM: FF FE (formato clásico de Play Console Bulk Reports)
    if (buf[0] === 0xff && buf[1] === 0xfe) {
      return buf.subarray(2).toString('utf16le')
    }
    // UTF-16BE BOM: FE FF
    if (buf[0] === 0xfe && buf[1] === 0xff) {
      const swapped = Buffer.allocUnsafe(buf.length - 2)
      for (let i = 2; i + 1 < buf.length; i += 2) {
        swapped[i - 2] = buf[i + 1]
        swapped[i - 1] = buf[i]
      }
      return swapped.toString('utf16le')
    }
  }
  // Heurística sin BOM: presencia de bytes nulos alternos (UTF-16LE)
  if (buf.length >= 4 && buf[1] === 0x00 && buf[3] === 0x00) {
    return buf.toString('utf16le')
  }
  let text = buf.toString('utf8')
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1)
  }
  return text
}

/** Parser RFC-4180 ligero para CSVs exportados por Google Play Console. */
function parseCsvRows(text: string): Array<Record<string, string>> {
  const rows: string[][] = []
  let currentRow: string[] = []
  let currentCell = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentCell += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        currentCell += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      currentRow.push(currentCell.trim())
      currentCell = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      currentRow.push(currentCell.trim())
      if (currentRow.some((c) => c.length > 0)) {
        rows.push(currentRow)
      }
      currentRow = []
      currentCell = ''
    } else {
      currentCell += ch
    }
  }
  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell.trim())
    if (currentRow.some((c) => c.length > 0)) {
      rows.push(currentRow)
    }
  }

  if (rows.length < 2) return []
  const headers = rows[0].map((h) => h.trim().toLowerCase())
  const out: Array<Record<string, string>> = []
  for (let r = 1; r < rows.length; r++) {
    const obj: Record<string, string> = {}
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = rows[r][c] ?? ''
    }
    out.push(obj)
  }
  return out
}

function listYearMonthsInRange(startParts: SimpleDateParts, endParts: SimpleDateParts): string[] {
  const months: string[] = []
  let y = startParts.year
  let m = startParts.month
  while (
    (y < endParts.year || (y === endParts.year && m <= endParts.month)) &&
    months.length < GOOGLE_PLAY_MAX_GCS_MONTHS
  ) {
    months.push(`${String(y).padStart(4, '0')}${String(m).padStart(2, '0')}`)
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return months
}

async function downloadGcsCsvIfExists(
  token: string,
  bucket: string,
  objectName: string
): Promise<Array<Record<string, string>> | null> {
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectName)}?alt=media`
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
  })
  if (res.status === 404) return null
  if (!res.ok) {
    throw new Error(`GCS HTTP ${res.status} on ${objectName}`)
  }
  const arrayBuf = await res.arrayBuffer()
  const decoded = decodeGooglePlayCsvBuffer(Buffer.from(arrayBuf))
  return parseCsvRows(decoded)
}

async function fetchGooglePlayGcsStats(
  creds: ServiceAccountCredentials,
  rawBucket: string,
  packageName: string,
  startDate: string,
  endDate: string,
  startParts: SimpleDateParts,
  endParts: SimpleDateParts
): Promise<GooglePlayGcsStatsData> {
  const bucket = rawBucket.trim().replace(/^gs:\/\//i, '').replace(/\/+$/, '')
  const empty: GooglePlayGcsStatsData = {
    connected: false,
    bucket: bucket || null,
    installs: null,
    uninstalls: null,
    upgrades: null,
    activeDevices: null,
    currentDeviceInstalls: null,
    storeListingVisitors: null,
    storeListingAcquisitions: null,
    conversionRatePct: null,
    dailySeries: [],
    filesParsed: [],
    error: null,
  }

  if (!bucket) return empty

  try {
    const token = await getGoogleServiceAccountAccessToken(creds, SCOPE_GCS_READ_ONLY)
    const months = listYearMonthsInRange(startParts, endParts)

    // Verificar acceso al bucket (listado ligero de 1 objeto)
    const probeRes = await fetch(
      `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o?prefix=stats/&maxResults=1`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
      }
    )
    if (!probeRes.ok) {
      return {
        ...empty,
        error: `GCS bucket access failed (HTTP ${probeRes.status})`,
      }
    }

    const dailyMap = new Map<string, GooglePlayGcsDailyPoint>()
    const filesParsed: string[] = []
    let latestCurrentDevices: number | null = null
    let latestActiveDevices: number | null = null
    let latestDateSeen = ''
    let hasInstallData = false
    let hasStorePerfData = false

    const ensureDay = (date: string): GooglePlayGcsDailyPoint => {
      let existing = dailyMap.get(date)
      if (!existing) {
        existing = {
          date,
          installs: 0,
          uninstalls: 0,
          upgrades: 0,
          activeDevices: null,
          storeListingVisitors: null,
          storeListingAcquisitions: null,
        }
        dailyMap.set(date, existing)
      }
      return existing
    }

    // Descarga secuencial por mes (máx. 4 meses) para proteger ancho de banda y memoria
    for (const ym of months) {
      // 1) Installs overview CSV
      const installsPath = `stats/installs/installs_${packageName}_${ym}_overview.csv`
      const installRows = await downloadGcsCsvIfExists(token, bucket, installsPath).catch(() => null)
      if (installRows) {
        filesParsed.push(installsPath)
        for (const row of installRows) {
          const date = (row['date'] || '').trim()
          if (!date || date < startDate || date > endDate) continue
          hasInstallData = true
          const pt = ensureDay(date)
          const dInst = toFiniteNumber(row['daily device installs'] ?? row['daily user installs']) ?? 0
          const dUninst = toFiniteNumber(row['daily device uninstalls'] ?? row['daily user uninstalls']) ?? 0
          const dUpg = toFiniteNumber(row['daily device upgrades']) ?? 0
          const actDev = toFiniteNumber(row['active device installs'])
          const curDev = toFiniteNumber(row['current device installs'])

          pt.installs += Math.round(dInst)
          pt.uninstalls += Math.round(dUninst)
          pt.upgrades += Math.round(dUpg)
          if (actDev !== null) pt.activeDevices = Math.round(actDev)

          if (date >= latestDateSeen) {
            latestDateSeen = date
            if (actDev !== null) latestActiveDevices = Math.round(actDev)
            if (curDev !== null) latestCurrentDevices = Math.round(curDev)
          }
        }
      }

      // 2) Store Performance CSV (Play Console exporta por country / traffic_source / overview)
      const perfCandidates = [
        `stats/store_performance/store_performance_${packageName}_${ym}_overview.csv`,
        `stats/store_performance/store_performance_${packageName}_${ym}_country.csv`,
        `stats/store_performance/store_performance_${packageName}_${ym}_traffic_source.csv`,
      ]
      for (const perfPath of perfCandidates) {
        const perfRows = await downloadGcsCsvIfExists(token, bucket, perfPath).catch(() => null)
        if (!perfRows) continue
        filesParsed.push(perfPath)
        for (const row of perfRows) {
          const date = (row['date'] || '').trim()
          if (!date || date < startDate || date > endDate) continue
          const visitors = toFiniteNumber(row['store listing visitors'])
          const acquisitions = toFiniteNumber(row['store listing acquisitions'])
          if (visitors === null && acquisitions === null) continue
          hasStorePerfData = true
          const pt = ensureDay(date)
          if (visitors !== null) {
            pt.storeListingVisitors = (pt.storeListingVisitors ?? 0) + Math.round(visitors)
          }
          if (acquisitions !== null) {
            pt.storeListingAcquisitions = (pt.storeListingAcquisitions ?? 0) + Math.round(acquisitions)
          }
        }
        break // No duplicar sumando dos dimensiones distintas del mismo mes
      }
    }

    const dailySeries = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date))
    const totalInstalls = hasInstallData
      ? dailySeries.reduce((acc, d) => acc + d.installs, 0)
      : null
    const totalUninstalls = hasInstallData
      ? dailySeries.reduce((acc, d) => acc + d.uninstalls, 0)
      : null
    const totalUpgrades = hasInstallData
      ? dailySeries.reduce((acc, d) => acc + d.upgrades, 0)
      : null
    const totalVisitors = hasStorePerfData
      ? dailySeries.reduce((acc, d) => acc + (d.storeListingVisitors ?? 0), 0)
      : null
    const totalAcquisitions = hasStorePerfData
      ? dailySeries.reduce((acc, d) => acc + (d.storeListingAcquisitions ?? 0), 0)
      : null
    const conversionRatePct =
      totalVisitors !== null && totalAcquisitions !== null
        ? safePercent(totalAcquisitions, totalVisitors, 2)
        : null

    return {
      connected: true,
      bucket,
      installs: totalInstalls,
      uninstalls: totalUninstalls,
      upgrades: totalUpgrades,
      activeDevices: latestActiveDevices,
      currentDeviceInstalls: latestCurrentDevices,
      storeListingVisitors: totalVisitors,
      storeListingAcquisitions: totalAcquisitions,
      conversionRatePct,
      dailySeries,
      filesParsed,
      error: null,
    }
  } catch (err) {
    return {
      ...empty,
      error: sanitizeErrorMessage(err),
    }
  }
}

// ============================================================================
// CAPA 3 (OPCIONAL): Google Analytics 4 Data API v1beta
// ============================================================================

async function fetchGoogleAnalytics4Data(
  creds: ServiceAccountCredentials | null,
  rawPropertyId: string | null,
  startDate: string,
  endDate: string
): Promise<GoogleAnalytics4Data> {
  const propertyId = rawPropertyId ? rawPropertyId.trim().replace(/^properties\//i, '') : null
  const missingConfig: string[] = []
  if (!propertyId) missingConfig.push('GA4_PROPERTY_ID')
  if (!creds) missingConfig.push('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON')

  const base: GoogleAnalytics4Data = {
    connected: false,
    propertyId,
    detectedWebGtmId: DETECTED_PUBLIC_WEB_GTM_ID,
    activeUsers: null,
    newUsers: null,
    sessions: null,
    screenPageViews: null,
    engagedSessions: null,
    engagementRatePct: null,
    averageSessionDurationSec: null,
    missingConfig,
    error: null,
  }

  if (!propertyId || !creds) {
    return base
  }

  try {
    const token = await getGoogleServiceAccountAccessToken(creds, SCOPE_GA4_READ_ONLY)
    const res = await fetch(
      `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(propertyId)}:runReport`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          dateRanges: [{ startDate, endDate }],
          metrics: [
            { name: 'activeUsers' },
            { name: 'newUsers' },
            { name: 'sessions' },
            { name: 'screenPageViews' },
            { name: 'engagedSessions' },
            { name: 'engagementRate' },
            { name: 'averageSessionDuration' },
          ],
        }),
        signal: AbortSignal.timeout(GOOGLE_PLAY_FETCH_TIMEOUT_MS),
      }
    )

    if (!res.ok) {
      return {
        ...base,
        error: `GA4 Data API HTTP ${res.status}`,
      }
    }

    const data = (await res.json().catch(() => ({}))) as {
      rows?: Array<{ metricValues?: Array<{ value?: string }> }>
    }
    const vals = data.rows?.[0]?.metricValues || []
    const m = (idx: number) => toFiniteNumber(vals[idx]?.value)
    const engRate = m(5)

    return {
      connected: true,
      propertyId,
      detectedWebGtmId: DETECTED_PUBLIC_WEB_GTM_ID,
      activeUsers: m(0) !== null ? Math.round(m(0)!) : 0,
      newUsers: m(1) !== null ? Math.round(m(1)!) : 0,
      sessions: m(2) !== null ? Math.round(m(2)!) : 0,
      screenPageViews: m(3) !== null ? Math.round(m(3)!) : 0,
      engagedSessions: m(4) !== null ? Math.round(m(4)!) : 0,
      engagementRatePct: engRate !== null ? roundTo(engRate * 100, 2) : null,
      averageSessionDurationSec: m(6) !== null ? roundTo(m(6)!, 1) : null,
      missingConfig: [],
      error: null,
    }
  } catch (err) {
    return {
      ...base,
      error: sanitizeErrorMessage(err),
    }
  }
}

// ============================================================================
// Catálogo Completo de Mediciones Google Play & GA4
// ============================================================================

function buildUnlockableMetricsCatalog(params: {
  publicListingOk: boolean
  vitalsConnected: boolean
  publisherConnected: boolean
  gcsConnected: boolean
  ga4Connected: boolean
}): GooglePlayUnlockableMetric[] {
  return [
    {
      id: 'play_public_listing',
      source: 'play_public_store',
      metricKey: 'storeListing',
      titleEs: 'Ficha Pública de Google Play Store',
      titleEn: 'Google Play Store Public Listing',
      descriptionEs:
        'Estado publicado en vivo, versión activa, Android mínimo/Target SDK, fecha de actualización, badge de descargas y calificación pública.',
      descriptionEn:
        'Live published status, active version, min Android/Target SDK, update date, downloads badge, and public rating.',
      availableNow: params.publicListingOk,
      requiredEnv: [],
    },
    {
      id: 'vitals_crash_rate',
      source: 'play_reporting',
      metricKey: 'userPerceivedCrashRate',
      titleEs: 'Tasa de Crashes (Android Vitals)',
      titleEn: 'Crash Rate (Android Vitals)',
      descriptionEs:
        'Porcentaje de sesiones con cierres inesperados percibidos por usuarios (umbral Google Play: <= 1.09%).',
      descriptionEn:
        'Percentage of sessions with user-perceived crashes (Google Play threshold: <= 1.09%).',
      availableNow: params.vitalsConnected,
      requiredEnv: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
    },
    {
      id: 'vitals_anr_rate',
      source: 'play_reporting',
      metricKey: 'userPerceivedAnrRate',
      titleEs: 'Tasa de ANR — App No Responde',
      titleEn: 'ANR Rate — App Not Responding',
      descriptionEs:
        'Porcentaje de usuarios que experimentaron congelamiento de interfaz >5 s (umbral Google Play: <= 0.47%).',
      descriptionEn:
        'Percentage of users experiencing UI freezes >5s (Google Play threshold: <= 0.47%).',
      availableNow: params.vitalsConnected,
      requiredEnv: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
    },
    {
      id: 'vitals_slow_start',
      source: 'play_reporting',
      metricKey: 'slowStartRate',
      titleEs: 'Inicio Lento (Cold / Warm / Hot Start)',
      titleEn: 'Slow Start Rate (Cold / Warm / Hot)',
      descriptionEs:
        'Porcentaje de usuarios con tiempos de apertura lentos medidos por Android Vitals.',
      descriptionEn:
        'Percentage of users experiencing slow app startup times measured by Android Vitals.',
      availableNow: params.vitalsConnected,
      requiredEnv: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
    },
    {
      id: 'vitals_lmk_rate',
      source: 'play_reporting',
      metricKey: 'lmkRate',
      titleEs: 'Cierres por Memoria Baja (LMK)',
      titleEn: 'Low Memory Kills (LMK Rate)',
      descriptionEs:
        'Frecuencia con que Android cierra la app en primer plano por consumo excesivo de RAM.',
      descriptionEn:
        'Rate at which Android kills the foreground app process due to low memory pressure.',
      availableNow: params.vitalsConnected,
      requiredEnv: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
    },
    {
      id: 'vitals_battery_wakelocks',
      source: 'play_reporting',
      metricKey: 'excessiveWakeupRate_stuckBackgroundWakelockRate',
      titleEs: 'Batería: Wakeups Excesivos y Wakelocks',
      titleEn: 'Battery: Excessive Wakeups & Stuck Wakelocks',
      descriptionEs:
        'Detecta despertares excesivos (>10/h) y bloqueos en segundo plano (>1 h) que drenan batería.',
      descriptionEn:
        'Detects excessive wakeups (>10/hr) and stuck background wakelocks (>1 hr) draining battery.',
      availableNow: params.vitalsConnected,
      requiredEnv: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
    },
    {
      id: 'vitals_error_issues',
      source: 'play_reporting',
      metricKey: 'topErrorIssues',
      titleEs: 'Top Errores Agrupados (Crashes & ANRs)',
      titleEn: 'Top Grouped Error Issues (Crashes & ANRs)',
      descriptionEs:
        'Lista de fallos más frecuentes con causa, ubicación en código, usuarios afectados y versión.',
      descriptionEn:
        'Top recurring crash/ANR clusters with cause, code location, affected users, and app version.',
      availableNow: params.vitalsConnected,
      requiredEnv: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
    },
    {
      id: 'publisher_production_track',
      source: 'play_publisher',
      metricKey: 'productionTrack',
      titleEs: 'Estado de Tracks y Rollout (Publisher API)',
      titleEn: 'Release Tracks & Rollout Status (Publisher API)',
      descriptionEs:
        'Versión en Producción, Beta e Internal Testing, versionCode y porcentaje de despliegue gradual.',
      descriptionEn:
        'Production, Beta, and Internal Testing release versions, versionCodes, and staged rollout %.',
      availableNow: params.publisherConnected,
      requiredEnv: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
    },
    {
      id: 'publisher_reviews',
      source: 'play_publisher',
      metricKey: 'reviews',
      titleEs: 'Reseñas y Calificaciones Reales de Play Store',
      titleEn: 'Real Play Store User Reviews & Replies',
      descriptionEs:
        'Comentarios recientes de clientes en Google Play con calificación, dispositivo, versión y respuesta.',
      descriptionEn:
        'Recent customer reviews on Google Play including star rating, device, app version, and reply.',
      availableNow: params.publisherConnected,
      requiredEnv: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
    },
    {
      id: 'gcs_installs_active_devices',
      source: 'play_gcs_export',
      metricKey: 'installs_uninstalls_activeDevices',
      titleEs: 'Instalaciones, Desinstalaciones y Dispositivos Activos',
      titleEn: 'Installs, Uninstalls & Active Devices',
      descriptionEs:
        'Series diarias oficiales exportadas desde Google Play Console (`pubsite_prod_rev_*` en GCS).',
      descriptionEn:
        'Official daily installs, uninstalls, upgrades, and 30-day active devices exported to GCS.',
      availableNow: params.gcsConnected,
      requiredEnv: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON', 'GOOGLE_PLAY_GCS_BUCKET'],
    },
    {
      id: 'gcs_store_conversion',
      source: 'play_gcs_export',
      metricKey: 'storeListingVisitors_conversionRatePct',
      titleEs: 'Visitantes y Conversión de Ficha en Play Store',
      titleEn: 'Store Listing Visitors & Acquisition Conversion',
      descriptionEs:
        'Cuántos usuarios vieron la ficha de Tacos Gavilan en Play Store vs. cuántos la instalaron (%).',
      descriptionEn:
        'How many visitors viewed the Tacos Gavilan Play Store listing vs. installed the app (%).',
      availableNow: params.gcsConnected,
      requiredEnv: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON', 'GOOGLE_PLAY_GCS_BUCKET'],
    },
    {
      id: 'ga4_app_web_analytics',
      source: 'ga4',
      metricKey: 'ga4',
      titleEs: 'Google Analytics 4 (Usuarios Activos y Sesiones)',
      titleEn: 'Google Analytics 4 (Active Users & Sessions)',
      descriptionEs:
        'Métricas de retención, sesiones comprometidas y duración media si se vincula una propiedad GA4.',
      descriptionEn:
        'Active users, engaged sessions, engagement rate, and avg session duration when a GA4 property is linked.',
      availableNow: params.ga4Connected,
      requiredEnv: ['GA4_PROPERTY_ID', 'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
    },
  ]
}

// ============================================================================
// Punto de Entrada Principal
// ============================================================================

/**
 * Obtiene el snapshot completo de mediciones reales de Google Play Store, Google Play Console
 * (Android Vitals, Publisher Tracks/Reviews, GCS Export Stats) y GA4 (opcional) para `com.tacosgavilan.mobile`.
 *
 * Incluye caché en memoria con TTL de 10 minutos para proteger cuotas y latencia.
 */
export async function getGooglePlayMetrics(
  query: GooglePlayMetricsQuery
): Promise<GooglePlayMetricsSnapshot> {
  const packageName = (query.packageName || GOOGLE_PLAY_PACKAGE_NAME).trim() || GOOGLE_PLAY_PACKAGE_NAME
  const todayIso = getTodayPacificIso()

  let startParts = parseIsoDate(query.startDate)
  let endParts = parseIsoDate(query.endDate)
  if (!endParts) endParts = parseIsoDate(todayIso)!
  if (!startParts) startParts = shiftDateParts(endParts, -29)
  if (compareDateParts(startParts, endParts) > 0) {
    const tmp = startParts
    startParts = endParts
    endParts = tmp
  }

  const startDate = formatDateParts(startParts)
  const endDate = formatDateParts(endParts)
  const cacheKey = `${packageName}|${startDate}|${endDate}`

  const cache = getSnapshotCache()
  if (!query.forceRefresh) {
    const hit = cache.get(cacheKey)
    if (hit && hit.expiresAt > Date.now()) {
      return { ...hit.snapshot, cached: true }
    }
  }

  // Auditoría real de credenciales en el servidor (cero secretos expuestos)
  const playServiceAccount = loadServiceAccountFromEnv([
    'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON',
    'GOOGLE_SERVICE_ACCOUNT_JSON',
    'GOOGLE_PLAY_SERVICE_ACCOUNT_PATH',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ])
  const ga4ServiceAccount =
    loadServiceAccountFromEnv(['GOOGLE_GA4_SERVICE_ACCOUNT_JSON']) || playServiceAccount

  const gcsBucketEnv = (process.env.GOOGLE_PLAY_GCS_BUCKET || '').trim() || null
  const ga4PropertyEnv = (process.env.GA4_PROPERTY_ID || '').trim() || null
  const existingGoogleOAuthDetected = Boolean(
    process.env.GOOGLE_CLIENT_ID &&
      process.env.GOOGLE_CLIENT_SECRET &&
      process.env.GOOGLE_REFRESH_TOKEN
  )

  const credentialsAudit: GooglePlayCredentialsAudit = {
    serviceAccountConfigured: Boolean(playServiceAccount),
    serviceAccountSourceEnv: playServiceAccount?.sourceEnv || null,
    serviceAccountEmailHint: playServiceAccount
      ? maskEmailForAudit(playServiceAccount.clientEmail)
      : null,
    gcsBucketConfigured: Boolean(gcsBucketEnv),
    ga4PropertyConfigured: Boolean(ga4PropertyEnv),
    existingGoogleOAuthDetected,
    existingGoogleOAuthNote: existingGoogleOAuthDetected
      ? 'OAuth GOOGLE_REFRESH_TOKEN existente tiene scope únicamente para Google Business Profile (business.manage), no para Play Console.'
      : 'No se detectó token OAuth de Google con acceso a Play Console.',
  }

  const missingConfig: string[] = []
  if (!playServiceAccount) {
    missingConfig.push('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON')
  }
  if (!gcsBucketEnv) {
    missingConfig.push('GOOGLE_PLAY_GCS_BUCKET')
  }

  // Capa 1: Siempre se consulta en vivo (ficha pública real en Google Play Store)
  const storeListing = await fetchGooglePlayPublicListing(packageName)

  // Capa 2: APIs oficiales de Google Play Console (solo si existe Service Account)
  let vitals: GooglePlayVitalsData = {
    connected: false,
    freshnessDate: null,
    crashRate: null,
    userPerceivedCrashRate: null,
    anrRate: null,
    userPerceivedAnrRate: null,
    slowStartRate: null,
    slowRenderingRate: null,
    lmkRate: null,
    excessiveWakeupRate: null,
    stuckBackgroundWakelockRate: null,
    topErrorIssues: [],
    error: null,
  }

  let publisher: GooglePlayPublisherData = {
    connected: false,
    productionTrack: null,
    tracks: [],
    reviews: [],
    reviewsCountFetched: 0,
    error: null,
  }

  let gcsStats: GooglePlayGcsStatsData = {
    connected: false,
    bucket: gcsBucketEnv ? gcsBucketEnv.replace(/^gs:\/\//i, '').replace(/\/+$/, '') : null,
    installs: null,
    uninstalls: null,
    upgrades: null,
    activeDevices: null,
    currentDeviceInstalls: null,
    storeListingVisitors: null,
    storeListingAcquisitions: null,
    conversionRatePct: null,
    dailySeries: [],
    filesParsed: [],
    error: null,
  }

  if (playServiceAccount) {
    // Ejecutar Capa 2 con concurrencia <= 2
    const [vitalsRes, publisherRes] = await Promise.all([
      fetchPlayReportingVitals(playServiceAccount, packageName, startParts, endParts),
      fetchAndroidPublisherData(playServiceAccount, packageName),
    ])
    vitals = vitalsRes
    publisher = publisherRes

    if (gcsBucketEnv) {
      gcsStats = await fetchGooglePlayGcsStats(
        playServiceAccount,
        gcsBucketEnv,
        packageName,
        startDate,
        endDate,
        startParts,
        endParts
      )
    }
  }

  // Capa 3 (Opcional): GA4 Data API si GA4_PROPERTY_ID + Service Account están presentes
  const ga4 = await fetchGoogleAnalytics4Data(
    ga4ServiceAccount,
    ga4PropertyEnv,
    startDate,
    endDate
  )

  const apiConnected = Boolean(vitals.connected || publisher.connected || gcsStats.connected)

  const unlockableMetrics = buildUnlockableMetricsCatalog({
    publicListingOk: storeListing.fetched && storeListing.published === true,
    vitalsConnected: vitals.connected,
    publisherConnected: publisher.connected,
    gcsConnected: gcsStats.connected,
    ga4Connected: ga4.connected,
  })

  const snapshot: GooglePlayMetricsSnapshot = {
    packageName,
    developerId: storeListing.developerId || GOOGLE_PLAY_DEVELOPER_ID,
    appId: GOOGLE_PLAY_APP_ID,
    startDate,
    endDate,
    fetchedAt: new Date().toISOString(),
    cached: false,
    cacheTtlSeconds: GOOGLE_PLAY_CACHE_TTL_SECONDS,
    apiConnected,
    missingConfig,
    credentialsAudit,
    storeListing,
    vitals,
    publisher,
    gcsStats,
    ga4,
    unlockableMetrics,
  }

  // Evitar crecimiento ilimitado del caché en memoria
  if (cache.size >= GOOGLE_PLAY_MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey) cache.delete(oldestKey)
  }
  cache.set(cacheKey, {
    expiresAt: Date.now() + GOOGLE_PLAY_CACHE_TTL_MS,
    snapshot,
  })

  return snapshot
}
