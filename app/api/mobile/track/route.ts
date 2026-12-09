/**
 * @module app/api/mobile/track/route
 * @description Endpoint público (con soporte de auth opcional sin PII) de telemetría de primera parte
 * para Tacos Gavilan App Clientes en Android, iOS y Web/PWA. Registra eventos sanitizados en
 * `public.activity_logs` bajo `entity_type = 'tacosgavilan_app'` siguiendo el patrón probado de
 * `tacosgavilan_web` (`api/track.js`).
 *
 * @businessRules
 * - **Día Laboral Oficial**: `06:00 AM` a `05:59 AM` del día siguiente en `America/Los_Angeles`.
 * - **Whitelist Estricta de Eventos**: Solo acepta los 13 eventos canónicos definidos en
 *   `APP_TELEMETRY_EVENTS`; rechaza cualquier evento fuera de catálogo con HTTP `400`.
 * - **Cero PII**: Nunca persiste correos, teléfonos ni contraseñas; rechaza `device_id` con `@`,
 *   elimina query strings/fragmentos de `path` y mantiene `ip_address = null` y `user_id = null` en DB.
 * - **Protección de Servidores (`ci_small`)**:
 *   * `dynamic = 'force-dynamic'`, `maxDuration = 30`, singleton `supabaseAdmin`.
 *   * Tope estricto de payload `<= 8 KB` (`413 PAYLOAD_TOO_LARGE`).
 *   * Rate-limit en memoria por IP confiable (`MAX_ENTRIES = 2000`, máx. `120` eventos / 5 min -> HTTP `429`).
 *   * Inserción simple `return=minimal` sin consultas extra a Auth/DB.
 * - **CORS Completo**: Soporta preflight `OPTIONS` y encabezados CORS para Web/PWA y apps nativas Expo.
 *
 * @dataFlow
 * - App Nativa (Android/iOS) o Web/PWA (`CustomerAppV2Pro`) -> `POST /api/mobile/track` ->
 *   Rate-limit + Validación/Sanitización -> `supabaseAdmin.from('activity_logs').insert(...)` ->
 *   `bumpMobileAnalyticsCacheVersion()` -> JSON `{ ok: true, event, business_date, platform, store_id }`.
 *
 * @notes
 * - `activity_logs.user_id` es FK `bigint` hacia `public.users(id)` (personal interno), nunca UUID de
 *   `app_users`; por ello se guarda siempre `user_id: null` y solo la bandera booleana `is_authenticated`.
 * - Filtra crawlers web conocidos (`skipped: 'bot'`), fuentes demo (`v2_demo*` -> `skipped: 'preview'`)
 *   y tráfico web originado en `localhost`/red local o en el laboratorio administrativo `/app` (`skipped: 'local' | 'preview'`),
 *   sin bloquear jamás tráfico real de clientes nativos Android/iOS (`okhttp`, `CFNetwork`, `Expo`).
 */

import { type NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  corsHeaders,
  corsResponse,
  extractTrustedClientIp,
  jsonError,
  jsonOk,
  readBoundedJsonBody,
} from '../_helpers'
import {
  APP_ORDER_CHANNELS,
  APP_TELEMETRY_ENTITY_TYPE,
  APP_TELEMETRY_EVENT_SET,
  APP_TELEMETRY_PLATFORMS,
  APP_TRACK_MAX_PAYLOAD_BYTES,
  OFFICIAL_APP_STORE_BY_ID,
  VALID_APP_STORE_IDS,
  bumpMobileAnalyticsCacheVersion,
  getGavilanBusinessDate,
  normalizeScreenName,
  sanitizeTelemetryString,
  type AppLanguage,
  type AppOrderChannel,
  type AppPlatform,
  type AppTelemetryEvent,
} from '@/lib/mobile-analytics'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

// ============================================================================
// Rate Limiter Acotado en Memoria (MAX_ENTRIES = 2000)
// ============================================================================

const RATE_LIMIT_MAX_ENTRIES = 2000
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000 // 5 minutos
const RATE_LIMIT_MAX_EVENTS = 120

interface TrackRateRecord {
  count: number
  resetAt: number
}

const trackRateMap = new Map<string, TrackRateRecord>()
let rateSweepCounter = 0

function checkTrackRateLimit(ip: string): { limited: boolean; retryAfterSec: number } {
  const key = ip || 'unknown'
  const now = Date.now()

  rateSweepCounter += 1
  if (rateSweepCounter % 200 === 0) {
    for (const [k, rec] of trackRateMap) {
      if (rec.resetAt <= now) {
        trackRateMap.delete(k)
      }
    }
  }

  const existing = trackRateMap.get(key)
  if (existing && existing.resetAt > now) {
    if (existing.count >= RATE_LIMIT_MAX_EVENTS) {
      return {
        limited: true,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      }
    }
    existing.count += 1
    return { limited: false, retryAfterSec: 0 }
  }

  if (!trackRateMap.has(key) && trackRateMap.size >= RATE_LIMIT_MAX_ENTRIES) {
    for (const [k, rec] of trackRateMap) {
      if (rec.resetAt <= now) {
        trackRateMap.delete(k)
      }
      if (trackRateMap.size < RATE_LIMIT_MAX_ENTRIES) break
    }
    if (trackRateMap.size >= RATE_LIMIT_MAX_ENTRIES) {
      const oldestKey = trackRateMap.keys().next().value
      if (oldestKey !== undefined) {
        trackRateMap.delete(oldestKey)
      }
    }
  }

  trackRateMap.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS })
  return { limited: false, retryAfterSec: 0 }
}

// ============================================================================
// Sanitizadores de Entrada (Cero PII)
// ============================================================================

const SEARCH_CRAWLER_UA_REGEX =
  /googlebot|bingbot|yandexbot|baiduspider|duckduckbot|slurp|facebookexternalhit|semrushbot|ahrefsbot|mj12bot|dotbot|petalbot|bytespider|gptbot|claudebot|lighthouse|pingdom|uptimerobot/i

const LOCAL_OR_PRIVATE_HOST_REGEX =
  /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|::1|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})$/i

function classifyHeaderUrlForTelemetrySkip(rawUrl: string | null): 'local' | 'preview' | null {
  if (!rawUrl || !rawUrl.trim()) return null
  try {
    const parsed = new URL(rawUrl.trim())
    const host = parsed.hostname.trim().toLowerCase()
    if (LOCAL_OR_PRIVATE_HOST_REGEX.test(host) || host.endsWith('.local')) {
      return 'local'
    }
    const pathname = parsed.pathname.trim().toLowerCase()
    if (pathname === '/app' || pathname.startsWith('/app/')) {
      return 'preview'
    }
  } catch {
    return null
  }
  return null
}

function detectPreviewOrLocalTelemetry(params: {
  platform: AppPlatform
  source: string | null
  cleanPath: string | null
  origin: string | null
  referer: string | null
}): 'preview' | 'local' | null {
  const { platform, source, cleanPath, origin, referer } = params
  if (source && source.trim().toLowerCase().startsWith('v2_demo')) {
    return 'preview'
  }
  if (platform !== 'web') {
    return null
  }
  if (cleanPath) {
    const p = cleanPath.toLowerCase()
    if (p === '/app' || p.startsWith('/app/')) {
      return 'preview'
    }
  }
  const fromOrigin = classifyHeaderUrlForTelemetrySkip(origin)
  if (fromOrigin) return fromOrigin
  const fromReferer = classifyHeaderUrlForTelemetrySkip(referer)
  if (fromReferer) return fromReferer
  return null
}

const SAFE_VERSION_REGEX = /^[0-9A-Za-z._+-]{1,32}$/
const SAFE_DEVICE_ID_REGEX = /^[A-Za-z0-9._:-]{4,80}$/

function parsePlatform(raw: unknown): { ok: true; value: AppPlatform } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: 'web' }
  }
  if (typeof raw !== 'string') return { ok: false }
  const norm = raw.trim().toLowerCase()
  if ((APP_TELEMETRY_PLATFORMS as readonly string[]).includes(norm)) {
    return { ok: true, value: norm as AppPlatform }
  }
  return { ok: false }
}

function parseLanguage(raw: unknown, acceptLanguageHeader: string | null): AppLanguage {
  if (typeof raw === 'string' && raw.trim()) {
    const norm = raw.trim().toLowerCase()
    if (norm.startsWith('es')) return 'es'
    if (norm.startsWith('en')) return 'en'
  }
  const header = (acceptLanguageHeader || '').trim().toLowerCase()
  return header.startsWith('es') ? 'es' : 'en'
}

function sanitizeAppVersion(raw: unknown): string | null {
  const clean = sanitizeTelemetryString(raw, 32)
  if (!clean) return null
  return SAFE_VERSION_REGEX.test(clean) ? clean : null
}

function sanitizeDeviceId(raw: unknown): string | null {
  const clean = sanitizeTelemetryString(raw, 80)
  if (!clean) return null
  // Bloquear correos u otros patrones PII accidentales
  if (clean.includes('@')) return null
  return SAFE_DEVICE_ID_REGEX.test(clean) ? clean : null
}

function sanitizeStoreId(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isInteger(num)) return null
  return VALID_APP_STORE_IDS.has(num) ? num : null
}

function sanitizeChannel(raw: unknown, event: AppTelemetryEvent): AppOrderChannel | null {
  if (typeof raw === 'string' && raw.trim()) {
    const norm = raw.trim().toLowerCase()
    if ((APP_ORDER_CHANNELS as readonly string[]).includes(norm)) {
      return norm as AppOrderChannel
    }
  }
  if (event === 'fiesta_platter_click') return 'toast_fiesta_platter'
  if (event === 'order_click') return 'order_online'
  return null
}

function sanitizePath(raw: unknown): string | null {
  const clean = sanitizeTelemetryString(raw, 160)
  if (!clean) return null
  // Retirar query string y fragmento para evitar fugas de tokens/PII
  const stripped = clean.split('?')[0].split('#')[0].trim()
  if (!stripped || /javascript:/i.test(stripped)) return null
  if (stripped.startsWith('//')) return null
  return stripped.startsWith('/') ? stripped : `/${stripped}`
}

// ============================================================================
// Handlers HTTP
// ============================================================================

export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const clientIp = extractTrustedClientIp(request.headers)
  const rate = checkTrackRateLimit(clientIp)
  if (rate.limited) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Demasiadas solicitudes de telemetría. Intenta nuevamente en breve.',
        code: 'RATE_LIMITED',
      },
      {
        status: 429,
        headers: {
          ...corsHeaders(),
          'Retry-After': String(rate.retryAfterSec),
        },
      }
    )
  }

  const parsed = await readBoundedJsonBody<unknown>(request, APP_TRACK_MAX_PAYLOAD_BYTES)
  if (!parsed.ok) {
    return jsonError(parsed.message, parsed.status, parsed.code)
  }

  if (!parsed.body || typeof parsed.body !== 'object' || Array.isArray(parsed.body)) {
    return jsonError('El cuerpo debe ser un objeto JSON válido.', 400, 'VALIDATION_ERROR')
  }

  const body = parsed.body as Record<string, unknown>

  // 1. Validación estricta de evento contra whitelist oficial
  const rawEvent = typeof body.event === 'string' ? body.event.trim().toLowerCase() : ''
  if (!rawEvent || !APP_TELEMETRY_EVENT_SET.has(rawEvent)) {
    return jsonError(
      'Evento de telemetría inválido o no permitido.',
      400,
      'INVALID_EVENT'
    )
  }
  const event = rawEvent as AppTelemetryEvent

  // 2. Validación / sanitización de campos
  const platformParsed = parsePlatform(body.platform)
  if (!platformParsed.ok) {
    return jsonError(
      'Plataforma inválida. Valores permitidos: android, ios, web.',
      400,
      'INVALID_PLATFORM'
    )
  }
  const platform = platformParsed.value
  const language = parseLanguage(body.language, request.headers.get('Accept-Language'))
  const appVersion = sanitizeAppVersion(body.app_version)
  const deviceId = sanitizeDeviceId(body.device_id)
  const validStoreId = sanitizeStoreId(body.store_id)
  const storeName = validStoreId ? OFFICIAL_APP_STORE_BY_ID[validStoreId]?.name ?? null : null
  const channel = sanitizeChannel(body.channel, event)
  const screen = normalizeScreenName(body.screen)
  const cleanPath = sanitizePath(body.path)
  const source = sanitizeTelemetryString(body.source, 64)
  const businessDate = getGavilanBusinessDate(new Date())

  // 3. Omitir crawlers web conocidos y tráfico de desarrollo local o laboratorio interno /app
  const ua = sanitizeTelemetryString(request.headers.get('user-agent'), 240)
  if (ua && SEARCH_CRAWLER_UA_REGEX.test(ua)) {
    return jsonOk({
      event,
      business_date: businessDate,
      platform,
      store_id: validStoreId,
      skipped: 'bot',
    })
  }

  const skipInternal = detectPreviewOrLocalTelemetry({
    platform,
    source,
    cleanPath,
    origin: request.headers.get('origin'),
    referer: request.headers.get('referer'),
  })
  if (skipInternal) {
    return jsonOk({
      event,
      business_date: businessDate,
      platform,
      store_id: validStoreId,
      skipped: skipInternal,
    })
  }

  // Bandera booleana sin consulta extra a Auth ni almacenamiento de PII
  const authHeader = request.headers.get('authorization') || ''
  const isAuthenticated = /^Bearer\s+[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/i.test(
    authHeader.trim()
  )

  try {
    const { error: insertErr } = await supabaseAdmin.from('activity_logs').insert({
      user_id: null,
      action: event,
      entity_type: APP_TELEMETRY_ENTITY_TYPE,
      entity_id: validStoreId,
      old_values: null,
      new_values: {
        business_date: businessDate,
        device_id: deviceId,
        platform,
        app_version: appVersion,
        language,
        store_id: validStoreId,
        store_name: storeName,
        channel,
        screen,
        path: cleanPath,
        source,
        is_authenticated: isAuthenticated,
      },
      ip_address: null,
      user_agent: ua,
    })

    if (insertErr) {
      console.error('[api/mobile/track] Supabase insert error:', insertErr.message)
      return jsonError(
        'No se pudo registrar el evento de telemetría.',
        500,
        'DATABASE_ERROR'
      )
    }

    bumpMobileAnalyticsCacheVersion()

    return jsonOk({
      event,
      business_date: businessDate,
      platform,
      store_id: validStoreId,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'unknown'
    console.error('[api/mobile/track] Unhandled error:', msg)
    return jsonError('Error interno al procesar telemetría.', 500, 'INTERNAL_ERROR')
  }
}
