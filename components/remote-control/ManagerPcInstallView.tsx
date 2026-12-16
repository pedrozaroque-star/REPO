/**
 * @module components/remote-control/ManagerPcInstallView
 * @description Vista restringida temporal para Managers de sucursales cuya PC de Oficina
 *              (`office_speaker_pc`) aún no ha instalado el agente de Control Remoto (TEG Agent + Action1).
 *
 * @businessRules
 * - Muestra EXCLUSIVAMENTE la PC de Oficina de la propia sucursal del manager (sin otras sucursales,
 *   tabletas, TVs, PowerShell, Action1 ni acciones masivas).
 * - El acceso se valida en el servidor (`/api/remote-control/manager-access` y `/enroll`) y se revoca
 *   automáticamente en el segundo en que la PC envía su primer heartbeat (`last_heartbeat_at IS NOT NULL`).
 * - Diseño nativo claro SM TEG, bilingüe ES/EN (`useLanguage()`), carga con `<SurpriseLoader />`,
 *   y auto-verificación cada 15s respetando `document.visibilityState === 'visible'` y `AbortController`.
 *
 * @dataFlow
 * - GET `/api/remote-control/manager-access` -> estado de permiso y PC única -> POST `/api/remote-control/devices/[id]/enroll`
 *   -> descarga directa de `Instalar-TEG-PC-[SUCURSAL].cmd` (y respaldo `.ps1`).
 */

'use client'

import React, { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
  Home,
  Loader2,
  Lock,
  Monitor,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react'

interface ManagerDeviceLite {
  id: string
  store_code: string
  display_name: string
  enrollment_status: string
  last_heartbeat_at: string | null
  photo_url?: string | null
}

interface ManagerAccessPayload {
  allowed: boolean
  mode: 'admin' | 'manager_install' | 'none'
  alreadyInstalled: boolean
  storeCode?: string | null
  storeName?: string | null
  lastHeartbeatAt?: string | null
  device?: ManagerDeviceLite | null
}

interface DownloadedBundle {
  fileNameCmd: string
  fileNamePs1: string
  installerCmd: string
  installerPs1: string
  includesAction1: boolean
}

function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (typeof window !== 'undefined') {
    const token = localStorage.getItem('teg_token')
    if (token && token !== 'null' && token !== 'undefined') {
      headers['Authorization'] = `Bearer ${token}`
    }
  }
  return headers
}

function triggerFileDownload(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1500)
}

export default function ManagerPcInstallView({
  previewStoreName,
  previewStoreCode,
}: {
  previewStoreName?: string | null
  previewStoreCode?: string | null
} = {}) {
  const { t } = useLanguage()
  const router = useRouter()

  const isPreview = Boolean(previewStoreName)
  const [loading, setLoading] = useState(!isPreview)
  const [checking, setChecking] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [access, setAccess] = useState<ManagerAccessPayload | null>(
    isPreview
      ? {
          allowed: true,
          mode: 'manager_install',
          alreadyInstalled: false,
          storeCode: previewStoreCode || 'AZUSA',
          storeName: previewStoreName || 'Azusa',
          device: {
            id: 'preview-device-id',
            store_code: previewStoreCode || 'AZUSA',
            display_name: `${previewStoreName || 'Azusa'} — PC Oficina / Bocina`,
            enrollment_status: 'enrolled',
            last_heartbeat_at: null,
            photo_url:
              'https://ywwwdcvgfculqmcfkihq.supabase.co/storage/v1/object/public/remote-device-photos/models/windows-pc.jpg',
          },
        }
      : null
  )
  const [bundle, setBundle] = useState<DownloadedBundle | null>(null)
  const [downloadSuccess, setDownloadSuccess] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const fetchAccess = useCallback(
    async (opts?: { silent?: boolean; signal?: AbortSignal }) => {
      if (isPreview) return
      if (!opts?.silent) setChecking(true)
      try {
        const res = await fetch('/api/remote-control/manager-access', {
          headers: getAuthHeaders(),
          cache: 'no-store',
          signal: opts?.signal,
        })
        if (res.status === 401) {
          router.replace('/login')
          return
        }
        const data = (await res.json()) as ManagerAccessPayload
        setAccess(data)
        setErrorMsg(null)
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          setErrorMsg(err?.message || t('remoteControl.toast_error'))
        }
      } finally {
        setLoading(false)
        setChecking(false)
      }
    },
    [isPreview, router, t]
  )

  useEffect(() => {
    if (isPreview) return
    const controller = new AbortController()
    fetchAccess({ silent: true, signal: controller.signal })

    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      const pollCtrl = new AbortController()
      fetchAccess({ silent: true, signal: pollCtrl.signal })
    }, 15_000)

    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [fetchAccess, isPreview])

  const handleDownloadInstaller = async (format: 'cmd' | 'ps1' = 'cmd') => {
    if (isPreview) {
      setDownloadSuccess(true)
      return
    }
    if (!access?.device?.id) return
    setErrorMsg(null)

    if (bundle) {
      triggerFileDownload(
        format === 'cmd' ? bundle.fileNameCmd : bundle.fileNamePs1,
        format === 'cmd' ? bundle.installerCmd : bundle.installerPs1
      )
      setDownloadSuccess(true)
      return
    }

    setDownloading(true)
    try {
      const res = await fetch(`/api/remote-control/devices/${access.device.id}/enroll`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ action: 'enroll' }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        if (data?.alreadyInstalled) {
          await fetchAccess({ silent: true })
          return
        }
        throw new Error(data?.error || t('remoteControl.toast_error'))
      }
      const nextBundle: DownloadedBundle = {
        fileNameCmd: data.fileNameCmd,
        fileNamePs1: data.fileNamePs1,
        installerCmd: data.installerCmd,
        installerPs1: data.installerPs1,
        includesAction1: Boolean(data.includesAction1),
      }
      setBundle(nextBundle)
      triggerFileDownload(
        format === 'cmd' ? nextBundle.fileNameCmd : nextBundle.fileNamePs1,
        format === 'cmd' ? nextBundle.installerCmd : nextBundle.installerPs1
      )
      setDownloadSuccess(true)
    } catch (err: any) {
      setErrorMsg(err?.message || t('remoteControl.toast_error'))
    } finally {
      setDownloading(false)
    }
  }

  if (loading) {
    return (
      <div className="p-6 max-w-4xl mx-auto">
        <SurpriseLoader message={t('remoteControl.mgr_loading')} />
      </div>
    )
  }

  // Estado 1: Ya instalada -> acceso temporal revocado automáticamente
  if (access?.alreadyInstalled) {
    return (
      <div className="p-4 md:p-8 max-w-2xl mx-auto">
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-emerald-200 dark:border-emerald-800 p-8 shadow-sm text-center space-y-5">
          <div className="mx-auto w-14 h-14 rounded-2xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 flex items-center justify-center text-emerald-600">
            <CheckCircle2 className="w-8 h-8" />
          </div>
          <div className="space-y-2">
            <h1 className="text-xl md:text-2xl font-bold text-slate-900 dark:text-white">
              {t('remoteControl.mgr_done_title')}
            </h1>
            {access.storeName && (
              <p className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">
                {access.storeName} — PC Oficina / Bocina
              </p>
            )}
            <p className="text-sm text-slate-600 dark:text-slate-300 max-w-lg mx-auto">
              {t('remoteControl.mgr_done_desc')}
            </p>
          </div>
          <div className="pt-2">
            <button
              type="button"
              onClick={() => router.push('/inicio')}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-semibold text-sm shadow-sm transition cursor-pointer"
            >
              <Home className="w-4 h-4" />
              <span>{t('remoteControl.mgr_back_home')}</span>
            </button>
          </div>
        </div>
      </div>
    )
  }

  // Estado 2: Sin acceso (módulo cerrado para este usuario)
  if (!access?.allowed || !access.device) {
    return (
      <div className="p-4 md:p-8 max-w-xl mx-auto">
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-8 shadow-sm text-center space-y-4">
          <div className="mx-auto w-14 h-14 rounded-2xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-500">
            <Lock className="w-7 h-7" />
          </div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white">
            {t('remoteControl.mgr_denied_title')}
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            {t('remoteControl.mgr_denied_desc')}
          </p>
          <div className="pt-2">
            <button
              type="button"
              onClick={() => router.push('/inicio')}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 font-semibold text-sm transition cursor-pointer"
            >
              <Home className="w-4 h-4" />
              <span>{t('remoteControl.mgr_back_home')}</span>
            </button>
          </div>
        </div>
      </div>
    )
  }

  const device = access.device
  const storeName = access.storeName || device.store_code
  const expectedFileName = bundle?.fileNameCmd || `Instalar-TEG-PC-${device.store_code}.cmd`

  return (
    <div className="p-4 md:p-6 max-w-4xl mx-auto space-y-6">
      {/* Cabecera limpia estilo nativo SM TEG */}
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900/60 rounded-xl p-2.5 shrink-0">
            <Monitor className="w-6 h-6" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl md:text-2xl font-bold text-slate-900 dark:text-white">
                {t('remoteControl.mgr_title')}
              </h1>
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                <Lock className="w-3 h-3" />
                {t('remoteControl.mgr_badge_temp')}
              </span>
            </div>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
              {t('remoteControl.mgr_subtitle')}
            </p>
          </div>
        </div>
      </div>

      {/* Aviso importante: hacerlo directo en la PC de oficina */}
      <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 rounded-xl p-3.5 flex items-start gap-3 text-sm text-amber-900 dark:text-amber-200">
        <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
        <p className="font-medium">{t('remoteControl.mgr_important_pc_only')}</p>
      </div>

      {errorMsg && (
        <div className="bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-xl p-3.5 text-sm text-red-700 dark:text-red-300 font-medium">
          {errorMsg}
        </div>
      )}

      {/* Tarjeta exclusiva de la PC de Oficina de esta sucursal */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 p-5 md:p-6 shadow-xs space-y-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <div className="w-16 h-16 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center overflow-hidden shrink-0">
              {device.photo_url ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={device.photo_url}
                  alt={device.display_name}
                  className="w-full h-full object-contain p-1.5"
                />
              ) : (
                <Monitor className="w-8 h-8 text-slate-500" />
              )}
            </div>
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                {t('remoteControl.mgr_store_label')}: <span className="text-slate-900 dark:text-white">{storeName}</span>
              </p>
              <h2 className="text-lg font-bold text-slate-900 dark:text-white mt-0.5">
                {device.display_name}
              </h2>
              <div className="flex flex-wrap items-center gap-2 mt-1.5">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300">
                  <span className="w-2 h-2 rounded-full bg-amber-500" />
                  {t('remoteControl.mgr_status_pending')}
                </span>
                <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                  {expectedFileName}
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 shrink-0">
            <button
              type="button"
              id="manager-download-installer-btn"
              disabled={downloading}
              onClick={() => handleDownloadInstaller('cmd')}
              className="inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-60 text-white font-bold text-sm shadow-sm transition cursor-pointer"
            >
              {downloading ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
              <span>
                {downloading
                  ? t('remoteControl.mgr_downloading')
                  : t('remoteControl.mgr_download_cta')}
              </span>
            </button>

            <button
              type="button"
              disabled={checking}
              onClick={() => fetchAccess({ silent: false })}
              className="inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 font-semibold text-sm transition cursor-pointer"
            >
              {checking ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4" />
              )}
              <span>
                {checking ? t('remoteControl.mgr_checking') : t('remoteControl.mgr_verify_btn')}
              </span>
            </button>
          </div>
        </div>

        {downloadSuccess && (
          <div className="bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 rounded-xl p-3.5 flex items-start gap-2.5 text-sm text-emerald-800 dark:text-emerald-200">
            <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-semibold">{t('remoteControl.mgr_downloaded_ok')}</p>
              <button
                type="button"
                onClick={() => handleDownloadInstaller('ps1')}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300 underline hover:text-emerald-900 cursor-pointer"
              >
                <FileCode2 className="w-3.5 h-3.5" />
                <span>{t('remoteControl.mgr_download_ps1_alt')}</span>
              </button>
            </div>
          </div>
        )}

        <p className="text-xs text-slate-500 dark:text-slate-400">
          {t('remoteControl.mgr_auto_check_hint')}
        </p>
      </div>

      {/* Guía paso a paso exacta */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 md:p-6 shadow-xs space-y-4">
        <h3 className="text-base font-bold text-slate-900 dark:text-white">
          {t('remoteControl.mgr_steps_heading')}
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 p-4 space-y-2">
            <div className="w-7 h-7 rounded-lg bg-red-600 text-white font-bold text-sm flex items-center justify-center">
              1
            </div>
            <h4 className="font-bold text-sm text-slate-900 dark:text-white">
              {t('remoteControl.mgr_step1_title')}
            </h4>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {t('remoteControl.mgr_step1_desc')}
            </p>
          </div>

          <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 p-4 space-y-2">
            <div className="w-7 h-7 rounded-lg bg-red-600 text-white font-bold text-sm flex items-center justify-center">
              2
            </div>
            <h4 className="font-bold text-sm text-slate-900 dark:text-white">
              {t('remoteControl.mgr_step2_title')}
            </h4>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {t('remoteControl.mgr_step2_desc')}
            </p>
          </div>

          <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 p-4 space-y-2">
            <div className="w-7 h-7 rounded-lg bg-emerald-600 text-white font-bold text-sm flex items-center justify-center">
              3
            </div>
            <h4 className="font-bold text-sm text-slate-900 dark:text-white">
              {t('remoteControl.mgr_step3_title')}
            </h4>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {t('remoteControl.mgr_step3_desc')}
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}
