/**
 * @module components/basecamp/BasecampPushPromptBanner
 * @description Banner compacto y descartable en la parte superior de `/basecamp` que invita al usuario
 *              autenticado a activar Notificaciones Push Nativas ($0) en su celular (Android/iPhone PWA)
 *              o PC con 1 solo toque. Desaparece automáticamente en cuanto el dispositivo está suscrito.
 *
 * @businessRules
 * - Diseño nativo claro SM TEG (fondo blanco, borde lateral rojo corporativo, cero gradientes oscuros).
 * - 100% bilingüe (ES/EN) mediante `useLanguage()` (`t('bc_push.*')`).
 * - Si detecta iPhone Safari en pestaña normal (no instalada), muestra la instrucción exacta de 2 pasos
 *   ("Compartir -> Agregar a pantalla de inicio") y abre el modal de Alertas si el usuario desea más detalle.
 */

'use client'

import React, { useEffect, useState } from 'react'
import { BellRing, X, Loader2, Smartphone, CheckCircle2 } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import {
  enableBrowserWebPush,
  getBrowserPushState,
  sendTestBrowserWebPush,
  type BrowserPushCapabilities,
} from '@/lib/push-client'

interface BasecampPushPromptBannerProps {
  onOpenAlertsModal: () => void
}

const DISMISS_KEY = 'teg_bc_push_banner_dismissed_v1'

export default function BasecampPushPromptBanner({
  onOpenAlertsModal,
}: BasecampPushPromptBannerProps) {
  const { t } = useLanguage()
  const [state, setState] = useState<BrowserPushCapabilities | null>(null)
  const [dismissed, setDismissed] = useState(true)
  const [working, setWorking] = useState(false)
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    let active = true
    try {
      if (sessionStorage.getItem(DISMISS_KEY) === '1') {
        setDismissed(true)
        return
      }
    } catch {}

    void getBrowserPushState().then((st) => {
      if (!active) return
      setState(st)
      if (!st.subscribed && (st.supported || st.needsIosHomeScreenInstall) && st.permission !== 'denied') {
        setDismissed(false)
      }
    })
    return () => {
      active = false
    }
  }, [])

  const handleDismiss = () => {
    setDismissed(true)
    try {
      sessionStorage.setItem(DISMISS_KEY, '1')
    } catch {}
  }

  const handleActivate = async () => {
    if (state?.needsIosHomeScreenInstall) {
      onOpenAlertsModal()
      return
    }
    setWorking(true)
    setFeedback(null)
    const res = await enableBrowserWebPush()
    if (res.ok) {
      await sendTestBrowserWebPush().catch(() => null)
      setFeedback({ ok: true, text: t('bc_push.enabled_ok') })
      setState((prev) => (prev ? { ...prev, subscribed: true, permission: 'granted' } : prev))
      setTimeout(() => setDismissed(true), 3500)
    } else {
      setFeedback({ ok: false, text: res.error || 'Error activando Push' })
    }
    setWorking(false)
  }

  if (dismissed || !state) return null

  return (
    <div className="mb-3 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 px-3.5 py-2.5 shadow-2xs flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <div className="bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900/50 rounded-xl p-2 shrink-0">
          {state.needsIosHomeScreenInstall ? <Smartphone size={16} /> : <BellRing size={16} />}
        </div>
        <div className="min-w-0">
          <p className="text-xs font-bold text-slate-900 dark:text-white leading-snug">
            {t('bc_push.banner_title')}
          </p>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
            {state.needsIosHomeScreenInstall
              ? t('bc_push.banner_ios_desc')
              : t('bc_push.banner_desc')}
          </p>
          {feedback && (
            <p
              className={`text-[11px] font-bold mt-1 flex items-center gap-1 ${
                feedback.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600'
              }`}
            >
              {feedback.ok && <CheckCircle2 size={12} />}
              <span>{feedback.text}</span>
            </p>
          )}
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {!state.subscribed && (
          <button
            type="button"
            onClick={() => void handleActivate()}
            disabled={working}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-60"
          >
            {working ? <Loader2 size={13} className="animate-spin" /> : <BellRing size={13} />}
            <span>{working ? t('bc_push.enabling') : t('bc_push.banner_btn')}</span>
          </button>
        )}
        <button
          type="button"
          onClick={handleDismiss}
          aria-label={t('bc_sms.close')}
          className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
        >
          <X size={15} />
        </button>
      </div>
    </div>
  )
}
