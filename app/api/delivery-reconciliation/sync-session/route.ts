/**
 * @module app/api/delivery-reconciliation/sync-session/route
 * @description Endpoint REST de Producción y Localhost (OPTIONS, GET, POST) para la Extensión Privada
 *              Chrome MV3 (`ap@tacosgavilan.com`) y el modal administrativo de `/admin/conciliar-delivery`.
 *              Expone salud de sesiones de DoorDash, Uber Eats, Grubhub y Toast sin filtrar secretos,
 *              y recibe credenciales frescas validándolas con una sonda viva de solo lectura antes de
 *              cifrarlas con AES-256-GCM en `integrations`.
 *
 * @businessRules
 * - **CORS Multi-Entorno Simultáneo**: Permite `https://tacosgavilan.vercel.app`,
 *   `https://tacosgavilan.com`, `https://www.tacosgavilan.com`, `http://localhost:3000`,
 *   `http://127.0.0.1:3000` y cualquier origen `chrome-extension://*`, reflejando
 *   exactamente el header `Origin` con `Vary: Origin`.
 * - **Doble Autenticación (`authorizeSyncSessionRequest`)**:
 *   1. `Authorization: Bearer teg_dsync_...` validado por hash `SHA-256` en tiempo constante (`crypto.timingSafeEqual`)
 *      contra `integrations.delivery_extension_token` (no revocado).
 *   2. Sesión de Administrador global vía `authorizeDeliveryReconciliationRequest` (`permission: 'sync'`, `requireAllStores: true`).
 * - **Cero Sobrescritura de Sesiones Válidas**: Cada `POST` ejecuta 1 sola sonda viva ligera de solo lectura
 *   (`AbortSignal.timeout(12000)`) contra la plataforma correspondiente ANTES de escribir en Supabase.
 * - **Cero Backfill Pesado en `POST`**: Nunca dispara sincronizaciones de las 15 sucursales dentro de `POST`;
 *   el Vercel Cron Job se encarga de la extracción programada.
 * - **Salud Honesta de Sesiones (`GET`)**:
 *   * `UBER_EATS`: `WARNING_EXPIRING` + `needsRefresh: true` cuando `daysSinceCapture >= 9` o `expiresAt <= 48h`.
 *   * `DOORDASH`: `WARNING_EXPIRING` + `needsRefresh: true` cuando `daysSinceCapture >= 12` o `expiresAt <= 48h`.
 *   * `GRUBHUB`: se renueva autónomamente en Cron vía `/auth/refresh`; solo marca `EXPIRED` si se invalidó
 *     explícitamente (`expires_at <= 1970-01-02`) o registra error de autenticación.
 *
 * @dataFlow
 * - Chrome Extension MV3 / Admin UI -> GET/POST `/api/delivery-reconciliation/sync-session`
 *   -> Sonda ligera (DoorDash / Uber Eats / Grubhub) -> Cifrado AES-256-GCM -> `integrations` (`doordash_merchant`,
 *      `ubereats_merchant`, `grubhub_merchant`, `delivery_sync_status`, `delivery_extension_token`).
 *
 * @notes
 * - Cumple `.agents/rules/server-db-protection.md`: `dynamic = 'force-dynamic'`, `maxDuration = 30`,
 *   `AbortSignal.timeout(12000)`, cero `SELECT *` y cero exposición de cookies/tokens en `GET`.
 */

import crypto from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { authorizeDeliveryReconciliationRequest, checkRateLimit } from '@/lib/auth-server'
import {
  DeliveryPlatformCode,
  computeRealSessionExpiryIso,
  encryptIntegrationSecret,
  filterAuthCookiesForPlatform,
  hasDedicatedIntegrationEncryptionKey,
  invalidateGrubhubTokenCache,
  mergeSetCookieHeaders,
} from '@/lib/delivery-reconciliation'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const EXTENSION_TOKEN_SERVICE_NAME = 'delivery_extension_token'
const SYNC_STATUS_SERVICE_NAME = 'delivery_sync_status'
const DEFAULT_ACCOUNT_EMAIL = 'ap@tacosgavilan.com'
const PROBE_TIMEOUT_MS = 12_000
const DOORDASH_BUSINESS_ID = 137616
const GRUBHUB_AUTH_URL = 'https://api-merchant-gtm.grubhub.com/auth'
const GRUBHUB_ACCOUNTING_HOST = 'https://api-order-processing-gtm.grubhub.com'
const GRUBHUB_DEFAULT_CLIENT_ID =
  'QhYEEP59t2QhjFCMvYhsvdN655YPsNCWzggzM8VoA3FNUhSQbSrixtNhLfCK8RVf'
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const STATIC_ALLOWED_ORIGINS = new Set([
  'https://tacosgavilan.vercel.app',
  'https://tacosgavilan-roques-projects-0663a929.vercel.app',
  'https://tacosgavilan.com',
  'https://www.tacosgavilan.com',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
])
const CHROME_EXTENSION_ORIGIN_REGEX = /^chrome-extension:\/\/[a-zA-Z0-9_-]{8,64}$/
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export type PlatformHealthStatus = 'OK' | 'WARNING_EXPIRING' | 'EXPIRED' | 'NOT_CONNECTED'

export interface PlatformHealth {
  connected: boolean
  status: PlatformHealthStatus
  sessionCapturedAt: string | null
  daysSinceCapture: number | null
  expiresAt: string | null
  lastSyncAt: string | null
  lastError: string | null
  needsRefresh: boolean
}

interface IncomingCookieItem {
  name?: string
  value?: string
  domain?: string
  expirationDate?: number
}

interface SyncSessionPostBody {
  platform?: string
  cookieHeader?: string
  cookies?: IncomingCookieItem[]
  authToken?: string
  refreshToken?: string
  authExp?: string | number
  accountEmail?: string
  source?: string
}

interface SyncSessionAuthResult {
  authorized: boolean
  status: number
  method?: 'extension_token' | 'admin_session'
  accountEmail?: string | null
  actorEmail?: string | null
  error?: string
}

function isAllowedOrigin(origin: string): boolean {
  if (!origin) return false
  if (STATIC_ALLOWED_ORIGINS.has(origin)) return true
  return CHROME_EXTENSION_ORIGIN_REGEX.test(origin)
}

function buildCorsHeaders(request: Request): Record<string, string> {
  const origin = (request.headers.get('origin') || '').trim()
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  }
  if (isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization'
    headers['Access-Control-Allow-Credentials'] = 'true'
    headers['Access-Control-Max-Age'] = '600'
  }
  return headers
}

function jsonWithCors(request: Request, body: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: buildCorsHeaders(request),
  })
}

function getServerEnv(): 'production' | 'localhost' {
  return process.env.VERCEL ? 'production' : 'localhost'
}

function getClientIpKey(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip') || 'local'
  return `sync-session:${forwarded.split(',')[0].trim()}`
}

function safeParseJson<T = Record<string, any>>(raw: string | null | undefined): T | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as T) : null
  } catch {
    return null
  }
}

function extractSetCookieHeaders(headers: Headers): string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] }
  if (typeof anyHeaders.getSetCookie === 'function') {
    const list = anyHeaders.getSetCookie()
    if (Array.isArray(list) && list.length > 0) return list
  }
  const single = headers.get('set-cookie')
  if (!single) return []
  return single
    .split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function getLaDateString(offsetDays = 0): string {
  const target = new Date(Date.now() + offsetDays * 86400000)
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(target)
}

function sanitizeAccountEmail(candidate: unknown, fallback = DEFAULT_ACCOUNT_EMAIL): string {
  if (typeof candidate === 'string') {
    const cleaned = candidate.trim().toLowerCase()
    if (cleaned && cleaned.length <= 160 && EMAIL_REGEX.test(cleaned)) {
      return cleaned
    }
  }
  return fallback
}

function normalizeIncomingCookieHeader(body: SyncSessionPostBody): string {
  if (Array.isArray(body.cookies) && body.cookies.length > 0) {
    const deduped = new Map<string, string>()
    for (const item of body.cookies) {
      const name = String(item?.name || '').trim()
      const value = String(item?.value || '').trim()
      if (!name || !value) continue
      if (/[\r\n;]/.test(name) || /[\r\n]/.test(value)) continue
      deduped.set(name, value)
    }
    return Array.from(deduped.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ')
  }
  return String(body.cookieHeader || '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
}

function countCookiesInHeader(cookieHeader: string): number {
  if (!cookieHeader) return 0
  return cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.includes('=') && part.split('=')[0].trim().length > 0).length
}

function parseFlexibleExpiryMs(raw: string | number | null | undefined, defaultOffsetMs: number): number {
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const numeric = Number(raw)
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric > 1e12 ? numeric : numeric * 1000
    }
    const parsedDate = new Date(String(raw)).getTime()
    if (Number.isFinite(parsedDate) && parsedDate > 0) {
      return parsedDate
    }
  }
  return Date.now() + defaultOffsetMs
}

function matchesPlatformErrorText(platform: DeliveryPlatformCode, message: string): boolean {
  const lower = message.toLowerCase()
  if (platform === 'DOORDASH') return lower.includes('doordash') || lower.includes('dd ')
  if (platform === 'UBER_EATS') return lower.includes('uber')
  if (platform === 'GRUBHUB') return lower.includes('grubhub')
  return false
}

function isAuthErrorMessage(message: string): boolean {
  return /401|403|expirad|cerrad|inv[aá]lid|no conectad|requiere reconex|descifrar|encryption_key|unauthorized|forbidden|refresh/i.test(
    message
  )
}

function extractPlatformLastError(
  platform: DeliveryPlatformCode,
  syncState: Record<string, any>
): string | null {
  const direct = syncState?.lastErrorByPlatform?.[platform]
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim()
  }

  const lastErrors: unknown[] = Array.isArray(syncState?.lastSyncErrors) ? syncState.lastSyncErrors : []
  for (const entry of lastErrors) {
    const text = String(entry || '').trim()
    if (text && matchesPlatformErrorText(platform, text)) {
      return text
    }
  }

  const byStore = syncState?.byStorePlatform
  if (byStore && typeof byStore === 'object') {
    for (const [key, val] of Object.entries<any>(byStore)) {
      if (!key.endsWith(`:${platform}`)) continue
      if (val?.status === 'FAILED' || val?.status === 'NOT_CONNECTED') {
        const cause = String(val?.cause_es || val?.cause || '').trim()
        if (cause) return cause
      }
    }
  }

  return null
}

function buildPlatformHealth(
  platform: DeliveryPlatformCode,
  integrationRow: {
    expires_at?: string | null
    updated_at?: string | null
    token_type?: string | null
  } | null,
  syncState: Record<string, any>,
  nowMs: number
): PlatformHealth {
  const lastSyncAt =
    typeof syncState?.platformLastSync?.[platform] === 'string'
      ? syncState.platformLastSync[platform]
      : null
  const lastError = extractPlatformLastError(platform, syncState)

  if (!integrationRow) {
    return {
      connected: false,
      status: 'NOT_CONNECTED',
      sessionCapturedAt: null,
      daysSinceCapture: null,
      expiresAt: null,
      lastSyncAt,
      lastError,
      needsRefresh: true,
    }
  }

  const capturedFromState = syncState?.sessionCapturedAtByPlatform?.[platform]
  const sessionCapturedAt =
    typeof capturedFromState === 'string' && capturedFromState.trim()
      ? capturedFromState
      : typeof integrationRow.updated_at === 'string'
      ? integrationRow.updated_at
      : null

  const capturedMs = sessionCapturedAt ? new Date(sessionCapturedAt).getTime() : NaN
  const daysSinceCapture = Number.isFinite(capturedMs)
    ? Math.max(0, Math.floor((nowMs - capturedMs) / 86400000))
    : null

  const expiresAt = typeof integrationRow.expires_at === 'string' ? integrationRow.expires_at : null
  const expMs = expiresAt ? new Date(expiresAt).getTime() : NaN
  const isExplicitlyInvalidated = Number.isFinite(expMs) && expMs <= 86400000
  const hasAuthError = Boolean(lastError && isAuthErrorMessage(lastError))

  if (platform === 'GRUBHUB') {
    const expired = isExplicitlyInvalidated || hasAuthError
    return {
      connected: !expired,
      status: expired ? 'EXPIRED' : 'OK',
      sessionCapturedAt,
      daysSinceCapture,
      expiresAt,
      lastSyncAt,
      lastError,
      needsRefresh: expired,
    }
  }

  const isExpiredByTime = Number.isFinite(expMs) && expMs <= nowMs
  if (isExplicitlyInvalidated || isExpiredByTime || hasAuthError) {
    return {
      connected: false,
      status: 'EXPIRED',
      sessionCapturedAt,
      daysSinceCapture,
      expiresAt,
      lastSyncAt,
      lastError,
      needsRefresh: true,
    }
  }

  const expiresWithin48h = Number.isFinite(expMs) && expMs - nowMs <= 48 * 3600 * 1000
  const warnByAge =
    platform === 'UBER_EATS'
      ? daysSinceCapture !== null && daysSinceCapture >= 9
      : daysSinceCapture !== null && daysSinceCapture >= 12

  if (warnByAge || expiresWithin48h) {
    return {
      connected: true,
      status: 'WARNING_EXPIRING',
      sessionCapturedAt,
      daysSinceCapture,
      expiresAt,
      lastSyncAt,
      lastError,
      needsRefresh: true,
    }
  }

  return {
    connected: true,
    status: 'OK',
    sessionCapturedAt,
    daysSinceCapture,
    expiresAt,
    lastSyncAt,
    lastError,
    needsRefresh: false,
  }
}

async function authorizeSyncSessionRequest(
  request: NextRequest,
  isWriteOperation: boolean
): Promise<SyncSessionAuthResult> {
  const authHeader = request.headers.get('authorization') || request.headers.get('Authorization') || ''
  const trimmedAuth = authHeader.trim()

  // Opción 1: Llave de ámbito restringido de la Extensión Chrome (`Authorization: Bearer teg_dsync_...`)
  if (/^Bearer\s+teg_dsync_/i.test(trimmedAuth)) {
    const rawToken = trimmedAuth.replace(/^Bearer\s+/i, '').trim()
    if (rawToken.length < 24 || rawToken.length > 256) {
      return { authorized: false, status: 401, error: 'Llave de extensión inválida.' }
    }

    const { data: tokenRow, error } = await supabaseAdmin
      .from('integrations')
      .select('id, realm_id, access_token')
      .eq('service_name', EXTENSION_TOKEN_SERVICE_NAME)
      .maybeSingle()

    if (error || !tokenRow?.access_token) {
      return { authorized: false, status: 401, error: 'Llave de extensión no encontrada o revocada.' }
    }

    const stored = safeParseJson<Record<string, any>>(tokenRow.access_token)
    if (!stored) {
      return { authorized: false, status: 401, error: 'Llave de extensión revocada o inactiva.' }
    }

    const incomingHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex')
    const incomingBuf = Buffer.from(incomingHash, 'utf8')

    // Multi-PC: validar contra TODAS las llaves activas en `tokens[]` (o fallback legado de llave única)
    const hasTokensArray = Array.isArray(stored.tokens)
    let matchedIndex = -1
    let matchedEntry: Record<string, any> | null = null

    if (hasTokensArray) {
      for (let i = 0; i < stored.tokens.length; i++) {
        const entry = stored.tokens[i]
        if (!entry || entry.revoked === true || typeof entry.hash !== 'string' || entry.hash.length !== 64) {
          continue
        }
        const candidateBuf = Buffer.from(entry.hash, 'utf8')
        if (
          candidateBuf.byteLength === incomingBuf.byteLength &&
          crypto.timingSafeEqual(incomingBuf, candidateBuf)
        ) {
          matchedIndex = i
          matchedEntry = entry
        }
      }
    } else if (stored.revoked !== true && typeof stored.hash === 'string' && stored.hash.length === 64) {
      const storedBuf = Buffer.from(stored.hash, 'utf8')
      if (storedBuf.byteLength === incomingBuf.byteLength && crypto.timingSafeEqual(incomingBuf, storedBuf)) {
        matchedEntry = stored
      }
    }

    if (!matchedEntry) {
      return { authorized: false, status: 401, error: 'Llave de extensión inválida o revocada.' }
    }

    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const prevLastUsedMs = matchedEntry.lastUsedAt ? new Date(matchedEntry.lastUsedAt).getTime() : 0
    if (isWriteOperation || !Number.isFinite(prevLastUsedMs) || nowMs - prevLastUsedMs > 60_000) {
      try {
        const nextPayload: Record<string, any> = {
          ...stored,
          lastUsedAt: nowIso,
        }
        if (hasTokensArray && matchedIndex >= 0) {
          nextPayload.tokens = stored.tokens.map((item: any, idx: number) =>
            idx === matchedIndex ? { ...item, lastUsedAt: nowIso } : item
          )
        }
        await supabaseAdmin
          .from('integrations')
          .update({ access_token: JSON.stringify(nextPayload), updated_at: nowIso })
          .eq('id', tokenRow.id)
      } catch {
        // No interrumpir flujo principal si falla la marca de último uso
      }
    }

    const resolvedEmail = sanitizeAccountEmail(
      matchedEntry.accountEmail || stored.accountEmail || tokenRow.realm_id,
      DEFAULT_ACCOUNT_EMAIL
    )
    return {
      authorized: true,
      status: 200,
      method: 'extension_token',
      accountEmail: resolvedEmail,
      actorEmail: resolvedEmail,
    }
  }

  // Opción 2: Sesión estándar de Administrador global de Tacos Gavilan
  const adminAuth = await authorizeDeliveryReconciliationRequest(request, supabaseAdmin, {
    permission: 'sync',
    requireAllStores: true,
  })
  if (adminAuth.authorized) {
    return {
      authorized: true,
      status: 200,
      method: 'admin_session',
      accountEmail: null,
      actorEmail: adminAuth.user?.email || null,
    }
  }

  return {
    authorized: false,
    status: 401,
    error: adminAuth.error || 'No autorizado: Se requiere llave de extensión válida o sesión de Administrador.',
  }
}

async function upsertIntegrationCredentialRow(params: {
  serviceName: 'doordash_merchant' | 'ubereats_merchant' | 'grubhub_merchant'
  accessToken: string
  refreshToken?: string
  tokenType: 'Cookie' | 'Bearer'
  expiresAt: string
  updatedAt: string
}): Promise<void> {
  const { data: existing, error: lookupErr } = await supabaseAdmin
    .from('integrations')
    .select('id, refresh_token')
    .eq('service_name', params.serviceName)
    .maybeSingle()

  if (lookupErr) {
    throw new Error(`Error consultando integrations.${params.serviceName}: ${lookupErr.message}`)
  }

  if (existing?.id) {
    const updateData: Record<string, any> = {
      access_token: params.accessToken,
      token_type: params.tokenType,
      expires_at: params.expiresAt,
      updated_at: params.updatedAt,
    }
    if (params.refreshToken) {
      updateData.refresh_token = params.refreshToken
    }
    const { error: updErr } = await supabaseAdmin
      .from('integrations')
      .update(updateData)
      .eq('id', existing.id)
    if (updErr) {
      throw new Error(`Error actualizando integrations.${params.serviceName}: ${updErr.message}`)
    }
  } else {
    const { error: insErr } = await supabaseAdmin.from('integrations').insert({
      service_name: params.serviceName,
      realm_id: 'all_15_stores',
      access_token: params.accessToken,
      refresh_token:
        params.refreshToken ||
        (params.tokenType === 'Cookie' ? 'encrypted_cookie_session' : 'grubhub_session'),
      token_type: params.tokenType,
      expires_at: params.expiresAt,
      updated_at: params.updatedAt,
    })
    if (insErr) {
      throw new Error(`Error insertando integrations.${params.serviceName}: ${insErr.message}`)
    }
  }
}

async function updateSyncStatusAfterSessionCapture(params: {
  platform: DeliveryPlatformCode
  capturedAt: string
  accountEmail: string
  source: string
}): Promise<void> {
  const { data: existingRow, error: lookupErr } = await supabaseAdmin
    .from('integrations')
    .select('id, access_token')
    .eq('service_name', SYNC_STATUS_SERVICE_NAME)
    .maybeSingle()

  if (lookupErr) {
    console.warn('[sync-session] Error leyendo delivery_sync_status:', lookupErr.message)
    return
  }

  const prevState = safeParseJson<Record<string, any>>(existingRow?.access_token) || {}
  const prevCapturedMap =
    prevState.sessionCapturedAtByPlatform && typeof prevState.sessionCapturedAtByPlatform === 'object'
      ? { ...prevState.sessionCapturedAtByPlatform }
      : {}
  prevCapturedMap[params.platform] = params.capturedAt

  const prevLastErrors: string[] = Array.isArray(prevState.lastSyncErrors)
    ? prevState.lastSyncErrors.map(String)
    : []
  const cleanedLastErrors = prevLastErrors.filter(
    (msg) => !(matchesPlatformErrorText(params.platform, msg) && isAuthErrorMessage(msg))
  )

  const prevLastErrorByPlatform =
    prevState.lastErrorByPlatform && typeof prevState.lastErrorByPlatform === 'object'
      ? { ...prevState.lastErrorByPlatform }
      : {}
  if (
    typeof prevLastErrorByPlatform[params.platform] === 'string' &&
    isAuthErrorMessage(prevLastErrorByPlatform[params.platform])
  ) {
    delete prevLastErrorByPlatform[params.platform]
  }

  const prevAlertMap =
    prevState.lastAlertSentAtByPlatform && typeof prevState.lastAlertSentAtByPlatform === 'object'
      ? { ...prevState.lastAlertSentAtByPlatform }
      : {}
  delete prevAlertMap[params.platform]

  const prevSourceMap =
    prevState.sessionSourceByPlatform && typeof prevState.sessionSourceByPlatform === 'object'
      ? { ...prevState.sessionSourceByPlatform }
      : {}
  prevSourceMap[params.platform] = params.source

  const nextState = {
    ...prevState,
    accountEmail: params.accountEmail,
    sessionCapturedAtByPlatform: prevCapturedMap,
    sessionSourceByPlatform: prevSourceMap,
    lastSyncErrors: cleanedLastErrors,
    lastErrorByPlatform: prevLastErrorByPlatform,
    lastAlertSentAtByPlatform: prevAlertMap,
  }

  const serialized = JSON.stringify(nextState)
  if (existingRow?.id) {
    const { error: updErr } = await supabaseAdmin
      .from('integrations')
      .update({
        access_token: serialized,
        updated_at: params.capturedAt,
      })
      .eq('id', existingRow.id)
    if (updErr) {
      console.warn('[sync-session] Error actualizando delivery_sync_status:', updErr.message)
    }
  } else {
    const { error: insErr } = await supabaseAdmin.from('integrations').insert({
      service_name: SYNC_STATUS_SERVICE_NAME,
      realm_id: 'all_15_stores',
      access_token: serialized,
      refresh_token: 'sync_status',
      token_type: 'JSON',
      expires_at: new Date(Date.now() + 3650 * 86400000).toISOString(),
      updated_at: params.capturedAt,
    })
    if (insErr) {
      console.warn('[sync-session] Error insertando delivery_sync_status:', insErr.message)
    }
  }
}

async function exchangeGrubhubRefreshToken(refreshToken: string): Promise<{
  ok: boolean
  status: number
  accessToken?: string
  refreshToken?: string
  expiresAtMs?: number
  error?: string
}> {
  const clientId = process.env.GRUBHUB_CLIENT_ID || GRUBHUB_DEFAULT_CLIENT_ID
  try {
    const res = await fetch(`${GRUBHUB_AUTH_URL}/refresh`, {
      method: 'POST',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: 'https://restaurant.grubhub.com',
        Referer: 'https://restaurant.grubhub.com/',
        'User-Agent': BROWSER_USER_AGENT,
      },
      body: JSON.stringify({
        client_id: clientId,
        refresh_token: refreshToken,
      }),
    })

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `Grubhub /auth/refresh rechazó el refresh_token (HTTP ${res.status}).`,
      }
    }

    const data: any = await res.json().catch(() => ({}))
    const accessToken = String(data?.session_handle?.access_token || '').trim()
    const nextRefresh = String(data?.session_handle?.refresh_token || refreshToken).trim()
    if (!accessToken) {
      return {
        ok: false,
        status: 502,
        error: 'Grubhub /auth/refresh devolvió 200 pero sin access_token válido.',
      }
    }

    const expiresAtMs = parseFlexibleExpiryMs(
      data?.session_handle?.token_expire_time,
      50 * 60 * 1000
    )

    return {
      ok: true,
      status: 200,
      accessToken,
      refreshToken: nextRefresh,
      expiresAtMs,
    }
  } catch (err: any) {
    return {
      ok: false,
      status: 504,
      error: `Timeout o error de red validando Grubhub /auth/refresh: ${err?.message || 'network error'}`,
    }
  }
}

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: buildCorsHeaders(request),
  })
}

export async function GET(request: NextRequest) {
  const rate = checkRateLimit(getClientIpKey(request), 120, 60_000)
  if (rate.limited) {
    return jsonWithCors(
      request,
      { ok: false, error: `Demasiadas solicitudes. Reintenta en ${rate.retryAfterSec}s.` },
      429
    )
  }

  const auth = await authorizeSyncSessionRequest(request, false)
  if (!auth.authorized) {
    return jsonWithCors(request, { ok: false, error: auth.error }, auth.status)
  }

  try {
    // Lectura estricta de metadatos (sin cargar cookies/tokens cifrados de DD/Uber/Grubhub)
    const [merchantRes, metaRes] = await Promise.all([
      supabaseAdmin
        .from('integrations')
        .select('service_name, realm_id, token_type, expires_at, updated_at')
        .in('service_name', ['doordash_merchant', 'ubereats_merchant', 'grubhub_merchant']),
      supabaseAdmin
        .from('integrations')
        .select('service_name, realm_id, access_token, updated_at')
        .in('service_name', [SYNC_STATUS_SERVICE_NAME, EXTENSION_TOKEN_SERVICE_NAME]),
    ])

    if (merchantRes.error) {
      return jsonWithCors(
        request,
        { ok: false, error: `Error leyendo metadatos de sesiones: ${merchantRes.error.message}` },
        500
      )
    }
    if (metaRes.error) {
      return jsonWithCors(
        request,
        { ok: false, error: `Error leyendo estado de sincronización: ${metaRes.error.message}` },
        500
      )
    }

    const byService = new Map<string, any>()
    for (const row of merchantRes.data || []) {
      byService.set(String(row.service_name), row)
    }

    let syncState: Record<string, any> = {}
    let tokenMeta: Record<string, any> = {}
    let tokenRealmId: string | null = null
    for (const row of metaRes.data || []) {
      if (row.service_name === SYNC_STATUS_SERVICE_NAME) {
        syncState = safeParseJson<Record<string, any>>(row.access_token) || {}
      } else if (row.service_name === EXTENSION_TOKEN_SERVICE_NAME) {
        tokenMeta = safeParseJson<Record<string, any>>(row.access_token) || {}
        tokenRealmId = row.realm_id || null
      }
    }

    const nowMs = Date.now()
    const accountEmail = sanitizeAccountEmail(
      syncState.accountEmail || tokenMeta.accountEmail || tokenRealmId || auth.accountEmail,
      DEFAULT_ACCOUNT_EMAIL
    )

    return jsonWithCors(request, {
      ok: true,
      serverEnv: getServerEnv(),
      accountEmail,
      platforms: {
        DOORDASH: buildPlatformHealth('DOORDASH', byService.get('doordash_merchant') || null, syncState, nowMs),
        UBER_EATS: buildPlatformHealth('UBER_EATS', byService.get('ubereats_merchant') || null, syncState, nowMs),
        GRUBHUB: buildPlatformHealth('GRUBHUB', byService.get('grubhub_merchant') || null, syncState, nowMs),
        TOAST: { status: 'PERMANENT_OAUTH' },
      },
    })
  } catch (err: any) {
    console.error('[sync-session GET] Error:', err)
    return jsonWithCors(
      request,
      { ok: false, error: err?.message || 'Error interno consultando salud de sesiones.' },
      500
    )
  }
}

export async function POST(request: NextRequest) {
  const rate = checkRateLimit(getClientIpKey(request), 60, 60_000)
  if (rate.limited) {
    return jsonWithCors(
      request,
      { ok: false, error: `Demasiadas solicitudes. Reintenta en ${rate.retryAfterSec}s.` },
      429
    )
  }

  const auth = await authorizeSyncSessionRequest(request, true)
  if (!auth.authorized) {
    return jsonWithCors(request, { ok: false, error: auth.error }, auth.status)
  }

  if (!hasDedicatedIntegrationEncryptionKey()) {
    return jsonWithCors(
      request,
      {
        ok: false,
        verified: false,
        error: 'INTEGRATION_ENCRYPTION_KEY no está configurada en el servidor para cifrar sesiones.',
      },
      500
    )
  }

  let body: SyncSessionPostBody
  try {
    const parsed = await request.json()
    if (!parsed || typeof parsed !== 'object') {
      return jsonWithCors(request, { ok: false, error: 'Payload JSON inválido.' }, 400)
    }
    body = parsed as SyncSessionPostBody
  } catch {
    return jsonWithCors(request, { ok: false, error: 'Cuerpo JSON inválido o vacío.' }, 400)
  }

  const platform = String(body.platform || '').trim().toUpperCase() as DeliveryPlatformCode
  if (platform !== 'DOORDASH' && platform !== 'UBER_EATS' && platform !== 'GRUBHUB') {
    return jsonWithCors(
      request,
      { ok: false, error: "Plataforma inválida. Usa 'DOORDASH', 'UBER_EATS' o 'GRUBHUB'." },
      400
    )
  }

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const serverEnv = getServerEnv()
  const accountEmail = sanitizeAccountEmail(
    body.accountEmail || auth.accountEmail,
    DEFAULT_ACCOUNT_EMAIL
  )
  const source =
    typeof body.source === 'string' && body.source.trim()
      ? body.source.trim().slice(0, 64)
      : auth.method === 'extension_token'
      ? 'chrome_extension_mv3'
      : 'admin_session'

  const startDate7d = getLaDateString(-7)
  const endDateToday = getLaDateString(0)

  try {
    if (platform === 'DOORDASH') {
      const rawCookie = normalizeIncomingCookieHeader(body)
      const filteredCookie = filterAuthCookiesForPlatform('DOORDASH', rawCookie)
      if (!filteredCookie) {
        return jsonWithCors(
          request,
          { ok: false, verified: false, platform, error: 'No se recibieron cookies de autenticación de DoorDash.' },
          400
        )
      }

      // 1 sola sonda viva ligera de solo lectura ANTES de escribir en Supabase
      let probeRes: Response
      try {
        probeRes = await fetch(
          'https://merchant-portal.doordash.com/merchant-analytics-service/api/v2/payout_summaries',
          {
            method: 'POST',
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            headers: {
              'Content-Type': 'application/json',
              Cookie: filteredCookie,
              'User-Agent': BROWSER_USER_AGENT,
              Origin: 'https://www.doordash.com',
              Referer: 'https://www.doordash.com/',
            },
            body: JSON.stringify({
              storeIds: [],
              businessIds: [DOORDASH_BUSINESS_ID],
              organizations: [],
              dateRange: {
                startDate: `${startDate7d}T07:00:00.000Z`,
                endDate: `${endDateToday}T23:59:59.999Z`,
              },
              filtersList: [{ channelsList: [3] }],
              storeFilterGranularity: null,
              page: { offset: 0, limit: 1 },
            }),
          }
        )
      } catch (probeErr: any) {
        return jsonWithCors(
          request,
          {
            ok: false,
            verified: false,
            platform,
            error: `Timeout o error de red validando sesión de DoorDash: ${probeErr?.message || 'network error'}`,
          },
          502
        )
      }

      if (!probeRes.ok) {
        const statusOut = probeRes.status === 401 || probeRes.status === 403 ? 401 : 502
        return jsonWithCors(
          request,
          {
            ok: false,
            verified: false,
            platform,
            probeStatus: probeRes.status,
            error: `Sesión de DoorDash rechazada por el servidor (HTTP ${probeRes.status}). No se sobrescribió Supabase.`,
          },
          statusOut
        )
      }

      const setCookies = extractSetCookieHeaders(probeRes.headers)
      const { mergedCookie } = mergeSetCookieHeaders('DOORDASH', filteredCookie, setCookies)
      const finalCookie = mergedCookie || filteredCookie
      const expiresAt = computeRealSessionExpiryIso('DOORDASH', finalCookie, nowMs)
      const encryptedCookie = encryptIntegrationSecret(finalCookie)

      await upsertIntegrationCredentialRow({
        serviceName: 'doordash_merchant',
        accessToken: encryptedCookie,
        refreshToken: 'encrypted_cookie_session',
        tokenType: 'Cookie',
        expiresAt,
        updatedAt: nowIso,
      })

      await updateSyncStatusAfterSessionCapture({
        platform: 'DOORDASH',
        capturedAt: nowIso,
        accountEmail,
        source,
      })

      return jsonWithCors(request, {
        ok: true,
        platform: 'DOORDASH',
        verified: true,
        serverEnv,
        capturedAt: nowIso,
        expiresAt,
        cookiesKept: countCookiesInHeader(finalCookie),
      })
    }

    if (platform === 'UBER_EATS') {
      const rawCookie = normalizeIncomingCookieHeader(body)
      const filteredCookie = filterAuthCookiesForPlatform('UBER_EATS', rawCookie)
      if (!filteredCookie) {
        return jsonWithCors(
          request,
          { ok: false, verified: false, platform, error: 'No se recibieron cookies de autenticación de Uber Eats.' },
          400
        )
      }

      const { data: storeRow, error: mapErr } = await supabaseAdmin
        .from('delivery_platform_store_mappings')
        .select('store_id, ubereats_store_uuid, ubereats_org_uuid')
        .not('ubereats_store_uuid', 'is', null)
        .not('ubereats_org_uuid', 'is', null)
        .order('store_id', { ascending: true })
        .limit(1)
        .maybeSingle()

      if (mapErr || !storeRow?.ubereats_store_uuid || !storeRow?.ubereats_org_uuid) {
        return jsonWithCors(
          request,
          {
            ok: false,
            verified: false,
            platform,
            error: 'No se encontró una sucursal mapeada con ubereats_store_uuid y ubereats_org_uuid para la sonda viva.',
          },
          500
        )
      }

      const storeUuid = String(storeRow.ubereats_store_uuid).trim()
      const orgUuid = String(storeRow.ubereats_org_uuid).trim()

      // 1 sola sonda viva ligera de solo lectura ANTES de escribir en Supabase
      let probeRes: Response
      try {
        probeRes = await fetch(
          'https://merchants.ubereats.com/manager/api/listPayoutsHistory?localeCode=en-US',
          {
            method: 'POST',
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            headers: {
              'Content-Type': 'application/json',
              'x-csrf-token': 'x',
              'User-Agent': BROWSER_USER_AGENT,
              Cookie: `${filteredCookie}; selectedRestaurant=${storeUuid}`,
            },
            body: JSON.stringify({
              orgUUIDs: [orgUuid],
              isOngoingSettlementRequired: false,
              locale: 'en-US',
              startDate: startDate7d,
              endDate: endDateToday,
              pagination: { pageSize: 1, offset: 0 },
            }),
          }
        )
      } catch (probeErr: any) {
        return jsonWithCors(
          request,
          {
            ok: false,
            verified: false,
            platform,
            error: `Timeout o error de red validando sesión de Uber Eats: ${probeErr?.message || 'network error'}`,
          },
          502
        )
      }

      if (!probeRes.ok) {
        const statusOut = probeRes.status === 401 || probeRes.status === 403 ? 401 : 502
        return jsonWithCors(
          request,
          {
            ok: false,
            verified: false,
            platform,
            probeStatus: probeRes.status,
            error: `Sesión de Uber Eats rechazada por el servidor (HTTP ${probeRes.status}). No se sobrescribió Supabase.`,
          },
          statusOut
        )
      }

      const setCookies = extractSetCookieHeaders(probeRes.headers)
      const { mergedCookie } = mergeSetCookieHeaders('UBER_EATS', filteredCookie, setCookies)
      const finalCookie = mergedCookie || filteredCookie
      const expiresAt = computeRealSessionExpiryIso('UBER_EATS', finalCookie, nowMs)
      const encryptedCookie = encryptIntegrationSecret(finalCookie)

      await upsertIntegrationCredentialRow({
        serviceName: 'ubereats_merchant',
        accessToken: encryptedCookie,
        refreshToken: 'encrypted_cookie_session',
        tokenType: 'Cookie',
        expiresAt,
        updatedAt: nowIso,
      })

      await updateSyncStatusAfterSessionCapture({
        platform: 'UBER_EATS',
        capturedAt: nowIso,
        accountEmail,
        source,
      })

      return jsonWithCors(request, {
        ok: true,
        platform: 'UBER_EATS',
        verified: true,
        serverEnv,
        capturedAt: nowIso,
        expiresAt,
        cookiesKept: countCookiesInHeader(finalCookie),
      })
    }

    // platform === 'GRUBHUB'
    const incomingAccess = String(body.authToken || '')
      .replace(/^Bearer\s+/i, '')
      .trim()
    const incomingRefresh = String(body.refreshToken || '').trim()
    if (!incomingAccess && !incomingRefresh) {
      return jsonWithCors(
        request,
        {
          ok: false,
          verified: false,
          platform: 'GRUBHUB',
          error: 'Se requiere authToken o refreshToken válido de Grubhub.',
        },
        400
      )
    }

    let finalAccessToken = incomingAccess
    let finalRefreshToken = incomingRefresh
    let finalExpMs = parseFlexibleExpiryMs(body.authExp, 50 * 60 * 1000)
    let verifiedLive = false

    const needsImmediateRefresh = !finalAccessToken || finalExpMs <= nowMs + 60_000
    if (needsImmediateRefresh) {
      if (!finalRefreshToken) {
        return jsonWithCors(
          request,
          {
            ok: false,
            verified: false,
            platform: 'GRUBHUB',
            error: 'El authToken de Grubhub expiró y no se proporcionó refreshToken.',
          },
          401
        )
      }
      const exchanged = await exchangeGrubhubRefreshToken(finalRefreshToken)
      if (!exchanged.ok || !exchanged.accessToken) {
        const statusOut = exchanged.status === 401 || exchanged.status === 403 ? 401 : 502
        return jsonWithCors(
          request,
          {
            ok: false,
            verified: false,
            platform: 'GRUBHUB',
            probeStatus: exchanged.status,
            error: exchanged.error || 'No se pudo validar refresh_token de Grubhub.',
          },
          statusOut
        )
      }
      finalAccessToken = exchanged.accessToken
      finalRefreshToken = exchanged.refreshToken || finalRefreshToken
      finalExpMs = exchanged.expiresAtMs || Date.now() + 50 * 60 * 1000
      verifiedLive = true
    }

    if (!verifiedLive) {
      const { data: ghStoreRow, error: ghMapErr } = await supabaseAdmin
        .from('delivery_platform_store_mappings')
        .select('store_id, grubhub_cust_id')
        .not('grubhub_cust_id', 'is', null)
        .order('store_id', { ascending: true })
        .limit(1)
        .maybeSingle()

      if (ghMapErr || !ghStoreRow?.grubhub_cust_id) {
        return jsonWithCors(
          request,
          {
            ok: false,
            verified: false,
            platform: 'GRUBHUB',
            error: 'No se encontró una sucursal mapeada con grubhub_cust_id para validar el token.',
          },
          500
        )
      }

      const custId = String(ghStoreRow.grubhub_cust_id).trim()
      const depUrl =
        `${GRUBHUB_ACCOUNTING_HOST}/merchant/accounting/customers/${encodeURIComponent(custId)}/deposits/summary` +
        `?startTime=${encodeURIComponent(`${startDate7d}T00:00:00.000Z`)}` +
        `&endTime=${encodeURIComponent(`${endDateToday}T23:59:59.999Z`)}`

      let ghProbeRes: Response | null = null
      try {
        ghProbeRes = await fetch(depUrl, {
          method: 'GET',
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${finalAccessToken}`,
            Accept: 'application/json, text/plain, */*',
            Origin: 'https://restaurant.grubhub.com',
            Referer: 'https://restaurant.grubhub.com/',
            'User-Agent': BROWSER_USER_AGENT,
          },
        })
      } catch (probeErr: any) {
        return jsonWithCors(
          request,
          {
            ok: false,
            verified: false,
            platform: 'GRUBHUB',
            error: `Timeout o error de red validando sesión de Grubhub: ${probeErr?.message || 'network error'}`,
          },
          502
        )
      }

      if (ghProbeRes.ok) {
        verifiedLive = true
      } else if ((ghProbeRes.status === 401 || ghProbeRes.status === 403) && finalRefreshToken) {
        // Fallback único a /auth/refresh si el access_token local estaba vencido pero el refresh_token es válido
        const exchanged = await exchangeGrubhubRefreshToken(finalRefreshToken)
        if (exchanged.ok && exchanged.accessToken) {
          finalAccessToken = exchanged.accessToken
          finalRefreshToken = exchanged.refreshToken || finalRefreshToken
          finalExpMs = exchanged.expiresAtMs || Date.now() + 50 * 60 * 1000
          verifiedLive = true
        } else {
          const statusOut = exchanged.status === 401 || exchanged.status === 403 ? 401 : 502
          return jsonWithCors(
            request,
            {
              ok: false,
              verified: false,
              platform: 'GRUBHUB',
              probeStatus: exchanged.status,
              error: `Sesión de Grubhub rechazada (deposits HTTP ${ghProbeRes.status}, refresh HTTP ${exchanged.status}). No se sobrescribió Supabase.`,
            },
            statusOut
          )
        }
      } else {
        const statusOut = ghProbeRes.status === 401 || ghProbeRes.status === 403 ? 401 : 502
        return jsonWithCors(
          request,
          {
            ok: false,
            verified: false,
            platform: 'GRUBHUB',
            probeStatus: ghProbeRes.status,
            error: `Sesión de Grubhub rechazada por el servidor (HTTP ${ghProbeRes.status}). No se sobrescribió Supabase.`,
          },
          statusOut
        )
      }
    }

    const expiresAt = new Date(finalExpMs).toISOString()
    await upsertIntegrationCredentialRow({
      serviceName: 'grubhub_merchant',
      accessToken: encryptIntegrationSecret(finalAccessToken),
      refreshToken: finalRefreshToken ? encryptIntegrationSecret(finalRefreshToken) : undefined,
      tokenType: 'Bearer',
      expiresAt,
      updatedAt: nowIso,
    })

    invalidateGrubhubTokenCache()

    await updateSyncStatusAfterSessionCapture({
      platform: 'GRUBHUB',
      capturedAt: nowIso,
      accountEmail,
      source,
    })

    return jsonWithCors(request, {
      ok: true,
      platform: 'GRUBHUB',
      verified: true,
      serverEnv,
      capturedAt: nowIso,
      expiresAt,
      cookiesKept: finalRefreshToken ? 2 : 1,
    })
  } catch (err: any) {
    console.error(`[sync-session POST ${platform}] Error:`, err)
    return jsonWithCors(
      request,
      {
        ok: false,
        verified: false,
        platform,
        error: err?.message || `Error interno guardando sesión de ${platform}.`,
      },
      500
    )
  }
}
