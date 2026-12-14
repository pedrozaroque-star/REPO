/**
 * @module lib/device-telemetry-server
 * @description Motor de servidor (Node.js) para registrar y actualizar dispositivos conectados y su
 *              bitácora cronológica de ingresos en Supabase (`public.system_devices` y
 *              `public.device_access_logs`) respetando estrictamente las reglas de protección de servidor.
 *
 * @businessRules
 * - Extrae IP real y geolocalización aproximada desde cabeceras Vercel Edge (`x-vercel-ip-*`)
 *   y cabeceras `Sec-CH-UA*` sin llamadas a APIs externas de pago.
 * - Preserva siempre los metadatos administrativos (`custom_label`, `trust_status`, `admin_notes`)
 *   y los specs físicos de hardware cuando un evento proviene solo del servidor (ej. login API).
 * - Calcula `business_date` y `shift_period` (`AM` 6:00 AM–4:59 PM / `PM` 5:00 PM–5:59 AM) en
 *   `America/Los_Angeles` usando `lib/business-date.ts`.
 * - Aplica `UPSERT` atómico por `device_uid` y `(device_uid, session_key)` con proyecciones explícitas
 *   (CERO `SELECT *`) y límites estrictos en `known_users` (máx 12) y `recent_paths` (máx 15).
 * - `recordServerLoginEvent` es 100% no bloqueante / a prueba de fallos: nunca interrumpe un login.
 *
 * @dataFlow
 * - `/api/devices/track` | `/api/login` | `/api/auth/google/callback` | `/api/auth/refresh` | `/api/mobile/auth/verify-otp`
 *   | `/api/remote-control/agent/heartbeat` | `/api/remote-control/tv-bridge` | `/api/remote-control/web-bridge`
 *   | `/api/order-ready/telemetry`
 *   -> `upsertDeviceAndAccessLog()` / `mirrorPassiveStoreDevice()` -> `supabaseAdmin` -> `public.system_devices` + `public.device_access_logs`.
 *
 * @notes
 * - [2026-12-01] Validación estricta por allowlist de `eventType` (7 valores CHECK) y `appMode` (5 valores CHECK);
 *   resolución segura de sucursal usando `actor?.storeCode?.trim() || actor?.storeId` y `formatStoreDisplayName`
 *   para garantizar que nunca se persistan números `#` en nombres de tienda.
 * - [2026-12-01] `mergeParsedEnvironmentWithExisting` preserva especificaciones físicas/SO precisas ya detectadas
 *   vía Client Hints o `maxTouchPoints` (`Windows 10/11`, modelos específicos Android/Mac, `iPadOS`/`tablet`, categoría
 *   conocida) ante peticiones subsecuentes sin Client Hints (ej. `/api/auth/refresh`, SSO callback).
 * - [2026-12-01] `mirrorPassiveStoreDevice` refleja equipos de tienda que no montan `<DeviceTelemetryTracker />`
 *   (Watchdog PCs PowerShell, TVs 24/7 sin recarga, Order Ready Boards y tabletas pre-deploy) con cooldown
 *   en memoria de 5 min, Map acotado a 500 entradas, deduplicación automática por cookie `teg_device_id`,
 *   sesión diaria `passive_<businessDate>_<uid>` y preservación estricta de `custom_label` editado por Admin.
 */

import 'server-only'
import crypto from 'crypto'
import { supabaseAdmin } from '@/lib/supabase'
import { getCaliforniaBusinessDate, getCaliforniaShift } from '@/lib/business-date'
import { formatStoreDisplayName } from '@/lib/store-display'
import {
  DEVICE_UID_COOKIE_NAME,
  LOGIN_EVENT_TYPES,
  parseClientEnvironment,
  resolveStoreMetadata,
  sanitizeAccessEventType,
  sanitizeBoundedFloat,
  sanitizeBoundedInt,
  sanitizeCleanString,
  sanitizeDeviceAppMode,
  sanitizeDeviceCategory,
  sanitizeDeviceSurfaceType,
  sanitizeDeviceUid,
  sanitizeDimensions,
  sanitizeRoutePath,
  sanitizeSessionKey,
  shouldIgnoreAutomatedTelemetry,
  type ClientHardwareHints,
  type DeviceAccessEventType,
  type DeviceAppMode,
  type DeviceCategory,
  type DeviceClientTelemetryInput,
  type DeviceSurfaceType,
  type DeviceUserType,
  type KnownDeviceUser,
  type ParsedClientEnvironment,
} from '@/lib/device-telemetry'

const MAX_KNOWN_USERS = 12
const MAX_RECENT_PATHS = 15

export const PASSIVE_MIRROR_COOLDOWN_MS = 5 * 60 * 1000 // 5 min
const PASSIVE_MIRROR_MAX_ENTRIES = 500
const passiveMirrorLastRun = new Map<string, number>()

export interface PassiveHardwareOverride {
  deviceCategory?: DeviceCategory | null
  surfaceType?: DeviceSurfaceType | null
  appMode?: DeviceAppMode | null
  deviceBrand?: string | null
  deviceModel?: string | null
  osName?: string | null
  osVersion?: string | null
  browserName?: string | null
  browserVersion?: string | null
  cpuArchitecture?: string | null
  cpuCores?: number | null
  deviceMemoryGb?: number | null
  screenResolution?: string | null
  customLabelIfNew?: string | null
}

export interface PassiveStoreDeviceMirrorOptions {
  dedupeKey: string
  deviceUid: string
  path: string
  storeHint?: string | number | null
  skipIfBrowserCookiePresent: boolean
  telemetry?: Partial<DeviceClientTelemetryInput> | null
  actor?: AuthenticatedActorSnapshot | null
  resolveActor?: () => Promise<AuthenticatedActorSnapshot | null>
  hardwareOverride?: PassiveHardwareOverride | null
  eventType?: DeviceAccessEventType | null
  nowMs?: number
}

export interface PassiveMirrorResult {
  mirrored: boolean
  skippedReason?: 'browser_cookie_present' | 'cooldown_active' | 'invalid_input' | 'error'
  deviceId?: string
  deviceUid?: string
  logId?: number
}

export function __resetPassiveMirrorCooldownCache(): void {
  passiveMirrorLastRun.clear()
}

export function __getPassiveMirrorCacheSize(): number {
  return passiveMirrorLastRun.size
}

export interface RequestNetworkMeta {
  ipAddress: string | null
  geoCity: string | null
  geoRegion: string | null
  geoCountry: string | null
  geoLatitude: number | null
  geoLongitude: number | null
  geoTimezone: string | null
  userAgent: string | null
  cookieDeviceUid: string | null
  headerHints: ClientHardwareHints
}

export interface AuthenticatedActorSnapshot {
  userId?: string | number | null
  userEmail?: string | null
  userName?: string | null
  userRole?: string | null
  userType?: DeviceUserType | null
  storeId?: string | number | null
  storeCode?: string | null
  storeName?: string | null
}

function safeDecodeHeader(raw: string | null): string | null {
  if (!raw) return null
  try {
    return sanitizeCleanString(decodeURIComponent(raw), 100)
  } catch {
    return sanitizeCleanString(raw, 100)
  }
}

function stripQuotedHeader(raw: string | null): string | null {
  if (!raw) return null
  return sanitizeCleanString(raw.replace(/^"+|"+$/g, ''), 80)
}

function parseSecChUaList(raw: string | null): Array<{ brand: string; version: string }> | null {
  if (!raw) return null
  const out: Array<{ brand: string; version: string }> = []
  const re = /"([^"]+)";\s*v="([^"]+)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null && out.length < 8) {
    out.push({ brand: m[1].slice(0, 60), version: m[2].slice(0, 24) })
  }
  return out.length > 0 ? out : null
}

export function extractRequestNetworkMeta(request: Request): RequestNetworkMeta {
  const vercelFwd = request.headers.get('x-vercel-forwarded-for')
  const xFwd = request.headers.get('x-forwarded-for')
  const realIp = request.headers.get('x-real-ip')
  const rawIp =
    vercelFwd?.split(',')[0]?.trim() ||
    xFwd?.split(',')[0]?.trim() ||
    realIp?.trim() ||
    null
  const ipAddress = sanitizeCleanString(rawIp, 64)

  const geoCity = safeDecodeHeader(request.headers.get('x-vercel-ip-city'))
  const geoRegion = safeDecodeHeader(request.headers.get('x-vercel-ip-country-region'))
  const geoCountry = sanitizeCleanString(request.headers.get('x-vercel-ip-country'), 8)
  const geoLatitude = sanitizeBoundedFloat(request.headers.get('x-vercel-ip-latitude'), -90, 90, 6)
  const geoLongitude = sanitizeBoundedFloat(request.headers.get('x-vercel-ip-longitude'), -180, 180, 6)
  const geoTimezone = sanitizeCleanString(request.headers.get('x-vercel-ip-timezone'), 64)
  const userAgent = sanitizeCleanString(request.headers.get('user-agent'), 350)

  let cookieDeviceUid: string | null = null
  const cookieHeader = request.headers.get('cookie') || request.headers.get('Cookie') || ''
  if (cookieHeader) {
    const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${DEVICE_UID_COOKIE_NAME}=([^;]+)`))
    if (match?.[1]) {
      try {
        cookieDeviceUid = sanitizeDeviceUid(decodeURIComponent(match[1].trim()))
      } catch {
        cookieDeviceUid = sanitizeDeviceUid(match[1].trim())
      }
    }
  }

  const chMobileRaw = request.headers.get('sec-ch-ua-mobile')
  const headerHints: ClientHardwareHints = {
    model: stripQuotedHeader(request.headers.get('sec-ch-ua-model')),
    platform: stripQuotedHeader(request.headers.get('sec-ch-ua-platform')),
    platformVersion: stripQuotedHeader(request.headers.get('sec-ch-ua-platform-version')),
    architecture: stripQuotedHeader(request.headers.get('sec-ch-ua-arch')),
    bitness: stripQuotedHeader(request.headers.get('sec-ch-ua-bitness')),
    mobile: chMobileRaw === '?1' ? true : chMobileRaw === '?0' ? false : null,
    fullVersionList:
      parseSecChUaList(request.headers.get('sec-ch-ua-full-version-list')) ||
      parseSecChUaList(request.headers.get('sec-ch-ua')),
  }

  return {
    ipAddress,
    geoCity,
    geoRegion,
    geoCountry,
    geoLatitude,
    geoLongitude,
    geoTimezone,
    userAgent,
    cookieDeviceUid,
    headerHints,
  }
}

export function computeDeviceFingerprintHash(parts: {
  userAgent?: string | null
  platform?: string | null
  screenResolution?: string | null
  timezone?: string | null
  language?: string | null
  gpuRenderer?: string | null
}): string {
  const raw = [
    (parts.userAgent || '').toLowerCase().trim(),
    (parts.platform || '').toLowerCase().trim(),
    (parts.screenResolution || '').toLowerCase().trim(),
    (parts.timezone || '').toLowerCase().trim(),
    (parts.language || '').toLowerCase().trim(),
    (parts.gpuRenderer || '').toLowerCase().trim(),
  ].join('|')
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32)
}

export function mergeKnownDeviceUsers(
  existingRaw: unknown,
  actor: AuthenticatedActorSnapshot | null,
  nowIso: string,
  isLoginEvent: boolean
): KnownDeviceUser[] {
  const existing: KnownDeviceUser[] = Array.isArray(existingRaw)
    ? existingRaw
        .filter((u): u is KnownDeviceUser => Boolean(u && typeof u === 'object'))
        .slice(0, MAX_KNOWN_USERS)
    : []

  const cleanEmail = sanitizeCleanString(actor?.userEmail, 160)?.toLowerCase() || null
  const cleanId =
    actor?.userId !== null && actor?.userId !== undefined
      ? sanitizeCleanString(String(actor.userId), 80)
      : null
  const cleanName = sanitizeCleanString(actor?.userName, 120)
  const cleanRole = sanitizeCleanString(actor?.userRole, 48)?.toLowerCase() || null
  const userType: DeviceUserType = actor?.userType || (cleanEmail ? 'staff' : 'guest')

  if (!cleanEmail && !cleanId) {
    return existing
  }

  const next = [...existing]
  const matchIdx = next.findIndex(
    (u) =>
      (cleanEmail && u.email && u.email.toLowerCase() === cleanEmail) ||
      (cleanId && u.id && String(u.id) === cleanId && u.user_type === userType)
  )

  if (matchIdx >= 0) {
    const prev = next[matchIdx]
    next[matchIdx] = {
      id: cleanId || prev.id,
      email: cleanEmail || prev.email,
      name: cleanName || prev.name,
      role: cleanRole || prev.role,
      user_type: userType,
      last_seen_at: nowIso,
      logins_count: (Number(prev.logins_count) || 0) + (isLoginEvent ? 1 : 0),
    }
  } else {
    next.unshift({
      id: cleanId,
      email: cleanEmail,
      name: cleanName,
      role: cleanRole,
      user_type: userType,
      last_seen_at: nowIso,
      logins_count: isLoginEvent ? 1 : 0,
    })
  }

  return next
    .sort((a, b) => Date.parse(b.last_seen_at || '') - Date.parse(a.last_seen_at || ''))
    .slice(0, MAX_KNOWN_USERS)
}

export function mergeRecentPaths(existing: unknown, newPath: string | null): {
  paths: string[]
  changed: boolean
} {
  const prevList: string[] = Array.isArray(existing)
    ? existing.filter((p): p is string => typeof p === 'string' && p.length > 0).slice(-MAX_RECENT_PATHS)
    : []
  if (!newPath) {
    return { paths: prevList, changed: false }
  }
  const last = prevList[prevList.length - 1]
  if (last === newPath) {
    return { paths: prevList, changed: false }
  }
  const next = [...prevList, newPath].slice(-MAX_RECENT_PATHS)
  return { paths: next, changed: true }
}

const EXISTING_DEVICE_SELECT =
  'id, device_uid, device_category, known_users, total_sessions, total_logins, last_login_at, last_user_id, last_user_email, last_user_name, last_user_role, last_user_type, last_store_id, last_store_code, last_store_name, device_brand, device_model, os_name, os_version, browser_name, browser_version, cpu_architecture, cpu_cores, device_memory_gb, gpu_renderer, screen_resolution, viewport_size, pixel_ratio, orientation, color_depth, color_scheme, max_touch_points, battery_pct, battery_charging, network_type, network_downlink_mbps, network_rtt_ms, device_language, app_language, timezone, extra_specs' as const

const GENERIC_DEVICE_MODELS = new Set([
  'Windows 10/11 PC',
  'Windows PC',
  'Android Device',
  'Mac',
  'Speaker Display',
  'Prep Kitchen Tablet',
  'Digital Menu TV',
])

export function mergeParsedEnvironmentWithExisting(params: {
  parsed: ParsedClientEnvironment
  existingDevice: {
    device_category?: string | null
    device_brand?: string | null
    device_model?: string | null
    os_name?: string | null
    os_version?: string | null
    browser_name?: string | null
    browser_version?: string | null
    cpu_architecture?: string | null
  } | null
  ua: string | null
  maxTouchPoints: number | null
  hasPlatformVersionHint?: boolean
}): {
  deviceCategory: DeviceCategory
  deviceBrand: string | null
  deviceModel: string | null
  osName: string | null
  osVersion: string | null
  browserName: string | null
  browserVersion: string | null
  cpuArchitecture: string | null
} {
  const { parsed, existingDevice, ua, maxTouchPoints, hasPlatformVersionHint } = params

  // iPadOS Safari Desktop UA masquerades as Macintosh; when a subsequent server-only request
  // arrives without `maxTouchPoints`, preserve the previously confirmed iPadOS/tablet identity.
  const isMasqueradingIpad =
    maxTouchPoints === null &&
    Boolean(ua && /Macintosh/i.test(ua)) &&
    existingDevice?.os_name === 'iPadOS'

  if (isMasqueradingIpad) {
    return {
      deviceCategory: 'tablet',
      deviceBrand: existingDevice?.device_brand || 'Apple',
      deviceModel: existingDevice?.device_model || 'iPad',
      osName: 'iPadOS',
      osVersion: existingDevice?.os_version || parsed.osVersion || null,
      browserName: parsed.browserName || existingDevice?.browser_name || null,
      browserVersion: parsed.browserVersion || existingDevice?.browser_version || null,
      cpuArchitecture: parsed.cpuArchitecture || existingDevice?.cpu_architecture || null,
    }
  }

  const sameOsFamily = Boolean(
    existingDevice?.os_name && parsed.osName && existingDevice.os_name === parsed.osName
  )

  let deviceCategory: DeviceCategory = parsed.deviceCategory
  if (
    deviceCategory === 'unknown' &&
    existingDevice?.device_category &&
    existingDevice.device_category !== 'unknown'
  ) {
    deviceCategory = existingDevice.device_category as DeviceCategory
  } else if (
    parsed.osName === 'Android' &&
    parsed.deviceModel === 'Android Device' &&
    existingDevice?.os_name === 'Android' &&
    existingDevice?.device_category === 'tablet' &&
    existingDevice?.device_model &&
    !GENERIC_DEVICE_MODELS.has(existingDevice.device_model)
  ) {
    deviceCategory = 'tablet'
  }

  let deviceBrand = parsed.deviceBrand || existingDevice?.device_brand || null
  if (
    parsed.deviceBrand === 'Android' &&
    existingDevice?.os_name === 'Android' &&
    existingDevice?.device_brand &&
    existingDevice.device_brand !== 'Android'
  ) {
    deviceBrand = existingDevice.device_brand
  }

  let deviceModel = parsed.deviceModel || existingDevice?.device_model || null
  if (
    parsed.deviceModel &&
    GENERIC_DEVICE_MODELS.has(parsed.deviceModel) &&
    sameOsFamily &&
    existingDevice?.device_model &&
    !GENERIC_DEVICE_MODELS.has(existingDevice.device_model)
  ) {
    deviceModel = existingDevice.device_model
  }

  const osName = parsed.osName || existingDevice?.os_name || null

  let osVersion = parsed.osVersion || existingDevice?.os_version || null
  if (
    parsed.osVersion === '10/11' &&
    existingDevice?.os_name === 'Windows' &&
    (existingDevice.os_version === '10' || existingDevice.os_version === '11')
  ) {
    osVersion = existingDevice.os_version
  } else if (
    parsed.osName === 'Android' &&
    !hasPlatformVersionHint &&
    Boolean(ua && /Android\s+10;\s*K\b/i.test(ua)) &&
    existingDevice?.os_name === 'Android' &&
    existingDevice?.os_version &&
    existingDevice.os_version !== '10'
  ) {
    osVersion = existingDevice.os_version
  } else if (
    parsed.osName === 'macOS' &&
    !hasPlatformVersionHint &&
    parsed.osVersion === '10.15.7' &&
    existingDevice?.os_name === 'macOS' &&
    existingDevice?.os_version &&
    existingDevice.os_version !== '10.15.7'
  ) {
    osVersion = existingDevice.os_version
  }

  return {
    deviceCategory,
    deviceBrand,
    deviceModel,
    osName,
    osVersion,
    browserName: parsed.browserName || existingDevice?.browser_name || null,
    browserVersion: parsed.browserVersion || existingDevice?.browser_version || null,
    cpuArchitecture: parsed.cpuArchitecture || existingDevice?.cpu_architecture || null,
  }
}

export async function upsertDeviceAndAccessLog(params: {
  request: Request
  telemetry?: DeviceClientTelemetryInput | null
  actor?: AuthenticatedActorSnapshot | null
  eventType?: DeviceAccessEventType
  forceNewSessionKey?: string | null
  hardwareOverride?: PassiveHardwareOverride | null
}): Promise<{
  ok: boolean
  ignored?: boolean
  deviceId?: string
  deviceUid?: string
  logId?: number
  lastLoginAt?: string | null
}> {
  const { request, telemetry, actor, hardwareOverride } = params
  const net = extractRequestNetworkMeta(request)
  const now = new Date()
  const nowIso = now.toISOString()
  const businessDate = getCaliforniaBusinessDate(now)
  const shiftPeriod = getCaliforniaShift(now)

  const ua = sanitizeCleanString(telemetry?.userAgent, 350) || net.userAgent

  if (
    !hardwareOverride &&
    shouldIgnoreAutomatedTelemetry({
      userAgent: ua,
      ipAddress: net.ipAddress,
      hasAuthenticatedActor: Boolean(actor?.userId || actor?.userEmail),
    })
  ) {
    return { ok: true, ignored: true }
  }
  const mergedHints: ClientHardwareHints = {
    model: sanitizeCleanString(telemetry?.clientHints?.model, 80) || net.headerHints.model || null,
    platform: sanitizeCleanString(telemetry?.clientHints?.platform, 48) || net.headerHints.platform || null,
    platformVersion:
      sanitizeCleanString(telemetry?.clientHints?.platformVersion, 32) ||
      net.headerHints.platformVersion ||
      null,
    architecture:
      sanitizeCleanString(telemetry?.clientHints?.architecture, 24) ||
      net.headerHints.architecture ||
      null,
    bitness:
      sanitizeCleanString(telemetry?.clientHints?.bitness, 12) || net.headerHints.bitness || null,
    mobile:
      typeof telemetry?.clientHints?.mobile === 'boolean'
        ? telemetry.clientHints.mobile
        : net.headerHints.mobile ?? null,
    fullVersionList:
      telemetry?.clientHints?.fullVersionList || net.headerHints.fullVersionList || null,
    formFactors: Array.isArray(telemetry?.clientHints?.formFactors)
      ? telemetry.clientHints.formFactors.map((s) => String(s).slice(0, 32)).slice(0, 5)
      : null,
  }

  const screenResolution =
    sanitizeDimensions(hardwareOverride?.screenResolution) ||
    sanitizeDimensions(telemetry?.screenResolution)
  const viewportSize = sanitizeDimensions(telemetry?.viewportSize)
  const pixelRatio = sanitizeBoundedFloat(telemetry?.pixelRatio, 0.5, 10, 2)
  const orientation = sanitizeCleanString(telemetry?.orientation, 24)
  const colorDepth = sanitizeBoundedInt(telemetry?.colorDepth, 1, 64)
  const colorScheme =
    telemetry?.colorScheme === 'dark' || telemetry?.colorScheme === 'light'
      ? telemetry.colorScheme
      : null
  const cpuCores =
    sanitizeBoundedInt(hardwareOverride?.cpuCores, 1, 256) ??
    sanitizeBoundedInt(telemetry?.cpuCores, 1, 256)
  const deviceMemoryGb =
    sanitizeBoundedFloat(hardwareOverride?.deviceMemoryGb, 0.25, 1024, 1) ??
    sanitizeBoundedFloat(telemetry?.deviceMemoryGb, 0.25, 1024, 1)
  const maxTouchPoints = sanitizeBoundedInt(telemetry?.maxTouchPoints, 0, 64)
  const gpuRenderer = sanitizeCleanString(telemetry?.gpuRenderer, 140)
  const batteryPct = sanitizeBoundedInt(telemetry?.batteryPct, 0, 100)
  const batteryCharging =
    typeof telemetry?.batteryCharging === 'boolean' ? telemetry.batteryCharging : null
  const networkType = sanitizeCleanString(telemetry?.networkType, 32)
  const networkDownlinkMbps = sanitizeBoundedFloat(telemetry?.networkDownlinkMbps, 0, 10000, 2)
  const networkRttMs = sanitizeBoundedInt(telemetry?.networkRttMs, 0, 60000)
  const deviceLanguage = sanitizeCleanString(telemetry?.deviceLanguage, 32)
  const appLanguage =
    telemetry?.appLanguage === 'es' || telemetry?.appLanguage === 'en'
      ? telemetry.appLanguage
      : null
  const timezone = sanitizeCleanString(telemetry?.timezone, 64) || net.geoTimezone
  const referrer = sanitizeCleanString(telemetry?.referrer, 220)
  const cleanPath = sanitizeRoutePath(telemetry?.path) || '/'

  const validatedAppMode =
    sanitizeDeviceAppMode(hardwareOverride?.appMode) ||
    sanitizeDeviceAppMode(telemetry?.appMode)

  const parsed = parseClientEnvironment({
    userAgent: ua,
    clientHints: mergedHints,
    maxTouchPoints,
    screenResolution,
    gpuRenderer,
    path: cleanPath,
    appMode: validatedAppMode,
    isFullscreen: telemetry?.isFullscreen ?? null,
    isPwaStandalone: telemetry?.isPwaStandalone ?? null,
  })

  const overrideCategory = sanitizeDeviceCategory(hardwareOverride?.deviceCategory)
  const overrideSurface = sanitizeDeviceSurfaceType(hardwareOverride?.surfaceType)
  const overrideAppMode = sanitizeDeviceAppMode(hardwareOverride?.appMode)
  const overrideBrand = sanitizeCleanString(hardwareOverride?.deviceBrand, 80)
  const overrideModel = sanitizeCleanString(hardwareOverride?.deviceModel, 120)
  const overrideOsName = sanitizeCleanString(hardwareOverride?.osName, 60)
  const overrideOsVersion = sanitizeCleanString(hardwareOverride?.osVersion, 60)
  const overrideBrowserName = sanitizeCleanString(hardwareOverride?.browserName, 60)
  const overrideBrowserVersion = sanitizeCleanString(hardwareOverride?.browserVersion, 32)
  const overrideCpuArch = sanitizeCleanString(hardwareOverride?.cpuArchitecture, 48)
  const effectiveSurface = overrideSurface || parsed.surfaceType
  const effectiveAppMode = overrideAppMode || parsed.appMode

  const fingerprintHash = computeDeviceFingerprintHash({
    userAgent: ua,
    platform: mergedHints.platform || overrideOsName || parsed.osName,
    screenResolution,
    timezone,
    language: deviceLanguage,
    gpuRenderer,
  })

  const deviceUid =
    sanitizeDeviceUid(telemetry?.deviceUid) ||
    net.cookieDeviceUid ||
    `srv_${fingerprintHash.slice(0, 24)}`

  const validatedParamEventType = sanitizeAccessEventType(params.eventType)
  const validatedTelemetryEventType = sanitizeAccessEventType(telemetry?.eventType)

  const eventType: DeviceAccessEventType =
    validatedParamEventType ||
    validatedTelemetryEventType ||
    (effectiveSurface === 'tv_menu' ||
    effectiveSurface === 'kiosk' ||
    effectiveSurface === 'order_ready_board'
      ? 'kiosk_boot'
      : 'session_start')

  const isLoginEvent = LOGIN_EVENT_TYPES.has(eventType)

  const sessionKey =
    sanitizeSessionKey(params.forceNewSessionKey) ||
    (isLoginEvent
      ? `login_${businessDate}_${crypto.randomBytes(6).toString('hex')}`
      : sanitizeSessionKey(telemetry?.sessionKey) || `sess_${businessDate}_${deviceUid.slice(0, 12)}`)

  // Resolve store from actor first, then telemetry storeHint (clean store display name without `#`)
  const cleanActorStoreName = actor?.storeName
    ? sanitizeCleanString(formatStoreDisplayName(actor.storeName), 80)
    : null
  const actorStoreHint = (actor?.storeCode?.trim() || actor?.storeId) ?? null
  const actorStore =
    actorStoreHint !== null
      ? resolveStoreMetadata(actorStoreHint)
      : cleanActorStoreName
        ? resolveStoreMetadata(cleanActorStoreName)
        : { storeId: null, storeCode: null, storeName: null }
  const hintStore = resolveStoreMetadata(telemetry?.storeHint ?? null)
  const resolvedStoreId = actorStore.storeId ?? hintStore.storeId
  const resolvedStoreCode = actorStore.storeCode ?? hintStore.storeCode
  const resolvedStoreName = cleanActorStoreName || actorStore.storeName || hintStore.storeName

  // Fetch existing device (explicit projection, zero SELECT *)
  const { data: existingDevice, error: findDevErr } = await supabaseAdmin
    .from('system_devices')
    .select(EXISTING_DEVICE_SELECT)
    .eq('device_uid', deviceUid)
    .maybeSingle()

  if (findDevErr) {
    throw findDevErr
  }

  // Check if access log for this (device_uid, session_key) already exists
  const { data: existingLog, error: findLogErr } = await supabaseAdmin
    .from('device_access_logs')
    .select(
      'id, connected_at, business_date, shift_period, entry_path, pages_visited, recent_paths, event_type, user_id, user_email, user_name, user_role, user_type'
    )
    .eq('device_uid', deviceUid)
    .eq('session_key', sessionKey)
    .maybeSingle()

  if (findLogErr) {
    throw findLogErr
  }

  const isNewSessionRow = !existingLog
  const hasActorIdentity = Boolean(actor?.userEmail || actor?.userId)
  const effectiveUserId = hasActorIdentity
    ? sanitizeCleanString(actor?.userId !== undefined && actor?.userId !== null ? String(actor.userId) : null, 80)
    : existingDevice?.last_user_id ?? null
  const effectiveUserEmail = hasActorIdentity
    ? sanitizeCleanString(actor?.userEmail, 160)?.toLowerCase() || null
    : existingDevice?.last_user_email ?? null
  const effectiveUserName = hasActorIdentity
    ? sanitizeCleanString(actor?.userName, 120) || effectiveUserEmail
    : existingDevice?.last_user_name ?? null
  const effectiveUserRole = hasActorIdentity
    ? sanitizeCleanString(actor?.userRole, 48)?.toLowerCase() || null
    : existingDevice?.last_user_role ?? null
  const effectiveUserType: DeviceUserType = hasActorIdentity
    ? actor?.userType || 'staff'
    : (existingDevice?.last_user_type as DeviceUserType) || 'guest'

  const mergedUsers = mergeKnownDeviceUsers(
    existingDevice?.known_users,
    hasActorIdentity ? actor ?? null : null,
    nowIso,
    isLoginEvent
  )

  const prevExtra =
    existingDevice?.extra_specs && typeof existingDevice.extra_specs === 'object'
      ? (existingDevice.extra_specs as Record<string, unknown>)
      : {}

  const nextExtra: Record<string, unknown> = {
    ...prevExtra,
    ...(typeof telemetry?.cookiesEnabled === 'boolean' ? { cookies_enabled: telemetry.cookiesEnabled } : {}),
    ...(typeof telemetry?.isOnline === 'boolean' ? { browser_online: telemetry.isOnline } : {}),
    ...(typeof telemetry?.isFullscreen === 'boolean' ? { is_fullscreen: telemetry.isFullscreen } : {}),
    ...(typeof telemetry?.isPwaStandalone === 'boolean' ? { pwa_standalone: telemetry.isPwaStandalone } : {}),
    ...(mergedHints.formFactors ? { form_factors: mergedHints.formFactors } : {}),
    ...(referrer ? { last_referrer: referrer } : {}),
  }

  const existingCleanStoreName = existingDevice?.last_store_name
    ? sanitizeCleanString(formatStoreDisplayName(existingDevice.last_store_name), 80)
    : null

  const hasPlatformVersionHint = Boolean(
    mergedHints.platformVersion && mergedHints.platformVersion !== '0.0.0'
  )
  const mergedEnv = mergeParsedEnvironmentWithExisting({
    parsed,
    existingDevice,
    ua,
    maxTouchPoints,
    hasPlatformVersionHint,
  })

  const finalCategory = overrideCategory || mergedEnv.deviceCategory
  const finalBrand = overrideBrand || mergedEnv.deviceBrand
  const finalModel = overrideModel || mergedEnv.deviceModel
  const finalOsName = overrideOsName || mergedEnv.osName
  const finalOsVersion = overrideOsVersion || mergedEnv.osVersion
  const finalBrowserName = overrideBrowserName || mergedEnv.browserName
  const finalBrowserVersion = overrideBrowserVersion || mergedEnv.browserVersion
  const finalCpuArch = overrideCpuArch || mergedEnv.cpuArchitecture
  const cleanCustomLabelIfNew = sanitizeCleanString(hardwareOverride?.customLabelIfNew, 80)

  const deviceUpsertPayload: Record<string, unknown> = {
    device_uid: deviceUid,
    fingerprint_hash: fingerprintHash,
    device_category: finalCategory,
    surface_type: effectiveSurface,
    app_mode: effectiveAppMode,
    device_brand: finalBrand,
    device_model: finalModel,
    os_name: finalOsName,
    os_version: finalOsVersion,
    browser_name: finalBrowserName,
    browser_version: finalBrowserVersion,
    cpu_architecture: finalCpuArch,
    cpu_cores: cpuCores ?? existingDevice?.cpu_cores ?? null,
    device_memory_gb: deviceMemoryGb ?? existingDevice?.device_memory_gb ?? null,
    gpu_renderer: gpuRenderer || existingDevice?.gpu_renderer || null,
    screen_resolution: screenResolution || existingDevice?.screen_resolution || null,
    viewport_size: viewportSize || existingDevice?.viewport_size || null,
    pixel_ratio: pixelRatio ?? existingDevice?.pixel_ratio ?? null,
    orientation: orientation || existingDevice?.orientation || null,
    color_depth: colorDepth ?? existingDevice?.color_depth ?? null,
    color_scheme: colorScheme || existingDevice?.color_scheme || null,
    max_touch_points: maxTouchPoints ?? existingDevice?.max_touch_points ?? null,
    battery_pct: batteryPct ?? existingDevice?.battery_pct ?? null,
    battery_charging: batteryCharging ?? existingDevice?.battery_charging ?? null,
    network_type: networkType || existingDevice?.network_type || null,
    network_downlink_mbps: networkDownlinkMbps ?? existingDevice?.network_downlink_mbps ?? null,
    network_rtt_ms: networkRttMs ?? existingDevice?.network_rtt_ms ?? null,
    device_language: deviceLanguage || existingDevice?.device_language || null,
    app_language: appLanguage || existingDevice?.app_language || null,
    timezone: timezone || existingDevice?.timezone || null,
    user_agent: ua,
    last_ip: net.ipAddress,
    geo_city: net.geoCity,
    geo_region: net.geoRegion,
    geo_country: net.geoCountry,
    geo_latitude: net.geoLatitude,
    geo_longitude: net.geoLongitude,
    last_user_id: effectiveUserId,
    last_user_email: effectiveUserEmail,
    last_user_name: effectiveUserName,
    last_user_role: effectiveUserRole,
    last_user_type: effectiveUserType,
    last_store_id: resolvedStoreId ?? existingDevice?.last_store_id ?? null,
    last_store_code: resolvedStoreCode || existingDevice?.last_store_code || null,
    last_store_name: resolvedStoreName || existingCleanStoreName || null,
    last_path: cleanPath,
    last_seen_at: nowIso,
    last_login_at: isLoginEvent ? nowIso : existingDevice?.last_login_at ?? null,
    total_sessions: existingDevice
      ? (Number(existingDevice.total_sessions) || 0) + (isNewSessionRow ? 1 : 0)
      : 1,
    total_logins: existingDevice
      ? (Number(existingDevice.total_logins) || 0) + (isLoginEvent ? 1 : 0)
      : isLoginEvent
        ? 1
        : 0,
    known_users: mergedUsers,
    extra_specs: nextExtra,
    updated_at: nowIso,
  }

  // Only populate default custom_label on initial insert — never overwrite an admin-edited label
  if (!existingDevice && cleanCustomLabelIfNew) {
    deviceUpsertPayload.custom_label = cleanCustomLabelIfNew
  }

  const { data: savedDevice, error: upsertDevErr } = await supabaseAdmin
    .from('system_devices')
    .upsert(deviceUpsertPayload, { onConflict: 'device_uid' })
    .select('id, device_uid')
    .single()

  if (upsertDevErr || !savedDevice) {
    throw upsertDevErr || new Error('No se pudo guardar system_devices')
  }

  const pathMerge = mergeRecentPaths(existingLog?.recent_paths, cleanPath)
  const pagesVisited = existingLog
    ? (Number(existingLog.pages_visited) || 1) + (pathMerge.changed ? 1 : 0)
    : 1

  const logUserId = hasActorIdentity ? effectiveUserId : existingLog?.user_id ?? null
  const logUserEmail = hasActorIdentity ? effectiveUserEmail : existingLog?.user_email ?? null
  const logUserName = hasActorIdentity ? effectiveUserName : existingLog?.user_name ?? null
  const logUserRole = hasActorIdentity ? effectiveUserRole : existingLog?.user_role ?? null
  const logUserType: DeviceUserType = hasActorIdentity
    ? effectiveUserType
    : ((existingLog?.user_type as DeviceUserType) || 'guest')

  const logUpsertPayload: Record<string, unknown> = {
    device_id: savedDevice.id,
    device_uid: savedDevice.device_uid,
    session_key: sessionKey,
    event_type: sanitizeAccessEventType(existingLog?.event_type) || eventType,
    connected_at: existingLog?.connected_at || nowIso,
    last_active_at: nowIso,
    business_date: existingLog?.business_date || businessDate,
    shift_period: existingLog?.shift_period || shiftPeriod,
    user_id: logUserId,
    user_email: logUserEmail,
    user_name: logUserName,
    user_role: logUserRole,
    user_type: logUserType,
    store_id: resolvedStoreId ?? existingDevice?.last_store_id ?? null,
    store_code: resolvedStoreCode || existingDevice?.last_store_code || null,
    store_name: resolvedStoreName || existingCleanStoreName || null,
    surface_type: effectiveSurface,
    app_mode: effectiveAppMode,
    entry_path: existingLog?.entry_path || cleanPath,
    last_path: cleanPath,
    pages_visited: pagesVisited,
    recent_paths: pathMerge.paths.length > 0 ? pathMerge.paths : [cleanPath],
    ip_address: net.ipAddress,
    geo_city: net.geoCity,
    geo_region: net.geoRegion,
    geo_country: net.geoCountry,
    device_category: finalCategory,
    device_brand: finalBrand,
    device_model: finalModel,
    os_name: finalOsName,
    os_version: finalOsVersion,
    browser_name: finalBrowserName,
    browser_version: finalBrowserVersion,
    screen_resolution: screenResolution || existingDevice?.screen_resolution || null,
    battery_pct: batteryPct ?? existingDevice?.battery_pct ?? null,
    network_type: networkType || existingDevice?.network_type || null,
    timezone: timezone || existingDevice?.timezone || null,
    device_language: deviceLanguage || existingDevice?.device_language || null,
    referrer,
    user_agent: ua,
  }

  const { data: savedLog, error: upsertLogErr } = await supabaseAdmin
    .from('device_access_logs')
    .upsert(logUpsertPayload, { onConflict: 'device_uid,session_key' })
    .select('id')
    .single()

  if (upsertLogErr) {
    throw upsertLogErr
  }

  return {
    ok: true,
    deviceId: savedDevice.id,
    deviceUid: savedDevice.device_uid,
    logId: savedLog?.id,
    lastLoginAt: (deviceUpsertPayload.last_login_at as string | null) ?? null,
  }
}

function getErrorMessage(err: unknown): string | null {
  if (err instanceof Error && err.message) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) return msg
  }
  return null
}

/**
 * Helper seguro para registrar inicios de sesión y renovaciones directamente desde endpoints de auth.
 * Nunca arroja excepciones hacia el flujo de login (siempre fail-safe).
 */
export async function recordServerLoginEvent(
  request: Request,
  options: {
    eventType: DeviceAccessEventType
    actor: AuthenticatedActorSnapshot
    path?: string
    deviceContext?: DeviceClientTelemetryInput | null
  }
): Promise<void> {
  try {
    await upsertDeviceAndAccessLog({
      request,
      telemetry: {
        ...(options.deviceContext || {}),
        path: options.path || options.deviceContext?.path || '/login',
        eventType: options.eventType,
      },
      actor: options.actor,
      eventType: options.eventType,
    })
  } catch (err: unknown) {
    console.warn(
      '⚠️ [device-telemetry] Error no bloqueante registrando login:',
      getErrorMessage(err) || err
    )
  }
}

/**
 * Refleja pasivamente equipos de sucursal desde endpoints `POST` de latido/telemetría
 * (Watchdog PCs PowerShell, TVs 24/7, Order Ready Boards y tabletas pre-deploy) hacia
 * `system_devices` y `device_access_logs`, protegiendo Supabase `ci_small` con:
 * - Cooldown en memoria de 5 min por `dedupeKey` en Map acotado (`<= 500` entradas).
 * - Deduplicación estricta: si `skipIfBrowserCookiePresent === true` y la petición ya incluye
 *   la cookie `teg_device_id` de `<DeviceTelemetryTracker />`, se omite por completo.
 * - Sesión diaria única `passive_<businessDate>_<deviceUid.slice(0, 20)>` (1 fila/día por equipo).
 * - 100% fail-safe (`try/catch`, nunca rompe el endpoint de latido padre).
 */
export async function mirrorPassiveStoreDevice(
  request: Request,
  options: PassiveStoreDeviceMirrorOptions
): Promise<PassiveMirrorResult> {
  try {
    const dedupeKey = sanitizeCleanString(options.dedupeKey, 120)
    const cleanDeviceUid = sanitizeDeviceUid(options.deviceUid)
    if (!dedupeKey || !cleanDeviceUid) {
      return { mirrored: false, skippedReason: 'invalid_input' }
    }

    if (options.skipIfBrowserCookiePresent) {
      const net = extractRequestNetworkMeta(request)
      if (net.cookieDeviceUid) {
        return { mirrored: false, skippedReason: 'browser_cookie_present' }
      }
    }

    const nowMs =
      typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
        ? options.nowMs
        : Date.now()

    const lastRun = passiveMirrorLastRun.get(dedupeKey)
    if (lastRun !== undefined && nowMs - lastRun < PASSIVE_MIRROR_COOLDOWN_MS) {
      return { mirrored: false, skippedReason: 'cooldown_active' }
    }

    // Evict expired entries first, then oldest entry if Map is at max capacity (<= 500)
    if (!passiveMirrorLastRun.has(dedupeKey) && passiveMirrorLastRun.size >= PASSIVE_MIRROR_MAX_ENTRIES) {
      for (const [key, ts] of passiveMirrorLastRun) {
        if (nowMs - ts >= PASSIVE_MIRROR_COOLDOWN_MS) {
          passiveMirrorLastRun.delete(key)
        }
        if (passiveMirrorLastRun.size < PASSIVE_MIRROR_MAX_ENTRIES) break
      }
      if (passiveMirrorLastRun.size >= PASSIVE_MIRROR_MAX_ENTRIES) {
        const oldestKey = passiveMirrorLastRun.keys().next().value
        if (oldestKey !== undefined) {
          passiveMirrorLastRun.delete(oldestKey)
        }
      }
    }

    // Stamp before writing to DB to prevent concurrent bursts or retry-piling on slow DB responses
    passiveMirrorLastRun.delete(dedupeKey)
    passiveMirrorLastRun.set(dedupeKey, nowMs)

    let resolvedActor = options.actor ?? null
    if (!resolvedActor && typeof options.resolveActor === 'function') {
      try {
        resolvedActor = await options.resolveActor()
      } catch {
        resolvedActor = null
      }
    }

    const businessDate = getCaliforniaBusinessDate(new Date(nowMs))
    const sessionKey = `passive_${businessDate}_${cleanDeviceUid.slice(0, 20)}`
    const cleanPath = sanitizeRoutePath(options.path) || '/'

    const res = await upsertDeviceAndAccessLog({
      request,
      telemetry: {
        ...(options.telemetry || {}),
        deviceUid: cleanDeviceUid,
        sessionKey,
        path: cleanPath,
        storeHint: options.storeHint ?? options.telemetry?.storeHint ?? null,
      },
      actor: resolvedActor,
      eventType: options.eventType ?? undefined,
      forceNewSessionKey: sessionKey,
      hardwareOverride: options.hardwareOverride ?? null,
    })

    return {
      mirrored: Boolean(res.ok),
      deviceId: res.deviceId,
      deviceUid: res.deviceUid,
      logId: res.logId,
    }
  } catch (err: unknown) {
    console.warn(
      '⚠️ [device-telemetry] Error no bloqueante en mirrorPassiveStoreDevice:',
      getErrorMessage(err) || err
    )
    return { mirrored: false, skippedReason: 'error' }
  }
}
