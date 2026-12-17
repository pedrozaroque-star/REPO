/**
 * @module components/PhoneCallbackAlertBanner
 * @description Banner en tiempo real de Recados Telefónicos Prioritarios (`phone_callback_requests`)
 * para la pantalla de la PC del Manager (`/order-ready-board`).
 *
 * @businessRules
 * - Cuando la Contestadora IA registra una urgencia REAL de Twilio (`source = 'twilio'`) en una sucursal
 *   (cliente reportando comida faltante, objeto olvidado, empleado reportando retardo/falta o proveedor en puerta),
 *   este componente muestra una alerta visual inmediata con aviso acústico suave en la PC del Manager de esa sucursal.
 * - Las pruebas realizadas desde el Simulador Web (`source = 'simulator'`) quedan estrictamente aisladas en el backend
 *   para las PCs operativas de sucursal; únicamente cuando un `Admin` activa la **Vista Previa Admin** (`includeSimulator = true`,
 *   validado con `isGlobalAdmin` en el servidor) se visualizan aquí etiquetadas claramente como `SIMULADOR (VISTA PREVIA ADMIN)`.
 * - Espera a `ready === true` antes de consultar al servidor para evitar fugas fugaces de tienda por defecto antes de
 *   resolver `/api/order-ready/my-stores`.
 * - Permite al gerente agregar una nota opcional de seguimiento y marcar el recado como "Atendido" validando `res.ok`.
 *
 * @dataFlow
 * - Polling autenticado adaptativo (`60s` en horario operativo `7:00 AM - 4:14 AM America/Los_Angeles`,
 *   `300s` en cierre `4:15 AM - 6:59 AM LA`) sobre `GET /api/phone/dashboard?callbacksOnly=true&storeId=X&status=pending`
 *   con soporte tanto de Bearer JWT (`localStorage.teg_token`) como de cookie HttpOnly (`teg_token`), más listeners
 *   `visibilitychange` y `online` -> Renderiza banner -> `PATCH /api/phone/dashboard` (`entity: 'callback_request'`, `status: 'resolved'`).
 *
 * @notes
 * - Con RLS estricto activo en `phone_callback_requests` (para proteger PII de clientes), la sincronización se realiza
 *   vía endpoint autenticado en vez de canal `anon` de Supabase Realtime.
 * - 100% bilingüe mediante `useLanguage()` (`t('phone_agent.*')`).
 * - Aviso acústico inicial garantizado: suena al cargar la sucursal si ya existen recados pendientes reales (y si la política
 *   de autoplay del navegador mantiene `AudioContext` en `suspended`/`interrupted`, lo reproduce automáticamente en el primer gesto),
 *   además de sonar en cada recado nuevo y recordar cada 45s para urgencias altas/críticas (derivado como booleano estable para que
 *   el polling jamás reinicie el temporizador de 45s).
 * - Paquete 2A + 2B (2026-11-18):
 *   * Separa visual y acústicamente las Notas de Empaque / Condimentos Gratis (`reason_category = 'condiments_note'`, banner
 *     azul cielo sin recordatorio repetitivo cada 45s) de las Alertas Prioritarias para el Gerente (banner rojo).
 *   * Muestra badge de origen (`↪️ Llamó a #X`) con entrecalles oficiales de Los Ángeles (`formatCustomerStoreName`) cuando
 *     `origin_store_id` difiere de `store_id` (enrutamiento por sucursal equivocada).
 *   * Destaca `SIN TICKET` en píldora ámbar, protege enlaces `tel:` contra cadenas sin dígitos, evita que una nota de empaque
 *     degrade un aviso diferido de gerente y expone errores persistentes de polling.
 * - Optimización 2026-11-19 (Paquete 1B): cadencia adaptativa `60s` abierto (`7:00 AM–4:14 AM LA`) / `300s` cierre
 *   (`4:15 AM–6:59 AM LA`) manteniendo polling activo en las 15 sucursales (enrutamiento cross-store) y recarga instantánea
 *   en `visibilitychange` y `online`.
 * - Upgrade 2026-12-14 (P0.3 / P2.3 Accountability & Realtime): despertar `< 500 ms` vía Realtime Broadcast sin PII
 *   (`phone-callbacks-alert-${storeId}`), chips bilingües de resultado en 1 toque (`resolution_outcome`), validación obligatoria
 *   de PIN de empleado de 4 dígitos (RONOS / `toast_employees.passcode`) al resolver/descartar desde la PC compartida de tienda,
 *   e insignia pulsante `⚠️ DÍA ANTERIOR SIN ATENDER` cuando `business_date < todayBusinessDate`.
 * - Upgrade 2026-12-17: Botón `Ver llamada` (`PhoneCallTranscriptModal`) integrado directamente en cada recado con `call_id`
 *   para que el Manager en la PC de tienda lea la transcripción completa de la conversación antes de atender o devolver la llamada.
 */

'use client'

import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useLanguage } from '@/lib/i18n'
import { createClient } from '@/lib/supabase-client'
import { formatCustomerStoreName, resolveCustomerStoreMeta } from '@/lib/customer-store-names'
import { formatStoreDisplayName, stripStoreNumberTokensInText } from '@/lib/store-display'
import { getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner'
import PhoneCallTranscriptModal, {
  type TranscriptCallbackContextMeta,
} from '@/components/PhoneCallTranscriptModal'
import { PhoneCall, CheckCircle2, AlertTriangle, Copy, Check, ShoppingBag, KeyRound, MessageSquareText, X } from 'lucide-react'

const STORE_ID_BY_CODE: Record<string, number> = {
  RIALTO: 1,
  WCOVINA: 3,
  AZUSA: 4,
  LABROADWY: 5,
  LABROADWAY: 5,
  LACENTRAL: 6,
  SLAUSON: 7,
  HOLLYWOOD: 8,
  SANTAANA: 9,
  LAPUENTE: 10,
  HPARK: 11,
  NORWALK: 12,
  BELL: 13,
  LYNWOOD: 14,
  SOUTHGATE: 15,
  DOWNEY: 16
}

interface CallbackAlert {
  id: string
  call_id?: string | null
  store_id: number
  origin_store_id?: number | null
  source?: string
  caller_name: string
  caller_phone: string
  caller_type: string
  urgency: string
  reason_category: string
  reason_summary: string
  ticket_or_order_number: string | null
  business_date?: string | null
  supervisor_escalated_at?: string | null
  created_at: string
}

const KNOWN_REASON_CATEGORIES = new Set([
  'safety_emergency',
  'food_safety',
  'catering_lead',
  'condiments_note',
  'wrong_store_order',
  'delivery_issue',
  'missing_or_wrong_item',
  'lost_item',
  'employee_callout',
  'vendor_arrival',
  'billing_refund',
  'other'
])

const RESOLUTION_OUTCOME_CHIPS = [
  { id: 'called_resolved', key: 'phone_agent.outcome_called_resolved' },
  { id: 'replacement_authorized', key: 'phone_agent.outcome_replacement_authorized' },
  { id: 'voicemail_left', key: 'phone_agent.outcome_voicemail_left' },
  { id: 'already_resolved_in_store', key: 'phone_agent.outcome_already_resolved_in_store' },
  { id: 'duplicate_or_na', key: 'phone_agent.outcome_duplicate_or_na' }
] as const

function getLocalBusinessDateYmdLA(date: Date = new Date()): string {
  try {
    // Día laboral Tacos Gavilan: 06:00 AM a 05:59 AM America/Los_Angeles (restar 6h antes de proyectar fecha LA)
    const shifted = new Date(date.getTime() - 6 * 60 * 60 * 1000)
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(shifted)
    const y = parts.find((p) => p.type === 'year')?.value || ''
    const m = parts.find((p) => p.type === 'month')?.value || ''
    const d = parts.find((p) => p.type === 'day')?.value || ''
    if (y && m && d) return `${y}-${m}-${d}`
  } catch {}
  return new Date().toISOString().slice(0, 10)
}

function isCondimentPackingAlert(cb: CallbackAlert): boolean {
  return String(cb?.reason_category || '').toLowerCase() === 'condiments_note'
}

const POLL_INTERVAL_OPEN_MS = 60_000
const POLL_INTERVAL_CLOSED_MS = 300_000

export function getCallbackPollIntervalMs(now: Date = new Date()): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(now)
    let hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '12')
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
    if (hour === 24) hour = 0
    const totalMinutes = hour * 60 + minute
    // Horario cerrado: 4:15 AM (255 min) hasta 6:59 AM (419 min) America/Los_Angeles
    const isClosedHours = totalMinutes >= 4 * 60 + 15 && totalMinutes < 7 * 60
    return isClosedHours ? POLL_INTERVAL_CLOSED_MS : POLL_INTERVAL_OPEN_MS
  } catch {
    return POLL_INTERVAL_OPEN_MS
  }
}

export default function PhoneCallbackAlertBanner({
  storeCode,
  ready = true,
  includeSimulator = false,
  soundEnabled = true
}: {
  storeCode: string
  ready?: boolean
  includeSimulator?: boolean
  soundEnabled?: boolean
}) {
  const { language, t } = useLanguage()
  const normalizedCode = String(storeCode || '').trim().toUpperCase()
  const storeId = STORE_ID_BY_CODE[normalizedCode] || resolveCustomerStoreMeta(normalizedCode)?.id || null

  const [pendingCallbacks, setPendingCallbacks] = useState<CallbackAlert[]>([])
  const [paginationMeta, setPaginationMeta] = useState<{
    criticalPendingReturned: number
    criticalPendingTotal: number
    criticalPendingTruncated: boolean
    pendingReturned: number
    pendingTotal: number
    pendingTruncated: boolean
  } | null>(null)
  const supabase = useMemo(() => createClient(), [])
  const [resolvingId, setResolvingId] = useState<string | null>(null)
  const [notesById, setNotesById] = useState<Record<string, string>>({})
  const [outcomeById, setOutcomeById] = useState<Record<string, string>>({})
  const [pinById, setPinById] = useState<Record<string, string>>({})
  const [todayBusinessDate, setTodayBusinessDate] = useState<string>(() => getLocalBusinessDateYmdLA())
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [copiedPhoneId, setCopiedPhoneId] = useState<string | null>(null)
  const [activeTranscript, setActiveTranscript] = useState<{
    callId: string
    meta: TranscriptCallbackContextMeta
  } | null>(null)

  const resolvingRef = useRef(false)
  const copiedPhoneTimerRef = useRef<number | null>(null)
  const fetchAbortRef = useRef<AbortController | null>(null)
  const fetchSeqRef = useRef(0)
  const consecutivePollErrorsRef = useRef(0)
  const seenIdsRef = useRef<Set<string>>(new Set())
  const initializedStoreRef = useRef<number | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const pendingInitialChimeRef = useRef(false)
  const pendingChimeModeRef = useRef<'manager' | 'packing'>('manager')
  const pendingCountRef = useRef(0)
  pendingCountRef.current = pendingCallbacks.length
  const activeStoreIdRef = useRef<number | null>(storeId)
  activeStoreIdRef.current = storeId
  const activeIncludeSimRef = useRef<boolean>(includeSimulator)
  activeIncludeSimRef.current = includeSimulator

  const getAuthHeaders = useCallback((): Record<string, string> => {
    return {
      ...getTabletNoCacheHeaders(),
      'Content-Type': 'application/json',
    }
  }, [])

  const queueDeferredChime = useCallback((mode: 'manager' | 'packing') => {
    // Nunca degradar un aviso diferido de gerente ('manager') a uno suave de empaque ('packing')
    if (!pendingInitialChimeRef.current || mode === 'manager') {
      pendingChimeModeRef.current = mode
    }
    pendingInitialChimeRef.current = true
  }, [])

  const playCallbackChime = useCallback(
    async (mode: 'manager' | 'packing' = 'manager') => {
      if (!soundEnabled) {
        pendingInitialChimeRef.current = false
        return
      }
      try {
        if (typeof window === 'undefined') return
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
        if (!AudioCtx) return
        if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
          audioCtxRef.current = new AudioCtx()
        }
        const ctx = audioCtxRef.current
        const st = String(ctx.state || '')
        if (st === 'suspended' || st === 'interrupted') {
          await ctx.resume().catch(() => {})
        }
        if (ctx.state !== 'running') {
          // Autoplay restringido antes del primer gesto: encolar aviso acústico inicial para reproducirlo al primer toque/clic
          queueDeferredChime(mode)
          return
        }
        pendingInitialChimeRef.current = false
        const gainLevel = mode === 'packing' ? 0.07 : 0.12
        const playTone = (freq: number, startOffset: number, duration: number) => {
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.type = 'sine'
          osc.frequency.value = freq
          gain.gain.setValueAtTime(gainLevel, ctx.currentTime + startOffset)
          gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startOffset + duration)
          osc.connect(gain)
          gain.connect(ctx.destination)
          osc.start(ctx.currentTime + startOffset)
          osc.stop(ctx.currentTime + startOffset + duration)
        }
        if (mode === 'packing') {
          playTone(659.25, 0, 0.15)
          playTone(880, 0.16, 0.2)
        } else {
          playTone(880, 0, 0.18)
          playTone(1174.66, 0.2, 0.24)
        }
      } catch {
        queueDeferredChime(mode)
      }
    },
    [queueDeferredChime, soundEnabled]
  )

  // Si la página cargó con recados pendientes pero el navegador bloqueó el AudioContext hasta el primer clic/toque, sonar al desbloquear
  useEffect(() => {
    if (typeof window === 'undefined') return
    const unlockAndPlayDeferred = () => {
      if (pendingInitialChimeRef.current && pendingCountRef.current > 0) {
        void playCallbackChime(pendingChimeModeRef.current)
      }
    }
    window.addEventListener('pointerdown', unlockAndPlayDeferred, { passive: true })
    window.addEventListener('keydown', unlockAndPlayDeferred, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', unlockAndPlayDeferred)
      window.removeEventListener('keydown', unlockAndPlayDeferred)
    }
  }, [playCallbackChime])

  useEffect(() => {
    return () => {
      if (copiedPhoneTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(copiedPhoneTimerRef.current)
        copiedPhoneTimerRef.current = null
      }
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        void audioCtxRef.current.close().catch(() => {})
        audioCtxRef.current = null
      }
    }
  }, [])

  const fetchPending = useCallback(async () => {
    const targetStoreId = storeId
    const targetIncludeSim = includeSimulator
    if (!ready || !targetStoreId) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return

    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort()
    }
    const ctrl = new AbortController()
    fetchAbortRef.current = ctrl
    const seq = ++fetchSeqRef.current
    const simQuery = targetIncludeSim ? '&includeSimulator=true' : ''

    try {
      const res = await fetch(
        `/api/phone/dashboard?callbacksOnly=true&storeId=${targetStoreId}&status=pending${simQuery}`,
        {
          headers: getAuthHeaders(),
          credentials: 'same-origin',
          cache: 'no-store',
          signal: ctrl.signal
        }
      )
      if (!res.ok) {
        if (
          activeStoreIdRef.current !== targetStoreId ||
          activeIncludeSimRef.current !== targetIncludeSim ||
          seq !== fetchSeqRef.current
        ) {
          return
        }
        consecutivePollErrorsRef.current += 1
        if (res.status === 401 || res.status === 403 || consecutivePollErrorsRef.current >= 2) {
          setErrorMsg(t('phone_agent.dashboard_load_error'))
        }
        return
      }
      const data = await res.json()
      if (
        activeStoreIdRef.current !== targetStoreId ||
        activeIncludeSimRef.current !== targetIncludeSim ||
        seq !== fetchSeqRef.current
      ) {
        return
      }
      consecutivePollErrorsRef.current = 0
      setErrorMsg(null)

      const list: CallbackAlert[] = Array.isArray(data.callbacks) ? data.callbacks : []

      let hasBrandNewManager = false
      let hasBrandNewPacking = false
      const wasInitializedForStore = initializedStoreRef.current === targetStoreId
      for (const item of list) {
        if (!seenIdsRef.current.has(item.id)) {
          seenIdsRef.current.add(item.id)
          if (isCondimentPackingAlert(item)) {
            hasBrandNewPacking = true
          } else {
            hasBrandNewManager = true
          }
        }
      }
      initializedStoreRef.current = targetStoreId

      if (list.length === 0) {
        pendingInitialChimeRef.current = false
      } else {
        const hasAnyManager = list.some((item) => !isCondimentPackingAlert(item))
        if ((!wasInitializedForStore && hasAnyManager) || hasBrandNewManager) {
          void playCallbackChime('manager')
        } else if ((!wasInitializedForStore && list.length > 0) || hasBrandNewPacking) {
          void playCallbackChime('packing')
        }
      }

      if (typeof data?.todayBusinessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.todayBusinessDate)) {
        setTodayBusinessDate(data.todayBusinessDate)
      } else {
        setTodayBusinessDate(getLocalBusinessDateYmdLA())
      }
      setPendingCallbacks(list)
      setPaginationMeta(data?.callbacksPagination || null)
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      // Ignorar intermitencias de red temporales
    }
  }, [ready, storeId, includeSimulator, getAuthHeaders, playCallbackChime, t])

  // Limpiar estado y abortar polling previo al cambiar de tienda, modo Vista Previa Admin o mientras `ready` sea falso
  useEffect(() => {
    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort()
      fetchAbortRef.current = null
    }
    fetchSeqRef.current += 1
    consecutivePollErrorsRef.current = 0
    setPendingCallbacks([])
    setPaginationMeta(null)
    setErrorMsg(null)
    setActiveTranscript(null)
    seenIdsRef.current.clear()
    initializedStoreRef.current = null
    pendingInitialChimeRef.current = false
    return () => {
      if (fetchAbortRef.current) {
        fetchAbortRef.current.abort()
        fetchAbortRef.current = null
      }
    }
  }, [storeId, ready, includeSimulator])

  // Polling autenticado adaptativo (60s abierto 7:00 AM–4:14 AM LA, 300s cierre 4:15 AM–6:59 AM LA)
  // + recarga inmediata al volver a la pestaña o recuperar red
  useEffect(() => {
    if (!ready || !storeId) return

    let cancelled = false
    let timerId: ReturnType<typeof setTimeout> | null = null

    const scheduleNext = () => {
      if (cancelled) return
      if (timerId !== null) clearTimeout(timerId)
      timerId = setTimeout(() => {
        if (cancelled) return
        void fetchPending()
        scheduleNext()
      }, getCallbackPollIntervalMs())
    }

    void fetchPending()
    scheduleNext()

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void fetchPending()
        scheduleNext()
      }
    }
    const handleOnline = () => {
      void fetchPending()
      scheduleNext()
    }

    document.addEventListener('visibilitychange', handleVisibility)
    window.addEventListener('online', handleOnline)

    return () => {
      cancelled = true
      if (timerId !== null) clearTimeout(timerId)
      document.removeEventListener('visibilitychange', handleVisibility)
      window.removeEventListener('online', handleOnline)
    }
  }, [ready, storeId, fetchPending])

  // Despertar instantáneo (< 500 ms) vía Supabase Realtime Broadcast sin PII cuando entra o se cierra un recado
  useEffect(() => {
    if (!ready || !storeId) return
    let disposed = false
    const channel = supabase
      .channel(`phone-callbacks-alert-${storeId}`, {
        config: { broadcast: { self: false } }
      })
      .on('broadcast', { event: 'phone_callback_alert' }, () => {
        if (disposed) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void fetchPending()
      })
      .on('broadcast', { event: 'callback_created' }, () => {
        if (disposed) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void fetchPending()
      })
      .on('broadcast', { event: 'callback_updated' }, () => {
        if (disposed) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void fetchPending()
      })
      .subscribe()

    return () => {
      disposed = true
      void supabase.removeChannel(channel)
    }
  }, [ready, storeId, supabase, fetchPending])

  // Booleano primitivo estable para que el polling cada 15s jamás reinicie el temporizador de 45s
  const hasHighUrgencyManagerCallback = useMemo(
    () =>
      pendingCallbacks.some((c) => {
        if (isCondimentPackingAlert(c)) return false
        const u = String(c.urgency || '').toLowerCase()
        return u === 'critical' || u === 'urgent' || u === 'high'
      }),
    [pendingCallbacks]
  )

  // Recordatorio acústico cada 45s únicamente para recados urgentes/críticos del Gerente (nunca para notas de condimentos ni pestañas silenciadas/secundarias)
  useEffect(() => {
    if (!hasHighUrgencyManagerCallback || !soundEnabled) return
    const reminder = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void playCallbackChime('manager')
      }
    }, 45000)
    return () => clearInterval(reminder)
  }, [hasHighUrgencyManagerCallback, soundEnabled, playCallbackChime])

  const { managerCallbacks, condimentNotes } = useMemo(() => {
    const mgr: CallbackAlert[] = []
    const cond: CallbackAlert[] = []
    for (const cb of pendingCallbacks) {
      if (isCondimentPackingAlert(cb)) cond.push(cb)
      else mgr.push(cb)
    }
    return { managerCallbacks: mgr, condimentNotes: cond }
  }, [pendingCallbacks])

  const getCallerTypeLabel = (callerType: string): string => {
    const norm = String(callerType || '').toLowerCase()
    if (norm === 'employee') return t('phone_agent.caller_type_employee')
    if (norm === 'vendor') return t('phone_agent.caller_type_vendor')
    if (norm === 'delivery_driver') return t('phone_agent.caller_type_driver')
    if (norm === 'corporate') return t('phone_agent.caller_type_corporate')
    return t('phone_agent.caller_type_customer')
  }

  const getUrgencyLabel = (urgency: string): string => {
    const norm = String(urgency || '').toLowerCase()
    if (norm === 'critical') return t('phone_agent.urgency_critical')
    if (norm === 'urgent') return t('phone_agent.urgency_urgent')
    if (norm === 'high') return t('phone_agent.urgency_high')
    return t('phone_agent.urgency_normal')
  }

  const getReasonCategoryLabel = (category: string): string => {
    const norm = String(category || '').toLowerCase()
    if (norm === 'general') return t('phone_agent.reason_other')
    return KNOWN_REASON_CATEGORIES.has(norm) ? t(`phone_agent.reason_${norm}`) : ''
  }

  const copyPhoneText = (id: string, phoneText: string) => {
    const markCopied = () => {
      setCopiedPhoneId(id)
      if (copiedPhoneTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(copiedPhoneTimerRef.current)
      }
      if (typeof window !== 'undefined') {
        copiedPhoneTimerRef.current = window.setTimeout(() => {
          setCopiedPhoneId((cur) => (cur === id ? null : cur))
          copiedPhoneTimerRef.current = null
        }, 1800)
      }
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(phoneText)
        .then(markCopied)
        .catch(() => {
          try {
            const ta = document.createElement('textarea')
            ta.value = phoneText
            ta.style.position = 'fixed'
            ta.style.opacity = '0'
            document.body.appendChild(ta)
            ta.select()
            const ok = document.execCommand('copy')
            document.body.removeChild(ta)
            if (ok) markCopied()
          } catch {}
        })
      return
    }
    try {
      const ta = document.createElement('textarea')
      ta.value = phoneText
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      if (ok) markCopied()
    } catch {}
  }

  const handleUpdateCallbackStatus = async (
    cb: CallbackAlert,
    targetStatus: 'resolved' | 'dismissed',
    e: React.MouseEvent
  ) => {
    e.stopPropagation()
    if (resolvingRef.current || resolvingId) return

    const id = cb.id
    const pin = (pinById[id] || '').trim()
    if (!/^\d{4}$/.test(pin)) {
      setErrorMsg(t('phone_agent.pin_required_err'))
      return
    }

    const selectedOutcome = (outcomeById[id] || '').trim()
    const note = (notesById[id] || '').trim()
    const isPacking = isCondimentPackingAlert(cb)
    const urgencyNorm = String(cb.urgency || '').toLowerCase()
    const needsOutcomeOrNote =
      !isPacking && (urgencyNorm === 'critical' || urgencyNorm === 'urgent' || urgencyNorm === 'high')

    if (needsOutcomeOrNote && !selectedOutcome && note.length < 6) {
      setErrorMsg(t('phone_agent.outcome_required_high_err'))
      return
    }

    const targetStoreAtClick = activeStoreIdRef.current
    const targetIncludeSimAtClick = activeIncludeSimRef.current
    resolvingRef.current = true
    setResolvingId(id)
    setErrorMsg(null)
    try {
      const res = await fetch('/api/phone/dashboard', {
        method: 'PATCH',
        headers: getAuthHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({
          entity: 'callback_request',
          id,
          status: targetStatus,
          client_source: 'store_banner',
          employee_pin: pin,
          ...(selectedOutcome ? { resolution_outcome: selectedOutcome } : {}),
          ...(note ? { resolution_notes: note } : {})
        })
      })
      if (!res.ok) {
        const errData = await res.json().catch(() => null)
        if (
          activeStoreIdRef.current === targetStoreAtClick &&
          activeIncludeSimRef.current === targetIncludeSimAtClick
        ) {
          if (errData?.code === 'INVALID_PIN') {
            setErrorMsg(t('phone_agent.pin_invalid_err'))
          } else if (errData?.code === 'PIN_REQUIRED') {
            setErrorMsg(t('phone_agent.pin_required_err'))
          } else if (errData?.code === 'OUTCOME_OR_NOTE_REQUIRED') {
            setErrorMsg(t('phone_agent.outcome_required_high_err'))
          } else {
            setErrorMsg(errData?.error || t('phone_agent.banner_resolve_error'))
          }
        }
        return
      }
      setNotesById((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
      setOutcomeById((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
      setPinById((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
      // Solo mutar lista o re-consultar si seguimos en la misma sucursal/modo (evita abortar el polling de una tienda nueva)
      if (
        activeStoreIdRef.current === targetStoreAtClick &&
        activeIncludeSimRef.current === targetIncludeSimAtClick
      ) {
        setPendingCallbacks((prev) => prev.filter((c) => c.id !== id))
        void fetchPending()
      }
    } catch {
      if (
        activeStoreIdRef.current === targetStoreAtClick &&
        activeIncludeSimRef.current === targetIncludeSimAtClick
      ) {
        setErrorMsg(t('phone_agent.banner_resolve_error'))
      }
    } finally {
      resolvingRef.current = false
      setResolvingId(null)
    }
  }

  if (!ready || !storeId || (pendingCallbacks.length === 0 && !errorMsg)) return null

  const renderBannerRow = (cb: CallbackAlert, variant: 'manager' | 'packing') => {
    const isPacking = variant === 'packing'
    const reasonLabel = getReasonCategoryLabel(cb.reason_category)
    const isCrossStore = Boolean(cb.origin_store_id && Number(cb.origin_store_id) !== Number(cb.store_id))
    const originLabel = isCrossStore
      ? formatCustomerStoreName(Number(cb.origin_store_id), language === 'en' ? 'en' : 'es')
      : ''
    const cleanPhoneDigits = String(cb.caller_phone || '').replace(/\D/g, '')
    const hasDialablePhone = cleanPhoneDigits.length >= 7
    const isNoTicket = Boolean(cb.ticket_or_order_number && /\bsin\s+ticket\b/i.test(cb.ticket_or_order_number))
    const cbBusinessDate =
      (cb.business_date && /^\d{4}-\d{2}-\d{2}$/.test(cb.business_date) ? cb.business_date : '') ||
      (cb.created_at ? getLocalBusinessDateYmdLA(new Date(cb.created_at)) : '')
    const isPrevBusinessDay = Boolean(cbBusinessDate && todayBusinessDate && cbBusinessDate < todayBusinessDate)
    const selectedOutcome = outcomeById[cb.id] || ''
    const cardTone = isPacking
      ? 'bg-sky-800/60 border-sky-400/45'
      : 'bg-rose-700/60 border-rose-400/40'
    const iconTone = isPacking ? 'bg-white text-sky-700' : 'bg-white text-rose-600 animate-pulse'
    const inputTone = isPacking
      ? 'bg-sky-900/55 border-sky-300/40 placeholder-sky-200/75'
      : 'bg-rose-900/50 border-rose-300/40 placeholder-rose-200/75'
    const btnTone = isPacking ? 'text-sky-800 hover:bg-sky-50' : 'text-rose-700 hover:bg-rose-50'

    return (
      <div key={cb.id} className={`flex flex-col gap-2 rounded-xl px-3.5 py-2.5 border ${cardTone}`}>
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <span className={`p-1.5 rounded-lg shrink-0 mt-0.5 ${iconTone}`}>
              {isPacking ? <ShoppingBag size={16} /> : <PhoneCall size={16} />}
            </span>
            <div className="text-xs sm:text-sm leading-snug">
              <span className="font-black uppercase tracking-wide mr-2">
                {isPacking ? `🌶️ ${t('phone_agent.banner_condiments_label')}` : `🔔 ${t('phone_agent.banner_priority_label')}`}
              </span>
              {isPrevBusinessDay && (
                <span className="inline-flex items-center px-2 py-0.5 rounded bg-amber-300 text-red-950 text-[10px] font-black uppercase mr-2 shadow-sm animate-pulse">
                  {t('phone_agent.prev_day_unattended_badge')}
                </span>
              )}
              <span className="px-1.5 py-0.5 rounded bg-white/20 text-[10px] font-black uppercase mr-2">
                {isPacking
                  ? reasonLabel || getCallerTypeLabel(cb.caller_type)
                  : `${getCallerTypeLabel(cb.caller_type)} • ${getUrgencyLabel(cb.urgency)}${reasonLabel ? ` • ${reasonLabel}` : ''}`}
              </span>
              {cb.supervisor_escalated_at && (
                <span className="px-1.5 py-0.5 rounded bg-amber-200 text-amber-950 text-[10px] font-black uppercase mr-2 shadow-sm">
                  {t('phone_agent.supervisor_escalated_badge')}
                </span>
              )}
              {isCrossStore && (
                <span className="px-1.5 py-0.5 rounded bg-white text-slate-900 text-[10px] font-black uppercase mr-2 shadow-sm">
                  ↪️ {t('phone_agent.banner_routed_from_prefix')} {originLabel || formatStoreDisplayName(cb.origin_store_id)}
                </span>
              )}
              {cb.source === 'simulator' && (
                <span className="px-1.5 py-0.5 rounded bg-amber-300 text-amber-950 text-[10px] font-black uppercase mr-2 shadow-sm">
                  {t('phone_agent.banner_sim_preview_badge')}
                </span>
              )}
              <span className="font-extrabold inline-flex items-center gap-1.5 flex-wrap">
                <span>{cb.caller_name}</span>
                {cb.caller_phone ? (
                  hasDialablePhone ? (
                    <>
                      <a
                        href={`tel:${cb.caller_phone.replace(/[^+\d]/g, '')}`}
                        onClick={(e) => e.stopPropagation()}
                        className="underline decoration-white/60 hover:opacity-85"
                      >
                        ({cb.caller_phone})
                      </a>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          copyPhoneText(cb.id, cb.caller_phone)
                        }}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/20 hover:bg-white/30 text-[10px] font-bold transition"
                      >
                        {copiedPhoneId === cb.id ? <Check size={10} /> : <Copy size={10} />}
                        {copiedPhoneId === cb.id ? t('phone_agent.banner_copied_phone') : t('phone_agent.banner_copy_phone')}
                      </button>
                    </>
                  ) : (
                    <span className="opacity-90">({cb.caller_phone})</span>
                  )
                ) : null}
              </span>
              {cb.created_at && (
                <span className="ml-2 px-1.5 py-0.5 rounded bg-black/20 text-[10px] font-bold">
                  ⏱️ {(() => {
                    const createdMs = new Date(cb.created_at).getTime()
                    const mins = Number.isFinite(createdMs) ? Math.max(0, Math.floor((Date.now() - createdMs) / 60000)) : 0
                    if (mins < 1) return t('phone_agent.banner_elapsed_now')
                    if (mins >= 60) {
                      return t('phone_agent.banner_elapsed_hr_min')
                        .replace('{h}', String(Math.floor(mins / 60)))
                        .replace('{m}', String(mins % 60))
                    }
                    return t('phone_agent.banner_elapsed_min').replace('{m}', String(mins))
                  })()}
                </span>
              )}
              <span className="mx-1.5 opacity-75">•</span>
              <span className="font-medium">{stripStoreNumberTokensInText(cb.reason_summary)}</span>
              {cb.ticket_or_order_number && (
                <span
                  className={`ml-2 px-2 py-0.5 rounded text-[11px] font-black ${
                    isNoTicket ? 'bg-amber-300 text-amber-950 shadow-sm' : 'bg-white/20'
                  }`}
                >
                  {t('phone_agent.banner_ticket_prefix')} {cb.ticket_or_order_number}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {cb.call_id && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setActiveTranscript({
                    callId: String(cb.call_id),
                    meta: {
                      callerName: cb.caller_name,
                      callerPhone: cb.caller_phone,
                      reasonSummary: cb.reason_summary,
                      ticketOrOrderNumber: cb.ticket_or_order_number,
                      badgeLabel: isPacking
                        ? reasonLabel || getCallerTypeLabel(cb.caller_type)
                        : `${getCallerTypeLabel(cb.caller_type)} • ${getUrgencyLabel(cb.urgency)}${reasonLabel ? ` • ${reasonLabel}` : ''}`,
                      targetStoreId: cb.store_id,
                      originStoreId: cb.origin_store_id ?? null,
                    },
                  })
                }}
                title={t('phone_agent.banner_view_call_tooltip')}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/20 hover:bg-white/30 border border-white/45 text-white text-xs font-extrabold shadow-2xs transition shrink-0 cursor-pointer"
              >
                <MessageSquareText size={13} />
                <span>{t('phone_agent.banner_view_call_btn')}</span>
              </button>
            )}
            <div className="relative flex items-center">
              <KeyRound size={12} className="absolute left-2 text-white/80 pointer-events-none" />
              <input
                type="password"
                inputMode="numeric"
                maxLength={4}
                value={pinById[cb.id] || ''}
                onChange={(e) =>
                  setPinById((prev) => ({
                    ...prev,
                    [cb.id]: e.target.value.replace(/\D/g, '').slice(0, 4)
                  }))
                }
                placeholder={t('phone_agent.pin_placeholder')}
                aria-label={t('phone_agent.pin_placeholder')}
                className={`w-24 pl-6 pr-2 py-1.5 rounded-lg border text-white text-xs font-black tracking-widest focus:outline-none focus:border-white ${inputTone}`}
              />
            </div>
            <input
              type="text"
              value={notesById[cb.id] || ''}
              onChange={(e) => setNotesById((prev) => ({ ...prev, [cb.id]: e.target.value.slice(0, 200) }))}
              placeholder={t('phone_agent.banner_note_placeholder')}
              className={`w-36 sm:w-44 px-2.5 py-1.5 rounded-lg border text-white text-xs focus:outline-none focus:border-white ${inputTone}`}
            />
            <button
              type="button"
              disabled={resolvingId !== null}
              onClick={(e) => void handleUpdateCallbackStatus(cb, 'resolved', e)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white disabled:opacity-60 text-xs font-black shadow-sm transition shrink-0 cursor-pointer ${btnTone}`}
            >
              <CheckCircle2 size={14} />
              {isPacking ? t('phone_agent.banner_condiments_mark_done') : t('phone_agent.callbacks_mark_resolved')}
            </button>
            <button
              type="button"
              disabled={resolvingId !== null}
              onClick={(e) => void handleUpdateCallbackStatus(cb, 'dismissed', e)}
              title={t('phone_agent.banner_dismiss_btn')}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-black/25 hover:bg-black/40 border border-white/25 disabled:opacity-60 text-white text-xs font-bold transition shrink-0 cursor-pointer"
            >
              <X size={13} />
              <span className="hidden sm:inline">{t('phone_agent.banner_dismiss_btn')}</span>
            </button>
          </div>
        </div>

        {!isPacking && (
          <div className="flex flex-wrap items-center gap-1.5 pl-0 sm:pl-9">
            <span className="text-[11px] font-extrabold text-white/90 mr-0.5">
              {t('phone_agent.outcome_label')}
            </span>
            {RESOLUTION_OUTCOME_CHIPS.map((chip) => {
              const isSelected = selectedOutcome === chip.id
              return (
                <button
                  key={chip.id}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    setOutcomeById((prev) => ({
                      ...prev,
                      [cb.id]: prev[cb.id] === chip.id ? '' : chip.id
                    }))
                  }}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-black border transition cursor-pointer ${
                    isSelected
                      ? 'bg-white text-rose-800 border-white shadow-sm'
                      : 'bg-rose-950/45 text-white border-white/30 hover:bg-rose-950/70'
                  }`}
                >
                  {t(chip.key)}
                </button>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  const truncationBanner = paginationMeta?.criticalPendingTruncated ? (
    <div className="flex items-center gap-2 bg-amber-950/90 border border-amber-300/50 rounded-lg px-3 py-1.5 text-xs font-bold text-amber-100">
      <AlertTriangle size={14} className="shrink-0" />
      <span>{t('phone_agent.callbacks_critical_truncated_warning').replace('{shown}', String(paginationMeta.criticalPendingReturned)).replace('{total}', String(paginationMeta.criticalPendingTotal))}</span>
    </div>
  ) : paginationMeta?.pendingTruncated ? (
    <div className="flex items-center gap-2 bg-black/25 border border-white/25 rounded-lg px-3 py-1.5 text-xs font-bold text-white">
      <AlertTriangle size={14} className="shrink-0" />
      <span>{t('phone_agent.callbacks_pending_truncated_warning').replace('{shown}', String(paginationMeta.pendingReturned)).replace('{total}', String(paginationMeta.pendingTotal))}</span>
    </div>
  ) : null

  return (
    <div onClick={(e) => e.stopPropagation()} className="select-text z-40">
      {pendingCallbacks.length === 0 && errorMsg && (
        <div className="bg-amber-700 text-white px-4 py-2 border-b border-amber-800 shadow-sm">
          <div className="max-w-7xl mx-auto flex items-center gap-2 text-xs font-bold">
            <AlertTriangle size={14} className="shrink-0" />
            <span>{errorMsg}</span>
          </div>
        </div>
      )}
      {managerCallbacks.length > 0 && (
        <div className="bg-rose-600 text-white px-4 py-2.5 border-b border-rose-700 shadow-md">
          <div className="max-w-7xl mx-auto flex flex-col gap-2">
            {errorMsg && (
              <div className="flex items-center gap-2 bg-rose-900/80 border border-rose-300/40 rounded-lg px-3 py-1.5 text-xs font-bold">
                <AlertTriangle size={14} className="shrink-0" />
                <span>{errorMsg}</span>
              </div>
            )}
            {truncationBanner}
            {managerCallbacks.map((cb) => renderBannerRow(cb, 'manager'))}
          </div>
        </div>
      )}
      {condimentNotes.length > 0 && (
        <div className="bg-sky-700 text-white px-4 py-2 border-b border-sky-800 shadow-sm">
          <div className="max-w-7xl mx-auto flex flex-col gap-2">
            {managerCallbacks.length === 0 && errorMsg && (
              <div className="flex items-center gap-2 bg-sky-900/80 border border-sky-300/40 rounded-lg px-3 py-1.5 text-xs font-bold">
                <AlertTriangle size={14} className="shrink-0" />
                <span>{errorMsg}</span>
              </div>
            )}
            {managerCallbacks.length === 0 && truncationBanner}
            {condimentNotes.map((cb) => renderBannerRow(cb, 'packing'))}
          </div>
        </div>
      )}
      <PhoneCallTranscriptModal
        callId={activeTranscript?.callId || null}
        contextMeta={activeTranscript?.meta || null}
        onClose={() => setActiveTranscript(null)}
      />
    </div>
  )
}
