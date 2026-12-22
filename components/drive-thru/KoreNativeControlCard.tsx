'use client'

/**
 * @module components/drive-thru/KoreNativeControlCard
 * @description Panel de control remoto 1-clic (En Vivo Torre 1 ↔ Modo Shadow) para el servicio nativo Windows 11
 *   `TEG-KoreNative` desplegado en el Mini PC del Drive-Thru (`remote_fleet_devices.device_role = 'drivethru_audio_pc'`).
 *
 * @businessRules
 * - **Encendido seguro (anti-toque accidental en móvil)**: pasar de `shadow-only` (voz apagada) a `live` (hablando al
 *   cliente en Torre 1) pide 1 confirmación inline preguntando si ya se avisó a la cajera.
 * - **Apagado de emergencia en 1 toque**: pasar de `live` a `shadow-only` se ejecuta de inmediato sin diálogo extra,
 *   cortando la voz de Torre 1 en `<300 ms` sin detener las grabaciones ni la transcripción.
 * - **Atajo de sucursal**: si el usuario abre `/drive-thru?tab=kore` en otra sucursal (ej. Lynwood) que aún no tiene
 *   Mini PC nativa instalada, muestra un aviso discreto con botón 1-clic para cambiar a la sucursal con Mini PC activa.
 * - **Higiene de red (`server-db-protection.md`)**: refresco pasivo cada 30 s solo cuando `document.visibilityState === 'visible'`
 *   con `AbortController`.
 *
 * @dataFlow
 * - `GET /api/drive-thru/kore/native-control?storeId=<id>` -> estado en línea + modo actual + tiendas con Mini PC.
 * - `POST /api/drive-thru/kore/native-control` -> persiste en `remote_fleet_devices.desired_config` + Broadcast Realtime instantáneo.
 *
 * @notes
 * - Estándar visual nativo SM TEG (fondo claro, acento lateral `border-l-4`, compatible con Dark Mode).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, Power, PowerOff, RefreshCw, Volume2, VolumeX, ArrowRight, Wifi, WifiOff } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'

type NativeMode = 'live' | 'shadow-only'

interface NativeDeviceSummary {
  deviceId: string
  storeId: number
  storeCode: string
  storeName: string
  displayName: string
  online: boolean
  lastHeartbeatAt: string | null
  mode: NativeMode
  updatedAt: string | null
  updatedBy: string | null
}

interface KoreNativeControlCardProps {
  storeId: number
  laneNum?: 1 | 2
  onSelectStore?: (nextStoreId: number) => void
}

function getAuthHeaders(): Record<string, string> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('teg_token') : null
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

export default function KoreNativeControlCard({
  storeId,
  laneNum = 1,
  onSelectStore,
}: KoreNativeControlCardProps) {
  const { t } = useLanguage()
  const [device, setDevice] = useState<NativeDeviceSummary | null>(null)
  const [availableStores, setAvailableStores] = useState<NativeDeviceSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [confirmingTurnOn, setConfirmingTurnOn] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const fetchStatus = useCallback(async (isManual = false) => {
    if (!storeId || storeId <= 0) return
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    if (isManual) setRefreshing(true)
    try {
      const res = await fetch(`/api/drive-thru/kore/native-control?storeId=${storeId}`, {
        headers: getAuthHeaders(),
        signal: ctrl.signal,
      })
      if (!res.ok) return
      const data = (await res.json()) as {
        device?: NativeDeviceSummary | null
        availableNativeStores?: NativeDeviceSummary[]
      }
      setDevice(data.device ?? null)
      setAvailableStores(Array.isArray(data.availableNativeStores) ? data.availableNativeStores : [])
      setLoaded(true)
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        // Silencioso en sondeo pasivo para no interrumpir la operación
      }
    } finally {
      if (isManual) setRefreshing(false)
    }
  }, [storeId])

  useEffect(() => {
    setConfirmingTurnOn(false)
    setErrorMsg(null)
    void fetchStatus(false)

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchStatus(false)
      }
    }, 30_000)

    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void fetchStatus(false)
      }
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVis)
      abortRef.current?.abort()
    }
  }, [fetchStatus])

  const sendModeChange = async (nextMode: NativeMode) => {
    if (!device || busy) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await fetch('/api/drive-thru/kore/native-control', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          storeId: device.storeId,
          laneNum,
          mode: nextMode,
        }),
        signal: AbortSignal.timeout(12_000),
      })
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean
        device?: NativeDeviceSummary
        error?: string
      } | null
      if (!res.ok || !data?.ok || !data.device) {
        setErrorMsg(data?.error || t('drive_thru.kore_native_ctrl_err'))
        return
      }
      setDevice(data.device)
      setAvailableStores((prev) =>
        prev.map((item) => (item.storeId === data.device!.storeId ? data.device! : item))
      )
      setConfirmingTurnOn(false)
    } catch {
      setErrorMsg(t('drive_thru.kore_native_ctrl_err'))
    } finally {
      setBusy(false)
    }
  }

  if (!loaded) return null

  // Si la tienda seleccionada no tiene Mini PC nativa, mostrar atajo discreto hacia la(s) tienda(s) que sí la tienen
  if (!device) {
    if (availableStores.length === 0 || !onSelectStore) return null
    const first = availableStores[0]
    const isLiveOther = first.mode === 'live'
    return (
      <div className="mb-3 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/60 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0 text-xs sm:text-sm text-slate-700 dark:text-slate-200">
          <span
            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
              isLiveOther ? 'bg-emerald-500 animate-pulse' : 'bg-amber-500'
            }`}
          />
          <span className="font-semibold truncate">
            {t('drive_thru.kore_native_ctrl_other_store_hint').replace('{store}', first.storeName)}
          </span>
          <span
            className={`px-2 py-0.5 rounded-full text-[11px] font-bold shrink-0 ${
              isLiveOther
                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
            }`}
          >
            {isLiveOther ? 'LIVE' : 'SHADOW'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => onSelectStore(first.storeId)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-red-600 hover:bg-red-700 text-white transition-colors cursor-pointer shrink-0"
        >
          <span>{t('drive_thru.kore_native_ctrl_switch_store_btn').replace('{store}', first.storeName)}</span>
          <ArrowRight size={14} />
        </button>
      </div>
    )
  }

  const isLive = device.mode === 'live'

  return (
    <div
      className={`mb-4 rounded-2xl border bg-white dark:bg-slate-900 p-3.5 sm:p-4 shadow-2xs transition-colors border-l-4 ${
        isLive
          ? 'border-emerald-200 dark:border-emerald-900/60 border-l-emerald-500'
          : 'border-slate-200 dark:border-slate-800 border-l-amber-500'
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-sm font-bold text-slate-900 dark:text-white">
              {isLive ? (
                <Volume2 size={17} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
              ) : (
                <VolumeX size={17} className="text-amber-600 dark:text-amber-400 shrink-0" />
              )}
              {t('drive_thru.kore_native_ctrl_title')}
            </span>
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold border ${
                device.online
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                  : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
              }`}
            >
              {device.online ? <Wifi size={12} /> : <WifiOff size={12} />}
              {device.online ? t('drive_thru.kore_native_ctrl_online') : t('drive_thru.kore_native_ctrl_offline')}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg text-xs font-extrabold tracking-wide ${
                isLive
                  ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950/70 dark:text-emerald-200'
                  : 'bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-200'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${isLive ? 'bg-emerald-600 animate-pulse' : 'bg-amber-500'}`}
              />
              {isLive ? t('drive_thru.kore_native_ctrl_mode_live') : t('drive_thru.kore_native_ctrl_mode_shadow')}
            </span>
            {device.updatedBy && (
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                {t('drive_thru.kore_native_ctrl_updated_by').replace('{user}', device.updatedBy)}
              </span>
            )}
          </div>

          <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            {isLive ? t('drive_thru.kore_native_ctrl_desc_live') : t('drive_thru.kore_native_ctrl_desc_shadow')}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchStatus(true)}
          disabled={refreshing || busy}
          title={t('drive_thru.kore_native_ctrl_refresh')}
          className="inline-flex items-center justify-center p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
        >
          <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
        </button>
      </div>

      {errorMsg && (
        <div className="mt-2.5 rounded-xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs font-medium text-rose-700 dark:text-rose-300">
          {errorMsg}
        </div>
      )}

      <div className="mt-3">
        {isLive ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void sendModeChange('shadow-only')}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-bold bg-red-600 hover:bg-red-700 text-white shadow-2xs transition-colors cursor-pointer disabled:opacity-60"
          >
            {busy ? <Loader2 size={16} className="animate-spin" /> : <PowerOff size={16} />}
            <span>{busy ? t('drive_thru.kore_native_ctrl_switching') : t('drive_thru.kore_native_ctrl_turn_off')}</span>
          </button>
        ) : confirmingTurnOn ? (
          <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-3 space-y-2.5">
            <p className="text-xs font-semibold text-amber-900 dark:text-amber-200">
              {t('drive_thru.kore_native_ctrl_confirm_q')}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void sendModeChange('live')}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl text-xs sm:text-sm font-bold bg-emerald-600 hover:bg-emerald-700 text-white transition-colors cursor-pointer disabled:opacity-60"
              >
                {busy ? <Loader2 size={15} className="animate-spin" /> : <Power size={15} />}
                <span>
                  {busy ? t('drive_thru.kore_native_ctrl_switching') : t('drive_thru.kore_native_ctrl_confirm_yes')}
                </span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmingTurnOn(false)}
                className="inline-flex items-center justify-center px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-60"
              >
                {t('drive_thru.kore_native_ctrl_confirm_cancel')}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmingTurnOn(true)}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-bold bg-emerald-600 hover:bg-emerald-700 text-white shadow-2xs transition-colors cursor-pointer disabled:opacity-60"
          >
            <Power size={16} />
            <span>{t('drive_thru.kore_native_ctrl_turn_on')}</span>
          </button>
        )}
      </div>
    </div>
  )
}
