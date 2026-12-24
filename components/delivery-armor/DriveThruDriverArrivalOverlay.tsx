/**
 * @module components/delivery-armor/DriveThruDriverArrivalOverlay
 * @description Aviso animado en tiempo real en la Tableta de Delivery Armor (`/tablet/blindaje-delivery` y
 *   `/admin/blindaje-delivery/empaque`) cuando un repartidor de DoorDash, Uber Eats, Grubhub o Toast Delivery
 *   llega por el Drive-Thru (Torre 1 o Torre 2) y Kora registra su recolección (`register_driver_pickup`).
 *
 * @businessRules
 * - **Cero carga adicional a PostgreSQL (`ci_small`)**: escucha exclusivamente eventos efímeros de Supabase
 *   Realtime Broadcast en los canales ya existentes `kore-dt-live:store-{storeId}:lane-{1|2}` (`driver_pickup_arrival`
 *   inmediato + respaldo `state_snapshot` si la tableta recargó en medio del arribo + `driver_pickup_ack` para cerrar
 *   el aviso simultáneamente en todas las tabletas de la sucursal).
 * - **Cruce instantáneo en cliente contra la cola viva de Blindaje Delivery**: muestra el estatus real de cada
 *   orden (`LISTA / SELLADA`, `LISTA EN ESTANTE`, `EN COCINA`, `YA ENTREGADA` o `VERIFICAR EN VENTANA 2`) y permite
 *   abrirla en 1 toque.
 * - **Estándar visual nativo SM TEG**: tarjeta clara (`bg-white`) con acento corporativo rojo/marca de plataforma,
 *   animación fluida 100% GPU (`transform` + `opacity`) de vehículo avanzando hacia `VENTANA 2`, sonido distintivo
 *   de llegada (`E5 -> A5 -> C#6 -> E6`, respetando `isTabLeader` para cero doble timbre), expiración automática a
 *   los `3 min` (`180 s`) y compatibilidad total con modo oscuro (`dark:*`) y `prefers-reduced-motion`.
 * - **Visible incluso en pantalla de PIN bloqueada**: los empacadores jamás pierden a un repartidor esperando en
 *   Ventana 2 aunque el PIN se haya cerrado por inactividad.
 *
 * @dataFlow
 * - `KoreTabletSync` (Mini PC) / `KoreDriveThruSimulator` -> Supabase Realtime Broadcast (`kore-dt-live:store-{id}:lane-{1|2}`)
 *   -> `DriveThruDriverArrivalOverlay` -> timbre Web Audio + tarjeta animada + `onSelectOrderGuid` / `driver_pickup_ack`.
 */

'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Car, CheckCircle2, ChefHat, Clock, ExternalLink, Package, ShieldAlert, Truck, X } from 'lucide-react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { useLanguage } from '@/lib/i18n'
import {
  buildKoreLiveLaneChannelName,
  KORE_LIVE_BROADCAST_EVENT_DRIVER_ACK,
  KORE_LIVE_BROADCAST_EVENT_DRIVER_ARRIVAL,
  KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
  type KoreDriverArrivalAckPayload,
  type KoreDriverArrivalBroadcastPayload,
  type KoreLiveBroadcastSnapshot,
  type KoreLiveLaneNumber,
} from '@/lib/kore-live-broadcast'

export interface DeliveryArrivalOrderLite {
  guid: string
  ticket: string
  platform: string
  customer: string
  platformOrderKey: string
  shortOrderKey: string
  kdsStatus: 'IN_KITCHEN' | 'READY'
  isVoided?: boolean
  auditStatus?: 'pending' | 'ready' | 'released' | 'unclaimed'
}

interface DriveThruDriverArrivalOverlayProps {
  supabase: SupabaseClient | null
  storeId: number
  orders: ReadonlyArray<DeliveryArrivalOrderLite>
  audioCtxRef: React.MutableRefObject<AudioContext | null>
  isTabLeader: boolean
  packerName?: string | null
  onSelectOrderGuid?: (guid: string) => void
}

const ALERT_AUTO_EXPIRE_MS = 180_000 // 3 min

function normalizeCode(raw: string | null | undefined): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/^(?:DD|SF|CAV|GH|UBER|UE|TOAST|QR)\s*#?\s*/i, '')
    .replace(/[^A-Z0-9]/g, '')
    .trim()
}

function normalizeName(raw: string | null | undefined): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizePlatformKey(raw: string | null | undefined): string {
  const s = normalizeName(raw)
  if (s.includes('door') || s === 'dd') return 'DOORDASH'
  if (s.includes('uber') || s === 'ue') return 'UBER_EATS'
  if (s.includes('grub') || s === 'gh') return 'GRUBHUB'
  if (s.includes('toast') || s.includes('online') || s.includes('gavilan')) return 'TOAST_ONLINE'
  return 'OTHER'
}

function getPlatformBrand(platform: string) {
  const key = normalizePlatformKey(platform)
  if (key === 'DOORDASH') {
    return {
      label: 'DoorDash',
      badge: 'bg-red-600 text-white border-red-700',
      trackAccent: 'bg-red-600',
      softBg: 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-900',
    }
  }
  if (key === 'UBER_EATS') {
    return {
      label: 'Uber Eats',
      badge: 'bg-emerald-600 text-white border-emerald-700',
      trackAccent: 'bg-emerald-600',
      softBg: 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900',
    }
  }
  if (key === 'GRUBHUB') {
    return {
      label: 'Grubhub',
      badge: 'bg-orange-600 text-white border-orange-700',
      trackAccent: 'bg-orange-600',
      softBg: 'bg-orange-50 dark:bg-orange-950/30 border-orange-200 dark:border-orange-900',
    }
  }
  if (key === 'TOAST_ONLINE') {
    return {
      label: 'Tacos Gavilan Online',
      badge: 'bg-slate-800 text-white border-slate-900',
      trackAccent: 'bg-red-600',
      softBg: 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700',
    }
  }
  return {
    label: platform || 'Delivery',
    badge: 'bg-slate-700 text-white border-slate-800',
    trackAccent: 'bg-red-600',
    softBg: 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700',
  }
}

function matchOrderInQueue(
  item: KoreDriverArrivalBroadcastPayload['orders'][number],
  platform: string,
  orders: ReadonlyArray<DeliveryArrivalOrderLite>
): DeliveryArrivalOrderLite | null {
  if (!orders.length) return null
  const wantPlatform = normalizePlatformKey(platform)
  const wantCodes = [normalizeCode(item.orderCode), normalizeCode(item.matchedShortKey), normalizeCode(item.matchedDisplayNumber)].filter(
    (c) => c.length >= 3
  )
  const wantName = normalizeName(item.customerName)
  const wantFirst = wantName.split(' ')[0] || ''

  const scored = orders
    .filter((o) => !o.isVoided)
    .map((o) => {
      let score = 0
      const oPlatform = normalizePlatformKey(o.platform)
      if (wantPlatform !== 'OTHER' && oPlatform === wantPlatform) score += 2
      const oCodes = [normalizeCode(o.shortOrderKey), normalizeCode(o.platformOrderKey), normalizeCode(o.ticket)].filter(Boolean)
      if (wantCodes.length > 0 && oCodes.some((oc) => wantCodes.some((wc) => oc === wc || oc.endsWith(wc) || wc.endsWith(oc)))) {
        score += 10
      }
      const oName = normalizeName(o.customer)
      if (wantName.length >= 3 && oName === wantName) score += 8
      else if (wantFirst.length >= 3 && oName.startsWith(wantFirst)) score += 5
      else if (wantName.length >= 4 && oName.includes(wantName)) score += 4
      return { order: o, score }
    })
    .filter((entry) => entry.score >= 5)
    .sort((a, b) => b.score - a.score)

  return scored[0]?.order || null
}

function playDriveThruArrivalChime(audioCtxRef: React.MutableRefObject<AudioContext | null>): void {
  try {
    const AudioContextClass =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!audioCtxRef.current && AudioContextClass) {
      audioCtxRef.current = new AudioContextClass()
    }
    const ctx = audioCtxRef.current
    if (!ctx) return
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
    }
    // Arpegio alegre y distintivo de llegada Drive-Thru (E5 -> A5 -> C#6 -> E6)
    const notes = [
      { freq: 659.25, at: 0, dur: 0.16, gain: 0.18 },
      { freq: 880.0, at: 0.12, dur: 0.18, gain: 0.18 },
      { freq: 1108.73, at: 0.24, dur: 0.2, gain: 0.2 },
      { freq: 1318.51, at: 0.36, dur: 0.36, gain: 0.2 },
      // Repetición suave 0.9s después para máxima atención en cocina/empaque
      { freq: 880.0, at: 0.95, dur: 0.18, gain: 0.15 },
      { freq: 1318.51, at: 1.09, dur: 0.38, gain: 0.18 },
    ]
    const now = ctx.currentTime
    for (const n of notes) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'triangle'
      osc.frequency.setValueAtTime(n.freq, now + n.at)
      gain.gain.setValueAtTime(0.0001, now + n.at)
      gain.gain.exponentialRampToValueAtTime(n.gain, now + n.at + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.at + n.dur)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + n.at)
      osc.stop(now + n.at + n.dur + 0.02)
    }
  } catch {
    // Autoplay restringido antes del primer toque: la animación visual sigue activa
  }
}

export default function DriveThruDriverArrivalOverlay({
  supabase,
  storeId,
  orders,
  audioCtxRef,
  isTabLeader,
  packerName,
  onSelectOrderGuid,
}: DriveThruDriverArrivalOverlayProps) {
  const { t, language } = useLanguage()
  const [alerts, setAlerts] = useState<KoreDriverArrivalBroadcastPayload[]>([])
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const seenAckedIdsRef = useRef<Set<string>>(new Set())
  const channelsRef = useRef<Map<KoreLiveLaneNumber, ReturnType<SupabaseClient['channel']>>>(new Map())

  const upsertAlert = useCallback(
    (payload: KoreDriverArrivalBroadcastPayload) => {
      if (!payload || payload.storeId !== storeId || !payload.alertId || !Array.isArray(payload.orders) || payload.orders.length === 0) {
        return
      }
      if (seenAckedIdsRef.current.has(payload.alertId)) return
      if (Date.now() - payload.emittedAtMs > ALERT_AUTO_EXPIRE_MS) return

      let shouldChime = false
      setAlerts((prev) => {
        const existsIdx = prev.findIndex((a) => a.alertId === payload.alertId)
        if (existsIdx >= 0) {
          const next = [...prev]
          next[existsIdx] = payload
          return next
        }
        // Si es actualización del mismo lane y resetKey (ej. building -> confirmed), reemplazar silenciosamente sin doble timbre
        const prefix = payload.alertId.split(':').slice(0, 3).join(':') + ':'
        const sameCarIdx = prev.findIndex((a) => a.alertId.startsWith(prefix))
        if (sameCarIdx >= 0) {
          const next = [...prev]
          next[sameCarIdx] = payload
          return next
        }
        shouldChime = true
        return [...prev, payload].slice(-4)
      })
      if (shouldChime && isTabLeader) {
        playDriveThruArrivalChime(audioCtxRef)
      }
    },
    [audioCtxRef, isTabLeader, storeId]
  )

  const handleAckRemote = useCallback((ack: KoreDriverArrivalAckPayload) => {
    if (!ack || !ack.alertId || ack.storeId !== storeId) return
    seenAckedIdsRef.current.add(ack.alertId)
    setAlerts((prev) => prev.filter((a) => a.alertId !== ack.alertId))
  }, [storeId])

  useEffect(() => {
    if (!supabase || !Number.isInteger(storeId) || storeId <= 0) return
    const lanes: KoreLiveLaneNumber[] = [1, 2]
    const activeChannels: ReturnType<SupabaseClient['channel']>[] = []

    for (const lane of lanes) {
      const chName = buildKoreLiveLaneChannelName(storeId, lane)
      const liveCh = supabase.channel(chName, {
        config: { broadcast: { self: false } },
      })

      liveCh.on('broadcast', { event: KORE_LIVE_BROADCAST_EVENT_DRIVER_ARRIVAL }, (env: { payload?: unknown }) => {
        const p = env?.payload as KoreDriverArrivalBroadcastPayload | undefined
        if (p && p.v === 1) upsertAlert(p)
      })

      // Respaldo automático si la tableta se abrió o recargó mientras el repartidor ya estaba hablando en la bocina
      liveCh.on('broadcast', { event: KORE_LIVE_BROADCAST_EVENT_SNAPSHOT }, (env: { payload?: unknown }) => {
        const snap = env?.payload as KoreLiveBroadcastSnapshot | undefined
        if (!snap || snap.storeId !== storeId || snap.phase === 'idle') return
        const dp = snap.order?.sessionKind === 'driver_pickup' ? snap.order.driverPickup : null
        if (!dp || !Array.isArray(dp.orders) || dp.orders.length === 0) return
        const sigPart = dp.orders
          .map((o) => `${String(o.customerName || '').trim().toLowerCase()}#${String(o.orderCode || '').trim().toLowerCase()}`)
          .sort()
          .join('|')
        upsertAlert({
          v: 1,
          alertId: `${snap.storeId}:${snap.laneNum}:${snap.resetKey}:${dp.platform}:${sigPart}`,
          storeId: snap.storeId,
          laneNum: snap.laneNum,
          platform: dp.platform,
          orders: dp.orders,
          windowNumber: 2,
          confirmed: snap.order.status === 'confirmed',
          emittedAtMs: typeof snap.emittedAtMs === 'number' ? snap.emittedAtMs : Date.now(),
        })
      })

      liveCh.on('broadcast', { event: KORE_LIVE_BROADCAST_EVENT_DRIVER_ACK }, (env: { payload?: unknown }) => {
        const ack = env?.payload as KoreDriverArrivalAckPayload | undefined
        if (ack) handleAckRemote(ack)
      })

      liveCh.subscribe()
      channelsRef.current.set(lane, liveCh)
      activeChannels.push(liveCh)
    }

    return () => {
      channelsRef.current.clear()
      for (const ch of activeChannels) {
        void supabase.removeChannel(ch).catch(() => {})
      }
    }
  }, [handleAckRemote, storeId, supabase, upsertAlert])

  // Tick de 1s solo cuando hay alertas activas (cero CPU en reposo)
  useEffect(() => {
    if (alerts.length === 0) return
    const timer = setInterval(() => {
      const now = Date.now()
      setNowMs(now)
      setAlerts((prev) => prev.filter((a) => now - a.emittedAtMs <= ALERT_AUTO_EXPIRE_MS))
    }, 1000)
    return () => clearInterval(timer)
  }, [alerts.length])

  const dismissAlert = useCallback(
    (alert: KoreDriverArrivalBroadcastPayload) => {
      seenAckedIdsRef.current.add(alert.alertId)
      setAlerts((prev) => prev.filter((a) => a.alertId !== alert.alertId))
      const ch = channelsRef.current.get(alert.laneNum) || channelsRef.current.get(1)
      if (ch) {
        const ack: KoreDriverArrivalAckPayload = {
          alertId: alert.alertId,
          storeId,
          laneNum: alert.laneNum,
          acknowledgedBy: packerName || undefined,
          acknowledgedAtMs: Date.now(),
        }
        void ch
          .send({
            type: 'broadcast',
            event: KORE_LIVE_BROADCAST_EVENT_DRIVER_ACK,
            payload: ack,
          })
          .catch(() => {})
      }
    },
    [packerName, storeId]
  )

  const activeAlert = alerts[0] || null
  const enrichedOrders = useMemo(() => {
    if (!activeAlert) return []
    return activeAlert.orders.map((ord) => ({
      raw: ord,
      matched: matchOrderInQueue(ord, activeAlert.platform, orders),
    }))
  }, [activeAlert, orders])

  if (!activeAlert) return null

  const brand = getPlatformBrand(activeAlert.platform)
  const elapsedSec = Math.max(0, Math.floor((nowMs - activeAlert.emittedAtMs) / 1000))
  const elapsedLabel = elapsedSec >= 60 ? `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s` : `${elapsedSec}s`
  const primaryMatchedGuid = enrichedOrders.find((e) => e.matched?.guid)?.matched?.guid || null

  return (
    <div
      role="alertdialog"
      aria-live="assertive"
      className="fixed inset-x-0 top-3 sm:top-5 z-[220] flex justify-center px-3 sm:px-6 pointer-events-none"
    >
      <div className="pointer-events-auto w-full max-w-2xl rounded-3xl bg-white dark:bg-slate-900 border-2 border-red-600 dt-driver-card-pop overflow-hidden">
        {/* Franja superior limpia SM TEG */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-6 py-3.5 bg-red-50 dark:bg-red-950/40 border-b border-red-200 dark:border-red-900">
          <div className="flex items-center gap-3 min-w-0">
            <div className="relative flex-shrink-0 w-11 h-11 flex items-center justify-center">
              <span className="absolute inset-0 rounded-full bg-red-500/35 dt-driver-pulse-ring" />
              <div className="relative w-11 h-11 rounded-2xl bg-red-600 text-white flex items-center justify-center shadow-sm">
                <Car className="w-6 h-6" />
              </div>
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-base sm:text-lg font-black text-slate-900 dark:text-white leading-tight">
                  {t('blindaje_delivery.dt_driver_title')}
                </span>
                <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-black border ${brand.badge}`}>
                  {brand.label}
                </span>
                {alerts.length > 1 && (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-black bg-slate-900 text-white dark:bg-white dark:text-slate-900">
                    1/{alerts.length}
                  </span>
                )}
              </div>
              <p className="text-xs sm:text-sm font-bold text-red-700 dark:text-red-300 mt-0.5 flex items-center gap-2">
                <span>
                  {t('blindaje_delivery.dt_driver_subtitle', {
                    lane: activeAlert.laneNum,
                    window: activeAlert.windowNumber,
                  })}
                </span>
                <span className="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400">
                  <Clock className="w-3.5 h-3.5" />
                  {elapsedLabel}
                </span>
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => dismissAlert(activeAlert)}
            aria-label={t('blindaje_delivery.dt_driver_close')}
            className="flex-shrink-0 w-10 h-10 rounded-full bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-red-600 hover:text-white hover:border-red-600 transition-colors flex items-center justify-center"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Pista animada Drive-Thru -> VENTANA 2 (60fps GPU) */}
        <div className="px-4 sm:px-6 pt-3 pb-2 bg-white dark:bg-slate-900">
          <div className="relative h-12 rounded-2xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 overflow-hidden flex items-center px-3">
            {/* Línea discontinua animada */}
            <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-[3px] overflow-hidden opacity-45">
              <div
                className="w-[200%] h-full dt-driver-road-dash"
                style={{
                  backgroundImage:
                    'repeating-linear-gradient(90deg, #94a3b8 0, #94a3b8 22px, transparent 22px, transparent 44px)',
                }}
              />
            </div>

            {/* Etiqueta origen (Bocina Drive-Thru) */}
            <span className="relative z-10 text-[10px] sm:text-xs font-black uppercase tracking-wider text-slate-500 dark:text-slate-400 bg-slate-100/90 dark:bg-slate-800/90 px-1.5 rounded">
              {t('blindaje_delivery.dt_driver_lane', { lane: activeAlert.laneNum })}
            </span>

            {/* Auto/Camioneta animada rumbo a Ventana 2 */}
            <div className="absolute left-3 right-24 top-1/2 -translate-y-1/2 pointer-events-none">
              <div className="dt-driver-car-glide inline-flex items-center justify-center w-11 h-8 rounded-xl bg-white dark:bg-slate-900 border-2 border-red-600 shadow-md text-red-600">
                <Truck className="w-5 h-5" />
              </div>
            </div>

            {/* Meta fija: VENTANA 2 */}
            <div className="ml-auto relative z-10 inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-emerald-600 text-white text-xs font-black shadow-sm">
              <Package className="w-3.5 h-3.5" />
              <span>{t('blindaje_delivery.dt_driver_window2')}</span>
            </div>
          </div>
        </div>

        {/* Lista de órdenes que viene a recoger el repartidor */}
        <div className="px-4 sm:px-6 py-2.5 space-y-2.5 max-h-[42vh] overflow-y-auto">
          {enrichedOrders.map(({ raw, matched }, idx) => {
            const status = matched
              ? matched.auditStatus === 'released'
                ? 'handed'
                : matched.auditStatus === 'ready'
                  ? 'sealed'
                  : matched.kdsStatus === 'READY'
                    ? 'ready'
                    : 'preparing'
              : raw.lookupStatus === 'already_handed'
                ? 'handed'
                : raw.packedAndSealed
                  ? 'sealed'
                  : raw.lookupStatus === 'ready'
                    ? 'ready'
                    : raw.lookupStatus === 'preparing'
                      ? 'preparing'
                      : 'verify'

            const statusMeta =
              status === 'sealed'
                ? {
                    text: t('blindaje_delivery.dt_driver_status_sealed'),
                    cls: 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-200 dark:border-emerald-800',
                    Icon: CheckCircle2,
                  }
                : status === 'ready'
                  ? {
                      text: t('blindaje_delivery.dt_driver_status_ready'),
                      cls: 'bg-sky-100 text-sky-800 border-sky-300 dark:bg-sky-950/60 dark:text-sky-200 dark:border-sky-800',
                      Icon: Package,
                    }
                  : status === 'preparing'
                    ? {
                        text: t('blindaje_delivery.dt_driver_status_preparing'),
                        cls: 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-800',
                        Icon: ChefHat,
                      }
                    : status === 'handed'
                      ? {
                          text: t('blindaje_delivery.dt_driver_status_handed'),
                          cls: 'bg-orange-100 text-orange-800 border-orange-300 dark:bg-orange-950/60 dark:text-orange-200 dark:border-orange-800',
                          Icon: ShieldAlert,
                        }
                      : {
                          text: t('blindaje_delivery.dt_driver_status_verify'),
                          cls: 'bg-red-100 text-red-800 border-red-300 dark:bg-red-950/60 dark:text-red-200 dark:border-red-800',
                          Icon: ShieldAlert,
                        }

            const codeDisplay = raw.orderCode || matched?.shortOrderKey || matched?.ticket || raw.matchedShortKey || raw.matchedDisplayNumber
            const StatusIcon = statusMeta.Icon

            return (
              <div
                key={`${raw.customerName}-${codeDisplay || idx}`}
                className={`flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border p-3.5 ${brand.softBg}`}
              >
                <div className="min-w-0">
                  <p className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white leading-tight truncate">
                    {raw.customerName || matched?.customer || (language === 'en' ? 'Customer' : 'Cliente')}
                  </p>
                  <div className="flex flex-wrap items-center gap-2 mt-1">
                    {codeDisplay ? (
                      <span className="text-sm font-black text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2 py-0.5">
                        #{codeDisplay}
                      </span>
                    ) : null}
                    {typeof raw.itemsCount === 'number' && raw.itemsCount > 0 ? (
                      <span className="text-xs font-bold text-slate-600 dark:text-slate-300">
                        {t('blindaje_delivery.dt_driver_items', { count: raw.itemsCount })}
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black border ${statusMeta.cls}`}>
                    <StatusIcon className="w-4 h-4 flex-shrink-0" />
                    <span>{statusMeta.text}</span>
                  </span>
                </div>
              </div>
            )
          })}
        </div>

        {/* Acciones grandes aptas para guantes */}
        <div className="flex flex-wrap items-center justify-end gap-2.5 px-4 sm:px-6 py-3.5 bg-slate-50 dark:bg-slate-800/70 border-t border-slate-200 dark:border-slate-700">
          {primaryMatchedGuid && onSelectOrderGuid && (
            <button
              type="button"
              onClick={() => {
                onSelectOrderGuid(primaryMatchedGuid)
                dismissAlert(activeAlert)
              }}
              className="inline-flex items-center gap-2 px-4 py-3 rounded-2xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 text-sm sm:text-base font-black transition-colors"
            >
              <ExternalLink className="w-4 h-4" />
              <span>{t('blindaje_delivery.dt_driver_open_order')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => dismissAlert(activeAlert)}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-6 py-3 rounded-2xl bg-red-600 hover:bg-red-700 text-white text-sm sm:text-base font-black shadow-md transition-colors"
          >
            <CheckCircle2 className="w-5 h-5" />
            <span>{t('blindaje_delivery.dt_driver_ack_btn')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
