/**
 * @module components/customer-app-v2/lib/webTelemetry
 * @description Helper ligero de telemetría *fire-and-forget* para la app cliente Web/PWA
 * y el simulador V2 de Tacos Gavilan (`components/customer-app-v2/*`), enviando eventos
 * reales con `platform: 'web'` hacia `POST /api/mobile/track`.
 *
 * @businessRules
 * - **Cero Contaminación de Laboratorio / Localhost**: Bloquea automáticamente cualquier envío cuando
 *   corre en `localhost` / red local, dentro del laboratorio interno administrativo (`/app`, `/app/*`),
 *   en modos demo (`v2_demo*`) o con sesión de personal interno SM TEG (`teg_token` en `localStorage`).
 * - **Cero PII (Privacidad Estricta)**: Nunca transmite correos, teléfonos, nombres ni tokens;
 *   identifica el navegador con un `device_id` UUID v4 anónimo persistido en `localStorage`.
 * - **Cero Impacto en UX**: Timeout de `6000 ms` con `AbortController`, `keepalive: true` para
 *   sobrevivir clics en enlaces externos (`order.online`, `order.toasttab.com`, `tel:`, Google/Apple Maps)
 *   y `try/catch` que nunca propaga excepciones al usuario.
 * - **Contrato Exacto**: Tipado estrictamente contra `AppTrackPayload` de `@/lib/mobile-analytics`.
 *
 * @dataFlow
 * - `useCustomerAppV2` + tabs/modales V2 -> `webTelemetry.ts` -> `POST /api/mobile/track` -> `public.activity_logs`.
 *
 * @notes
 * - `trackWebAppOpenOnce` utiliza un guardián por módulo para evitar eventos duplicados bajo
 *   React StrictMode durante desarrollo.
 */

'use client'

import {
  VALID_APP_STORE_IDS,
  type AppLanguage,
  type AppOrderChannel,
  type AppTelemetryEvent,
  type AppTrackPayload,
} from '@/lib/mobile-analytics'

export type WebTelemetryInput = Omit<AppTrackPayload, 'platform' | 'app_version' | 'device_id'>

const WEB_TELEMETRY_ENDPOINT = '/api/mobile/track'
const WEB_TELEMETRY_TIMEOUT_MS = 6_000
const WEB_TELEMETRY_APP_VERSION = '2.1.2'
const WEB_DEVICE_ID_STORAGE_KEY = 'gavilan_web_app_device_id_v1'
const DEVICE_ID_PATTERN = /^[a-zA-Z0-9_-]{8,80}$/
const LOCAL_OR_PRIVATE_HOST_REGEX =
  /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|::1|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})$/i

let cachedWebDeviceId: string | null = null
let hasTrackedWebAppOpen = false

function isBlockedPreviewOrLocalContext(source?: string | null): boolean {
  if (typeof window === 'undefined') return true

  // 1. Nunca registrar eventos de modos demo explícitos
  if (typeof source === 'string' && source.trim().toLowerCase().startsWith('v2_demo')) {
    return true
  }

  try {
    const hostname = (window.location?.hostname || '').trim().toLowerCase()
    if (!hostname || LOCAL_OR_PRIVATE_HOST_REGEX.test(hostname) || hostname.endsWith('.local')) {
      return true
    }

    // 2. /app y /app/* son el laboratorio interno de pruebas y métricas de SM TEG
    const pathname = (window.location?.pathname || '').trim().toLowerCase()
    if (pathname === '/app' || pathname.startsWith('/app/')) {
      return true
    }

    // 3. No registrar sesiones cuando hay un token activo de staff interno SM TEG
    if (window.localStorage && window.localStorage.getItem('teg_token')) {
      return true
    }
  } catch {
    return true
  }

  return false
}

function generateAnonymousUuidV4(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16)
      crypto.getRandomValues(bytes)
      bytes[6] = (bytes[6] & 0x0f) | 0x40
      bytes[8] = (bytes[8] & 0x3f) | 0x80
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    }
  } catch {
    // Continuar con generador Math.random RFC 4122 v4
  }

  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const r = Math.floor(Math.random() * 16)
    const v = char === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function getOrCreateWebDeviceId(): string {
  if (cachedWebDeviceId) return cachedWebDeviceId

  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(WEB_DEVICE_ID_STORAGE_KEY)
      if (stored && DEVICE_ID_PATTERN.test(stored.trim())) {
        cachedWebDeviceId = stored.trim()
        return cachedWebDeviceId
      }
    }
  } catch {
    // Ignorar errores de almacenamiento en contextos restringidos
  }

  const generated = generateAnonymousUuidV4()
  cachedWebDeviceId = generated

  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(WEB_DEVICE_ID_STORAGE_KEY, generated)
    }
  } catch {
    // Ignorar errores de escritura en almacenamiento privado
  }

  return generated
}

function sanitizeStoreId(storeId: number | null | undefined): number | null {
  if (typeof storeId !== 'number' || !Number.isInteger(storeId)) return null
  return VALID_APP_STORE_IDS.has(storeId) ? storeId : null
}

function sanitizeText(raw: string | null | undefined, maxLen = 80): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw
    .replace(/[\x00-\x1F\x7F<>]/g, '')
    .trim()
    .slice(0, maxLen)
  return clean.length > 0 ? clean : null
}

function resolveCurrentWebPath(explicitPath?: string | null): string | null {
  const cleanedExplicit = sanitizeText(explicitPath, 120)
  if (cleanedExplicit) return cleanedExplicit
  try {
    if (typeof window !== 'undefined' && window.location?.pathname) {
      return sanitizeText(window.location.pathname, 120)
    }
  } catch {
    // Ignorar si window.location no está disponible
  }
  return '/app'
}

async function dispatchWebTelemetry(input: WebTelemetryInput): Promise<void> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return
  if (isBlockedPreviewOrLocalContext(input.source)) return

  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => {
    try {
      controller.abort()
    } catch {
      // Ignorar errores al abortar
    }
  }, WEB_TELEMETRY_TIMEOUT_MS)

  try {
    const language: AppLanguage = input.language === 'en' ? 'en' : 'es'
    const channel: AppOrderChannel | null =
      input.channel === 'order_online' || input.channel === 'toast_fiesta_platter'
        ? input.channel
        : null

    const payload: AppTrackPayload = {
      event: input.event as AppTelemetryEvent,
      platform: 'web',
      app_version: WEB_TELEMETRY_APP_VERSION,
      device_id: getOrCreateWebDeviceId(),
      language,
      store_id: sanitizeStoreId(input.store_id),
      channel,
      screen: sanitizeText(input.screen, 64),
      path: resolveCurrentWebPath(input.path),
      source: sanitizeText(input.source, 64),
    }

    await fetch(WEB_TELEMETRY_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      keepalive: true,
      signal: controller.signal,
    })
  } catch {
    // Telemetría estrictamente fire-and-forget
  } finally {
    window.clearTimeout(timeoutId)
  }
}

/**
 * Emite un evento real de telemetría web hacia `POST /api/mobile/track` sin bloquear la UI.
 */
export function trackWebAppEvent(input: WebTelemetryInput): void {
  try {
    void dispatchWebTelemetry(input)
  } catch {
    // Protección defensiva total
  }
}

/**
 * Registra `app_open` una sola vez por carga inicial en navegador (inmune a StrictMode).
 */
export function trackWebAppOpenOnce(
  options?: Omit<WebTelemetryInput, 'event'>
): void {
  if (isBlockedPreviewOrLocalContext(options?.source)) return
  if (hasTrackedWebAppOpen) return
  hasTrackedWebAppOpen = true
  trackWebAppEvent({
    event: 'app_open',
    ...options,
  })
}
