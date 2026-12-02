/**
 * @module components/DeviceTelemetryTracker
 * @description Rastreador global ligero del lado del cliente (`'use client'`) que registra y mantiene
 *              actualizada la telemetría real de todos los dispositivos que acceden a Tacos Gavilan
 *              (panel staff, tabletas de cocina/delivery, TVs de comedor, kioskos y app de clientes
 *              `/ordenar` y `/app`) hacia `POST /api/devices/track`.
 *
 * @businessRules
 * - Persiste un `deviceUid` estable en `localStorage` (`DEVICE_UID_STORAGE_KEY`) y cookie de 1 año
 *   (`DEVICE_UID_COOKIE_NAME`) para correlacionar visitas, navegación SPA, Google SSO y logins.
 * - Persiste un `sessionKey` acotado a la pestaña en `sessionStorage` (`DEVICE_SESSION_STORAGE_KEY`).
 * - Recolecta hardware real una sola vez por sesión (Client Hints de alta entropía, CPU, RAM,
 *   puntos táctiles, GPU WebGL con liberación inmediata `WEBGL_lose_context`, zona horaria, idioma)
 *   y cachea en memoria para que los latidos sean ultra ligeros.
 * - Protección de servidores (Supabase `ci_small` 2 GB RAM):
 *   * Primer envío escalonado `1800ms` después de montar.
 *   * Cambios de ruta (`pathname`) limitados a un máximo de 1 petición cada `45s` (con descarga
 *     síncrona vía `navigator.sendBeacon` al ocultar pestaña o salir si hay ruta pendiente).
 *   * Latido de presencia ÚNICAMENTE cuando `document.visibilityState === 'visible'`: cada `5 min`
 *     (`300_000ms`) en horario normal y cada `10 min` (`600_000ms`) en madrugada PT (`04:15–06:59 AM`).
 *   * Backoff exponencial (`5 min` -> `15 min`) ante `429` o errores `>= 500` (CERO retry-piling).
 *   * Cancela vuelos previos con `AbortController` y aplica timeout de red (`12s`).
 * - Exporta `collectQuickLoginDeviceContext()` con timeout máximo de `300ms` para enriquecer
 *   `POST /api/login` sin retrasar el inicio de sesión.
 *
 * @dataFlow
 * - `ClientLayout` (montado en todas las rutas dentro de `LanguageProvider`) -> `DeviceTelemetryTracker`
 *   -> POST `/api/devices/track` (`Authorization: Bearer <teg_token>` + cookies) -> Supabase
 *   `public.system_devices` + `public.device_access_logs`.
 * - `app/login/page.tsx` -> `collectQuickLoginDeviceContext()` -> POST `/api/login` (`deviceContext`).
 *
 * @notes
 * - Cero estado React (`useState`): no provoca re-renderizados en `ClientLayout` ni en rutas hijas.
 * - La cookie `teg_device_id` se sincroniza síncronamente al montar para que flujos de redirección
 *   externa como Google SSO (`/api/auth/google/callback`) hereden el mismo `device_uid`.
 * - [2026-12-02] Envía cabecera `x-teg-device-uid`, procesa `action === 'force_logout'` limpiando
 *   credenciales locales y redirigiendo a `/login?reason=...`, respeta `isExemptPublicTrackingPath`
 *   para nunca expulsar kioskos/TVs públicas, y re-verifica al volver a foco tras `> 15s` en rutas autenticadas.
 */

'use client'

import { useEffect, useRef } from 'react'
import { usePathname } from 'next/navigation'
import { getValidBrowserTegToken } from '@/lib/supabase'
import {
  clearClientAuthSession,
  FORCED_LOGOUT_STORAGE_EVENT_KEY,
} from '@/lib/tablet-cache-cleaner'
import {
  DEVICE_SESSION_STORAGE_KEY,
  DEVICE_UID_COOKIE_NAME,
  DEVICE_UID_STORAGE_KEY,
  isExemptPublicTrackingPath,
  sanitizeCleanString,
  sanitizeDeviceUid,
  sanitizeRoutePath,
  sanitizeSessionKey,
  type ClientHardwareHints,
  type DeviceClientTelemetryInput,
} from '@/lib/device-telemetry'

const INITIAL_STAGGER_MS = 1_800
const VISIBILITY_RECHECK_MIN_MS = 15_000
const ROUTE_THROTTLE_MS = 45_000
const HEARTBEAT_NORMAL_MS = 300_000 // 5 min
const HEARTBEAT_DEAD_HOURS_MS = 600_000 // 10 min (04:15–06:59 AM America/Los_Angeles)
const BACKOFF_FIRST_MS = 300_000 // 5 min
const BACKOFF_MAX_MS = 900_000 // 15 min
const FETCH_TIMEOUT_MS = 12_000
const QUICK_LOGIN_TIMEOUT_MS = 300
const BEACON_DEDUP_MS = 2_000
const COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60 // 1 year

interface NavigatorUADataBrand {
  brand: string
  version: string
}

interface NavigatorUADataHighEntropy {
  model?: string
  platform?: string
  platformVersion?: string
  architecture?: string
  bitness?: string
  mobile?: boolean
  fullVersionList?: NavigatorUADataBrand[]
  formFactors?: string[]
}

interface NavigatorUAData {
  brands?: NavigatorUADataBrand[]
  mobile?: boolean
  platform?: string
  getHighEntropyValues?: (hints: string[]) => Promise<NavigatorUADataHighEntropy>
}

interface BatteryManagerLike {
  level?: number
  charging?: boolean
}

interface NetworkInformationLike {
  type?: string
  effectiveType?: string
  downlink?: number
  rtt?: number
}

interface NavigatorWithExtras extends Navigator {
  userAgentData?: NavigatorUAData
  deviceMemory?: number
  getBattery?: () => Promise<BatteryManagerLike>
  connection?: NetworkInformationLike
  mozConnection?: NetworkInformationLike
  webkitConnection?: NetworkInformationLike
  standalone?: boolean
}

interface DocumentWithFullscreen extends Document {
  webkitFullscreenElement?: Element | null
  mozFullScreenElement?: Element | null
  msFullscreenElement?: Element | null
}

interface SyncStaticHardwareProfile {
  cpuCores: number | null
  deviceMemoryGb: number | null
  maxTouchPoints: number | null
  gpuRenderer: string | null
  userAgent: string | null
  deviceLanguage: string | null
  timezone: string | null
  cookiesEnabled: boolean | null
  referrer: string | null
}

interface BatterySnapshot {
  batteryPct: number | null
  batteryCharging: boolean | null
}

// Module-level session caches (shared across heartbeats & collectQuickLoginDeviceContext)
let memoryDeviceUid: string | null = null
let memorySessionKey: string | null = null
let cookieSyncedUid: string | null = null
let cachedSyncHardware: SyncStaticHardwareProfile | null = null
let cachedClientHints: ClientHardwareHints | null = null
let clientHintsPromise: Promise<ClientHardwareHints | null> | null = null
let cachedBattery: BatterySnapshot = { batteryPct: null, batteryCharging: null }

function generateRandomId(prefix?: string): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      const uuid = crypto.randomUUID()
      return prefix ? `${prefix}_${uuid}` : uuid
    }
  } catch {
    // Fallback below
  }

  let hex = ''
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16)
      crypto.getRandomValues(bytes)
      hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    }
  } catch {
    // Fallback below
  }

  if (!hex) {
    hex = `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}${Math.random()
      .toString(16)
      .slice(2)}`.slice(0, 32)
  }

  return prefix ? `${prefix}_${hex}` : `dev_${hex}`
}

function readCookieValue(name: string): string | null {
  if (typeof document === 'undefined' || !document.cookie) return null
  try {
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))
    if (!match?.[1]) return null
    try {
      return decodeURIComponent(match[1].trim())
    } catch {
      return match[1].trim()
    }
  } catch {
    return null
  }
}

function syncDeviceUidCookie(uid: string): void {
  if (typeof document === 'undefined' || cookieSyncedUid === uid) return
  try {
    const existing = sanitizeDeviceUid(readCookieValue(DEVICE_UID_COOKIE_NAME))
    if (existing === uid) {
      cookieSyncedUid = uid
      return
    }
    const isHttps = typeof window !== 'undefined' && window.location?.protocol === 'https:'
    document.cookie = `${DEVICE_UID_COOKIE_NAME}=${encodeURIComponent(
      uid
    )}; path=/; max-age=${COOKIE_MAX_AGE_SECONDS}; SameSite=Lax${isHttps ? '; Secure' : ''}`
    cookieSyncedUid = uid
  } catch {
    // Ignore restricted cookie contexts
  }
}

function getOrCreateDeviceUid(): string {
  if (typeof window === 'undefined') return ''

  let uid: string | null = null
  try {
    uid = sanitizeDeviceUid(window.localStorage.getItem(DEVICE_UID_STORAGE_KEY))
  } catch {
    // localStorage unavailable
  }

  if (!uid) {
    uid = sanitizeDeviceUid(readCookieValue(DEVICE_UID_COOKIE_NAME))
  }

  if (!uid && memoryDeviceUid) {
    uid = memoryDeviceUid
  }

  if (!uid) {
    uid = sanitizeDeviceUid(generateRandomId()) || `dev_${Date.now().toString(36)}`
  }

  memoryDeviceUid = uid

  try {
    if (window.localStorage.getItem(DEVICE_UID_STORAGE_KEY) !== uid) {
      window.localStorage.setItem(DEVICE_UID_STORAGE_KEY, uid)
    }
  } catch {
    // Ignore storage quota / private mode errors
  }

  syncDeviceUidCookie(uid)
  return uid
}

function getOrCreateSessionKey(): string {
  if (typeof window === 'undefined') return ''

  let key: string | null = null
  try {
    key = sanitizeSessionKey(window.sessionStorage.getItem(DEVICE_SESSION_STORAGE_KEY))
  } catch {
    // sessionStorage unavailable
  }

  if (!key && memorySessionKey) {
    key = memorySessionKey
  }

  if (!key) {
    key = sanitizeSessionKey(generateRandomId('sess')) || `sess_${Date.now().toString(36)}`
  }

  memorySessionKey = key

  try {
    if (window.sessionStorage.getItem(DEVICE_SESSION_STORAGE_KEY) !== key) {
      window.sessionStorage.setItem(DEVICE_SESSION_STORAGE_KEY, key)
    }
  } catch {
    // Ignore sessionStorage errors
  }

  return key
}

function detectGpuRendererOnce(): string | null {
  if (typeof document === 'undefined') return null
  let canvas: HTMLCanvasElement | null = null
  let gl: WebGLRenderingContext | null = null
  try {
    canvas = document.createElement('canvas')
    gl = (canvas.getContext('webgl') ||
      canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null
    if (!gl) return null

    let renderer: unknown = null
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info')
    if (debugInfo) {
      renderer = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
    }
    if (!renderer) {
      renderer = gl.getParameter(gl.RENDERER)
    }
    return sanitizeCleanString(renderer, 140)
  } catch {
    return null
  } finally {
    try {
      if (gl) {
        const loseCtx = gl.getExtension('WEBGL_lose_context')
        loseCtx?.loseContext()
      }
    } catch {
      // Ignore WebGL cleanup error
    }
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
  }
}

function getSanitizedReferrer(): string | null {
  if (typeof document === 'undefined' || !document.referrer) return null
  try {
    const parsed = new URL(document.referrer)
    return sanitizeCleanString(`${parsed.origin}${parsed.pathname}`, 220)
  } catch {
    const qIdx = document.referrer.indexOf('?')
    const hashIdx = document.referrer.indexOf('#')
    let end = document.referrer.length
    if (qIdx >= 0 && qIdx < end) end = qIdx
    if (hashIdx >= 0 && hashIdx < end) end = hashIdx
    return sanitizeCleanString(document.referrer.slice(0, end), 220)
  }
}

function getSyncStaticHardwareProfile(): SyncStaticHardwareProfile {
  if (cachedSyncHardware) return cachedSyncHardware
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      cpuCores: null,
      deviceMemoryGb: null,
      maxTouchPoints: null,
      gpuRenderer: null,
      userAgent: null,
      deviceLanguage: null,
      timezone: null,
      cookiesEnabled: null,
      referrer: null,
    }
  }

  const nav = navigator as NavigatorWithExtras

  const cpuCores =
    typeof nav.hardwareConcurrency === 'number' &&
    Number.isFinite(nav.hardwareConcurrency) &&
    nav.hardwareConcurrency > 0
      ? Math.round(nav.hardwareConcurrency)
      : null

  const deviceMemoryGb =
    typeof nav.deviceMemory === 'number' &&
    Number.isFinite(nav.deviceMemory) &&
    nav.deviceMemory > 0
      ? nav.deviceMemory
      : null

  const maxTouchPoints =
    typeof nav.maxTouchPoints === 'number' &&
    Number.isFinite(nav.maxTouchPoints) &&
    nav.maxTouchPoints >= 0
      ? Math.round(nav.maxTouchPoints)
      : null

  let timezone: string | null = null
  try {
    timezone = sanitizeCleanString(Intl.DateTimeFormat().resolvedOptions().timeZone, 64)
  } catch {
    timezone = null
  }

  const rawLang =
    nav.language || (Array.isArray(nav.languages) && nav.languages.length > 0 ? nav.languages[0] : null)

  cachedSyncHardware = {
    cpuCores,
    deviceMemoryGb,
    maxTouchPoints,
    gpuRenderer: detectGpuRendererOnce(),
    userAgent: sanitizeCleanString(nav.userAgent, 350),
    deviceLanguage: sanitizeCleanString(rawLang, 32),
    timezone,
    cookiesEnabled: typeof nav.cookieEnabled === 'boolean' ? nav.cookieEnabled : null,
    referrer: getSanitizedReferrer(),
  }

  return cachedSyncHardware
}

function readLowEntropyClientHints(): ClientHardwareHints | null {
  if (typeof navigator === 'undefined') return null
  const uad = (navigator as NavigatorWithExtras).userAgentData
  if (!uad) return null

  const brands = Array.isArray(uad.brands)
    ? uad.brands
        .filter((b) => b && typeof b.brand === 'string')
        .slice(0, 8)
        .map((b) => ({
          brand: String(b.brand).slice(0, 60),
          version: String(b.version || '').slice(0, 24),
        }))
    : null

  return {
    platform: sanitizeCleanString(uad.platform, 48),
    mobile: typeof uad.mobile === 'boolean' ? uad.mobile : null,
    fullVersionList: brands && brands.length > 0 ? brands : null,
  }
}

function loadHighEntropyClientHintsOnce(): Promise<ClientHardwareHints | null> {
  if (cachedClientHints) return Promise.resolve(cachedClientHints)
  if (clientHintsPromise) return clientHintsPromise

  if (typeof navigator === 'undefined') return Promise.resolve(null)
  const uad = (navigator as NavigatorWithExtras).userAgentData
  if (!uad) return Promise.resolve(null)

  const lowEntropy = readLowEntropyClientHints()
  if (typeof uad.getHighEntropyValues !== 'function') {
    cachedClientHints = lowEntropy
    return Promise.resolve(cachedClientHints)
  }

  clientHintsPromise = uad
    .getHighEntropyValues([
      'model',
      'platform',
      'platformVersion',
      'architecture',
      'bitness',
      'fullVersionList',
      'formFactors',
    ])
    .then((hints) => {
      const fullList =
        Array.isArray(hints?.fullVersionList) && hints.fullVersionList.length > 0
          ? hints.fullVersionList
              .filter((b) => b && typeof b.brand === 'string')
              .slice(0, 8)
              .map((b) => ({
                brand: String(b.brand).slice(0, 60),
                version: String(b.version || '').slice(0, 24),
              }))
          : lowEntropy?.fullVersionList || null

      const formFactors =
        Array.isArray(hints?.formFactors) && hints.formFactors.length > 0
          ? hints.formFactors
              .map((f) => sanitizeCleanString(f, 32))
              .filter((f): f is string => Boolean(f))
              .slice(0, 5)
          : null

      cachedClientHints = {
        model: sanitizeCleanString(hints?.model, 80),
        platform: sanitizeCleanString(hints?.platform, 48) || lowEntropy?.platform || null,
        platformVersion: sanitizeCleanString(hints?.platformVersion, 32),
        architecture: sanitizeCleanString(hints?.architecture, 24),
        bitness: sanitizeCleanString(hints?.bitness, 12),
        mobile:
          typeof uad.mobile === 'boolean'
            ? uad.mobile
            : typeof hints?.mobile === 'boolean'
              ? hints.mobile
              : lowEntropy?.mobile ?? null,
        fullVersionList: fullList,
        formFactors: formFactors && formFactors.length > 0 ? formFactors : null,
      }
      return cachedClientHints
    })
    .catch(() => {
      cachedClientHints = lowEntropy
      return cachedClientHints
    })

  return clientHintsPromise
}

async function getClientHintsWithTimeout(timeoutMs: number): Promise<ClientHardwareHints | null> {
  if (cachedClientHints) return cachedClientHints
  const lowEntropy = readLowEntropyClientHints()
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const result = await Promise.race<ClientHardwareHints | null>([
      loadHighEntropyClientHintsOnce(),
      new Promise<ClientHardwareHints | null>((resolve) => {
        timer = setTimeout(() => resolve(lowEntropy), timeoutMs)
      }),
    ])
    return result || lowEntropy
  } catch {
    return lowEntropy
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function readBatterySnapshot(timeoutMs = 300): Promise<BatterySnapshot> {
  if (typeof navigator === 'undefined') return cachedBattery
  const nav = navigator as NavigatorWithExtras
  if (typeof nav.getBattery !== 'function') return cachedBattery

  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const bat = await Promise.race<BatteryManagerLike | null>([
      nav.getBattery().catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
      }),
    ])
    if (bat && typeof bat.level === 'number' && Number.isFinite(bat.level)) {
      const clampedLevel = Math.max(0, Math.min(1, bat.level))
      cachedBattery = {
        batteryPct: Math.round(clampedLevel * 100),
        batteryCharging: typeof bat.charging === 'boolean' ? bat.charging : null,
      }
    }
  } catch {
    // Battery API unavailable or blocked
  } finally {
    if (timer) clearTimeout(timer)
  }

  return cachedBattery
}

function readDynamicDisplayAndEnv() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      screenResolution: null as string | null,
      viewportSize: null as string | null,
      pixelRatio: null as number | null,
      orientation: null as 'portrait' | 'landscape' | null,
      colorDepth: null as number | null,
      colorScheme: null as 'dark' | 'light' | null,
      appLanguage: null as 'es' | 'en' | null,
      isFullscreen: false,
      isPwaStandalone: false,
      isOnline: null as boolean | null,
      networkType: null as string | null,
      networkDownlinkMbps: null as number | null,
      networkRttMs: null as number | null,
    }
  }

  const nav = navigator as NavigatorWithExtras
  const doc = document as DocumentWithFullscreen

  const sw = window.screen?.width
  const sh = window.screen?.height
  const screenResolution =
    typeof sw === 'number' && typeof sh === 'number' && sw > 0 && sh > 0
      ? `${Math.round(sw)}x${Math.round(sh)}`
      : null

  const vw = window.innerWidth
  const vh = window.innerHeight
  const viewportSize =
    typeof vw === 'number' && typeof vh === 'number' && vw > 0 && vh > 0
      ? `${Math.round(vw)}x${Math.round(vh)}`
      : null

  const pixelRatio =
    typeof window.devicePixelRatio === 'number' && Number.isFinite(window.devicePixelRatio)
      ? Math.round(window.devicePixelRatio * 100) / 100
      : null

  let orientation: 'portrait' | 'landscape' | null = null
  try {
    const rawOrientation = window.screen?.orientation?.type || ''
    if (rawOrientation.startsWith('portrait')) {
      orientation = 'portrait'
    } else if (rawOrientation.startsWith('landscape')) {
      orientation = 'landscape'
    } else if (vw > 0 && vh > 0) {
      orientation = vh > vw ? 'portrait' : 'landscape'
    }
  } catch {
    orientation = null
  }

  const colorDepth =
    typeof window.screen?.colorDepth === 'number' && Number.isFinite(window.screen.colorDepth)
      ? Math.round(window.screen.colorDepth)
      : null

  let colorScheme: 'dark' | 'light' | null = null
  try {
    if (typeof window.matchMedia === 'function') {
      colorScheme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    }
  } catch {
    colorScheme = null
  }

  let appLanguage: 'es' | 'en' | null = null
  try {
    const rawLang = window.localStorage.getItem('teg_language')
    if (rawLang === 'es' || rawLang === 'en') {
      appLanguage = rawLang
    }
  } catch {
    appLanguage = null
  }

  const isFullscreen = Boolean(
    doc.fullscreenElement ||
      doc.webkitFullscreenElement ||
      doc.mozFullScreenElement ||
      doc.msFullscreenElement
  )

  let isPwaStandalone = false
  try {
    isPwaStandalone = Boolean(
      window.matchMedia?.('(display-mode: standalone)')?.matches || nav.standalone === true
    )
  } catch {
    isPwaStandalone = false
  }

  const isOnline = typeof nav.onLine === 'boolean' ? nav.onLine : null

  const conn = nav.connection || nav.mozConnection || nav.webkitConnection || null
  let networkType: string | null = null
  let networkDownlinkMbps: number | null = null
  let networkRttMs: number | null = null
  if (conn) {
    const connType = sanitizeCleanString(conn.type, 16)
    const effType = sanitizeCleanString(conn.effectiveType, 16)
    if (connType && connType.toLowerCase() !== 'unknown' && effType && connType !== effType) {
      networkType = sanitizeCleanString(`${connType} (${effType})`, 32)
    } else {
      networkType = effType || (connType && connType.toLowerCase() !== 'unknown' ? connType : null)
    }
    if (typeof conn.downlink === 'number' && Number.isFinite(conn.downlink) && conn.downlink >= 0) {
      networkDownlinkMbps = Math.round(conn.downlink * 100) / 100
    }
    if (typeof conn.rtt === 'number' && Number.isFinite(conn.rtt) && conn.rtt >= 0) {
      networkRttMs = Math.round(conn.rtt)
    }
  }

  return {
    screenResolution,
    viewportSize,
    pixelRatio,
    orientation,
    colorDepth,
    colorScheme,
    appLanguage,
    isFullscreen,
    isPwaStandalone,
    isOnline,
    networkType,
    networkDownlinkMbps,
    networkRttMs,
  }
}

function cleanStoreCandidate(raw: unknown): string | number | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null
  }
  const s = sanitizeCleanString(raw, 64)
  if (!s) return null
  const low = s.toLowerCase()
  if (low === 'all' || low === 'null' || low === 'undefined' || low === 'none') return null
  return s
}

function inferStoreHint(pathname: string): string | number | null {
  if (typeof window === 'undefined') return null
  try {
    // 1. Explicit URL query params (?store=, ?storeId=, ?store_id=)
    const params = new URLSearchParams(window.location.search)
    const fromUrl = cleanStoreCandidate(
      params.get('store') || params.get('storeId') || params.get('store_id')
    )
    if (fromUrl !== null) return fromUrl

    // 2. Short TV route: /t/<screen>/<store>
    const tvMatch = pathname.match(/^\/t\/[^/]+\/([^/?#]+)/i)
    if (tvMatch?.[1]) {
      let decoded = tvMatch[1]
      try {
        decoded = decodeURIComponent(tvMatch[1])
      } catch {
        // use raw segment
      }
      const fromTvRoute = cleanStoreCandidate(decoded)
      if (fromTvRoute !== null) return fromTvRoute
    }

    // 3. Surface-specific localStorage keys
    const lowerPath = pathname.toLowerCase()
    if (lowerPath === '/inventory/preparador' || lowerPath.startsWith('/inventory/preparador/')) {
      const fromPrep = cleanStoreCandidate(window.localStorage.getItem('teg_preparador_store'))
      if (fromPrep !== null) return fromPrep
    }
    if (
      lowerPath === '/tablet' ||
      lowerPath.startsWith('/tablet/') ||
      lowerPath === '/admin/blindaje-delivery/empaque' ||
      lowerPath.startsWith('/admin/blindaje-delivery/empaque/')
    ) {
      const fromDelivery = cleanStoreCandidate(
        window.localStorage.getItem('blindaje_delivery_store_id')
      )
      if (fromDelivery !== null) return fromDelivery
    }

    // 4. Authenticated user snapshot in localStorage (teg_user)
    const rawUser = window.localStorage.getItem('teg_user')
    if (rawUser) {
      try {
        const parsed = JSON.parse(rawUser)
        const directUserStore = cleanStoreCandidate(
          parsed?.store_id ?? parsed?.storeId ?? parsed?.store_code ?? parsed?.store_name
        )
        if (directUserStore !== null) return directUserStore
        if (Array.isArray(parsed?.store_scope) && parsed.store_scope.length === 1) {
          const singleScope = cleanStoreCandidate(parsed.store_scope[0])
          if (singleScope !== null) return singleScope
        }
        if (Array.isArray(parsed?.store_ids) && parsed.store_ids.length === 1) {
          const singleEmpStore = cleanStoreCandidate(parsed.store_ids[0])
          if (singleEmpStore !== null) return singleEmpStore
        }
      } catch {
        // Ignore malformed teg_user JSON
      }
    }

    // 5. Fallback to stored tablet keys if present
    const fallbackPrep = cleanStoreCandidate(window.localStorage.getItem('teg_preparador_store'))
    if (fallbackPrep !== null) return fallbackPrep

    const fallbackDel = cleanStoreCandidate(
      window.localStorage.getItem('blindaje_delivery_store_id')
    )
    if (fallbackDel !== null) return fallbackDel
  } catch {
    // Ignore storage errors
  }

  return null
}

function readBestBrowserAuthTokenForTrack(): string | null {
  try {
    const valid = getValidBrowserTegToken()
    if (valid) return valid
  } catch {
    // Fallback to raw token check below
  }
  if (typeof window === 'undefined') return null
  try {
    const tabTok = window.sessionStorage.getItem('teg_tab_staff_token')?.trim()
    if (tabTok && tabTok.split('.').length === 3) return tabTok
  } catch {
    // Ignore sessionStorage errors
  }
  try {
    const rawTok = window.localStorage.getItem('teg_token')?.trim()
    if (rawTok && rawTok.split('.').length === 3) return rawTok
  } catch {
    // Ignore localStorage errors
  }
  return null
}

function hasAnyBrowserAuthState(): boolean {
  if (readCurrentUserIdentityKey() !== 'guest') return true
  if (readBestBrowserAuthTokenForTrack()) return true
  if (typeof window !== 'undefined') {
    try {
      if (window.sessionStorage.getItem('teg_tab_staff_user')) return true
    } catch {
      // Ignore sessionStorage errors
    }
  }
  return false
}

function readCurrentUserIdentityKey(): string {
  if (typeof window === 'undefined') return 'guest'
  try {
    const raw = window.localStorage.getItem('teg_user')
    if (!raw) return 'guest'
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return 'guest'
    const email = String(parsed.email || '').trim().toLowerCase()
    const id = parsed.id !== undefined && parsed.id !== null ? String(parsed.id).trim() : ''
    const role = String(parsed.role || '').trim().toLowerCase()
    if (!email && !id) return 'guest'
    return `${email}|${id}|${role}`
  } catch {
    return 'guest'
  }
}

function isCaliforniaDeadHours(now = new Date()): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now)
    const hh = parseInt(parts.find((p) => p.type === 'hour')?.value || '12', 10)
    const mm = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10)
    const mins = (hh === 24 ? 0 : hh) * 60 + mm
    // 04:15 AM (255) through 06:59 AM (419) America/Los_Angeles
    return mins >= 255 && mins < 420
  } catch {
    return false
  }
}

function getHeartbeatIntervalMs(): number {
  return isCaliforniaDeadHours() ? HEARTBEAT_DEAD_HOURS_MS : HEARTBEAT_NORMAL_MS
}

function buildSyncBeaconPayload(pathname: string): DeviceClientTelemetryInput {
  const deviceUid = getOrCreateDeviceUid()
  const sessionKey = getOrCreateSessionKey()
  const hw = getSyncStaticHardwareProfile()
  const dyn = readDynamicDisplayAndEnv()
  const cleanPath = sanitizeRoutePath(pathname) || '/'

  return {
    deviceUid,
    sessionKey,
    path: cleanPath,
    storeHint: inferStoreHint(cleanPath),
    userAgent: hw.userAgent,
    clientHints: cachedClientHints || readLowEntropyClientHints(),
    screenResolution: dyn.screenResolution,
    viewportSize: dyn.viewportSize,
    pixelRatio: dyn.pixelRatio,
    orientation: dyn.orientation,
    colorDepth: dyn.colorDepth,
    colorScheme: dyn.colorScheme,
    cpuCores: hw.cpuCores,
    deviceMemoryGb: hw.deviceMemoryGb,
    maxTouchPoints: hw.maxTouchPoints,
    gpuRenderer: hw.gpuRenderer,
    batteryPct: cachedBattery.batteryPct,
    batteryCharging: cachedBattery.batteryCharging,
    networkType: dyn.networkType,
    networkDownlinkMbps: dyn.networkDownlinkMbps,
    networkRttMs: dyn.networkRttMs,
    deviceLanguage: hw.deviceLanguage,
    appLanguage: dyn.appLanguage,
    timezone: hw.timezone,
    referrer: hw.referrer,
    isFullscreen: dyn.isFullscreen,
    isPwaStandalone: dyn.isPwaStandalone,
    cookiesEnabled: hw.cookiesEnabled,
    isOnline: dyn.isOnline,
  }
}

async function buildFullTelemetryPayload(pathname: string): Promise<DeviceClientTelemetryInput> {
  const deviceUid = getOrCreateDeviceUid()
  const sessionKey = getOrCreateSessionKey()
  const hw = getSyncStaticHardwareProfile()
  const dyn = readDynamicDisplayAndEnv()
  const [clientHints, battery] = await Promise.all([
    getClientHintsWithTimeout(300),
    readBatterySnapshot(300),
  ])
  const cleanPath = sanitizeRoutePath(pathname) || '/'

  return {
    deviceUid,
    sessionKey,
    path: cleanPath,
    storeHint: inferStoreHint(cleanPath),
    userAgent: hw.userAgent,
    clientHints,
    screenResolution: dyn.screenResolution,
    viewportSize: dyn.viewportSize,
    pixelRatio: dyn.pixelRatio,
    orientation: dyn.orientation,
    colorDepth: dyn.colorDepth,
    colorScheme: dyn.colorScheme,
    cpuCores: hw.cpuCores,
    deviceMemoryGb: hw.deviceMemoryGb,
    maxTouchPoints: hw.maxTouchPoints,
    gpuRenderer: hw.gpuRenderer,
    batteryPct: battery.batteryPct,
    batteryCharging: battery.batteryCharging,
    networkType: dyn.networkType,
    networkDownlinkMbps: dyn.networkDownlinkMbps,
    networkRttMs: dyn.networkRttMs,
    deviceLanguage: hw.deviceLanguage,
    appLanguage: dyn.appLanguage,
    timezone: hw.timezone,
    referrer: hw.referrer,
    isFullscreen: dyn.isFullscreen,
    isPwaStandalone: dyn.isPwaStandalone,
    cookiesEnabled: hw.cookiesEnabled,
    isOnline: dyn.isOnline,
  }
}

/**
 * Helper ligero con timeout máximo de 300ms para adjuntar `deviceContext` en `POST /api/login`
 * sin añadir latencia perceptible al inicio de sesión.
 */
export async function collectQuickLoginDeviceContext(): Promise<DeviceClientTelemetryInput> {
  if (typeof window === 'undefined') return {}

  try {
    const deviceUid = getOrCreateDeviceUid()
    const sessionKey = getOrCreateSessionKey()
    const hw = getSyncStaticHardwareProfile()
    const dyn = readDynamicDisplayAndEnv()
    const clientHints = await getClientHintsWithTimeout(QUICK_LOGIN_TIMEOUT_MS)

    return {
      deviceUid,
      sessionKey,
      screenResolution: dyn.screenResolution,
      viewportSize: dyn.viewportSize,
      pixelRatio: dyn.pixelRatio,
      orientation: dyn.orientation,
      colorDepth: dyn.colorDepth,
      colorScheme: dyn.colorScheme,
      cpuCores: hw.cpuCores,
      deviceMemoryGb: hw.deviceMemoryGb,
      maxTouchPoints: hw.maxTouchPoints,
      gpuRenderer: hw.gpuRenderer,
      deviceLanguage: hw.deviceLanguage,
      appLanguage: dyn.appLanguage,
      timezone: hw.timezone,
      isPwaStandalone: dyn.isPwaStandalone,
      isFullscreen: dyn.isFullscreen,
      clientHints,
    }
  } catch {
    return {}
  }
}

export default function DeviceTelemetryTracker() {
  const pathname = usePathname()

  const currentPathRef = useRef<string>(pathname || '/')
  const initialSentRef = useRef<boolean>(false)
  const pendingInitialRef = useRef<boolean>(false)
  const lastSentAtRef = useRef<number>(0)
  const lastSentPathRef = useRef<string | null>(null)
  const pendingPathRef = useRef<string | null>(null)
  const lastIdentityKeyRef = useRef<string>('guest')
  const lastBeaconFlushAtRef = useRef<number>(0)

  const consecutiveErrorsRef = useRef<number>(0)
  const backoffUntilRef = useRef<number>(0)

  const activeAbortRef = useRef<AbortController | null>(null)
  const initTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const routeThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const heartbeatTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const unmountedRef = useRef<boolean>(false)
  const forcedLogoutTriggeredRef = useRef<boolean>(false)
  const sendNowFnRef = useRef<((targetPath?: string) => Promise<void>) | null>(null)

  useEffect(() => {
    unmountedRef.current = false
    currentPathRef.current = pathname || '/'

    // Ensure deviceUid cookie + sessionKey exist immediately on mount (helps SSO callbacks)
    getOrCreateDeviceUid()
    getOrCreateSessionKey()
    lastIdentityKeyRef.current = readCurrentUserIdentityKey()

    const clearHeartbeatTimer = () => {
      if (heartbeatTimerRef.current) {
        clearTimeout(heartbeatTimerRef.current)
        heartbeatTimerRef.current = null
      }
    }

    const clearRouteThrottleTimer = () => {
      if (routeThrottleTimerRef.current) {
        clearTimeout(routeThrottleTimerRef.current)
        routeThrottleTimerRef.current = null
      }
    }

    const scheduleNextHeartbeat = () => {
      clearHeartbeatTimer()
      if (unmountedRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return

      const nowMs = Date.now()
      const baseInterval = getHeartbeatIntervalMs()
      const delayMs =
        backoffUntilRef.current > nowMs
          ? Math.max(30_000, backoffUntilRef.current - nowMs)
          : baseInterval

      heartbeatTimerRef.current = setTimeout(() => {
        if (unmountedRef.current) return
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
          return
        }
        void sendTelemetry(currentPathRef.current)
      }, delayMs)
    }

    const applyErrorBackoff = () => {
      consecutiveErrorsRef.current = Math.min(consecutiveErrorsRef.current + 1, 10)
      const backoffMs =
        consecutiveErrorsRef.current <= 1 ? BACKOFF_FIRST_MS : BACKOFF_MAX_MS
      backoffUntilRef.current = Date.now() + backoffMs
    }

    const performForcedClientLogout = (rawReason?: string, broadcast = true) => {
      if (forcedLogoutTriggeredRef.current) return
      forcedLogoutTriggeredRef.current = true
      clearHeartbeatTimer()
      clearRouteThrottleTimer()
      if (activeAbortRef.current) {
        activeAbortRef.current.abort()
        activeAbortRef.current = null
      }
      const safeReason = rawReason === 'device_blocked' ? 'device_blocked' : 'session_revoked'
      clearClientAuthSession({ reason: safeReason, broadcast })
      window.location.replace(`/login?reason=${encodeURIComponent(safeReason)}`)
    }

    const sendTelemetry = async (targetPath?: string) => {
      if (unmountedRef.current || forcedLogoutTriggeredRef.current) return
      const nowMs = Date.now()
      if (backoffUntilRef.current > nowMs) {
        scheduleNextHeartbeat()
        return
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        scheduleNextHeartbeat()
        return
      }

      const pathToSend = sanitizeRoutePath(targetPath || currentPathRef.current) || '/'

      if (activeAbortRef.current) {
        activeAbortRef.current.abort()
      }
      const controller = new AbortController()
      activeAbortRef.current = controller

      const timeoutId = setTimeout(() => {
        controller.abort()
      }, FETCH_TIMEOUT_MS)

      try {
        const payload = await buildFullTelemetryPayload(pathToSend)
        if (unmountedRef.current || controller.signal.aborted) return

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        }
        if (payload.deviceUid) {
          headers['x-teg-device-uid'] = payload.deviceUid
        }
        try {
          const token = readBestBrowserAuthTokenForTrack()
          if (token) {
            headers['Authorization'] = `Bearer ${token}`
          }
        } catch {
          // Proceed unauthenticated for public screens
        }

        const res = await fetch('/api/devices/track', {
          method: 'POST',
          headers,
          credentials: 'include',
          cache: 'no-store',
          signal: controller.signal,
          body: JSON.stringify(payload),
        })

        if (res.status === 429 || res.status >= 500) {
          applyErrorBackoff()
          return
        }

        if (res.ok) {
          let trackData: { ok?: boolean; action?: string; reason?: string } | null = null
          try {
            trackData = await res.json()
          } catch {
            trackData = null
          }

          if (
            trackData?.action === 'force_logout' &&
            !isExemptPublicTrackingPath(pathToSend) &&
            !isExemptPublicTrackingPath(currentPathRef.current)
          ) {
            performForcedClientLogout(trackData.reason || 'session_revoked')
            return
          }

          consecutiveErrorsRef.current = 0
          backoffUntilRef.current = 0
          initialSentRef.current = true
          pendingInitialRef.current = false
          lastSentAtRef.current = Date.now()
          lastSentPathRef.current = pathToSend
          if (pendingPathRef.current === pathToSend) {
            pendingPathRef.current = null
          }
          lastIdentityKeyRef.current = readCurrentUserIdentityKey()
        }
      } catch (err: unknown) {
        const isAbort =
          err instanceof DOMException
            ? err.name === 'AbortError'
            : typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError'
        if (!isAbort && !unmountedRef.current) {
          applyErrorBackoff()
        }
      } finally {
        clearTimeout(timeoutId)
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null
          if (!forcedLogoutTriggeredRef.current) {
            scheduleNextHeartbeat()
          }
        }
      }
    }

    sendNowFnRef.current = sendTelemetry

    const flushPendingWithBeacon = () => {
      const pendingPath = pendingPathRef.current
      if (!pendingPath || pendingPath === lastSentPathRef.current) return
      const nowMs = Date.now()
      if (backoffUntilRef.current > nowMs) return
      if (nowMs - lastBeaconFlushAtRef.current < BEACON_DEDUP_MS) return
      if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return
      if (navigator.onLine === false) return

      try {
        clearRouteThrottleTimer()
        const payload = buildSyncBeaconPayload(pendingPath)
        const blob = new Blob([JSON.stringify(payload)], { type: 'text/plain' })
        const queued = navigator.sendBeacon('/api/devices/track', blob)
        if (queued) {
          lastBeaconFlushAtRef.current = nowMs
          lastSentAtRef.current = nowMs
          lastSentPathRef.current = pendingPath
          pendingPathRef.current = null
        }
      } catch {
        // Ignore beacon serialization/transport errors
      }
    }

    const handleVisibilityChange = () => {
      if (unmountedRef.current) return
      if (document.visibilityState === 'hidden') {
        clearHeartbeatTimer()
        flushPendingWithBeacon()
        return
      }

      // Tab became visible again
      if (pendingInitialRef.current && !initialSentRef.current) {
        pendingInitialRef.current = false
        void sendTelemetry(currentPathRef.current)
        return
      }

      // Initial stagger timer is still pending; let it fire cleanly
      if (!initialSentRef.current) {
        return
      }

      const nowMs = Date.now()
      const elapsed = nowMs - lastSentAtRef.current
      const intervalMs = getHeartbeatIntervalMs()
      const activePath = currentPathRef.current
      const shouldForegroundAuthRecheck =
        !isExemptPublicTrackingPath(activePath) &&
        hasAnyBrowserAuthState() &&
        elapsed >= VISIBILITY_RECHECK_MIN_MS &&
        backoffUntilRef.current <= nowMs

      if (
        (elapsed >= intervalMs && backoffUntilRef.current <= nowMs) ||
        shouldForegroundAuthRecheck
      ) {
        void sendTelemetry(activePath)
      } else {
        // Schedule remaining time until next heartbeat
        clearHeartbeatTimer()
        const remaining =
          backoffUntilRef.current > nowMs
            ? Math.max(30_000, backoffUntilRef.current - nowMs)
            : Math.max(10_000, intervalMs - elapsed)
        heartbeatTimerRef.current = setTimeout(() => {
          if (!unmountedRef.current && document.visibilityState === 'visible') {
            void sendTelemetry(currentPathRef.current)
          }
        }, remaining)
      }
    }

    const handlePageHide = () => {
      clearHeartbeatTimer()
      flushPendingWithBeacon()
    }

    const handleStorage = (event: StorageEvent) => {
      if (unmountedRef.current) return

      // Sincronización multi-pestaña inmediata ante force logout o bloqueo disparado desde otra pestaña
      if (event.key === FORCED_LOGOUT_STORAGE_EVENT_KEY && event.newValue) {
        if (!isExemptPublicTrackingPath(currentPathRef.current)) {
          try {
            const parsed = JSON.parse(event.newValue) as { reason?: string }
            if (parsed?.reason === 'device_blocked' || parsed?.reason === 'session_revoked') {
              performForcedClientLogout(parsed.reason, false)
              return
            }
          } catch {
            // Ignore malformed storage payload
          }
        }
        return
      }

      if (event.key !== 'teg_user' && event.key !== 'teg_token' && event.key !== null) return

      const nextIdentity = readCurrentUserIdentityKey()
      if (nextIdentity === lastIdentityKeyRef.current) return
      lastIdentityKeyRef.current = nextIdentity

      if (
        initialSentRef.current &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        backoffUntilRef.current <= Date.now()
      ) {
        clearRouteThrottleTimer()
        void sendTelemetry(currentPathRef.current)
      }
    }

    // Initial beacon staggered 1800ms after mount
    initTimerRef.current = setTimeout(() => {
      if (unmountedRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        pendingInitialRef.current = true
        return
      }
      void sendTelemetry(currentPathRef.current)
    }, INITIAL_STAGGER_MS)

    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('pagehide', handlePageHide)
    window.addEventListener('storage', handleStorage)

    return () => {
      unmountedRef.current = true
      sendNowFnRef.current = null
      if (initTimerRef.current) {
        clearTimeout(initTimerRef.current)
        initTimerRef.current = null
      }
      clearRouteThrottleTimer()
      clearHeartbeatTimer()
      if (activeAbortRef.current) {
        activeAbortRef.current.abort()
        activeAbortRef.current = null
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('pagehide', handlePageHide)
      window.removeEventListener('storage', handleStorage)
    }
    // Mount once for the entire app lifecycle; pathname changes are handled below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Handle SPA route transitions (throttled <= 1 req / 45s) & same-tab teg_user identity changes
  useEffect(() => {
    const nextPath = sanitizeRoutePath(pathname || '/') || '/'
    currentPathRef.current = nextPath

    // Wait for staggered initial beacon if it hasn't fired yet
    if (!initialSentRef.current) {
      return
    }

    const nowMs = Date.now()
    const sendNow = sendNowFnRef.current
    if (!sendNow || backoffUntilRef.current > nowMs) {
      if (nextPath !== lastSentPathRef.current) {
        pendingPathRef.current = nextPath
      }
      return
    }

    // 1. Check if teg_user identity changed (e.g. right after login/logout in same tab)
    const nextIdentity = readCurrentUserIdentityKey()
    if (nextIdentity !== lastIdentityKeyRef.current) {
      lastIdentityKeyRef.current = nextIdentity
      if (routeThrottleTimerRef.current) {
        clearTimeout(routeThrottleTimerRef.current)
        routeThrottleTimerRef.current = null
      }
      pendingPathRef.current = null
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void sendNow(nextPath)
      }
      return
    }

    // 2. Route change throttled to at most once every 45s
    if (nextPath === lastSentPathRef.current) {
      pendingPathRef.current = null
      return
    }

    const elapsed = nowMs - lastSentAtRef.current
    if (elapsed >= ROUTE_THROTTLE_MS) {
      if (routeThrottleTimerRef.current) {
        clearTimeout(routeThrottleTimerRef.current)
        routeThrottleTimerRef.current = null
      }
      pendingPathRef.current = null
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void sendNow(nextPath)
      } else {
        pendingPathRef.current = nextPath
      }
    } else {
      pendingPathRef.current = nextPath
      if (!routeThrottleTimerRef.current) {
        const waitMs = Math.max(500, ROUTE_THROTTLE_MS - elapsed)
        routeThrottleTimerRef.current = setTimeout(() => {
          routeThrottleTimerRef.current = null
          if (unmountedRef.current) return
          const flushPath = pendingPathRef.current
          if (
            flushPath &&
            flushPath !== lastSentPathRef.current &&
            typeof document !== 'undefined' &&
            document.visibilityState === 'visible' &&
            sendNowFnRef.current
          ) {
            void sendNowFnRef.current(flushPath)
          }
        }, waitMs)
      }
    }
  }, [pathname])

  return null
}
