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
 * - Champurrado (Proporción física 1:1): 1 Bolsa Champurrado Mix (SKU 037W, 1 gal) + 1 Galón de Agua (~20–22 vasos de 16 oz; `raw_lbs / 8.0 = Bolsas`).
 *   Control Visual 100% para Cocinero (`ChampurradoMiniPrepCard` + `ChampurradoMasterPanel`, cero decimales, cero `%`, cero tablas)
 *   sincronizado 1:1 con el Cronómetro `#3 Champurrado` y `public.champurrado_live_state`.
 * - Guacamole: demanda dividida entre 2 para indicar bolsas estándar de 2 lbs.
 * - Escucha en tiempo real inserciones en `preparador_requests` con estado `PENDING` (proyección escalar explícita).
 * - Alerta de seguridad por silencio: si `isMuted === true`, muestra un banner rojo persistente imposible de ignorar
 *   con botón `REACTIVAR SONIDO` para evitar frijoles quemados o pedidos de línea perdidos.
 * - Temporizador Digital Cooper TFS4 (`BeanCookingTimerTFS4`): los 3 Cronómetros Dedicados (`#1 Frijoles de la Olla`,
 *   `#2 Frijoles Molidos`, `#3 Champurrado`) permanecen 100% fijos y visibles en la columna derecha (`48%`) en todo momento.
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
 * - FIX (2026-12-29, P0.3a & P1.5e/6/8a):
 *   1) Pasa `preOpenWakeMinutes: 45` a `evaluateStoreSleepWakeStatus` para despertar 45 min antes de apertura (`MORNING_OPEN`).
 *   2) Consume y limpia `externalChampStartRequest` (cero replay al re-montar), bloquea `START_COOKING` si `T3` ya corre,
 *      desacopla `leadTimeMin` de `selectedChampBags` (`baselinePresetSec` = preset de 1 Bolsa), respeta selección manual sticky,
 *      usa `actor: 'BODEGA_TABLET'` y muestra error visible si falla `POST /api/preparador/champurrado`.
 *   3) Filtra Realtime de `champurrado_live_state` por `business_date === currentBusinessDate`, elimina fallback falso `'Rain'`
 *      y aísla fechas pasadas (`!isToday`) sin mezclar `liveState`/`seasonalDailyBags` de hoy con otro DOW ni disparar voz Kore.
 * - UPGRADE (2026-12-29, Alarma Sonora Fuerte de Poner Champurrado):
 *   Reutiliza `/sounds/alarm.mp3` con DSP `3.4x` + ducking + voz oficial `Kore` (`2.8x`, respaldo bocina dual Web Audio),
 *   repitiendo cada `25s` en urgencia/`EXPIRED_6H` y cada `60s` en `PREP_AMBER` (sin sirena cuando `isHardCloseBrake` pide solo tirar),
 *   con botón inteligente `Silenciar 5 min` (se limpia al escalar gravedad o al iniciar hervor), sin colisión con alarma de olla lista,
 *   y sincronía visual pulsante en `ChampurradoMasterPanel`, tarjeta `#3 T3` y corona superior.
 * - FEAT (2026-12-29, Tarjeta azul Drive-Thru): Distingue pedidos `preparador_requests` provenientes de
 *   `INSUMOS DRIVE-THRU` (`DRIVE-THRU` en `sender_name` o `items`) con tarjeta azul `#1D4ED8` y badge amarillo `PARA DRIVE-THRU`.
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
  Coffee,
  HelpCircle,
  LayoutGrid,
  Loader2,
  Maximize2,
  Minimize2,
  Moon,
  RefreshCw,
  Store,
  Sun,
  Truck,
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
import {
  BEAN_TIMER_ALARM_BOOST_GAIN,
  BEAN_TIMER_ALARM_DUCKED_GAIN,
  BEAN_TIMER_ALARM_SOUND_URL,
  BEAN_TIMER_KORE_VOICE_BOOST_GAIN,
  BEAN_TIMER_OFFICIAL_VOICE,
  DEFAULT_BEAN_TIMER_PRESETS,
  getChampurradoBagMinutesMap,
  getChampurradoPresetSecondsForBags,
  sanitizeBeanPresetMap,
  type BeanTimerPresetMap,
} from '@/lib/bean-timer'
import { pickStrictFemaleBrowserVoice } from '@/lib/phone-speech-format'
import {
  evaluateChampurradoVisualDirective,
  snapToValidBagOption,
  type ChampurradoBagBatchOption,
  type ChampurradoCalibratableLevel,
  type ChampurradoHistoryBucketInput,
  type ChampurradoLiveStateRow,
  type ChampurradoT3SnapshotInput,
} from '@/lib/champurrado-control'
import {
  ChampurradoMasterPanel,
  ChampurradoMiniPrepCard,
} from '@/components/preparador/ChampurradoVisualControl'
import ChampurradoTimesModal from '@/components/preparador/ChampurradoTimesModal'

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
  const [champErrorToast, setChampErrorToast] = useState<string | null>(null)
  const champErrorTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showChampError = (msg: string) => {
    if (champErrorTimeoutRef.current) clearTimeout(champErrorTimeoutRef.current)
    setChampErrorToast(msg)
    champErrorTimeoutRef.current = setTimeout(() => {
      setChampErrorToast(null)
    }, 6000)
  }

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
      preOpenWakeMinutes: 45,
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
  const fetchChampLiveStateRef = useRef<((silent?: boolean) => Promise<void>) | null>(null)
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

    const activityOpts: AddEventListenerOptions = { capture: true, passive: true }
    window.addEventListener('pointerdown', recordUserActivity, activityOpts)
    window.addEventListener('touchstart', recordUserActivity, activityOpts)
    window.addEventListener('mousedown', recordUserActivity, activityOpts)
    window.addEventListener('keydown', recordUserActivity, activityOpts)

    return () => {
      clearInterval(intervalId)
      clearInterval(cacheCleanupTimer)
      window.removeEventListener('focus', handleWakeUp)
      window.removeEventListener('online', handleWakeUp)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pointerdown', recordUserActivity, activityOpts)
      window.removeEventListener('touchstart', recordUserActivity, activityOpts)
      window.removeEventListener('mousedown', recordUserActivity, activityOpts)
      window.removeEventListener('keydown', recordUserActivity, activityOpts)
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
  const allAlerts = useMemo(
    () =>
      [...pendingRequests].sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      ),
    [pendingRequests]
  )
  const hasAlert = allAlerts.length > 0

  // Pestañas superiores del Panel Izquierdo (52%): [ 6 PREPARACIONES ] | [ ☕ CHAMPURRADO ]
  const [leftPanelTab, setLeftPanelTab] = useState<'preps' | 'champurrado'>('preps')
  const lastManualLeftTabSwitchMsRef = useRef<number>(0)
  const handleSelectLeftPanelTab = (nextTab: 'preps' | 'champurrado') => {
    lastManualLeftTabSwitchMsRef.current = Date.now()
    setLeftPanelTab(nextTab)
    recordUserActivity()
  }

  // Estado vivo de Champurrado Maestro V2 (Cola FIFO 6h + Rush Real + Estacionalidad 5a + Voz Kore)
  const [champLiveState, setChampLiveState] = useState<ChampurradoLiveStateRow | null>(null)
  const [champTodayActualBuckets, setChampTodayActualBuckets] = useState<ChampurradoHistoryBucketInput[]>([])
  const [champSeasonalDailyBags, setChampSeasonalDailyBags] = useState<number | null>(null)
  const [champLoading, setChampLoading] = useState<boolean>(false)
  const [champMutating, setChampMutating] = useState<boolean>(false)
  const [selectedChampBags, setSelectedChampBags] = useState<ChampurradoBagBatchOption>(1)
  const [champBeanPresets, setChampBeanPresets] = useState<BeanTimerPresetMap>(() => ({
    ...DEFAULT_BEAN_TIMER_PRESETS,
  }))
  const [showChampTimesModal, setShowChampTimesModal] = useState<boolean>(false)
  const lastAutoRecommendedBagsRef = useRef<number>(-1)
  const manualChampBagOverrideRef = useRef<ChampurradoBagBatchOption | null>(null)
  const manualRecAnchorRef = useRef<number>(-1)
  const manualModeAnchorRef = useRef<string>('')
  const currentBusinessDateRef = useRef<string>(currentBusinessDate)
  currentBusinessDateRef.current = currentBusinessDate
  const [t3Snapshot, setT3Snapshot] = useState<ChampurradoT3SnapshotInput | null>(null)
  const externalChampStartSeqRef = useRef<number>(0)
  const [externalChampStartRequest, setExternalChampStartRequest] = useState<{
    seq: number
    bags: ChampurradoBagBatchOption
  } | null>(null)

  const champAudioCtxRef = useRef<AudioContext | null>(null)
  const champAlarmGainNodeRef = useRef<GainNode | null>(null)
  const champVoiceGainNodeRef = useRef<GainNode | null>(null)
  const champKoreRawBytesCacheRef = useRef<Map<string, ArrayBuffer>>(new Map())
  const champKoreBufferCacheRef = useRef<Map<string, AudioBuffer>>(new Map())
  const champKoreInflightFetchRef = useRef<Map<string, Promise<ArrayBuffer | null>>>(new Map())
  const champKoreBlobCacheRef = useRef<Map<string, string>>(new Map())
  const champAlarmRawBytesRef = useRef<ArrayBuffer | null>(null)
  const champAlarmBufferRef = useRef<AudioBuffer | null>(null)
  const activeChampAlarmSourceRef = useRef<AudioBufferSourceNode | null>(null)
  const activeChampHornOscRef = useRef<OscillatorNode | null>(null)
  const activeChampHornIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const champAlarmBurstTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeChampVoiceSourceRef = useRef<AudioBufferSourceNode | null>(null)
  const activeChampVoiceAudioRef = useRef<HTMLAudioElement | null>(null)
  const champAlertSessionGenRef = useRef<number>(0)
  const champSirenBurstGenRef = useRef<number>(0)
  const [isBeanAlarmActive, setIsBeanAlarmActive] = useState<boolean>(false)
  const [champAlarmSnoozeUntilMs, setChampAlarmSnoozeUntilMs] = useState<number>(0)
  const champSnoozedSeverityRef = useRef<string>('')

  const ensureChampAudioContextUnlocked = (): AudioContext | null => {
    if (typeof window === 'undefined') return null
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
      if (!AudioCtx) return null

      if (!champAudioCtxRef.current || champAudioCtxRef.current.state === 'closed') {
        const ctx: AudioContext = new AudioCtx()
        const alarmGain = ctx.createGain()
        const voiceGain = ctx.createGain()
        const highpass = ctx.createBiquadFilter()
        const presence = ctx.createBiquadFilter()
        const limiter = ctx.createDynamicsCompressor()

        alarmGain.gain.setValueAtTime(BEAN_TIMER_ALARM_BOOST_GAIN, ctx.currentTime)
        voiceGain.gain.setValueAtTime(BEAN_TIMER_KORE_VOICE_BOOST_GAIN, ctx.currentTime)

        highpass.type = 'highpass'
        highpass.frequency.setValueAtTime(110, ctx.currentTime)
        highpass.Q.setValueAtTime(0.707, ctx.currentTime)

        presence.type = 'peaking'
        presence.frequency.setValueAtTime(2500, ctx.currentTime)
        presence.Q.setValueAtTime(1.0, ctx.currentTime)
        presence.gain.setValueAtTime(4.0, ctx.currentTime)

        limiter.threshold.setValueAtTime(-2.0, ctx.currentTime)
        limiter.knee.setValueAtTime(4.0, ctx.currentTime)
        limiter.ratio.setValueAtTime(20.0, ctx.currentTime)
        limiter.attack.setValueAtTime(0.001, ctx.currentTime)
        limiter.release.setValueAtTime(0.09, ctx.currentTime)

        alarmGain.connect(highpass)
        voiceGain.connect(highpass)
        highpass.connect(presence)
        presence.connect(limiter)
        limiter.connect(ctx.destination)

        champAudioCtxRef.current = ctx
        champAlarmGainNodeRef.current = alarmGain
        champVoiceGainNodeRef.current = voiceGain
      }

      if (champAudioCtxRef.current.state === 'suspended') {
        champAudioCtxRef.current.resume().catch(() => {})
      }
      return champAudioCtxRef.current
    } catch {
      return null
    }
  }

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
  } = useTabletFullscreen({
    containerRef,
    autoLockOnTouchTablet: true,
  })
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
        .select('id, name, code, opening_time, closing_time, weekly_hours, latitude, longitude, has_drive_thru')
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
  const [intelligenceTempF, setIntelligenceTempF] = useState<number | null>(null)
  const [intelligenceWeatherSignal, setIntelligenceWeatherSignal] = useState<string | number | null>(null)
  const [liveStoreTempF, setLiveStoreTempF] = useState<number | null>(null)
  const [liveStoreWeatherCode, setLiveStoreWeatherCode] = useState<number | null>(null)

  useEffect(() => {
    if (!storeId) return
    if (!isToday) {
      setIntelligenceAcelerador(1.0)
      setWeatherAlert(false)
      setIntelligenceTempF(null)
      setIntelligenceWeatherSignal(null)
      return
    }
    let cancelled = false
    const fetchIntelligence = async () => {
      try {
        const res = await fetchWithAuthRetry(`/api/preparador/intelligence?store_id=${storeId}`, false)
        if (!res.ok || cancelled) return
        const data = await res.json()
        if (!cancelled && data) {
          if (typeof data.growth_factor === 'number' && Number.isFinite(data.growth_factor)) {
            setIntelligenceAcelerador(data.growth_factor)
          } else if (
            data.growth_factor !== undefined &&
            data.growth_factor !== null &&
            Number.isFinite(Number(data.growth_factor))
          ) {
            setIntelligenceAcelerador(Number(data.growth_factor))
          }
          if (typeof data.weather_adjustment !== 'undefined') setWeatherAlert(Boolean(data.weather_adjustment))
          const rawTemp = data.temp_f ?? data.tempF ?? data.max_temp_f
          if (rawTemp !== undefined && rawTemp !== null && Number.isFinite(Number(rawTemp))) {
            setIntelligenceTempF(Number(rawTemp))
          }
          const rawCond = data.weather_condition ?? data.weatherCondition ?? data.weather_code ?? null
          if (rawCond !== null && rawCond !== undefined) {
            setIntelligenceWeatherSignal(rawCond)
          }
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

  // Temperatura ambiente y condición climática en vivo de la sucursal (Open-Meteo current, cada 30m, 0 carga en Supabase)
  useEffect(() => {
    const lat = Number(activeStoreRecord?.latitude)
    const lon = Number(activeStoreRecord?.longitude)
    if (!isToday || !Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0 || lon === 0) {
      setLiveStoreTempF(null)
      setLiveStoreWeatherCode(null)
      return
    }

    let cancelled = false
    let activeCtrl: AbortController | null = null

    const fetchLiveStoreWeather = async () => {
      if (cancelled || isStoreSleepingRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      if (activeCtrl) activeCtrl.abort()
      const ctrl = new AbortController()
      activeCtrl = ctrl
      const tId = setTimeout(() => ctrl.abort(), 5000)
      try {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code&temperature_unit=fahrenheit&timezone=America%2FLos_Angeles`
        const res = await fetch(url, { signal: ctrl.signal })
        if (!res.ok || cancelled) return
        const json = await res.json()
        const curTemp = Number(json?.current?.temperature_2m)
        const curCode = Number(json?.current?.weather_code)
        if (!cancelled) {
          if (Number.isFinite(curTemp)) setLiveStoreTempF(curTemp)
          if (Number.isFinite(curCode)) setLiveStoreWeatherCode(curCode)
        }
      } catch {
        // Silencioso: si Open-Meteo tarda o no hay internet externo, usa fallback de intelligence
      } finally {
        clearTimeout(tId)
      }
    }

    void fetchLiveStoreWeather()
    const timer = setInterval(fetchLiveStoreWeather, 30 * 60 * 1000)
    return () => {
      cancelled = true
      if (activeCtrl) activeCtrl.abort()
      clearInterval(timer)
    }
  }, [activeStoreRecord?.id, activeStoreRecord?.latitude, activeStoreRecord?.longitude, isToday])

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
          ...(openH < 11
            ? [{ id: 'p1', name: 'Apertura / Desayuno', startH: openH, endH: 11, duration: 11 - openH, isPeak: false }]
            : []),
          ...(openH < 14
            ? [{ id: 'p2', name: 'HORA PICO AM', startH: Math.max(11, openH), endH: 14, duration: 14 - Math.max(11, openH), isPeak: true }]
            : []),
          ...(openH < 17
            ? [{ id: 'p3', name: 'Tarde / Transición', startH: Math.max(14, openH), endH: 17, duration: 17 - Math.max(14, openH), isPeak: false }]
            : []),
          { id: 'p4', name: 'HORA PICO PM', startH: Math.max(17, Math.min(openH, 20)), endH: 21, duration: Math.max(1, 21 - Math.max(17, Math.min(openH, 20))), isPeak: true },
          { id: 'p5', name: 'Noche / Cena Tardía', startH: 21, endH: 1, duration: 4, isPeak: false },
          { id: 'p6', name: 'Madrugada / Cierre', startH: 1, endH: openH, duration: (24 - 1 + openH) % 24 || 5, isPeak: false },
        ]

        const isHourInPeriod = (hr: number, startH: number, endH: number) => {
          if (startH === endH) return false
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
    ensureChampAudioContextUnlocked()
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
    ensureChampAudioContextUnlocked()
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
    await fetchChampLiveStateRef.current?.(true)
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

  // Sincronización viva de Champurrado Maestro (/api/preparador/champurrado + Realtime champurrado_live_state + polling educado 90s)
  useEffect(() => {
    if (!storeId) return
    let disposed = false
    let activeController: AbortController | null = null

    const loadChampState = async (silent = false) => {
      if (disposed || isStoreSleepingRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return

      if (activeController) activeController.abort()
      const controller = new AbortController()
      activeController = controller
      const timeoutId = setTimeout(() => controller.abort(), 8000)

      if (!silent) setChampLoading(true)
      try {
        const doReq = () =>
          fetch(`/api/preparador/champurrado?store_id=${encodeURIComponent(storeId)}`, {
            credentials: 'include',
            cache: 'no-store',
            headers: getTabletNoCacheHeaders(),
            signal: controller.signal,
          })
        let res = await doReq()
        if (res.status === 401 && !disposed) {
          const refreshed = await ensureFreshTabletAuth(true).catch(() => null)
          if (refreshed && !controller.signal.aborted) {
            res = await doReq()
          }
        }
        if (!res.ok || disposed) return
        const json = await res.json()
        if (!disposed && json) {
          if (json.liveState) {
            setChampLiveState(json.liveState as ChampurradoLiveStateRow)
          }
          if (Array.isArray(json.todayActualBuckets)) {
            setChampTodayActualBuckets(json.todayActualBuckets as ChampurradoHistoryBucketInput[])
          }
          const rawSeasonal = Number(json.seasonalDailyBags)
          setChampSeasonalDailyBags(Number.isFinite(rawSeasonal) && rawSeasonal > 0 ? rawSeasonal : null)
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          console.warn('[Bodega] No se pudo cargar estado vivo de Champurrado:', err)
        }
      } finally {
        clearTimeout(timeoutId)
        if (!disposed && !silent) setChampLoading(false)
      }
    }

    fetchChampLiveStateRef.current = loadChampState
    void loadChampState(false)

    const numericStoreId = Number(storeId)
    const rtChannel =
      Number.isFinite(numericStoreId) && numericStoreId > 0
        ? supabase
            .channel(`bodega-champurrado-live-${numericStoreId}`)
            .on(
              'postgres_changes',
              {
                event: '*',
                schema: 'public',
                table: 'champurrado_live_state',
                filter: `store_id=eq.${numericStoreId}`,
              },
              (payload) => {
                if (disposed || isStoreSleepingRef.current) return
                if (payload.eventType === 'DELETE') {
                  void loadChampState(true)
                } else if (payload.new && typeof payload.new === 'object') {
                  const rowDate = String((payload.new as Record<string, unknown>).business_date || '')
                  if (rowDate && rowDate !== currentBusinessDateRef.current) {
                    return
                  }
                  setChampLiveState(payload.new as ChampurradoLiveStateRow)
                }
              }
            )
            .subscribe()
        : null

    const pollId = setInterval(() => {
      if (disposed || isStoreSleepingRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      if (isLosAngelesDeadHours()) return
      void loadChampState(true)
    }, 90_000)

    const onVis = () => {
      if (document.visibilityState === 'visible' && !isStoreSleepingRef.current) {
        void loadChampState(true)
      }
    }
    document.addEventListener('visibilitychange', onVis)

    return () => {
      disposed = true
      if (activeController) activeController.abort()
      clearInterval(pollId)
      document.removeEventListener('visibilitychange', onVis)
      if (rtChannel) void supabase.removeChannel(rtChannel)
    }
  }, [storeId, currentBusinessDate, supabase])

  const postChampurradoEvent = async (payload: {
    action:
      | 'ENSURE_INIT'
      | 'CALIBRATE_LEVEL'
      | 'CALIBRATE_POT'
      | 'START_COOKING'
      | 'CANCEL_COOKING'
      | 'COMPLETE_COOKING'
      | 'ACK_BULK_ALERT'
      | 'DISCARD_EXPIRED_POT'
      | 'SET_POT_CAPACITY'
    level?: ChampurradoCalibratableLevel
    bags?: number
    duration_sec?: number
  }) => {
    const numericStoreId = Number(storeId)
    if (!Number.isFinite(numericStoreId) || numericStoreId <= 0) return
    setChampMutating(true)
    try {
      const doPost = () =>
        fetch('/api/preparador/champurrado', {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            ...getTabletNoCacheHeaders(),
          },
          body: JSON.stringify({
            store_id: numericStoreId,
            ...payload,
            actor: 'BODEGA_TABLET',
          }),
          signal: AbortSignal.timeout(8000),
        })
      let res = await doPost()
      if (res.status === 401) {
        const refreshed = await ensureFreshTabletAuth(true).catch(() => null)
        if (refreshed) res = await doPost()
      }
      if (res.ok) {
        const json = await res.json().catch(() => null)
        if (json?.liveState) {
          setChampLiveState(json.liveState as ChampurradoLiveStateRow)
        }
      } else {
        console.warn('[Bodega] POST /api/preparador/champurrado HTTP error:', res.status)
        showChampError(t('champurradoMaestro.syncErrorToast'))
      }
    } catch (err) {
      console.warn('[Bodega] Error enviando evento de Champurrado:', err)
      showChampError(t('champurradoMaestro.syncErrorToast'))
    } finally {
      setChampMutating(false)
    }
  }

  const champHistoryBuckets = useMemo(
    () => meatData.filter((m) => m.meat_type === 'CHAMPURRADO'),
    [meatData]
  )

  // Máximo de muestras (`samples`) entre las 6 preparaciones de Bodega = días reales del DOW en los últimos 3 meses (12–13)
  const bodegaHistoryDayCount = useMemo(() => {
    let maxSamples = 0
    for (const m of meatData) {
      const s = Number(m?.samples)
      if (Number.isFinite(s) && s > maxSamples) maxSamples = s
    }
    return maxSamples > 0 ? maxSamples : null
  }, [meatData])

  const champBagTimerMinutes = useMemo(
    () => getChampurradoBagMinutesMap(champBeanPresets),
    [champBeanPresets]
  )

  const champBaselinePresetSec = getChampurradoPresetSecondsForBags(champBeanPresets, 1)
  const champTimerDurationSec =
    t3Snapshot && t3Snapshot.state !== 'IDLE' && Number(t3Snapshot.targetSeconds) > 0
      ? Number(t3Snapshot.targetSeconds)
      : getChampurradoPresetSecondsForBags(champBeanPresets, selectedChampBags)
  const champTimerDurationMin = Math.max(1, Math.round(champTimerDurationSec / 60))

  const effectiveChampTempF = liveStoreTempF ?? intelligenceTempF
  // Jamás asumir 'Rain' desde weatherAlert genérico (weather_factor < 1.0 no siempre es lluvia)
  const effectiveChampWeatherSignal = liveStoreWeatherCode ?? intelligenceWeatherSignal ?? null

  const champDirective = useMemo(
    () =>
      evaluateChampurradoVisualDirective({
        liveState: isToday ? champLiveState : null,
        historyBuckets: champHistoryBuckets,
        todayActualBuckets: isToday ? champTodayActualBuckets : [],
        historyDayCount: bodegaHistoryDayCount,
        seasonalDailyBags: isToday ? champSeasonalDailyBags : null,
        growthFactor: isToday ? intelligenceAcelerador : 1.0,
        tempF: isToday ? effectiveChampTempF : null,
        weatherCodeOrRain: isToday ? effectiveChampWeatherSignal : null,
        t3TimerSnapshot: isToday ? t3Snapshot : null,
        timerPresetSec: champTimerDurationSec,
        baselinePresetSec: champBaselinePresetSec,
        storeSchedule: activeStoreRecord
          ? {
              storeId: activeStoreRecord.id,
              weeklyHours: activeStoreRecord.weekly_hours,
              openingTime: activeStoreRecord.opening_time,
              closingTime: activeStoreRecord.closing_time,
              specialHours,
              todayOpen: storeScheduleStatus?.todayOpen,
              todayClose: storeScheduleStatus?.todayClose,
              isOpenNow: storeScheduleStatus?.isOpenNow,
            }
          : null,
        now: nowTickMs,
      }),
    [
      isToday,
      champLiveState,
      champHistoryBuckets,
      champTodayActualBuckets,
      bodegaHistoryDayCount,
      champSeasonalDailyBags,
      intelligenceAcelerador,
      effectiveChampTempF,
      effectiveChampWeatherSignal,
      t3Snapshot,
      champTimerDurationSec,
      champBaselinePresetSec,
      activeStoreRecord,
      specialHours,
      storeScheduleStatus?.todayOpen,
      storeScheduleStatus?.todayClose,
      storeScheduleStatus?.isOpenNow,
      nowTickMs,
    ]
  )

  useEffect(() => {
    if (!isToday) return
    if (champDirective.lockedBagOptions.includes(selectedChampBags)) {
      manualChampBagOverrideRef.current = null
      setSelectedChampBags(1)
      return
    }
    const rec = champDirective.recommendedBags
    if (rec !== 0) {
      if (manualChampBagOverrideRef.current !== null) {
        const recChangedSinceManual = rec !== manualRecAnchorRef.current
        const escalatedToUrgent =
          (champDirective.visualMode === 'URGENT_RED' || champDirective.freshnessState === 'EXPIRED_6H') &&
          manualModeAnchorRef.current !== champDirective.visualMode
        if (!recChangedSinceManual && !escalatedToUrgent) {
          return
        }
        manualChampBagOverrideRef.current = null
      }
      if (rec !== lastAutoRecommendedBagsRef.current) {
        lastAutoRecommendedBagsRef.current = rec
        setSelectedChampBags(rec)
      }
      return
    }
    lastAutoRecommendedBagsRef.current = 0
  }, [
    isToday,
    champDirective.recommendedBags,
    champDirective.visualMode,
    champDirective.freshnessState,
    champDirective.lockedBagOptions,
    selectedChampBags,
  ])

  const stopChampSirenBurstOnly = () => {
    champSirenBurstGenRef.current += 1
    if (champAlarmBurstTimeoutRef.current) {
      clearTimeout(champAlarmBurstTimeoutRef.current)
      champAlarmBurstTimeoutRef.current = null
    }
    if (activeChampAlarmSourceRef.current) {
      try {
        activeChampAlarmSourceRef.current.onended = null
        activeChampAlarmSourceRef.current.stop()
        activeChampAlarmSourceRef.current.disconnect()
      } catch {}
      activeChampAlarmSourceRef.current = null
    }
    if (activeChampHornIntervalRef.current) {
      clearInterval(activeChampHornIntervalRef.current)
      activeChampHornIntervalRef.current = null
    }
    if (activeChampHornOscRef.current) {
      try {
        activeChampHornOscRef.current.stop()
        activeChampHornOscRef.current.disconnect()
      } catch {}
      activeChampHornOscRef.current = null
    }
    const ctx = champAudioCtxRef.current
    const gainNode = champAlarmGainNodeRef.current
    if (ctx && gainNode) {
      try {
        gainNode.gain.cancelScheduledValues(ctx.currentTime)
        gainNode.gain.setTargetAtTime(BEAN_TIMER_ALARM_BOOST_GAIN, ctx.currentTime, 0.03)
      } catch {}
    }
  }

  const setChampAlarmDucking = (ducked: boolean) => {
    const ctx = champAudioCtxRef.current
    const gainNode = champAlarmGainNodeRef.current
    if (!ctx || !gainNode) return
    const target = ducked ? BEAN_TIMER_ALARM_DUCKED_GAIN : BEAN_TIMER_ALARM_BOOST_GAIN
    try {
      gainNode.gain.cancelScheduledValues(ctx.currentTime)
      gainNode.gain.setTargetAtTime(target, ctx.currentTime, 0.04)
    } catch {
      gainNode.gain.value = target
    }
  }

  const preloadChampAlarmBuffer = async (): Promise<AudioBuffer | null> => {
    if (champAlarmBufferRef.current) return champAlarmBufferRef.current
    if (typeof window === 'undefined') return null
    try {
      if (!champAlarmRawBytesRef.current) {
        const res = await fetch(BEAN_TIMER_ALARM_SOUND_URL, { cache: 'force-cache' })
        if (!res.ok) return null
        const buf = await res.arrayBuffer()
        if (buf.byteLength < 1000) return null
        champAlarmRawBytesRef.current = buf
      }
      const ctx = ensureChampAudioContextUnlocked()
      if (!ctx) return null
      const decoded = await ctx.decodeAudioData(champAlarmRawBytesRef.current.slice(0))
      champAlarmBufferRef.current = decoded
      return decoded
    } catch {
      return null
    }
  }

  const startChampSirenBurst = async (expectedGen: number) => {
    if (champAlertSessionGenRef.current !== expectedGen) return
    stopChampSirenBurstOnly()
    const burstGen = champSirenBurstGenRef.current
    const ctx = ensureChampAudioContextUnlocked()
    if (!ctx) return
    if (ctx.state === 'suspended') {
      await Promise.race([
        ctx.resume().catch(() => {}),
        new Promise((r) => setTimeout(r, 350)),
      ])
    }
    if (
      champAlertSessionGenRef.current !== expectedGen ||
      champSirenBurstGenRef.current !== burstGen ||
      ctx.state !== 'running'
    ) {
      return
    }
    const alarmDest = champAlarmGainNodeRef.current
    if (!alarmDest) return

    setChampAlarmDucking(false)
    let buf = champAlarmBufferRef.current
    if (!buf) {
      buf = await preloadChampAlarmBuffer()
    }
    if (
      champAlertSessionGenRef.current !== expectedGen ||
      champSirenBurstGenRef.current !== burstGen
    ) {
      return
    }

    if (buf) {
      try {
        const src = ctx.createBufferSource()
        src.buffer = buf
        src.loop = true
        src.connect(alarmDest)
        src.start(0)
        activeChampAlarmSourceRef.current = src
        return
      } catch {}
    }

    // Respaldo acústico dual tipo bocina de cocina si alarm.mp3 fallara al decodificarse
    try {
      const osc = ctx.createOscillator()
      const env = ctx.createGain()
      osc.type = 'sawtooth'
      osc.frequency.setValueAtTime(880, ctx.currentTime)
      env.gain.setValueAtTime(0.45, ctx.currentTime)
      osc.connect(env)
      env.connect(alarmDest)
      osc.start()
      activeChampHornOscRef.current = osc
      let toggle = false
      activeChampHornIntervalRef.current = setInterval(() => {
        if (
          champAlertSessionGenRef.current !== expectedGen ||
          champSirenBurstGenRef.current !== burstGen ||
          !activeChampHornOscRef.current
        ) {
          stopChampSirenBurstOnly()
          return
        }
        toggle = !toggle
        try {
          activeChampHornOscRef.current.frequency.setValueAtTime(
            toggle ? 1174.66 : 880,
            ctx.currentTime
          )
        } catch {}
      }, 280)
    } catch {}
  }

  const stopChampActiveAlertAudio = () => {
    champAlertSessionGenRef.current += 1
    stopChampSirenBurstOnly()
    if (activeChampVoiceSourceRef.current) {
      try {
        activeChampVoiceSourceRef.current.onended = null
        activeChampVoiceSourceRef.current.stop()
        activeChampVoiceSourceRef.current.disconnect()
      } catch {}
      activeChampVoiceSourceRef.current = null
    }
    if (activeChampVoiceAudioRef.current) {
      try {
        activeChampVoiceAudioRef.current.onended = null
        activeChampVoiceAudioRef.current.onerror = null
        activeChampVoiceAudioRef.current.pause()
        activeChampVoiceAudioRef.current.removeAttribute('src')
      } catch {}
      activeChampVoiceAudioRef.current = null
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel()
      } catch {}
    }
  }

  useEffect(() => {
    let listenersAttached = true
    const detachUnlock = () => {
      if (!listenersAttached) return
      listenersAttached = false
      window.removeEventListener('pointerdown', onGestureUnlock)
      window.removeEventListener('touchstart', onGestureUnlock)
      window.removeEventListener('click', onGestureUnlock)
      window.removeEventListener('keydown', onGestureUnlock)
    }
    const onGestureUnlock = () => {
      const ctx = ensureChampAudioContextUnlocked()
      void preloadChampAlarmBuffer()
      if (ctx?.state === 'running' && champAlarmBufferRef.current) {
        detachUnlock()
      }
    }
    window.addEventListener('pointerdown', onGestureUnlock, { passive: true })
    window.addEventListener('touchstart', onGestureUnlock, { passive: true })
    window.addEventListener('click', onGestureUnlock, { passive: true })
    window.addEventListener('keydown', onGestureUnlock, { passive: true })

    const blobCache = champKoreBlobCacheRef.current
    const bufferCache = champKoreBufferCacheRef.current
    const rawCache = champKoreRawBytesCacheRef.current
    return () => {
      detachUnlock()
      stopChampActiveAlertAudio()
      blobCache.forEach((url) => {
        try {
          URL.revokeObjectURL(url)
        } catch {}
      })
      blobCache.clear()
      bufferCache.clear()
      rawCache.clear()
      if (champErrorTimeoutRef.current) clearTimeout(champErrorTimeoutRef.current)
      if (champAudioCtxRef.current && champAudioCtxRef.current.state !== 'closed') {
        champAudioCtxRef.current.close().catch(() => {})
      }
    }
  }, [])

  const playChampKitchenChime = () => {
    try {
      const ctx = ensureChampAudioContextUnlocked()
      const alarmDest = champAlarmGainNodeRef.current
      if (!ctx || !alarmDest) return
      const playTone = (freq: number, startSec: number, durSec: number) => {
        const osc = ctx.createOscillator()
        const envGain = ctx.createGain()
        osc.type = 'triangle'
        osc.frequency.setValueAtTime(freq, ctx.currentTime + startSec)
        // Amplitud base 0.85 -> alarmGain (BEAN_TIMER_ALARM_BOOST_GAIN = 3.4x) -> EQ 2.5kHz (+4 dB) -> Limitador (-2 dB)
        envGain.gain.setValueAtTime(0.85, ctx.currentTime + startSec)
        envGain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startSec + durSec)
        osc.connect(envGain)
        envGain.connect(alarmDest)
        osc.start(ctx.currentTime + startSec)
        osc.stop(ctx.currentTime + startSec + durSec + 0.02)
      }
      playTone(784, 0, 0.14)
      playTone(1046.5, 0.16, 0.24)
    } catch {}
  }

  const champAlarmBags: ChampurradoBagBatchOption =
    champDirective.recommendedBags !== 0 ? champDirective.recommendedBags : selectedChampBags

  const isChampBoilAlarmActive =
    systemStarted &&
    !isStoreSleeping &&
    isToday &&
    champDirective.shouldTriggerAlert &&
    !champDirective.isBoiling

  const isChampBoilAlarmClosingDiscardOnly =
    isChampBoilAlarmActive &&
    champDirective.freshnessState === 'EXPIRED_6H' &&
    Boolean(champDirective.isHardCloseBrake) &&
    champDirective.recommendedBags === 0

  const isChampBoilAlarmUrgent =
    isChampBoilAlarmActive &&
    !isChampBoilAlarmClosingDiscardOnly &&
    (champDirective.visualMode === 'URGENT_RED' || champDirective.freshnessState === 'EXPIRED_6H')

  const champAlarmEscalationSig = `${isChampBoilAlarmUrgent ? 'U' : 'A'}|${champDirective.freshnessState}|${
    champDirective.potLevel === 'EMPTY' ? 'EMPTY' : 'NE'
  }`

  const isChampAlarmSnoozed = champAlarmSnoozeUntilMs > nowTickMs
  const champAlarmSnoozeRemainingMin = isChampAlarmSnoozed
    ? Math.max(1, Math.ceil((champAlarmSnoozeUntilMs - nowTickMs) / 60_000))
    : 0

  // Limpia automáticamente el silencio temporal al resolverse la alerta, hervir, o escalar gravedad
  useEffect(() => {
    if (!isChampBoilAlarmActive) {
      if (champAlarmSnoozeUntilMs !== 0) setChampAlarmSnoozeUntilMs(0)
      champSnoozedSeverityRef.current = ''
      return
    }
    if (
      champAlarmSnoozeUntilMs > 0 &&
      champSnoozedSeverityRef.current &&
      champSnoozedSeverityRef.current !== champAlarmEscalationSig
    ) {
      const [prevLevel, prevFresh, prevEmpty] = champSnoozedSeverityRef.current.split('|')
      const [curLevel, curFresh, curEmpty] = champAlarmEscalationSig.split('|')
      const escalated =
        (prevLevel !== 'U' && curLevel === 'U') ||
        (prevFresh !== 'EXPIRED_6H' && curFresh === 'EXPIRED_6H') ||
        (prevEmpty !== 'EMPTY' && curEmpty === 'EMPTY')
      if (escalated) {
        setChampAlarmSnoozeUntilMs(0)
        champSnoozedSeverityRef.current = ''
      }
    }
  }, [isChampBoilAlarmActive, champAlarmEscalationSig, champAlarmSnoozeUntilMs])

  const handleSnoozeChampAlarm = () => {
    recordUserActivity()
    playSubtleConfirmTick()
    stopChampActiveAlertAudio()
    champSnoozedSeverityRef.current = champAlarmEscalationSig
    setChampAlarmSnoozeUntilMs(Date.now() + 5 * 60 * 1000)
  }

  const handleResumeChampAlarm = () => {
    recordUserActivity()
    playSubtleConfirmTick()
    champSnoozedSeverityRef.current = ''
    setChampAlarmSnoozeUntilMs(0)
  }

  const champSpokenPhrase = useMemo(() => {
    const bagsLabel =
      champAlarmBags === 1
        ? t('champurradoMaestro.oneBag')
        : t('champurradoMaestro.nBags', { count: champAlarmBags })
    if (
      champDirective.freshnessState === 'EXPIRED_6H' ||
      champDirective.alertReason === 'EXPIRED_6H'
    ) {
      if (champDirective.isHardCloseBrake && champDirective.recommendedBags === 0) {
        return t('champurradoMaestro.voiceExpired6hClosingAlert')
      }
      return t('champurradoMaestro.voiceExpired6hAlert', { bags: bagsLabel })
    }
    if (
      champDirective.freshnessState === 'EXPIRING_SOON' ||
      champDirective.alertReason === 'EXPIRING_6H'
    ) {
      return t('champurradoMaestro.voiceExpiring6hAlert')
    }
    if (champDirective.visualMode === 'URGENT_RED') {
      return t('champurradoMaestro.voicePrepAlertUrgent', { bags: bagsLabel })
    }
    return t('champurradoMaestro.voicePrepAlert', { bags: bagsLabel })
  }, [
    champDirective.freshnessState,
    champDirective.alertReason,
    champDirective.isHardCloseBrake,
    champDirective.recommendedBags,
    champDirective.visualMode,
    champAlarmBags,
    t,
  ])
  const latestChampSpokenPhraseRef = useRef(champSpokenPhrase)
  latestChampSpokenPhraseRef.current = champSpokenPhrase

  // Auto-foco a pestaña CHAMPURRADO cuando `shouldTriggerAlert` se activa (respeta 60s de cambio manual salvo URGENT_RED / EXPIRED_6H)
  const prevAutoSwitchSignalRef = useRef<string>('')
  useEffect(() => {
    if (!systemStarted || isStoreSleeping || !isToday || !champDirective.shouldTriggerAlert || champDirective.isBoiling) {
      prevAutoSwitchSignalRef.current = ''
      return
    }

    const signal = `${champDirective.alertReason}|${champDirective.freshnessState}|${champDirective.visualMode}|${
      champLiveState?.last_bulk_alert_at || ''
    }`
    if (signal === prevAutoSwitchSignalRef.current) return
    prevAutoSwitchSignalRef.current = signal

    const isUrgentOverride =
      champDirective.visualMode === 'URGENT_RED' || champDirective.freshnessState === 'EXPIRED_6H'

    if (
      isUrgentOverride ||
      Date.now() - lastManualLeftTabSwitchMsRef.current >= 60_000
    ) {
      setLeftPanelTab('champurrado')
    }
  }, [
    systemStarted,
    isStoreSleeping,
    isToday,
    champDirective.shouldTriggerAlert,
    champDirective.isBoiling,
    champDirective.alertReason,
    champDirective.freshnessState,
    champDirective.visualMode,
    champLiveState?.last_bulk_alert_at,
  ])

  // Alarma Sonora Fuerte de Poner Champurrado (/sounds/alarm.mp3 3.4x + ducking + Voz Oficial Kore 2.8x)
  // Cadencia: URGENT_RED / EXPIRED_6H = 2.4s sirena + Kore cada 25s | PREP_AMBER = 1.2s sirena + Kore cada 60s
  // Cierre EXPIRED_6H (solo tirar, recommendedBags === 0): SIN sirena, campanada + voz cada 120s.
  // Se detiene inmediatamente si suena un cronómetro terminado (isBeanAlarmActive), si se silencia 5 min o al iniciar #3.
  const isExpired6hAlert = champDirective.freshnessState === 'EXPIRED_6H'
  useEffect(() => {
    if (
      !isChampBoilAlarmActive ||
      isMuted ||
      isBeanAlarmActive ||
      isChampAlarmSnoozed
    ) {
      stopChampActiveAlertAudio()
      return
    }

    const activeLang: 'es' | 'en' = language === 'en' ? 'en' : 'es'
    const sessionGen = ++champAlertSessionGenRef.current
    const sirenLeadMs = isChampBoilAlarmClosingDiscardOnly
      ? 0
      : isChampBoilAlarmUrgent
        ? 2400
        : 1200
    const repeatEveryMs = isChampBoilAlarmClosingDiscardOnly
      ? 120_000
      : isChampBoilAlarmUrgent
        ? 25_000
        : 60_000

    let cycleInFlight = false
    const announceWithAlarmAndKore = async () => {
      if (cycleInFlight || champAlertSessionGenRef.current !== sessionGen || isStoreSleepingRef.current) return
      cycleInFlight = true
      try {
        const phrase = latestChampSpokenPhraseRef.current
        if (!phrase) return

        // Dispara sirena fuerte primero (o campanada suave si es solo tirar en cierre)
        if (sirenLeadMs > 0) {
          void startChampSirenBurst(sessionGen)
        } else {
          playChampKitchenChime()
        }

        const cacheKey = `${activeLang}:${phrase}`
        let rawBytes = champKoreRawBytesCacheRef.current.get(cacheKey) || null
        let audioBuffer = champKoreBufferCacheRef.current.get(cacheKey) || null
        let blobUrl = champKoreBlobCacheRef.current.get(cacheKey) || null

        if (!rawBytes && !audioBuffer) {
          let inflight = champKoreInflightFetchRef.current.get(cacheKey)
          if (!inflight) {
            inflight = (async (): Promise<ArrayBuffer | null> => {
              try {
                const url = `/api/order-ready/announcement-tts?text=${encodeURIComponent(
                  phrase
                )}&lang=${activeLang}&voice=${BEAN_TIMER_OFFICIAL_VOICE}`
                const res = await fetchWithAuthRetry(url, false)
                if (res.ok) {
                  const bytes = await res.arrayBuffer()
                  if (bytes.byteLength > 1000) return bytes
                }
              } catch {}
              return null
            })()
            champKoreInflightFetchRef.current.set(cacheKey, inflight)
          }
          rawBytes = await inflight.finally(() => {
            champKoreInflightFetchRef.current.delete(cacheKey)
          })
          if (rawBytes) {
            champKoreRawBytesCacheRef.current.set(cacheKey, rawBytes)
          }
        }

        if (rawBytes && !blobUrl) {
          blobUrl = URL.createObjectURL(new Blob([rawBytes], { type: 'audio/wav' }))
          champKoreBlobCacheRef.current.set(cacheKey, blobUrl)
        }

        const ctx = ensureChampAudioContextUnlocked()
        if (ctx && ctx.state === 'suspended') {
          await Promise.race([
            ctx.resume().catch(() => {}),
            new Promise((r) => setTimeout(r, 350)),
          ])
        }

        if (rawBytes && !audioBuffer && ctx) {
          try {
            audioBuffer = await ctx.decodeAudioData(rawBytes.slice(0))
            champKoreBufferCacheRef.current.set(cacheKey, audioBuffer)
          } catch {}
        }

        // Mantener la ráfaga fuerte de sirena antes de atenuar (duck) y hablar Kore
        await new Promise((r) => setTimeout(r, sirenLeadMs > 0 ? sirenLeadMs : 420))
        if (champAlertSessionGenRef.current !== sessionGen || isStoreSleepingRef.current) return

        // Atenúa la sirena mientras habla Kore y garantiza corte limpio al terminar (watchdog 7.5s)
        if (sirenLeadMs > 0) {
          setChampAlarmDucking(true)
          if (champAlarmBurstTimeoutRef.current) clearTimeout(champAlarmBurstTimeoutRef.current)
          champAlarmBurstTimeoutRef.current = setTimeout(() => {
            if (champAlertSessionGenRef.current === sessionGen) stopChampSirenBurstOnly()
          }, 7500)
        }

        const finishVoiceCycle = () => {
          if (champAlertSessionGenRef.current === sessionGen) {
            stopChampSirenBurstOnly()
          }
        }

        // 1) Ruta Principal con Amplificación por Software DSP (2.8x + EQ 2.5kHz + Limitador)
        if (ctx && ctx.state === 'running' && audioBuffer && champVoiceGainNodeRef.current) {
          try {
            if (activeChampVoiceSourceRef.current) {
              try {
                activeChampVoiceSourceRef.current.onended = null
                activeChampVoiceSourceRef.current.stop()
                activeChampVoiceSourceRef.current.disconnect()
              } catch {}
            }
            await new Promise<void>((resolve) => {
              let settled = false
              const done = () => {
                if (!settled) {
                  settled = true
                  clearTimeout(wd)
                  resolve()
                }
              }
              const source = ctx.createBufferSource()
              source.buffer = audioBuffer!
              source.connect(champVoiceGainNodeRef.current!)
              const wd = setTimeout(() => {
                try {
                  source.stop()
                } catch {}
                done()
              }, 9500)
              source.onended = () => {
                if (activeChampVoiceSourceRef.current === source) {
                  activeChampVoiceSourceRef.current = null
                }
                done()
              }
              activeChampVoiceSourceRef.current = source
              source.start(0)
            })
            finishVoiceCycle()
            return
          } catch {}
        }

        // 2) Respaldo HTMLAudioElement
        if (blobUrl) {
          try {
            if (activeChampVoiceAudioRef.current) {
              activeChampVoiceAudioRef.current.pause()
            }
            const played = await new Promise<boolean>((resolve) => {
              let settled = false
              const audio = new Audio(blobUrl!)
              audio.volume = 1.0
              activeChampVoiceAudioRef.current = audio
              const done = (ok: boolean) => {
                if (!settled) {
                  settled = true
                  clearTimeout(wd)
                  audio.onended = null
                  audio.onerror = null
                  if (activeChampVoiceAudioRef.current === audio) activeChampVoiceAudioRef.current = null
                  resolve(ok)
                }
              }
              const wd = setTimeout(() => {
                try {
                  audio.pause()
                } catch {}
                done(false)
              }, 9500)
              audio.onended = () => done(true)
              audio.onerror = () => done(false)
              audio.play().catch(() => done(false))
            })
            if (played) {
              finishVoiceCycle()
              return
            }
          } catch {}
        }

        // 3) Respaldo final speechSynthesis con voz femenina estricta
        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
          try {
            const voices = window.speechSynthesis.getVoices() || []
            const female = pickStrictFemaleBrowserVoice(voices, activeLang)
            await new Promise<void>((resolve) => {
              let settled = false
              const done = () => {
                if (!settled) {
                  settled = true
                  clearTimeout(wd)
                  resolve()
                }
              }
              const utter = new SpeechSynthesisUtterance(phrase)
              if (female) utter.voice = female
              utter.lang = female?.lang || (activeLang === 'en' ? 'en-US' : 'es-MX')
              utter.rate = 0.96
              utter.volume = 1.0
              const wd = setTimeout(done, 8500)
              utter.onend = done
              utter.onerror = done
              window.speechSynthesis.cancel()
              window.speechSynthesis.speak(utter)
            })
          } catch {}
        }
        finishVoiceCycle()
      } finally {
        cycleInFlight = false
      }
    }

    void announceWithAlarmAndKore()
    const reminderId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      void announceWithAlarmAndKore()
    }, repeatEveryMs)

    return () => {
      clearInterval(reminderId)
      stopChampActiveAlertAudio()
    }
  }, [
    isChampBoilAlarmActive,
    isChampBoilAlarmUrgent,
    isChampBoilAlarmClosingDiscardOnly,
    isMuted,
    isBeanAlarmActive,
    isChampAlarmSnoozed,
    isExpired6hAlert,
    language,
  ])

  const activeChampBagsForT3: ChampurradoBagBatchOption =
    t3Snapshot && t3Snapshot.state !== 'IDLE'
      ? snapToValidBagOption(t3Snapshot.cookingBags || champDirective.boilingBags)
      : champDirective.isBoiling
        ? champDirective.boilingBags
        : selectedChampBags

  const handleChampStartBoiling = (bags: ChampurradoBagBatchOption) => {
    if (!isToday) return
    if (t3Snapshot && t3Snapshot.state !== 'IDLE') {
      showChampError(t('champurradoMaestro.t3AlreadyRunningToast'))
      return
    }
    recordUserActivity()
    playSubtleConfirmTick()
    stopChampActiveAlertAudio()
    champSnoozedSeverityRef.current = ''
    setChampAlarmSnoozeUntilMs(0)
    manualChampBagOverrideRef.current = null
    setSelectedChampBags(bags)
    const bagsDurationSec = getChampurradoPresetSecondsForBags(champBeanPresets, bags)
    const seq = ++externalChampStartSeqRef.current
    setExternalChampStartRequest({ seq, bags })
    void postChampurradoEvent({
      action: 'START_COOKING',
      bags,
      duration_sec: bagsDurationSec,
    })
  }

  const handleSaveChampBagTimes = async (
    nextMinutes: Record<ChampurradoBagBatchOption, number>
  ): Promise<boolean> => {
    if (!storeId) return false
    recordUserActivity()
    try {
      const doPut = () =>
        fetch('/api/preparador/bean-timer', {
          method: 'PUT',
          credentials: 'include',
          cache: 'no-store',
          signal: AbortSignal.timeout(8000),
          headers: {
            'Content-Type': 'application/json',
            ...getTabletNoCacheHeaders(),
          },
          body: JSON.stringify({
            mode: 'CHAMPURRADO_BATCH_TIMES',
            storeId,
            bag1Minutes: nextMinutes[1],
            bag2Minutes: nextMinutes[2],
            bag3Minutes: nextMinutes[3],
          }),
        })

      let res = await doPut()
      if (res.status === 401) {
        const refreshed = await ensureFreshTabletAuth(true).catch(() => null)
        if (refreshed) res = await doPut()
      }
      if (!res.ok) return false
      const data = await res.json().catch(() => null)
      if (data?.presets) {
        setChampBeanPresets(sanitizeBeanPresetMap(data.presets))
      } else {
        setChampBeanPresets((prev) =>
          sanitizeBeanPresetMap({
            ...prev,
            CHAMPURRADO: nextMinutes[1] * 60,
            CHAMPURRADO_2: nextMinutes[2] * 60,
            CHAMPURRADO_3: nextMinutes[3] * 60,
          })
        )
      }
      playSubtleConfirmTick()
      return true
    } catch {
      return false
    }
  }

  const handleChampDirectStartFromT3 = (targetSec: number, bags?: ChampurradoBagBatchOption) => {
    recordUserActivity()
    stopChampActiveAlertAudio()
    champSnoozedSeverityRef.current = ''
    setChampAlarmSnoozeUntilMs(0)
    manualChampBagOverrideRef.current = null
    const bagsToBoil: ChampurradoBagBatchOption = bags ?? activeChampBagsForT3
    setSelectedChampBags(bagsToBoil)
    void postChampurradoEvent({
      action: 'START_COOKING',
      bags: bagsToBoil,
      duration_sec: targetSec,
    })
  }

  const handleChampCancelFromT3 = () => {
    void postChampurradoEvent({ action: 'CANCEL_COOKING' })
  }

  const handleChampCompleteFromT3 = () => {
    void postChampurradoEvent({
      action: 'COMPLETE_COOKING',
      bags: activeChampBagsForT3,
    })
  }

  const handleChampCalibrateLevel = (level: ChampurradoCalibratableLevel, targetPot?: 0 | 1 | 2) => {
    recordUserActivity()
    playSubtleConfirmTick()
    if (targetPot !== undefined && activeStoreHasDriveThru) {
      void postChampurradoEvent({
        action: 'CALIBRATE_POT',
        level,
        bags: targetPot,
      })
      return
    }
    void postChampurradoEvent({
      action: 'CALIBRATE_LEVEL',
      level,
    })
  }

  const handleChampAckBulkOrder = () => {
    recordUserActivity()
    playSubtleConfirmTick()
    void postChampurradoEvent({ action: 'ACK_BULK_ALERT' })
  }

  const handleDiscardExpiredChampPot = () => {
    recordUserActivity()
    playSubtleConfirmTick()
    stopChampActiveAlertAudio()
    champSnoozedSeverityRef.current = ''
    setChampAlarmSnoozeUntilMs(0)
    void postChampurradoEvent({ action: 'DISCARD_EXPIRED_POT' })
  }

  const activeStoreHasDriveThru = Boolean(activeStoreRecord?.has_drive_thru === true)

  const handleChampToggleTwoPots = (nextTwoPots: boolean) => {
    if (!isToday) return
    if (nextTwoPots && !activeStoreHasDriveThru) {
      showChampError(t('champurradoMaestro.twoPotsOnlyDtError'))
      return
    }
    recordUserActivity()
    playSubtleConfirmTick()
    void postChampurradoEvent({
      action: 'SET_POT_CAPACITY',
      bags: nextTwoPots ? 6 : 3,
    })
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
    if (isStoreSleeping || pendingRequests.length === 0) {
      stopAlarm()
    } else if (!isMuted && systemStarted) {
      playAlarm()
    }
  }, [isStoreSleeping, pendingRequests.length, isMuted, systemStarted])

  const playAlarm = () => {
    if (audioRef.current && pendingRequests.length > 0) {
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

  // Si la tableta arranca estando la sucursal CERRADA (horario nocturno o día festivo),
  // mostrar de inmediato el overlay OLED negro de descanso en lugar de la pantalla Standby brillante.
  if (!systemStarted && isStoreSleeping && storeScheduleStatus) {
    return (
      <div className="fixed inset-0 z-[999998] bg-black text-[#E5E7EB] flex flex-col items-center justify-center p-6 text-center select-none">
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
              void startSystem()
            }}
            className="h-12 px-6 rounded-xl bg-[#181A1F] hover:bg-[#23272F] border border-[#374151] text-[#D1D5DB] hover:text-white font-black text-xs sm:text-sm uppercase tracking-wide inline-flex items-center gap-2 cursor-pointer"
          >
            <Sun className="w-4 h-4 text-[#F59E0B]" />
            <span>{t('prep.bodegaWakeTempBtn')}</span>
          </button>

          <audio ref={audioRef} src="/sounds/alarm.mp3" preload="auto" className="hidden" />
        </div>
      </div>
    )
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

  const champTabPill = (() => {
    if (champDirective.freshnessState === 'EXPIRED_6H') {
      return {
        text: t('champurradoMaestro.tabPillExpired6h'),
        dotClass: 'bg-[#C8371A]',
        pillClass: isDark
          ? 'bg-[#3A1614] text-[#FCA5A5] border-[#7F1D1D]'
          : 'bg-[#FDECE8] text-[#9A2711] border-[#E7B5AA]',
      }
    }
    if (champDirective.visualMode === 'BOILING_BLUE') {
      return {
        text: t('champurradoMaestro.tabPillBoiling'),
        dotClass: 'bg-[#2563EB]',
        pillClass: isDark
          ? 'bg-[#142442] text-[#93C5FD] border-[#1E3A8A]'
          : 'bg-[#E8F0FE] text-[#1E3A8A] border-[#93C5FD]',
      }
    }
    if (champDirective.freshnessState === 'EXPIRING_SOON') {
      return {
        text: t('champurradoMaestro.tabPillExpiring6h'),
        dotClass: 'bg-[#D97706]',
        pillClass: isDark
          ? 'bg-[#33230B] text-[#FCD34D] border-[#6E4912]'
          : 'bg-[#FEF3C7] text-[#92400E] border-[#E5B84B]',
      }
    }
    if (champDirective.visualMode === 'URGENT_RED') {
      return {
        text: t('champurradoMaestro.tabPillPrepUrgent'),
        dotClass: 'bg-[#C8371A]',
        pillClass: isDark
          ? 'bg-[#3A1614] text-[#FCA5A5] border-[#7F1D1D]'
          : 'bg-[#FDECE8] text-[#9A2711] border-[#E7B5AA]',
      }
    }
    if (champDirective.visualMode === 'PREP_AMBER') {
      return {
        text: t('champurradoMaestro.tabPillPrepNow'),
        dotClass: 'bg-[#D97706]',
        pillClass: isDark
          ? 'bg-[#33230B] text-[#FCD34D] border-[#6E4912]'
          : 'bg-[#FEF3C7] text-[#92400E] border-[#E5B84B]',
      }
    }
    if (champDirective.visualMode === 'CLOSING_LAST_BAG') {
      return {
        text: t('champurradoMaestro.tabPillClosingOne'),
        dotClass: 'bg-[#D97706]',
        pillClass: isDark
          ? 'bg-[#33230B] text-[#FCD34D] border-[#6E4912]'
          : 'bg-[#FEF3C7] text-[#92400E] border-[#E5B84B]',
      }
    }
    const levelKey =
      champDirective.potLevel === 'FULL'
        ? 'champurradoMaestro.badgeFull'
        : champDirective.potLevel === 'THREE_QUARTERS'
          ? 'champurradoMaestro.badgeThreeQuarters'
          : champDirective.potLevel === 'HALF'
            ? 'champurradoMaestro.badgeHalf'
            : champDirective.potLevel === 'LOW'
              ? 'champurradoMaestro.badgeLow'
              : champDirective.potLevel === 'ALMOST_EMPTY'
                ? 'champurradoMaestro.badgeAlmostEmpty'
                : 'champurradoMaestro.badgeEmpty'
    return {
      text: t(levelKey),
      dotClass: 'bg-[#15803D]',
      pillClass: isDark
        ? 'bg-[#122E1F] text-[#86EFAC] border-[#1E4D33]'
        : 'bg-[#E6F4EA] text-[#14532D] border-[#B7DFC2]',
    }
  })()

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

      {/* Error visible al guardar evento de Champurrado o si #3 ya corre */}
      {champErrorToast && (
        <div className="px-4 py-2 bg-[#9A2711] text-white text-xs sm:text-sm font-black flex items-center justify-between gap-2 shrink-0 z-40">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span className="truncate">{champErrorToast}</span>
          </div>
          <button
            type="button"
            onClick={() => setChampErrorToast(null)}
            aria-label={t('prep.beanTimer.closeBtn')}
            className="w-7 h-7 rounded-md bg-white/15 hover:bg-white/25 flex items-center justify-center shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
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

      {/* BARRA SUPERIOR UNIFICADA (48px — Calibrada para Samsung Galaxy Tab S10 FE 1024×640 / 1152×720) */}
      <header
        className={`min-h-[48px] px-2.5 lg:px-3.5 py-1 flex flex-wrap items-center justify-between gap-2 shrink-0 select-none z-30 ${surfaceBar}`}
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

      {/* ÁREA OPERATIVA PRINCIPAL (100% Ancho de Borde a Borde + Split Elástico 52% Izq / 48% Der para S10 FE 16:10) */}
      <div className="flex-1 min-h-0 overflow-y-auto lg:overflow-hidden p-2 sm:p-2.5 lg:p-3 flex items-stretch justify-center">
        <div className="w-full max-w-none h-full min-h-0 flex flex-col lg:flex-row gap-2.5 lg:gap-3 items-stretch">
          {/* COLUMNA IZQUIERDA (52%): Alertas de Línea Activas O Pestañas [ 6 PREPARACIONES | ☕ CHAMPURRADO ] */}
          {hasAlert && !isTimerMaximized && (
            <div className="w-full lg:w-[52%] lg:h-full flex flex-col gap-2.5 min-h-0 overflow-y-auto pr-0.5 shrink-0 lg:shrink">
              {allAlerts.map((req, idx) => {
                const isDriveThruReq =
                  /^DRIVE[- ]?THRU/i.test(String(req.sender_name || '')) ||
                  (Array.isArray(req.items) && req.items.some((it: string) => /drive[- ]?thru/i.test(String(it))))
                return (
                <div
                  key={`line-alert-${req.id}`}
                  className={`rounded-2xl border-2 flex flex-col xl:flex-row overflow-hidden shadow-2xl shrink-0 ${
                    isDriveThruReq
                      ? 'bg-[#1D4ED8] border-[#93C5FD]'
                      : 'bg-[#C8371A] border-[#FCA5A5]'
                  } ${idx === 0 ? 'ring-4 ring-white/30' : ''}`}
                >
                  <div className="flex-1 p-5 sm:p-6 flex flex-col justify-center text-white">
                    <div className="flex flex-wrap items-center gap-2 mb-3">
                      {isDriveThruReq && (
                        <span className="inline-flex items-center gap-1.5 bg-[#FDE047] text-[#171614] font-black text-sm sm:text-base px-3 py-1 rounded-lg uppercase tracking-wide shadow-sm">
                          <Truck className="w-4 h-4 shrink-0" strokeWidth={2.8} />
                          <span>{t('prep.bodegaDriveThruBadge')}</span>
                        </span>
                      )}
                      <span className="text-xs sm:text-sm font-black tracking-widest uppercase px-2.5 py-1 rounded-md bg-black/30">
                        {t('prep.missingOnLine')}
                      </span>
                      {req.sender_name && (
                        <span className="text-xs font-extrabold px-2.5 py-1 rounded-md bg-white/15">
                          {t('prep.bodegaSentBy')}: {req.sender_name}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-2.5">
                      {req.items.map((item: string, i: number) => (
                        <span
                          key={i}
                          className="inline-block bg-white text-[#171614] font-black text-xl sm:text-3xl px-4 py-2.5 rounded-xl shadow-md uppercase leading-none"
                        >
                          {item}
                        </span>
                      ))}
                    </div>

                    <p className="mt-3.5 text-white/85 font-bold text-xs sm:text-sm flex items-center gap-2 tabular-nums">
                      <Clock className="w-4 h-4 shrink-0" />
                      <span>
                        {t('prep.orderPrefix')}
                        {formatAlertTimeLA(req.created_at)} · {formatElapsedShort(req.created_at)}
                      </span>
                    </p>
                  </div>

                  <div className="bg-black/25 p-4 sm:p-5 flex items-center justify-center xl:w-[240px] shrink-0">
                    <button
                      type="button"
                      {...bindInstantTap(`bodega-ack-${req.id}`, () => {
                        void handleAcknowledge(req.id)
                      })}
                      className="w-full min-h-[108px] xl:h-full rounded-xl bg-[#15803D] hover:bg-[#166534] border-2 border-[#86EFAC] border-b-[5px] border-b-[#0B3B1D] active:translate-y-[2px] flex flex-col items-center justify-center gap-1.5 text-white cursor-pointer select-none touch-manipulation"
                    >
                      <CheckCircle2 className="w-12 h-12" strokeWidth={2.8} />
                      <span className="font-black text-xl sm:text-2xl uppercase tracking-tight">
                        {t('prep.acknowledge')}
                      </span>
                    </button>
                  </div>
                </div>
                )
              })}
            </div>
          )}

          {!hasAlert && !isTimerMaximized && (
            <section
              key="bodega-cooking-pace-panel"
              ref={bodegaPanelRef}
              className={`w-full lg:w-[52%] lg:h-full rounded-2xl border p-2.5 lg:p-3 flex flex-col min-h-0 overflow-hidden shrink-0 lg:shrink ${
                isDark
                  ? 'bg-[#181A1F] border-[#2C3038]'
                  : 'bg-white border-[#D8D0C2] shadow-xs'
              }`}
            >
              {/* Selector Físico Superior de 2 Pestañas (clamp calibrado para S10 FE 1024×640 / 1152×720 sin depender de xl:) */}
              <div className={`grid grid-cols-2 gap-1.5 p-1 rounded-xl mb-2 lg:mb-2.5 shrink-0 ${segmentedShell}`}>
                <button
                  type="button"
                  {...bindInstantTap('bodega:tab-six-preps', () => handleSelectLeftPanelTab('preps'))}
                  className={`h-11 lg:h-12 px-2.5 lg:px-3 rounded-lg font-black text-[clamp(0.88rem,1.25vw,1.15rem)] uppercase tracking-tight flex items-center justify-center gap-1.5 lg:gap-2 cursor-pointer transition-colors touch-manipulation select-none ${
                    leftPanelTab === 'preps' ? segmentedActive : segmentedInactive
                  }`}
                >
                  <LayoutGrid className="w-4 h-4 lg:w-5 lg:h-5 shrink-0" />
                  <span className="truncate">{t('champurradoMaestro.tabSixPreps')}</span>
                </button>

                <button
                  type="button"
                  {...bindInstantTap('bodega:tab-champurrado', () => handleSelectLeftPanelTab('champurrado'))}
                  className={`h-11 lg:h-12 px-1.5 lg:px-2.5 rounded-lg font-black text-[clamp(0.8rem,1.12vw,1.12rem)] uppercase tracking-tight flex items-center justify-center gap-1 lg:gap-1.5 cursor-pointer transition-colors touch-manipulation select-none min-w-0 ${
                    leftPanelTab === 'champurrado' ? segmentedActive : segmentedInactive
                  }`}
                >
                  <Coffee className="w-4 h-4 shrink-0" />
                  <span className="truncate">{t('champurradoMaestro.tabChampurrado')}</span>
                  <span
                    className={`inline-flex items-center gap-1 px-1.5 lg:px-2 py-0.5 rounded-full border text-[clamp(0.66rem,0.9vw,0.9rem)] font-black tracking-tight shrink-0 whitespace-nowrap ${champTabPill.pillClass}`}
                  >
                    <span className={`w-1.5 h-1.5 lg:w-2 lg:h-2 rounded-full shrink-0 ${champTabPill.dotClass}`} />
                    <span>{champTabPill.text}</span>
                  </span>
                </button>
              </div>

              {leftPanelTab === 'champurrado' ? (
                <div className="flex-1 min-h-0 flex flex-col gap-1.5">
                  {!isToday && (
                    <div className="px-3 py-1.5 rounded-xl bg-[#FEF3C7] dark:bg-[#33230B] border border-[#E5B84B] dark:border-[#6E4912] text-[#92400E] dark:text-[#FCD34D] text-xs font-black flex items-center justify-between gap-2 shrink-0">
                      <span className="truncate">{t('champurradoMaestro.historicalPreviewNotice')}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedDate(currentBusinessDate)
                          recordUserActivity()
                        }}
                        className="px-2 py-0.5 rounded bg-[#C8371A] text-white text-[10px] font-black uppercase shrink-0 cursor-pointer"
                      >
                        {t('prep.today')}
                      </button>
                    </div>
                  )}
                  <ChampurradoMasterPanel
                    directive={champDirective}
                    selectedBags={selectedChampBags}
                    onSelectBags={(bags) => {
                      recordUserActivity()
                      playSubtleConfirmTick()
                      manualChampBagOverrideRef.current = bags
                      manualRecAnchorRef.current = champDirective.recommendedBags
                      manualModeAnchorRef.current = champDirective.visualMode
                      setSelectedChampBags(bags)
                    }}
                    onStartBoiling={handleChampStartBoiling}
                    onCalibrateLevel={handleChampCalibrateLevel}
                    onDiscardExpiredPot={handleDiscardExpiredChampPot}
                    onAckBulkOrder={handleChampAckBulkOrder}
                    timerDurationMin={champTimerDurationMin}
                    bagTimerMinutes={champBagTimerMinutes}
                    onOpenAdjustTimes={() => {
                      recordUserActivity()
                      playSubtleConfirmTick()
                      setShowChampTimesModal(true)
                    }}
                    hasDriveThru={activeStoreHasDriveThru}
                    onToggleTwoPots={activeStoreHasDriveThru ? handleChampToggleTwoPots : undefined}
                    alarmActive={isChampBoilAlarmActive}
                    alarmUrgent={isChampBoilAlarmUrgent}
                    alarmSnoozed={isChampAlarmSnoozed}
                    alarmSnoozeRemainingMin={champAlarmSnoozeRemainingMin}
                    onSnoozeAlarm={handleSnoozeChampAlarm}
                    onResumeAlarm={handleResumeChampAlarm}
                    loading={isToday && champLoading && !champLiveState}
                    mutating={champMutating || !isToday}
                    className="flex-1 min-h-0"
                  />
                </div>
              ) : (
                <>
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
                  className="flex-1 min-h-0 grid grid-cols-2 sm:grid-cols-3 gap-2 lg:gap-2.5 touch-none"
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
                        return (
                          <ChampurradoMiniPrepCard
                            key="CHAMPURRADO"
                            directive={champDirective}
                            onOpenMaster={() => handleSelectLeftPanelTab('champurrado')}
                          />
                        )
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
                          className={`rounded-2xl border border-b-[3px] p-2.5 lg:p-3.5 flex flex-col justify-between min-h-[82px] lg:min-h-[92px] transition-colors ${
                            isDark
                              ? 'bg-[#1B1D21] border-[#2C3038] border-b-[#090A0C] text-[#F5F2EB]'
                              : 'bg-[#FAF8F4] border-[#D8D0C2] border-b-[#BFB5A3] text-[#171614]'
                          }`}
                        >
                          <span
                            className={`text-[clamp(0.85rem,1.2vw,1.05rem)] font-black uppercase tracking-tight ${
                              isDark ? 'text-[#D1D5DB]' : 'text-[#3F3B35]'
                            }`}
                          >
                            {typeLab}
                          </span>
                          <div className="flex items-baseline gap-1.5 mt-1.5">
                            <span className="text-[clamp(2.15rem,3.6vw,3.15rem)] font-black tabular-nums leading-none">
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
                </>
              )}
            </section>
          )}

          {/* PANEL DERECHO PERMANENTE (48% FIJO SIEMPRE, 100% ALTO ELÁSTICO): 3 CRONÓMETROS DEDICADOS */}
          <div
            key="persistent-bean-timer-tfs4"
            className={
              isTimerMaximized
                ? 'w-full max-w-none lg:h-full flex flex-col flex-1 min-h-0'
                : 'w-full lg:w-[48%] lg:h-full flex flex-col flex-1 lg:flex-none shrink-0 lg:shrink min-h-0'
            }
          >
            {!isStoreSleeping && (
            <BeanCookingTimerTFS4
              storeId={storeId}
              storeLabel={activeStoreRecord?.name}
              isMuted={isMuted || isStoreSleeping}
              isDark={isDark}
              userRole={user?.role}
              isFullscreen={isFullscreen}
              compactDuringAlert={false}
              isTimerMaximized={isTimerMaximized}
              onToggleMaximize={() => setIsTimerMaximized((prev) => !prev)}
              champurradoActiveBags={activeChampBagsForT3}
              externalChampurradoStartRequest={externalChampStartRequest}
              onExternalChampurradoStartConsumed={(seq) => {
                setExternalChampStartRequest((prev) => (prev && prev.seq <= seq ? null : prev))
              }}
              onChampurradoActiveBagsChange={(bags) => {
                recordUserActivity()
                manualChampBagOverrideRef.current = bags
                manualRecAnchorRef.current = champDirective.recommendedBags
                manualModeAnchorRef.current = champDirective.visualMode
                setSelectedChampBags(bags)
              }}
              externalPresetsOverride={champBeanPresets}
              onPresetsChange={setChampBeanPresets}
              onOpenChampurradoTimes={() => {
                recordUserActivity()
                playSubtleConfirmTick()
                setShowChampTimesModal(true)
              }}
              champurradoBoilAlert={{
                active: isChampBoilAlarmActive && !isChampBoilAlarmClosingDiscardOnly,
                urgent: isChampBoilAlarmUrgent,
                expired6h: isExpired6hAlert,
                bags: champAlarmBags,
                snoozed: isChampAlarmSnoozed,
              }}
              onBeanAlarmActiveChange={setIsBeanAlarmActive}
              onFocusChampurradoTab={() => handleSelectLeftPanelTab('champurrado')}
              onChampurradoSnapshotChange={setT3Snapshot}
              onChampurradoDirectStart={handleChampDirectStartFromT3}
              onChampurradoCancel={handleChampCancelFromT3}
              onChampurradoComplete={handleChampCompleteFromT3}
            />
            )}
          </div>
        </div>
      </div>

      {/* Modal Sencillo en Tableta: Ajuste de Tiempos 1 / 2 / 3 Bolsas de Champurrado */}
      <ChampurradoTimesModal
        open={showChampTimesModal}
        initialMinutes={champBagTimerMinutes}
        onClose={() => setShowChampTimesModal(false)}
        onSave={handleSaveChampBagTimes}
      />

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
