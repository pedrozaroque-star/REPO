/**
 * @module preparador-bodega
 * @description Tableta 2 de Cocina Trasera / Bodega de Tacos Gavilan (reubicada en MESWAO 15.6") que proyecta
 *   la demanda de carnes lentas y preparaciones (Cabeza, Lengua, Champurrado, Guacamole, Frijol Molido, Arroz),
 *   recibe alertas de insumos en tiempo real e integra de forma permanente los 3 Cronómetros Dedicados
 *   de Cocina Trasera (orden físico: 1. Frijoles de la Olla, 2. Frijoles Molidos, 3. Champurrado).
 *
 * @businessRules
 * - Día laboral de Tacos Gavilan: 6:00 AM a 5:59 AM del siguiente día (`America/Los_Angeles`). Turno PM: 5:00 PM.
 * - Autorización estricta: solo roles `admin`, `manager`, `supervisor` y `asistente`; usuarios no super-admin
 *   quedan bloqueados a su sucursal asignada.
 * - Champurrado: 1 galón = 8 lbs líquido / 20 porciones (horizonte 6 horas acumulado con redondeo hacia arriba).
 * - Guacamole: demanda dividida entre 2 para indicar bolsas estándar de 2 lbs.
 * - Escucha en tiempo real inserciones en `preparador_requests` con estado `PENDING` (proyección escalar explícita).
 * - Alerta de seguridad por silencio: si `isMuted === true`, muestra un banner rojo persistente imposible de ignorar
 *   con botón `REACTIVAR SONIDO` para evitar frijoles quemados o pedidos de línea perdidos.
 * - Temporizador Digital Cooper TFS4 (`BeanCookingTimerTFS4`): montaje continuo bajo `key="persistent-bean-timer-tfs4"`
 *   tanto en vista normal como en alertas de línea (`compactDuringAlert`), conservando audio `Kore` y canal Realtime.
 *
 * @dataFlow
 * - `meat_consumption_history` -> `/api/inventory/preparador-history` -> Carrusel Cocina Trasera & Realtime WebSocket.
 * - `bean_timer_presets` + `bean_cooking_logs` <-> `/api/preparador/bean-timer` + Supabase Realtime -> `BeanCookingTimerTFS4`.
 *
 * @notes
 * - Upgrade 2026-11-26 (Cohesión Industrial Comal Graphite + Blindaje Técnico):
 *   1) Motor táctil `useKitchenTapGuard` (`data-ultra-tap="true"`) en `ENTREGADO` que erradica el auto-cierre fantasma de la Alerta #2.
 *   2) Corrige comparación `String(s.id) === String(storeId)` para horario dinámico `opening_time - 1h`.
 *   3) Aísla `teg_galones_ack_${storeId}_${today}` por sucursal/fecha laboral, agrega rollback si falla `UPDATE`,
 *      elimina `SELECT *`, agrega `AbortSignal.timeout(8000)` + `401` retry, LED Realtime real, banner rojo si está silenciada,
 *      y traduce el Info Modal al 100% ES/EN (removiendo texto obsoleto de "Coffee").
 * - Upgrade 2026-12-01 (Ciclo Automático Despierto/Dormido por Horario de Sucursal + Días Festivos):
 *   1) Elimina el modal de reposo por 3h de inactividad durante horario abierto: mientras la sucursal esté abierta,
 *      la pantalla de Bodega permanece despierta al 100% con `useWakeLock` activo (+ re-adquisición automática cada 60s).
 *   2) Al cerrar el restaurante (respetando `stores.weekly_hours` por día de cada una de las 15 sucursales, cierres
 *      de madrugada 12 AM–4 AM, overrides en `phone_special_hours` vía `/api/preparador/store-schedule` y los 7 festivos
 *      oficiales de `lib/holidays.ts`), libera `WakeLock`, pausa pollings de red y activa pantalla negra OLED de descanso.
 *   3) Al minuto exacto de apertura de la sucursal (regular o apertura tarde de festivo como 11:00 AM), despierta
 *      automáticamente, renueva `WakeLock`, purga cachés del día anterior y recarga proyecciones y pedidos en vivo.
 * - Upgrade 2026-12-01 (Fullscreen Nativo Confiable): Usa `useTabletFullscreen` (`lib/tablet-fullscreen.ts`) con
 *   `data-no-touch-booster="true"`, `document.documentElement.requestFullscreen({ navigationUI: 'hide' })`,
 *   autorreparación tras despertar/soltar fullscreen y pill de recuperación `Pantalla Completa` si el navegador sigue visible.
 * - Upgrade 2026-12-10 (Estética Unificada Warm Ceramic Día + Comal Graphite Noche & Orden Físico de Frijoles):
 *   Iguala visualmente la Tableta Trasera con la Tableta Preparador frontal (`/inventory/preparador`) usando
 *   acabado Día "Warm Ceramic" (`#F3EFE7` / `#FFFFFF` / `#D8D0C2`) por defecto con selector Día/Noche (`teg_bodega_theme`),
 *   e intercambia el orden físico de cronómetros a `#1 Frijoles de la Olla`, `#2 Frijoles Molidos`, `#3 Champurrado`.
 */
'use client'

import { useState, useEffect, useRef, useMemo } from 'react'
import {
  AlertOctagon,
  AlertTriangle,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  CloudRain,
  HelpCircle,
  Loader2,
  Maximize2,
  Minimize2,
  Moon,
  RefreshCw,
  Store,
  Sun,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { motion, AnimatePresence } from 'framer-motion'
import { createClient } from '@/lib/supabase-client'
import { useAuth } from '@/components/ProtectedRoute'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import {
  ensureFreshTabletAuth,
  getTabletNoCacheHeaders,
  purgeTabletStaleCaches,
  safeLocalStorageSet,
} from '@/lib/tablet-cache-cleaner'
import { useWakeLock } from '@/lib/use-wake-lock'
import { useKitchenTapGuard } from '@/lib/kitchen-touch'
import { useTabletFullscreen } from '@/lib/tablet-fullscreen'
import {
  evaluateStoreSleepWakeStatus,
  getStoreEffectiveOpenTimeForDate,
  type SpecialHourOverrideRow,
} from '@/lib/store-hours-schedule'
import BeanCookingTimerTFS4 from '@/components/BeanCookingTimerTFS4'

interface PrepRequest {
  id: string
  store_id: string
  sender_name: string
  items: string[]
  status: string
  created_at: string
}

interface MeatData {
  interval_start: string
  meat_type: string
  avg_lbs: number
  samples: number
}

function isLosAngelesDeadHours(): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date())
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '12') % 24
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
    const mins = h * 60 + m
    return mins >= 255 && mins < 420 // 4:15 AM – 6:59 AM PT
  } catch {
    return false
  }
}

export default function BodegaPWA() {
  const supabase = useMemo(() => createClient(), [])
  const { user, loading: authLoading } = useAuth()
  const { t, language } = useLanguage()
  const { bindInstantTap } = useKitchenTapGuard()

  const [mounted, setMounted] = useState(false)
  const [systemStarted, setSystemStarted] = useState(false)
  // Acabado industrial idéntico a Tableta Preparador frontal ("day" = Warm Ceramic por defecto | "night" = Comal Graphite)
  const [bodegaTheme, setBodegaTheme] = useState<'day' | 'night'>('day')
  const isDark = bodegaTheme === 'night'
  const handleToggleBodegaTheme = (nextDark: boolean) => {
    const nextVal = nextDark ? 'night' : 'day'
    setBodegaTheme(nextVal)
    try {
      localStorage.setItem('teg_bodega_theme', nextVal)
    } catch {}
  }
  const [stores, setStores] = useState<any[]>([])
  const [storeId, setStoreId] = useState('')
  const [specialHours, setSpecialHours] = useState<SpecialHourOverrideRow[]>([])
  const [manualWakeUntilMs, setManualWakeUntilMs] = useState<number>(0)

  const getLAEffectiveBusinessDate = () => getCaliforniaBusinessDate()

  const initialToday = getLAEffectiveBusinessDate()
  const [currentBusinessDate, setCurrentBusinessDate] = useState<string>(initialToday)
  const [selectedDate, setSelectedDate] = useState<string>(initialToday)
  const effectiveDateRef = useRef<string>(initialToday)
  const lastActivityTimeRef = useRef<number>(Date.now())
  const [wakingUpTablet, setWakingUpTablet] = useState(false)
  const [liveClockText, setLiveClockText] = useState<string>('')
  const [nowTickMs, setNowTickMs] = useState<number>(() => Date.now())
  const [realtimeStatus, setRealtimeStatus] = useState<'live' | 'reconnecting' | 'offline'>('reconnecting')
  const realtimeStatusRef = useRef<'live' | 'reconnecting' | 'offline'>('reconnecting')
  const [ackErrorToast, setAckErrorToast] = useState<string | null>(null)

  const activeStoreRecord = useMemo(
    () => stores.find((s) => String(s.id) === String(storeId)) || null,
    [stores, storeId]
  )

  const storeScheduleStatus = useMemo(() => {
    if (!activeStoreRecord) return null
    return evaluateStoreSleepWakeStatus({
      storeId: activeStoreRecord.id,
      weeklyHours: activeStoreRecord.weekly_hours,
      openingTime: activeStoreRecord.opening_time,
      closingTime: activeStoreRecord.closing_time,
      specialHours,
      now: new Date(nowTickMs),
    })
  }, [activeStoreRecord, specialHours, nowTickMs])

  const hasManualWakeOverride = manualWakeUntilMs > nowTickMs
  // La pantalla de Bodega se duerme ÚNICAMENTE cuando el restaurante está cerrado (según su horario y días festivos)
  // y nadie activó un despertar temporal. Mientras el restaurante está abierto, JAMÁS se duerme.
  const isStoreSleeping = Boolean(storeScheduleStatus?.shouldSleep) && !hasManualWakeOverride
  const isStoreSleepingRef = useRef<boolean>(false)
  isStoreSleepingRef.current = isStoreSleeping
  const prevStoreOpenRef = useRef<boolean | null>(null)

  // WakeLock dinámico: ACTIVO todo el horario abierto (y si hay despertar temporal), LIBERADO al cerrar el restaurante
  const wakeLock = useWakeLock(!isStoreSleeping)

  const fetchHistoryRef = useRef<((overrideDow?: number) => Promise<void>) | null>(null)
  const fetchManualScheduleRef = useRef<((overrideDow?: number, overrideDate?: string, bypassCache?: boolean) => Promise<void>) | null>(null)
  const fetchIntelligenceRef = useRef<(() => Promise<void>) | null>(null)
  const fetchPendingRef = useRef<(() => Promise<void>) | null>(null)
  const updateBucketsRef = useRef<(() => void) | null>(null)

  const recordUserActivity = () => {
    lastActivityTimeRef.current = Date.now()
  }

  const getDowFromDate = (dateStr: string) => {
    const [y, m, d] = dateStr.split('-').map(Number)
    const dateObj = new Date(y, m - 1, d)
    const dayNum = dateObj.getDay()
    return dayNum === 0 ? 7 : dayNum
  }

  const businessDow = getDowFromDate(selectedDate)
  const isToday = selectedDate === currentBusinessDate
  const [viewMode, setViewMode] = useState<'30min' | 'tramos'>('30min')
  const [cardDisplayMode, setCardDisplayMode] = useState<'manual' | 'basic' | 'advanced'>('manual')
  const [manualWeeklySchedule, setManualWeeklySchedule] = useState<Record<string, number>>({})
  const [currentBucketIndex, setCurrentBucketIndex] = useState(0)
  const hasInitializedRef = useRef(false)
  const prevCurrentBucketIndexRef = useRef<number>(-1)

  const playSubtleConfirmTick = () => {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(18)
      }
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
      if (!AudioCtx) return
      const ctx = new AudioCtx()
      if (ctx.state === 'suspended') void ctx.resume()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(980, ctx.currentTime)
      gain.gain.setValueAtTime(0.08, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.09)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start()
      osc.stop(ctx.currentTime + 0.1)
      setTimeout(() => ctx.close().catch(() => {}), 200)
    } catch {}
  }

  const fetchWithAuthRetry = async (url: string, bypassCache = false): Promise<Response> => {
    const doReq = () =>
      fetch(url, {
        credentials: 'include',
        ...(bypassCache ? { cache: 'no-store' as RequestCache } : {}),
        headers: getTabletNoCacheHeaders(),
        signal: AbortSignal.timeout(8000),
      })
    let res = await doReq()
    if (res.status === 401) {
      const refreshed = await ensureFreshTabletAuth(true).catch(() => null)
      if (refreshed) res = await doReq()
    }
    return res
  }

  // Live California clock (cada 15s para detectar con exactitud el minuto de apertura y cierre de la sucursal)
  useEffect(() => {
    const updateClock = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const now = Date.now()
      setNowTickMs(now)
      try {
        setLiveClockText(
          new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          }).format(new Date(now))
        )
      } catch {}
    }
    updateClock()
    const id = setInterval(updateClock, 15_000)
    const onVis = () => {
      if (document.visibilityState === 'visible') updateClock()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  // Cargar horario real de la sucursal (`weekly_hours` + `phone_special_hours` de días festivos) cada 60 min
  useEffect(() => {
    if (!storeId) return
    let cancelled = false
    const loadStoreSchedule = async () => {
      try {
        const res = await fetchWithAuthRetry(`/api/preparador/store-schedule?storeId=${storeId}`, false)
        if (!res.ok || cancelled) return
        const json = await res.json()
        if (cancelled) return
        if (Array.isArray(json?.specialHours)) {
          setSpecialHours(json.specialHours)
        }
        if (json?.store?.id) {
          setStores((prev) =>
            prev.map((s) =>
              String(s.id) === String(json.store.id)
                ? {
                    ...s,
                    opening_time: json.store.opening_time ?? s.opening_time,
                    closing_time: json.store.closing_time ?? s.closing_time,
                    weekly_hours: json.store.weekly_hours ?? s.weekly_hours,
                  }
                : s
            )
          )
        }
      } catch (err) {
        console.warn('[Bodega] No se pudo cargar store-schedule (usando weekly_hours local + holidays.ts):', err)
      }
    }
    void loadStoreSchedule()
    const interval = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void loadStoreSchedule()
      }
    }, 60 * 60 * 1000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [storeId, currentBusinessDate])

  // Automatic Date Rollover & Safe Cache Self-Cleaning (sin modal de inactividad de 3h durante horario abierto)
  useEffect(() => {
    const checkDateRollover = (forceToday = false) => {
      const freshBusinessDate = getLAEffectiveBusinessDate()
      setCurrentBusinessDate(freshBusinessDate)

      const prevEffective = effectiveDateRef.current
      const dayChanged = freshBusinessDate !== prevEffective

      if (dayChanged || forceToday) {
        effectiveDateRef.current = freshBusinessDate
        setSelectedDate(freshBusinessDate)
        setManualWeeklySchedule({})
        hasInitializedRef.current = false
        prevCurrentBucketIndexRef.current = -1
        if (storeId) {
          purgeTabletStaleCaches({
            activeStoreId: storeId,
            activeDate: freshBusinessDate,
            activeDow: getDowFromDate(freshBusinessDate),
            forceTokenRefresh: true,
          }).catch(() => {})
        }
      }
    }

    const checkDateReturn = () => {
      const now = Date.now()
      const idleMs = now - lastActivityTimeRef.current
      const freshBusinessDate = getLAEffectiveBusinessDate()
      if (idleMs > 120000 && selectedDate !== freshBusinessDate) {
        checkDateRollover(true)
      }
    }

    checkDateRollover()
    if (storeId) {
      const todayLA = getLAEffectiveBusinessDate()
      purgeTabletStaleCaches({
        activeStoreId: storeId,
        activeDate: todayLA,
        activeDow: getDowFromDate(todayLA),
      }).catch(() => {})
    }

    const intervalId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      checkDateRollover()
      checkDateReturn()
    }, 15000)

    const cacheCleanupTimer = setInterval(() => {
      if (!storeId || isStoreSleepingRef.current) return
      const freshDate = getLAEffectiveBusinessDate()
      purgeTabletStaleCaches({
        activeStoreId: storeId,
        activeDate: freshDate,
        activeDow: getDowFromDate(freshDate),
      }).catch(() => {})
    }, 15 * 60 * 1000)

    let lastWakeAt = 0
    const handleWakeUp = () => {
      const now = Date.now()
      if (now - lastWakeAt < 1500) return
      lastWakeAt = now
      checkDateRollover()
      checkDateReturn()
      if (storeId && !isStoreSleepingRef.current) {
        const todayLA = getLAEffectiveBusinessDate()
        purgeTabletStaleCaches({
          activeStoreId: storeId,
          activeDate: todayLA,
          activeDow: getDowFromDate(todayLA),
        }).catch(() => {})
        fetchPendingRef.current?.()
      }
    }

    window.addEventListener('focus', handleWakeUp)
    window.addEventListener('online', handleWakeUp)
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') handleWakeUp()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    window.addEventListener('touchstart', recordUserActivity, { passive: true })
    window.addEventListener('mousedown', recordUserActivity, { passive: true })
    window.addEventListener('keydown', recordUserActivity, { passive: true })

    return () => {
      clearInterval(intervalId)
      clearInterval(cacheCleanupTimer)
      window.removeEventListener('focus', handleWakeUp)
      window.removeEventListener('online', handleWakeUp)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('touchstart', recordUserActivity)
      window.removeEventListener('mousedown', recordUserActivity)
      window.removeEventListener('keydown', recordUserActivity)
    }
  }, [selectedDate, storeId])

  const normTime = (tm: string) => {
    if (!tm) return '00:00:00'
    const parts = tm.split(':')
    if (parts.length === 2) return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}:00`
    if (parts.length === 3) return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}:${parts[2].padStart(2, '0')}`
    return tm
  }

  // Load Manual Weekly Schedule (5m background polling + visibility guard + timeout + 401 retry)
  useEffect(() => {
    if (!storeId) return
    let cancelled = false

    const fetchManualSchedule = async (overrideDow?: number, overrideDate?: string, bypassCache = false) => {
      const targetDow = overrideDow || businessDow
      const targetStorageKey = `teg_prep_manual_weekly_${storeId}_${targetDow}`
      try {
        const url = bypassCache
          ? `/api/inventory/preparador-manual-schedule?storeId=${storeId}&dow=${targetDow}&_t=${Date.now()}`
          : `/api/inventory/preparador-manual-schedule?storeId=${storeId}&dow=${targetDow}`
        const res = await fetchWithAuthRetry(url, bypassCache)
        if (res.ok && !cancelled) {
          const data = await res.json()
          if (Array.isArray(data) && !cancelled) {
            const map: Record<string, number> = {}
            data.forEach((item: any) => {
              const key = `${normTime(item.interval_start)}_${item.meat_type}`
              map[key] = Number(item.max_lbs)
            })
            setManualWeeklySchedule(map)
            const todayLA = getLAEffectiveBusinessDate()
            safeLocalStorageSet(targetStorageKey, JSON.stringify(map), {
              activeStoreId: storeId,
              activeDate: overrideDate || todayLA,
              activeDow: getDowFromDate(todayLA),
            })
            return
          }
        }
      } catch (e) {
        console.error('Error fetching manual schedule in bodega:', e)
      }

      if (cancelled) return
      const cached = localStorage.getItem(targetStorageKey)
      if (cached) {
        try {
          setManualWeeklySchedule(JSON.parse(cached))
        } catch {}
      } else {
        setManualWeeklySchedule({})
      }
    }

    fetchManualScheduleRef.current = fetchManualSchedule
    fetchManualSchedule()
    const interval = setInterval(() => {
      if (!isStoreSleepingRef.current && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
        fetchManualSchedule()
      }
    }, 300000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [storeId, businessDow])

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [isMuted, setIsMuted] = useState(false)

  const [pendingRequests, setPendingRequests] = useState<PrepRequest[]>([])
  const [beverageAlerts, setBeverageAlerts] = useState<any[]>([])
  const allAlerts = useMemo(
    () =>
      [...pendingRequests, ...beverageAlerts].sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      ),
    [pendingRequests, beverageAlerts]
  )
  const hasAlert = allAlerts.length > 0

  const [meatData, setMeatData] = useState<MeatData[]>([])
  const [fetchingMeat, setFetchingMeat] = useState(false)
  const [carouselBuckets, setCarouselBuckets] = useState<
    { id: string; name?: string; isPeak?: boolean; duration?: number; label: string; data: any[]; isCurrent: boolean }[]
  >([])
  const [activeIndex, setActiveIndex] = useState(0)

  const touchStartRef = useRef<number | null>(null)
  const touchEndRef = useRef<number | null>(null)
  const [showInfoModal, setShowInfoModal] = useState(false)

  // Snap back to AHORA after 15s of inactivity
  useEffect(() => {
    if (activeIndex === currentBucketIndex) return
    const timer = setTimeout(() => {
      setActiveIndex(currentBucketIndex)
    }, 15000)
    return () => clearTimeout(timer)
  }, [activeIndex, currentBucketIndex])

  const containerRef = useRef<HTMLDivElement>(null)
  const bodegaPanelRef = useRef<HTMLDivElement>(null)
  const bodegaCarouselRef = useRef<HTMLDivElement>(null)
  const {
    isFullscreen,
    needsFullscreenRetry,
    isNativeUnsupported,
    toggleFullscreen,
    retryNativeFullscreen,
  } = useTabletFullscreen({ containerRef })
  const [isTimerMaximized, setIsTimerMaximized] = useState(false)
  const wheelThrottleRef = useRef<number>(0)

  useEffect(() => {
    setMounted(true)
    try {
      const savedTheme = localStorage.getItem('teg_bodega_theme')
      if (savedTheme === 'day' || savedTheme === 'night') {
        setBodegaTheme(savedTheme)
      }
    } catch {}
  }, [])

  // Non-passive mouse wheel navigation
  useEffect(() => {
    const targetEl = bodegaCarouselRef.current
    if (!targetEl) return

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const now = Date.now()
      if (now - wheelThrottleRef.current < 260) return
      if (Math.abs(e.deltaY) < 10) return

      if (e.deltaY > 0) {
        wheelThrottleRef.current = now
        setActiveIndex((prev) => (prev < carouselBuckets.length - 1 ? prev + 1 : prev))
      } else if (e.deltaY < 0) {
        wheelThrottleRef.current = now
        setActiveIndex((prev) => (prev > 0 ? prev - 1 : prev))
      }
    }

    targetEl.addEventListener('wheel', handleWheel, { passive: false })
    return () => targetEl.removeEventListener('wheel', handleWheel)
  }, [carouselBuckets.length, hasAlert, isTimerMaximized])

  useEffect(() => {
    if (bodegaPanelRef.current) bodegaPanelRef.current.scrollTop = 0
  }, [activeIndex])

  // Fetch Stores (con guardia !authLoading, weekly_hours reales por día y sorted[0])
  useEffect(() => {
    const fetchStores = async () => {
      const { data } = await supabase
        .from('stores')
        .select('id, name, code, opening_time, closing_time, weekly_hours')
        .eq('is_active', true)
        .order('name')
      if (data && data.length > 0) {
        const sorted = sortStoresAlphabetically(
          data.map((s: any) => ({ ...s, name: formatStoreDisplayName(s.name) })),
          (s: any) => s.name
        )
        setStores(sorted)
        const isSuper = ['admin', 'supervisor'].includes(user?.role?.toLowerCase() || '')
        if (user && !isSuper && user.store_id) {
          const assignedStoreId = String(user.store_id)
          setStoreId(assignedStoreId)
          safeLocalStorageSet('teg_bodega_store', assignedStoreId)
          safeLocalStorageSet('teg_preparador_store', assignedStoreId)
        } else {
          const saved = localStorage.getItem('teg_bodega_store') || localStorage.getItem('teg_preparador_store')
          if (saved && sorted.find((s: any) => String(s.id) === String(saved))) setStoreId(String(saved))
          else setStoreId(String(sorted[0].id))
        }
      }
    }
    if (!authLoading && user) fetchStores()
  }, [supabase, user, authLoading])

  // Load Meat Historial (6 preparaciones lentas/bodega, con timeout y 401 retry)
  useEffect(() => {
    if (!storeId) return
    let cancelled = false
    const fetchHistory = async (overrideDow?: number) => {
      const targetDow = overrideDow || businessDow
      setFetchingMeat(true)
      try {
        const res = await fetchWithAuthRetry(
          `/api/inventory/preparador-history?storeId=${storeId}&dow=${targetDow}`,
          false
        )
        if (!res.ok) return
        const json = await res.json()
        if (!cancelled && Array.isArray(json)) {
          const allowedTypes = ['CABEZA', 'LENGUA', 'CHAMPURRADO', 'AGUACATE', 'FRIJOL MOLIDO', 'ARROZ']
          setMeatData(json.filter((m: any) => allowedTypes.includes(m.meat_type)))
        }
      } catch (err) {
        console.error(err)
      } finally {
        if (!cancelled) setFetchingMeat(false)
      }
    }
    fetchHistoryRef.current = fetchHistory
    fetchHistory()
    return () => {
      cancelled = true
    }
  }, [storeId, businessDow])

  const [intelligenceAcelerador, setIntelligenceAcelerador] = useState(1.0)
  const [weatherAlert, setWeatherAlert] = useState(false)

  useEffect(() => {
    if (!storeId) return
    if (!isToday) {
      setIntelligenceAcelerador(1.0)
      setWeatherAlert(false)
      return
    }
    let cancelled = false
    const fetchIntelligence = async () => {
      try {
        const res = await fetchWithAuthRetry(`/api/preparador/intelligence?store_id=${storeId}`, false)
        if (!res.ok || cancelled) return
        const data = await res.json()
        if (!cancelled && data) {
          if (data.growth_factor) setIntelligenceAcelerador(Number(data.growth_factor) || 1.0)
          if (typeof data.weather_adjustment !== 'undefined') setWeatherAlert(Boolean(data.weather_adjustment))
        }
      } catch (e) {
        console.error('No se pudo obtener la inteligencia predictiva:', e)
      }
    }

    fetchIntelligenceRef.current = fetchIntelligence
    fetchIntelligence()
    const int = setInterval(() => {
      if (!isStoreSleepingRef.current && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
        fetchIntelligence()
      }
    }, 10 * 60 * 1000)
    return () => {
      cancelled = true
      clearInterval(int)
    }
  }, [storeId, isToday])

  // Clock Bucket Updater (CORREGIDO: String(s.id) === String(storeId) para opening_time dinámico real)
  useEffect(() => {
    const updateBuckets = () => {
      const d = new Date()
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hour: 'numeric',
        minute: 'numeric',
        hour12: false,
      })
      const timeParts = formatter.format(d).split(':')
      let h = parseInt(timeParts[0], 10)
      const m = parseInt(timeParts[1], 10)
      if (h === 24) h = 0
      const curM = m >= 30 ? 30 : 0

      const formatTime12 = (hr: number, min: number) => {
        const p = hr >= 12 ? 'pm' : 'am'
        const h12 = hr % 12 === 0 ? 12 : hr % 12
        return `${h12}:${min.toString().padStart(2, '0')}${p}`
      }

      const activeStoreObj = stores.find((s) => String(s.id) === String(storeId))
      let openH = 8
      const effectiveOpenHhMm = activeStoreObj
        ? getStoreEffectiveOpenTimeForDate({
            storeId: activeStoreObj.id,
            weeklyHours: activeStoreObj.weekly_hours,
            openingTime: activeStoreObj.opening_time,
            closingTime: activeStoreObj.closing_time,
            specialHours,
            dateStr: selectedDate,
          })
        : null
      const openSource = effectiveOpenHhMm || activeStoreObj?.opening_time
      if (openSource) {
        const parts = String(openSource).split(':').map(Number)
        if (Number.isFinite(parts[0])) {
          openH = Math.max(6, parts[0] - 1)
        }
      }

      if (viewMode === '30min') {
        const arr: any[] = []
        let tempH = openH
        let tempM = 0
        let foundCurrentIndex = 0

        for (let i = 0; i < 48; i++) {
          const hrStr = tempH.toString().padStart(2, '0')
          const minStr = tempM.toString().padStart(2, '0')
          const bucketId = `${hrStr}:${minStr}:00`

          const nxtM = tempM === 0 ? 30 : 0
          const nxtH = tempM === 30 ? (tempH + 1) % 24 : tempH
          const label = `${formatTime12(tempH, tempM)} – ${formatTime12(nxtH, nxtM)}`

          let data: any[] = []
          if (meatData.length > 0) {
            const allowedTypes = ['CABEZA', 'LENGUA', 'CHAMPURRADO', 'AGUACATE', 'FRIJOL MOLIDO', 'ARROZ']
            data = allowedTypes.map((type) => {
              const mData = meatData.find((md) => md.interval_start === bucketId && md.meat_type === type)
              return {
                interval_start: bucketId,
                meat_type: type,
                avg_lbs: mData ? mData.avg_lbs : 0,
                duration: 0.5,
                samples: mData ? mData.samples : 0,
              }
            })
          }

          const isCurrent = tempH === h && tempM === curM
          if (isCurrent) foundCurrentIndex = i

          arr.push({ id: bucketId, name: '30 MIN', isPeak: false, duration: 0.5, label, isCurrent, data })

          tempH = nxtH
          tempM = nxtM
        }
        const bucketChanged = prevCurrentBucketIndexRef.current !== foundCurrentIndex
        prevCurrentBucketIndexRef.current = foundCurrentIndex
        setCurrentBucketIndex(foundCurrentIndex)
        if (!hasInitializedRef.current || (bucketChanged && Date.now() - lastActivityTimeRef.current > 15000)) {
          setActiveIndex(foundCurrentIndex)
          hasInitializedRef.current = true
        }
        setCarouselBuckets(arr)
      } else {
        const PEAK_PERIODS = [
          { id: 'p1', name: 'Apertura / Desayuno', startH: openH, endH: 11, duration: Math.max(1, 11 - openH), isPeak: false },
          { id: 'p2', name: 'HORA PICO AM', startH: 11, endH: 14, duration: 3, isPeak: true },
          { id: 'p3', name: 'Tarde / Transición', startH: 14, endH: 17, duration: 3, isPeak: false },
          { id: 'p4', name: 'HORA PICO PM', startH: 17, endH: 21, duration: 4, isPeak: true },
          { id: 'p5', name: 'Noche / Cena Tardía', startH: 21, endH: 1, duration: 4, isPeak: false },
          { id: 'p6', name: 'Madrugada / Cierre', startH: 1, endH: openH, duration: (24 - 1 + openH) % 24 || 5, isPeak: false },
        ]

        const isHourInPeriod = (hr: number, startH: number, endH: number) => {
          if (startH < endH) return hr >= startH && hr < endH
          return hr >= startH || hr < endH
        }

        const arr: any[] = []
        let foundCurrentIndex = 0

        PEAK_PERIODS.forEach((period, idx) => {
          const label = `${formatTime12(period.startH, 0)} – ${formatTime12(period.endH, 0)}`
          let data: any[] = []
          if (meatData.length > 0) {
            const allowedTypes = ['CABEZA', 'LENGUA', 'CHAMPURRADO', 'AGUACATE', 'FRIJOL MOLIDO', 'ARROZ']
            data = allowedTypes.map((type) => {
              let totalAvg = 0
              let totalSamples = 0
              meatData.forEach((md) => {
                if (md.meat_type !== type) return
                const [hhStr] = md.interval_start.split(':')
                const hh = parseInt(hhStr, 10)
                if (isHourInPeriod(hh, period.startH, period.endH)) {
                  totalAvg += md.avg_lbs
                  totalSamples += md.samples || 0
                }
              })
              return {
                interval_start: `${period.startH.toString().padStart(2, '0')}:00:00`,
                meat_type: type,
                avg_lbs: totalAvg,
                duration: period.duration,
                samples: totalSamples,
              }
            })
          }

          const isCurrent = isHourInPeriod(h, period.startH, period.endH)
          if (isCurrent) foundCurrentIndex = idx
          arr.push({ id: period.id, name: period.name, isPeak: period.isPeak, duration: period.duration, label, isCurrent, data })
        })

        const bucketChanged = prevCurrentBucketIndexRef.current !== foundCurrentIndex
        prevCurrentBucketIndexRef.current = foundCurrentIndex
        setCurrentBucketIndex(foundCurrentIndex)
        if (!hasInitializedRef.current || (bucketChanged && Date.now() - lastActivityTimeRef.current > 15000)) {
          setActiveIndex(foundCurrentIndex)
          hasInitializedRef.current = true
        }
        setCarouselBuckets(arr)
      }
    }

    updateBucketsRef.current = updateBuckets
    updateBuckets()
    const int = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        updateBuckets()
      }
    }, 15000)
    return () => clearInterval(int)
  }, [meatData, viewMode, storeId, stores, specialHours, selectedDate])

  const [wakeToast, setWakeToast] = useState(false)

  const startSystem = async () => {
    if (audioRef.current) {
      audioRef.current
        .play()
        .then(() => {
          audioRef.current!.pause()
          audioRef.current!.currentTime = 0
        })
        .catch(() => {})
    }
    if (!isStoreSleepingRef.current) {
      try {
        await wakeLock.requestNow()
      } catch {}
    }
    playSubtleConfirmTick()

    const freshDate = getLAEffectiveBusinessDate()
    setCurrentBusinessDate(freshDate)
    setSelectedDate(freshDate)
    effectiveDateRef.current = freshDate
    hasInitializedRef.current = false
    prevCurrentBucketIndexRef.current = -1
    setSystemStarted(true)
  }

  const handleWakeUpTablet = async (silent = false) => {
    if (wakingUpTablet) return
    setWakingUpTablet(true)
    lastActivityTimeRef.current = Date.now()
    if (!isStoreSleepingRef.current) {
      try {
        await wakeLock.requestNow()
      } catch {}
    }
    if (!silent) playSubtleConfirmTick()

    const freshDate = getLAEffectiveBusinessDate()
    const freshDow = getDowFromDate(freshDate)
    setCurrentBusinessDate(freshDate)
    setSelectedDate(freshDate)
    effectiveDateRef.current = freshDate
    hasInitializedRef.current = false
    prevCurrentBucketIndexRef.current = -1

    if (storeId) {
      await purgeTabletStaleCaches({
        activeStoreId: storeId,
        activeDate: freshDate,
        activeDow: freshDow,
        forceTokenRefresh: true,
      }).catch(() => {})
    }

    // Lotes acotados (concurrencia <= 2, Regla Protección de Servidores)
    await Promise.allSettled([
      fetchPendingRef.current?.(),
      fetchHistoryRef.current?.(freshDow),
    ])
    await Promise.allSettled([
      fetchManualScheduleRef.current?.(freshDow, freshDate, true),
      fetchIntelligenceRef.current?.(),
    ])
    setTimeout(() => updateBucketsRef.current?.(), 50)

    setWakingUpTablet(false)
    if (!silent) {
      setWakeToast(true)
      setTimeout(() => setWakeToast(false), 4000)
    }
  }

  // Transición automática de horario:
  // - Al ABRIR el restaurante (`false -> true`): limpia override manual, despierta automáticamente, renueva WakeLock y recarga el día.
  // - Al CERRAR el restaurante (`true -> false`): detiene alarmas de proyección para dormir limpiamente.
  const handleWakeUpRef = useRef(handleWakeUpTablet)
  handleWakeUpRef.current = handleWakeUpTablet
  useEffect(() => {
    if (!storeScheduleStatus) return
    const isNowOpen = storeScheduleStatus.isOpenNow
    const prevOpen = prevStoreOpenRef.current
    prevStoreOpenRef.current = isNowOpen

    if (prevOpen === false && isNowOpen === true) {
      setManualWakeUntilMs(0)
      void wakeLock.requestNow().catch(() => {})
      void handleWakeUpRef.current(true)
    } else if (prevOpen === true && isNowOpen === false) {
      setManualWakeUntilMs(0)
      if (audioRef.current) {
        audioRef.current.pause()
        audioRef.current.currentTime = 0
      }
    }
  }, [storeScheduleStatus?.isOpenNow, wakeLock])

  // Si cambia de sucursal, reiniciar tracking de transición abierto/cerrado y despertar temporal
  useEffect(() => {
    prevStoreOpenRef.current = null
    setManualWakeUntilMs(0)
  }, [storeId])

  // Cuotas automáticas de Champurrado (llave aislada por sucursal + fecha laboral canónica, sin isMuted en deps)
  useEffect(() => {
    if (!systemStarted || !storeId || meatData.length === 0) return

    const checkBeverages = () => {
      if (isStoreSleepingRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const laParts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hour: 'numeric',
        minute: 'numeric',
        hour12: false,
      }).formatToParts(new Date())
      let evalH = Number(laParts.find((p) => p.type === 'hour')?.value ?? '12') % 24
      const currentM = Number(laParts.find((p) => p.type === 'minute')?.value ?? '0')
      if (evalH < 6) evalH += 24
      const currentTimeInMins = evalH * 60 + currentM

      const bizDate = getCaliforniaBusinessDate()
      const ackKey = `teg_galones_ack_${storeId}_${bizDate}`

      const getCumulativeSales = (meatType: string, offsetMins: number) => {
        let totalExpected = 0
        const evaluateTimeInMins = currentTimeInMins + offsetMins
        meatData.forEach((m) => {
          if (m.meat_type !== meatType) return
          let [hh, mm] = m.interval_start.split(':').map(Number)
          if (hh < 6) hh += 24
          const bucketStartMins = hh * 60 + mm
          if (bucketStartMins + 30 <= evaluateTimeInMins) {
            totalExpected += m.avg_lbs
          } else if (bucketStartMins < evaluateTimeInMins) {
            const passedMins = evaluateTimeInMins - bucketStartMins
            totalExpected += m.avg_lbs * (passedMins / 30)
          }
        })
        return totalExpected
      }

      const baseChamp = getCumulativeSales('CHAMPURRADO', 360)
      const totalChamp = baseChamp * intelligenceAcelerador
      const reqGalones = Math.ceil(totalChamp / 20)
      const ackGalones = parseInt(localStorage.getItem(ackKey) || '0', 10)

      const newAlerts: any[] = []
      if (reqGalones > ackGalones) {
        const diff = reqGalones - ackGalones
        for (let i = 0; i < diff; i++) {
          newAlerts.push({
            id: `SYS_CHAMP_${ackGalones + i + 1}`,
            items: ['1 GALON CHAMPURRADO'],
            type: 'CHAMP',
            number: ackGalones + i + 1,
            created_at: new Date().toISOString(),
            is_sys: true,
          })
        }
      }
      setBeverageAlerts(newAlerts)
    }

    checkBeverages()
    const int = setInterval(checkBeverages, 60000)
    return () => clearInterval(int)
  }, [systemStarted, storeId, meatData, intelligenceAcelerador])

  const handleAcknowledgeBeverage = (alert: any) => {
    if (alert.type === 'CHAMP' && storeId) {
      const bizDate = getCaliforniaBusinessDate()
      safeLocalStorageSet(`teg_galones_ack_${storeId}_${bizDate}`, String(alert.number), {
        activeStoreId: storeId,
        activeDate: bizDate,
        activeDow: getDowFromDate(bizDate),
      })
    }
    setBeverageAlerts((prev) => prev.filter((a) => a.id !== alert.id))
    playSubtleConfirmTick()
  }

  // Solicitudes de línea en vivo (columnas explícitas sin SELECT *, LED Realtime real, backoff en horas cerradas/SUBSCRIBED)
  useEffect(() => {
    if (!storeId || !systemStarted) return
    safeLocalStorageSet('teg_bodega_store', storeId)

    let disposed = false
    let pollTimer: ReturnType<typeof setTimeout> | null = null

    const fetchPending = async () => {
      const { data, error } = await supabase
        .from('preparador_requests')
        .select('id, store_id, sender_name, items, status, created_at')
        .eq('store_id', storeId)
        .eq('status', 'PENDING')
        .order('created_at', { ascending: true })
        .limit(50)

      if (!disposed && !error && data) {
        setPendingRequests(data as PrepRequest[])
      }
    }

    fetchPendingRef.current = fetchPending
    void fetchPending()

    const scheduleNextPoll = () => {
      if (disposed) return
      const delayMs = isLosAngelesDeadHours()
        ? 120_000
        : realtimeStatusRef.current === 'live'
          ? 90_000
          : 45_000
      pollTimer = setTimeout(() => {
        if (disposed) return
        if (!isStoreSleepingRef.current && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
          void fetchPending().finally(scheduleNextPoll)
        } else {
          scheduleNextPoll()
        }
      }, delayMs)
    }
    scheduleNextPoll()

    const channel = supabase
      .channel(`preparador-requests-${storeId}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'preparador_requests', filter: `store_id=eq.${storeId}` },
        () => {
          if (!disposed && !isStoreSleepingRef.current) void fetchPending()
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'preparador_requests', filter: `store_id=eq.${storeId}` },
        () => {
          if (!disposed && !isStoreSleepingRef.current) void fetchPending()
        }
      )
      .subscribe((status) => {
        if (disposed) return
        if (status === 'SUBSCRIBED') {
          realtimeStatusRef.current = 'live'
          setRealtimeStatus('live')
          if (!isStoreSleepingRef.current) void fetchPending()
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          realtimeStatusRef.current = 'offline'
          setRealtimeStatus('offline')
        } else {
          realtimeStatusRef.current = 'reconnecting'
          setRealtimeStatus('reconnecting')
        }
      })

    return () => {
      disposed = true
      if (pollTimer) clearTimeout(pollTimer)
      void supabase.removeChannel(channel)
      stopAlarm()
    }
  }, [storeId, systemStarted, supabase])

  useEffect(() => {
    if (isStoreSleeping || (pendingRequests.length === 0 && beverageAlerts.length === 0)) {
      stopAlarm()
    } else if (!isMuted && systemStarted) {
      playAlarm()
    }
  }, [isStoreSleeping, pendingRequests.length, beverageAlerts.length, isMuted, systemStarted])

  const playAlarm = () => {
    if (audioRef.current && (pendingRequests.length > 0 || beverageAlerts.length > 0)) {
      audioRef.current.loop = true
      const playPromise = audioRef.current.play()
      if (playPromise !== undefined) {
        playPromise.catch(() => {})
      }
    }
  }

  const stopAlarm = () => {
    if (audioRef.current) {
      audioRef.current.pause()
      audioRef.current.currentTime = 0
    }
  }

  // Confirmación con rollback seguro si el UPDATE en DB falla
  const handleAcknowledge = async (id: string) => {
    const targetItem = pendingRequests.find((p) => p.id === id)
    if (!targetItem) return
    playSubtleConfirmTick()
    setPendingRequests((prev) => prev.filter((p) => p.id !== id))

    const { error } = await supabase
      .from('preparador_requests')
      .update({ status: 'ACKNOWLEDGED', acknowledged_at: new Date().toISOString() })
      .eq('id', id)

    if (error) {
      console.error('Error al actualizar estado:', error)
      setPendingRequests((prev) =>
        [targetItem, ...prev.filter((p) => p.id !== id)].sort(
          (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
        )
      )
      setAckErrorToast(t('prep.bodegaAckError'))
      setTimeout(() => setAckErrorToast(null), 4000)
    }
  }

  if (!mounted || authLoading) {
    return (
      <div
        className={`h-[calc(100dvh-56px)] flex items-center justify-center ${
          isDark ? 'bg-[#111214]' : 'bg-[#F3EFE7]'
        }`}
      >
        <SurpriseLoader size="lg" className={isDark ? '[&>p]:text-slate-200' : undefined} />
      </div>
    )
  }

  if (!user || !['admin', 'manager', 'supervisor', 'asistente'].includes(user.role?.toLowerCase() || '')) {
    return (
      <div
        className={`p-8 text-center text-[#C8371A] text-2xl font-black min-h-screen ${
          isDark ? 'bg-[#111214]' : 'bg-[#F3EFE7]'
        }`}
      >
        {t('prep.accessDenied')}
      </div>
    )
  }

  const isSuper = ['admin', 'supervisor'].includes(user.role?.toLowerCase() || '')
  const pacePct = Math.round((intelligenceAcelerador - 1) * 100)

  const formatAlertTimeLA = (iso: string) => {
    try {
      return new Date(iso).toLocaleTimeString('en-US', {
        timeZone: 'America/Los_Angeles',
        hour: '2-digit',
        minute: '2-digit',
      })
    } catch {
      return ''
    }
  }

  const formatElapsedShort = (iso: string) => {
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) return t('prep.now')
    const mins = Math.max(0, Math.floor((nowTickMs - ms) / 60_000))
    if (mins < 1) return t('prep.now')
    return t('prep.agoMinutes').replace('{m}', String(mins))
  }

  // Pantalla de Standby / Desbloqueo de Audio (Warm Ceramic Día por defecto / Comal Graphite Noche)
  if (!systemStarted) {
    return (
      <div
        className={`flex flex-col items-center justify-center h-[calc(100dvh-56px)] p-6 transition-colors ${
          isDark ? 'dark bg-[#111214] text-[#F5F2EB]' : 'bg-[#F3EFE7] text-[#171614]'
        }`}
      >
        <div
          className={`p-8 sm:p-10 rounded-2xl max-w-lg w-full text-center shadow-xl border ${
            isDark
              ? 'bg-[#181A1F] border-[#2C3038]'
              : 'bg-white border-[#D8D0C2] border-b-[4px] border-b-[#BFB5A3]'
          }`}
        >
          <div
            className={`w-16 h-16 rounded-2xl border flex items-center justify-center mx-auto mb-5 ${
              isDark
                ? 'bg-[#3A1614] border-[#7F1D1D] text-[#EF4444]'
                : 'bg-[#FDECE8] border-[#E7B5AA] text-[#C8371A]'
            }`}
          >
            <AlertOctagon className="w-9 h-9" />
          </div>
          <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tight mb-2">
            {t('prep.bodegaTitle')}
          </h1>
          <p
            className={`font-semibold mb-8 text-sm sm:text-base ${
              isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'
            }`}
          >
            {t('prep.systemStandbyDesc')}
          </p>

          <button
            type="button"
            onClick={startSystem}
            className="w-full h-16 rounded-xl bg-[#C8371A] hover:bg-[#A82D15] border border-[#9A2711] border-b-[4px] border-b-[#7F1D1D] active:translate-y-[1px] text-lg sm:text-xl font-black text-white uppercase tracking-wide flex items-center justify-center gap-3 cursor-pointer shadow-sm"
          >
            <Sun className="w-6 h-6" />
            <span>{t('prep.wakeUpTablet')}</span>
          </button>

          <audio ref={audioRef} src="/sounds/alarm.mp3" preload="auto" className="hidden" />
        </div>
      </div>
    )
  }

  const currentBucket = carouselBuckets[activeIndex] || null
  const totalBuckets = Math.max(1, carouselBuckets.length)
  const progressPct = Math.min(100, Math.max(2, ((activeIndex + 1) / totalBuckets) * 100))

  const surfaceBar = hasAlert
    ? isDark
      ? 'bg-[#3A1210] border-b border-[#7F1D1D] text-[#F5F2EB]'
      : 'bg-[#FEF2F2] border-b-2 border-[#DC2626] text-[#171614]'
    : isDark
      ? 'bg-[#181A1F] border-b border-[#2C3038] text-[#F5F2EB]'
      : 'bg-white border-b border-[#D8D0C2] text-[#171614]'

  const pillMuted = isDark
    ? 'bg-[#111214] border border-[#2C3038] text-[#D1D5DB]'
    : 'bg-[#F3EFE7] border border-[#D8D0C2] text-[#3F3B35]'

  const btnNeutral = isDark
    ? 'bg-[#23272F] hover:bg-[#2C313B] text-[#F5F2EB] border border-[#343944] border-b-[3px] border-b-[#090A0C]'
    : 'bg-white hover:bg-[#F7F4EE] text-[#171614] border border-[#D8D0C2] border-b-[3px] border-b-[#BFB5A3]'

  const segmentedShell = isDark
    ? 'bg-[#111214] border border-[#2C3038]'
    : 'bg-[#E8E2D6] border border-[#D8D0C2]'

  const segmentedActive = isDark
    ? 'bg-[#F5F2EB] text-[#111214] shadow-xs'
    : 'bg-[#171614] text-white shadow-xs'

  const segmentedInactive = isDark
    ? 'text-[#9CA3AF] hover:text-[#F5F2EB]'
    : 'text-[#5C574F] hover:text-[#171614]'

  return (
    <div
      ref={containerRef}
      className={`${isDark ? 'dark' : ''} flex flex-col overflow-hidden transition-colors ${
        hasAlert
          ? isDark
            ? 'bg-[#2B0C0B] text-[#F5F2EB]'
            : 'bg-[#FEF2F2] text-[#171614]'
          : isDark
            ? 'bg-[#111214] text-[#F5F2EB]'
            : 'bg-[#F3EFE7] text-[#171614]'
      } ${
        isFullscreen ? 'fixed inset-0 z-[9999] h-dvh w-screen' : 'h-[calc(100dvh-56px)]'
      }`}
    >
      <audio ref={audioRef} src="/sounds/alarm.mp3" preload="auto" className="hidden" />

      {/* Toast Confirmación Despertar */}
      <AnimatePresence>
        {wakeToast && (
          <motion.div
            initial={{ opacity: 0, y: -32 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -32 }}
            className="fixed top-3 left-1/2 -translate-x-1/2 z-[999999] bg-[#15803D] text-white px-5 py-3 rounded-xl font-black text-xs sm:text-sm shadow-xl flex items-center gap-2.5 border border-[#86EFAC]/40"
          >
            <CheckCircle2 className="w-5 h-5 shrink-0" />
            <span>{t('prep.tabletAwakeSuccess')}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Error al confirmar entrega */}
      {ackErrorToast && (
        <div className="px-4 py-2 bg-[#C8371A] text-white text-xs sm:text-sm font-black flex items-center justify-center gap-2 shrink-0 z-40">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{ackErrorToast}</span>
        </div>
      )}

      {/* BANNER ROJO PERSISTENTE SI ESTÁ SILENCIADA (protege ollas de frijoles TFS4 y pedidos de línea) */}
      {isMuted && (
        <div className="px-3 sm:px-4 py-2 bg-[#C8371A] border-b-2 border-[#FCA5A5] text-white flex items-center justify-between gap-3 shrink-0 z-40">
          <div className="flex items-center gap-2 min-w-0">
            <VolumeX className="w-5 h-5 shrink-0" />
            <span className="text-xs sm:text-sm font-black uppercase tracking-wide truncate">
              {t('prep.bodegaMutedDangerBanner')}
            </span>
          </div>
          <button
            type="button"
            {...bindInstantTap('bodega:unmute-banner', () => setIsMuted(false))}
            className="h-9 px-3.5 rounded-lg bg-white text-[#9A2711] font-black text-xs uppercase tracking-wide shrink-0 cursor-pointer active:scale-95"
          >
            {t('prep.bodegaUnmuteBtn')}
          </button>
        </div>
      )}

      {/* BANNER DISCRETO SI ESTÁ EN DESPERTAR TEMPORAL FUERA DE HORARIO */}
      {hasManualWakeOverride && storeScheduleStatus?.shouldSleep && (
        <div
          className={`px-3 sm:px-4 py-1.5 border-b flex items-center justify-between gap-3 shrink-0 z-40 ${
            isDark
              ? 'bg-[#142442] border-[#1E3A8A] text-[#DBEAFE]'
              : 'bg-[#E8F0FE] border-[#BFDBFE] text-[#1E3A8A]'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0 text-xs font-bold">
            <Moon className="w-4 h-4 shrink-0" />
            <span className="truncate">{t('prep.bodegaWakeTempActiveBanner')}</span>
          </div>
          <button
            type="button"
            onClick={() => setManualWakeUntilMs(0)}
            className={`h-7 px-3 rounded-lg border text-xs font-black shrink-0 cursor-pointer ${
              isDark
                ? 'bg-[#111214] hover:bg-black border-[#3B82F6]/40 text-white'
                : 'bg-white hover:bg-[#F8FAFC] border-[#93C5FD] text-[#1E3A8A]'
            }`}
          >
            {t('prep.bodegaReturnSleepBtn')}
          </button>
        </div>
      )}

      {/* PANTALLA DE DESCANSO AUTOMÁTICO OLED (SOLO CUANDO EL RESTAURANTE ESTÁ CERRADO SEGÚN SU HORARIO Y DÍAS FESTIVOS) */}
      <AnimatePresence>
        {isStoreSleeping && storeScheduleStatus && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[999998] bg-black text-[#E5E7EB] flex flex-col items-center justify-center p-6 text-center select-none"
          >
            <div className="max-w-xl w-full flex flex-col items-center">
              <div className="w-16 h-16 rounded-2xl bg-[#111827] border border-[#1F2937] flex items-center justify-center mb-5">
                <Moon className="w-8 h-8 text-[#93C5FD]" />
              </div>

              {liveClockText && (
                <div className="text-5xl sm:text-6xl font-black tabular-nums tracking-tight text-white/90 mb-3">
                  {liveClockText}
                </div>
              )}

              <div className="text-sm sm:text-base font-black uppercase tracking-widest text-[#9CA3AF] mb-1">
                {activeStoreRecord?.name || t('prep.bodegaTitle')}
              </div>

              <h2 className="text-xl sm:text-2xl font-black uppercase text-white/90 mb-2">
                {storeScheduleStatus.isClosedAllDayHoliday
                  ? t('prep.bodegaStoreClosedHolidayTitle')
                  : t('prep.bodegaStoreClosedTitle')}
              </h2>

              {storeScheduleStatus.isHoliday && (storeScheduleStatus.holidayNameEs || storeScheduleStatus.holidayNameEn) && (
                <div className="mb-4 px-3.5 py-1.5 rounded-full bg-[#1E293B] border border-[#334155] text-xs sm:text-sm font-extrabold text-[#FCD34D]">
                  {language === 'en'
                    ? storeScheduleStatus.holidayNameEn || storeScheduleStatus.holidayNameEs
                    : storeScheduleStatus.holidayNameEs || storeScheduleStatus.holidayNameEn}
                </div>
              )}

              {storeScheduleStatus.nextOpenFormattedEs && (
                <div className="mt-2 mb-8 px-5 py-3.5 rounded-2xl bg-[#0B0F17] border border-[#1F2937] text-sm sm:text-base font-bold text-[#D1D5DB]">
                  <span className="text-[#9CA3AF]">{t('prep.bodegaAutoWakeLabel')}: </span>
                  <span className="text-[#86EFAC] font-black">
                    {language === 'en'
                      ? `${storeScheduleStatus.nextOpenDayEn || ''} ${storeScheduleStatus.nextOpenFormattedEn || ''}`.trim()
                      : `${storeScheduleStatus.nextOpenDayEs || ''} · ${storeScheduleStatus.nextOpenFormattedEs || ''}`.trim()}
                  </span>
                </div>
              )}

              <button
                type="button"
                onClick={() => {
                  setManualWakeUntilMs(Date.now() + 2 * 60 * 60 * 1000)
                  void wakeLock.requestNow().catch(() => {})
                  void handleWakeUpTablet(false)
                }}
                className="h-12 px-6 rounded-xl bg-[#181A1F] hover:bg-[#23272F] border border-[#374151] text-[#D1D5DB] hover:text-white font-black text-xs sm:text-sm uppercase tracking-wide inline-flex items-center gap-2 cursor-pointer"
              >
                <Sun className="w-4 h-4 text-[#F59E0B]" />
                <span>{t('prep.bodegaWakeTempBtn')}</span>
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* BARRA SUPERIOR UNIFICADA (54px — Gemela visual de PreparadorTopRail en Tableta de Enfrente) */}
      <header
        className={`min-h-[54px] px-3 xl:px-4 py-1.5 flex flex-wrap items-center justify-between gap-2 shrink-0 select-none z-30 ${surfaceBar}`}
      >
        {/* IZQUIERDA: Estación + Sucursal + Controles de Gerente (ocultos en Fullscreen) */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="w-1.5 h-6 rounded-full bg-[#C8371A] shrink-0" />
            <span className="text-sm xl:text-base font-black uppercase tracking-tight whitespace-nowrap">
              {t('prep.bodegaTitle')}
            </span>
          </div>

          <span className={`hidden sm:inline-block h-4 w-px shrink-0 ${isDark ? 'bg-[#2C3038]' : 'bg-[#D8D0C2]'}`} />

          <div className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 h-9 ${pillMuted}`}>
            <Store className="w-3.5 h-3.5 opacity-70 shrink-0" />
            <select
              value={storeId}
              onChange={(e) => {
                if (!isSuper) return
                setStoreId(e.target.value)
                safeLocalStorageSet('teg_bodega_store', e.target.value)
                safeLocalStorageSet('teg_preparador_store', e.target.value)
              }}
              disabled={!isSuper}
              className="bg-transparent text-xs sm:text-sm font-black outline-none disabled:opacity-80"
            >
              {stores.map((s) => (
                <option key={s.id} value={String(s.id)} className="text-slate-900 bg-white">
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          {!isFullscreen && (
            <>
              <div className={`inline-flex p-0.5 rounded-lg text-[11px] font-black ${segmentedShell}`}>
                {(['manual', 'basic', 'advanced'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setCardDisplayMode(m)}
                    className={`px-2.5 py-1 rounded-md cursor-pointer transition-colors ${
                      cardDisplayMode === m ? segmentedActive : segmentedInactive
                    }`}
                  >
                    {m === 'manual' ? t('prep.manualMode') : m === 'basic' ? t('prep.basicMode') : t('prep.advancedMode')}
                  </button>
                ))}
              </div>

              <div className={`inline-flex p-0.5 rounded-lg text-[11px] font-black ${segmentedShell}`}>
                <button
                  type="button"
                  onClick={() => setViewMode('30min')}
                  className={`px-2.5 py-1 rounded-md cursor-pointer transition-colors ${
                    viewMode === '30min' ? segmentedActive : segmentedInactive
                  }`}
                >
                  {t('prep.view30Min')}
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('tramos')}
                  className={`px-2.5 py-1 rounded-md cursor-pointer transition-colors ${
                    viewMode === 'tramos' ? segmentedActive : segmentedInactive
                  }`}
                >
                  {t('prep.viewTramos')}
                </button>
              </div>

              <div
                className={`inline-flex items-center gap-1.5 px-2.5 h-9 rounded-lg border ${
                  isDark
                    ? 'bg-[#111214] border-[#2C3038] text-[#F5F2EB]'
                    : 'bg-white border-[#D8D0C2] text-[#171614]'
                }`}
              >
                <Calendar className={`w-3.5 h-3.5 shrink-0 ${isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'}`} />
                <input
                  type="date"
                  value={selectedDate}
                  max={currentBusinessDate}
                  onChange={(e) => {
                    if (e.target.value) setSelectedDate(e.target.value)
                    recordUserActivity()
                  }}
                  className="bg-transparent font-extrabold text-xs outline-none tabular-nums"
                />
                {!isToday && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedDate(currentBusinessDate)
                      recordUserActivity()
                    }}
                    className="px-2 py-0.5 rounded bg-[#C8371A] text-white text-[10px] font-black uppercase cursor-pointer"
                  >
                    {t('prep.today')}
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        {/* DERECHA: Horario + Reloj + ● EN VIVO + Despertar + Sonido + Día/Noche + TABLETA/SALIR */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {storeScheduleStatus?.isOpenNow && (
            <span
              title={`${t('prep.bodegaTodayHoursLabel')}: ${
                language === 'en'
                  ? `${storeScheduleStatus.todayOpenFormattedEn} – ${storeScheduleStatus.todayCloseFormattedEn}`
                  : `${storeScheduleStatus.todayOpenFormattedEs} – ${storeScheduleStatus.todayCloseFormattedEs}`
              }`}
              className={`hidden 2xl:inline-flex items-center gap-1.5 h-9 px-2.5 rounded-lg text-[11px] font-extrabold whitespace-nowrap ${pillMuted}`}
            >
              <Sun className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
              <span>
                {t('prep.bodegaClosesAtShort')}{' '}
                {language === 'en'
                  ? storeScheduleStatus.todayCloseFormattedEn
                  : storeScheduleStatus.todayCloseFormattedEs}
              </span>
            </span>
          )}
          {liveClockText && (
            <span
              className={`hidden xl:inline text-xs font-black tabular-nums px-1 ${
                isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'
              }`}
            >
              {liveClockText}
            </span>
          )}

          {/* LED REALTIME REAL */}
          <span
            className={`h-[38px] px-2.5 rounded-lg inline-flex items-center gap-1.5 text-xs font-black uppercase tracking-wide border ${
              realtimeStatus === 'live'
                ? isDark
                  ? 'bg-[#122E1F] text-[#86EFAC] border-[#1E4D33]'
                  : 'bg-[#E6F4EA] text-[#14532D] border-[#B7DFC2]'
                : realtimeStatus === 'reconnecting'
                  ? isDark
                    ? 'bg-[#33230B] text-[#FCD34D] border-[#6E4912]'
                    : 'bg-[#FEF3C7] text-[#92400E] border-[#E5B84B]'
                  : isDark
                    ? 'bg-[#3A1614] text-[#FCA5A5] border-[#7F1D1D]'
                    : 'bg-[#FDECE8] text-[#9A2711] border-[#E7B5AA]'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                realtimeStatus === 'live'
                  ? isDark
                    ? 'bg-[#22C55E]'
                    : 'bg-[#15803D]'
                  : realtimeStatus === 'reconnecting'
                    ? 'bg-[#D97706]'
                    : 'bg-[#C8371A]'
              }`}
            />
            <span>
              {realtimeStatus === 'live'
                ? t('prep.liveIndicator')
                : realtimeStatus === 'reconnecting'
                  ? t('prep.bodegaReconnecting')
                  : t('prep.bodegaOffline')}
            </span>
          </span>

          <button
            type="button"
            onClick={() => void handleWakeUpTablet()}
            disabled={wakingUpTablet}
            title={t('prep.wakeUpTabletDesc')}
            className={`h-[38px] px-2.5 rounded-lg text-xs font-black uppercase inline-flex items-center gap-1.5 cursor-pointer active:translate-y-[1px] touch-manipulation disabled:opacity-50 ${
              isFullscreen
                ? isDark
                  ? 'bg-[#33230B] hover:bg-[#442E0E] text-[#FCD34D] border border-[#6E4912] border-b-[3px] border-b-[#1E1406]'
                  : 'bg-[#FEF3C7] hover:bg-[#FDE68A] text-[#92400E] border border-[#E5B84B] border-b-[3px] border-b-[#C9962B]'
                : btnNeutral
            }`}
          >
            <RefreshCw className={`w-4 h-4 shrink-0 ${wakingUpTablet ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">{t('prep.shortWakeBtn')}</span>
          </button>

          <button
            type="button"
            {...bindInstantTap('bodega:mute-toggle', () => setIsMuted((m) => !m))}
            className={`h-[38px] px-3 rounded-lg text-xs font-black uppercase inline-flex items-center gap-1.5 border cursor-pointer active:translate-y-[1px] touch-manipulation ${
              isMuted
                ? 'bg-[#C8371A] text-white border-[#9A2711] border-b-[3px] border-b-[#7F1D1D]'
                : isDark
                  ? 'bg-[#122E1F] text-[#86EFAC] border-[#1E4D33]'
                  : 'bg-[#E6F4EA] text-[#14532D] border-[#B7DFC2]'
            }`}
          >
            {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            <span>{isMuted ? t('prep.bodegaSoundMuted') : t('prep.bodegaSoundActive')}</span>
          </button>

          {!isFullscreen && (
            <button
              type="button"
              onClick={() => handleToggleBodegaTheme(!isDark)}
              title={isDark ? t('prep.themeDay') : t('prep.themeNight')}
              aria-label={isDark ? t('prep.themeDay') : t('prep.themeNight')}
              className={`w-[38px] h-[38px] rounded-lg flex items-center justify-center cursor-pointer active:translate-y-[1px] touch-manipulation ${btnNeutral}`}
            >
              {isDark ? <Sun className="w-4 h-4 text-[#FCD34D]" /> : <Moon className="w-4 h-4 text-[#5C574F]" />}
            </button>
          )}

          {needsFullscreenRetry && !isNativeUnsupported && (
            <button
              type="button"
              data-no-touch-booster="true"
              data-fullscreen-retry="true"
              onClick={retryNativeFullscreen}
              onContextMenu={(e) => e.preventDefault()}
              title={t('prep.retryFullscreenTooltip')}
              className={`h-[38px] px-3 rounded-lg text-xs font-black uppercase inline-flex items-center gap-1.5 cursor-pointer active:translate-y-[1px] touch-manipulation select-none ${
                isDark
                  ? 'bg-[#B45309] hover:bg-[#D97706] text-white border border-[#F59E0B] border-b-[3px] border-b-[#78350F]'
                  : 'bg-[#FEF3C7] hover:bg-[#FDE68A] text-[#92400E] border border-[#D97706] border-b-[3px] border-b-[#B45309]'
              }`}
            >
              <Maximize2 className="w-4 h-4 shrink-0" />
              <span>{t('prep.retryFullscreenBtn')}</span>
            </button>
          )}

          {/* Fullscreen SIEMPRE usa onClick nativo + data-no-touch-booster para preservar transient user activation en Chrome Android */}
          <button
            type="button"
            data-no-touch-booster="true"
            data-fullscreen-exit={isFullscreen ? 'true' : undefined}
            onClick={toggleFullscreen}
            onContextMenu={(e) => e.preventDefault()}
            title={isNativeUnsupported ? t('prep.iosPwaHint') : t('prep.tabletMode')}
            className={`h-[38px] px-3.5 rounded-lg text-xs xl:text-sm font-black uppercase tracking-wide whitespace-nowrap inline-flex items-center gap-1.5 cursor-pointer active:translate-y-[1px] touch-manipulation select-none ${
              isFullscreen
                ? btnNeutral
                : isDark
                  ? 'bg-[#F5F2EB] hover:bg-white text-[#111214] border border-white border-b-[3px] border-b-[#9CA3AF]'
                  : 'bg-[#171614] hover:bg-[#2A2825] text-white border border-[#171614] border-b-[3px] border-b-black'
            }`}
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4 shrink-0" /> : <Maximize2 className="w-4 h-4 shrink-0" />}
            <span>{isFullscreen ? t('prep.shortExitBtn') : t('prep.tablet')}</span>
          </button>
        </div>
      </header>

      {/* ÁREA OPERATIVA PRINCIPAL */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-4 flex items-stretch justify-center">
        <div
          className={
            hasAlert
              ? 'w-full max-w-6xl mx-auto flex flex-col gap-4 pb-12'
              : 'w-full h-full flex flex-col lg:flex-row gap-4 items-stretch max-w-[1680px] mx-auto'
          }
        >
          {/* PANEL IZQUIERDO: 6 PREPARACIONES LENTAS (52% en Split — Warm Ceramic Día / Comal Graphite Noche) */}
          {!hasAlert && !isTimerMaximized && (
            <section
              key="bodega-cooking-pace-panel"
              ref={bodegaPanelRef}
              className={`w-full lg:w-[52%] rounded-2xl border p-3.5 sm:p-4 flex flex-col min-h-0 overflow-hidden shrink-0 lg:shrink ${
                isDark
                  ? 'bg-[#181A1F] border-[#2C3038]'
                  : 'bg-white border-[#D8D0C2] shadow-xs'
              }`}
            >
              {/* Cabecera-Stepper unificada (igual que PreparadorGrillPanel) */}
              <div className="flex items-center justify-between gap-2 pb-2.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setActiveIndex((prev) => Math.max(0, prev - 1))}
                  disabled={activeIndex === 0}
                  aria-label={t('prep.prevBlock')}
                  className={`w-11 h-11 rounded-xl flex items-center justify-center disabled:opacity-30 cursor-pointer active:translate-y-[1px] touch-manipulation shrink-0 ${btnNeutral}`}
                >
                  <ChevronLeft className="w-5 h-5" strokeWidth={2.6} />
                </button>

                <div className="flex-1 min-w-0 text-center">
                  <div className="flex flex-wrap items-center justify-center gap-1.5">
                    {currentBucket?.isCurrent ? (
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border text-xs font-black uppercase tracking-wider ${
                          isDark
                            ? 'bg-[#3A1614] border-[#7F1D1D] text-[#FCA5A5]'
                            : 'bg-[#FDECE8] border-[#E7B5AA] text-[#9A2711]'
                        }`}
                      >
                        <span className={`w-2 h-2 rounded-full ${isDark ? 'bg-[#EF4444]' : 'bg-[#C8371A]'}`} />
                        {t('prep.now')}
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setActiveIndex(currentBucketIndex)}
                        className={`px-2.5 py-0.5 rounded-md text-xs font-black uppercase tracking-wider cursor-pointer ${
                          isDark
                            ? 'bg-[#23272F] border border-[#3B414D] text-[#F5F2EB]'
                            : 'bg-[#171614] text-white'
                        }`}
                      >
                        {t('prep.backToNow')}
                      </button>
                    )}

                    {currentBucket?.isPeak && (
                      <span className="px-2.5 py-0.5 rounded-md bg-[#C8371A] text-white text-xs font-black uppercase tracking-wider">
                        {t('prep.peak')}
                      </span>
                    )}

                    {pacePct !== 0 && (
                      <span
                        className={`px-2.5 py-0.5 rounded-md text-xs font-black tabular-nums border ${
                          pacePct > 0
                            ? isDark
                              ? 'bg-[#3A1614] text-[#FCA5A5] border-[#7F1D1D]'
                              : 'bg-[#FDECE8] text-[#9A2711] border-[#E7B5AA]'
                            : isDark
                              ? 'bg-[#142442] text-[#93C5FD] border-[#1E3A8A]'
                              : 'bg-[#E8F0FE] text-[#1E3A8A] border-[#BFDBFE]'
                        }`}
                      >
                        {t('prep.paceChip')} {pacePct > 0 ? `+${pacePct}%` : `${pacePct}%`}
                      </span>
                    )}

                    {weatherAlert && (
                      <span
                        className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md border text-xs font-black uppercase ${
                          isDark
                            ? 'bg-[#33230B] text-[#FCD34D] border-[#6E4912]'
                            : 'bg-[#FEF3C7] text-[#92400E] border-[#E5B84B]'
                        }`}
                      >
                        <CloudRain className="w-3.5 h-3.5" />
                        {t('prep.weatherChip')}
                      </span>
                    )}
                  </div>

                  <div className="mt-1 flex items-baseline justify-center gap-1.5">
                    <span className="text-sm sm:text-base xl:text-lg font-black tabular-nums tracking-tight truncate">
                      {viewMode === 'tramos' && currentBucket?.name
                        ? `${currentBucket.name} · ${currentBucket.label}`
                        : currentBucket?.label || '—'}
                    </span>
                    <span
                      className={`text-xs xl:text-sm font-extrabold tabular-nums ${
                        isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'
                      }`}
                    >
                      ({activeIndex + 1}/{totalBuckets})
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setShowInfoModal(true)}
                    title={t('prep.calcInfo')}
                    className={`w-10 h-11 rounded-xl flex items-center justify-center cursor-pointer active:translate-y-[1px] ${btnNeutral}`}
                  >
                    <HelpCircle className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveIndex((prev) => Math.min(carouselBuckets.length - 1, prev + 1))}
                    disabled={activeIndex >= carouselBuckets.length - 1}
                    aria-label={t('prep.nextBlock')}
                    className={`w-11 h-11 rounded-xl flex items-center justify-center disabled:opacity-30 cursor-pointer active:translate-y-[1px] touch-manipulation ${btnNeutral}`}
                  >
                    <ChevronRight className="w-5 h-5" strokeWidth={2.6} />
                  </button>
                </div>
              </div>

              {/* Barra progreso 3px */}
              <div
                className={`h-[3px] rounded-full overflow-hidden mb-3 shrink-0 ${
                  isDark ? 'bg-[#23272F]' : 'bg-[#DDD5C5]'
                }`}
              >
                <div
                  className={`h-full transition-all duration-200 ${isDark ? 'bg-[#EF4444]' : 'bg-[#C8371A]'}`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>

              {/* Cuadrícula 2×3 de 6 preparaciones lentas (legible a 3–4 metros en 15.6") */}
              {fetchingMeat && carouselBuckets.length === 0 ? (
                <div className="flex-1 flex items-center justify-center">
                  <SurpriseLoader
                    size="md"
                    message={t('prep.calculatingProjections')}
                    className={isDark ? '[&>p]:text-slate-200' : undefined}
                  />
                </div>
              ) : (
                <div
                  ref={bodegaCarouselRef}
                  className="flex-1 min-h-0 grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3 touch-none"
                  onTouchStart={(e) => {
                    touchEndRef.current = null
                    touchStartRef.current = e.targetTouches[0]?.clientY ?? null
                  }}
                  onTouchMove={(e) => {
                    touchEndRef.current = e.targetTouches[0]?.clientY ?? null
                  }}
                  onTouchEnd={() => {
                    if (touchStartRef.current === null || touchEndRef.current === null) return
                    const distance = touchStartRef.current - touchEndRef.current
                    if (distance > 28 && activeIndex < carouselBuckets.length - 1) {
                      setActiveIndex((prev) => prev + 1)
                    } else if (distance < -28 && activeIndex > 0) {
                      setActiveIndex((prev) => prev - 1)
                    }
                    touchStartRef.current = null
                    touchEndRef.current = null
                  }}
                >
                  {currentBucket &&
                    ['CABEZA', 'LENGUA', 'CHAMPURRADO', 'AGUACATE', 'FRIJOL MOLIDO', 'ARROZ'].map((meatKey) => {
                      const m = currentBucket.data.find((d: any) => d.meat_type === meatKey) || {
                        meat_type: meatKey,
                        avg_lbs: 0,
                        interval_start: currentBucket.id,
                      }
                      const dur = viewMode === 'tramos' ? Math.max(1, Number(currentBucket.duration || 3)) : 1
                      let val = (m.avg_lbs * intelligenceAcelerador) / dur
                      let unitLab = viewMode === 'tramos' ? `${t('prep.lbs')}/h` : t('prep.lbs')
                      let typeLab = m.meat_type
                      let accent = '#C8371A'

                      if (m.meat_type === 'CHAMPURRADO') {
                        val = (m.avg_lbs * intelligenceAcelerador) / 20
                        unitLab = t('prep.bodegaUnitGallons')
                        typeLab = 'CHAMPURRADO'
                        accent = '#F59E0B'
                      } else if (m.meat_type === 'AGUACATE') {
                        val = (m.avg_lbs * intelligenceAcelerador) / 2
                        unitLab = t('prep.bodegaUnitBags')
                        typeLab = 'GUACAMOLE'
                        accent = '#22C55E'
                      } else if (m.meat_type === 'FRIJOL MOLIDO') {
                        accent = '#B45309'
                      } else if (m.meat_type === 'ARROZ') {
                        accent = '#3B82F6'
                      }

                      const maxVal = Math.max(1, Math.ceil(val))
                      const intervalStart = normTime(m.interval_start || currentBucket.id || '00:00:00')
                      const manualKey = `${intervalStart}_${m.meat_type}`
                      const manualScheduledLbs =
                        manualWeeklySchedule[manualKey] !== undefined ? manualWeeklySchedule[manualKey] : maxVal

                      const shownNumber =
                        cardDisplayMode === 'manual'
                          ? String(manualScheduledLbs)
                          : cardDisplayMode === 'basic'
                            ? String(maxVal)
                            : val.toFixed(1)

                      return (
                        <div
                          key={m.meat_type}
                          style={{ borderLeftWidth: '5px', borderLeftColor: accent }}
                          className={`rounded-2xl border border-b-[3px] p-3.5 sm:p-4 flex flex-col justify-between min-h-[128px] transition-colors ${
                            isDark
                              ? 'bg-[#1B1D21] border-[#2C3038] border-b-[#090A0C] text-[#F5F2EB]'
                              : 'bg-[#FAF8F4] border-[#D8D0C2] border-b-[#BFB5A3] text-[#171614]'
                          }`}
                        >
                          <span
                            className={`text-sm sm:text-base font-black uppercase tracking-tight ${
                              isDark ? 'text-[#D1D5DB]' : 'text-[#3F3B35]'
                            }`}
                          >
                            {typeLab}
                          </span>
                          <div className="flex items-baseline gap-1.5 mt-2">
                            <span className="text-4xl xl:text-5xl font-black tabular-nums leading-none">
                              {shownNumber}
                            </span>
                            <span
                              className={`text-xs sm:text-sm font-extrabold ${
                                isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'
                              }`}
                            >
                              {unitLab}
                            </span>
                          </div>
                        </div>
                      )
                    })}
                </div>
              )}
            </section>
          )}

          {/* PANEL DERECHO (O FRANJA STICKY SUPERIOR DURANTE ALERTAS): COOPER TFS4 PERMANENTE */}
          <div
            key="persistent-bean-timer-tfs4"
            className={
              hasAlert
                ? 'w-full shrink-0 sticky top-0 z-30'
                : isTimerMaximized
                  ? 'w-full max-w-4xl mx-auto flex flex-col flex-1 min-h-[540px]'
                  : 'w-full lg:w-[48%] flex flex-col shrink-0 lg:shrink min-h-[540px]'
            }
          >
            <BeanCookingTimerTFS4
              storeId={storeId}
              storeLabel={activeStoreRecord?.name}
              isMuted={isMuted}
              isDark={isDark}
              userRole={user?.role}
              isFullscreen={isFullscreen}
              compactDuringAlert={hasAlert}
              isTimerMaximized={isTimerMaximized}
              onToggleMaximize={() => setIsTimerMaximized((prev) => !prev)}
            />
          </div>

          {/* TARJETAS DE ALERTA DE LÍNEA / PROYECCIÓN CUANDO hasAlert === true (con bindInstantTap anti auto-cierre Alerta #2) */}
          {hasAlert &&
            allAlerts.map((req, idx) => {
              const isSys = Boolean((req as any).is_sys)
              return (
                <div
                  key={`line-alert-${req.id}`}
                  className={`rounded-2xl border-2 flex flex-col lg:flex-row overflow-hidden shadow-2xl shrink-0 ${
                    isSys
                      ? 'bg-[#B45309] border-[#FCD34D]'
                      : 'bg-[#C8371A] border-[#FCA5A5]'
                  } ${idx === 0 ? 'ring-4 ring-white/30' : ''}`}
                >
                  <div className="flex-1 p-5 sm:p-8 flex flex-col justify-center text-white">
                    <div className="flex flex-wrap items-center gap-2 mb-3">
                      <span className="text-xs sm:text-sm font-black tracking-widest uppercase px-2.5 py-1 rounded-md bg-black/30">
                        {isSys ? t('prep.quotaReachedProjection') : t('prep.missingOnLine')}
                      </span>
                      {!isSys && req.sender_name && (
                        <span className="text-xs font-extrabold px-2.5 py-1 rounded-md bg-white/15">
                          {t('prep.bodegaSentBy')}: {req.sender_name}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-3">
                      {req.items.map((item: string, i: number) => (
                        <span
                          key={i}
                          className="inline-block bg-white text-[#171614] font-black text-2xl sm:text-4xl px-5 py-3 rounded-xl shadow-md uppercase leading-none"
                        >
                          {item}
                        </span>
                      ))}
                    </div>

                    <p className="mt-4 text-white/85 font-bold text-sm sm:text-base flex items-center gap-2 tabular-nums">
                      <Clock className="w-4 h-4 shrink-0" />
                      <span>
                        {isSys ? t('prep.alertPrefix') : t('prep.orderPrefix')}
                        {formatAlertTimeLA(req.created_at)} · {formatElapsedShort(req.created_at)}
                      </span>
                    </p>
                  </div>

                  <div className="bg-black/25 p-5 sm:p-6 flex items-center justify-center lg:w-[320px] shrink-0">
                    <button
                      type="button"
                      {...bindInstantTap(`bodega-ack-${req.id}`, () => {
                        if (isSys) handleAcknowledgeBeverage(req)
                        else void handleAcknowledge(req.id)
                      })}
                      className="w-full min-h-[120px] lg:h-full rounded-xl bg-[#15803D] hover:bg-[#166534] border-2 border-[#86EFAC] border-b-[5px] border-b-[#0B3B1D] active:translate-y-[2px] flex flex-col items-center justify-center gap-2 text-white cursor-pointer select-none touch-manipulation"
                    >
                      <CheckCircle2 className="w-14 h-14" strokeWidth={2.8} />
                      <span className="font-black text-2xl sm:text-3xl uppercase tracking-tight">
                        {t('prep.acknowledge')}
                      </span>
                    </button>
                  </div>
                </div>
              )
            })}
        </div>
      </div>

      {/* Info Modal 100% Bilingüe ES/EN (Warm Ceramic Día / Comal Graphite Noche) */}
      <AnimatePresence>
        {showInfoModal && (
          <div
            className="fixed inset-0 z-[99999] bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => setShowInfoModal(false)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              onClick={(e) => e.stopPropagation()}
              className={`border w-full max-w-2xl max-h-[88vh] rounded-2xl shadow-2xl flex flex-col overflow-hidden ${
                isDark
                  ? 'bg-[#181A1F] border-[#2C3038] text-[#F5F2EB]'
                  : 'bg-white border-[#D8D0C2] text-[#171614]'
              }`}
            >
              <div
                className={`px-5 py-4 border-b flex items-center justify-between ${
                  isDark ? 'border-[#2C3038] bg-[#141619]' : 'border-[#E5DED0] bg-[#FAF8F4]'
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <span className="w-1.5 h-6 rounded-full bg-[#C8371A]" />
                  <div>
                    <h2 className="text-lg sm:text-xl font-black">{t('prep.bodegaInfoTitle')}</h2>
                    <p
                      className={`text-xs font-semibold mt-0.5 ${
                        isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'
                      }`}
                    >
                      {t('prep.bodegaInfoDesc')}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowInfoModal(false)}
                  className={`w-9 h-9 rounded-lg flex items-center justify-center cursor-pointer ${btnNeutral}`}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 overflow-y-auto space-y-3 text-xs sm:text-sm">
                <div
                  className={`p-4 rounded-xl border space-y-1.5 ${
                    isDark ? 'bg-[#111214] border-[#2C3038]' : 'bg-[#FAF8F4] border-[#E5DED0]'
                  }`}
                >
                  <h3 className={`font-black text-xs uppercase ${isDark ? 'text-[#FCA5A5]' : 'text-[#9A2711]'}`}>
                    {t('prep.bodegaInfoMeatsTitle')}
                  </h3>
                  <p className={`leading-relaxed ${isDark ? 'text-[#D1D5DB]' : 'text-[#3F3B35]'}`}>
                    {t('prep.bodegaInfoMeatsBody')}
                  </p>
                </div>
                <div
                  className={`p-4 rounded-xl border space-y-1.5 ${
                    isDark ? 'bg-[#111214] border-[#2C3038]' : 'bg-[#FAF8F4] border-[#E5DED0]'
                  }`}
                >
                  <h3 className={`font-black text-xs uppercase ${isDark ? 'text-[#86EFAC]' : 'text-[#14532D]'}`}>
                    {t('prep.bodegaInfoSidesTitle')}
                  </h3>
                  <p className={`leading-relaxed ${isDark ? 'text-[#D1D5DB]' : 'text-[#3F3B35]'}`}>
                    {t('prep.bodegaInfoSidesBody')}
                  </p>
                </div>
                <div
                  className={`p-4 rounded-xl border space-y-1.5 ${
                    isDark ? 'bg-[#111214] border-[#2C3038]' : 'bg-[#FAF8F4] border-[#E5DED0]'
                  }`}
                >
                  <h3 className={`font-black text-xs uppercase ${isDark ? 'text-[#FCD34D]' : 'text-[#92400E]'}`}>
                    {t('prep.bodegaInfoChampTitle')}
                  </h3>
                  <p className={`leading-relaxed ${isDark ? 'text-[#D1D5DB]' : 'text-[#3F3B35]'}`}>
                    {t('prep.bodegaInfoChampBody')}
                  </p>
                </div>
              </div>

              <div
                className={`px-5 py-3.5 border-t flex justify-end ${
                  isDark ? 'border-[#2C3038] bg-[#141619]' : 'border-[#E5DED0] bg-[#FAF8F4]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setShowInfoModal(false)}
                  className={`h-11 px-6 rounded-xl font-black text-xs uppercase cursor-pointer ${
                    isDark ? 'bg-[#F5F2EB] text-[#111214]' : 'bg-[#171614] hover:bg-[#2A2825] text-white'
                  }`}
                >
                  {t('prep.understoodBtn')}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  )
}
