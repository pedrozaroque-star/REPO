/**
 * @module components/preparador/PreparadorOrdersAndSupplies
 * @description Panel derecho de la Tableta Preparador (`/inventory/preparador`) que aloja:
 *   1. Barra fija de pestañas `ÓRDENES [N] | INSUMOS [N]` (`52px`, siempre accesible).
 *   2. Dock Intercom Rápido de 1 fila (`56px`, cero truncación): `Café`, `Champurrado`, `Orden Pendiente`,
 *      con confirmación verde real (`callSuccessOrderIds`) y alerta roja reintentable (`callErrorOrderIds`).
 *   3. Riel de Comandas KDS FIFO (`1:1` con Toast KDS) con franja superior completa por canal
 *      (`COMEDOR` verde / `PARA LLEVAR` azul), reloj en vivo (`Hace Xm`), `Smart Auto-Timer (Slauson)`
 *      sin saltos de línea, toggle `Ocultar Bebidas`, y compatibilidad 100% con el radar de proximidad
 *      (`data-orders-hit-zone`, `data-order-card="true"`, `data-order-tap-id`).
 *   4. Pestaña `INSUMOS` con los **35 `ALIMENTOS`** organizados en 5 estaciones de cocina (incluyendo
 *      `Champurrado`, `Queso Fresco` y `Cebolla Asada`) + sub-pestaña **`DESECHABLES` (9)** + carrito inferior
 *      fijo con chips `-1`/`×`, botón sólido `ENVIAR A BODEGA (N)` y feedback visual real (éxito/error).
 *
 * @businessRules
 * - El botón `Champurrado` en `INSUMOS` muestra en vivo el badge azul `"Champurrado hirviendo"` cuando Cocina Trasera
 *   tiene una tanda activa (`cooking_bags > 0` en `public.champurrado_live_state`).
 * - Al enviar una solicitud que incluya `'Champurrado'` desde `INSUMOS`, además de insertar en `preparador_requests`,
 *   notifica en paralelo no-bloqueante a `POST /api/preparador/champurrado` (`CALIBRATE_LEVEL`: `'EMPTY'` si es urgente
 *   `¡SE ACABÓ!`, o `'LOW'` por defecto) para actualizar al instante el dibujo de la olla en Cocina Trasera.
 *
 * @dataFlow
 * - `GET /api/preparador/champurrado?store_id=<id>` + Supabase Realtime (`champurrado_live_state`) -> badge vivo en `INSUMOS`.
 * - `ENVIAR A BODEGA` -> `onSendRequest()` (`preparador_requests`) + `POST /api/preparador/champurrado` (`FRONT_INSUMOS`).
 *
 * @notes
 * - Cumple `.agents/rules/server-db-protection.md` (`AbortController`, guardia `visibilityState`, actualización directa
 *   desde `payload.new` de Realtime sin re-disparar `GET` innecesarios y backoff en horas muertas `4:15–6:59 AM PT`).
 * - FIX (2026-12-29, P1.8a/d): Filtra eventos Realtime de `champurrado_live_state` por jornada laboral actual (`business_date`)
 *   y solo envía `CALIBRATE_LEVEL` (`LOW`/`EMPTY`) cuando `preparador_requests` confirma éxito (evita desincronizar si falla el insert).
 * - FEAT (2026-12-29): Botonera directa "PEDIR AL PARRILLERO · DRIVE-THRU" (`ASADA`, `POLLO`, `PASTOR`) en la parte superior
 *   de `INSUMOS` (scroll-safe `touchAction: 'pan-y'`, `bindForgivingTap`, confirmación real `¡Enviado!` / `¡Ya va en camino!`).
 * - FEAT (2026-12-29, 2 botones INSUMOS): Separa `INSUMOS` (Línea Principal, ámbar) e `INSUMOS DRIVE-THRU` (azul),
 *   con banner informativo azul y botón `Enviar · Drive-Thru` manteniendo `activeTab: 'alimentos' | 'ordenes'` e `items` limpios.
 */

'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Bell,
  BellRing,
  Check,
  CheckCircle2,
  Clock,
  Coffee,
  Eye,
  EyeOff,
  Flame,
  Loader2,
  RefreshCw,
  ShoppingBag,
  Truck,
  Utensils,
  UtensilsCrossed,
  Volume2,
  X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { createClient } from '@/lib/supabase-client'
import { useAuth } from '@/components/ProtectedRoute'
import { ensureFreshTabletAuth, getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import { computeSmartOrderAutoCallPlan, formatCountdownMmSs, type AutoCallTimerConfig } from '@/lib/order-ready-auto-timer'

export interface SupplyStationGroup {
  id: string
  titleKey: string
  accentColor: string
  items: string[]
}

export const FOOD_STATION_GROUPS: SupplyStationGroup[] = [
  {
    id: 'cold',
    titleKey: 'prep.stationCold',
    accentColor: '#15803D',
    items: ['Guacamole', 'Crema', 'Mayonesa', 'Mulitas', 'Quesadillas'],
  },
  {
    id: 'steam',
    titleKey: 'prep.stationSteam',
    accentColor: '#B45309',
    items: ['Arroz', 'Cabeza', 'Lengua', 'Frijol molido', 'Champurrado'],
  },
  {
    id: 'griddle',
    titleKey: 'prep.stationGrillSalsas',
    accentColor: '#1D4ED8',
    items: [
      'Milaneza',
      'Salchicha',
      'Jamon',
      'Huevos',
      'Papelitos',
      'Queso Jack',
      'Queso Fresco',
      'Queso cotija',
      'Queso Nachos',
      'Cebolla y cilantro',
      'Salsa verde',
      'Salsa roja',
    ],
  },
  {
    id: 'meats',
    titleKey: 'prep.stationMeats',
    accentColor: '#C8371A',
    items: [
      'Asada',
      'Pastor',
      'Pollo',
      'Carnitas',
      'Chorizo',
      'Buche',
      'Cebolla Asada',
      'Frijoles de la Olla',
    ],
  },
  {
    id: 'bread',
    titleKey: 'prep.stationTortillas',
    accentColor: '#7C5A2B',
    items: ['Tortillas de maiz', 'Tortillas Burritos', 'Teleras', 'Chips', 'Manteca'],
  },
]

export const DISPOSABLE_ITEMS: string[] = [
  'Cover tacos',
  'Papel tortas',
  'Platos blancos',
  'Platos nachos',
  'Platos (3)',
  'Platos sopes',
  'Charolas rojas',
  'Vasos 4oz',
  'Vasos 8oz',
]

export interface ParsedLineItem {
  name: string
  quantity: number
  modifiers?: string[]
}

export interface PreparadorOrdersAndSuppliesProps {
  isDark: boolean
  hideCookingPanel: boolean
  mobileTab: 'parrilla' | 'insumos' | 'resumen'
  activeTab: 'alimentos' | 'ordenes'
  readyOrdersList: any[]
  callingOrderIds: Set<string>
  callSuccessOrderIds: Set<string>
  callErrorOrderIds: Set<string>
  calledOrderCounts: Record<string, number>
  dismissingOrderIds?: Set<string>
  hideDrinks: boolean
  isSmartAutoVoiceStore: boolean
  autoCallConfig: AutoCallTimerConfig
  smartNowMs: number
  elapsedNowMs: number
  cart: { name: string; qty: number }[]
  sending: boolean
  supplyFeedback: { type: 'success' | 'error'; message: string } | null
  ordersScrollContainerRef: React.RefObject<HTMLDivElement | null>
  suppliesScrollContainerRef: React.RefObject<HTMLDivElement | null>
  onSuppliesScroll: () => void
  onSuppliesTouchStart?: (e: React.TouchEvent<HTMLDivElement>) => void
  onSuppliesTouchMove?: (e: React.TouchEvent<HTMLDivElement>) => void
  onSuppliesTouchCancel?: () => void
  onSuppliesPointerDown?: (e: React.PointerEvent<HTMLDivElement>) => void
  onSuppliesPointerMove?: (e: React.PointerEvent<HTMLDivElement>) => void
  shouldUseScrollSafeOrderTouch: boolean
  parseOrderItemsSummary: (raw: any) => ParsedLineItem[]
  isDrinkItem: (name: string) => boolean
  bindInstantTap: (key: string, action: () => void) => Record<string, any>
  bindForgivingTap: (key: string, action: () => void) => Record<string, any>
  bindOrderCardTap: (tapKey: string, action: () => void, scrollSafe: boolean) => Record<string, any>
  onSelectTab: (tab: 'alimentos' | 'ordenes') => void
  onToggleHideDrinks: () => void
  onCallOrder: (order: any) => void
  onDismissStaleOrder?: (order: any) => void
  onProximityTouchStart: (e: React.TouchEvent<HTMLDivElement>) => void
  onProximityTouchMove: (e: React.TouchEvent<HTMLDivElement>) => void
  onProximityPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void
  onAddToCart: (name: string) => void
  onDecreaseItem: (name: string) => void
  onRemoveItem: (name: string) => void
  onSendRequest: () => void | boolean | Promise<void | boolean>
  storeId?: string | number | null
  onSendDtMeatCall?: (meat: 'ASADA' | 'POLLO' | 'PASTOR') => Promise<boolean> | boolean | void
  dtMeatSending?: Record<string, boolean>
  dtMeatSentState?: Record<string, 'sent' | 'ack' | null>
  dtMeatError?: string | null
  stationRole?: 'main_line' | 'drivethru'
  hasDriveThru?: boolean
  insumosOrigin?: 'line' | 'drivethru'
  onSelectInsumosOrigin?: (origin: 'line' | 'drivethru') => void
}

const TOTAL_FOOD_ITEMS_COUNT = FOOD_STATION_GROUPS.reduce((sum, g) => sum + g.items.length, 0)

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
    return mins >= 255 && mins < 420
  } catch {
    return false
  }
}

export default function PreparadorOrdersAndSupplies({
  isDark,
  hideCookingPanel,
  mobileTab,
  activeTab,
  readyOrdersList,
  callingOrderIds,
  callSuccessOrderIds,
  callErrorOrderIds,
  calledOrderCounts,
  dismissingOrderIds,
  hideDrinks,
  isSmartAutoVoiceStore,
  autoCallConfig,
  smartNowMs,
  elapsedNowMs,
  cart,
  sending,
  supplyFeedback,
  ordersScrollContainerRef,
  suppliesScrollContainerRef,
  onSuppliesScroll,
  onSuppliesTouchStart,
  onSuppliesTouchMove,
  onSuppliesTouchCancel,
  onSuppliesPointerDown,
  onSuppliesPointerMove,
  shouldUseScrollSafeOrderTouch,
  parseOrderItemsSummary,
  isDrinkItem,
  bindInstantTap,
  bindForgivingTap,
  bindOrderCardTap,
  onSelectTab,
  onToggleHideDrinks,
  onCallOrder,
  onDismissStaleOrder,
  onProximityTouchStart,
  onProximityTouchMove,
  onProximityPointerDown,
  onAddToCart,
  onDecreaseItem,
  onRemoveItem,
  onSendRequest,
  storeId: propStoreId,
  onSendDtMeatCall,
  dtMeatSending,
  dtMeatSentState,
  dtMeatError,
  stationRole = 'main_line',
  hasDriveThru = false,
  insumosOrigin: propInsumosOrigin = 'line',
  onSelectInsumosOrigin,
}: PreparadorOrdersAndSuppliesProps) {
  const insumosOrigin: 'line' | 'drivethru' = hasDriveThru ? propInsumosOrigin : 'line'
  const { t } = useLanguage()
  const { user } = useAuth()
  const supabase = useMemo(() => createClient(), [])
  const [supplySubTab, setSupplySubTab] = useState<'alimentos' | 'desechables'>('alimentos')
  const [resolvedStoreId, setResolvedStoreId] = useState<string>('')
  const [champCookingBags, setChampCookingBags] = useState<number>(0)
  const [urgency, setUrgency] = useState<'normal' | 'urgente'>('normal')
  const champAbortRef = useRef<AbortController | null>(null)
  const pendingChampSyncRef = useRef<{
    storeId: number
    level: 'LOW' | 'EMPTY'
    triggeredAt: number
  } | null>(null)

  const syncEffectiveStoreId = useCallback(() => {
    if (propStoreId !== undefined && propStoreId !== null && String(propStoreId).trim() !== '') {
      setResolvedStoreId(String(propStoreId).trim())
      return
    }
    const isSuper = ['admin', 'supervisor'].includes((user?.role || '').toLowerCase())
    if (user && !isSuper && user.store_id) {
      setResolvedStoreId(String(user.store_id).trim())
      return
    }
    if (typeof window !== 'undefined') {
      const saved =
        localStorage.getItem('teg_preparador_store') ||
        localStorage.getItem('teg_bodega_store') ||
        (user?.store_id ? String(user.store_id) : '')
      setResolvedStoreId(String(saved || '').trim())
    }
  }, [propStoreId, user])

  useEffect(() => {
    syncEffectiveStoreId()
    if (typeof window === 'undefined') return
    const onStorage = () => syncEffectiveStoreId()
    window.addEventListener('storage', onStorage)
    window.addEventListener('focus', onStorage)
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') syncEffectiveStoreId()
    }, 4000)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('focus', onStorage)
      clearInterval(id)
    }
  }, [syncEffectiveStoreId, activeTab])

  const numericStoreId = useMemo(() => {
    const parsed = Number(resolvedStoreId)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0
  }, [resolvedStoreId])

  useEffect(() => {
    if (!cart.some((c) => c.name === 'Champurrado') && urgency !== 'normal') {
      setUrgency('normal')
    }
  }, [cart, urgency])

  const fetchChampLiveState = useCallback(async () => {
    if (!numericStoreId) return
    if (champAbortRef.current) champAbortRef.current.abort()
    const ctrl = new AbortController()
    champAbortRef.current = ctrl
    const timeoutId = setTimeout(() => ctrl.abort(), 8000)
    try {
      const url = `/api/preparador/champurrado?store_id=${numericStoreId}`
      let res = await fetch(url, {
        credentials: 'include',
        headers: getTabletNoCacheHeaders(),
        signal: ctrl.signal,
      })
      if (res.status === 401 && !ctrl.signal.aborted) {
        const refreshed = await ensureFreshTabletAuth(true).catch(() => null)
        if (refreshed && !ctrl.signal.aborted) {
          res = await fetch(url, {
            credentials: 'include',
            headers: getTabletNoCacheHeaders(),
            signal: ctrl.signal,
          })
        }
      }
      if (!res.ok || ctrl.signal.aborted) return
      const json = await res.json().catch(() => null)
      if (!ctrl.signal.aborted && json?.liveState) {
        setChampCookingBags(Math.max(0, Number(json.liveState.cooking_bags) || 0))
      }
    } catch {
      // Silencioso en cancelaciones AbortController o cortes transitorios de Wi-Fi
    } finally {
      clearTimeout(timeoutId)
    }
  }, [numericStoreId])

  useEffect(() => {
    if (!numericStoreId) {
      setChampCookingBags(0)
      return
    }
    void fetchChampLiveState()

    const channel = supabase
      .channel(`front-champurrado-live-${numericStoreId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'champurrado_live_state',
          filter: `store_id=eq.${numericStoreId}`,
        },
        (payload) => {
          const nextRow = (payload as any)?.new
          if (!nextRow) {
            void fetchChampLiveState()
            return
          }
          const todayBizDate = getCaliforniaBusinessDate()
          if (nextRow.business_date && String(nextRow.business_date) !== todayBizDate) {
            return
          }
          if (nextRow.cooking_bags !== undefined) {
            setChampCookingBags(Math.max(0, Number(nextRow.cooking_bags) || 0))
          } else {
            void fetchChampLiveState()
          }
        }
      )
      .subscribe()

    const pollId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      if (isLosAngelesDeadHours()) return
      void fetchChampLiveState()
    }, 120_000)

    const onVis = () => {
      if (document.visibilityState === 'visible') void fetchChampLiveState()
    }
    document.addEventListener('visibilitychange', onVis)

    return () => {
      if (champAbortRef.current) champAbortRef.current.abort()
      clearInterval(pollId)
      document.removeEventListener('visibilitychange', onVis)
      void supabase.removeChannel(channel)
    }
  }, [numericStoreId, supabase, fetchChampLiveState])

  const dispatchChampCalibrateLevel = useCallback(async (targetStoreId: number, targetLevel: 'LOW' | 'EMPTY') => {
    const body = JSON.stringify({
      store_id: targetStoreId,
      action: 'CALIBRATE_LEVEL',
      level: targetLevel,
      actor: 'FRONT_INSUMOS',
    })
    try {
      let res = await fetch('/api/preparador/champurrado', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...getTabletNoCacheHeaders() },
        body,
        signal: AbortSignal.timeout(6000),
      })
      if (res.status === 401) {
        const refreshed = await ensureFreshTabletAuth(true).catch(() => null)
        if (refreshed) {
          res = await fetch('/api/preparador/champurrado', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json', ...getTabletNoCacheHeaders() },
            body,
            signal: AbortSignal.timeout(6000),
          })
        }
      }
    } catch {
      // No bloqueante: la alerta principal ya fue confirmada en preparador_requests
    }
  }, [])

  useEffect(() => {
    const pending = pendingChampSyncRef.current
    if (!pending || !supplyFeedback) return
    if (Date.now() - pending.triggeredAt > 20_000) {
      pendingChampSyncRef.current = null
      return
    }
    pendingChampSyncRef.current = null
    if (supplyFeedback.type === 'success') {
      void dispatchChampCalibrateLevel(pending.storeId, pending.level)
    }
  }, [supplyFeedback, dispatchChampCalibrateLevel])

  const handleSendRequestWithChampSync = useCallback(() => {
    const champInCart = cart.find((c) => c.name === 'Champurrado')
    const currentUrgency = urgency
    const targetLevel: 'LOW' | 'EMPTY' = currentUrgency === 'urgente' ? 'EMPTY' : 'LOW'

    if (champInCart && numericStoreId > 0) {
      pendingChampSyncRef.current = {
        storeId: numericStoreId,
        level: targetLevel,
        triggeredAt: Date.now(),
      }
      setUrgency('normal')
    } else {
      pendingChampSyncRef.current = null
    }

    const maybeResult = onSendRequest()
    if (typeof maybeResult === 'boolean') {
      const pending = pendingChampSyncRef.current
      pendingChampSyncRef.current = null
      if (maybeResult && pending) {
        void dispatchChampCalibrateLevel(pending.storeId, pending.level)
      }
    } else if (maybeResult && typeof (maybeResult as Promise<unknown>).then === 'function') {
      void (maybeResult as Promise<void | boolean>).then((resolved) => {
        if (typeof resolved === 'boolean') {
          const pending = pendingChampSyncRef.current
          pendingChampSyncRef.current = null
          if (resolved && pending) {
            void dispatchChampCalibrateLevel(pending.storeId, pending.level)
          }
        }
      })
    }
  }, [cart, numericStoreId, onSendRequest, urgency, dispatchChampCalibrateLevel])

  const isChampBoiling = champCookingBags > 0

  const cartTotalQty = cart.reduce((acc, item) => acc + item.qty, 0)
  const effectiveNow = isSmartAutoVoiceStore ? smartNowMs : elapsedNowMs

  const panelBg = isDark ? 'bg-[#111214] text-[#F5F2EB]' : 'bg-[#F3EFE7] text-[#171614]'
  const borderHair = isDark ? 'border-[#2C3038]' : 'border-[#D8D0C2]'
  const mutedText = isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'

  // Grid adaptativo de órdenes: 1->1col, 2-4->2col, 5+ Split->3col, 5+ Solo Órdenes->4col
  const orderCount = readyOrdersList.length
  const isCompactCards = orderCount >= 5
  const ordersGridClass =
    orderCount <= 1
      ? 'grid-cols-1'
      : orderCount <= 4
        ? 'grid-cols-1 sm:grid-cols-2'
        : hideCookingPanel
          ? 'grid-cols-2 md:grid-cols-3 lg:grid-cols-4'
          : 'grid-cols-2 lg:grid-cols-3'

  const intercomItems = [
    {
      id: 'bev-cafe',
      orderNumber: 'CAFE',
      label: t('prep.callCafeBtn'),
      accent: '#B45309',
      icon: Coffee,
    },
    {
      id: 'bev-champurrado',
      orderNumber: 'CHAMPURRADO',
      label: t('prep.callChampurradoBtn'),
      accent: '#C2590A',
      icon: Coffee,
    },
    {
      id: 'bev-orden-pendiente',
      orderNumber: 'ORDEN_PENDIENTE',
      label: t('prep.callOrdenPendienteBtn'),
      accent: '#15803D',
      icon: Bell,
    },
  ]

  const formatElapsedLabel = (createdIso: string | undefined) => {
    const ms = createdIso ? Date.parse(createdIso) : NaN
    if (!Number.isFinite(ms)) return t('prep.now')
    const mins = Math.max(0, Math.floor((effectiveNow - ms) / 60_000))
    if (mins < 1) return t('prep.now')
    return t('prep.agoMinutes').replace('{m}', String(mins))
  }

  const getWaitMinutes = (createdIso: string | undefined) => {
    const ms = createdIso ? Date.parse(createdIso) : NaN
    if (!Number.isFinite(ms)) return 0
    return Math.max(0, Math.floor((effectiveNow - ms) / 60_000))
  }

  const renderOrderCard = (ord: any, index: number) => {
    const orderId = String(ord.id)
    const isCalling = callingOrderIds.has(orderId)
    const isSent = callSuccessOrderIds.has(orderId)
    const isErr = callErrorOrderIds.has(orderId)
    const localCallCount = calledOrderCounts[orderId] || 0
    const hasBeenCalled = Boolean(ord.announced_at) || localCallCount > 0 || isSent
    const effectiveCallCount = localCallCount > 0 ? localCallCount : ord.announced_at ? 1 : 0
    const isForHere = String(ord.dining_option || '').toUpperCase() === 'FOR_HERE'
    const waitMins = getWaitMinutes(ord.created_at)
    const isOver10 = waitMins >= 10
    const isOver5 = waitMins >= 5 && waitMins < 10
    const canDismissStale = Boolean(onDismissStaleOrder) && waitMins >= 15
    const isDismissing = Boolean(dismissingOrderIds?.has(orderId))

    const parsedItems = parseOrderItemsSummary(ord.items_summary)
    const foodItems = parsedItems.filter((it) => !isDrinkItem(it.name))
    const drinkItems = parsedItems.filter((it) => isDrinkItem(it.name))
    const drinkQtySum = drinkItems.reduce((sum, d) => sum + Math.max(1, d.quantity || 1), 0)
    const visibleItems = hideDrinks ? foodItems : parsedItems

    // Smart Auto-Timer (piloto Slauson)
    let smartCountdownLabel: string | null = null
    if (isSmartAutoVoiceStore && !hasBeenCalled) {
      const plan = computeSmartOrderAutoCallPlan(ord, index, autoCallConfig, smartNowMs)
      if (plan.remainingMs > 0) {
        smartCountdownLabel = formatCountdownMmSs(plan.remainingMs)
      }
    }

    const channelBg = isForHere
      ? isDark
        ? 'bg-[#122E1F] text-[#86EFAC] border-b border-[#1E4D33]'
        : 'bg-[#E6F4EA] text-[#14532D] border-b border-[#B7DFC2]'
      : isDark
        ? 'bg-[#142442] text-[#93C5FD] border-b border-[#1E3A8A]'
        : 'bg-[#E8F0FE] text-[#1E3A8A] border-b border-[#BFDBFE]'

    // Borde + superficie claramente diferenciados:
    // - Ocupado/Llamando: anillo y tinte ámbar cálido
    // - Ya llamada (15 sucursales): borde y tinte azul suave para distinguir de un vistazo qué ya se presionó
    // - Sin llamar: blanca (o grafito en noche) con pie verde
    const cardSurfaceClass = isErr
      ? isDark
        ? 'bg-[#2B1211] border-[#EF4444] border-b-[#7F1D1D] text-[#F5F2EB]'
        : 'bg-[#FEF2F2] border-[#C8371A] border-b-[#991B1B] text-[#171614]'
      : isCalling
        ? isDark
          ? 'bg-[#2A2010] border-[#F59E0B] border-b-[#92400E] ring-2 ring-[#F59E0B]/70 text-[#F5F2EB]'
          : 'bg-[#FFFBEB] border-[#D97706] border-b-[#92400E] ring-2 ring-[#F59E0B]/70 text-[#171614]'
        : hasBeenCalled
          ? isDark
            ? 'bg-[#132036] border-[#3B82F6] border-b-[#1D4ED8] text-[#F5F2EB]'
            : 'bg-[#EFF6FF] border-[#2563EB] border-b-[#1E40AF] text-[#171614]'
          : `${
              isOver10
                ? 'border-[#C8371A] dark:border-[#EF4444]'
                : isOver5
                  ? 'border-[#B45309] dark:border-[#F59E0B]'
                  : isDark
                    ? 'border-[#2C3038]'
                    : 'border-[#D8D0C2]'
            } ${
              isDark
                ? 'bg-[#1B1D21] border-b-[#090A0C] text-[#F5F2EB]'
                : 'bg-white border-b-[#BFB5A3] text-[#171614]'
            }`

    // Prioridad visual del pie: Error (rojo) > Ocupado/Llamando (ámbar 3.5s) > Ya Llamada (azul persistente) > Auto-Timer > Sin Llamar (verde)
    const footerStyle = isErr
      ? 'bg-[#C8371A] text-white'
      : isCalling
        ? 'bg-[#D97706] text-white'
        : hasBeenCalled
          ? 'bg-[#1D4ED8] text-white'
          : isSmartAutoVoiceStore && smartCountdownLabel
            ? 'bg-[#0F766E] text-white'
            : 'bg-[#15803D] text-white'

    const footerText = isErr
      ? t('prep.errorRetryShort')
      : isCalling
        ? t('prep.orderBusyCalling')
        : hasBeenCalled
          ? effectiveCallCount > 1
            ? t('prep.orderCalledCount').replace('{n}', String(effectiveCallCount))
            : t('prep.orderAlreadyCalled')
          : isSmartAutoVoiceStore && smartCountdownLabel
            ? t('prep.autoCallCompact').replace('{time}', smartCountdownLabel)
            : isCompactCards
              ? t('prep.callShort')
              : t('prep.callOrder')

    const cardButton = (
      <button
        key={canDismissStale ? undefined : orderId}
        type="button"
        aria-busy={isCalling}
        data-order-card="true"
        data-order-tap-id={`ord:${orderId}`}
        data-order-called={hasBeenCalled ? 'true' : 'false'}
        style={{ touchAction: shouldUseScrollSafeOrderTouch ? 'pan-y' : 'none' }}
        {...bindOrderCardTap(
          `ord:${orderId}`,
          () => onCallOrder(ord),
          shouldUseScrollSafeOrderTouch
        )}
        className={`relative rounded-2xl border-2 border-b-[4px] overflow-hidden flex flex-col justify-between text-left transition-all active:translate-y-[1px] select-none cursor-pointer [&_*]:pointer-events-none w-full ${cardSurfaceClass} ${
          isCompactCards ? 'min-h-[144px]' : 'min-h-[192px]'
        }`}
      >
        {/* Franja superior completa por canal (COMEDOR verde / PARA LLEVAR azul) */}
        <div className={`w-full h-[34px] px-3 flex items-center justify-between gap-1.5 shrink-0 ${channelBg}`}>
          <span className="inline-flex items-center gap-1.5 text-xs xl:text-sm font-black uppercase tracking-wide whitespace-nowrap shrink-0">
            {isForHere ? <Utensils className="w-4 h-4" /> : <ShoppingBag className="w-4 h-4" />}
            <span>{isForHere ? t('prep.forHereChannel') : t('prep.toGoChannel')}</span>
          </span>

          {isCalling ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#D97706] text-white text-xs font-black uppercase whitespace-nowrap shrink-0">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>{t('prep.callingOrder')}</span>
            </span>
          ) : hasBeenCalled ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#1D4ED8] text-white text-xs font-black uppercase whitespace-nowrap shrink-0">
              <Check className="w-3.5 h-3.5" strokeWidth={3} />
              <span>
                {effectiveCallCount > 1 ? `${t('prep.calledShort')} ×${effectiveCallCount}` : t('prep.calledShort')}
              </span>
            </span>
          ) : isSmartAutoVoiceStore && smartCountdownLabel ? (
            <span className="inline-flex items-center gap-1 text-xs xl:text-sm font-black tabular-nums whitespace-nowrap shrink-0">
              <Clock className="w-3.5 h-3.5" />
              <span>{smartCountdownLabel}</span>
            </span>
          ) : (
            <span
              className={`inline-flex items-center gap-1 text-xs xl:text-sm font-black tabular-nums whitespace-nowrap shrink-0 ${
                isOver10
                  ? 'text-[#C8371A] dark:text-[#FCA5A5]'
                  : isOver5
                    ? 'text-[#B45309] dark:text-[#FCD34D]'
                    : 'opacity-85'
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              <span>{formatElapsedLabel(ord.created_at)}</span>
            </span>
          )}
        </div>

        {/* Centro: Número gigante tabular + Cliente / Resumen */}
        <div className="flex-1 px-3 py-2 flex flex-col items-center justify-center text-center min-w-0 w-full">
          <div className="flex items-baseline justify-center gap-0.5 leading-none">
            <span className={`font-black ${isCompactCards ? 'text-2xl' : 'text-3xl xl:text-4xl'} opacity-45`}>#</span>
            <span
              className={`font-black tabular-nums tracking-tight ${
                isCompactCards ? 'text-5xl xl:text-6xl' : 'text-6xl xl:text-7xl'
              }`}
            >
              {ord.order_number}
            </span>
          </div>

          {ord.customer_name && (
            <div className="mt-1 text-sm xl:text-base font-extrabold truncate max-w-full opacity-95">
              {ord.customer_name}
            </div>
          )}

          {visibleItems.length > 0 && (
            <div
              className={`mt-1 text-xs sm:text-sm xl:text-base font-bold leading-snug line-clamp-2 max-w-full ${mutedText}`}
            >
              {visibleItems
                .slice(0, isCompactCards ? 2 : 3)
                .map((it) => `${it.quantity > 1 ? `${it.quantity} ` : ''}${it.name}`)
                .join(' · ')}
              {hideDrinks && drinkQtySum > 0 && (
                <span>
                  {' '}
                  · +{drinkQtySum} {t('prep.shortDrinkUnit')}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Pie táctil integrado (`44px`) */}
        <div
          className={`w-full h-[44px] px-3 flex items-center justify-center gap-2 text-sm xl:text-base font-black uppercase tracking-wide shrink-0 overflow-hidden transition-colors ${footerStyle}`}
        >
          {isErr ? (
            <AlertTriangle className="w-4 h-4 shrink-0" />
          ) : isCalling ? (
            <Loader2 className="w-4 h-4 animate-spin shrink-0" />
          ) : hasBeenCalled ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <Volume2 className="w-4 h-4 shrink-0" />
          )}
          <span className="truncate">{footerText}</span>
        </div>
      </button>
    )

    if (!canDismissStale) return cardButton

    // Orden rezagada >= 15 min (ej. desfase LAN vs. Toast Cloud como Slauson #147):
    // Botón físicamente separado fuera del botón principal y excluido del radar magnético (`data-no-proximity="true"`).
    return (
      <div key={orderId} className="flex flex-col gap-1.5 min-w-0">
        {cardButton}
        <button
          type="button"
          data-no-proximity="true"
          data-ultra-tap="true"
          disabled={isDismissing}
          title={t('prep.dismissStaleOrderTooltip')}
          onClick={(e) => {
            e.stopPropagation()
            onDismissStaleOrder?.(ord)
          }}
          onContextMenu={(e) => e.preventDefault()}
          className={`h-8 px-2.5 rounded-xl border text-[11px] font-black uppercase tracking-wide inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer touch-manipulation select-none disabled:opacity-60 ${
            isDark
              ? 'bg-[#23272F] hover:bg-[#2E3440] text-[#E5E7EB] border-[#374151]'
              : 'bg-white hover:bg-[#F3EFE7] text-[#4B5563] border-[#D1D5DB]'
          }`}
        >
          {isDismissing ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          ) : (
            <X className="w-3.5 h-3.5 shrink-0" strokeWidth={2.75} />
          )}
          <span className="truncate">
            {isDismissing ? t('prep.dismissingOrderBtn') : `${t('prep.dismissStaleOrderBtn')} (${waitMins}m)`}
          </span>
        </button>
      </div>
    )
  }

  return (
    <section
      className={`w-full lg:flex-1 flex-col min-h-0 overflow-hidden ${panelBg} ${
        mobileTab === 'insumos' ? 'flex flex-1' : 'hidden lg:flex'
      }`}
    >
      {/* BARRA DE PESTAÑAS `ÓRDENES | INSUMOS | INSUMOS DRIVE-THRU` (oculta solo en `Solo Órdenes` viendo Órdenes; visible siempre al abrir Insumos) */}
      {(!hideCookingPanel || activeTab === 'alimentos') && (
        <div
          data-no-proximity="true"
          className={`h-[52px] px-2 pl-3 sm:px-3 sm:pl-4 border-b flex items-center gap-1.5 sm:gap-2 shrink-0 ${borderHair}`}
        >
          <button
            type="button"
            {...bindInstantTap('tab:ordenes', () => onSelectTab('ordenes'))}
            className={`flex-1 min-w-0 h-[42px] px-1.5 sm:px-2.5 rounded-xl text-[11px] sm:text-xs xl:text-sm font-black uppercase tracking-tight sm:tracking-wide flex items-center justify-center gap-1 sm:gap-1.5 cursor-pointer transition-colors touch-manipulation whitespace-nowrap overflow-hidden ${
              activeTab === 'ordenes'
                ? isDark
                  ? 'bg-[#122E1F] text-[#86EFAC] border-2 border-[#22C55E]'
                  : 'bg-[#E6F4EA] text-[#14532D] border-2 border-[#15803D]'
                : isDark
                  ? 'bg-[#1B1D21] text-[#9CA3AF] border border-[#2C3038]'
                  : 'bg-[#E8E2D6] text-[#5C574F] border border-[#D8D0C2]'
            }`}
          >
            <BellRing className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
            <span className="truncate">{t('prep.ordersTab')}</span>
            {orderCount > 0 && (
              <span className="px-1.5 sm:px-2 py-0.5 rounded-md bg-[#15803D] text-white text-[10px] sm:text-xs font-black tabular-nums shrink-0">
                {orderCount}
              </span>
            )}
          </button>

          <button
            type="button"
            {...bindInstantTap('tab:alimentos', () => {
              onSelectInsumosOrigin?.('line')
              onSelectTab('alimentos')
            })}
            className={`flex-1 min-w-0 h-[42px] px-1.5 sm:px-2.5 rounded-xl text-[11px] sm:text-xs xl:text-sm font-black uppercase tracking-tight sm:tracking-wide flex items-center justify-center gap-1 sm:gap-1.5 cursor-pointer transition-colors touch-manipulation whitespace-nowrap overflow-hidden ${
              activeTab === 'alimentos' && insumosOrigin !== 'drivethru'
                ? isDark
                  ? 'bg-[#33230B] text-[#FCD34D] border-2 border-[#F59E0B]'
                  : 'bg-[#FEF3C7] text-[#92400E] border-2 border-[#B45309]'
                : isDark
                  ? 'bg-[#1B1D21] text-[#9CA3AF] border border-[#2C3038]'
                  : 'bg-[#E8E2D6] text-[#5C574F] border border-[#D8D0C2]'
            }`}
          >
            <UtensilsCrossed className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
            <span className="truncate">{t('prep.insumos')}</span>
            {cartTotalQty > 0 && insumosOrigin !== 'drivethru' && (
              <span className="px-1.5 sm:px-2 py-0.5 rounded-md bg-[#C8371A] text-white text-[10px] sm:text-xs font-black tabular-nums shrink-0">
                {cartTotalQty}
              </span>
            )}
          </button>

          {hasDriveThru && (
          <button
            type="button"
            {...bindInstantTap('tab:alimentos-dt', () => {
              onSelectInsumosOrigin?.('drivethru')
              onSelectTab('alimentos')
            })}
            className={`flex-[1.35] min-w-0 h-[42px] px-1.5 sm:px-2.5 rounded-xl text-[11px] sm:text-xs xl:text-sm font-black uppercase tracking-tight sm:tracking-wide flex items-center justify-center gap-1 sm:gap-1.5 cursor-pointer transition-colors touch-manipulation whitespace-nowrap overflow-hidden ${
              activeTab === 'alimentos' && insumosOrigin === 'drivethru'
                ? isDark
                  ? 'bg-[#172554] text-[#93C5FD] border-2 border-[#3B82F6]'
                  : 'bg-[#EFF6FF] text-[#1D4ED8] border-2 border-[#1D4ED8]'
                : isDark
                  ? 'bg-[#1B1D21] text-[#93C5FD] border border-[#1E3A8A]'
                  : 'bg-[#EFF6FF] text-[#1E3A8A] border border-[#BFDBFE]'
            }`}
          >
            <Truck className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
            <span className="sm:hidden truncate">{t('prep.insumosDriveThruShort')}</span>
            <span className="hidden sm:inline truncate">{t('prep.insumosDriveThruTab')}</span>
            {cartTotalQty > 0 && insumosOrigin === 'drivethru' && (
              <span className="px-1.5 sm:px-2 py-0.5 rounded-md bg-[#1D4ED8] text-white text-[10px] sm:text-xs font-black tabular-nums shrink-0">
                {cartTotalQty}
              </span>
            )}
          </button>
          )}
        </div>
      )}

      {/* CONTENIDO PRINCIPAL: ÓRDENES vs INSUMOS */}
      {activeTab === 'ordenes' ? (
        <div
          className={`flex-1 flex flex-col min-h-0 overflow-hidden overscroll-y-contain px-3 pt-2 pb-2 ${
            hideCookingPanel ? 'lg:pl-5' : 'lg:pl-4'
          }`}
        >
          {/* Sub-cabecera compacta de Órdenes + Toggle Ocultar Bebidas */}
          <div
            data-no-proximity="true"
            className="flex items-center justify-between gap-2 pb-2 shrink-0"
          >
            <div className="flex items-center gap-2 min-w-0">
              <h3 className="text-sm xl:text-base font-black uppercase tracking-wide truncate">
                {t('prep.readyOrdersTitle')}
              </h3>
              <span className="px-2.5 py-0.5 rounded-md bg-[#15803D] text-white text-xs xl:text-sm font-black tabular-nums shrink-0">
                {orderCount}
              </span>
              {isSmartAutoVoiceStore && (
                <span
                  className={`hidden sm:inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md text-xs font-black whitespace-nowrap ${
                    isDark
                      ? 'bg-[#142442] text-[#93C5FD] border border-[#1E3A8A]'
                      : 'bg-[#E8F0FE] text-[#1E3A8A] border border-[#BFDBFE]'
                  }`}
                >
                  <Clock className="w-3.5 h-3.5" />
                  <span>{t('prep.smartAutoVoiceActiveBadge')}</span>
                </span>
              )}
            </div>

            <button
              type="button"
              {...bindInstantTap('ord:toggle-drinks', onToggleHideDrinks)}
              className={`h-9 px-3 rounded-lg text-xs xl:text-sm font-black inline-flex items-center gap-1.5 shrink-0 cursor-pointer active:scale-95 border ${
                isDark
                  ? 'bg-[#1B1D21] border-[#2C3038] text-[#D1D5DB]'
                  : 'bg-[#E8E2D6] border-[#CFC6B4] text-[#3F3B35]'
              }`}
            >
              {hideDrinks ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              <span className="whitespace-nowrap">
                {hideDrinks ? t('prep.drinksHidden') : t('prep.drinksVisible')}
              </span>
            </button>
          </div>

          {/* ZONA TÁCTIL CON RADAR DE PROXIMIDAD: Dock Intercom (1 fila 56px) + Riel KDS FIFO */}
          <div
            data-orders-hit-zone="true"
            onTouchStart={onProximityTouchStart}
            onTouchMove={onProximityTouchMove}
            onPointerDown={onProximityPointerDown}
            className="flex-1 flex flex-col min-h-0 overflow-hidden gap-2.5"
          >
            {/* DOCK INTERCOM RÁPIDO 1 FILA (`56px`, CERO TRUNCACIÓN, CON ESTADO REAL DE ERROR) */}
            <div className="grid grid-cols-3 gap-2 shrink-0">
              {intercomItems.map((bev) => {
                const isCalling = callingOrderIds.has(bev.id)
                const isSent = callSuccessOrderIds.has(bev.id)
                const isErr = callErrorOrderIds.has(bev.id)
                const IconComp = bev.icon
                return (
                  <button
                    key={bev.id}
                    type="button"
                    aria-busy={isCalling}
                    data-order-card="true"
                    data-order-tap-id={`bev:${bev.id}`}
                    style={{
                      touchAction: 'none',
                      borderLeftWidth: isCalling || isSent || isErr ? '1px' : '4px',
                      borderLeftColor: isCalling || isSent || isErr ? undefined : bev.accent,
                    }}
                    {...bindOrderCardTap(
                      `bev:${bev.id}`,
                      () => onCallOrder({ id: bev.id, order_number: bev.orderNumber, dining_option: 'TOGO' }),
                      false
                    )}
                    className={`h-[56px] px-3 rounded-xl border border-b-[3px] flex items-center justify-between gap-2 overflow-hidden transition-all active:translate-y-[1px] select-none cursor-pointer [&_*]:pointer-events-none ${
                      isErr
                        ? 'bg-[#C8371A] text-white border-[#9A2711] border-b-[#7F1D1D]'
                        : isCalling
                          ? 'bg-[#D97706] text-white border-[#92400E] border-b-[#78350F] ring-2 ring-[#F59E0B]/70'
                          : isSent
                            ? 'bg-[#1D4ED8] text-white border-[#1E40AF] border-b-[#1E3A8A]'
                            : isDark
                              ? 'bg-[#1B1D21] text-[#F5F2EB] border-[#2C3038] border-b-[#090A0C]'
                              : 'bg-white text-[#171614] border-[#D8D0C2] border-b-[#BFB5A3]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 min-w-0">
                      <IconComp className="w-5 h-5 shrink-0" />
                      <span className="text-sm xl:text-base font-black tracking-tight truncate">
                        {isErr
                          ? t('prep.errorRetryShort')
                          : isCalling
                            ? t('prep.orderBusyCalling')
                            : isSent
                              ? t('prep.orderCallSent')
                              : bev.label}
                      </span>
                    </span>
                    {isErr ? (
                      <AlertTriangle className="w-5 h-5 shrink-0" />
                    ) : isCalling ? (
                      <Loader2 className="w-5 h-5 animate-spin shrink-0" />
                    ) : isSent ? (
                      <Check className="w-5 h-5 shrink-0" strokeWidth={3} />
                    ) : (
                      <Volume2 className="w-5 h-5 shrink-0 opacity-70" />
                    )}
                  </button>
                )
              })}
            </div>

            {/* CUADRÍCULA DE ÓRDENES EN VIVO */}
            <div
              ref={ordersScrollContainerRef}
              className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain pb-16 lg:pb-1 pr-0.5"
            >
              {orderCount === 0 ? (
                <div
                  className={`h-full min-h-[220px] rounded-2xl border-2 border-dashed flex flex-col items-center justify-center text-center p-6 ${
                    isDark
                      ? 'border-[#2C3038] bg-[#16181C]/60'
                      : 'border-[#D8D0C2] bg-white/70'
                  }`}
                >
                  <div
                    className={`w-14 h-14 rounded-full flex items-center justify-center mb-3.5 ${
                      isDark ? 'bg-[#122E1F] text-[#4ADE80]' : 'bg-[#E6F4EA] text-[#15803D]'
                    }`}
                  >
                    <CheckCircle2 className="w-7 h-7" />
                  </div>
                  <p className="text-xl xl:text-2xl font-black">{t('prep.readyOrdersEmpty')}</p>
                  <p className={`text-sm xl:text-base font-semibold mt-1.5 max-w-md ${mutedText}`}>
                    {t('prep.readyOrdersEmptySub')}
                  </p>
                </div>
              ) : (
                <div className={`grid gap-2.5 ${ordersGridClass}`}>
                  {readyOrdersList.map((ord, idx) => renderOrderCard(ord, idx))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : (
        /* PESTAÑA INSUMOS: 34 ALIMENTOS (5 estaciones) + 9 DESECHABLES + CARRITO FIJO INFERIOR */
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          {/* Sub-tabs ALIMENTOS (34) | DESECHABLES (9) */}
          <div
            data-no-proximity="true"
            className={`px-3 pl-4 py-2 border-b flex items-center justify-between gap-2 shrink-0 ${borderHair}`}
          >
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setSupplySubTab('alimentos')}
                className={`rounded-lg font-black uppercase tracking-wide cursor-pointer ${
                  insumosOrigin === 'drivethru' ? 'px-5 py-3 text-sm xl:text-base' : 'px-3.5 py-2 text-xs xl:text-sm'
                } ${
                  supplySubTab === 'alimentos'
                    ? isDark
                      ? 'bg-[#F5F2EB] text-[#111214]'
                      : 'bg-[#171614] text-white'
                    : isDark
                      ? 'bg-[#1B1D21] text-[#9CA3AF] border border-[#2C3038]'
                      : 'bg-[#E8E2D6] text-[#5C574F] border border-[#D8D0C2]'
                }`}
              >
                {t('prep.foodItems')} ({insumosOrigin === 'drivethru' && onSendDtMeatCall ? TOTAL_FOOD_ITEMS_COUNT - 3 : TOTAL_FOOD_ITEMS_COUNT})
              </button>
              <button
                type="button"
                onClick={() => setSupplySubTab('desechables')}
                className={`rounded-lg font-black uppercase tracking-wide cursor-pointer ${
                  insumosOrigin === 'drivethru' ? 'px-5 py-3 text-sm xl:text-base' : 'px-3.5 py-2 text-xs xl:text-sm'
                } ${
                  supplySubTab === 'desechables'
                    ? isDark
                      ? 'bg-[#F5F2EB] text-[#111214]'
                      : 'bg-[#171614] text-white'
                    : isDark
                      ? 'bg-[#1B1D21] text-[#9CA3AF] border border-[#2C3038]'
                      : 'bg-[#E8E2D6] text-[#5C574F] border border-[#D8D0C2]'
                }`}
              >
                {t('prep.disposables')} ({DISPOSABLE_ITEMS.length})
              </button>
            </div>
            <span className={`hidden sm:inline text-xs font-bold ${mutedText}`}>
              {t('prep.tapToAddSupplies')}
            </span>
          </div>

          {/* Banner azul inequívoco cuando se pide desde INSUMOS DRIVE-THRU */}
          {insumosOrigin === 'drivethru' && (
            <div
              data-no-proximity="true"
              className={`mx-3 mt-2 px-3 py-2 rounded-xl border text-xs font-black uppercase tracking-wide flex items-center gap-2 shrink-0 ${
                isDark
                  ? 'bg-[#142442] border-[#1D4ED8] text-[#93C5FD]'
                  : 'bg-[#E8F0FE] border-[#93C5FD] text-[#1E3A8A]'
              }`}
            >
              <Truck className="w-4 h-4 shrink-0" />
              <span>{t('prep.insumosDriveThruBanner')}</span>
            </div>
          )}

          {/* Feedback visual real al enviar pedido a Cocina Trasera */}
          {supplyFeedback && (
            <div
              className={`mx-3 mt-2 px-3 py-2 rounded-xl text-xs font-black flex items-center gap-2 shrink-0 ${
                supplyFeedback.type === 'success'
                  ? 'bg-[#15803D] text-white'
                  : 'bg-[#C8371A] text-white'
              }`}
            >
              {supplyFeedback.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 shrink-0" />
              )}
              <span>{supplyFeedback.message}</span>
            </div>
          )}

          {/* Grid de Insumos agrupados por estación (scroll vertical 100% blindado a nivel de contenedor) */}
          <div
            ref={suppliesScrollContainerRef}
            onScroll={onSuppliesScroll}
            onTouchStart={onSuppliesTouchStart}
            onTouchMove={onSuppliesTouchMove}
            onTouchCancel={onSuppliesTouchCancel}
            onPointerDown={onSuppliesPointerDown}
            onPointerMove={onSuppliesPointerMove}
            style={{ touchAction: 'pan-y' }}
            className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain px-3 pl-4 py-2.5 space-y-3.5 pb-6"
          >
            {onSendDtMeatCall && insumosOrigin === 'drivethru' && (
              <div
                className={`rounded-xl border border-l-4 p-2.5 sm:p-3 space-y-2 ${
                  isDark
                    ? 'bg-[#241513] border-[#4A2622] border-l-[#C8371A]'
                    : 'bg-[#FFF7F5] border-[#F3D0C8] border-l-[#C8371A]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <BellRing className={`w-4 h-4 shrink-0 ${isDark ? 'text-[#FCA5A5]' : 'text-[#C8371A]'}`} />
                    <span className={`text-xs xl:text-sm font-black uppercase tracking-wide ${isDark ? 'text-[#FEE2E2]' : 'text-[#7F1D1D]'}`}>
                      {t('prep.dtMeatSectionTitle')}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {stationRole === 'drivethru' && (
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wide border ${
                          isDark
                            ? 'bg-[#3B1D17] border-[#C8371A] text-[#FDBA74]'
                            : 'bg-white border-[#C8371A]/40 text-[#9A3412]'
                        }`}
                      >
                        {t('prep.dtMeatRoleDt')}
                      </span>
                    )}
                    <span className={`text-[11px] font-bold ${isDark ? 'text-[#E7C2BB]' : 'text-[#7C4A40]'}`}>
                      {t('prep.dtMeatSectionHint')}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  {([
                    {
                      meat: 'ASADA' as const,
                      accent: '#C8371A',
                      borderBottom: '#8F240F',
                      idleClass: isDark
                        ? 'bg-[#1F1210] border-[#6E2A1E] text-[#FFF1EE]'
                        : 'bg-white border-[#E4B8AF] text-[#7F1D1D]',
                    },
                    {
                      meat: 'POLLO' as const,
                      accent: '#D97706',
                      borderBottom: '#92400E',
                      idleClass: isDark
                        ? 'bg-[#22190D] border-[#6E4912] text-[#FEF3C7]'
                        : 'bg-white border-[#E9C98E] text-[#78350F]',
                    },
                    {
                      meat: 'PASTOR' as const,
                      accent: '#EA580C',
                      borderBottom: '#9A3412',
                      idleClass: isDark
                        ? 'bg-[#24140B] border-[#7A3516] text-[#FFEDD5]'
                        : 'bg-white border-[#F0BEA0] text-[#7C2D12]',
                    },
                  ]).map(({ meat, accent, borderBottom, idleClass }) => {
                    const isSending = Boolean(dtMeatSending?.[meat])
                    const sentState = dtMeatSentState?.[meat] || null
                    const isAck = sentState === 'ack'
                    const isSent = sentState === 'sent'
                    const stateClass = isAck
                      ? isDark
                        ? 'bg-[#0F2A1A] border-[#22C55E] border-b-[#15803D] text-[#DCFCE7]'
                        : 'bg-[#ECFDF5] border-[#16A34A] border-b-[#15803D] text-[#14532D]'
                      : isSent
                        ? isDark
                          ? 'bg-[#172554] border-[#3B82F6] border-b-[#1D4ED8] text-[#DBEAFE]'
                          : 'bg-[#EFF6FF] border-[#2563EB] border-b-[#1D4ED8] text-[#1E3A8A]'
                        : idleClass
                    return (
                      <button
                        key={meat}
                        type="button"
                        disabled={isSending}
                        {...bindForgivingTap(`dtmeat:${meat}`, () => {
                          if (!isSending) void onSendDtMeatCall(meat)
                        })}
                        style={{
                          touchAction: 'pan-y',
                          borderLeftWidth: '6px',
                          borderLeftColor: isAck ? '#16A34A' : isSent ? '#2563EB' : accent,
                          borderBottomColor: isAck ? '#15803D' : isSent ? '#1D4ED8' : borderBottom,
                        }}
                        className={`relative min-h-[96px] sm:min-h-[108px] lg:min-h-[116px] px-3 py-3.5 rounded-2xl border-2 border-b-[5px] flex flex-col items-center justify-center gap-1.5 text-center transition-transform active:translate-y-[1px] select-none cursor-pointer disabled:opacity-75 ${stateClass}`}
                      >
                        <span className="flex items-center justify-center gap-1.5 text-xl sm:text-2xl xl:text-3xl font-black tracking-wide leading-none">
                          {isSending ? (
                            <Loader2 className="w-6 h-6 animate-spin shrink-0" />
                          ) : isAck ? (
                            <CheckCircle2 className="w-6 h-6 shrink-0" />
                          ) : isSent ? (
                            <Check className="w-6 h-6 shrink-0" />
                          ) : (
                            <Flame className="w-6 h-6 shrink-0" style={{ color: accent }} />
                          )}
                          <span>{meat}</span>
                        </span>
                        <span className="text-xs sm:text-sm font-extrabold leading-tight break-words opacity-90">
                          {isAck
                            ? t('prep.dtMeatOnTheWay')
                            : isSent
                              ? t('prep.dtMeatSentBtn')
                              : t('prep.dtMeatSubLabel')}
                        </span>
                      </button>
                    )
                  })}
                </div>

                {dtMeatError && (
                  <div
                    className={`rounded-lg px-2.5 py-1.5 text-xs font-bold flex items-center gap-1.5 border ${
                      isDark
                        ? 'bg-[#3B110E] border-[#EF4444]/60 text-[#FECACA]'
                        : 'bg-[#FEE2E2] border-[#FCA5A5] text-[#991B1B]'
                    }`}
                  >
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>{dtMeatError}</span>
                  </div>
                )}
              </div>
            )}

            {supplySubTab === 'alimentos' ? (
              FOOD_STATION_GROUPS.map((group) => {
                const visibleItems =
                  insumosOrigin === 'drivethru' && onSendDtMeatCall && group.id === 'meats'
                    ? group.items.filter((item) => item !== 'Asada' && item !== 'Pastor' && item !== 'Pollo')
                    : group.items
                return (
                <div key={group.id} className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <span
                      className="w-1 h-3.5 rounded-full shrink-0"
                      style={{ backgroundColor: group.accentColor }}
                    />
                    <span className={`text-xs xl:text-sm font-black uppercase tracking-wider ${mutedText}`}>
                      {t(group.titleKey)} ({visibleItems.length})
                    </span>
                  </div>
                  <div
                    className={`grid gap-2.5 ${
                      insumosOrigin === 'drivethru' ? 'grid-cols-2 sm:grid-cols-3' : 'grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-2'
                    }`}
                  >
                    {visibleItems.map((name) => {
                      const inCart = cart.find((c) => c.name === name)
                      const isChampItem = name === 'Champurrado'
                      const displayLabel = isChampItem ? t('champurradoMaestro.frontSupplyItemLabel') : name
                      return (
                        <button
                          key={name}
                          type="button"
                          {...bindForgivingTap(`alim:${name}`, () => onAddToCart(name))}
                          style={{
                            touchAction: 'pan-y',
                            borderLeftWidth: insumosOrigin === 'drivethru' ? '6px' : '4px',
                            borderLeftColor: isChampItem && isChampBoiling ? '#2563EB' : group.accentColor,
                          }}
                          className={`relative rounded-xl border flex flex-col items-center justify-center gap-1 text-center transition-transform active:translate-y-[1px] select-none cursor-pointer ${
                            insumosOrigin === 'drivethru'
                              ? 'min-h-[82px] sm:min-h-[88px] px-4 py-3.5 border-b-[4px]'
                              : 'min-h-[60px] px-3 py-2.5 border-b-[3px]'
                          } ${
                            inCart
                              ? isDark
                                ? 'bg-[#2A261E] border-[#F59E0B] border-b-[#92400E] text-[#F5F2EB]'
                                : 'bg-[#EAE3D5] border-[#171614] border-b-[#171614] text-[#171614]'
                              : isDark
                                ? 'bg-[#1B1D21] border-[#2C3038] border-b-[#090A0C] text-[#F5F2EB]'
                                : 'bg-white border-[#D8D0C2] border-b-[#BFB5A3] text-[#171614]'
                          }`}
                        >
                          <span
                            className={`font-black leading-tight break-words ${
                              insumosOrigin === 'drivethru' ? 'text-base sm:text-lg xl:text-xl' : 'text-sm xl:text-base'
                            }`}
                          >
                            {displayLabel}
                          </span>
                          {isChampItem && isChampBoiling && (
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wide whitespace-nowrap border ${
                                isDark
                                  ? 'bg-[#142442] border-[#2563EB] text-[#93C5FD]'
                                  : 'bg-[#E8F0FE] border-[#93C5FD] text-[#1E3A8A]'
                              }`}
                            >
                              <Flame className="w-3 h-3 shrink-0" />
                              <span>{t('champurradoMaestro.frontChampBoilingBadge')}</span>
                            </span>
                          )}
                          {inCart && inCart.qty > 0 && (
                            <span
                              className={`absolute top-1.5 right-1.5 px-1.5 rounded-full bg-[#C8371A] text-white font-black tabular-nums flex items-center justify-center ${
                                insumosOrigin === 'drivethru' ? 'min-w-[30px] h-[30px] text-sm' : 'min-w-[24px] h-[24px] text-xs'
                              }`}
                            >
                              {inCart.qty}
                            </span>
                          )}
                        </button>
                      )
                    })}
                  </div>
                </div>
                )
              })
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="w-1 h-4 rounded-full bg-[#5C574F] shrink-0" />
                  <span className={`text-xs xl:text-sm font-black uppercase tracking-wider ${mutedText}`}>
                    {t('prep.stationDisposables')} ({DISPOSABLE_ITEMS.length})
                  </span>
                </div>
                <div
                  className={`grid gap-2.5 ${
                    insumosOrigin === 'drivethru' ? 'grid-cols-2 sm:grid-cols-3' : 'grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-2'
                  }`}
                >
                  {DISPOSABLE_ITEMS.map((name) => {
                    const inCart = cart.find((c) => c.name === name)
                    return (
                      <button
                        key={name}
                        type="button"
                        {...bindForgivingTap(`des:${name}`, () => onAddToCart(name))}
                        style={{
                          touchAction: 'pan-y',
                          borderLeftWidth: insumosOrigin === 'drivethru' ? '6px' : '4px',
                          borderLeftColor: '#6B7280',
                        }}
                        className={`relative rounded-xl border flex items-center justify-center text-center transition-transform active:translate-y-[1px] select-none cursor-pointer ${
                          insumosOrigin === 'drivethru'
                            ? 'min-h-[82px] sm:min-h-[88px] px-4 py-3.5 border-b-[4px]'
                            : 'min-h-[60px] px-3 py-2.5 border-b-[3px]'
                        } ${
                          inCart
                            ? isDark
                              ? 'bg-[#2A261E] border-[#F59E0B] border-b-[#92400E] text-[#F5F2EB]'
                              : 'bg-[#EAE3D5] border-[#171614] border-b-[#171614] text-[#171614]'
                            : isDark
                              ? 'bg-[#1B1D21] border-[#2C3038] border-b-[#090A0C] text-[#F5F2EB]'
                              : 'bg-white border-[#D8D0C2] border-b-[#BFB5A3] text-[#171614]'
                        }`}
                      >
                        <span
                          className={`font-black leading-tight break-words ${
                            insumosOrigin === 'drivethru' ? 'text-base sm:text-lg xl:text-xl' : 'text-sm xl:text-base'
                          }`}
                        >
                          {name}
                        </span>
                        {inCart && inCart.qty > 0 && (
                          <span
                            className={`absolute top-1.5 right-1.5 px-1.5 rounded-full bg-[#C8371A] text-white font-black tabular-nums flex items-center justify-center ${
                              insumosOrigin === 'drivethru' ? 'min-w-[30px] h-[30px] text-sm' : 'min-w-[24px] h-[24px] text-xs'
                            }`}
                          >
                            {inCart.qty}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Carrito inferior fijo con chips (-1 y eliminar ×) + botón sólido ENVIAR A BODEGA */}
          {cart.length > 0 && (
            <div
              data-no-proximity="true"
              className={`px-3 pl-4 py-2.5 border-t flex items-center gap-2.5 shrink-0 pb-[calc(70px+env(safe-area-inset-bottom))] lg:pb-2.5 ${
                isDark ? 'bg-[#181A1F] border-[#2C3038]' : 'bg-white border-[#D8D0C2]'
              }`}
            >
              <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto py-0.5">
                {cart.map((c) => (
                  <div
                    key={c.name}
                    className={`inline-flex items-center gap-1.5 pl-2 pr-1 py-1 rounded-lg border shrink-0 ${
                      isDark
                        ? 'bg-[#111214] border-[#2C3038] text-[#F5F2EB]'
                        : 'bg-[#F3EFE7] border-[#D8D0C2] text-[#171614]'
                    }`}
                  >
                    <button
                      type="button"
                      {...bindInstantTap(`cart-dec:${c.name}`, () => onDecreaseItem(c.name))}
                      title="-1"
                      className={`w-7 h-7 rounded-md text-xs font-black tabular-nums flex items-center justify-center cursor-pointer ${
                        isDark ? 'bg-[#23272F] text-[#F5F2EB]' : 'bg-white border border-[#D8D0C2] text-[#171614]'
                      }`}
                    >
                      {c.qty}
                    </button>
                    <span className="text-xs font-extrabold whitespace-nowrap">
                      {c.name === 'Champurrado' ? t('champurradoMaestro.frontSupplyItemLabel') : c.name}
                    </span>
                    {c.name === 'Champurrado' && (
                      <button
                        type="button"
                        {...bindInstantTap('cart-champ-urgency', () =>
                          setUrgency((prev) => (prev === 'urgente' ? 'normal' : 'urgente'))
                        )}
                        className={`h-7 px-2 rounded-md text-[10px] font-black uppercase tracking-wide cursor-pointer border ${
                          urgency === 'urgente'
                            ? 'bg-[#C8371A] border-[#7F1D1D] text-white'
                            : isDark
                              ? 'bg-[#33230B] border-[#6E4912] text-[#FCD34D]'
                              : 'bg-[#FEF3C7] border-[#E5B84B] text-[#92400E]'
                        }`}
                      >
                        {urgency === 'urgente'
                          ? t('champurradoMaestro.gloveBtnEmpty')
                          : t('champurradoMaestro.gloveBtnLow')}
                      </button>
                    )}
                    <button
                      type="button"
                      {...bindInstantTap(`cart-rm:${c.name}`, () => onRemoveItem(c.name))}
                      aria-label={`Remove ${c.name}`}
                      className="w-7 h-7 rounded-full bg-[#C8371A] hover:bg-[#A82D15] text-white flex items-center justify-center cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" strokeWidth={3} />
                    </button>
                  </div>
                ))}
              </div>

              {/* Botón ENVIAR A BODEGA usa exclusivamente onClick nativo + data-no-touch-booster (jamás onPointerDown 0ms) */}
              <button
                type="button"
                disabled={sending}
                data-no-touch-booster="true"
                onClick={(e) => {
                  e.stopPropagation()
                  handleSendRequestWithChampSync()
                }}
                onContextMenu={(e) => e.preventDefault()}
                className={`rounded-xl active:translate-y-[1px] text-white font-black uppercase tracking-wide whitespace-nowrap inline-flex items-center gap-2 shrink-0 cursor-pointer disabled:opacity-50 touch-manipulation select-none ${
                  insumosOrigin === 'drivethru'
                    ? 'h-14 sm:h-16 px-7 text-base xl:text-lg border-b-[4px] bg-[#1D4ED8] hover:bg-[#1E40AF] border-[#1E3A8A]'
                    : 'h-12 px-5 text-sm xl:text-base border-b-[3px] bg-[#C8371A] hover:bg-[#A82D15] border-[#7F1D1D]'
                }`}
              >
                {sending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : insumosOrigin === 'drivethru' ? (
                  <Truck className="w-4 h-4 shrink-0" />
                ) : (
                  <RefreshCw className="w-4 h-4 hidden" />
                )}
                <span>
                  {insumosOrigin === 'drivethru' ? t('prep.sendToBackKitchenDt') : t('prep.sendToBackKitchen')} ({cartTotalQty})
                </span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
