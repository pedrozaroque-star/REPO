/**
 * @module lib/device-telemetry
 * @description Librería isomórfica (Client + Server, cero dependencias de Node.js) para tipado,
 *              clasificación de hardware/SO/navegador/superficie, sanitización y formateo del
 *              módulo de Dispositivos Conectados de Tacos Gavilan (`/admin/dispositivos`).
 *
 * @businessRules
 * - Identifica con precisión celulares (iPhone/Android), tabletas (incluyendo iPadOS que reporta
 *   User-Agent de Macintosh detectado vía `maxTouchPoints >= 2`), computadoras (Windows 10 vs 11
 *   vía Client Hints `platformVersion >= 13`, macOS Apple Silicon/Intel, ChromeOS, Linux),
 *   Smart TVs (Samsung Tizen, LG webOS, Fire TV, Android TV) y kioskos.
 * - Clasifica la superficie operativa (`staff_panel`, `store_tablet`, `tv_menu`, `order_ready_board`,
 *   `kiosk`, `customer_app`, `public_web`) según la ruta visitada.
 * - Normaliza nombres de sucursal sin prefijos/sufijos numéricos `#` mediante `formatStoreDisplayName`
 *   y `normalizeRemoteStoreCode`.
 * - Ventana de dispositivo "En Línea": 10 minutos (`DEVICE_ONLINE_WINDOW_MS = 600_000 ms`),
 *   calibrada para latidos de baja frecuencia (cada 5 min) que protegen Supabase `ci_small`.
 *
 * @dataFlow
 * - Importado por `components/DeviceTelemetryTracker.tsx`, `lib/device-telemetry-server.ts`,
 *   `/api/devices/track`, `/api/admin/devices/*` y `/admin/dispositivos`.
 *
 * @notes
 * - [2026-12-01] Exporta listas blancas canónicas (`ALLOWED_EVENT_TYPES`, `ALLOWED_APP_MODES`,
 *   `ALLOWED_CLIENT_TRACK_EVENT_TYPES`, `ALLOWED_DEVICE_CATEGORIES`, `ALLOWED_SURFACE_TYPES`) y
 *   sanitizadores para los constraints CHECK de PostgreSQL; `resolveStoreMetadata` ahora resuelve
 *   `99`, `'Bodega Central'` y `'BODEGA'` a `{ storeId: 99, storeCode: 'BODEGA', storeName: 'Bodega Central' }`.
 * - [2026-12-01] `formatDeviceBrandModel` y `formatDeviceDisplayTitle` deduplican prefijos/tokens
 *   genéricos (`Windows PC` + `Windows 11 PC` -> `Windows 11 PC`, `Linux` + `Linux Desktop` -> `Linux Desktop`,
 *   `Android` + `Android Device` -> `Android Device`, `Samsung` + `Samsung Smart TV` -> `Samsung Smart TV`).
 * - [2026-12-02] Campos de revocación/bloqueo (`force_logout_after`, `is_blocked`, `blocked_reason`,
 *   `revoked_by_email`, `revoked_at`), clasificador `classifyDeviceAccessKind` (8 categorías reales) y
 *   guardia `isExemptPublicTrackingPath` para blindar kioskos públicos, TVs y tabletas PIN.
 */

import { normalizeRemoteStoreCode, REMOTE_STORE_OPTIONS } from '@/lib/remote-control'
import { formatStoreDisplayName, getInternalStoreNameById } from '@/lib/store-display'

export type DeviceCategory = 'desktop' | 'mobile' | 'tablet' | 'tv' | 'kiosk' | 'bot' | 'unknown'
export type DeviceSurfaceType =
  | 'staff_panel'
  | 'store_tablet'
  | 'tv_menu'
  | 'order_ready_board'
  | 'kiosk'
  | 'customer_app'
  | 'public_web'

export type DeviceAppMode =
  | 'browser_tab'
  | 'pwa_standalone'
  | 'fullscreen_kiosk'
  | 'native_app'
  | 'webview'

export type DeviceTrustStatus = 'trusted' | 'unverified' | 'flagged'
export type DeviceUserType = 'staff' | 'employee' | 'customer' | 'guest'

export type DeviceAccessKind =
  | 'staff_authenticated'
  | 'customer_app_user'
  | 'watchdog_agent'
  | 'tv_menu_public'
  | 'public_feedback_kiosk'
  | 'delivery_pin_tablet'
  | 'order_ready_kiosk'
  | 'login_gate_visitor'
  | 'guest_unknown'

export type DeviceAccessEventType =
  | 'login_password'
  | 'login_google_sso'
  | 'login_employee'
  | 'login_mobile_otp'
  | 'token_refresh'
  | 'session_start'
  | 'kiosk_boot'

export const DEVICE_ONLINE_WINDOW_MS = 10 * 60 * 1000 // 10 min
export const DEVICE_UID_STORAGE_KEY = 'teg_device_uid_v1'
export const DEVICE_UID_COOKIE_NAME = 'teg_device_id'
export const DEVICE_SESSION_STORAGE_KEY = 'teg_device_session_v1'

export const LOGIN_EVENT_TYPES = new Set<DeviceAccessEventType>([
  'login_password',
  'login_google_sso',
  'login_employee',
  'login_mobile_otp',
])

export const ALLOWED_EVENT_TYPES = new Set<DeviceAccessEventType>([
  'login_password',
  'login_google_sso',
  'login_employee',
  'login_mobile_otp',
  'token_refresh',
  'session_start',
  'kiosk_boot',
])

export const ALLOWED_CLIENT_TRACK_EVENT_TYPES = new Set<DeviceAccessEventType>([
  'session_start',
  'kiosk_boot',
])

export const ALLOWED_APP_MODES = new Set<DeviceAppMode>([
  'browser_tab',
  'pwa_standalone',
  'fullscreen_kiosk',
  'native_app',
  'webview',
])

export const ALLOWED_DEVICE_CATEGORIES = new Set<DeviceCategory>([
  'desktop',
  'mobile',
  'tablet',
  'tv',
  'kiosk',
  'bot',
  'unknown',
])

export const ALLOWED_SURFACE_TYPES = new Set<DeviceSurfaceType>([
  'staff_panel',
  'store_tablet',
  'tv_menu',
  'order_ready_board',
  'kiosk',
  'customer_app',
  'public_web',
])

export function sanitizeAccessEventType(raw: unknown): DeviceAccessEventType | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  return ALLOWED_EVENT_TYPES.has(normalized as DeviceAccessEventType)
    ? (normalized as DeviceAccessEventType)
    : null
}

export function sanitizeDeviceAppMode(raw: unknown): DeviceAppMode | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  return ALLOWED_APP_MODES.has(normalized as DeviceAppMode)
    ? (normalized as DeviceAppMode)
    : null
}

export function sanitizeDeviceCategory(raw: unknown): DeviceCategory | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  return ALLOWED_DEVICE_CATEGORIES.has(normalized as DeviceCategory)
    ? (normalized as DeviceCategory)
    : null
}

export function sanitizeDeviceSurfaceType(raw: unknown): DeviceSurfaceType | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  return ALLOWED_SURFACE_TYPES.has(normalized as DeviceSurfaceType)
    ? (normalized as DeviceSurfaceType)
    : null
}

export interface KnownDeviceUser {
  id: string | null
  email: string | null
  name: string | null
  role: string | null
  user_type: DeviceUserType
  last_seen_at: string
  logins_count: number
}

export interface ClientHardwareHints {
  model?: string | null
  platform?: string | null
  platformVersion?: string | null
  architecture?: string | null
  bitness?: string | null
  mobile?: boolean | null
  fullVersionList?: Array<{ brand: string; version: string }> | null
  formFactors?: string[] | null
}

export interface DeviceClientTelemetryInput {
  deviceUid?: string | null
  sessionKey?: string | null
  path?: string | null
  eventType?: DeviceAccessEventType | null
  storeHint?: string | number | null
  appMode?: DeviceAppMode | null
  userAgent?: string | null
  clientHints?: ClientHardwareHints | null
  screenResolution?: string | null
  viewportSize?: string | null
  pixelRatio?: number | null
  orientation?: string | null
  colorDepth?: number | null
  colorScheme?: string | null
  cpuCores?: number | null
  deviceMemoryGb?: number | null
  maxTouchPoints?: number | null
  gpuRenderer?: string | null
  batteryPct?: number | null
  batteryCharging?: boolean | null
  networkType?: string | null
  networkDownlinkMbps?: number | null
  networkRttMs?: number | null
  deviceLanguage?: string | null
  appLanguage?: string | null
  timezone?: string | null
  referrer?: string | null
  isFullscreen?: boolean | null
  isPwaStandalone?: boolean | null
  cookiesEnabled?: boolean | null
  isOnline?: boolean | null
}

export interface ParsedClientEnvironment {
  deviceCategory: DeviceCategory
  deviceBrand: string | null
  deviceModel: string | null
  osName: string | null
  osVersion: string | null
  browserName: string | null
  browserVersion: string | null
  cpuArchitecture: string | null
  appMode: DeviceAppMode
  surfaceType: DeviceSurfaceType
}

export interface SystemDeviceRow {
  id: string
  device_uid: string
  fingerprint_hash: string | null
  custom_label: string | null
  trust_status: DeviceTrustStatus
  admin_notes: string | null
  device_category: DeviceCategory
  surface_type: DeviceSurfaceType
  app_mode: DeviceAppMode
  device_brand: string | null
  device_model: string | null
  os_name: string | null
  os_version: string | null
  browser_name: string | null
  browser_version: string | null
  cpu_architecture: string | null
  cpu_cores: number | null
  device_memory_gb: number | null
  gpu_renderer: string | null
  screen_resolution: string | null
  viewport_size: string | null
  pixel_ratio: number | null
  orientation: string | null
  color_depth: number | null
  color_scheme: string | null
  max_touch_points: number | null
  battery_pct: number | null
  battery_charging: boolean | null
  network_type: string | null
  network_downlink_mbps: number | null
  network_rtt_ms: number | null
  device_language: string | null
  app_language: string | null
  timezone: string | null
  user_agent: string | null
  last_ip: string | null
  geo_city: string | null
  geo_region: string | null
  geo_country: string | null
  geo_latitude: number | null
  geo_longitude: number | null
  last_user_id: string | null
  last_user_email: string | null
  last_user_name: string | null
  last_user_role: string | null
  last_user_type: DeviceUserType
  last_store_id: number | null
  last_store_code: string | null
  last_store_name: string | null
  last_path: string | null
  first_seen_at: string
  last_seen_at: string
  last_login_at: string | null
  total_sessions: number
  total_logins: number
  known_users: KnownDeviceUser[]
  extra_specs: Record<string, unknown>
  force_logout_after: string | null
  is_blocked: boolean
  blocked_reason: string | null
  revoked_by_email: string | null
  revoked_at: string | null
  created_at: string
  updated_at: string
  is_online?: boolean
}

export interface DeviceAccessLogRow {
  id: number
  device_id: string
  device_uid: string
  session_key: string
  event_type: DeviceAccessEventType
  connected_at: string
  last_active_at: string
  business_date: string
  shift_period: 'AM' | 'PM'
  user_id: string | null
  user_email: string | null
  user_name: string | null
  user_role: string | null
  user_type: DeviceUserType
  store_id: number | null
  store_code: string | null
  store_name: string | null
  surface_type: DeviceSurfaceType | null
  app_mode: DeviceAppMode | null
  entry_path: string | null
  last_path: string | null
  pages_visited: number
  recent_paths: string[]
  ip_address: string | null
  geo_city: string | null
  geo_region: string | null
  geo_country: string | null
  device_category: DeviceCategory | null
  device_brand: string | null
  device_model: string | null
  os_name: string | null
  os_version: string | null
  browser_name: string | null
  browser_version: string | null
  screen_resolution: string | null
  battery_pct: number | null
  network_type: string | null
  timezone: string | null
  device_language: string | null
  referrer: string | null
  user_agent: string | null
  created_at: string
  custom_label?: string | null
  trust_status?: DeviceTrustStatus | null
}

export interface BreakdownItem {
  key: string
  count: number
}

export interface StoreBreakdownItem {
  code: string
  name: string
  count: number
  online: number
}

export interface DeviceTelemetrySummary {
  business_date: string
  days: number
  online_minutes: number
  total_devices: number
  online_now: number
  active_today: number
  trusted_devices: number
  unverified_devices: number
  flagged_devices: number
  blocked_devices?: number
  authenticated_devices?: number
  sessions_period: number
  logins_period: number
  sessions_today: number
  logins_today: number
  unique_users_period: number
  unique_users_today: number
  by_category: BreakdownItem[]
  by_os: BreakdownItem[]
  by_browser: BreakdownItem[]
  by_surface: BreakdownItem[]
  by_app_mode: BreakdownItem[]
  by_store: StoreBreakdownItem[]
}

export function sanitizeCleanString(raw: unknown, maxLen: number): string | null {
  if (raw === null || raw === undefined) return null
  const s = String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return null
  return s.slice(0, maxLen)
}

export function sanitizeRoutePath(raw: unknown): string | null {
  const s = sanitizeCleanString(raw, 220)
  if (!s) return null
  // Strip query tokens/secrets for privacy, keep pathname only
  const qIdx = s.indexOf('?')
  const pathOnly = (qIdx >= 0 ? s.slice(0, qIdx) : s).trim()
  if (!pathOnly.startsWith('/')) return `/${pathOnly}`.slice(0, 220)
  return pathOnly.slice(0, 220)
}

export function sanitizeDeviceUid(raw: unknown): string | null {
  const s = sanitizeCleanString(raw, 96)
  if (!s) return null
  if (!/^[a-zA-Z0-9_.:-]{8,96}$/.test(s)) return null
  return s
}

export function sanitizeSessionKey(raw: unknown): string | null {
  const s = sanitizeCleanString(raw, 96)
  if (!s) return null
  if (!/^[a-zA-Z0-9_.:-]{6,96}$/.test(s)) return null
  return s
}

export function sanitizeBoundedInt(
  raw: unknown,
  min: number,
  max: number
): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  if (!Number.isFinite(n)) return null
  const rounded = Math.round(n)
  if (rounded < min || rounded > max) return null
  return rounded
}

export function sanitizeBoundedFloat(
  raw: unknown,
  min: number,
  max: number,
  decimals = 2
): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  if (!Number.isFinite(n)) return null
  if (n < min || n > max) return null
  const factor = Math.pow(10, decimals)
  return Math.round(n * factor) / factor
}

export function sanitizeDimensions(raw: unknown): string | null {
  const s = sanitizeCleanString(raw, 32)
  if (!s) return null
  const m = s.match(/^(\d{2,5})\s*[xX×]\s*(\d{2,5})$/)
  if (!m) return null
  return `${m[1]}x${m[2]}`
}

export function classifySurfaceFromPath(rawPath: string | null | undefined): DeviceSurfaceType {
  const withoutQueryOrHash = (rawPath || '/').split(/[?#]/)[0].trim().toLowerCase()
  const normalized = withoutQueryOrHash
    ? withoutQueryOrHash.startsWith('/')
      ? withoutQueryOrHash
      : `/${withoutQueryOrHash}`
    : '/'
  const path =
    normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized

  if (path === '/tv' || path.startsWith('/tv/') || path.startsWith('/t/')) {
    return 'tv_menu'
  }
  if (path === '/order-ready-board' || path.startsWith('/order-ready-board/')) {
    return 'order_ready_board'
  }
  if (
    path === '/inventory/preparador' ||
    path.startsWith('/inventory/preparador/') ||
    path === '/tablet' ||
    path.startsWith('/tablet/') ||
    path === '/admin/blindaje-delivery/empaque' ||
    path.startsWith('/admin/blindaje-delivery/empaque/')
  ) {
    return 'store_tablet'
  }
  if (
    path === '/evaluacion/kiosk' ||
    path.startsWith('/evaluacion/kiosk/') ||
    path === '/clientes' ||
    path.startsWith('/clientes/') ||
    path === '/feedback-publico' ||
    path.startsWith('/feedback-publico/') ||
    path === '/mantenimiento/registro' ||
    path.startsWith('/mantenimiento/registro/') ||
    path === '/training/portal' ||
    path.startsWith('/training/portal/')
  ) {
    return 'kiosk'
  }
  if (
    path === '/ordenar' ||
    path.startsWith('/ordenar/') ||
    path === '/app' ||
    path.startsWith('/app/') ||
    path.startsWith('/api/mobile/')
  ) {
    return 'customer_app'
  }
  if (path === '/' || path === '/nueva-web' || path.startsWith('/nueva-web/')) {
    return 'public_web'
  }
  return 'staff_panel'
}

const BODEGA_STORE_METADATA = {
  storeId: 99,
  storeCode: 'BODEGA',
  storeName: 'Bodega Central',
} as const

function buildResolvedStoreFromCode(code: string): {
  storeId: number | null
  storeCode: string
  storeName: string
} {
  if (code === 'BODEGA') {
    return { ...BODEGA_STORE_METADATA }
  }
  const opt = REMOTE_STORE_OPTIONS.find((s) => s.code === code)
  return {
    storeId: opt?.numericId ?? null,
    storeCode: code,
    storeName: opt ? formatStoreDisplayName(opt.name) : formatStoreDisplayName(code),
  }
}

export function resolveStoreMetadata(hint: string | number | null | undefined): {
  storeId: number | null
  storeCode: string | null
  storeName: string | null
} {
  if (hint === null || hint === undefined || hint === '') {
    return { storeId: null, storeCode: null, storeName: null }
  }
  const code = normalizeRemoteStoreCode(hint)
  if (code) {
    return buildResolvedStoreFromCode(code)
  }
  if (typeof hint === 'string') {
    const cleanLabel = formatStoreDisplayName(hint)
    if (cleanLabel) {
      const normalizedLabel = cleanLabel
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase()
      if (normalizedLabel === 'bodega central' || normalizedLabel === 'la bodega central') {
        return { ...BODEGA_STORE_METADATA }
      }
      const codeFromLabel = normalizeRemoteStoreCode(cleanLabel)
      if (codeFromLabel) {
        return buildResolvedStoreFromCode(codeFromLabel)
      }
    }
  }
  const num = Number(hint)
  if (Number.isFinite(num) && num > 0) {
    if (num === 99) {
      return { ...BODEGA_STORE_METADATA }
    }
    const byIdName = getInternalStoreNameById(num)
    if (byIdName) {
      const codeByName = normalizeRemoteStoreCode(byIdName)
      return {
        storeId: num,
        storeCode: codeByName,
        storeName: formatStoreDisplayName(byIdName),
      }
    }
  }
  return { storeId: null, storeCode: null, storeName: null }
}

function inferAndroidBrandFromModel(modelStr: string): string | null {
  const u = modelStr.toUpperCase().trim()
  if (!u) return null
  if (/^SM-|^GT-|^SCH-|^SC-|^SGH-|^SHV-|^SAMSUNG/.test(u)) return 'Samsung'
  if (/^PIXEL|^GOOGLE/.test(u)) return 'Google'
  if (/^MESWAO|^B3\b|^A2\b|^A3\b/.test(u)) return 'MESWAO'
  if (/^TB-|^YT-|^ZA|^LENOVO|^TAB /.test(u)) return 'Lenovo'
  if (/^KF[A-Z0-9]{3,}/.test(u)) return 'Amazon Fire'
  if (/^AFT/.test(u)) return 'Amazon Fire TV'
  if (/^MOTO|^XT\d{3,}|^RAZ[OR]/.test(u)) return 'Motorola'
  if (/^REDMI|^MI |^POCO|^2\d{3}[0-9A-Z]{4,}|^XIAOMI/.test(u)) return 'Xiaomi'
  if (/^CPH|^ONEPLUS|^NE2|^LE2|^BE2|^GM1|^IN2/.test(u)) return 'OnePlus / OPPO'
  if (/^V2\d{3}|^VIVO/.test(u)) return 'Vivo'
  if (/^ONN|^1000\d{5}/.test(u)) return 'onn.'
  if (/^TCL|^T\d{3}[A-Z0-9]/.test(u)) return 'TCL'
  if (/^LM-|^LG-|^LGE/.test(u)) return 'LG'
  if (/^XQ-|^SO-|^SONY|^BRAVIA/.test(u)) return 'Sony'
  if (/^ELE-|^VOG-|^ELS-|^HUAWEI|^HONOR/.test(u)) return 'Huawei / Honor'
  if (/^ASUS|^ROG|^ZEN/.test(u)) return 'ASUS'
  if (/^SUNMI|^ELO|^TOAST/.test(u)) return 'POS Terminal'
  if (/^KT\d{3,}/.test(u)) return 'Android Tablet'
  return null
}

function parseBrowserFromHintsAndUa(
  ua: string,
  fullVersionList?: Array<{ brand: string; version: string }> | null
): { name: string | null; version: string | null } {
  if (/Expo|ReactNative|TacosGavilanApp|CFNetwork/i.test(ua)) {
    const m = ua.match(/(?:Expo|TacosGavilanApp)\/([0-9.]+)/i)
    return { name: 'Tacos Gavilan App', version: m ? m[1] : null }
  }

  // Prefer Client Hints fullVersionList when available (ignores Grease brands like "Not A;Brand")
  if (Array.isArray(fullVersionList) && fullVersionList.length > 0) {
    const cleanBrands = fullVersionList.filter(
      (b) =>
        b &&
        typeof b.brand === 'string' &&
        !/not[_; a-z]*brand/i.test(b.brand) &&
        b.brand.toLowerCase() !== 'chromium'
    )
    const priorityOrder = [
      { match: /Microsoft Edge/i, name: 'Edge' },
      { match: /Opera/i, name: 'Opera' },
      { match: /Brave/i, name: 'Brave' },
      { match: /Samsung Internet/i, name: 'Samsung Internet' },
      { match: /Google Chrome/i, name: 'Chrome' },
    ]
    for (const p of priorityOrder) {
      const hit = cleanBrands.find((b) => p.match.test(b.brand))
      if (hit) {
        return {
          name: p.name,
          version: sanitizeCleanString(hit.version, 24),
        }
      }
    }
  }

  const patterns: Array<[RegExp, string]> = [
    [/Edg(?:A|iOS)?\/([0-9.]+)/i, 'Edge'],
    [/OPR\/([0-9.]+)/i, 'Opera'],
    [/SamsungBrowser\/([0-9.]+)/i, 'Samsung Internet'],
    [/CriOS\/([0-9.]+)/i, 'Chrome'],
    [/FxiOS\/([0-9.]+)/i, 'Firefox'],
    [/Firefox\/([0-9.]+)/i, 'Firefox'],
    [/Chrome\/([0-9.]+)/i, 'Chrome'],
    [/Version\/([0-9.]+).*Safari\//i, 'Safari'],
    [/Safari\/([0-9.]+)/i, 'Safari'],
    [/curl\/([0-9.]+)/i, 'cURL'],
  ]
  for (const [regex, label] of patterns) {
    const m = ua.match(regex)
    if (m) {
      return { name: label, version: m[1] ? m[1].split('.').slice(0, 2).join('.') : null }
    }
  }

  return { name: null, version: null }
}

/**
 * Parser completo de hardware, sistema operativo, navegador, categoría y modo de ejecución
 * a partir de User-Agent, Client Hints de alta entropía, GPU, puntos táctiles y pantalla.
 */
export function parseClientEnvironment(input: {
  userAgent?: string | null
  clientHints?: ClientHardwareHints | null
  maxTouchPoints?: number | null
  screenResolution?: string | null
  gpuRenderer?: string | null
  path?: string | null
  appMode?: DeviceAppMode | null
  isFullscreen?: boolean | null
  isPwaStandalone?: boolean | null
}): ParsedClientEnvironment {
  const ua = String(input.userAgent || '').trim()
  const ch = input.clientHints || null
  const chModel = sanitizeCleanString(ch?.model, 80)
  const chPlatform = sanitizeCleanString(ch?.platform, 48)
  const chPlatformVer = sanitizeCleanString(ch?.platformVersion, 32)
  const chArch = sanitizeCleanString(ch?.architecture, 24)
  const chBitness = sanitizeCleanString(ch?.bitness, 12)
  const touchPoints = typeof input.maxTouchPoints === 'number' ? input.maxTouchPoints : null
  const gpu = String(input.gpuRenderer || '').trim()
  const surfaceType = classifySurfaceFromPath(input.path)

  let cpuArchitecture: string | null = null
  if (chArch) {
    cpuArchitecture = chBitness ? `${chArch} (${chBitness}-bit)` : chArch
  } else if (/arm64|aarch64/i.test(ua) || /Apple M\d|Apple GPU/i.test(gpu)) {
    cpuArchitecture = 'arm64'
  } else if (/WOW64|Win64|x64|x86_64|amd64/i.test(ua)) {
    cpuArchitecture = 'x86_64'
  }

  const browser = parseBrowserFromHintsAndUa(ua, ch?.fullVersionList)

  // Detect app mode (allowlist-validated against DB CHECK constraint)
  const validatedInputAppMode = sanitizeDeviceAppMode(input.appMode)
  let appMode: DeviceAppMode = validatedInputAppMode || 'browser_tab'
  if (!validatedInputAppMode) {
    if (/Expo|ReactNative|TacosGavilanApp/i.test(ua)) {
      appMode = 'native_app'
    } else if (/;\s*wv\)|FBAN|FBAV|Instagram|Line\/|WebView/i.test(ua)) {
      appMode = 'webview'
    } else if (input.isPwaStandalone) {
      appMode = 'pwa_standalone'
    } else if (input.isFullscreen || surfaceType === 'tv_menu' || surfaceType === 'kiosk') {
      appMode = input.isFullscreen ? 'fullscreen_kiosk' : 'browser_tab'
    }
  }

  // Bot check (incluye rastreadores de Google Play, Apple, Meta y navegadores headless)
  const trimmedUa = ua.trim()
  if (
    /^PlayStore-Google$/i.test(trimmedUa) ||
    /^Google$/i.test(trimmedUa) ||
    /bot|crawler|spider|headlesschrome|playwright|puppeteer|phantomjs|lighthouse|pingdom|uptime|vercel-cron|curl\/|python-requests|facebookexternalhit|meta-externalagent|facebot|slackbot|twitterbot|discordbot|linkedinbot|whatsapp|bytespider|ahrefsbot|semrushbot/i.test(
      trimmedUa
    )
  ) {
    return {
      deviceCategory: 'bot',
      deviceBrand: 'Automated',
      deviceModel: browser.name || 'Bot / Script',
      osName: 'Server / Bot',
      osVersion: null,
      browserName: browser.name || 'HTTP Client',
      browserVersion: browser.version,
      cpuArchitecture,
      appMode,
      surfaceType,
    }
  }

  let deviceBrand: string | null = null
  let deviceModel: string | null = null
  let osName: string | null = null
  let osVersion: string | null = null
  let deviceCategory: DeviceCategory = 'unknown'

  // 1. Smart TVs
  if (/Tizen/i.test(ua)) {
    const m = ua.match(/Tizen\s+([0-9.]+)/i)
    deviceBrand = 'Samsung'
    deviceModel = 'Samsung Smart TV'
    osName = 'Tizen'
    osVersion = m ? m[1] : null
    deviceCategory = 'tv'
  } else if (/Web0S|webOS/i.test(ua)) {
    deviceBrand = 'LG'
    deviceModel = 'LG Smart TV'
    osName = 'webOS'
    deviceCategory = 'tv'
  } else if (/AFT[A-Z0-9]+|FireTV|BRAVIA|Android TV|GoogleTV|SMART-TV|SmartTV|CrKey/i.test(ua)) {
    const aft = ua.match(/(AFT[A-Z0-9]+)/i)
    deviceBrand = aft ? 'Amazon Fire TV' : /BRAVIA/i.test(ua) ? 'Sony' : 'Smart TV'
    deviceModel = aft ? aft[1] : 'Android TV / Smart TV'
    osName = /Android/i.test(ua) ? 'Android TV' : 'Smart TV OS'
    const av = ua.match(/Android\s+([0-9.]+)/i)
    osVersion = av ? av[1] : null
    deviceCategory = 'tv'
  }
  // 2. Apple iPhone
  else if (/iPhone/i.test(ua)) {
    deviceBrand = 'Apple'
    deviceModel = 'iPhone'
    osName = 'iOS'
    const m = ua.match(/iPhone OS\s+([0-9_]+)/i)
    osVersion = m ? m[1].replace(/_/g, '.') : null
    deviceCategory = 'mobile'
  }
  // 3. Apple iPad (explicit OR Safari Desktop UA masquerading as Macintosh with touch screen!)
  else if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && touchPoints !== null && touchPoints >= 2)) {
    deviceBrand = 'Apple'
    deviceModel = 'iPad'
    osName = 'iPadOS'
    const m = ua.match(/CPU OS\s+([0-9_]+)/i) || ua.match(/Version\/([0-9.]+)/i)
    osVersion = m ? m[1].replace(/_/g, '.') : null
    deviceCategory = 'tablet'
  }
  // 4. Android (Mobile or Tablet)
  else if (/Android/i.test(ua) || /Android/i.test(chPlatform || '')) {
    osName = 'Android'
    const uaAndroidVer = ua.match(/Android\s+([0-9.]+)/i)?.[1] || null
    osVersion = chPlatformVer && chPlatformVer !== '0.0.0' ? chPlatformVer.split('.').slice(0, 2).join('.') : uaAndroidVer

    let rawModel: string | null = chModel && chModel !== 'K' ? chModel : null
    if (!rawModel) {
      const m = ua.match(/Android\s+[0-9.]+;\s*([^;)]+?)\s*(?:Build\/|\))/i)
      if (m && m[1]) {
        const candidate = m[1].trim()
        if (candidate && candidate !== 'K' && candidate.toLowerCase() !== 'wv') {
          rawModel = candidate
        }
      }
    }

    deviceBrand = rawModel ? inferAndroidBrandFromModel(rawModel) || 'Android' : 'Android'
    deviceModel = rawModel || 'Android Device'

    const isFormFactorTablet = Boolean(
      ch?.formFactors?.some((f) => /tablet|eink/i.test(f))
    )
    const isModelTablet = Boolean(
      rawModel &&
        /^SM-T|^SM-X|^SM-P|^TB-|^YT-|^KF|^MESWAO|^KT\d|TAB|PAD/i.test(rawModel)
    )
    const isMobileUa = /Mobile/i.test(ua) || ch?.mobile === true
    if (isFormFactorTablet || isModelTablet || (!isMobileUa && !ch?.mobile)) {
      deviceCategory = 'tablet'
    } else {
      deviceCategory = 'mobile'
    }
  }
  // 5. Windows PC (10 vs 11 via Client Hints platformVersion!)
  else if (/Windows/i.test(ua) || /Windows/i.test(chPlatform || '')) {
    osName = 'Windows'
    deviceBrand = 'Windows PC'
    if (chPlatformVer) {
      const major = parseInt(chPlatformVer.split('.')[0] || '0', 10)
      if (Number.isFinite(major) && major >= 13) {
        osVersion = '11'
      } else if (Number.isFinite(major) && major >= 1) {
        osVersion = '10'
      }
    }
    if (!osVersion) {
      if (/Windows NT 10\.0/i.test(ua)) osVersion = '10/11'
      else if (/Windows NT 6\.3/i.test(ua)) osVersion = '8.1'
      else if (/Windows NT 6\.1/i.test(ua)) osVersion = '7'
    }
    deviceModel = osVersion ? `Windows ${osVersion} PC` : 'Windows PC'
    deviceCategory = 'desktop'
  }
  // 6. macOS (MacBook / iMac / Mac Studio)
  else if (/Macintosh|Mac OS X/i.test(ua) || /macOS/i.test(chPlatform || '')) {
    deviceBrand = 'Apple'
    osName = 'macOS'
    if (chPlatformVer && chPlatformVer !== '0.0.0') {
      osVersion = chPlatformVer.split('.').slice(0, 2).join('.')
    } else {
      const m = ua.match(/Mac OS X\s+([0-9_]+)/i)
      osVersion = m ? m[1].replace(/_/g, '.') : null
    }
    const isAppleSilicon = /Apple M\d|Apple GPU/i.test(gpu) || chArch?.toLowerCase() === 'arm'
    deviceModel = isAppleSilicon ? 'Mac (Apple Silicon)' : 'Mac'
    deviceCategory = 'desktop'
  }
  // 7. ChromeOS
  else if (/CrOS/i.test(ua) || /Chrome\s*OS/i.test(chPlatform || '')) {
    deviceBrand = 'Google'
    deviceModel = 'Chromebook'
    osName = 'ChromeOS'
    osVersion = chPlatformVer || null
    deviceCategory = 'desktop'
  }
  // 8. Linux Desktop
  else if (/Linux/i.test(ua) || /Linux/i.test(chPlatform || '')) {
    deviceBrand = 'Linux'
    deviceModel = 'Linux Desktop'
    osName = 'Linux'
    deviceCategory = 'desktop'
  }
  // 9. Native Mobile HTTP clients (React Native / Expo Android okhttp or iOS CFNetwork on customer_app)
  else if (surfaceType === 'customer_app' && /^okhttp\//i.test(trimmedUa)) {
    deviceBrand = 'Android'
    deviceModel = 'Tacos Gavilan App'
    osName = 'Android'
    osVersion = null
    deviceCategory = 'mobile'
    appMode = 'native_app'
  } else if (surfaceType === 'customer_app' && /CFNetwork|Darwin/i.test(trimmedUa)) {
    deviceBrand = 'Apple'
    deviceModel = 'iPhone (App)'
    osName = 'iOS'
    osVersion = null
    deviceCategory = 'mobile'
    appMode = 'native_app'
  }

  // Override category for dedicated TV / Kiosk surfaces if still desktop/unknown
  if (surfaceType === 'tv_menu' && deviceCategory !== 'mobile') {
    deviceCategory = 'tv'
  } else if (surfaceType === 'kiosk' && deviceCategory === 'unknown') {
    deviceCategory = 'kiosk'
  } else if (deviceCategory === 'unknown' && input.screenResolution) {
    const dims = input.screenResolution.split('x').map(Number)
    if (dims.length === 2 && Number.isFinite(dims[0]) && Number.isFinite(dims[1])) {
      const minSide = Math.min(dims[0], dims[1])
      if (minSide <= 520) deviceCategory = 'mobile'
      else if (minSide <= 900 && touchPoints && touchPoints > 0) deviceCategory = 'tablet'
      else deviceCategory = 'desktop'
    }
  }

  return {
    deviceCategory,
    deviceBrand,
    deviceModel,
    osName,
    osVersion,
    browserName: browser.name,
    browserVersion: browser.version,
    cpuArchitecture,
    appMode,
    surfaceType,
  }
}

export function isTrackedDeviceOnline(
  lastSeenAt: string | null | undefined,
  nowMs = Date.now(),
  onlineWindowMs = DEVICE_ONLINE_WINDOW_MS
): boolean {
  if (!lastSeenAt) return false
  const parsed = Date.parse(lastSeenAt)
  if (!Number.isFinite(parsed)) return false
  return nowMs - parsed <= onlineWindowMs
}

export function computeSessionDurationSeconds(
  connectedAt: string | null | undefined,
  lastActiveAt: string | null | undefined
): number {
  if (!connectedAt || !lastActiveAt) return 0
  const start = Date.parse(connectedAt)
  const end = Date.parse(lastActiveAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0
  return Math.max(0, Math.round((end - start) / 1000))
}

export function formatSessionDuration(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0
  if (safe < 60) return `${safe}s`
  const mins = Math.floor(safe / 60)
  const remSec = safe % 60
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMin = mins % 60
  if (hrs < 24) return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`
  const days = Math.floor(hrs / 24)
  const remHrs = hrs % 24
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`
}

const GENERIC_DEVICE_BRANDS = new Set([
  'windows pc',
  'windows',
  'linux',
  'android',
  'android tablet',
  'smart tv',
  'automated',
])

const CORPORATE_BRAND_SUFFIXES = new Set([
  'inc',
  'corp',
  'corporation',
  'ltd',
  'llc',
  'co',
  'company',
])

function tokenizeDeviceLabelText(raw: string): string[] {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
}

/**
 * Combina marca y modelo evitando prefijos o palabras redundantes (ej. `Windows PC` +
 * `Windows 11 PC` -> `Windows 11 PC`, `Samsung` + `Samsung Smart TV` -> `Samsung Smart TV`).
 */
export function formatDeviceBrandModel(
  brandRaw?: string | null,
  modelRaw?: string | null
): string {
  const brand = (brandRaw || '').trim()
  const model = (modelRaw || '').trim()
  if (!brand && !model) return ''
  if (!brand) return model
  if (!model) return brand

  const brandLower = brand.toLowerCase()
  const modelLower = model.toLowerCase()
  if (modelLower === brandLower) return model
  if (modelLower.startsWith(brandLower)) return model
  if (brandLower.startsWith(modelLower)) return brand

  const brandTokens = tokenizeDeviceLabelText(brand)
  const modelTokens = tokenizeDeviceLabelText(model)
  const brandTokenSet = new Set(brandTokens)
  const modelTokenSet = new Set(modelTokens)

  // Every token from brand is already expressed inside model (e.g. "Windows PC" inside "Windows 11 PC")
  if (brandTokens.length > 0 && brandTokens.every((tok) => modelTokenSet.has(tok))) {
    return model
  }

  // Every token from model is already expressed inside brand (e.g. "PC" inside "Windows PC")
  if (modelTokens.length > 0 && modelTokens.every((tok) => brandTokenSet.has(tok))) {
    return brand
  }

  // Corporate suffix stripping (e.g. "Dell Inc." + "Dell OptiPlex 3080" -> "Dell OptiPlex 3080")
  const coreBrandTokens = brandTokens.filter((tok) => !CORPORATE_BRAND_SUFFIXES.has(tok))
  if (
    coreBrandTokens.length > 0 &&
    coreBrandTokens.length < brandTokens.length &&
    coreBrandTokens.every((tok) => modelTokenSet.has(tok))
  ) {
    return model
  }

  // Generic platform brands should not repeat when the model already names the platform
  if (GENERIC_DEVICE_BRANDS.has(brandLower)) {
    if (
      (brandLower === 'windows pc' || brandLower === 'windows') &&
      modelTokenSet.has('windows')
    ) {
      return model
    }
    if (brandLower === 'linux' && modelTokenSet.has('linux')) {
      return model
    }
    if (
      (brandLower === 'android' || brandLower === 'android tablet') &&
      (modelTokenSet.has('android') ||
        modelTokenSet.has('tablet') ||
        modelTokenSet.has('tableta'))
    ) {
      return model
    }
    if (brandLower === 'smart tv' && modelTokenSet.has('tv')) {
      return model
    }
  }

  return `${brand} ${model}`
}

export function formatDeviceDisplayTitle(device: {
  custom_label?: string | null
  device_brand?: string | null
  device_model?: string | null
  os_name?: string | null
  browser_name?: string | null
}): string {
  if (device.custom_label?.trim()) return device.custom_label.trim()
  const combined = formatDeviceBrandModel(device.device_brand, device.device_model)
  if (combined) return combined
  if (device.os_name && device.browser_name) return `${device.os_name} · ${device.browser_name}`
  return device.os_name || device.browser_name || 'Dispositivo Desconocido'
}

export interface DeviceAccessKindCandidate {
  last_user_email?: string | null
  last_user_type?: DeviceUserType | string | null
  app_mode?: DeviceAppMode | string | null
  browser_name?: string | null
  surface_type?: DeviceSurfaceType | string | null
  last_path?: string | null
  total_logins?: number | null
}

/**
 * Clasifica el tipo real de acceso de un dispositivo registrado para distinguir con claridad
 * sesiones autenticadas de staff, clientes de app móvil, agentes PC Watchdog verificados,
 * TVs de menú públicas, kioskos de feedback, tabletas PIN de delivery, tableros Order Ready
 * y visitantes de `/login`.
 */
export function classifyDeviceAccessKind(dev: DeviceAccessKindCandidate): DeviceAccessKind {
  const userEmail = typeof dev?.last_user_email === 'string' ? dev.last_user_email.trim() : ''
  const userType = typeof dev?.last_user_type === 'string' ? dev.last_user_type.trim().toLowerCase() : ''

  if (
    userType === 'customer' ||
    (dev?.surface_type === 'customer_app' && (!userEmail || userType !== 'staff'))
  ) {
    return 'customer_app_user'
  }
  if (userEmail.length > 0) {
    return 'staff_authenticated'
  }
  if (dev?.app_mode === 'native_app' && dev?.browser_name === 'TEG Watchdog Agent') {
    return 'watchdog_agent'
  }
  if (dev?.surface_type === 'tv_menu') {
    return 'tv_menu_public'
  }
  if (dev?.surface_type === 'kiosk') {
    return 'public_feedback_kiosk'
  }
  const rawLastPath = typeof dev?.last_path === 'string' ? dev.last_path.trim() : ''
  const pathOnly = rawLastPath.split(/[?#]/)[0].trim()
  const lowerLastPath = pathOnly.toLowerCase()
  if (dev?.surface_type === 'store_tablet' && lowerLastPath.includes('blindaje-delivery')) {
    return 'delivery_pin_tablet'
  }
  if (dev?.surface_type === 'order_ready_board') {
    return 'order_ready_kiosk'
  }
  if (
    (lowerLastPath === '/login' || lowerLastPath === '/login/') &&
    (Number(dev?.total_logins) || 0) === 0
  ) {
    return 'login_gate_visitor'
  }
  return 'guest_unknown'
}

/**
 * Indica si un tipo de acceso corresponde a una superficie pública, kiosko exento, tableta PIN,
 * app móvil de clientes o agente nativo Watchdog que NO opera con sesión JWT de personal interno
 * y por lo tanto NO debe ser revocado ni bloqueado desde el módulo Dispositivos.
 */
export function isNonSessionProtectedAccessKind(kind: DeviceAccessKind): boolean {
  return (
    kind === 'watchdog_agent' ||
    kind === 'tv_menu_public' ||
    kind === 'public_feedback_kiosk' ||
    kind === 'delivery_pin_tablet' ||
    kind === 'customer_app_user'
  )
}

/**
 * Determina si un dispositivo tiene una revocación de sesión PENDIENTE/ACTIVA
 * (`force_logout_after` presente y el equipo aún NO ha vuelto a iniciar sesión después).
 */
export function isDeviceRevocationPending(
  dev: { force_logout_after?: string | null; last_login_at?: string | null } | null | undefined
): boolean {
  if (!dev?.force_logout_after) return false
  const revokedMs = Date.parse(dev.force_logout_after)
  if (!Number.isFinite(revokedMs)) return false
  if (!dev.last_login_at) return true
  const lastLoginMs = Date.parse(dev.last_login_at)
  if (!Number.isFinite(lastLoginMs)) return true
  return lastLoginMs < revokedMs
}

const EXEMPT_PUBLIC_TRACKING_PREFIXES = [
  '/login',
  '/auth',
  '/clientes',
  '/feedback-publico',
  '/evaluacion/kiosk',
  '/tv',
  '/mantenimiento/registro',
  '/ordenar',
  '/app/privacy',
  '/app/terms',
  '/app/support',
  '/app/delete-account',
  '/training/portal',
  '/admin/blindaje-delivery/empaque',
  '/tablet/blindaje-delivery',
] as const

/**
 * Determina si una ruta corresponde a una superficie pública, kiosko de clientes/empleados,
 * TV menú o tableta PIN que JAMÁS debe ser redirigida forzosamente a `/login` por telemetría.
 */
export function isExemptPublicTrackingPath(pathname: string | null | undefined): boolean {
  if (!pathname || typeof pathname !== 'string') return false
  const trimmed = pathname.trim()
  if (!trimmed) return false
  const withoutQueryOrHash = trimmed.split(/[?#]/)[0].trim().toLowerCase()
  if (!withoutQueryOrHash) return false
  const normalized = withoutQueryOrHash.startsWith('/') ? withoutQueryOrHash : `/${withoutQueryOrHash}`
  if (normalized.startsWith('/t/')) return true
  const withoutTrailingSlash =
    normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
  return EXEMPT_PUBLIC_TRACKING_PREFIXES.some(
    (prefix) => withoutTrailingSlash === prefix || withoutTrailingSlash.startsWith(`${prefix}/`)
  )
}

const PUBLIC_CRAWLER_UA_RE =
  /^(?:PlayStore-Google|Google)$|Googlebot|AdsBot-Google|Mediapartners-Google|Google-InspectionTool|Google-Safety|APIs-Google|Applebot|facebookexternalhit|meta-externalagent|Facebot|Twitterbot|Slackbot|Discordbot|LinkedInBot|WhatsApp|bingbot|Bytespider|AhrefsBot|SemrushBot|UptimeRobot|Pingdom|Vercelbot|Lighthouse/i

const HEADLESS_AUTOMATION_UA_RE = /HeadlessChrome|Playwright|Puppeteer|PhantomJS/i

function isLoopbackIpAddress(ip: string | null | undefined): boolean {
  if (!ip) return false
  const clean = ip.trim().toLowerCase()
  return clean === '::1' || clean === '127.0.0.1' || clean === '::ffff:127.0.0.1'
}

/**
 * Determina si una petición proviene de un rastreador público conocido (Googlebot, PlayStore-Google,
 * Applebot, Meta, etc.) o de pruebas locales headless (`HeadlessChrome` en `::1`) que no deben
 * contaminar las métricas ni las tablas de `system_devices` / `device_access_logs`.
 *
 * Nunca ignora sesiones reales autenticadas desde navegadores normales (incluido Chrome normal local)
 * ni peticiones con token válido que suplanten un User-Agent de rastreador público.
 */
export function shouldIgnoreAutomatedTelemetry(params: {
  userAgent?: string | null
  ipAddress?: string | null
  hasAuthenticatedActor?: boolean
}): boolean {
  const ua = typeof params.userAgent === 'string' ? params.userAgent.trim() : ''
  if (!ua) return false

  const hasAuth = Boolean(params.hasAuthenticatedActor)
  if (HEADLESS_AUTOMATION_UA_RE.test(ua)) {
    return !hasAuth || isLoopbackIpAddress(params.ipAddress)
  }

  if (PUBLIC_CRAWLER_UA_RE.test(ua)) {
    return !hasAuth
  }

  return false
}
