/**
 * @module lib/push-client
 * @description Helper del lado del navegador para registrar el Service Worker `/sw-push.js`,
 *              solicitar permiso nativo de Notificaciones Push (Android Chrome, iPhone iOS 16.4+ PWA
 *              y PC Chrome/Edge/Safari) y sincronizar la suscripción con `/api/push/subscribe`.
 *
 * @businessRules
 * - Detecta automáticamente iOS Safari abierto en pestaña normal (no instalado en pantalla de inicio),
 *   indicando exactamente al usuario los 2 toques ("Compartir -> Agregar a pantalla de inicio") que exige Apple.
 * - Reutiliza cualquier suscripción existente del mismo navegador para evitar duplicados.
 */

'use client'

import { ensureFreshTabletAuth, getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner'

export type PushTestContext = 'basecamp' | 'phone' | 'order_ready_board'

export interface BrowserPushCapabilities {
  supported: boolean
  isIos: boolean
  isStandalonePwa: boolean
  needsIosHomeScreenInstall: boolean
  permission: NotificationPermission | 'unsupported'
  subscribed: boolean
  endpoint: string | null
  serverLinked?: boolean
  /** True si el usuario autenticado ya tiene >= 1 suscripción activa en `user_push_subscriptions` (en cualquier dispositivo) */
  hasAnyActiveAccountSubscription?: boolean
  /** Número total de dispositivos activos del usuario en `user_push_subscriptions` */
  activeAccountDeviceCount?: number
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const rawData = window.atob(base64)
  const buffer = new ArrayBuffer(rawData.length)
  const outputArray = new Uint8Array(buffer)
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i)
  }
  return outputArray
}

async function fetchAccountPushSubscriptions(): Promise<{
  checked: boolean
  activeEndpoints: string[]
  activeCount: number
}> {
  try {
    await ensureFreshTabletAuth(false).catch(() => null)
    const checkRes = await fetch('/api/push/subscribe', {
      headers: getTabletNoCacheHeaders(),
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    })
    if (!checkRes.ok) {
      return { checked: false, activeEndpoints: [], activeCount: 0 }
    }
    const checkJson = await checkRes.json().catch(() => null)
    const subs = Array.isArray(checkJson?.subscriptions) ? checkJson.subscriptions : []
    const activeEndpoints: string[] = []
    for (const s of subs as Array<{ endpoint?: string; is_active?: boolean }>) {
      if (s?.is_active === false) continue
      const ep = String(s?.endpoint || '').trim()
      if (ep) activeEndpoints.push(ep)
    }
    return {
      checked: true,
      activeEndpoints,
      activeCount: activeEndpoints.length,
    }
  } catch {
    // Ante micro-corte transitorio de red, conservar estado local del navegador sin bloquear UI
    return { checked: false, activeEndpoints: [], activeCount: 0 }
  }
}

export async function getBrowserPushState(options?: {
  verifyServerSync?: boolean
}): Promise<BrowserPushCapabilities> {
  if (typeof window === 'undefined') {
    return {
      supported: false,
      isIos: false,
      isStandalonePwa: false,
      needsIosHomeScreenInstall: false,
      permission: 'unsupported',
      subscribed: false,
      endpoint: null,
    }
  }

  const ua = navigator.userAgent || ''
  const isIos =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1)
  const isStandalonePwa =
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.matchMedia?.('(display-mode: fullscreen)')?.matches ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone)

  const hasApi =
    'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

  if (!hasApi) {
    const accountSync = options?.verifyServerSync
      ? await fetchAccountPushSubscriptions()
      : { checked: false, activeEndpoints: [], activeCount: 0 }

    return {
      supported: false,
      isIos,
      isStandalonePwa,
      needsIosHomeScreenInstall: isIos && !isStandalonePwa,
      permission: 'unsupported',
      subscribed: false,
      endpoint: null,
      ...(accountSync.checked
        ? {
            serverLinked: false,
            hasAnyActiveAccountSubscription: accountSync.activeCount > 0,
            activeAccountDeviceCount: accountSync.activeCount,
          }
        : {}),
    }
  }

  let endpoint: string | null = null
  try {
    const reg =
      (await navigator.serviceWorker.getRegistration('/sw-push.js')) ||
      (await navigator.serviceWorker.getRegistration('/'))
    const sub = reg ? await reg.pushManager.getSubscription() : null
    endpoint = sub?.endpoint || null
  } catch {
    endpoint = null
  }

  let serverLinked: boolean | undefined = undefined
  let hasAnyActiveAccountSubscription: boolean | undefined = undefined
  let activeAccountDeviceCount: number | undefined = undefined

  if (options?.verifyServerSync) {
    const accountSync = await fetchAccountPushSubscriptions()
    if (accountSync.checked) {
      hasAnyActiveAccountSubscription = accountSync.activeCount > 0
      activeAccountDeviceCount = accountSync.activeCount
      serverLinked = Boolean(endpoint) && accountSync.activeEndpoints.includes(endpoint!)
    }
  }

  return {
    supported: true,
    isIos,
    isStandalonePwa,
    needsIosHomeScreenInstall: false,
    permission: Notification.permission,
    subscribed: Boolean(endpoint) && (serverLinked === undefined ? true : serverLinked),
    endpoint,
    serverLinked,
    hasAnyActiveAccountSubscription,
    activeAccountDeviceCount,
  }
}

export async function enableBrowserWebPush(): Promise<{
  ok: boolean
  endpoint?: string
  error?: string
}> {
  const state = await getBrowserPushState()
  if (state.needsIosHomeScreenInstall) {
    return {
      ok: false,
      error:
        'En iPhone/iPad primero toca el botón Compartir y elige "Agregar a pantalla de inicio", luego abre Tacos Gavilan desde ese ícono y toca Activar Push.',
    }
  }
  if (!state.supported) {
    return {
      ok: false,
      error: 'Este navegador no soporta Notificaciones Push Web.',
    }
  }

  const perm = await Notification.requestPermission()
  if (perm !== 'granted') {
    return {
      ok: false,
      error:
        'Permiso de notificaciones bloqueado. Actívalo en los ajustes del navegador para tacosgavilan.vercel.app.',
    }
  }

  await ensureFreshTabletAuth(false).catch(() => null)
  const authHeaders = getTabletNoCacheHeaders()

  const keyRes = await fetch('/api/push/subscribe', {
    headers: authHeaders,
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  })
  const keyJson = await keyRes.json().catch(() => null)
  if (!keyRes.ok || !keyJson?.publicKey) {
    return { ok: false, error: keyJson?.error || 'No se pudo obtener la llave VAPID pública.' }
  }

  const registration = await navigator.serviceWorker.register('/sw-push.js', { scope: '/' })
  await navigator.serviceWorker.ready

  let subscription = await registration.pushManager.getSubscription()
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(String(keyJson.publicKey)),
    })
  }

  const saveRes = await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ subscription: subscription.toJSON() }),
    signal: AbortSignal.timeout(10_000),
  })
  const saveJson = await saveRes.json().catch(() => null)
  if (!saveRes.ok) {
    return { ok: false, error: saveJson?.error || 'Error guardando suscripción Push.' }
  }

  return { ok: true, endpoint: subscription.endpoint }
}

export async function disableBrowserWebPush(): Promise<{ ok: boolean; error?: string }> {
  try {
    const reg = await navigator.serviceWorker.getRegistration('/sw-push.js')
    const sub = reg ? await reg.pushManager.getSubscription() : null
    const endpoint = sub?.endpoint || ''
    if (sub) {
      await sub.unsubscribe().catch(() => false)
    }
    await ensureFreshTabletAuth(false).catch(() => null)
    await fetch('/api/push/subscribe', {
      method: 'DELETE',
      headers: {
        ...getTabletNoCacheHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ endpoint }),
      signal: AbortSignal.timeout(10_000),
    })
    return { ok: true }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
}

export async function sendTestBrowserWebPush(
  context: PushTestContext = 'basecamp'
): Promise<{ ok: boolean; error?: string }> {
  try {
    await ensureFreshTabletAuth(false).catch(() => null)
    const res = await fetch('/api/push/subscribe', {
      method: 'PUT',
      headers: {
        ...getTabletNoCacheHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'test', context }),
      signal: AbortSignal.timeout(10_000),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok) {
      return { ok: false, error: json?.error || 'No se pudo enviar Push de prueba.' }
    }
    return { ok: true }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
}
