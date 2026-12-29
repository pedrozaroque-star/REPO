/**
 * @module components/PhoneCallbackAlertBanner
 * @description Panel organizado en tiempo real de Recados Telefónicos Prioritarios (`phone_callback_requests`)
 * para la pantalla de la PC del Manager (`/order-ready-board`).
 *
 * @businessRules
 * - Cuando la Contestadora IA registra una urgencia REAL de Twilio (`source = 'twilio'`) en una sucursal
 *   (cliente reportando comida faltante, objeto olvidado, empleado reportando retardo/falta o proveedor en puerta),
 *   este componente muestra un panel organizado con aviso acústico suave en la PC del Manager de esa sucursal.
 * - Las pruebas realizadas desde el Simulador Web (`source = 'simulator'`) quedan estrictamente aisladas en el backend
 *   para las PCs operativas de sucursal; únicamente cuando un `Admin` activa la **Vista Previa Admin** (`includeSimulator = true`,
 *   validado con `isGlobalAdmin` en el servidor) se visualizan aquí etiquetadas claramente como `SIMULADOR (VISTA PREVIA ADMIN)`.
 * - Espera a `ready === true` antes de consultar al servidor para evitar fugas fugaces de tienda por defecto antes de
 *   resolver `/api/order-ready/my-stores`.
 * - Organización visual nativa SM TEG (`.agents/rules/ui-design-native-teg.md`):
 *   * Cabecera maestra única con contador total, separación operativa entre **Turno de hoy** (`business_date >= today`)
 *     y **Rezago de días anteriores** (`business_date < today`), filtros rápidos y botón de minimizar/expandir
 *     (se re-expande automáticamente ante cualquier recado nuevo entrante).
 *   * Tarjetas limpias de alto contraste con barra lateral de prioridad (`border-l-4`), teléfono formateado `(XXX) XXX-XXXX`
 *     con copiado integrado, fecha/hora exacta de California (`America/Los_Angeles`) + tiempo transcurrido `whitespace-nowrap`,
 *     y limpieza visual de etiquetas técnicas internas (`[AUTO-RESCATE EN VIVO]`, separadores `|`).
 *   * Flujo progresivo de atención por tarjeta: botón `Ver llamada` (transcripción completa) + botón `Atender` que despliega
 *     únicamente en la tarjeta activa el Paso 1 (`Resultado de atención`) y Paso 2 (`PIN 4 díg` + `Nota opcional` + `Marcar Atendido` / `Descartar`),
 *     evitando saturar `/order-ready-board` con decenas de controles simultáneos.
 *
 * @dataFlow
 * - Polling autenticado adaptativo (`60s` en horario operativo `7:00 AM - 4:14 AM America/Los_Angeles`,
 *   `300s` en cierre `4:15 AM - 6:59 AM LA`) sobre `GET /api/phone/dashboard?callbacksOnly=true&storeId=X&status=pending`
 *   con soporte de `getTabletNoCacheHeaders()`, Realtime Broadcast (`phone-callbacks-alert-${storeId}`) `< 500 ms`
 *   -> Renderiza panel organizado -> `PATCH /api/phone/dashboard` (`entity: 'callback_request'`, `status: 'resolved' | 'dismissed'`).
 *
 * @notes
 * - Con RLS estricto activo en `phone_callback_requests` (para proteger PII de clientes), la sincronización se realiza
 *   vía endpoint autenticado + despertar Realtime Broadcast sin PII.
 * - 100% bilingüe mediante `useLanguage()` (`t('phone_agent.*')`).
 * - Aviso acústico inicial y recordatorio cada 45s para urgencias altas/críticas (derivado como booleano estable).
 */

'use client'

import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useLanguage } from '@/lib/i18n'
import { createClient } from '@/lib/supabase-client'
import { formatCustomerStoreName, resolveCustomerStoreMeta } from '@/lib/customer-store-names'
import { formatStoreDisplayName, stripStoreNumberTokensInText } from '@/lib/store-display'
import { getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner'
import { getCallbackStepLockState, validateCallbackResolutionInput } from '@/lib/phone-callback-validation'
import PhoneCallTranscriptModal, {
  type TranscriptCallbackContextMeta,
} from '@/components/PhoneCallTranscriptModal'
import {
  PhoneCall,
  CheckCircle2,
  AlertTriangle,
  Copy,
  Check,
  ShoppingBag,
  KeyRound,
  MessageSquareText,
  ChevronDown,
  ChevronUp,
  Clock,
  X,
} from 'lucide-react'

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
  DOWNEY: 16,
}

export interface CallbackAlert {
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
  transcript_viewed_at?: string | null
  contact_started_at?: string | null
  contact_started_by?: string | null
  attempt_count?: number | null
  next_followup_at?: string | null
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
  'other',
])

const RESOLUTION_OUTCOME_CHIPS = [
  { id: 'called_resolved', key: 'phone_agent.outcome_called_resolved' },
  { id: 'replacement_authorized', key: 'phone_agent.outcome_replacement_authorized' },
  { id: 'voicemail_left', key: 'phone_agent.outcome_voicemail_left' },
  { id: 'already_resolved_in_store', key: 'phone_agent.outcome_already_resolved_in_store' },
  { id: 'duplicate_or_na', key: 'phone_agent.outcome_duplicate_or_na' },
] as const

const SHOW_INITIAL_CAP = 3

export function getLocalBusinessDateYmdLA(date: Date = new Date()): string {
  try {
    // Día laboral Tacos Gavilan: 06:00 AM a 05:59 AM America/Los_Angeles (restar 6h antes de proyectar fecha LA)
    const shifted = new Date(date.getTime() - 6 * 60 * 60 * 1000)
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(shifted)
    const y = parts.find((p) => p.type === 'year')?.value || ''
    const m = parts.find((p) => p.type === 'month')?.value || ''
    const d = parts.find((p) => p.type === 'day')?.value || ''
    if (y && m && d) return `${y}-${m}-${d}`
  } catch {}
  return new Date().toISOString().slice(0, 10)
}

export function getCallbackBusinessDateLA(
  cb: Pick<CallbackAlert, 'business_date' | 'created_at'>
): string {
  if (cb.business_date && /^\d{4}-\d{2}-\d{2}$/.test(cb.business_date)) {
    return cb.business_date
  }
  if (cb.created_at) {
    const dt = new Date(cb.created_at)
    if (Number.isFinite(dt.getTime())) return getLocalBusinessDateYmdLA(dt)
  }
  return ''
}

export function formatDisplayUsPhone(raw: string): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  const digits = trimmed.replace(/\D/g, '')
  if (digits.length === 11 && digits.startsWith('1')) {
    const d = digits.slice(1)
    return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`
  }
  return trimmed
}

export function formatCleanCallbackSummary(raw: string): string {
  const strippedStore = stripStoreNumberTokensInText(String(raw || ''))
  const withoutTechTags = strippedStore
    .replace(/\[\s*(?:AUTO-RESCATE(?:\s+EN\s+VIVO|\s+IA)?|LIVE\s+AUTO-RESCUE)\s*\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const segments = withoutTechTags
    .split(/\s*\|\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
  return segments.join(' • ')
}

export function formatCallTimestampLA(
  iso: string,
  isPrevBusinessDay: boolean,
  lang: 'es' | 'en',
  todayLabel: string
): string {
  if (!iso) return ''
  const dt = new Date(iso)
  if (!Number.isFinite(dt.getTime())) return ''
  try {
    const locale = lang === 'en' ? 'en-US' : 'es-MX'
    const timeStr = new Intl.DateTimeFormat(locale, {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(dt)
    if (!isPrevBusinessDay) {
      return `${todayLabel}, ${timeStr}`
    }
    const dateStr = new Intl.DateTimeFormat(locale, {
      timeZone: 'America/Los_Angeles',
      day: 'numeric',
      month: 'short',
    })
      .format(dt)
      .replace(/\.$/, '')
    return `${dateStr}, ${timeStr}`
  } catch {
    return ''
  }
}

function urgencySortRank(urgency: string): number {
  const u = String(urgency || '').toLowerCase()
  if (u === 'critical') return 0
  if (u === 'urgent') return 1
  if (u === 'high') return 2
  return 3
}

export function sortAndPartitionManagerCallbacks(
  list: CallbackAlert[],
  todayBusinessDate: string
): {
  todayList: CallbackAlert[]
  prevDaysList: CallbackAlert[]
  orderedAll: CallbackAlert[]
  highPriorityCount: number
} {
  const todayList: CallbackAlert[] = []
  const prevDaysList: CallbackAlert[] = []
  let highPriorityCount = 0

  for (const cb of list) {
    const u = String(cb.urgency || '').toLowerCase()
    if (u === 'critical' || u === 'urgent' || u === 'high') {
      highPriorityCount += 1
    }
    const cbDate = getCallbackBusinessDateLA(cb)
    const isPrev = Boolean(cbDate && todayBusinessDate && cbDate < todayBusinessDate)
    if (isPrev) prevDaysList.push(cb)
    else todayList.push(cb)
  }

  const cmp = (a: CallbackAlert, b: CallbackAlert) => {
    const ua = urgencySortRank(a.urgency)
    const ub = urgencySortRank(b.urgency)
    if (ua !== ub) return ua - ub
    return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
  }

  todayList.sort(cmp)
  prevDaysList.sort(cmp)

  return {
    todayList,
    prevDaysList,
    orderedAll: [...todayList, ...prevDaysList],
    highPriorityCount,
  }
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
      hour12: false,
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
  soundEnabled = true,
  isDark = false,
}: {
  storeCode: string
  ready?: boolean
  includeSimulator?: boolean
  soundEnabled?: boolean
  isDark?: boolean
}) {
  const { language, t } = useLanguage()
  const lang: 'es' | 'en' = language === 'en' ? 'en' : 'es'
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
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [dayFilter, setDayFilter] = useState<'all' | 'today' | 'prev'>('all')
  const [isCollapsed, setIsCollapsed] = useState(false)
  const [showAllCards, setShowAllCards] = useState(false)
  const [notesById, setNotesById] = useState<Record<string, string>>({})
  const [outcomeById, setOutcomeById] = useState<Record<string, string>>({})
  const [pinById, setPinById] = useState<Record<string, string>>({})
  const [cardErrorById, setCardErrorById] = useState<Record<string, string>>({})
  const [todayBusinessDate, setTodayBusinessDate] = useState<string>(() => getLocalBusinessDateYmdLA())
  const [pollErrorMsg, setPollErrorMsg] = useState<string | null>(null)
  const [copiedPhoneId, setCopiedPhoneId] = useState<string | null>(null)
  const [lockNowMs, setLockNowMs] = useState<number>(() => Date.now())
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
          signal: ctrl.signal,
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
          setPollErrorMsg(t('phone_agent.dashboard_load_error'))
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
      setPollErrorMsg(null)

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

      if (hasBrandNewManager && wasInitializedForStore) {
        // Si estaba minimizado y llega un nuevo recado en vivo, re-expandir de inmediato
        setIsCollapsed(false)
      }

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
    }
  }, [ready, storeId, includeSimulator, getAuthHeaders, playCallbackChime, t])

  useEffect(() => {
    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort()
      fetchAbortRef.current = null
    }
    fetchSeqRef.current += 1
    consecutivePollErrorsRef.current = 0
    setPendingCallbacks([])
    setPaginationMeta(null)
    setPollErrorMsg(null)
    setCardErrorById({})
    setExpandedId(null)
    setDayFilter('all')
    setIsCollapsed(false)
    setShowAllCards(false)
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

  useEffect(() => {
    if (!ready || !storeId) return
    let disposed = false
    const channel = supabase
      .channel(`phone-callbacks-alert-${storeId}`, {
        config: { broadcast: { self: false } },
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

  const hasHighUrgencyManagerCallback = useMemo(
    () =>
      pendingCallbacks.some((c) => {
        if (isCondimentPackingAlert(c)) return false
        const u = String(c.urgency || '').toLowerCase()
        return u === 'critical' || u === 'urgent' || u === 'high'
      }),
    [pendingCallbacks]
  )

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

  const { todayList, prevDaysList, orderedAll, highPriorityCount } = useMemo(
    () => sortAndPartitionManagerCallbacks(managerCallbacks, todayBusinessDate),
    [managerCallbacks, todayBusinessDate]
  )

  const hasBothDayBuckets = todayList.length > 0 && prevDaysList.length > 0
  const effectiveDayFilter: 'all' | 'today' | 'prev' =
    dayFilter === 'today' && todayList.length === 0
      ? 'all'
      : dayFilter === 'prev' && prevDaysList.length === 0
        ? 'all'
        : dayFilter

  const filteredManagerList =
    effectiveDayFilter === 'today'
      ? todayList
      : effectiveDayFilter === 'prev'
        ? prevDaysList
        : orderedAll

  const visibleManagerList = useMemo(() => {
    if (showAllCards || filteredManagerList.length <= SHOW_INITIAL_CAP) {
      return filteredManagerList
    }
    const base = filteredManagerList.slice(0, SHOW_INITIAL_CAP)
    if (expandedId && !base.some((c) => c.id === expandedId)) {
      const activeExtra = filteredManagerList.find((c) => c.id === expandedId)
      if (activeExtra) return [...base, activeExtra]
    }
    return base
  }, [filteredManagerList, showAllCards, expandedId])

  const hiddenManagerCount = Math.max(0, filteredManagerList.length - visibleManagerList.length)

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
    if (norm === 'high') return t('phone_agent.banner_urgency_high_pill')
    return t('phone_agent.banner_urgency_normal_pill')
  }

  const getReasonCategoryLabel = (category: string): string => {
    const norm = String(category || '').toLowerCase()
    if (norm === 'general') return t('phone_agent.reason_other')
    return KNOWN_REASON_CATEGORIES.has(norm) ? t(`phone_agent.reason_${norm}`) : ''
  }

  const formatElapsedText = (iso: string): string => {
    if (!iso) return ''
    const createdMs = new Date(iso).getTime()
    if (!Number.isFinite(createdMs)) return ''
    const mins = Math.max(0, Math.floor((Date.now() - createdMs) / 60000))
    if (mins < 1) return t('phone_agent.banner_elapsed_now')
    if (mins >= 60) {
      return t('phone_agent.banner_elapsed_hr_min')
        .replace('{h}', String(Math.floor(mins / 60)))
        .replace('{m}', String(mins % 60))
    }
    return t('phone_agent.banner_elapsed_min').replace('{m}', String(mins))
  }

  const setCardError = (id: string, msg: string | null) => {
    setCardErrorById((prev) => {
      if (!msg) {
        if (!prev[id]) return prev
        const next = { ...prev }
        delete next[id]
        return next
      }
      return { ...prev, [id]: msg }
    })
  }

  const hasActiveCountdown = pendingCallbacks.some((cb) => {
    const ls = getCallbackStepLockState({
      callId: cb.call_id,
      urgency: cb.urgency,
      reasonCategory: isCondimentPackingAlert(cb) ? 'condiments_note' : cb.reason_category,
      transcriptViewedAt: cb.transcript_viewed_at,
      contactStartedAt: cb.contact_started_at,
      attemptCount: cb.attempt_count,
      nextFollowupAt: cb.next_followup_at,
      nowMs: lockNowMs,
    })
    return ls.waitSecondsRemaining > 0 || ls.voicemailRetryWaitMin > 0
  })

  useEffect(() => {
    if (!hasActiveCountdown || typeof window === 'undefined') return
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      setLockNowMs(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [hasActiveCountdown])

  const persistCallbackAction = (id: string, action: 'mark_transcript_viewed' | 'start_contact') => {
    const nowIso = new Date().toISOString()
    setLockNowMs(Date.now())
    setPendingCallbacks((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c
        if (action === 'mark_transcript_viewed' && !c.transcript_viewed_at) {
          return { ...c, transcript_viewed_at: nowIso }
        }
        if (action === 'start_contact' && !c.contact_started_at) {
          return { ...c, contact_started_at: nowIso }
        }
        return c
      })
    )
    void fetch('/api/phone/dashboard', {
      method: 'PATCH',
      headers: getAuthHeaders(),
      credentials: 'same-origin',
      body: JSON.stringify({ entity: 'callback_request', id, action }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.callback?.id) {
          setPendingCallbacks((prev) =>
            prev.map((c) => (c.id === id ? { ...c, ...data.callback } : c))
          )
        }
      })
      .catch(() => {})
  }

  const copyPhoneText = (id: string, phoneText: string) => {
    persistCallbackAction(id, 'start_contact')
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
    const selectedOutcome = (outcomeById[id] || '').trim()
    const note = (notesById[id] || '').trim()
    const lockState = getCallbackStepLockState({
      callId: cb.call_id,
      urgency: cb.urgency,
      reasonCategory: isCondimentPackingAlert(cb) ? 'condiments_note' : cb.reason_category,
      transcriptViewedAt: cb.transcript_viewed_at,
      contactStartedAt: cb.contact_started_at,
      attemptCount: cb.attempt_count,
      nextFollowupAt: cb.next_followup_at,
      nowMs: Date.now(),
    })
    if (lockState.needsTranscriptView) {
      setCardError(id, t('phone_agent.lock_view_call_first_err'))
      return
    }
    if (lockState.needsStartContact || lockState.waitSecondsRemaining > 0) {
      const secs = String(lockState.needsStartContact ? 25 : lockState.waitSecondsRemaining)
      setCardError(id, t('phone_agent.lock_wait_seconds_err').replace('{s}', secs))
      return
    }

    const check = validateCallbackResolutionInput({
      status: targetStatus,
      urgency: cb.urgency,
      reasonCategory: isCondimentPackingAlert(cb) ? 'condiments_note' : cb.reason_category,
      outcome: selectedOutcome,
      note,
      attemptCount: cb.attempt_count,
      nextFollowupAt: cb.next_followup_at,
      nowMs: Date.now(),
    })
    if (!check.ok) {
      const keyMap: Record<string, string> = {
        LAZY_NOTE_NOT_ALLOWED: 'phone_agent.lazy_note_not_allowed_err',
        DUPLICATE_REQUIRES_DISMISS: 'phone_agent.duplicate_requires_dismiss_err',
        DUPLICATE_NOTE_REQUIRED: 'phone_agent.duplicate_note_required_err',
        DISMISS_NOTE_REQUIRED_CRITICAL: 'phone_agent.dismiss_note_required_critical_err',
        OUTCOME_OR_NOTE_REQUIRED: 'phone_agent.outcome_required_high_err',
        CALLED_NOTE_REQUIRED: 'phone_agent.called_note_required_err',
        IN_STORE_NOTE_REQUIRED: 'phone_agent.in_store_note_required_err',
        REPLACEMENT_DETAIL_REQUIRED: 'phone_agent.replacement_detail_required_err',
        VOICEMAIL_RETRY_WAIT: 'phone_agent.voicemail_retry_wait_err',
      }
      const msg = t(keyMap[check.code || ''] || 'phone_agent.outcome_required_high_err')
      setCardError(id, check.retryMinutes ? msg.replace('{m}', String(check.retryMinutes)) : msg)
      return
    }

    if (!/^\d{4}$/.test(pin)) {
      setCardError(id, t('phone_agent.pin_required_err'))
      return
    }

    const targetStoreAtClick = activeStoreIdRef.current
    const targetIncludeSimAtClick = activeIncludeSimRef.current
    resolvingRef.current = true
    setResolvingId(id)
    setCardError(id, null)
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
          ...(note ? { resolution_notes: note } : {}),
        }),
      })
      if (!res.ok) {
        const errData = await res.json().catch(() => null)
        if (
          activeStoreIdRef.current === targetStoreAtClick &&
          activeIncludeSimRef.current === targetIncludeSimAtClick
        ) {
          if (errData?.code === 'INVALID_PIN') {
            setCardError(id, t('phone_agent.pin_invalid_err'))
          } else if (errData?.code === 'PIN_REQUIRED') {
            setCardError(id, t('phone_agent.pin_required_err'))
          } else if (errData?.code === 'RAPID_CLOSE_BLOCKED') {
            const secs = Number(errData?.retryAfterSec) > 0 ? String(errData.retryAfterSec) : '30'
            setCardError(id, t('phone_agent.rapid_close_blocked_err').replace('{s}', secs))
          } else if (errData?.code === 'LAZY_NOTE_NOT_ALLOWED') {
            setCardError(id, t('phone_agent.lazy_note_not_allowed_err'))
          } else if (errData?.code === 'DUPLICATE_REQUIRES_DISMISS') {
            setCardError(id, t('phone_agent.duplicate_requires_dismiss_err'))
          } else if (errData?.code === 'DUPLICATE_NOTE_REQUIRED') {
            setCardError(id, t('phone_agent.duplicate_note_required_err'))
          } else if (errData?.code === 'DISMISS_NOTE_REQUIRED_CRITICAL') {
            setCardError(id, t('phone_agent.dismiss_note_required_critical_err'))
          } else if (errData?.code === 'TRANSCRIPT_VIEW_REQUIRED') {
            setCardError(id, t('phone_agent.lock_view_call_first_err'))
          } else if (errData?.code === 'CONTACT_WAIT_REQUIRED') {
            setCardError(id, t('phone_agent.lock_wait_seconds_err').replace('{s}', String(errData?.waitSeconds || 25)))
          } else if (errData?.code === 'CALLED_NOTE_REQUIRED') {
            setCardError(id, t('phone_agent.called_note_required_err'))
          } else if (errData?.code === 'IN_STORE_NOTE_REQUIRED') {
            setCardError(id, t('phone_agent.in_store_note_required_err'))
          } else if (errData?.code === 'REPLACEMENT_DETAIL_REQUIRED') {
            setCardError(id, t('phone_agent.replacement_detail_required_err'))
          } else if (errData?.code === 'VOICEMAIL_RETRY_WAIT') {
            setCardError(id, t('phone_agent.voicemail_retry_wait_err').replace('{m}', String(errData?.retryMinutes || 30)))
          } else if (errData?.code === 'DUPLICATE_NOTE_REUSED') {
            setCardError(id, t('phone_agent.duplicate_note_reused_err'))
          } else if (errData?.code === 'OUTCOME_OR_NOTE_REQUIRED') {
            setCardError(id, t('phone_agent.outcome_required_high_err'))
          } else {
            setCardError(id, errData?.error || t('phone_agent.banner_resolve_error'))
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
      const okData = await res.json().catch(() => null)
      if (okData?.followupScheduled) {
        setCardError(id, t('phone_agent.voicemail_attempt1_saved'))
        if (
          activeStoreIdRef.current === targetStoreAtClick &&
          activeIncludeSimRef.current === targetIncludeSimAtClick &&
          okData?.callback
        ) {
          setPendingCallbacks((prev) =>
            prev.map((c) => (c.id === id ? { ...c, ...okData.callback } : c))
          )
        }
        return
      }
      setCardError(id, null)
      setExpandedId((cur) => (cur === id ? null : cur))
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
        setCardError(id, t('phone_agent.banner_resolve_error'))
      }
    } finally {
      resolvingRef.current = false
      setResolvingId(null)
    }
  }

  if (!ready || !storeId || (pendingCallbacks.length === 0 && !pollErrorMsg)) return null

  const renderCallbackCard = (cb: CallbackAlert, variant: 'manager' | 'packing') => {
    const isPacking = variant === 'packing'
    const isExpanded = expandedId === cb.id
    const reasonLabel = getReasonCategoryLabel(cb.reason_category)
    const lockState = getCallbackStepLockState({
      callId: cb.call_id,
      urgency: cb.urgency,
      reasonCategory: isPacking ? 'condiments_note' : cb.reason_category,
      transcriptViewedAt: cb.transcript_viewed_at,
      contactStartedAt: cb.contact_started_at,
      attemptCount: cb.attempt_count,
      nextFollowupAt: cb.next_followup_at,
      nowMs: lockNowMs,
    })
    const isCrossStore = Boolean(cb.origin_store_id && Number(cb.origin_store_id) !== Number(cb.store_id))
    const originLabel = isCrossStore
      ? formatCustomerStoreName(Number(cb.origin_store_id), lang)
      : ''
    const cleanPhoneDigits = String(cb.caller_phone || '').replace(/\D/g, '')
    const hasDialablePhone = cleanPhoneDigits.length >= 7
    const displayPhone = formatDisplayUsPhone(cb.caller_phone)
    const isNoTicket = Boolean(cb.ticket_or_order_number && /\bsin\s+ticket\b/i.test(cb.ticket_or_order_number))
    const cbBusinessDate = getCallbackBusinessDateLA(cb)
    const isPrevBusinessDay = Boolean(cbBusinessDate && todayBusinessDate && cbBusinessDate < todayBusinessDate)
    const urgencyNorm = String(cb.urgency || '').toLowerCase()
    const isHighOrCritical = urgencyNorm === 'critical' || urgencyNorm === 'urgent' || urgencyNorm === 'high'
    const callerTypeNorm = String(cb.caller_type || '').toLowerCase()
    const isNonCustomerCaller =
      callerTypeNorm === 'employee' ||
      callerTypeNorm === 'vendor' ||
      callerTypeNorm === 'delivery_driver' ||
      callerTypeNorm === 'corporate'

    const formattedTime = formatCallTimestampLA(
      cb.created_at,
      isPrevBusinessDay,
      lang,
      t('phone_agent.banner_today_prefix')
    )
    const elapsedText = formatElapsedText(cb.created_at)
    const cleanSummary = formatCleanCallbackSummary(cb.reason_summary)
    const selectedOutcome = outcomeById[cb.id] || ''
    const notePlaceholderKey =
      selectedOutcome === 'called_resolved'
        ? 'phone_agent.note_ph_called'
        : selectedOutcome === 'already_resolved_in_store'
          ? 'phone_agent.note_ph_in_store'
          : selectedOutcome === 'replacement_authorized'
            ? 'phone_agent.note_ph_replacement'
            : selectedOutcome === 'duplicate_or_na'
              ? 'phone_agent.note_ph_duplicate'
              : 'phone_agent.banner_note_placeholder'
    const cardErr = cardErrorById[cb.id] || null

    const leftStripe = isPacking
      ? 'border-l-sky-600'
      : urgencyNorm === 'critical' || urgencyNorm === 'urgent'
        ? 'border-l-red-600'
        : urgencyNorm === 'high'
          ? 'border-l-red-500'
          : 'border-l-slate-400'

    const cardSurface = isDark
      ? isExpanded
        ? 'bg-slate-800/95 border-slate-600'
        : 'bg-slate-800/55 hover:bg-slate-800/80 border-slate-700/80'
      : isExpanded
        ? 'bg-white border-red-300 ring-1 ring-red-100 shadow-xs'
        : 'bg-slate-50/85 hover:bg-white border-slate-200'

    const urgencyBadgeClass = isPacking
      ? isDark
        ? 'bg-sky-950/70 text-sky-300 border-sky-800'
        : 'bg-sky-50 text-sky-800 border-sky-200'
      : urgencyNorm === 'critical' || urgencyNorm === 'urgent'
        ? 'bg-red-600 text-white border-red-600'
        : urgencyNorm === 'high'
          ? isDark
            ? 'bg-red-950/70 text-red-300 border-red-800'
            : 'bg-red-50 text-red-700 border-red-200'
          : isDark
            ? 'bg-slate-800 text-slate-300 border-slate-700'
            : 'bg-slate-100 text-slate-600 border-slate-200'

    return (
      <div
        key={cb.id}
        className={`rounded-xl border border-l-4 px-3.5 py-2.5 transition-all ${leftStripe} ${cardSurface}`}
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          {/* Columna izquierda estructurada: Identidad + Metadatos + Mensaje limpio */}
          <div className="min-w-0 flex-1 space-y-1.5">
            {/* Línea 1: Nombre + Teléfono formateado con Copiar + Fecha/Hora + Badges ordenados */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
              <span
                className={`text-sm font-extrabold tracking-tight ${
                  isDark ? 'text-white' : 'text-slate-900'
                }`}
              >
                {cb.caller_name}
              </span>

              {cb.caller_phone ? (
                <span
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-xs font-bold whitespace-nowrap ${
                    isDark
                      ? 'bg-slate-900 border-slate-700 text-slate-200'
                      : 'bg-white border-slate-200 text-slate-700'
                  }`}
                >
                  {hasDialablePhone ? (
                    <a
                      href={`tel:${cb.caller_phone.replace(/[^+\d]/g, '')}`}
                      onClick={(e) => e.stopPropagation()}
                      className="hover:underline"
                    >
                      {displayPhone}
                    </a>
                  ) : (
                    <span>{displayPhone}</span>
                  )}
                  {hasDialablePhone && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        copyPhoneText(cb.id, cb.caller_phone)
                      }}
                      className={`inline-flex items-center gap-1 pl-1.5 border-l text-[10px] font-bold cursor-pointer transition-colors ${
                        isDark
                          ? 'border-slate-700 text-slate-300 hover:text-white'
                          : 'border-slate-200 text-slate-500 hover:text-slate-900'
                      }`}
                    >
                      {copiedPhoneId === cb.id ? (
                        <Check size={10} className="text-emerald-600" />
                      ) : (
                        <Copy size={10} />
                      )}
                      <span>
                        {copiedPhoneId === cb.id
                          ? t('phone_agent.banner_copied_phone')
                          : t('phone_agent.banner_copy_phone')}
                      </span>
                    </button>
                  )}
                </span>
              ) : null}

              {(formattedTime || elapsedText) && (
                <span
                  className={`inline-flex items-center gap-1 text-[11px] font-semibold whitespace-nowrap ${
                    isDark ? 'text-slate-400' : 'text-slate-500'
                  }`}
                >
                  <Clock size={11} className="shrink-0" />
                  <span>
                    {[formattedTime, elapsedText].filter(Boolean).join(' · ')}
                  </span>
                </span>
              )}

              {/* Píldoras de clasificación y estado (nunca se parten a mitad de línea) */}
              <span
                className={`px-2 py-0.5 rounded-md border text-[10px] font-extrabold uppercase tracking-wide whitespace-nowrap ${urgencyBadgeClass}`}
              >
                {isPacking ? reasonLabel || getCallerTypeLabel(cb.caller_type) : getUrgencyLabel(cb.urgency)}
              </span>

              {!isPacking && reasonLabel && (
                <span
                  className={`px-2 py-0.5 rounded-md border text-[10px] font-bold whitespace-nowrap ${
                    isDark
                      ? 'bg-slate-900 border-slate-700 text-slate-300'
                      : 'bg-white border-slate-200 text-slate-700'
                  }`}
                >
                  {reasonLabel}
                </span>
              )}

              {isNonCustomerCaller && (
                <span
                  className={`px-2 py-0.5 rounded-md border text-[10px] font-extrabold uppercase whitespace-nowrap ${
                    isDark
                      ? 'bg-indigo-950/60 border-indigo-800 text-indigo-300'
                      : 'bg-indigo-50 border-indigo-200 text-indigo-800'
                  }`}
                >
                  {getCallerTypeLabel(cb.caller_type)}
                </span>
              )}

              {cb.ticket_or_order_number && (
                <span
                  className={`px-2 py-0.5 rounded-md border text-[10px] font-extrabold whitespace-nowrap ${
                    isNoTicket
                      ? isDark
                        ? 'bg-amber-950/70 border-amber-700 text-amber-200'
                        : 'bg-amber-50 border-amber-300 text-amber-900'
                      : isDark
                        ? 'bg-slate-950 border-slate-700 text-white'
                        : 'bg-slate-900 border-slate-900 text-white'
                  }`}
                >
                  {t('phone_agent.banner_ticket_prefix')} {cb.ticket_or_order_number}
                </span>
              )}

              {isPrevBusinessDay && (
                <span
                  className={`px-2 py-0.5 rounded-md border text-[10px] font-extrabold uppercase whitespace-nowrap ${
                    isDark
                      ? 'bg-amber-950/70 border-amber-700 text-amber-200'
                      : 'bg-amber-100 border-amber-300 text-amber-900'
                  }`}
                >
                  ⚠️ {t('phone_agent.banner_prev_day_short')}
                </span>
              )}

              {cb.supervisor_escalated_at && (
                <span
                  className={`px-2 py-0.5 rounded-md border text-[10px] font-extrabold uppercase whitespace-nowrap ${
                    isDark
                      ? 'bg-orange-950/70 border-orange-800 text-orange-300'
                      : 'bg-orange-50 border-orange-200 text-orange-800'
                  }`}
                >
                  {t('phone_agent.supervisor_escalated_badge')}
                </span>
              )}

              {isCrossStore && (
                <span
                  className={`px-2 py-0.5 rounded-md border text-[10px] font-extrabold whitespace-nowrap ${
                    isDark
                      ? 'bg-indigo-950/70 border-indigo-800 text-indigo-200'
                      : 'bg-indigo-50 border-indigo-200 text-indigo-900'
                  }`}
                >
                  ↪️ {t('phone_agent.banner_routed_from_prefix')}{' '}
                  {originLabel || formatStoreDisplayName(cb.origin_store_id)}
                </span>
              )}

              {cb.source === 'simulator' && (
                <span
                  className={`px-2 py-0.5 rounded-md border text-[10px] font-extrabold uppercase whitespace-nowrap ${
                    isDark
                      ? 'bg-purple-950/70 border-purple-800 text-purple-200'
                      : 'bg-purple-50 border-purple-200 text-purple-900'
                  }`}
                >
                  {t('phone_agent.banner_sim_preview_badge')}
                </span>
              )}
            </div>

            {/* Línea 2: Resumen limpio y legible del mensaje */}
            <p
              className={`text-xs sm:text-[13px] leading-relaxed ${
                isDark ? 'text-slate-200' : 'text-slate-700'
              }`}
            >
              {cleanSummary}
            </p>
          </div>

          {/* Columna derecha alineada: solo 2 botones claros por tarjeta (Ver llamada + Atender) */}
          <div className="flex items-center gap-2 shrink-0 self-end lg:self-center">
            {cb.call_id && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  persistCallbackAction(cb.id, 'mark_transcript_viewed')
                  setActiveTranscript({
                    callId: String(cb.call_id),
                    meta: {
                      callerName: cb.caller_name,
                      callerPhone: cb.caller_phone,
                      reasonSummary: cleanSummary || cb.reason_summary,
                      ticketOrOrderNumber: cb.ticket_or_order_number,
                      badgeLabel: isPacking
                        ? reasonLabel || getCallerTypeLabel(cb.caller_type)
                        : `${getCallerTypeLabel(cb.caller_type)} • ${getUrgencyLabel(cb.urgency)}${
                            reasonLabel ? ` • ${reasonLabel}` : ''
                          }`,
                      targetStoreId: cb.store_id,
                      originStoreId: cb.origin_store_id ?? null,
                    },
                  })
                }}
                title={t('phone_agent.banner_view_call_tooltip')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold shadow-2xs transition-colors cursor-pointer whitespace-nowrap ${
                  isDark
                    ? 'bg-slate-900 hover:bg-slate-700 border-slate-600 text-slate-100'
                    : 'bg-white hover:bg-slate-100 border-slate-300 text-slate-700'
                }`}
              >
                <MessageSquareText
                  size={13}
                  className={isPacking ? 'text-sky-600 shrink-0' : 'text-red-600 shrink-0'}
                />
                <span>{t('phone_agent.banner_view_call_btn')}</span>
              </button>
            )}

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                setCardError(cb.id, null)
                setExpandedId((cur) => (cur === cb.id ? null : cb.id))
              }}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-extrabold shadow-2xs transition-colors cursor-pointer whitespace-nowrap ${
                isExpanded
                  ? isDark
                    ? 'bg-slate-700 hover:bg-slate-600 text-slate-100'
                    : 'bg-slate-200 hover:bg-slate-300 text-slate-800'
                  : isPacking
                    ? 'bg-sky-600 hover:bg-sky-700 text-white'
                    : 'bg-red-600 hover:bg-red-700 text-white'
              }`}
            >
              {isExpanded ? (
                <>
                  <ChevronUp size={13} />
                  <span>{t('phone_agent.banner_close_attend_btn')}</span>
                </>
              ) : (
                <>
                  <CheckCircle2 size={13} />
                  <span>
                    {isPacking
                      ? t('phone_agent.banner_condiments_mark_done')
                      : t('phone_agent.banner_attend_btn')}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Bandeja progresiva de atención (Paso 1 -> Paso 2, abierta solo en la tarjeta seleccionada) */}
        {isExpanded && (
          <div
            className={`mt-2.5 pt-2.5 border-t space-y-2.5 ${
              isDark ? 'border-slate-700' : 'border-slate-200'
            }`}
          >
            {!isPacking && lockState.strict && (
              <div className="flex flex-wrap items-center gap-2 text-[11px] font-bold">
                {cb.call_id && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      persistCallbackAction(cb.id, 'mark_transcript_viewed')
                      setActiveTranscript({
                        callId: String(cb.call_id),
                        meta: {
                          callerName: cb.caller_name,
                          callerPhone: cb.caller_phone,
                          reasonSummary: cleanSummary || cb.reason_summary,
                          ticketOrOrderNumber: cb.ticket_or_order_number,
                          badgeLabel: `${getCallerTypeLabel(cb.caller_type)} • ${getUrgencyLabel(cb.urgency)}`,
                          targetStoreId: cb.store_id,
                          originStoreId: cb.origin_store_id ?? null,
                        },
                      })
                    }}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border cursor-pointer ${
                      cb.transcript_viewed_at
                        ? 'bg-emerald-50 border-emerald-300 text-emerald-800 dark:bg-emerald-950/60 dark:border-emerald-800 dark:text-emerald-200'
                        : 'bg-amber-50 border-amber-300 text-amber-900 dark:bg-amber-950/60 dark:border-amber-800 dark:text-amber-200'
                    }`}
                  >
                    {cb.transcript_viewed_at ? <Check size={12} /> : <MessageSquareText size={12} />}
                    <span>
                      {cb.transcript_viewed_at
                        ? t('phone_agent.lock_step_read_done')
                        : t('phone_agent.lock_step_read_todo')}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    copyPhoneText(cb.id, cb.caller_phone)
                  }}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border cursor-pointer ${
                    !lockState.needsStartContact && lockState.waitSecondsRemaining === 0
                      ? 'bg-emerald-50 border-emerald-300 text-emerald-800 dark:bg-emerald-950/60 dark:border-emerald-800 dark:text-emerald-200'
                      : 'bg-sky-50 border-sky-300 text-sky-900 dark:bg-sky-950/60 dark:border-sky-800 dark:text-sky-200'
                  }`}
                >
                  {!lockState.needsStartContact && lockState.waitSecondsRemaining === 0 ? (
                    <Check size={12} />
                  ) : (
                    <Clock size={12} />
                  )}
                  <span>
                    {lockState.needsStartContact
                      ? t('phone_agent.lock_step_start_btn')
                      : lockState.waitSecondsRemaining > 0
                        ? t('phone_agent.lock_step_wait_btn').replace('{s}', String(lockState.waitSecondsRemaining))
                        : t('phone_agent.lock_step_ready_done')}
                  </span>
                </button>

                {lockState.voicemailAttemptCount >= 1 && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-100 border border-sky-300 text-sky-900 dark:bg-sky-950/60 dark:border-sky-800 dark:text-sky-200">
                    {lockState.voicemailRetryWaitMin > 0
                      ? t('phone_agent.voicemail_attempt1_badge').replace('{m}', String(lockState.voicemailRetryWaitMin))
                      : t('phone_agent.voicemail_attempt2_ready_badge')}
                  </span>
                )}
              </div>
            )}

            {!isPacking && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-[11px] font-extrabold">
                  <span className={isDark ? 'text-slate-200' : 'text-slate-800'}>
                    {t('phone_agent.banner_step1_outcome')}
                  </span>
                  {isHighOrCritical && (
                    <span className="text-red-600 dark:text-red-400">
                      {t('phone_agent.banner_step1_required_tag')}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {RESOLUTION_OUTCOME_CHIPS.map((chip) => {
                    const isSelected = selectedOutcome === chip.id
                    return (
                      <button
                        key={chip.id}
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          setCardError(cb.id, null)
                          setOutcomeById((prev) => ({
                            ...prev,
                            [cb.id]: prev[cb.id] === chip.id ? '' : chip.id,
                          }))
                        }}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors cursor-pointer ${
                          isSelected
                            ? 'bg-red-600 text-white border-red-600 shadow-2xs'
                            : isDark
                              ? 'bg-slate-900 hover:bg-slate-700 text-slate-200 border-slate-700'
                              : 'bg-white hover:bg-slate-50 text-slate-700 border-slate-300'
                        }`}
                      >
                        {t(chip.key)}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <div
                className={`text-[11px] font-extrabold ${
                  isDark ? 'text-slate-200' : 'text-slate-800'
                }`}
              >
                {isPacking
                  ? t('phone_agent.banner_step1_confirm_pin_packing')
                  : t('phone_agent.banner_step2_confirm_pin')}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex items-center">
                  <KeyRound
                    size={13}
                    className={`absolute left-2.5 pointer-events-none ${
                      isDark ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  />
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={4}
                    value={pinById[cb.id] || ''}
                    onChange={(e) => {
                      setCardError(cb.id, null)
                      setPinById((prev) => ({
                        ...prev,
                        [cb.id]: e.target.value.replace(/\D/g, '').slice(0, 4),
                      }))
                    }}
                    placeholder={t('phone_agent.pin_placeholder')}
                    aria-label={t('phone_agent.pin_placeholder')}
                    className={`w-28 pl-7 pr-2.5 py-1.5 rounded-lg border text-xs font-black tracking-widest focus:outline-none focus:ring-2 focus:ring-red-500/25 ${
                      isDark
                        ? 'bg-slate-950 border-slate-700 text-white placeholder-slate-500 focus:border-red-500'
                        : 'bg-white border-slate-300 text-slate-900 placeholder-slate-400 focus:border-red-600'
                    }`}
                  />
                </div>

                <input
                  type="text"
                  value={notesById[cb.id] || ''}
                  onChange={(e) => {
                    setCardError(cb.id, null)
                    setNotesById((prev) => ({ ...prev, [cb.id]: e.target.value.slice(0, 200) }))
                  }}
                  placeholder={t(notePlaceholderKey)}
                  className={`flex-1 min-w-[190px] max-w-md px-3 py-1.5 rounded-lg border text-xs focus:outline-none focus:ring-2 focus:ring-red-500/25 ${
                    isDark
                      ? 'bg-slate-950 border-slate-700 text-white placeholder-slate-500 focus:border-red-500'
                      : 'bg-white border-slate-300 text-slate-900 placeholder-slate-400 focus:border-red-600'
                  }`}
                />

                <button
                  type="button"
                  disabled={resolvingId !== null || (lockState.strict && !lockState.isUnlockedToClose)}
                  onClick={(e) => void handleUpdateCallbackStatus(cb, 'resolved', e)}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg disabled:opacity-60 text-white text-xs font-extrabold shadow-2xs transition-colors shrink-0 cursor-pointer ${
                    isPacking
                      ? 'bg-sky-600 hover:bg-sky-700'
                      : 'bg-red-600 hover:bg-red-700'
                  }`}
                >
                  <CheckCircle2 size={14} />
                  <span>
                    {isPacking
                      ? t('phone_agent.banner_condiments_mark_done')
                      : t('phone_agent.callbacks_mark_resolved')}
                  </span>
                </button>

                <button
                  type="button"
                  disabled={resolvingId !== null || (lockState.strict && !lockState.isUnlockedToClose)}
                  onClick={(e) => void handleUpdateCallbackStatus(cb, 'dismissed', e)}
                  title={t('phone_agent.banner_dismiss_btn')}
                  className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border disabled:opacity-60 text-xs font-bold transition-colors shrink-0 cursor-pointer ${
                    isDark
                      ? 'bg-slate-900 hover:bg-slate-700 border-slate-700 text-slate-300'
                      : 'bg-white hover:bg-slate-100 border-slate-300 text-slate-600'
                  }`}
                >
                  <X size={13} />
                  <span>{t('phone_agent.banner_dismiss_btn')}</span>
                </button>
              </div>
              {!isPacking && (
                <p className={`text-[10px] font-semibold ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                  {t('phone_agent.lock_audit_notice')}
                </p>
              )}
            </div>

            {cardErr && (
              <div
                className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-bold ${
                  isDark
                    ? 'bg-red-950/60 border-red-800 text-red-200'
                    : 'bg-red-50 border-red-200 text-red-700'
                }`}
              >
                <AlertTriangle size={14} className="shrink-0" />
                <span>{cardErr}</span>
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  const truncationBanner = paginationMeta?.criticalPendingTruncated ? (
    <div
      className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-bold ${
        isDark
          ? 'bg-amber-950/60 border-amber-800 text-amber-200'
          : 'bg-amber-50 border-amber-300 text-amber-900'
      }`}
    >
      <AlertTriangle size={14} className="shrink-0" />
      <span>
        {t('phone_agent.callbacks_critical_truncated_warning')
          .replace('{shown}', String(paginationMeta.criticalPendingReturned))
          .replace('{total}', String(paginationMeta.criticalPendingTotal))}
      </span>
    </div>
  ) : paginationMeta?.pendingTruncated ? (
    <div
      className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-bold ${
        isDark
          ? 'bg-slate-800 border-slate-700 text-slate-200'
          : 'bg-slate-100 border-slate-300 text-slate-700'
      }`}
    >
      <AlertTriangle size={14} className="shrink-0" />
      <span>
        {t('phone_agent.callbacks_pending_truncated_warning')
          .replace('{shown}', String(paginationMeta.pendingReturned))
          .replace('{total}', String(paginationMeta.pendingTotal))}
      </span>
    </div>
  ) : null

  return (
    <div onClick={(e) => e.stopPropagation()} className="mx-3 sm:mx-5 my-2.5 flex flex-col gap-2.5 select-text z-40">
      {pendingCallbacks.length === 0 && pollErrorMsg && (
        <div
          className={`rounded-xl border border-l-4 border-l-amber-500 px-4 py-2.5 shadow-2xs ${
            isDark
              ? 'bg-slate-900 border-slate-800 text-amber-200'
              : 'bg-white border-amber-200 text-amber-900'
          }`}
        >
          <div className="flex items-center gap-2 text-xs font-bold">
            <AlertTriangle size={14} className="shrink-0 text-amber-600" />
            <span>{pollErrorMsg}</span>
          </div>
        </div>
      )}

      {managerCallbacks.length > 0 && (
        <section
          className={`rounded-2xl border border-l-4 border-l-red-600 shadow-2xs overflow-hidden transition-colors ${
            isDark
              ? 'bg-slate-900 border-slate-800 text-slate-100'
              : 'bg-white border-red-200 text-slate-900'
          }`}
        >
          {/* Cabecera maestra unificada */}
          <div
            className={`px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5 ${
              !isCollapsed
                ? isDark
                  ? 'border-b border-slate-800'
                  : 'border-b border-slate-200/90'
                : ''
            }`}
          >
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <div
                className={`p-2 rounded-xl border shrink-0 ${
                  isDark
                    ? 'bg-red-950/50 border-red-900/60 text-red-400'
                    : 'bg-red-50 border-red-200 text-red-600'
                }`}
              >
                <PhoneCall size={16} className={highPriorityCount > 0 ? 'animate-pulse' : ''} />
              </div>

              <h2 className="text-sm sm:text-base font-extrabold tracking-tight">
                {t('phone_agent.banner_panel_title')}
              </h2>

              <span className="px-2 py-0.5 rounded-full bg-red-600 text-white text-xs font-black tabular-nums">
                {managerCallbacks.length}
              </span>

              {highPriorityCount > 0 && (
                <span
                  className={`px-2 py-0.5 rounded-md border text-[11px] font-extrabold whitespace-nowrap ${
                    isDark
                      ? 'bg-red-950/60 border-red-800 text-red-300'
                      : 'bg-red-50 border-red-200 text-red-700'
                  }`}
                >
                  {t('phone_agent.banner_high_priority_count').replace(
                    '{n}',
                    String(highPriorityCount)
                  )}
                </span>
              )}

              {/* Pestañas rápidas cuando existen recados de Hoy y de Días anteriores, o insignia resumen cuando solo hay un grupo */}
              {hasBothDayBuckets ? (
                <div
                  className={`inline-flex items-center rounded-lg p-0.5 border text-[11px] font-bold ${
                    isDark
                      ? 'bg-slate-950 border-slate-800'
                      : 'bg-slate-100 border-slate-200'
                  }`}
                >
                  {(
                    [
                      { id: 'all', label: `${t('phone_agent.banner_filter_all')} (${managerCallbacks.length})` },
                      { id: 'today', label: `${t('phone_agent.banner_filter_today')} (${todayList.length})` },
                      { id: 'prev', label: `${t('phone_agent.banner_filter_prev_days')} (${prevDaysList.length})` },
                    ] as const
                  ).map((tab) => {
                    const active = effectiveDayFilter === tab.id
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => {
                          setDayFilter(tab.id)
                          setIsCollapsed(false)
                        }}
                        className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                          active
                            ? isDark
                              ? 'bg-slate-800 text-white shadow-2xs'
                              : 'bg-white text-slate-900 shadow-2xs'
                            : isDark
                              ? 'text-slate-400 hover:text-slate-200'
                              : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {tab.label}
                      </button>
                    )
                  })}
                </div>
              ) : prevDaysList.length > 0 ? (
                <span
                  className={`px-2 py-0.5 rounded-md border text-[11px] font-extrabold whitespace-nowrap ${
                    isDark
                      ? 'bg-amber-950/60 border-amber-800 text-amber-200'
                      : 'bg-amber-50 border-amber-300 text-amber-900'
                  }`}
                >
                  ⚠️ {t('phone_agent.banner_filter_prev_days')}: {prevDaysList.length}
                </span>
              ) : (
                <span
                  className={`px-2 py-0.5 rounded-md border text-[11px] font-bold whitespace-nowrap ${
                    isDark
                      ? 'bg-emerald-950/50 border-emerald-800 text-emerald-300'
                      : 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  }`}
                >
                  {t('phone_agent.banner_filter_today')}: {todayList.length}
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={() => setIsCollapsed((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                isDark
                  ? 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
                  : 'bg-white hover:bg-slate-50 border-slate-300 text-slate-700'
              }`}
            >
              {isCollapsed ? (
                <>
                  <ChevronDown size={14} />
                  <span>
                    {t('phone_agent.banner_expand_btn').replace(
                      '{n}',
                      String(managerCallbacks.length)
                    )}
                  </span>
                </>
              ) : (
                <>
                  <ChevronUp size={14} />
                  <span>{t('phone_agent.banner_collapse_btn')}</span>
                </>
              )}
            </button>
          </div>

          {!isCollapsed && (
            <div className="p-3 flex flex-col gap-2">
              {pollErrorMsg && (
                <div
                  className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-bold ${
                    isDark
                      ? 'bg-red-950/60 border-red-800 text-red-200'
                      : 'bg-red-50 border-red-200 text-red-700'
                  }`}
                >
                  <AlertTriangle size={14} className="shrink-0" />
                  <span>{pollErrorMsg}</span>
                </div>
              )}

              {truncationBanner}

              {visibleManagerList.map((cb, idx) => {
                const cbIsPrev = Boolean(
                  getCallbackBusinessDateLA(cb) &&
                    todayBusinessDate &&
                    getCallbackBusinessDateLA(cb) < todayBusinessDate
                )
                const prevItem = idx > 0 ? visibleManagerList[idx - 1] : null
                const prevItemWasPrev = prevItem
                  ? Boolean(
                      getCallbackBusinessDateLA(prevItem) &&
                        todayBusinessDate &&
                        getCallbackBusinessDateLA(prevItem) < todayBusinessDate
                    )
                  : null

                const showTodayHeader =
                  hasBothDayBuckets && effectiveDayFilter === 'all' && idx === 0 && !cbIsPrev
                const showPrevHeader =
                  hasBothDayBuckets &&
                  effectiveDayFilter === 'all' &&
                  cbIsPrev &&
                  prevItemWasPrev === false

                return (
                  <React.Fragment key={cb.id}>
                    {showTodayHeader && (
                      <div
                        className={`text-[11px] font-extrabold uppercase tracking-wider px-1 pt-0.5 ${
                          isDark ? 'text-slate-400' : 'text-slate-500'
                        }`}
                      >
                        📞 {t('phone_agent.banner_group_today')} ({todayList.length})
                      </div>
                    )}
                    {showPrevHeader && (
                      <div
                        className={`text-[11px] font-extrabold uppercase tracking-wider px-1 pt-1.5 ${
                          isDark ? 'text-amber-300' : 'text-amber-800'
                        }`}
                      >
                        ⚠️ {t('phone_agent.banner_group_prev_days')} ({prevDaysList.length})
                      </div>
                    )}
                    {renderCallbackCard(cb, 'manager')}
                  </React.Fragment>
                )
              })}

              {(hiddenManagerCount > 0 || (showAllCards && filteredManagerList.length > SHOW_INITIAL_CAP)) && (
                <button
                  type="button"
                  onClick={() => setShowAllCards((v) => !v)}
                  className={`self-center inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border text-xs font-bold transition-colors cursor-pointer mt-0.5 ${
                    isDark
                      ? 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
                      : 'bg-slate-50 hover:bg-slate-100 border-slate-300 text-slate-700'
                  }`}
                >
                  {showAllCards ? (
                    <>
                      <ChevronUp size={13} />
                      <span>{t('phone_agent.banner_show_less_btn')}</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown size={13} />
                      <span>
                        {t('phone_agent.banner_show_more_btn').replace(
                          '{n}',
                          String(hiddenManagerCount)
                        )}
                      </span>
                    </>
                  )}
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {condimentNotes.length > 0 && (
        <section
          className={`rounded-2xl border border-l-4 border-l-sky-600 shadow-2xs overflow-hidden transition-colors ${
            isDark
              ? 'bg-slate-900 border-slate-800 text-slate-100'
              : 'bg-white border-sky-200 text-slate-900'
          }`}
        >
          <div
            className={`px-4 py-2.5 border-b flex items-center gap-2 ${
              isDark ? 'border-slate-800' : 'border-slate-200/90'
            }`}
          >
            <div
              className={`p-2 rounded-xl border shrink-0 ${
                isDark
                  ? 'bg-sky-950/50 border-sky-900/60 text-sky-400'
                  : 'bg-sky-50 border-sky-200 text-sky-600'
              }`}
            >
              <ShoppingBag size={16} />
            </div>
            <h2 className="text-sm sm:text-base font-extrabold tracking-tight">
              {t('phone_agent.banner_packing_panel_title')}
            </h2>
            <span className="px-2 py-0.5 rounded-full bg-sky-600 text-white text-xs font-black tabular-nums">
              {condimentNotes.length}
            </span>
          </div>
          <div className="p-3 flex flex-col gap-2">
            {managerCallbacks.length === 0 && pollErrorMsg && (
              <div
                className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-bold ${
                  isDark
                    ? 'bg-red-950/60 border-red-800 text-red-200'
                    : 'bg-red-50 border-red-200 text-red-700'
                }`}
              >
                <AlertTriangle size={14} className="shrink-0" />
                <span>{pollErrorMsg}</span>
              </div>
            )}
            {managerCallbacks.length === 0 && truncationBanner}
            {condimentNotes.map((cb) => renderCallbackCard(cb, 'packing'))}
          </div>
        </section>
      )}

      <PhoneCallTranscriptModal
        callId={activeTranscript?.callId || null}
        contextMeta={activeTranscript?.meta || null}
        onClose={() => setActiveTranscript(null)}
      />
    </div>
  )
}
