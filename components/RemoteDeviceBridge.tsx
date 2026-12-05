/**
 * @module components/RemoteDeviceBridge
 * @description Bridge remoto ligero del lado del cliente para tabletas Android de sucursal
 *              (`/inventory/preparador`, `/tablet/blindaje-delivery`, `/admin/blindaje-delivery/empaque`,
 *              `/gavilan-pos/terminal`, `/gavilan-pos/kds`, `/gavilan-pos/cfd` y `/gavilan-pos/kiosk`).
 *              Auto-registra la tableta en `/admin/control-remoto`, reporta telemetría (batería, resolución,
 *              fullscreen, ruta activa) cada 45s y ejecuta comandos seguros enviados por Admin sin ir a la tienda.
 *
 * @businessRules
 * - Permanece 100% inactivo (`null`, cero peticiones de red) fuera de las rutas de tableta de sucursal.
 * - Pausa polling cuando la pestaña no está visible (`document.visibilityState !== 'visible'`).
 * - Solo ejecuta comandos de la lista blanca segura (`reload_page`, `clear_cache_reload`, `navigate_url`
 *   con rutas internas válidas, `show_banner`, `test_sound`, `request_fullscreen`).
 * - Envía ACK antes de recargar o navegar para confirmar en `/admin/control-remoto` que el equipo obedeció.
 *
 * @dataFlow
 * - `ClientLayout` -> `RemoteDeviceBridge` -> POST `/api/remote-control/web-bridge` (cada 45s) -> ACK.
 */

'use client'

import React, { useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { BellRing, X } from 'lucide-react'
import { getRemoteBroadcastTopic, isSafeInternalRoute, normalizeRemoteStoreCode } from '@/lib/remote-control'
import { purgeTabletStaleCaches } from '@/lib/tablet-cache-cleaner'
import { getSupabaseClient, getValidBrowserTegToken } from '@/lib/supabase'

const BRIDGE_POLL_SUBSCRIBED_MS = 180_000 // 3 min cuando Realtime Broadcast está SUBSCRIBED (<500 ms en comandos)
const BRIDGE_POLL_FALLBACK_MS = 90_000    // 90 s si Realtime aún no está suscrito
const BRIDGE_POLL_DEAD_HOURS_MS = 300_000 // 5 min en madrugada 04:15–06:59 AM PT
const BRIDGE_AUTH_BACKOFF_MS = 600_000    // 10 min backoff ante 401/403 (sesión expirada)

function getAdaptiveBridgePollMs(isRealtimeSubscribed: boolean): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date())
    const hh = parseInt(parts.find((p) => p.type === 'hour')?.value || '12', 10)
    const mm = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10)
    const mins = (hh === 24 ? 0 : hh) * 60 + mm
    if (mins >= 255 && mins < 420) return BRIDGE_POLL_DEAD_HOURS_MS
  } catch {
    // ignore Intl errors
  }
  return isRealtimeSubscribed ? BRIDGE_POLL_SUBSCRIBED_MS : BRIDGE_POLL_FALLBACK_MS
}

interface RemoteBannerState {
  message: string
  expiresAtMs: number | null
}

type TabletBridgeRole =
  | 'prep_tablet'
  | 'delivery_tablet'
  | 'pos_terminal'
  | 'kds_display'
  | 'cfd_display'
  | 'self_kiosk'

function detectTabletRole(pathname: string | null): TabletBridgeRole | null {
  if (!pathname) return null
  if (pathname === '/gavilan-pos/terminal' || pathname.startsWith('/gavilan-pos/terminal/')) {
    return 'pos_terminal'
  }
  if (pathname === '/gavilan-pos/kds' || pathname.startsWith('/gavilan-pos/kds/')) {
    return 'kds_display'
  }
  if (pathname === '/gavilan-pos/cfd' || pathname.startsWith('/gavilan-pos/cfd/')) {
    return 'cfd_display'
  }
  if (pathname === '/gavilan-pos/kiosk' || pathname.startsWith('/gavilan-pos/kiosk/')) {
    return 'self_kiosk'
  }
  if (pathname === '/inventory/preparador' || pathname.startsWith('/inventory/preparador/')) {
    return 'prep_tablet'
  }
  if (
    pathname === '/tablet/blindaje-delivery' ||
    pathname.startsWith('/tablet/blindaje-delivery/') ||
    pathname === '/admin/blindaje-delivery/empaque' ||
    pathname.startsWith('/admin/blindaje-delivery/empaque/')
  ) {
    return 'delivery_tablet'
  }
  return null
}

function resolveCurrentTabletStoreCode(role: TabletBridgeRole): string | null {
  if (typeof window === 'undefined') return null
  try {
    const params = new URLSearchParams(window.location.search)
    const fromUrl = params.get('store') || params.get('storeId') || params.get('store_id') || params.get('storeNumber')
    if (fromUrl) {
      const norm = normalizeRemoteStoreCode(fromUrl)
      if (norm) return norm
    }

    if (role === 'pos_terminal' || role === 'cfd_display') {
      const posCfgRaw = localStorage.getItem('gavilan_pos_terminal_config_v1')
      if (posCfgRaw) {
        const parsed = JSON.parse(posCfgRaw)
        const normPos = normalizeRemoteStoreCode(parsed?.storeNumber)
        if (normPos) return normPos
      }
    } else if (role === 'self_kiosk') {
      const kioskStoreRaw = localStorage.getItem('gavilan_pos_kiosk_store_v1')
      const normKiosk = normalizeRemoteStoreCode(kioskStoreRaw)
      if (normKiosk) return normKiosk
    } else if (role === 'kds_display') {
      const kdsCfgRaw = localStorage.getItem('gavilan_pos_kds_config_v1')
      if (kdsCfgRaw) {
        const parsed = JSON.parse(kdsCfgRaw)
        const normKds = normalizeRemoteStoreCode(parsed?.storeNumber)
        if (normKds) return normKds
      }
    } else if (role === 'prep_tablet') {
      const prepSaved = localStorage.getItem('teg_preparador_store')
      const normPrep = normalizeRemoteStoreCode(prepSaved)
      if (normPrep) return normPrep
    } else {
      const delSaved = localStorage.getItem('blindaje_delivery_store_id')
      const normDel = normalizeRemoteStoreCode(delSaved)
      if (normDel) return normDel
    }

    const rawUser = localStorage.getItem('teg_user')
    if (rawUser) {
      const parsed = JSON.parse(rawUser)
      const normUser = normalizeRemoteStoreCode(
        parsed?.store_id ??
          parsed?.storeId ??
          parsed?.store_code ??
          parsed?.store_name ??
          (Array.isArray(parsed?.store_ids) ? parsed.store_ids[0] : null)
      )
      if (normUser) return normUser
    }
  } catch {
    // ignore storage errors
  }
  return null
}

function resolveCurrentTabletStationId(role: TabletBridgeRole): string | null {
  if (typeof window === 'undefined') return null
  if (role !== 'pos_terminal' && role !== 'kds_display' && role !== 'cfd_display' && role !== 'self_kiosk') return null
  const sanitize = (raw: unknown): string | null => {
    const clean = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)
    return clean || null
  }
  try {
    const params = new URLSearchParams(window.location.search)
    const fromUrl = sanitize(
      params.get('station') || params.get('terminal') || params.get('kds_station') || params.get('stationId')
    )
    if (fromUrl) return fromUrl

    if (role === 'pos_terminal' || role === 'cfd_display') {
      const raw = localStorage.getItem('gavilan_pos_terminal_config_v1')
      if (raw) {
        const parsed = JSON.parse(raw)
        const s = sanitize(parsed?.terminalId)
        if (s) return s
      }
    } else if (role === 'kds_display') {
      const raw = localStorage.getItem('gavilan_pos_kds_config_v1')
      if (raw) {
        const parsed = JSON.parse(raw)
        const s = sanitize(parsed?.station)
        if (s) return s
      }
    }

    const nativeBridge = (window as any)?.GavilanHardware
    if (nativeBridge && typeof nativeBridge.getDeviceInfo === 'function') {
      const info = JSON.parse(nativeBridge.getDeviceInfo())
      const s = sanitize(role === 'kds_display' ? info?.kdsStation : info?.stationId)
      if (s) return s
    }
  } catch {
    // ignore storage/bridge errors
  }
  return null
}

async function collectClientTelemetry(pathname: string): Promise<Record<string, any>> {
  let batteryPct: number | null = null
  let isCharging: boolean | null = null
  let clientHintsModel: string | null = null
  let clientHintsPlatform: string | null = null
  let clientHintsPlatformVersion: string | null = null
  const nav = typeof navigator !== 'undefined' ? (navigator as any) : null
  try {
    if (typeof nav?.getBattery === 'function') {
      const bat = await nav.getBattery()
      if (bat && typeof bat.level === 'number') {
        batteryPct = Math.round(bat.level * 100)
        isCharging = Boolean(bat.charging)
      }
    }
  } catch {
    // Battery API not supported
  }
  try {
    if (typeof nav?.userAgentData?.getHighEntropyValues === 'function') {
      const hints = await nav.userAgentData.getHighEntropyValues([
        'model',
        'platform',
        'platformVersion',
      ])
      if (hints?.model && typeof hints.model === 'string') {
        clientHintsModel = hints.model.trim().slice(0, 80) || null
      }
      if (hints?.platform && typeof hints.platform === 'string') {
        clientHintsPlatform = hints.platform.trim().slice(0, 60) || null
      }
      if (hints?.platformVersion && typeof hints.platformVersion === 'string') {
        clientHintsPlatformVersion = hints.platformVersion.trim().slice(0, 40) || null
      }
    }
  } catch {
    // UA Client Hints API not supported
  }

  try {
    const nativeBridge = (window as any)?.GavilanHardware
    if (nativeBridge && typeof nativeBridge.getDeviceInfo === 'function') {
      const info = JSON.parse(nativeBridge.getDeviceInfo())
      if (info?.model && typeof info.model === 'string') {
        clientHintsModel = info.model.trim().slice(0, 80)
      }
      if (!clientHintsPlatform) clientHintsPlatform = 'Android'
      if (info?.androidRelease) {
        clientHintsPlatformVersion = String(info.androidRelease).trim().slice(0, 40)
      }
    }
  } catch {
    // Native Android bridge not present
  }

  return {
    route: pathname,
    batteryPct,
    isCharging,
    isFullscreen: Boolean(
      document.fullscreenElement ||
        (document as any).webkitFullscreenElement ||
        (document as any).mozFullScreenElement
    ),
    screenResolution: `${window.screen?.width || window.innerWidth}x${window.screen?.height || window.innerHeight}`,
    userAgent: navigator.userAgent?.slice(0, 220) || null,
    clientHintsModel,
    clientHintsPlatform,
    clientHintsPlatformVersion,
  }
}

function playVerificationChime(): void {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    const playTone = (freq: number, startSec: number, durSec: number) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(freq, ctx.currentTime + startSec)
      gain.gain.setValueAtTime(0.001, ctx.currentTime + startSec)
      gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + startSec + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startSec + durSec)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(ctx.currentTime + startSec)
      osc.stop(ctx.currentTime + startSec + durSec + 0.02)
    }
    playTone(880, 0, 0.22)
    playTone(1174.66, 0.22, 0.3)
    setTimeout(() => {
      try {
        ctx.close()
      } catch {}
    }, 900)
  } catch {
    // autoplay locked
  }
}

export default function RemoteDeviceBridge() {
  const pathname = usePathname()
  const role = detectTabletRole(pathname)
  const [banner, setBanner] = useState<RemoteBannerState | null>(null)
  const inFlightRef = useRef(false)
  const executedIdsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    if (!banner?.expiresAtMs) return
    const msLeft = banner.expiresAtMs - Date.now()
    if (msLeft <= 0) {
      setBanner(null)
      return
    }
    const timer = setTimeout(() => setBanner(null), msLeft)
    return () => clearTimeout(timer)
  }, [banner])

  useEffect(() => {
    if (!role || !pathname) return
    let cancelled = false
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    let activeAbort: AbortController | null = null
    let realtimeSubscribed = false
    let authBlockedUntil = 0
    let blockedTokenSnapshot: string | null = null
    let subscribedTopic: string | null = null
    let realtimeCleanup: (() => void) | null = null

    const buildHeaders = (): Record<string, string> => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      try {
        const tok = getValidBrowserTegToken()
        if (tok) {
          headers['Authorization'] = `Bearer ${tok}`
        }
      } catch {}
      return headers
    }

    const scheduleNextPoll = () => {
      if (cancelled) return
      if (pollTimer) clearTimeout(pollTimer)
      const nowMs = Date.now()
      const delayMs =
        authBlockedUntil > nowMs
          ? Math.max(30_000, authBlockedUntil - nowMs)
          : getAdaptiveBridgePollMs(realtimeSubscribed)
      pollTimer = setTimeout(() => {
        void runSync(false)
      }, delayMs)
    }

    const ensureRealtimeChannel = (storeCode: string) => {
      const topic = getRemoteBroadcastTopic(storeCode, role)
      if (subscribedTopic === topic) return
      if (realtimeCleanup) {
        realtimeCleanup()
        realtimeCleanup = null
      }
      subscribedTopic = topic
      void (async () => {
        try {
          const client = await getSupabaseClient()
          if (cancelled || subscribedTopic !== topic) return
          const channel = client
            .channel(topic, { config: { broadcast: { self: false } } })
            .on('broadcast', { event: 'command_queued' }, () => {
              if (!cancelled) {
                void runSync(true)
              }
            })
            .subscribe((status) => {
              if (cancelled || subscribedTopic !== topic) return
              realtimeSubscribed = status === 'SUBSCRIBED'
            })
          realtimeCleanup = () => {
            realtimeSubscribed = false
            void client.removeChannel(channel)
          }
        } catch {
          realtimeSubscribed = false
        }
      })()
    }

    const sendAck = async (
      storeCode: string,
      commandId: string,
      status: 'succeeded' | 'failed',
      output?: string,
      errorMessage?: string
    ) => {
      try {
        const stationId = resolveCurrentTabletStationId(role)
        await fetch('/api/remote-control/web-bridge', {
          method: 'POST',
          headers: buildHeaders(),
          credentials: 'include',
          keepalive: true,
          body: JSON.stringify({
            action: 'ack',
            storeCode,
            deviceRole: role,
            ...(stationId ? { stationId } : {}),
            commandId,
            status,
            output,
            errorMessage,
          }),
        })
      } catch {
        // ignore network errors on ack
      }
    }

    const executeCommand = async (storeCode: string, cmd: any) => {
      if (!cmd?.id || executedIdsRef.current.has(cmd.id)) return
      executedIdsRef.current.add(cmd.id)

      const cmdType = String(cmd.command_type || '')
      const payload = (cmd.payload && typeof cmd.payload === 'object' ? cmd.payload : {}) as Record<string, any>

      try {
        switch (cmdType) {
          case 'reload_page': {
            await sendAck(storeCode, cmd.id, 'succeeded', 'Recargando tableta remotamente...')
            window.location.reload()
            return
          }
          case 'clear_cache_reload': {
            const cleaned = await purgeTabletStaleCaches({
              clearBrowserCaches: true,
              forceTokenRefresh: true,
              force: true,
              clearSessionStorage: true,
            })
            await sendAck(
              storeCode,
              cmd.id,
              'succeeded',
              `Caché limpiada (${cleaned.removedLocalStorageKeys} llaves, ${cleaned.clearedCacheBuckets} caches). Recargando...`
            )
            window.location.reload()
            return
          }
          case 'navigate_url': {
            const target = String(payload.url || '').trim()
            if (!isSafeInternalRoute(target)) {
              await sendAck(storeCode, cmd.id, 'failed', undefined, 'Ruta interna no permitida')
              return
            }
            await sendAck(storeCode, cmd.id, 'succeeded', `Navegando hacia ${target}`)
            window.location.assign(target)
            return
          }
          case 'show_banner': {
            const msg = String(payload.message || '').trim()
            const durationSec = Number(payload.durationSec || 60)
            setBanner({
              message: msg,
              expiresAtMs: durationSec > 0 ? Date.now() + durationSec * 1000 : null,
            })
            playVerificationChime()
            await sendAck(storeCode, cmd.id, 'succeeded', 'Aviso remoto mostrado en pantalla')
            return
          }
          case 'test_sound': {
            playVerificationChime()
            await sendAck(storeCode, cmd.id, 'succeeded', 'Tono de prueba ejecutado en tableta')
            return
          }
          case 'request_fullscreen': {
            const docEl = document.documentElement as any
            const req =
              docEl.requestFullscreen ||
              docEl.webkitRequestFullscreen ||
              docEl.mozRequestFullScreen ||
              docEl.msRequestFullscreen
            if (req) {
              try {
                await req.call(docEl)
                await sendAck(storeCode, cmd.id, 'succeeded', 'Pantalla completa activada')
              } catch {
                setBanner({
                  message: 'Toca la pantalla para activar Modo Pantalla Completa (solicitado por Administración).',
                  expiresAtMs: Date.now() + 45_000,
                })
                await sendAck(
                  storeCode,
                  cmd.id,
                  'succeeded',
                  'El navegador requiere un toque para fullscreen; se mostró aviso en pantalla.'
                )
              }
            } else {
              await sendAck(storeCode, cmd.id, 'failed', undefined, 'Fullscreen API no disponible')
            }
            return
          }
          default:
            await sendAck(storeCode, cmd.id, 'failed', undefined, `Comando no soportado: ${cmdType}`)
        }
      } catch (err: any) {
        await sendAck(storeCode, cmd.id, 'failed', undefined, err?.message || 'Error ejecutando comando')
      }
    }

    const runSync = async (isWakeup = false) => {
      if (cancelled || inFlightRef.current) {
        if (!isWakeup) scheduleNextPoll()
        return
      }
      if (!isWakeup && typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        scheduleNextPoll()
        return
      }

      const storeCode = resolveCurrentTabletStoreCode(role)
      if (!storeCode) {
        scheduleNextPoll()
        return
      }

      ensureRealtimeChannel(storeCode)

      // Si el rol exige sesión autenticada y el token expiró, no desperdiciar invocaciones en Vercel hasta que renueve token
      if (role !== 'delivery_tablet') {
        const currentTok = (() => {
          try {
            return localStorage.getItem('teg_token')
          } catch {
            return null
          }
        })()
        if (authBlockedUntil > Date.now() && currentTok === blockedTokenSnapshot) {
          scheduleNextPoll()
          return
        }
        if (currentTok !== blockedTokenSnapshot) {
          authBlockedUntil = 0
          blockedTokenSnapshot = null
        }
        if (!getValidBrowserTegToken()) {
          scheduleNextPoll()
          return
        }
      }

      if (activeAbort) activeAbort.abort()
      const controller = new AbortController()
      activeAbort = controller

      inFlightRef.current = true
      try {
        const telemetry = await collectClientTelemetry(pathname)
        const stationId = resolveCurrentTabletStationId(role)
        const res = await fetch('/api/remote-control/web-bridge', {
          method: 'POST',
          headers: buildHeaders(),
          credentials: 'include',
          cache: 'no-store',
          signal: controller.signal,
          body: JSON.stringify({
            action: 'sync',
            storeCode,
            deviceRole: role,
            ...(stationId ? { stationId } : {}),
            telemetry,
          }),
        })
        if (res.status === 401 || res.status === 403) {
          authBlockedUntil = Date.now() + BRIDGE_AUTH_BACKOFF_MS
          try {
            blockedTokenSnapshot = localStorage.getItem('teg_token')
          } catch {
            blockedTokenSnapshot = null
          }
          return
        }
        if (!res.ok) return
        authBlockedUntil = 0
        blockedTokenSnapshot = null
        const data = await res.json().catch(() => null)
        if (data?.success && Array.isArray(data.commands)) {
          for (const cmd of data.commands) {
            await executeCommand(storeCode, cmd)
          }
        }
      } catch {
        // silent offline resilience / AbortError
      } finally {
        if (activeAbort === controller) {
          activeAbort = null
        }
        inFlightRef.current = false
        scheduleNextPoll()
      }
    }

    // Sincronización inicial tras 4s para permitir que la vista cargue su storeCode
    const initTimer = setTimeout(() => {
      void runSync(false)
    }, 4000)
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void runSync(false)
      }
    }
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      cancelled = true
      clearTimeout(initTimer)
      if (pollTimer) clearTimeout(pollTimer)
      if (activeAbort) activeAbort.abort()
      if (realtimeCleanup) realtimeCleanup()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [role, pathname])

  if (!role || !banner) return null

  return (
    <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[99999] max-w-[92vw] sm:max-w-xl animate-in fade-in slide-in-from-top-4 duration-300">
      <div className="flex items-center gap-3 px-4 py-3 rounded-2xl bg-indigo-600 text-white shadow-2xl border border-indigo-400/40">
        <BellRing className="w-5 h-5 shrink-0 animate-bounce" />
        <p className="text-sm font-bold leading-snug break-words">{banner.message}</p>
        <button
          type="button"
          onClick={() => setBanner(null)}
          className="p-1 rounded-lg hover:bg-white/20 transition-colors shrink-0"
          aria-label="Cerrar aviso"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  )
}
