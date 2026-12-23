/**
 * @module components/OrderReadyPushPromptBanner
 * @description Banner oficial nativo SM TEG y botón compacto de cabecera para instruir a Managers, Asistentes y
 *              Supervisores en `/order-ready-board` y `/planificador` a instalar la App Tacos Gavilan en su celular
 *              (iPhone Safari / Android Chrome) y entrar a `/basecamp` para activar las Notificaciones Web Push ($0/mes).
 *
 * @businessRules
 * - **Aislamiento de Modo TV / Comedor**: En `/order-ready-board` se monta exclusivamente fuera de `isFullscreen`,
 *   `isKioskTvQuery` e `isWindowKioskFullscreen` para que las pantallas públicas de clientes jamás muestren avisos internos.
 * - **Aislamiento de Rol Externo en Planificador**: En `/planificador` se oculta únicamente para cuentas externas con rol
 *   exclusivo `planificador` (sin acceso a `/basecamp`), y para Managers, Asistentes, Supervisores, Admins y cualquier
 *   otro usuario se **oculta automáticamente sin parpadeo** en cuanto se verifica que ya activaron Push (`state.subscribed`
 *   en este dispositivo o `state.hasAnyActiveAccountSubscription` en `user_push_subscriptions` en cualquiera de sus
 *   dispositivos activos — iPhone PWA, Android o PC).
 * - **Comunicado Operativo Visible en `/order-ready-board` (`variant="board"`)**: En PCs compartidas de tienda permanece
 *   visible por defecto en cada sesión hasta que el usuario presione explícitamente ocultar (`sessionStorage`), incluso si
 *   la PC de la sucursal ya tiene Push activo, para que cada Manager o Asistente que tome turno lea las instrucciones para
 *   su propio celular y acceda a Basecamp.
 * - **Guía Clara Sin Tecnicismos (iPhone + Android)**: Incluye tarjetas paso a paso legibles para iPhone/iPad (Safari ->
 *   Compartir -> Agregar a pantalla de inicio -> Basecamp) y Android (Chrome -> Menú ⋮ -> Instalar aplicación -> Basecamp),
 *   botón principal rojo corporativo `Ir a Basecamp y Activar Push` (`/basecamp`) y botón secundario `Activar Push en este equipo`.
 * - **Estética Nativa SM TEG (`.agents/rules/ui-design-native-teg.md`)**: Fondo claro `bg-white border-slate-200 border-l-4
 *   border-l-red-600`, sub-tarjetas `bg-slate-50 border-slate-200` y soporte limpio a `dark:*` / `isDark`.
 * - **100% Bilingüe (ES/EN)**: Todos los textos provienen de `useLanguage()` (`t('orderReadyBoard.push_*')`).
 *
 * @dataFlow
 * - `useOrderReadyPushController()` -> `getBrowserPushState({ verifyServerSync: true })` / `enableBrowserWebPush()` /
 *   `sendTestBrowserWebPush()` (`lib/push-client.ts`) -> `/api/push/subscribe` -> `user_push_subscriptions` + navegación a `/basecamp`.
 *
 * @notes
 * - `lib/tablet-cache-cleaner.ts` preserva explícitamente `/sw-push.js` durante limpiezas periódicas 24/7.
 */

'use client'

import React, { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { ArrowRight, BellRing, CheckCircle2, Loader2, Smartphone, X } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import {
  enableBrowserWebPush,
  getBrowserPushState,
  sendTestBrowserWebPush,
  type BrowserPushCapabilities,
} from '@/lib/push-client'

const STAFF_BASECAMP_PUSH_BANNER_DISMISS_KEY = 'teg_staff_basecamp_push_notice_v1'

export interface OrderReadyPushController {
  state: BrowserPushCapabilities | null
  loaded: boolean
  dismissed: boolean
  justActivated: boolean
  showIosSteps: boolean
  working: boolean
  testingPush: boolean
  testSentOk: boolean
  feedback: { ok: boolean; text: string } | null
  handleActivate: () => Promise<void>
  handleHeaderClick: () => Promise<void>
  handleDismiss: () => void
  handleReopenBanner: () => void
}

export function useOrderReadyPushController(ready = true): OrderReadyPushController {
  const { t } = useLanguage()
  const [state, setState] = useState<BrowserPushCapabilities | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [justActivated, setJustActivated] = useState(false)
  const [showIosSteps, setShowIosSteps] = useState(false)
  const [working, setWorking] = useState(false)
  const [testingPush, setTestingPush] = useState(false)
  const [testSentOk, setTestSentOk] = useState(false)
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null)
  const mountedRef = useRef(true)
  const testTimerRef = useRef<number | null>(null)
  const activateHideTimerRef = useRef<number | null>(null)

  const refreshPushState = useCallback(async (respectDismiss = true) => {
    if (respectDismiss && typeof window !== 'undefined') {
      try {
        if (sessionStorage.getItem(STAFF_BASECAMP_PUSH_BANNER_DISMISS_KEY) === '1') {
          setDismissed(true)
        } else {
          setDismissed(false)
        }
      } catch {}
    }

    const st = await getBrowserPushState({ verifyServerSync: true })
    if (!mountedRef.current) return
    setState(st)
    setLoaded(true)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (testTimerRef.current) window.clearTimeout(testTimerRef.current)
      if (activateHideTimerRef.current) window.clearTimeout(activateHideTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!ready) return
    void refreshPushState(true)

    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void refreshPushState(true)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [ready, refreshPushState])

  const handleDismiss = useCallback(() => {
    setDismissed(true)
    try {
      sessionStorage.setItem(STAFF_BASECAMP_PUSH_BANNER_DISMISS_KEY, '1')
    } catch {}
  }, [])

  const handleReopenBanner = useCallback(() => {
    try {
      sessionStorage.removeItem(STAFF_BASECAMP_PUSH_BANNER_DISMISS_KEY)
    } catch {}
    setDismissed(false)
  }, [])

  const handleActivate = useCallback(async () => {
    if (!state) return
    if (state.needsIosHomeScreenInstall) {
      setDismissed(false)
      setShowIosSteps(true)
      return
    }
    if (state.permission === 'denied') {
      setDismissed(false)
      setFeedback({ ok: false, text: t('orderReadyBoard.push_banner_denied_desc') })
      return
    }

    setWorking(true)
    setFeedback(null)
    const res = await enableBrowserWebPush()
    if (!mountedRef.current) return

    if (res.ok) {
      await sendTestBrowserWebPush('order_ready_board').catch(() => null)
      if (!mountedRef.current) return
      setFeedback({ ok: true, text: t('orderReadyBoard.push_banner_enabled_ok') })
      setJustActivated(true)
      if (activateHideTimerRef.current) window.clearTimeout(activateHideTimerRef.current)
      activateHideTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setJustActivated(false)
      }, 2500)
      setState((prev) =>
        prev
          ? {
              ...prev,
              subscribed: true,
              serverLinked: true,
              hasAnyActiveAccountSubscription: true,
              activeAccountDeviceCount: Math.max(1, (prev.activeAccountDeviceCount || 0) + 1),
              permission: 'granted',
              endpoint: res.endpoint || prev.endpoint,
            }
          : prev
      )
    } else {
      const latest = await getBrowserPushState({ verifyServerSync: false }).catch(() => null)
      if (!mountedRef.current) return
      if (latest) setState(latest)
      setFeedback({
        ok: false,
        text:
          latest?.permission === 'denied'
            ? t('orderReadyBoard.push_banner_denied_desc')
            : res.error || t('orderReadyBoard.push_banner_err_default'),
      })
    }
    setWorking(false)
  }, [state, t])

  const handleHeaderClick = useCallback(async () => {
    if (!state) {
      handleReopenBanner()
      return
    }
    if (state.subscribed) {
      if (dismissed) {
        handleReopenBanner()
      }
      if (testingPush) return
      setTestingPush(true)
      setTestSentOk(false)
      const res = await sendTestBrowserWebPush('order_ready_board')
      if (!mountedRef.current) return
      setTestingPush(false)
      if (res.ok) {
        setTestSentOk(true)
        if (testTimerRef.current) window.clearTimeout(testTimerRef.current)
        testTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setTestSentOk(false)
        }, 3000)
      } else {
        await refreshPushState(false)
      }
      return
    }

    handleReopenBanner()
    if (state.needsIosHomeScreenInstall) {
      setShowIosSteps(true)
      return
    }
    if (state.permission === 'denied') {
      setFeedback({ ok: false, text: t('orderReadyBoard.push_banner_denied_desc') })
      return
    }
    await handleActivate()
  }, [state, dismissed, testingPush, refreshPushState, handleActivate, handleReopenBanner, t])

  return {
    state,
    loaded,
    dismissed,
    justActivated,
    showIosSteps,
    working,
    testingPush,
    testSentOk,
    feedback,
    handleActivate,
    handleHeaderClick,
    handleDismiss,
    handleReopenBanner,
  }
}

export function OrderReadyPushHeaderButton({
  controller,
  isDark = false,
}: {
  controller: OrderReadyPushController
  isDark?: boolean
}) {
  const { t } = useLanguage()
  const { state, loaded, working, testingPush, testSentOk, handleHeaderClick } = controller

  if (!loaded || !state || (!state.supported && !state.needsIosHomeScreenInstall)) {
    return null
  }

  const isBusy = working || testingPush

  if (state.subscribed) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          void handleHeaderClick()
        }}
        disabled={isBusy}
        title={t('orderReadyBoard.push_header_active_tooltip')}
        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition cursor-pointer disabled:opacity-60 ${
          isDark
            ? 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
            : 'bg-white hover:bg-slate-50 text-slate-700 border-slate-200'
        }`}
      >
        <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
        {isBusy ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600 shrink-0" />
        ) : testSentOk ? (
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
        ) : (
          <BellRing className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
        )}
        <span className="hidden lg:inline">
          {testingPush
            ? t('orderReadyBoard.push_header_testing')
            : testSentOk
              ? t('orderReadyBoard.push_header_test_sent')
              : t('orderReadyBoard.push_header_active_btn')}
        </span>
      </button>
    )
  }

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        void handleHeaderClick()
      }}
      disabled={isBusy}
      title={t('orderReadyBoard.push_header_enable_tooltip')}
      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition cursor-pointer disabled:opacity-60 ${
        isDark
          ? 'bg-red-950/50 hover:bg-red-900/50 text-red-200 border-red-800/70'
          : 'bg-red-50 hover:bg-red-100 text-red-700 border-red-200'
      }`}
    >
      <span className="w-2 h-2 rounded-full bg-red-600 animate-pulse shrink-0" />
      {isBusy ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
      ) : (
        <BellRing className="w-3.5 h-3.5 shrink-0" />
      )}
      <span>
        {working ? t('orderReadyBoard.push_banner_enabling') : t('orderReadyBoard.push_header_enable_btn')}
      </span>
    </button>
  )
}

export default function OrderReadyPushPromptBanner({
  controller,
  isDark = false,
  variant = 'board',
}: {
  controller?: OrderReadyPushController
  isDark?: boolean
  variant?: 'board' | 'planner'
}) {
  const { t } = useLanguage()
  const internalController = useOrderReadyPushController(!controller)
  const activeController = controller || internalController
  const { state, loaded, dismissed, justActivated, working, feedback, handleActivate, handleDismiss } = activeController

  // En /planificador: esperar verificación silenciosa (cero parpadeo) y ocultar automáticamente
  // si el Manager, Supervisor, Admin o cualquier usuario ya activó Push en este o cualquier otro dispositivo.
  if (variant === 'planner') {
    if (!loaded) return null
    const userHasActivePush = Boolean(state?.subscribed || state?.hasAnyActiveAccountSubscription)
    if (userHasActivePush && !justActivated) {
      return null
    }
  }

  if (dismissed) {
    return null
  }

  const isDenied = state?.permission === 'denied'
  const canEnableHere = Boolean(
    state && state.supported && !state.subscribed && !state.needsIosHomeScreenInstall && !isDenied
  )
  const isSubscribedHere = Boolean(state?.subscribed)

  const containerClasses =
    variant === 'planner'
      ? 'shrink-0 border-b border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 bg-white dark:bg-slate-900 px-4 py-2.5 text-slate-900 dark:text-slate-100'
      : `mx-3 sm:mx-5 mt-3 rounded-2xl border border-l-4 px-4 py-3 shadow-2xs transition-colors ${
          isDark
            ? 'bg-slate-900 border-slate-800 border-l-red-500 text-slate-100'
            : 'bg-white border-slate-200 border-l-red-600 text-slate-900'
        }`

  const subCardClasses =
    variant === 'planner'
      ? 'rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 px-3 py-2'
      : isDark
        ? 'rounded-xl border border-slate-800 bg-slate-800/60 px-3 py-2'
        : 'rounded-xl border border-slate-200 bg-slate-50 px-3 py-2'

  return (
    <div onClick={(e) => e.stopPropagation()} className={containerClasses}>
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <div
            className={`rounded-xl p-2.5 border shrink-0 mt-0.5 ${
              variant === 'planner'
                ? 'bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border-red-200 dark:border-red-900/50'
                : isDark
                  ? 'bg-red-950/40 text-red-400 border-red-900/50'
                  : 'bg-red-50 text-red-600 border-red-200'
            }`}
          >
            <Smartphone size={18} />
          </div>

          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wider border ${
                  variant === 'planner'
                    ? 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900/60'
                    : isDark
                      ? 'bg-red-950/50 text-red-300 border-red-900/60'
                      : 'bg-red-50 text-red-700 border-red-200'
                }`}
              >
                <BellRing size={11} />
                <span>{t('orderReadyBoard.push_banner_badge')}</span>
              </span>

              {isSubscribedHere && (
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold border ${
                    variant === 'planner'
                      ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60'
                      : isDark
                        ? 'bg-emerald-950/40 text-emerald-300 border-emerald-800/60'
                        : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  }`}
                >
                  <CheckCircle2 size={11} />
                  <span>{t('orderReadyBoard.push_banner_device_active_badge')}</span>
                </span>
              )}
            </div>

            <p
              className={`text-xs sm:text-sm font-bold leading-snug ${
                variant === 'planner'
                  ? 'text-slate-900 dark:text-white'
                  : isDark
                    ? 'text-white'
                    : 'text-slate-900'
              }`}
            >
              {t('orderReadyBoard.push_banner_title')}
            </p>

            <p
              className={`text-xs leading-snug ${
                variant === 'planner'
                  ? 'text-slate-600 dark:text-slate-400'
                  : isDark
                    ? 'text-slate-400'
                    : 'text-slate-600'
              }`}
            >
              {t('orderReadyBoard.push_banner_desc')}
            </p>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-2 pt-0.5">
              <div className={subCardClasses}>
                <p
                  className={`text-[11px] font-extrabold flex items-center gap-1.5 ${
                    variant === 'planner'
                      ? 'text-slate-900 dark:text-slate-100'
                      : isDark
                        ? 'text-slate-100'
                        : 'text-slate-900'
                  }`}
                >
                  <span>📱</span>
                  <span>{t('orderReadyBoard.push_banner_iphone_label')}</span>
                </p>
                <p
                  className={`text-[11px] leading-snug mt-0.5 ${
                    variant === 'planner'
                      ? 'text-slate-600 dark:text-slate-300'
                      : isDark
                        ? 'text-slate-300'
                        : 'text-slate-600'
                  }`}
                >
                  {t('orderReadyBoard.push_banner_iphone_steps')}
                </p>
              </div>

              <div className={subCardClasses}>
                <p
                  className={`text-[11px] font-extrabold flex items-center gap-1.5 ${
                    variant === 'planner'
                      ? 'text-slate-900 dark:text-slate-100'
                      : isDark
                        ? 'text-slate-100'
                        : 'text-slate-900'
                  }`}
                >
                  <span>🤖</span>
                  <span>{t('orderReadyBoard.push_banner_android_label')}</span>
                </p>
                <p
                  className={`text-[11px] leading-snug mt-0.5 ${
                    variant === 'planner'
                      ? 'text-slate-600 dark:text-slate-300'
                      : isDark
                        ? 'text-slate-300'
                        : 'text-slate-600'
                  }`}
                >
                  {t('orderReadyBoard.push_banner_android_steps')}
                </p>
              </div>
            </div>

            {isDenied && (
              <p className="text-xs font-semibold text-red-600 dark:text-red-300 pt-0.5">
                {t('orderReadyBoard.push_banner_denied_desc')}
              </p>
            )}

            {feedback && (
              <p
                className={`text-xs font-bold pt-0.5 flex items-center gap-1 ${
                  feedback.ok
                    ? 'text-emerald-700 dark:text-emerald-300'
                    : 'text-red-600 dark:text-red-300'
                }`}
              >
                {feedback.ok && <CheckCircle2 size={14} className="shrink-0" />}
                <span>{feedback.text}</span>
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0 pl-11 xl:pl-0">
          <Link
            href="/basecamp"
            onClick={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition-colors shadow-2xs"
          >
            <BellRing size={14} />
            <span>{t('orderReadyBoard.push_banner_go_basecamp_btn')}</span>
            <ArrowRight size={13} />
          </Link>

          {canEnableHere && (
            <button
              type="button"
              onClick={() => void handleActivate()}
              disabled={working}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold transition-colors cursor-pointer disabled:opacity-60 ${
                variant === 'planner'
                  ? 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                  : isDark
                    ? 'bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              {working ? <Loader2 size={13} className="animate-spin" /> : <BellRing size={13} />}
              <span>
                {working
                  ? t('orderReadyBoard.push_banner_enabling')
                  : t('orderReadyBoard.push_banner_activate_here_btn')}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={handleDismiss}
            title={t('orderReadyBoard.push_banner_hide_btn')}
            aria-label={t('orderReadyBoard.push_banner_hide_btn')}
            className={`p-1.5 rounded-lg cursor-pointer transition-colors ${
              variant === 'planner'
                ? 'text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                : isDark
                  ? 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
                  : 'text-slate-400 hover:text-slate-700 hover:bg-slate-100'
            }`}
          >
            <X size={16} />
          </button>
        </div>
      </div>
    </div>
  )
}
