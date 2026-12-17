/**
 * @module components/PhoneCallTranscriptModal
 * @description Modal nativo SM TEG de consulta rápida de transcripción completa de llamada (`public.phone_calls`)
 *              para que el Manager en la PC de sucursal (`/order-ready-board`) revise palabra por palabra el
 *              contexto completo de lo hablado entre el cliente y Kore IA antes de atender o devolver la llamada.
 *
 * @businessRules
 * - **Contexto Operativo Inmediato**: Muestra arriba el recado registrado (cliente, teléfono con botón copiar y
 *   enlace `tel:`, número de ticket/orden, urgencia y resumen) seguido de la conversación cronológica completa
 *   con marcas de hora en zona horaria oficial de California (`America/Los_Angeles`).
 * - **Lectura Limpia para el Manager**: Muestra por defecto el diálogo humano (`Cliente` ↔ `Kore IA`) ocultando
 *   los bloques técnicos JSON de herramientas (`role === 'tool'`), con un botón opcional para desplegar las
 *   validaciones internas del sistema (ej. `validate_order_ticket`) si se desea auditar.
 * - **Nomenclatura Oficial de Sucursales**: Formatea las sucursales con `formatCustomerStoreName` para que
 *   `#5`, `#6` y `#7` muestren siempre `Los Ángeles` y sus entrecalles oficiales.
 * - **Protección de Servidor (`ci_small` 2 GB RAM)**: Carga `transcript` bajo demanda vía
 *   `GET /api/phone/dashboard?callId=<uuid>` con `AbortController`, caché en memoria para llamadas finalizadas
 *   (evitando re-consultas al reabrir el mismo recado) y soporte de sesión Staff 24/7 (`getTabletNoCacheHeaders`).
 * - **Loader Oficial**: Usa `<SurpriseLoader size="sm" />` durante la carga de datos conforme a
 *   `.agents/rules/mandatory-surprise-loader.md`.
 * - **Estética Nativa SM TEG**: Fondo claro `bg-white dark:bg-slate-900`, cero franjas negras tipo IA en modo claro
 *   (`.agents/rules/ui-design-native-teg.md`) y 100% bilingüe (`ES`/`EN`) vía `useLanguage()`.
 *
 * @dataFlow
 * - Clic en "Ver llamada" (`PhoneCallbackAlertBanner` / `DeliveryPhoneNotesAlertPanel`) -> `PhoneCallTranscriptModal`
 *   -> `GET /api/phone/dashboard?callId=<uuid>` -> Renderizado de burbujas de diálogo + cierre limpio sin recargar tablero.
 *
 * @notes
 * - Si la llamada sigue activa (`status === 'in_progress'`) al momento de abrir el recado en tiempo real, no congela
 *   la caché y permite pulsar "Actualizar" para traer los últimos turnos al colgar.
 */

'use client'

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Clock, Copy, MessageSquareText, PhoneCall, RefreshCw, Wrench, X } from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import { formatCustomerStoreName } from '@/lib/customer-store-names'
import { stripStoreNumberTokensInText } from '@/lib/store-display'
import { ensureFreshTabletAuth, getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface TranscriptTurn {
  role: string
  text: string
  timestamp?: string
  toolName?: string
}

interface CallDetailPayload {
  id: string
  call_sid: string | null
  store_id: number | null
  source?: string | null
  caller_number: string | null
  caller_name: string | null
  language?: string | null
  status?: string | null
  duration_seconds?: number | null
  turns_count?: number | null
  summary?: string | null
  started_at?: string | null
  ended_at?: string | null
  transcript?: TranscriptTurn[] | null
  stores?: { id: number; name: string } | null
}

export interface TranscriptCallbackContextMeta {
  callerName?: string | null
  callerPhone?: string | null
  reasonSummary?: string | null
  ticketOrOrderNumber?: string | null
  badgeLabel?: string | null
  targetStoreId?: number | null
  originStoreId?: number | null
}

const completedCallDetailCache = new Map<string, CallDetailPayload>()

function formatCaliforniaDateTime(iso: string | null | undefined, isEn: boolean): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '—'
  try {
    return new Intl.DateTimeFormat(isEn ? 'en-US' : 'es-MX', {
      timeZone: 'America/Los_Angeles',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(ms))
  } catch {
    return '—'
  }
}

function formatCaliforniaTurnTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(new Date(ms))
  } catch {
    return ''
  }
}

function formatDurationSeconds(secRaw: number | null | undefined): string {
  const s = Math.max(0, Math.round(Number(secRaw) || 0))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`
}

export default function PhoneCallTranscriptModal({
  callId,
  onClose,
  contextMeta,
}: {
  callId: string | null
  onClose: () => void
  contextMeta?: TranscriptCallbackContextMeta | null
}) {
  const { language, t } = useLanguage()
  const isEn = language === 'en'

  const [callDetail, setCallDetail] = useState<CallDetailPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [showSystemTools, setShowSystemTools] = useState(false)
  const [copiedPhone, setCopiedPhone] = useState(false)

  const abortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (abortRef.current) abortRef.current.abort()
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  const loadTranscript = useCallback(
    async (targetCallId: string, forceNetwork = false) => {
      if (!targetCallId || !UUID_RE.test(targetCallId)) return

      if (!forceNetwork) {
        const cached = completedCallDetailCache.get(targetCallId)
        if (cached) {
          setCallDetail(cached)
          setErrorMsg(null)
          setLoading(false)
          return
        }
      }

      if (abortRef.current) {
        abortRef.current.abort()
      }
      const ctrl = new AbortController()
      abortRef.current = ctrl

      if (forceNetwork && callDetail) {
        setRefreshing(true)
      } else {
        setLoading(true)
      }
      setErrorMsg(null)

      try {
        let res = await fetch(`/api/phone/dashboard?callId=${encodeURIComponent(targetCallId)}`, {
          headers: getTabletNoCacheHeaders(),
          credentials: 'same-origin',
          cache: 'no-store',
          signal: ctrl.signal,
        })

        if (res.status === 401) {
          const refreshed = await ensureFreshTabletAuth(true).catch(() => null)
          if (refreshed && !ctrl.signal.aborted) {
            res = await fetch(`/api/phone/dashboard?callId=${encodeURIComponent(targetCallId)}`, {
              headers: getTabletNoCacheHeaders(),
              credentials: 'same-origin',
              cache: 'no-store',
              signal: ctrl.signal,
            })
          }
        }

        const json = await res.json().catch(() => null)
        if (!mountedRef.current || ctrl.signal.aborted) return

        if (!res.ok || !json?.call) {
          setErrorMsg(json?.error || t('phone_agent.calls_transcript_load_err'))
          return
        }

        const loadedCall = json.call as CallDetailPayload
        setCallDetail(loadedCall)
        if (loadedCall.status && loadedCall.status !== 'in_progress') {
          if (completedCallDetailCache.size >= 100) {
            const oldestKey = completedCallDetailCache.keys().next().value
            if (oldestKey) completedCallDetailCache.delete(oldestKey)
          }
          completedCallDetailCache.set(targetCallId, loadedCall)
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || !mountedRef.current) return
        setErrorMsg(t('phone_agent.calls_transcript_load_err'))
      } finally {
        if (abortRef.current === ctrl) {
          abortRef.current = null
        }
        if (mountedRef.current) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [callDetail, t]
  )

  useEffect(() => {
    setShowSystemTools(false)
    setCopiedPhone(false)
    if (!callId) {
      if (abortRef.current) {
        abortRef.current.abort()
        abortRef.current = null
      }
      setCallDetail(null)
      setErrorMsg(null)
      setLoading(false)
      setRefreshing(false)
      return
    }
    void loadTranscript(callId, false)
  }, [callId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!callId) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [callId, onClose])

  if (!callId) return null

  const effectivePhone = (
    contextMeta?.callerPhone ||
    (callDetail?.caller_number && !/^SIM/i.test(callDetail.caller_number) ? callDetail.caller_number : '') ||
    ''
  ).trim()
  const phoneDigits = effectivePhone.replace(/\D/g, '')
  const hasDialablePhone = phoneDigits.length >= 7

  const effectiveCallerName = (
    contextMeta?.callerName ||
    callDetail?.caller_name ||
    ''
  ).trim()

  const storeIdToDisplay =
    contextMeta?.targetStoreId ??
    callDetail?.store_id ??
    callDetail?.stores?.id ??
    null
  const storeDisplayLabel = storeIdToDisplay
    ? formatCustomerStoreName(
        { id: Number(storeIdToDisplay), name: callDetail?.stores?.name || undefined },
        isEn ? 'en' : 'es'
      )
    : callDetail?.stores?.name || ''

  const rawTurns: TranscriptTurn[] = Array.isArray(callDetail?.transcript)
    ? callDetail!.transcript!.filter(
        (item): item is TranscriptTurn => Boolean(item && typeof item === 'object' && String(item.text || '').trim())
      )
    : []

  const systemTurnsCount = rawTurns.filter((item) => item.role === 'tool').length
  const visibleTurns = showSystemTools ? rawTurns : rawTurns.filter((item) => item.role !== 'tool')

  const handleCopyPhone = () => {
    if (!effectivePhone) return
    const markOk = () => {
      setCopiedPhone(true)
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopiedPhone(false)
      }, 1800)
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(effectivePhone).then(markOk).catch(() => {})
      return
    }
    try {
      const ta = document.createElement('textarea')
      ta.value = effectivePhone
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      if (document.execCommand('copy')) markOk()
      document.body.removeChild(ta)
    } catch {}
  }

  return (
    <div
      onClick={(e) => {
        e.stopPropagation()
        onClose()
      }}
      className="fixed inset-0 z-[140] bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-5 select-text"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl max-w-2xl w-full max-h-[88dvh] flex flex-col overflow-hidden"
      >
        {/* Cabecera limpia nativa SM TEG */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3 shrink-0">
          <div className="flex items-start gap-3 min-w-0">
            <div className="bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 rounded-xl p-2.5 shrink-0">
              <MessageSquareText size={20} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white leading-tight">
                  {t('phone_agent.transcript_modal_title')}
                </h3>
                {callDetail?.language && (
                  <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] font-black uppercase text-slate-700 dark:text-slate-300">
                    {String(callDetail.language).toUpperCase()}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                {storeDisplayLabel && <span className="font-semibold text-slate-700 dark:text-slate-300">{storeDisplayLabel}</span>}
                {callDetail?.started_at && (
                  <>
                    <span>•</span>
                    <span>{formatCaliforniaDateTime(callDetail.started_at, isEn)}</span>
                  </>
                )}
                {callDetail && (
                  <>
                    <span>•</span>
                    <span className="inline-flex items-center gap-1">
                      <Clock size={11} />
                      {formatDurationSeconds(callDetail.duration_seconds)} ({callDetail.turns_count || visibleTurns.length}{' '}
                      {t('phone_agent.calls_turns_short')})
                    </span>
                  </>
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void loadTranscript(callId, true)}
              disabled={loading || refreshing}
              title={t('phone_agent.refresh')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer transition-colors"
            >
              <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} />
              <span className="hidden sm:inline">{t('phone_agent.refresh')}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('phone_agent.transcript_modal_close_btn')}
              className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer transition-colors"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Tarjeta resumen del recado registrado (contexto directo para el Manager) */}
        {(effectiveCallerName || effectivePhone || contextMeta?.reasonSummary || callDetail?.summary) && (
          <div className="px-5 py-3 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 shrink-0 space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-black uppercase text-[10px] tracking-wider text-red-700 dark:text-red-400">
                  {t('phone_agent.transcript_modal_callback_box')}
                </span>
                {contextMeta?.badgeLabel && (
                  <span className="px-2 py-0.5 rounded-md bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-200 border border-red-200 dark:border-red-800/60 text-[10px] font-black uppercase">
                    {contextMeta.badgeLabel}
                  </span>
                )}
                {contextMeta?.ticketOrOrderNumber && (
                  <span className="px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-800/60 text-[10px] font-black">
                    {t('phone_agent.banner_ticket_prefix')} {contextMeta.ticketOrOrderNumber}
                  </span>
                )}
              </div>

              {(effectiveCallerName || effectivePhone) && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-200">
                  {effectiveCallerName && <span>{effectiveCallerName}</span>}
                  {effectivePhone && (
                    <>
                      {hasDialablePhone ? (
                        <a
                          href={`tel:${effectivePhone.replace(/[^+\d]/g, '')}`}
                          className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 hover:underline"
                        >
                          <PhoneCall size={12} />
                          <span>{effectivePhone}</span>
                        </a>
                      ) : (
                        <span className="text-slate-500">({effectivePhone})</span>
                      )}
                      {hasDialablePhone && (
                        <button
                          type="button"
                          onClick={handleCopyPhone}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-[10px] font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          {copiedPhone ? <Check size={10} className="text-emerald-600" /> : <Copy size={10} />}
                          <span>
                            {copiedPhone
                              ? t('phone_agent.banner_copied_phone')
                              : t('phone_agent.banner_copy_phone')}
                          </span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            {(contextMeta?.reasonSummary || callDetail?.summary) && (
              <p className="text-xs font-medium text-slate-700 dark:text-slate-200 leading-snug">
                {stripStoreNumberTokensInText(contextMeta?.reasonSummary || callDetail?.summary || '')}
              </p>
            )}
          </div>
        )}

        {/* Cuerpo desplazable con la conversación completa */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
          {loading ? (
            <SurpriseLoader size="sm" message={t('phone_agent.calls_transcript_loading')} />
          ) : errorMsg ? (
            <div className="py-8 text-center space-y-3">
              <p className="text-xs sm:text-sm font-bold text-red-600 dark:text-red-400">{errorMsg}</p>
              <button
                type="button"
                onClick={() => void loadTranscript(callId, true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <RefreshCw size={13} />
                <span>{t('phone_agent.refresh')}</span>
              </button>
            </div>
          ) : (
            <>
              {callDetail?.status === 'in_progress' && (
                <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 px-3 py-2 text-xs font-semibold text-amber-900 dark:text-amber-200 flex items-center justify-between gap-2">
                  <span>{t('phone_agent.transcript_modal_in_progress_note')}</span>
                </div>
              )}

              {systemTurnsCount > 0 && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => setShowSystemTools((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-300 cursor-pointer transition-colors"
                  >
                    <Wrench size={11} />
                    <span>
                      {showSystemTools
                        ? t('phone_agent.transcript_modal_hide_system')
                        : t('phone_agent.transcript_modal_show_system').replace('{n}', String(systemTurnsCount))}
                    </span>
                  </button>
                </div>
              )}

              {visibleTurns.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400 text-center py-8">
                  {t('phone_agent.calls_transcript_empty')}
                </p>
              ) : (
                visibleTurns.map((turn, idx) => {
                  const isUser = turn.role === 'user'
                  const isTool = turn.role === 'tool'
                  const roleLabel = isUser
                    ? `👤 ${t('phone_agent.calls_role_user')}`
                    : isTool
                      ? turn.toolName
                        ? `${t('phone_agent.calls_role_tool')} (${turn.toolName})`
                        : t('phone_agent.calls_role_tool')
                      : `🤖 ${t('phone_agent.calls_role_assistant')}`
                  const turnTime = formatCaliforniaTurnTime(turn.timestamp)

                  return (
                    <div
                      key={idx}
                      className={`p-3 rounded-xl text-xs sm:text-sm border ${
                        isUser
                          ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/80 text-slate-900 dark:text-slate-100'
                          : isTool
                            ? 'bg-sky-50/80 dark:bg-sky-950/30 border-sky-200 dark:border-sky-800/70 font-mono text-[11px] text-slate-700 dark:text-slate-300'
                            : 'bg-slate-100 dark:bg-slate-800/90 border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <span className="font-black uppercase text-[10px] tracking-wide opacity-80">
                          {roleLabel}
                        </span>
                        {turnTime && (
                          <span className="text-[10px] font-medium text-slate-500 dark:text-slate-400 tabular-nums">
                            {turnTime}
                          </span>
                        )}
                      </div>
                      <div className="leading-relaxed whitespace-pre-wrap break-words">{turn.text}</div>
                    </div>
                  )
                })
              )}
            </>
          )}
        </div>

        {/* Pie limpio nativo SM TEG (cero franja negra en modo claro) */}
        <div className="px-5 py-3 bg-slate-100 dark:bg-slate-800/90 border-t border-slate-200 dark:border-slate-700 flex items-center justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-950 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-800 dark:text-slate-100 cursor-pointer transition-colors shadow-2xs"
          >
            {t('phone_agent.transcript_modal_close_btn')}
          </button>
        </div>
      </div>
    </div>
  )
}
