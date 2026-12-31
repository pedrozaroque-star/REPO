/**
 * @module components/drive-thru/KoreTorre1LiveStrip
 * @description Panel en vivo 100% pasivo y automático (sin botones para activar) que se suscribe al canal
 *   efímero de Supabase Realtime Broadcast (`kore-dt-live:store-{storeId}:lane-{1|2}`) para mostrar
 *   en tiempo real la conversación, el estado de vehículo/Kora/cajera y el carrito actual dentro de
 *   la pestaña de Audios (`KorePrivateAudioVault`).
 *
 * @businessRules
 * - **Cero escrituras a PostgreSQL**: solo escucha eventos `state_snapshot` en memoria y emite
 *   `request_snapshot` una vez al suscribirse para hidratar órdenes ya en curso.
 * - **Cero interferencia con audio/COM3**: jamás reproduce audio ni envía comandos de control.
 * - **Diseño nativo SM TEG (claro)** + 100% bilingüe ES/EN vía `useLanguage()`.
 *
 * @dataFlow
 * - Mini PC (`TEG-KoreNative`) -> Supabase Broadcast `state_snapshot` -> `KoreTorre1LiveStrip`.
 */
'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { Radio, Car, Bot, Mic, ShoppingBag } from 'lucide-react'
import { createClient } from '@/lib/supabase-client'
import { useLanguage } from '@/lib/i18n'
import {
  buildKoreLiveLaneChannelName,
  KORE_LIVE_BROADCAST_EVENT_REQUEST,
  KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
  type KoreLiveBroadcastSnapshot,
  type KoreLiveLaneNumber,
} from '@/lib/kore-live-broadcast'

const HEARTBEAT_STALE_MS = 25_000

export interface KoreTorre1LiveStripProps {
  storeId: number
  laneNum?: KoreLiveLaneNumber
}

export default function KoreTorre1LiveStrip({ storeId, laneNum = 1 }: KoreTorre1LiveStripProps) {
  const { t } = useLanguage()
  const [snapshot, setSnapshot] = useState<KoreLiveBroadcastSnapshot | null>(null)
  const [subscribed, setSubscribed] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const lastReceivedAtRef = useRef<number>(0)

  useEffect(() => {
    const supabase = createClient()
    const channelName = buildKoreLiveLaneChannelName(storeId, laneNum)
    setSnapshot(null)
    setSubscribed(false)
    lastReceivedAtRef.current = 0

    const channel = supabase.channel(channelName, {
      config: { broadcast: { ack: false, self: false } },
    })

    channel
      .on('broadcast', { event: KORE_LIVE_BROADCAST_EVENT_SNAPSHOT }, (msg) => {
        const payload = msg?.payload as KoreLiveBroadcastSnapshot | undefined
        if (!payload || payload.v !== 1 || Number(payload.storeId) !== Number(storeId)) return
        lastReceivedAtRef.current = Date.now()
        setSnapshot(payload)
      })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          setSubscribed(true)
          void channel.send({
            type: 'broadcast',
            event: KORE_LIVE_BROADCAST_EVENT_REQUEST,
            payload: { storeId, laneNum, requestedAtMs: Date.now() },
          })
        } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          setSubscribed(false)
        }
      })

    const tickId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        setNowMs(Date.now())
      }
    }, 5_000)

    return () => {
      window.clearInterval(tickId)
      void supabase.removeChannel(channel)
    }
  }, [storeId, laneNum])

  const isFresh = snapshot !== null && nowMs - lastReceivedAtRef.current < HEARTBEAT_STALE_MS
  const recentTranscript = useMemo(() => {
    if (!snapshot?.transcript?.length) return []
    return snapshot.transcript.slice(-6)
  }, [snapshot?.transcript])

  const title = t('drive_thru.audios_live_title_lane').replace('{lane}', String(laneNum))
  const totalUsd = snapshot ? `$${(snapshot.totals.totalCents / 100).toFixed(2)}` : '$0.00'
  const itemCount = snapshot?.totals.itemCount ?? 0

  return (
    <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
        <div className="flex items-center gap-2.5">
          <div className="p-1.5 rounded-lg bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900/50">
            <Radio size={15} className={isFresh ? 'animate-pulse' : ''} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">{title}</h3>
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                  isFresh
                    ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                    : 'bg-slate-50 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${isFresh ? 'bg-emerald-500' : 'bg-slate-400'}`} />
                {isFresh
                  ? t('drive_thru.audios_live_connected')
                  : subscribed
                    ? t('drive_thru.audios_live_waiting')
                    : t('drive_thru.audios_live_connecting')}
              </span>
            </div>
          </div>
        </div>

        {snapshot && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium">
            {snapshot.nativeMode && (
              <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700">
                {snapshot.nativeMode === 'live'
                  ? t('drive_thru.audios_live_mode_live')
                  : t('drive_thru.audios_live_mode_shadow')}
              </span>
            )}
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border ${
                snapshot.vehiclePresent
                  ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                  : 'bg-slate-50 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700'
              }`}
            >
              <Car size={12} />
              {snapshot.vehiclePresent ? t('drive_thru.audios_live_car_present') : t('drive_thru.audios_live_no_car')}
            </span>
            {snapshot.cashierTakeoverActive && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
                <Mic size={12} />
                {t('drive_thru.audios_live_cashier_active')}
              </span>
            )}
            {snapshot.koreSpeaking && !snapshot.cashierTakeoverActive && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800">
                <Bot size={12} />
                {t('drive_thru.audios_live_kora_speaking')}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 pt-3">
        <div className="lg:col-span-7 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80 p-3 min-h-[108px] max-h-[168px] overflow-y-auto space-y-1.5">
          {recentTranscript.length === 0 && !snapshot?.interimText ? (
            <p className="text-xs text-slate-400 italic">{t('drive_thru.audios_live_empty_transcript')}</p>
          ) : (
            <>
              {recentTranscript.map((line) => (
                <div key={line.id} className="text-xs leading-snug flex gap-2">
                  <span
                    className={`shrink-0 font-semibold uppercase text-[10px] tracking-wide pt-0.5 w-14 ${
                      line.role === 'kore'
                        ? 'text-red-600 dark:text-red-400'
                        : line.role === 'cashier'
                          ? 'text-blue-600 dark:text-blue-400'
                          : 'text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {line.role === 'kore' ? 'Kora' : line.role === 'cashier' ? 'Cajera' : 'Cliente'}
                  </span>
                  <span className="text-slate-800 dark:text-slate-100">{line.text}</span>
                </div>
              ))}
              {snapshot?.interimText && (
                <div className="text-xs leading-snug flex gap-2 opacity-70 italic">
                  <span className="shrink-0 font-semibold uppercase text-[10px] tracking-wide pt-0.5 w-14 text-slate-500">
                    Cliente
                  </span>
                  <span className="text-slate-700 dark:text-slate-300">{snapshot.interimText}…</span>
                </div>
              )}
            </>
          )}
        </div>

        <div className="lg:col-span-5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80 p-3 min-h-[108px] max-h-[168px] overflow-y-auto flex flex-col justify-between">
          {!snapshot?.order?.lines?.length ? (
            <p className="text-xs text-slate-400 italic">{t('drive_thru.audios_live_empty_cart')}</p>
          ) : (
            <ul className="space-y-1">
              {snapshot.order.lines.map((line) => (
                <li key={line.lineId} className="text-xs flex items-start justify-between gap-2 text-slate-800 dark:text-slate-100">
                  <div className="min-w-0">
                    <span className="font-semibold tabular-nums mr-1.5">{line.quantity}×</span>
                    <span>{line.name}</span>
                    {line.modifiers.length > 0 && (
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 ml-1">
                        ({line.modifiers.map((m) => m.name).join(', ')})
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}

          <div className="mt-2 pt-2 border-t border-slate-200/80 dark:border-slate-700/80 flex items-center justify-between text-xs font-semibold text-slate-700 dark:text-slate-200 tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <ShoppingBag size={12} className="text-slate-400" />
              {itemCount} {t('drive_thru.audios_live_items')}
            </span>
            <span>
              {t('drive_thru.audios_live_subtotal')}: {totalUsd}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
