/**
 * @module BlindajeDeliveryEmpaque
 * @description Estación vertical Fullscreen de Entrega Blindada para validar el empaque y liberar cada bolsa al chofer correcto identificando por Nombre + Apellido/Inicial y blindando contra nombres duplicados o muy parecidos desde KDS.
 * @businessRules
 *   - Siempre en modo Fullscreen (tanto al pedir PIN, al iniciar sesión con PIN, durante la operación y al cerrarse/expirar la sesión de PIN).
 *   - Acceso de la cajera/empacador con PIN de 4 dígitos de RONOS con cierre automático de sesión tras 10 minutos sin actividad (inactividad). Cualquier interacción real de la cajera reinicia el contador de 10 minutos.
 *   - Identificación principal por Nombre + Apellido/Inicial del cliente (si existe), acompañado de #Check y Clave de Plataforma.
 *   - Blindaje estricto contra colisión de nombres desde que entran por KDS: alerta de alto énfasis si existen dos órdenes con el mismo nombre exacto, el mismo primer nombre con apellido diferente, o nombres fonética/visualmente muy parecidos.
 *   - Mide automáticamente el tiempo de preparación en cocina desde que llega al KDS hasta que el cocinero borra la orden (READY).
 *   - Cuando el cocinero borra la orden delivery del KDS (pasa de IN_KITCHEN a READY para el estante de empaque), la tableta reproduce automáticamente la campana aguda prolongada de Delivery y el aviso de voz ("Order #100, is ready! Please pack. / Orden #100, ¡ya está! Favor de empacar.") usando las voces calibradas de Supabase Storage.
 *   - Flujo directo sin pasos innecesarios: 1. CONFIRMAR ORDEN COMPLETA Y SELLADA -> 2. Blindar la entrega.
 * @dataFlow Toast -> /api/delivery-armor/orders -> tableta fullscreen + locutor KDS (/api/order-ready/tts) -> /api/delivery-armor/audit -> Supabase.
 * @notes
 *   - Habilitado en las 15 sucursales de Tacos Gavilan ordenadas alfabéticamente y sin número `#`.
 *   - 2026-12-09 (Bloqueo Estricto de Sucursal por Sesión): Para roles de tienda (`manager`, `asistente`, etc.), la sucursal queda bloqueada a `useAuth().user.store_id` (ignora `?storeId=` y `localStorage`, oculta el selector `<select>` en pantalla de PIN y envía `Authorization: Bearer` para validación autoritativa en servidor). Solo roles globales (`admin`, `supervisor`, `accounting`) conservan selector multitienda.
 *   - Blindaje anti-regresión de estatus (Oct 2026):
 *     1) Separación de lastStorageSyncAtRef (500ms) y lastServerHeartbeatAtRef (15s) en recordCashierActivity() para que el heartbeat al servidor nunca sea bloqueado por toques continuos en pantalla.
 *     2) Control de secuencia fetchSeqRef y mapa inmutable stickyAuditsRef para impedir que un polling de 4s en vuelo sobrescriba o regrese una orden LISTA o ENTREGADA a EMPACANDO.
 *     3) Eliminación del botón "Regresar a EMPACANDO" en la tableta para evitar reversiones accidentales por toque involuntario.
 *   - 2026-11-19 (Paquete 2A): Polling KDS ajustado de 4s a 8s en horario operativo, ralentizado automáticamente a 60s durante ventana cerrada (`4:15–6:59 AM LA`) y pausado con guarda `document.visibilityState` (+ recarga inmediata al volver visible).
 *   - 2026-12-01 (Protección Anti-Pestañas Duplicadas): `useTabLeaderGuard('delivery_armor:${storeId}')` + `claimCrossTabVoiceSlot` evitan doble aviso de voz KDS y doble timbre de notas telefónicas cuando se abren 2+ pestañas en la misma tableta, bloquean `fetchOrders` por Realtime broadcast en pestañas ocultas y muestran `<DuplicateTabBanner />` con traspaso de control en 1 toque.
 *   - 2026-12-01 (Fullscreen Nativo Confiable): `ensureFullscreen` ejecuta `requestNativeFullscreen` (`lib/tablet-fullscreen.ts`) sincrónicamente antes de `unlockAudio()` y escucha también `click` confiable (`isTrusted`) para ocultar la barra del navegador desde el primer toque.
 *   - 2026-12-14 (P2.3 Higiene de Polling + Descarte Honesto de Notas Telefónicas): `AbortController` + timeout de `7s` y limpieza al desmontar en el poller de `8s` de órdenes KDS (cero traslape si Toast tarda >8s), y nuevo botón bilingüe `✕ Orden ya salió / Cancelada` (`action: 'dismiss'` con PIN verificado del empacador) junto a `Confirmar` en tarjetas de notas telefónicas.
 */

'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@supabase/supabase-js'
import { useLanguage } from '@/lib/i18n'
import { useWakeLock } from '@/lib/use-wake-lock'
import { getEffectiveTabletStaffToken, purgeTabletStaleCaches } from '@/lib/tablet-cache-cleaner'
import { useAuth } from '@/components/ProtectedRoute'
import {
  DELIVERY_ARMOR_STORES,
  resolveDeliveryArmorClientStorePolicy
} from '@/lib/delivery-armor-store-scope'
import { summarizeDeliveryOrderContents } from '@/lib/delivery-armor-order-summary'
import DuplicateTabBanner from '@/components/DuplicateTabBanner'
import DriveThruDriverArrivalOverlay from '@/components/delivery-armor/DriveThruDriverArrivalOverlay'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useTabLeaderGuard, claimCrossTabVoiceSlot } from '@/lib/tab-leader-guard'
import { getFullscreenElement, requestNativeFullscreen } from '@/lib/tablet-fullscreen'
import { evaluateBulkPrepTimePolicy } from '@/lib/gavilan-pos/pos-engine'
import { getOfficialStoreHolidaySchedule } from '@/lib/holidays'
import {
  evaluateStoreSleepWakeStatus,
  type SpecialHourOverrideRow
} from '@/lib/store-hours-schedule'
import {
  AlertTriangle,
  BellRing,
  Calendar,
  CheckCircle2,
  Package,
  PhoneCall,
  Clock,
  CupSoda,
  Delete,
  Globe,
  Loader2,
  Lock,
  LogOut,
  Maximize2,
  RefreshCw,
  Search,
  ShieldCheck,
  ShoppingBag,
  Sun,
  Truck,
  User,
  Utensils,
  Volume2
} from 'lucide-react'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || ''
const supabase = supabaseUrl && supabaseAnonKey ? createClient(supabaseUrl, supabaseAnonKey) : null

const STORES = DELIVERY_ARMOR_STORES

const PIN_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000 // 10 minutos sin actividad para cerrar sesión del PIN de la cajera
const PIN_SESSION_DURATION_MS = PIN_INACTIVITY_TIMEOUT_MS
const KDS_POLL_INTERVAL_MS = 8000 // 8 segundos en horario operativo para detectar cambios del KDS reduciendo carga en Vercel/Toast
const KDS_CLOSED_HOURS_POLL_INTERVAL_MS = 60_000 // 60 segundos durante ventana cerrada regular (4:15 AM - 6:59 AM LA)
const KDS_HOLIDAY_CLOSED_POLL_INTERVAL_MS = 180_000 // 180 segundos (3 min) cuando la sucursal está cerrada por festivo o fuera de horario
const UNCLAIMED_DRIVER_TIMEOUT_MS = 2 * 60 * 60 * 1000 // 2 horas (120 min) sin que ningún chofer recoja la orden
const INACTIVITY_WAKE_MODAL_MS = 3 * 60 * 60 * 1000 // 3 horas sin actividad en la tableta -> mostrar modal "Despertar Tableta"

function isLAHolidayClosedNow(now: Date = new Date()): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(now)
    const year = parts.find(p => p.type === 'year')?.value || '2026'
    const month = parts.find(p => p.type === 'month')?.value || '01'
    const day = parts.find(p => p.type === 'day')?.value || '01'
    const rawHour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10)
    const hour = rawHour === 24 ? 0 : rawHour
    const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10)
    const totalMinutes = hour * 60 + minute

    const todayDateStr = `${year}-${month}-${day}`
    const yDate = new Date(`${todayDateStr}T12:00:00Z`)
    yDate.setUTCDate(yDate.getUTCDate() - 1)
    const yesterdayDateStr = yDate.toISOString().slice(0, 10)

    const todayHoliday = getOfficialStoreHolidaySchedule(todayDateStr)
    const yesterdayHoliday = getOfficialStoreHolidaySchedule(yesterdayDateStr)

    if (todayHoliday?.is_closed) {
      if (yesterdayHoliday?.close_time || yesterdayHoliday?.is_closed || totalMinutes >= 4 * 60 + 15) {
        return true
      }
    }
    if (todayHoliday?.close_time) {
      const [ch, cm = 0] = todayHoliday.close_time.split(':').map(Number)
      if (Number.isFinite(ch) && totalMinutes >= ch * 60 + cm + 20) {
        return true
      }
    }
    if (todayHoliday?.open_time) {
      const [oh, om = 0] = todayHoliday.open_time.split(':').map(Number)
      if (Number.isFinite(oh) && totalMinutes < oh * 60 + om - 15) {
        return true
      }
    }
    if ((yesterdayHoliday?.close_time || yesterdayHoliday?.is_closed) && totalMinutes < 7 * 60) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function isLAClosedHours(now: Date = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now)
  const rawHour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10)
  const hour = rawHour === 24 ? 0 : rawHour
  const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10)
  return (hour === 4 && minute >= 15) || hour === 5 || hour === 6
}

function getLAEffectiveBusinessDate(): string {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false
  })
  const parts = formatter.formatToParts(new Date())
  const year = parseInt(parts.find(p => p.type === 'year')?.value || '2026', 10)
  const month = parseInt(parts.find(p => p.type === 'month')?.value || '1', 10)
  const day = parseInt(parts.find(p => p.type === 'day')?.value || '1', 10)
  let hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10)
  if (hour === 24) hour = 0
  const dateObj = new Date(year, month - 1, day)
  if (hour < 6) {
    dateObj.setDate(dateObj.getDate() - 1)
  }
  const yyyy = dateObj.getFullYear()
  const mm = String(dateObj.getMonth() + 1).padStart(2, '0')
  const dd = String(dateObj.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

type Platform = 'DOORDASH' | 'UBER_EATS' | 'GRUBHUB' | 'TOAST_ONLINE' | 'OTHER'
type CheckKey = 'foodComplete' | 'drinksComplete' | 'bagCountCorrect' | 'bagSealed'
type Checks = Record<CheckKey, boolean>

const COMPLETED_CHECKS: Checks = {
  foodComplete: true,
  drinksComplete: true,
  bagCountCorrect: true,
  bagSealed: true
}

interface Packer {
  pin: string
  name: string
  title: string
  id: number
  storeId: number
  expiresAt: number
  sessionToken: string
}

interface Item {
  id: string
  name: string
  quantity: number
  price: number
  modifiers: string[]
  isDrink: boolean
}

interface PhoneNoteUI {
  id: string
  storeId: number
  matchStatus: 'MATCHED' | 'UNMATCHED' | 'ALREADY_DELIVERED'
  toastOrderGuid: string | null
  toastDisplayNumber: string | null
  platform: Platform
  platformOrderKey: string | null
  shortOrderKey: string | null
  orderCustomerName: string | null
  orderStageAtAlert: string | null
  callerName: string
  callerPhone: string | null
  requestType:
    | 'condiments'
    | 'item_modification'
    | 'both'
    | 'pickup_time_change'
    | 'wrong_store_stop'
    | 'wrong_store_prepare'
    | 'fiesta_platter_custom'
  requestedPickupTime?: string | null
  originalPickupTime?: string | null
  noteSummaryEs: string
  noteSummaryEn: string | null
  requestedCondiments: string[]
  itemModifications: string[]
  orderedItemsHint: string | null
  status: 'pending' | 'acknowledged' | 'applied' | 'dismissed'
  appliedByName: string | null
  appliedAt: string | null
  createdAt: string
}

function normalizePhoneNoteCode(raw: string | null | undefined): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/^(?:DD|SF|CAV|GH|UBER|UE|TOAST|QR)\s*#?\s*/i, '')
    .replace(/[^A-Z0-9]/g, '')
    .trim()
}

function doesUnmatchedPhoneNoteMatchOrder(note: PhoneNoteUI, order: Order): boolean {
  if (note.toastOrderGuid) return note.toastOrderGuid === order.guid
  if (order.isVoided || order.audit?.status === 'released') return false
  if (note.platform && note.platform !== 'OTHER' && order.platform !== 'OTHER' && note.platform !== order.platform) {
    return false
  }
  const nCode = normalizePhoneNoteCode(note.shortOrderKey || note.platformOrderKey || note.toastDisplayNumber)
  if (nCode.length >= 4) {
    const oCodes = [
      normalizePhoneNoteCode(order.shortOrderKey),
      normalizePhoneNoteCode(order.platformOrderKey),
      normalizePhoneNoteCode(order.ticket)
    ].filter(Boolean)
    if (oCodes.some(c => c === nCode || c.endsWith(nCode) || nCode.endsWith(c))) return true
  }
  const nName = (note.orderCustomerName || note.callerName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
  const oName = (order.customer || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
  if (nName.length >= 3 && oName.length >= 3) {
    const nFirst = nName.split(/\s+/)[0] || ''
    const oFirst = oName.split(/\s+/)[0] || ''
    if (nFirst.length >= 3 && nFirst === oFirst) return true
  }
  return false
}

interface Order {
  guid: string
  ticket: string
  diningOption: string
  platform: Platform
  customer: string
  maskedCustomer: string
  platformOrderKey: string
  shortOrderKey: string
  assignedDriverHint?: string | null
  openedAt: string
  isScheduledFuture?: boolean
  scheduledFor?: string | null
  kdsStatus: 'IN_KITCHEN' | 'READY'
  kdsSentAt: string
  kdsReadyAt: string | null
  kdsPrepSeconds: number | null
  isVoided?: boolean
  items: Item[]
  itemCount: number
  hasDrinks: boolean
  audit?: {
    status: 'pending' | 'ready' | 'released' | 'unclaimed'
    bags?: number
    cateringBoxes?: number
    packedBy?: string
    packedAt?: string
    handedBy?: string
    driver?: string
    courierReference?: string
  }
}

const label = (platform: Platform) =>
  platform === 'DOORDASH'
    ? 'DoorDash'
    : platform === 'UBER_EATS'
    ? 'Uber Eats'
    : platform === 'GRUBHUB'
    ? 'Grubhub'
    : platform === 'TOAST_ONLINE'
    ? 'Toast Delivery'
    : 'Delivery'

type OrderStage = 'PROGRAMADA' | 'PREPARACION' | 'EMPACANDO' | 'LISTA' | 'ENTREGADA' | 'NO_RECOGIDA'

function formatScheduledTimeLA(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  })
}

function formatContainersSummary(
  bagsCount: number,
  cateringBoxesCount: number,
  t: (key: string, options?: Record<string, unknown>) => string
): string {
  const parts: string[] = []
  if (bagsCount > 0 || cateringBoxesCount <= 0) {
    parts.push(
      `${bagsCount} ${bagsCount === 1 ? t('blindaje_delivery.bag_singular') : t('blindaje_delivery.bag_plural')}`
    )
  }
  if (cateringBoxesCount > 0) {
    parts.push(
      `📦 ${cateringBoxesCount} ${
        cateringBoxesCount === 1
          ? t('blindaje_delivery.catering_box_singular')
          : t('blindaje_delivery.catering_box_plural')
      }`
    )
  }
  return parts.join(' + ')
}

function isOrderUnclaimedAfter2Hours(order: Order, now: number = Date.now()): boolean {
  if (order.isScheduledFuture) return false
  if (order.audit?.status === 'released') return false
  if (order.audit?.status === 'unclaimed') return true
  const openedAgeMs = now - new Date(order.openedAt).getTime()
  return Number.isFinite(openedAgeMs) && openedAgeMs >= UNCLAIMED_DRIVER_TIMEOUT_MS
}

function getOrderStageInfo(
  order: Order,
  t: (key: string, options?: Record<string, unknown>) => string
): {
  stage: OrderStage
  label: string
  badgeClass: string
  dotClass: string
  cardClass: string
  cardSelectedClass: string
} {
  if (order.audit?.status === 'released') {
    return {
      stage: 'ENTREGADA',
      label: t('blindaje_delivery.stage_delivered'),
      badgeClass: 'bg-slate-200 text-slate-700 border border-slate-300',
      dotClass: 'bg-slate-500',
      cardClass: 'border-slate-200 bg-slate-50 text-slate-600',
      cardSelectedClass: 'border-slate-700 bg-slate-100 ring-4 ring-slate-400/30'
    }
  }
  if (isOrderUnclaimedAfter2Hours(order)) {
    return {
      stage: 'NO_RECOGIDA',
      label: t('blindaje_delivery.stage_unclaimed'),
      badgeClass: 'bg-orange-600 text-white border border-orange-700',
      dotClass: 'bg-white',
      cardClass: 'border-orange-400 bg-orange-50/70 text-orange-950',
      cardSelectedClass: 'border-orange-600 bg-orange-100 ring-4 ring-orange-500/30'
    }
  }
  if (order.audit?.status === 'ready') {
    return {
      stage: 'LISTA',
      label: t('blindaje_delivery.stage_ready'),
      badgeClass: 'bg-emerald-600 text-white border border-emerald-700',
      dotClass: 'bg-emerald-200',
      cardClass: 'border-emerald-400 bg-emerald-50/60',
      cardSelectedClass: 'border-emerald-600 bg-emerald-50 ring-4 ring-emerald-500/25'
    }
  }
  if (order.isScheduledFuture) {
    const timeLabel = formatScheduledTimeLA(order.scheduledFor || order.openedAt)
    return {
      stage: 'PROGRAMADA',
      label: timeLabel ? `${t('blindaje_delivery.stage_scheduled')} • ${timeLabel}` : t('blindaje_delivery.stage_scheduled'),
      badgeClass: 'bg-purple-600 text-white border border-purple-700',
      dotClass: 'bg-purple-200',
      cardClass: 'border-purple-400 bg-purple-50/70',
      cardSelectedClass: 'border-purple-700 bg-purple-50 ring-4 ring-purple-500/25'
    }
  }
  if (order.kdsStatus === 'IN_KITCHEN') {
    return {
      stage: 'PREPARACION',
      label: t('blindaje_delivery.stage_prep'),
      badgeClass: 'bg-amber-500 text-slate-950 border border-amber-600',
      dotClass: 'bg-slate-950 animate-pulse',
      cardClass: 'border-amber-400 bg-amber-50/60',
      cardSelectedClass: 'border-amber-600 bg-amber-50 ring-4 ring-amber-500/25'
    }
  }
  return {
    stage: 'EMPACANDO',
    label: t('blindaje_delivery.stage_packing'),
    badgeClass: 'bg-blue-600 text-white border border-blue-700',
    dotClass: 'bg-white animate-pulse',
    cardClass: 'border-blue-400 bg-blue-50/60',
    cardSelectedClass: 'border-blue-600 bg-blue-50 ring-4 ring-blue-500/25'
  }
}

type NameCollisionReason = 'EXACT_NAME' | 'SAME_FIRST_NAME' | 'SIMILAR_NAME'

interface NameCollisionMatch {
  order: Order
  reason: NameCollisionReason
  reasonLabel: string
}

const GENERIC_CUSTOMER_WORDS = new Set(['cliente', 'uber', 'eats', 'doordash', 'grubhub', 'online', 'delivery', 'pickup'])

function normalizeAsciiName(input: string): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function phoneticFirstToken(token: string): string {
  return token
    .replace(/ph/g, 'f')
    .replace(/ch/g, 'x')
    .replace(/ll/g, 'i')
    .replace(/qu/g, 'k')
    .replace(/c([ei])/g, 's$1')
    .replace(/c/g, 'k')
    .replace(/z/g, 's')
    .replace(/v/g, 'b')
    .replace(/g([ei])/g, 'j$1')
    .replace(/h/g, '')
    .replace(/y/g, 'i')
    .replace(/(.)\1+/g, '$1')
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const matrix: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i])
  for (let j = 1; j <= b.length; j++) matrix[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + cost)
    }
  }
  return matrix[a.length][b.length]
}

function areCustomerNamesConfusable(
  nameA: string,
  nameB: string
): { confusable: boolean; reason: NameCollisionReason | null } {
  const normA = normalizeAsciiName(nameA)
  const normB = normalizeAsciiName(nameB)
  if (!normA || !normB) return { confusable: false, reason: null }

  const partsA = normA.split(' ').filter(t => t && !GENERIC_CUSTOMER_WORDS.has(t))
  const partsB = normB.split(' ').filter(t => t && !GENERIC_CUSTOMER_WORDS.has(t))
  const firstA = partsA[0] || ''
  const firstB = partsB[0] || ''

  if (firstA.length < 2 || firstB.length < 2) {
    return { confusable: false, reason: null }
  }

  if (partsA.join(' ') === partsB.join(' ')) {
    return { confusable: true, reason: 'EXACT_NAME' }
  }

  if (firstA === firstB) {
    return { confusable: true, reason: 'SAME_FIRST_NAME' }
  }

  const phonA = phoneticFirstToken(firstA)
  const phonB = phoneticFirstToken(firstB)
  if (phonA.length >= 3 && phonA === phonB) {
    return { confusable: true, reason: 'SIMILAR_NAME' }
  }

  const minLen = Math.min(firstA.length, firstB.length)
  if (minLen >= 3 && (firstA.startsWith(firstB) || firstB.startsWith(firstA))) {
    return { confusable: true, reason: 'SIMILAR_NAME' }
  }
  const minPhonLen = Math.min(phonA.length, phonB.length)
  if (minPhonLen >= 3 && (phonA.startsWith(phonB) || phonB.startsWith(phonA))) {
    return { confusable: true, reason: 'SIMILAR_NAME' }
  }

  const rawDist = levenshteinDistance(firstA, firstB)
  const phonDist = levenshteinDistance(phonA, phonB)

  if (minLen >= 4 && (rawDist <= 1 || phonDist <= 1)) {
    return { confusable: true, reason: 'SIMILAR_NAME' }
  }

  if (minLen >= 5 && rawDist <= 2 && phonA[0] === phonB[0]) {
    return { confusable: true, reason: 'SIMILAR_NAME' }
  }

  return { confusable: false, reason: null }
}

function getCollisionReasonLabel(
  reason: NameCollisionReason,
  t: (key: string, options?: Record<string, unknown>) => string
): string {
  if (reason === 'EXACT_NAME') return t('blindaje_delivery.collision_exact')
  if (reason === 'SAME_FIRST_NAME') return t('blindaje_delivery.collision_same_first')
  return t('blindaje_delivery.collision_similar')
}

// Determina si una orden sigue activa en el estante (si cumple 2 horas o más sin ser recogida por ningún chofer, cambia automáticamente a NO RECOGIDA (+2H))
function isOrderCurrentlyActive(order: Order, dismissedVoided?: Record<string, boolean>): boolean {
  if (order.isVoided) {
    // Si la orden ya había sido empacada (LISTA) y la plataforma la cancela después, NO esconderla hasta que la cajera confirme que retiró la bolsa física del estante
    if (order.audit?.status === 'ready' && !dismissedVoided?.[order.guid]) {
      return true
    }
    return false
  }
  if (order.isScheduledFuture && order.audit?.status !== 'ready' && order.audit?.status !== 'released') return false
  if (order.audit?.status === 'released' || isOrderUnclaimedAfter2Hours(order)) return false
  const now = Date.now()
  const openedAgeMs = now - new Date(order.openedAt).getTime()
  if (!Number.isFinite(openedAgeMs) || openedAgeMs >= UNCLAIMED_DRIVER_TIMEOUT_MS) return false

  // 1. Si ya fue empacada y sellada en la tableta (LISTA), mantener en estante hasta cumplir 2 horas (120 min) esperando al chofer
  if (order.audit?.status === 'ready') {
    return openedAgeMs < UNCLAIMED_DRIVER_TIMEOUT_MS
  }
  // 2. Si el cocinero aún la tiene en pantalla KDS (PREPARACIÓN), mantener hasta 60 min
  if (order.kdsStatus === 'IN_KITCHEN') {
    return openedAgeMs <= 60 * 60 * 1000
  }
  // 3. Si salió del KDS y no se ha empacado (EMPACANDO), mantener visible en el estante hasta que se empaque/entregue o cumpla las 2 horas (nunca ocultarla a los 20 min)
  return openedAgeMs < UNCLAIMED_DRIVER_TIMEOUT_MS
}

function getOrderOperationalPriority(order: Order): number {
  if (order.isVoided && order.audit?.status === 'ready') return -1 // Alerta crítica arriba de todo: retirar bolsa cancelada del estante
  if (order.audit?.status === 'released') return 4
  if (isOrderUnclaimedAfter2Hours(order)) return 3
  if (order.isScheduledFuture && order.audit?.status !== 'ready') return 2.5
  if (order.kdsStatus === 'IN_KITCHEN' && order.audit?.status !== 'ready') return 2 // En cocina KDS va debajo de lo que ya salió
  if (order.audit?.status === 'ready') return 1 // Lista esperando chofer
  return 0 // EMPACANDO (Ya salió de cocina y requiere armar bolsas) va primero arriba
}

function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '--'
  const mins = Math.floor(seconds / 60)
  const secs = Math.round(seconds % 60)
  if (mins === 0) return `${secs}s`
  return `${mins}m ${String(secs).padStart(2, '0')}s`
}

function formatRemainingMs(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000))
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function isForbiddenRaulVoice(voiceName: string | null | undefined): boolean {
  if (!voiceName) return false
  const normalized = voiceName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  return normalized.includes('raul')
}

export default function BlindajeDeliveryEmpaquePage() {
  const { t, language, setLanguage } = useLanguage()
  const { user: authUser, loading: authLoading } = useAuth()
  const rootRef = useRef<HTMLElement | null>(null)
  const wakeLock = useWakeLock(true)
  const [storeId, setStoreId] = useState(7)
  const [storeReady, setStoreReady] = useState(false)
  const storePolicy = useMemo(
    () => resolveDeliveryArmorClientStorePolicy(authUser, { fallbackStoreId: 7 }),
    [authUser]
  )
  const isStoreLocked = !storePolicy.canSelectStore
  const missingStoreAssignment = !authLoading && storePolicy.missingStoreAssignment
  const getTabletAuthHeaders = useCallback((extra?: Record<string, string>): Record<string, string> => {
    const headers: Record<string, string> = { ...(extra || {}) }
    const token = getEffectiveTabletStaffToken()
    if (token) headers.Authorization = `Bearer ${token}`
    return headers
  }, [])

  // Horario real de la sucursal (weekly_hours + phone_special_hours + 7 festivos) para desacelerar polling cuando está cerrada
  const storeScheduleRef = useRef<{
    store: { id: number; opening_time?: string | null; closing_time?: string | null; weekly_hours?: unknown } | null
    specialHours: SpecialHourOverrideRow[]
  }>({ store: null, specialHours: [] })

  useEffect(() => {
    if (!storeReady || !storeId) return
    let cancelled = false
    const loadStoreSchedule = async () => {
      try {
        const res = await fetch(`/api/preparador/store-schedule?storeId=${storeId}`, {
          credentials: 'include',
          headers: getTabletAuthHeaders(),
          signal: AbortSignal.timeout(10_000)
        })
        if (!res.ok || cancelled) return
        const json = await res.json()
        if (cancelled) return
        storeScheduleRef.current = {
          store: json?.store || null,
          specialHours: Array.isArray(json?.specialHours) ? json.specialHours : []
        }
      } catch {
        // Fallback inmediato a isLAHolidayClosedNow() + isLAClosedHours()
      }
    }
    void loadStoreSchedule()
    const intervalId = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void loadStoreSchedule()
      }
    }, 60 * 60 * 1000)
    return () => {
      cancelled = true
      window.clearInterval(intervalId)
    }
  }, [storeReady, storeId, getTabletAuthHeaders])

  const getKdsPollDelayMs = useCallback((): number => {
    const now = new Date()
    if (isLAHolidayClosedNow(now)) {
      return KDS_HOLIDAY_CLOSED_POLL_INTERVAL_MS
    }
    const sched = storeScheduleRef.current
    if (sched.store) {
      // Ventana de gracia: 20 min tras el cierre para completar entregas en curso y 15 min antes de abrir
      const nowEval = evaluateStoreSleepWakeStatus({
        storeId: sched.store.id,
        weeklyHours: sched.store.weekly_hours,
        openingTime: sched.store.opening_time,
        closingTime: sched.store.closing_time,
        specialHours: sched.specialHours,
        now
      })
      if (nowEval.shouldSleep) {
        const prevEval = evaluateStoreSleepWakeStatus({
          storeId: sched.store.id,
          weeklyHours: sched.store.weekly_hours,
          openingTime: sched.store.opening_time,
          closingTime: sched.store.closing_time,
          specialHours: sched.specialHours,
          now: new Date(now.getTime() - 20 * 60 * 1000)
        })
        const soonEval = evaluateStoreSleepWakeStatus({
          storeId: sched.store.id,
          weeklyHours: sched.store.weekly_hours,
          openingTime: sched.store.opening_time,
          closingTime: sched.store.closing_time,
          specialHours: sched.specialHours,
          now: new Date(now.getTime() + 15 * 60 * 1000)
        })
        if (prevEval.shouldSleep && soonEval.shouldSleep) {
          return KDS_HOLIDAY_CLOSED_POLL_INTERVAL_MS
        }
      }
    }
    return isLAClosedHours(now) ? KDS_CLOSED_HOURS_POLL_INTERVAL_MS : KDS_POLL_INTERVAL_MS
  }, [])
  // Protección anti-pestañas duplicadas: una sola pestaña líder reproduce avisos de voz KDS y timbres por sucursal
  const {
    isLeader: isArmorTabLeader,
    hasDuplicateTab: hasDuplicateArmorTab,
    takeOver: takeOverArmorTab
  } = useTabLeaderGuard(storeReady && storeId ? `delivery_armor:${storeId}` : null)
  const isArmorTabLeaderRef = useRef<boolean>(true)
  useEffect(() => {
    isArmorTabLeaderRef.current = isArmorTabLeader
  }, [isArmorTabLeader])
  const [packer, setPacker] = useState<Packer | null>(null)
  const [remainingMs, setRemainingMs] = useState<number>(PIN_SESSION_DURATION_MS)
  const [pin, setPin] = useState('')
  const [orders, setOrders] = useState<Order[]>([])
  const [phoneNotes, setPhoneNotes] = useState<PhoneNoteUI[]>([])
  const [applyingPhoneNoteId, setApplyingPhoneNoteId] = useState<string | null>(null)
  const [phoneNoteBusyAction, setPhoneNoteBusyAction] = useState<'apply' | 'dismiss' | null>(null)
  const ordersFetchAbortRef = useRef<AbortController | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [bags, setBags] = useState<Record<string, number>>({})
  const [cateringBoxes, setCateringBoxes] = useState<Record<string, number>>({})
  const [editingPacking, setEditingPacking] = useState<Record<string, boolean>>({})
  const [allowEarlyPack, setAllowEarlyPack] = useState<Record<string, boolean>>({})
  const [releaseCooldownUntil, setReleaseCooldownUntil] = useState<Record<string, number>>({})
  const [driverPresentAck, setDriverPresentAck] = useState<Record<string, boolean>>({})
  const [dismissedVoided, setDismissedVoided] = useState<Record<string, boolean>>({})
  const [collisionAck, setCollisionAck] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [selectedVoice, setSelectedVoice] = useState<'Kore' | 'Aoede' | 'Zephyr' | 'Puck' | 'Orus'>('Kore')
  const [activeAnnouncement, setActiveAnnouncement] = useState<string | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  const [showScheduled, setShowScheduled] = useState(false)
  const [showWakeUpModal, setShowWakeUpModal] = useState(false)
  const [wakingUpTablet, setWakingUpTablet] = useState(false)
  const [wakeToast, setWakeToast] = useState(false)

  // Referencias del motor de audio, rastreo de KDS e inactividad de sesión PIN (10 min) y de tableta (3 horas)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const clipCacheRef = useRef<Map<string, Promise<ArrayBuffer | null>>>(new Map())
  const audioQueueRef = useRef<Order[]>([])
  const isPlayingAudioRef = useRef<boolean>(false)
  const prevKdsStatusRef = useRef<Map<string, 'IN_KITCHEN' | 'READY'>>(new Map())
  const announcedGuidsRef = useRef<Set<string>>(new Set())
  const announcedPhoneNoteIdsRef = useRef<Set<string>>(new Set())
  const initializedStoreRef = useRef<number | null>(null)
  const packerRef = useRef<Packer | null>(null)
  const showHistoryRef = useRef<boolean>(false)
  const showScheduledRef = useRef<boolean>(false)
  const searchRef = useRef<string>('')
  const dismissedVoidedRef = useRef<Record<string, boolean>>({})
  const lastActivityAtRef = useRef<number>(Date.now())
  const sessionExpiresAtRef = useRef<number>(0)
  const lastStorageSyncAtRef = useRef<number>(0)
  const lastServerHeartbeatAtRef = useRef<number>(0)
  const fetchSeqRef = useRef<number>(0)
  const stickyAuditsRef = useRef<Map<string, NonNullable<Order['audit']>>>(new Map())
  const recentActiveOrdersRef = useRef<Map<string, { order: Order; seenAt: number }>>(new Map())
  const lastDirectTouchAtRef = useRef<number>(0)
  const pointerStartRef = useRef<{ x: number; y: number; key: string; at: number } | null>(null)
  const isPointerPressedRef = useRef<boolean>(false)
  const effectiveDateRef = useRef<string>(getLAEffectiveBusinessDate())
  const lastTabletInteractionRef = useRef<number>(Date.now())
  const showWakeUpModalRef = useRef<boolean>(false)

  useEffect(() => {
    if (authLoading) return
    try {
      const params = new URLSearchParams(window.location.search)
      const fromUrl = Number(params.get('storeId'))
      const fromStorage = Number(localStorage.getItem('blindaje_delivery_store_id'))
      const resolved = resolveDeliveryArmorClientStorePolicy(authUser, {
        urlStoreId: Number.isFinite(fromUrl) ? fromUrl : null,
        storedStoreId: Number.isFinite(fromStorage) ? fromStorage : null,
        fallbackStoreId: 7
      })

      if (!resolved.canSelectStore) {
        if (resolved.lockedStoreId !== null) {
          setStoreId(resolved.lockedStoreId)
          try {
            localStorage.setItem('blindaje_delivery_store_id', String(resolved.lockedStoreId))
          } catch {}
          if (params.has('storeId') && Number(params.get('storeId')) !== resolved.lockedStoreId) {
            try {
              params.set('storeId', String(resolved.lockedStoreId))
              const nextUrl = `${window.location.pathname}?${params.toString()}`
              window.history.replaceState(null, '', nextUrl)
            } catch {}
          }
          setStoreReady(true)
        } else {
          setStoreReady(false)
        }
        return
      }

      const candidate = resolved.effectiveStoreId ?? 7
      setStoreId(candidate)
      setStoreReady(true)
    } catch {
      if (storePolicy.canSelectStore) {
        setStoreId(7)
        setStoreReady(true)
      } else if (storePolicy.lockedStoreId !== null) {
        setStoreId(storePolicy.lockedStoreId)
        setStoreReady(true)
      } else {
        setStoreReady(false)
      }
    }
  }, [authLoading, authUser, storePolicy])

  useEffect(() => {
    packerRef.current = packer
  }, [packer])

  useEffect(() => {
    showHistoryRef.current = showHistory
  }, [showHistory])

  useEffect(() => {
    searchRef.current = search
  }, [search])

  useEffect(() => {
    dismissedVoidedRef.current = dismissedVoided
  }, [dismissedVoided])

  // Sincronizar la voz configurada en Supabase (order_ready_settings) igual que Order Ready Board
  const syncVoiceSettings = useCallback(async () => {
    try {
      const res = await fetch(`/api/order-ready/settings?_t=${Date.now()}`, { cache: 'no-store' })
      const data = await res.json()
      const v = data?.settings?.voice
      if (v === 'Kore' || v === 'Aoede' || v === 'Zephyr' || v === 'Puck' || v === 'Orus') {
        setSelectedVoice(v)
      }
    } catch {
      // Mantiene Kore por defecto
    }
  }, [])

  useEffect(() => {
    void syncVoiceSettings()
  }, [syncVoiceSettings])

  // Desbloquear AudioContext en cualquier toque o tecla
  const unlockAudio = useCallback(() => {
    try {
      if (typeof window === 'undefined') return
      if (!audioCtxRef.current) {
        const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext
        if (AudioContextClass) {
          audioCtxRef.current = new AudioContextClass()
        }
      }
      if (audioCtxRef.current && audioCtxRef.current.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {})
      }
    } catch {
      // ignore
    }
  }, [])

  // Campana aguda doble (2 veces seguidas, más prolongada y de alto volumen) exclusiva para órdenes Delivery cuando pasan a EMPACANDO
  const playChime = useCallback((): Promise<void> => {
    return new Promise(async resolve => {
      try {
        unlockAudio()
        const ctx = audioCtxRef.current
        if (!ctx) {
          resolve()
          return
        }
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {})
        }
        const now = ctx.currentTime

        // Cadena de amplificación + compresor/limitador para lograr máximo volumen limpio en altavoces de tableta
        const masterGain = ctx.createGain()
        masterGain.gain.setValueAtTime(1.85, now)

        const compressor = ctx.createDynamicsCompressor()
        compressor.threshold.setValueAtTime(-8, now)
        compressor.knee.setValueAtTime(6, now)
        compressor.ratio.setValueAtTime(6, now)
        compressor.attack.setValueAtTime(0.002, now)
        compressor.release.setValueAtTime(0.14, now)

        masterGain.connect(compressor)
        compressor.connect(ctx.destination)

        // Helper para crear parciales armónicos de campana cristalina aguda
        const strikeBellPartial = (
          freq: number,
          startOffset: number,
          duration: number,
          peakGain: number,
          type: OscillatorType = 'sine'
        ) => {
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.type = type
          osc.frequency.setValueAtTime(freq, now + startOffset)
          gain.gain.setValueAtTime(0.0001, now + startOffset)
          gain.gain.linearRampToValueAtTime(peakGain, now + startOffset + 0.012)
          gain.gain.exponentialRampToValueAtTime(0.0008, now + startOffset + duration)
          osc.connect(gain)
          gain.connect(masterGain)
          osc.start(now + startOffset)
          osc.stop(now + startOffset + duration + 0.02)
        }

        // Ejecuta una frase completa de campana (Ding E6 -> Dong A6 prolongado)
        const triggerBellCycle = (cycleOffset: number, extraSustain: number) => {
          // Toque A (Ding agudo brillante - E6 1318.5 Hz + armónicos E7/B7 + cuerpo E5)
          strikeBellPartial(1318.51, cycleOffset + 0.0, 1.45, 0.82, 'sine')
          strikeBellPartial(2637.02, cycleOffset + 0.0, 0.95, 0.42, 'sine')
          strikeBellPartial(3951.07, cycleOffset + 0.0, 0.55, 0.24, 'triangle')
          strikeBellPartial(659.25, cycleOffset + 0.0, 0.85, 0.28, 'sine')

          // Toque B (Dong más agudo y prolongado - A6 1760 Hz + resonancia larga A7/E7 + cuerpo A5)
          strikeBellPartial(1760.0, cycleOffset + 0.30, 1.85 + extraSustain, 0.95, 'sine')
          strikeBellPartial(3520.0, cycleOffset + 0.30, 1.30 + extraSustain * 0.6, 0.48, 'sine')
          strikeBellPartial(2637.02, cycleOffset + 0.30, 1.60 + extraSustain * 0.8, 0.30, 'triangle')
          strikeBellPartial(880.0, cycleOffset + 0.30, 1.15 + extraSustain * 0.5, 0.34, 'sine')
        }

        // 1ra Campanada completa
        triggerBellCycle(0.0, 0.0)
        // 2da Campanada seguida y aún más prolongada
        triggerBellCycle(1.25, 0.45)

        setTimeout(resolve, 3450)
      } catch {
        resolve()
      }
    })
  }, [unlockAudio])

  // Descargar y cachear en memoria el ArrayBuffer WAV desde Supabase Storage (evita fallos de fetch a blob:)
  // Timbre telefónico triple distintivo para alertas de condimentos/modificaciones enviadas por la Contestadora IA
  const playPhoneNoteAlertChime = useCallback(async () => {
    try {
      unlockAudio()
      const ctx = audioCtxRef.current
      if (!ctx) return
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {})
      }
      const now = ctx.currentTime + 0.03
      const master = ctx.createGain()
      master.gain.setValueAtTime(1.4, now)
      master.connect(ctx.destination)

      const pulses = [0, 0.24, 0.48]
      for (const offset of pulses) {
        const oscA = ctx.createOscillator()
        const oscB = ctx.createOscillator()
        const env = ctx.createGain()
        oscA.type = 'triangle'
        oscB.type = 'sine'
        oscA.frequency.setValueAtTime(1046.5, now + offset) // C6
        oscB.frequency.setValueAtTime(1567.98, now + offset) // G6
        env.gain.setValueAtTime(0.0001, now + offset)
        env.gain.linearRampToValueAtTime(0.55, now + offset + 0.015)
        env.gain.exponentialRampToValueAtTime(0.0008, now + offset + 0.19)
        oscA.connect(env)
        oscB.connect(env)
        env.connect(master)
        oscA.start(now + offset)
        oscB.start(now + offset)
        oscA.stop(now + offset + 0.21)
        oscB.stop(now + offset + 0.21)
      }
    } catch {
      // ignore
    }
  }, [unlockAudio])

  const getCachedAudioBuffer = useCallback((cacheKey: string, endpointUrl: string): Promise<ArrayBuffer | null> => {
    const existing = clipCacheRef.current.get(cacheKey)
    if (existing) return existing

    const job = (async (): Promise<ArrayBuffer | null> => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(endpointUrl, { signal: AbortSignal.timeout(9000) })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const arrayBuf = await res.arrayBuffer()
          if (arrayBuf.byteLength < 500) throw new Error('Empty audio buffer')
          return arrayBuf
        } catch {
          if (attempt === 0) await new Promise(r => setTimeout(r, 300))
        }
      }
      clipCacheRef.current.delete(cacheKey)
      return null
    })()

    clipCacheRef.current.set(cacheKey, job)
    return job
  }, [])

  // Precargar los 2 clips de sufijo ("Please pack." y "Favor de empacar.") con exactamente la misma voz y timbre de Supabase
  useEffect(() => {
    void getCachedAudioBuffer(
      `suffix:${selectedVoice}:en:please-pack:kds2`,
      `/api/order-ready/announcement-tts?text=Please%20pack.&lang=en&voice=${selectedVoice}&v=kds2`
    )
    void getCachedAudioBuffer(
      `suffix:${selectedVoice}:es:favor-de-empacar:kds2`,
      `/api/order-ready/announcement-tts?text=Favor%20de%20empacar.&lang=es&voice=${selectedVoice}&v=kds2`
    )
  }, [getCachedAudioBuffer, selectedVoice])

  // Reproducir un ArrayBuffer WAV de Supabase usando Web Audio API directamente (o HTMLAudioElement de respaldo)
  const playClipBuffer = useCallback(
    (arrayBuf: ArrayBuffer): Promise<boolean> =>
      new Promise(async resolve => {
        let done = false
        const finish = (ok: boolean) => {
          if (!done) {
            done = true
            resolve(ok)
          }
        }

        try {
          unlockAudio()
          const ctx = audioCtxRef.current
          if (ctx && arrayBuf.byteLength > 44) {
            if (ctx.state === 'suspended') {
              await ctx.resume().catch(() => {})
            }
            const audioBuffer = await ctx.decodeAudioData(arrayBuf.slice(0))
            const source = ctx.createBufferSource()
            const voiceGain = ctx.createGain()
            voiceGain.gain.setValueAtTime(1.35, ctx.currentTime)
            source.buffer = audioBuffer
            source.connect(voiceGain)
            voiceGain.connect(ctx.destination)
            const timer = setTimeout(() => {
              try {
                source.stop()
              } catch {}
              finish(false)
            }, 12000)
            source.onended = () => {
              clearTimeout(timer)
              finish(true)
            }
            source.start(0)
            return
          }
        } catch {
          // Fallback a HTMLAudioElement
        }

        try {
          const blobUrl = URL.createObjectURL(new Blob([arrayBuf.slice(0)], { type: 'audio/wav' }))
          const audio = new Audio(blobUrl)
          const cleanup = (ok: boolean) => {
            URL.revokeObjectURL(blobUrl)
            finish(ok)
          }
          audio.onended = () => cleanup(true)
          audio.onerror = () => cleanup(false)
          setTimeout(() => {
            if (!done) audio.pause()
            cleanup(false)
          }, 12000)
          audio.play().catch(() => cleanup(false))
        } catch {
          finish(false)
        }
      }),
    [unlockAudio]
  )

  // Respaldo con síntesis del navegador (con filtro anti-Raúl) si no hay red
  const speakBrowserFallback = useCallback((numStr: string, lang: 'en' | 'es'): Promise<void> => {
    return new Promise(resolve => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        resolve()
        return
      }
      const voices = window.speechSynthesis.getVoices().filter(v => !isForbiddenRaulVoice(v.name))
      const targetVoice =
        voices.find(v => v.lang.toLowerCase().startsWith(lang) && /female|samantha|victoria|paulina|monica|dalia|sabina|google/i.test(v.name)) ||
        voices.find(v => v.lang.toLowerCase().startsWith(lang)) ||
        voices[0]
      if (!targetVoice || isForbiddenRaulVoice(targetVoice.name)) {
        resolve()
        return
      }
      const text =
        lang === 'en'
          ? `Order ${numStr} is ready, please pack.`
          : `Orden ${numStr} ya está, favor de empacar.`
      const utt = new SpeechSynthesisUtterance(text)
      utt.voice = targetVoice
      utt.lang = targetVoice.lang || (lang === 'en' ? 'en-US' : 'es-MX')
      utt.rate = 0.95
      const timer = setTimeout(resolve, 7000)
      utt.onend = () => {
        clearTimeout(timer)
        resolve()
      }
      utt.onerror = () => {
        clearTimeout(timer)
        resolve()
      }
      try {
        window.speechSynthesis.speak(utt)
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }, [])

  // Reproducir aviso completo con las mismas voces de Supabase Storage: Campana aguda prolongada + "Order #100, is ready! Please pack." + "Orden #100, ¡ya está! Favor de empacar."
  const speakOrderReadyToPack = useCallback(
    async (targetOrder: Order) => {
      const rawDigits = targetOrder.ticket.replace(/\D/g, '')
      const num = rawDigits && /^\d{1,4}$/.test(rawDigits) ? String(parseInt(rawDigits, 10)) : ''
      const bannerText = `🔊 Order #${targetOrder.ticket} is ready, please pack • Favor de empacar • ${targetOrder.platformOrderKey}`
      setActiveAnnouncement(bannerText)

      try {
        await playChime()

        if (!num) {
          await speakBrowserFallback(targetOrder.ticket, 'en')
          await speakBrowserFallback(targetOrder.ticket, 'es')
          return
        }

        // Descargar en paralelo el audio de la orden en Supabase Storage (v4/{voice}/{lang}/{num}.wav) + los sufijos ("Please pack." / "Favor de empacar.") con la misma voz
        const [orderEnBuf, packEnBuf, orderEsBuf, packEsBuf] = await Promise.all([
          getCachedAudioBuffer(`order:${selectedVoice}:en:${num}`, `/api/order-ready/tts?n=${num}&lang=en&voice=${selectedVoice}`),
          getCachedAudioBuffer(
            `suffix:${selectedVoice}:en:please-pack:kds2`,
            `/api/order-ready/announcement-tts?text=Please%20pack.&lang=en&voice=${selectedVoice}&v=kds2`
          ),
          getCachedAudioBuffer(`order:${selectedVoice}:es:${num}`, `/api/order-ready/tts?n=${num}&lang=es&voice=${selectedVoice}`),
          getCachedAudioBuffer(
            `suffix:${selectedVoice}:es:favor-de-empacar:kds2`,
            `/api/order-ready/announcement-tts?text=Favor%20de%20empacar.&lang=es&voice=${selectedVoice}&v=kds2`
          )
        ])

        // 1. Inglés desde Supabase Storage: "Order #100, is ready!" + "Please pack."
        const okEnOrder = orderEnBuf ? await playClipBuffer(orderEnBuf) : false
        if (okEnOrder) {
          if (packEnBuf) await playClipBuffer(packEnBuf)
        } else {
          await speakBrowserFallback(num, 'en')
        }

        await new Promise(r => setTimeout(r, 150))

        // 2. Español desde Supabase Storage: "Orden #100, ¡ya está!" + "Favor de empacar."
        const okEsOrder = orderEsBuf ? await playClipBuffer(orderEsBuf) : false
        if (okEsOrder) {
          if (packEsBuf) await playClipBuffer(packEsBuf)
        } else {
          await speakBrowserFallback(num, 'es')
        }
      } finally {
        setTimeout(() => {
          setActiveAnnouncement(current => (current === bannerText ? null : current))
        }, 3500)
      }
    },
    [getCachedAudioBuffer, playChime, playClipBuffer, selectedVoice, speakBrowserFallback]
  )

  const processAudioQueue = useCallback(async () => {
    if (isPlayingAudioRef.current || audioQueueRef.current.length === 0) return
    isPlayingAudioRef.current = true
    try {
      while (audioQueueRef.current.length > 0) {
        const nextOrder = audioQueueRef.current.shift()
        if (nextOrder) {
          const isManual = Boolean((nextOrder as Order & { _manualAnnounce?: boolean })._manualAnnounce)
          if (!isManual) {
            if (!isArmorTabLeaderRef.current) {
              audioQueueRef.current = []
              break
            }
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
              audioQueueRef.current = []
              break
            }
            const slotKey = `DA:${storeId}:${nextOrder.ticket || nextOrder.guid}`
            if (!claimCrossTabVoiceSlot(slotKey, Date.now(), 2_500)) {
              continue
            }
          }
          await speakOrderReadyToPack(nextOrder)
        }
      }
    } finally {
      isPlayingAudioRef.current = false
    }
  }, [speakOrderReadyToPack, storeId])

  const enqueueOrderAnnouncement = useCallback(
    (targetOrder: Order, manual = false) => {
      if (!manual) {
        if (!isArmorTabLeaderRef.current) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      }
      audioQueueRef.current.push(
        manual ? ({ ...targetOrder, _manualAnnounce: true } as Order) : targetOrder
      )
      void processAudioQueue()
    },
    [processAudioQueue]
  )

  // Función para activar y mantener siempre Pantalla Completa (Fullscreen) en la tableta
  const ensureFullscreen = useCallback(async () => {
    if (typeof document === 'undefined') {
      unlockAudio()
      return
    }
    if (getFullscreenElement()) {
      setIsFullscreen(true)
      unlockAudio()
      return
    }
    // Solicitar fullscreen SINCRÓNICAMENTE antes de cualquier otra operación para conservar transient user activation
    const req = requestNativeFullscreen(rootRef.current)
    unlockAudio()
    const res = await req
    setIsFullscreen(res.enteredNative || res.alreadyStandalone)
  }, [unlockAudio])

  // Sincronizar estado de fullscreen y activar automáticamente al primer toque en cualquier parte de la pantalla
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(getFullscreenElement()))
    }
    const onPointerDownTrack = () => {
      isPointerPressedRef.current = true
      unlockAudio()
    }
    const onUserInteraction = () => {
      isPointerPressedRef.current = false
      if (!getFullscreenElement()) {
        void ensureFullscreen()
      } else {
        unlockAudio()
      }
    }
    const onTrustedClick = (e: MouseEvent) => {
      if (!e.isTrusted) return
      if (!getFullscreenElement()) {
        void ensureFullscreen()
      } else {
        unlockAudio()
      }
    }
    onFullscreenChange()
    void ensureFullscreen()

    document.addEventListener('fullscreenchange', onFullscreenChange)
    document.addEventListener('webkitfullscreenchange', onFullscreenChange)
    document.addEventListener('mozfullscreenchange', onFullscreenChange)
    document.addEventListener('MSFullscreenChange', onFullscreenChange)
    window.addEventListener('pointerdown', onPointerDownTrack, { passive: true })
    window.addEventListener('pointerup', onUserInteraction, { passive: true })
    window.addEventListener('pointercancel', onUserInteraction, { passive: true })
    window.addEventListener('click', onTrustedClick, { capture: true })
    window.addEventListener('keydown', onUserInteraction, { passive: true })
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange)
      document.removeEventListener('webkitfullscreenchange', onFullscreenChange)
      document.removeEventListener('mozfullscreenchange', onFullscreenChange)
      document.removeEventListener('MSFullscreenChange', onFullscreenChange)
      window.removeEventListener('pointerdown', onPointerDownTrack)
      window.removeEventListener('pointerup', onUserInteraction)
      window.removeEventListener('pointercancel', onUserInteraction)
      window.removeEventListener('click', onTrustedClick, { capture: true })
      window.removeEventListener('keydown', onUserInteraction)
    }
  }, [ensureFullscreen, unlockAudio])

  // Al cerrar sesión, cumplir 10 minutos sin actividad, o cuando otra persona inicia sesión en la tienda, regresa a la pantalla de PIN manteniendo Fullscreen
  const logout = useCallback(
    (expiredNotice?: string, skipServerDelete?: boolean) => {
      const currentPacker = packerRef.current
      if (currentPacker && !skipServerDelete) {
        fetch('/api/delivery-armor/verify-pin', {
          method: 'DELETE',
          headers: getTabletAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            storeId: currentPacker.storeId,
            sessionToken: currentPacker.sessionToken
          })
        }).catch(() => {})
      }
      ;[
        'blindaje_packer_pin',
        'blindaje_packer_name',
        'blindaje_packer_title',
        'blindaje_packer_user_id',
        'blindaje_packer_store',
        'blindaje_packer_expires_at',
        'blindaje_packer_last_activity_at',
        'blindaje_packer_session_token'
      ].forEach(key => sessionStorage.removeItem(key))
      sessionExpiresAtRef.current = 0
      lastActivityAtRef.current = 0
      lastStorageSyncAtRef.current = 0
      lastServerHeartbeatAtRef.current = 0
      packerRef.current = null
      setPacker(null)
      setSelected(null)
      setShowHistory(false)
      setSearch('')
      setPin('')
      if (expiredNotice) {
        setError(expiredNotice)
      }
      void ensureFullscreen()
    },
    [ensureFullscreen]
  )

  const handleSessionReplacedError = useCallback(
    (replacedByName?: string | null) => {
      const cleanName = String(replacedByName || '').trim()
      const msg = cleanName
        ? t('blindaje_delivery.pin_session_replaced', { name: cleanName })
        : t('blindaje_delivery.pin_session_replaced_generic')
      logout(msg, true)
    },
    [logout, t]
  )

  // Reiniciar el contador de 10 minutos sin actividad ante cualquier interacción real de la cajera en la tableta
  const recordCashierActivity = useCallback((): boolean => {
    const activePacker = packerRef.current
    if (!activePacker) return false
    const now = Date.now()
    const currentExpiry = sessionExpiresAtRef.current
    const inactiveMs = lastActivityAtRef.current > 0 ? now - lastActivityAtRef.current : 0
    if ((currentExpiry > 0 && now >= currentExpiry) || inactiveMs >= PIN_INACTIVITY_TIMEOUT_MS) {
      logout(t('blindaje_delivery.pin_session_expired'))
      return false
    }
    const nextExpiresAt = now + PIN_INACTIVITY_TIMEOUT_MS
    const prevStorageSync = lastStorageSyncAtRef.current
    const prevHeartbeat = lastServerHeartbeatAtRef.current
    lastActivityAtRef.current = now
    sessionExpiresAtRef.current = nextExpiresAt
    if (now - prevStorageSync >= 500) {
      lastStorageSyncAtRef.current = now
      // No llamar setRemainingMs de forma síncrona durante pointerdown/touchstart para evitar re-renderizar el DOM a mitad del toque táctil
      try {
        sessionStorage.setItem('blindaje_packer_last_activity_at', String(now))
        sessionStorage.setItem('blindaje_packer_expires_at', String(nextExpiresAt))
      } catch {
        // ignore storage quota
      }
    }
    // Sincronizar actividad con el servidor cada 15 segundos (usando su propio reloj independiente para que los toques continuos de 500ms nunca bloqueen el heartbeat)
    if (now - prevHeartbeat >= 15_000 && activePacker.sessionToken) {
      lastServerHeartbeatAtRef.current = now
      fetch('/api/delivery-armor/verify-pin', {
        method: 'PUT',
        headers: getTabletAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          storeId: activePacker.storeId,
          sessionToken: activePacker.sessionToken
        })
      })
        .then(async res => {
          if (res.status === 409) {
            const payload = await res.json().catch(() => ({}))
            if (payload.replacedBy) {
              handleSessionReplacedError(payload.replacedBy)
            } else if (payload.expired) {
              logout(t('blindaje_delivery.pin_session_expired'), true)
            }
          }
        })
        .catch(() => {})
    }
    return true
  }, [logout, handleSessionReplacedError, t])

  // Restaurar sesión si sigue dentro de los 10 minutos sin actividad y sigue siendo la sesión única activa de la tienda
  useEffect(() => {
    if (!storeReady) return
    try {
      const savedStore = Number(sessionStorage.getItem('blindaje_packer_store'))
      const savedPin = sessionStorage.getItem('blindaje_packer_pin') || ''
      const name = sessionStorage.getItem('blindaje_packer_name') || ''
      const id = Number(sessionStorage.getItem('blindaje_packer_user_id'))
      const expiresAt = Number(sessionStorage.getItem('blindaje_packer_expires_at'))
      const savedLastActivity = Number(sessionStorage.getItem('blindaje_packer_last_activity_at'))
      const savedSessionToken = sessionStorage.getItem('blindaje_packer_session_token') || ''
      const now = Date.now()
      const lastActivity =
        Number.isFinite(savedLastActivity) && savedLastActivity > 0
          ? savedLastActivity
          : expiresAt - PIN_INACTIVITY_TIMEOUT_MS
      const effectiveExpiresAt = Math.min(expiresAt, lastActivity + PIN_INACTIVITY_TIMEOUT_MS)
      if (
        savedStore === storeId &&
        /^\d{4}$/.test(savedPin) &&
        name &&
        id &&
        savedSessionToken &&
        Number.isFinite(effectiveExpiresAt) &&
        effectiveExpiresAt > now &&
        now - lastActivity < PIN_INACTIVITY_TIMEOUT_MS
      ) {
        lastActivityAtRef.current = lastActivity
        sessionExpiresAtRef.current = effectiveExpiresAt
        sessionStorage.setItem('blindaje_packer_expires_at', String(effectiveExpiresAt))
        const restored: Packer = {
          pin: savedPin,
          name,
          title: sessionStorage.getItem('blindaje_packer_title') || t('blindaje_delivery.default_staff'),
          id,
          storeId,
          expiresAt: effectiveExpiresAt,
          sessionToken: savedSessionToken
        }
        packerRef.current = restored
        setPacker(restored)
        setRemainingMs(effectiveExpiresAt - now)
      } else {
        logout(undefined, true)
      }
    } catch {
      setPacker(null)
    }
  }, [storeReady, storeId, logout, t])

  // Candado de Sesión Única por Tienda (Mismo dispositivo vía BroadcastChannel/localStorage + Entre tabletas vía Supabase Realtime)
  useEffect(() => {
    if (!packer) return

    const onExternalSessionOpened = (incomingStoreId: number, incomingToken: string, incomingName?: string) => {
      const current = packerRef.current
      if (!current) return
      if (Number(incomingStoreId) === current.storeId && incomingToken && incomingToken !== current.sessionToken) {
        handleSessionReplacedError(incomingName)
      }
    }

    // 1. BroadcastChannel + localStorage storage event (pestañas/ventanas en el mismo dispositivo)
    let bc: BroadcastChannel | null = null
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel('blindaje_delivery_session')
        bc.onmessage = event => {
          const d = event?.data
          if (d?.type === 'SESSION_OPENED') {
            onExternalSessionOpened(Number(d.storeId), String(d.sessionToken || ''), d.employeeName)
          }
        }
      }
    } catch {
      // ignore if BroadcastChannel unsupported
    }

    const onStorageEvent = (event: StorageEvent) => {
      if (event.key === `blindaje_active_session_${storeId}` && event.newValue) {
        try {
          const parsed = JSON.parse(event.newValue)
          onExternalSessionOpened(Number(parsed.storeId), String(parsed.sessionToken || ''), parsed.employeeName)
        } catch {
          // ignore
        }
      }
    }
    window.addEventListener('storage', onStorageEvent)

    // 2. Supabase Realtime Broadcast (entre distintas tabletas o computadoras en la misma tienda)
    const channel = supabase
      ? supabase
          .channel(`blindaje-delivery-session-${storeId}`)
          .on('broadcast', { event: 'session_opened' }, payload => {
            const p = payload?.payload as any
            if (p) {
              onExternalSessionOpened(Number(p.storeId), String(p.sessionToken || ''), p.employeeName)
            }
          })
          .subscribe()
      : null

    return () => {
      window.removeEventListener('storage', onStorageEvent)
      try {
        bc?.close()
      } catch {}
      if (channel && supabase) {
        supabase.removeChannel(channel)
      }
    }
  }, [packer, storeId, handleSessionReplacedError])

  // Suscripción Realtime Broadcast (sin PII) para encender alertas telefónicas de Delivery Armor en <500ms
  useEffect(() => {
    if (!supabase || !storeReady) return
    const noteChannel = supabase
      .channel(`blindaje-delivery-phone-notes-${storeId}`, { config: { broadcast: { self: false } } })
      .on('broadcast', { event: 'phone_note_updated' }, () => {
        // Escudo anti-pestañas ocultas: una pestaña en segundo plano no dispara lecturas duplicadas (al volver visible recarga)
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void fetchOrders()
      })
      .subscribe()

    return () => {
      if (supabase) supabase.removeChannel(noteChannel)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeReady, storeId])

  // Reloj y sensores de inactividad: cierra la sesión del PIN de la cajera tras 10 minutos sin actividad
  useEffect(() => {
    if (!packer) return
    const checkInactivityExpiry = () => {
      const now = Date.now()
      const left = sessionExpiresAtRef.current - now
      const inactiveMs = now - lastActivityAtRef.current
      if (left <= 0 || inactiveMs >= PIN_INACTIVITY_TIMEOUT_MS) {
        logout(t('blindaje_delivery.pin_session_expired'))
      } else if (!isPointerPressedRef.current) {
        setRemainingMs(prev => (Math.ceil(prev / 1000) === Math.ceil(left / 1000) ? prev : left))
      }
    }
    const onUserActivity = () => {
      recordCashierActivity()
    }
    const onVisibilityOrFocus = () => {
      checkInactivityExpiry()
    }

    checkInactivityExpiry()
    const interval = window.setInterval(checkInactivityExpiry, 1000)
    window.addEventListener('pointerdown', onUserActivity, { passive: true })
    window.addEventListener('touchstart', onUserActivity, { passive: true })
    window.addEventListener('mousedown', onUserActivity, { passive: true })
    window.addEventListener('keydown', onUserActivity, { passive: true })
    window.addEventListener('scroll', onUserActivity, { passive: true, capture: true })
    document.addEventListener('visibilitychange', onVisibilityOrFocus)
    window.addEventListener('focus', onVisibilityOrFocus)

    return () => {
      window.clearInterval(interval)
      window.removeEventListener('pointerdown', onUserActivity)
      window.removeEventListener('touchstart', onUserActivity)
      window.removeEventListener('mousedown', onUserActivity)
      window.removeEventListener('keydown', onUserActivity)
      window.removeEventListener('scroll', onUserActivity, true)
      document.removeEventListener('visibilitychange', onVisibilityOrFocus)
      window.removeEventListener('focus', onVisibilityOrFocus)
    }
  }, [packer, logout, recordCashierActivity, t])

  const persistStickyAudits = useCallback(() => {
    try {
      const storageKey = `blindaje_sticky_audits_${storeId}_${effectiveDateRef.current}`
      const entries = Array.from(stickyAuditsRef.current.entries()).slice(-300)
      localStorage.setItem(storageKey, JSON.stringify(entries))
    } catch {
      // ignore storage quota
    }
  }, [storeId])

  // Cargar historial de órdenes ya anunciadas y auditorías confirmadas (stickyAudits) en esta fecha laboral por sucursal
  useEffect(() => {
    if (!storeReady) return
    try {
      const raw = sessionStorage.getItem(`blindaje_kds_announced_${storeId}`)
      const parsed: string[] = raw ? JSON.parse(raw) : []
      announcedGuidsRef.current = new Set(Array.isArray(parsed) ? parsed : [])
    } catch {
      announcedGuidsRef.current = new Set()
    }
    const restoredSticky = new Map<string, NonNullable<Order['audit']>>()
    try {
      const storageKey = `blindaje_sticky_audits_${storeId}_${getLAEffectiveBusinessDate()}`
      const rawSticky = localStorage.getItem(storageKey)
      if (rawSticky) {
        const parsedEntries: [string, NonNullable<Order['audit']>][] = JSON.parse(rawSticky)
        if (Array.isArray(parsedEntries)) {
          for (const [g, aud] of parsedEntries) {
            if (g && aud && typeof aud.status === 'string') {
              restoredSticky.set(g, aud)
            }
          }
        }
      }
    } catch {
      // ignore parse error
    }
    prevKdsStatusRef.current = new Map()
    stickyAuditsRef.current = restoredSticky
    recentActiveOrdersRef.current = new Map()
    initializedStoreRef.current = null
  }, [storeReady, storeId])

  const persistAnnouncedGuid = useCallback(
    (guid: string) => {
      announcedGuidsRef.current.add(guid)
      try {
        const list = Array.from(announcedGuidsRef.current).slice(-300)
        sessionStorage.setItem(`blindaje_kds_announced_${storeId}`, JSON.stringify(list))
      } catch {
        // ignore storage quota
      }
    },
    [storeId]
  )

  const fetchOrders = useCallback(async () => {
    if (!storeReady) return []
    if (ordersFetchAbortRef.current) {
      ordersFetchAbortRef.current.abort()
    }
    const ctrl = new AbortController()
    ordersFetchAbortRef.current = ctrl
    const timeoutId = window.setTimeout(() => ctrl.abort(), 7_000)
    const mySeq = ++fetchSeqRef.current
    setLoading(true)
    try {
      const response = await fetch(`/api/delivery-armor/orders?storeId=${storeId}`, {
        cache: 'no-store',
        headers: getTabletAuthHeaders(),
        signal: ctrl.signal
      })
      const data = await response.json()
      if (!response.ok || !data.ok) throw new Error(data.error || t('blindaje_delivery.error_fetch_orders'))

      // Si durante el vuelo de este poll ocurrió una mutación local (markReady / release) o un poll más reciente, descartar respuesta obsoleta
      if (mySeq < fetchSeqRef.current) {
        return []
      }

      // Verificar si otra persona inició sesión en esta misma tienda (no puede haber 2 sesiones abiertas)
      const currentPacker = packerRef.current
      if (
        currentPacker &&
        data.activeSession &&
        data.activeSession.sessionToken &&
        data.activeSession.sessionToken !== currentPacker.sessionToken
      ) {
        handleSessionReplacedError(data.activeSession.employeeName)
      }
      const next: Order[] = (data.orders || []).map((raw: any) => {
        const incomingAudit: Order['audit'] = raw.audit
          ? {
              status:
                raw.audit.status === 'DELIVERED'
                  ? 'released'
                  : raw.audit.status === 'UNCLAIMED_2H'
                  ? 'unclaimed'
                  : raw.audit.status === 'PACKED_AND_SEALED'
                  ? 'ready'
                  : 'pending',
              bags: raw.audit.confirmedBagCount ?? 0,
              cateringBoxes: Number(raw.audit.cateringBoxCount ?? raw.audit.quickChecks?.cateringBoxCount ?? 0),
              packedBy: raw.audit.packerName || undefined,
              packedAt: raw.audit.packedAt || undefined,
              handedBy: raw.audit.handedByName,
              driver: raw.audit.driverName,
              courierReference: raw.audit.courierOrderReference
            }
          : undefined

        // Blindaje anti-regresión en cliente: si la orden ya fue empacada (ready) o entregada (released) en esta sesión,
        // jamás permitir que una respuesta sin audit la regrese a EMPACANDO
        const stickyAudit = stickyAuditsRef.current.get(raw.orderGuid)
        let resolvedAudit: Order['audit'] = incomingAudit
        if (!resolvedAudit && stickyAudit) {
          resolvedAudit = stickyAudit
        } else if (
          resolvedAudit &&
          stickyAudit &&
          stickyAudit.status === 'released' &&
          resolvedAudit.status !== 'released'
        ) {
          // Solo reopenOrder limpia stickyAudit antes de pedir fetchOrders; un poll normal jamás puede degradar 'released'
          resolvedAudit = stickyAudit
        }

        if (resolvedAudit && (resolvedAudit.status === 'ready' || resolvedAudit.status === 'released' || resolvedAudit.status === 'unclaimed')) {
          stickyAuditsRef.current.set(raw.orderGuid, resolvedAudit)
        }

        return {
          guid: raw.orderGuid,
          ticket: raw.displayNumber,
          diningOption: raw.diningOptionName,
          platform: raw.platform,
          customer: raw.customerName,
          maskedCustomer: raw.maskedCustomerName || 'C•••',
          platformOrderKey: raw.platformOrderKey || `#${raw.displayNumber}`,
          shortOrderKey: raw.shortOrderKey || `#${raw.displayNumber}`,
          assignedDriverHint: raw.assignedDriverHint || null,
          openedAt: raw.openedDate,
          isScheduledFuture: !!raw.isScheduledFuture,
          scheduledFor: raw.scheduledFor || null,
          kdsStatus: raw.kdsStatus || 'READY',
          kdsSentAt: raw.kdsSentAt || raw.openedDate,
          kdsReadyAt: raw.kdsReadyAt || null,
          kdsPrepSeconds: raw.kdsPrepSeconds ?? null,
          isVoided: !!raw.isVoided,
          itemCount: raw.totalItemsCount,
          hasDrinks: raw.items?.some((item: any) => item.isHighRiskDrink) || false,
          items: (raw.items || []).map((item: any) => ({
            id: item.id,
            name: item.displayName,
            quantity: item.quantity,
            price: Number(item.price || 0),
            modifiers: item.modifiers || [],
            isDrink: item.isHighRiskDrink
          })),
          audit: resolvedAudit
        }
      })

      // Detectar órdenes que el cocinero acaba de borrar del KDS (IN_KITCHEN -> READY)
      const isInitialFetchForStore = initializedStoreRef.current !== storeId
      const newlyReadyOrders: Order[] = []

      for (const item of next) {
        const prevStatus = prevKdsStatusRef.current.get(item.guid)
        prevKdsStatusRef.current.set(item.guid, item.kdsStatus)

        const isUnpackedDelivery =
          !item.isScheduledFuture &&
          item.kdsStatus === 'READY' &&
          !item.isVoided &&
          item.audit?.status !== 'ready' &&
          item.audit?.status !== 'released' &&
          item.audit?.status !== 'unclaimed' &&
          !isOrderUnclaimedAfter2Hours(item)

        if (!isUnpackedDelivery) {
          if (item.kdsStatus === 'READY') {
            persistAnnouncedGuid(item.guid)
          }
          continue
        }

        if (announcedGuidsRef.current.has(item.guid)) {
          continue
        }

        const readyAgeMs = item.kdsReadyAt ? Date.now() - new Date(item.kdsReadyAt).getTime() : Infinity

        if (isInitialFetchForStore) {
          // En la carga inicial, solo anunciar si el cocinero la acaba de borrar del KDS hace menos de 45 segundos
          if (readyAgeMs >= 0 && readyAgeMs <= 45_000) {
            persistAnnouncedGuid(item.guid)
            newlyReadyOrders.push(item)
          } else {
            persistAnnouncedGuid(item.guid)
          }
        } else {
          // En monitoreo continuo: si pasó de IN_KITCHEN a READY o es nueva orden recién salida del KDS
          if (prevStatus === 'IN_KITCHEN' || (prevStatus === undefined && readyAgeMs <= 180_000)) {
            persistAnnouncedGuid(item.guid)
            newlyReadyOrders.push(item)
          }
        }
      }

      initializedStoreRef.current = storeId

      if (newlyReadyOrders.length > 0) {
        for (const readyOrder of newlyReadyOrders) {
          enqueueOrderAnnouncement(readyOrder)
        }
      }

      // Blindaje anti-parpadeo: si un poll aislado viene incompleto por rate-limit o instancia fría,
      // retener por hasta 15 segundos las órdenes activas recién vistas que no hayan sido entregadas
      const nowSeenMs = Date.now()
      const nextByGuid = new Map<string, Order>()
      for (const item of next) {
        nextByGuid.set(item.guid, item)
        if (isOrderCurrentlyActive(item, dismissedVoidedRef.current)) {
          recentActiveOrdersRef.current.set(item.guid, { order: item, seenAt: nowSeenMs })
        } else {
          recentActiveOrdersRef.current.delete(item.guid)
        }
      }

      for (const [guid, cachedEntry] of Array.from(recentActiveOrdersRef.current.entries())) {
        if (nowSeenMs - cachedEntry.seenAt > 15_000) {
          recentActiveOrdersRef.current.delete(guid)
          continue
        }
        if (!nextByGuid.has(guid)) {
          const sticky = stickyAuditsRef.current.get(guid)
          const preservedOrder: Order = sticky ? { ...cachedEntry.order, audit: sticky } : cachedEntry.order
          if (isOrderCurrentlyActive(preservedOrder, dismissedVoidedRef.current)) {
            next.push(preservedOrder)
            nextByGuid.set(guid, preservedOrder)
          } else {
            recentActiveOrdersRef.current.delete(guid)
          }
        }
      }

      persistStickyAudits()
      setOrders(next)
      if (Array.isArray(data.phoneNotes)) {
        const incomingNotes: PhoneNoteUI[] = data.phoneNotes
        setPhoneNotes(incomingNotes)
        const brandNewPending = incomingNotes.filter(
          n => (n.status === 'pending' || n.status === 'acknowledged') && !announcedPhoneNoteIdsRef.current.has(n.id)
        )
        if (brandNewPending.length > 0) {
          for (const bn of brandNewPending) {
            announcedPhoneNoteIdsRef.current.add(bn.id)
          }
          // Solo la pestaña líder visible reproduce el timbre de recado telefónico (evita eco si hay 2 pestañas)
          if (
            isArmorTabLeaderRef.current &&
            (typeof document === 'undefined' || document.visibilityState !== 'hidden')
          ) {
            void playPhoneNoteAlertChime()
          }
        }
      }
      // Si había un mensaje de error de red/polling previo, limpiarlo automáticamente al recibir datos frescos
      setError(prev =>
        prev &&
        (prev.includes('Toast API') ||
          prev.includes('429') ||
          prev.includes('No se pudieron cargar') ||
          prev.includes('Could not load'))
          ? null
          : prev
      )
      setSelected(current => {
        // Nunca seleccionar ninguna orden automáticamente: solo conservar la que la cajera haya seleccionado manualmente
        if (!current) return null
        const currentObj = next.find(o => o.guid === current) || null
        if (!currentObj) return null
        if (showHistoryRef.current || (showScheduledRef.current && currentObj.isScheduledFuture)) {
          return current
        }
        return isOrderCurrentlyActive(currentObj, dismissedVoidedRef.current) ? current : null
      })
      return next
    } catch (caught: any) {
      if (caught?.name === 'AbortError') {
        return []
      }
      // Nunca mostrar alertas rojas de rate-limit (429 / HTML de OpenResty) en la tableta durante el monitoreo de fondo;
      // las órdenes activas se conservan en pantalla y el siguiente ciclo de 8s sincroniza silenciosamente.
      console.warn('[BlindajeDelivery] Aviso transitorio en sincronización de fondo:', caught?.message || caught)
      return []
    } finally {
      window.clearTimeout(timeoutId)
      if (ordersFetchAbortRef.current === ctrl) {
        ordersFetchAbortRef.current = null
        setLoading(false)
      }
    }
  }, [storeReady, storeId, packer, getTabletAuthHeaders, persistAnnouncedGuid, persistStickyAudits, enqueueOrderAnnouncement, handleSessionReplacedError, playPhoneNoteAlertChime, t])

  // Monitoreo continuo del KDS (8s activo, 60s madrugada 4:15-6:59 AM LA, 180s cerrada/festivo, pausado si pestaña oculta)
  useEffect(() => {
    if (!storeReady) return
    let cancelled = false
    let timeoutId: number | null = null

    const scheduleNext = () => {
      if (cancelled) return
      const delayMs = getKdsPollDelayMs()
      timeoutId = window.setTimeout(() => {
        if (cancelled) return
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          void fetchOrders()
        }
        scheduleNext()
      }, delayMs)
    }

    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      void fetchOrders()
    }
    scheduleNext()

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void fetchOrders()
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      cancelled = true
      if (timeoutId !== null) window.clearTimeout(timeoutId)
      if (ordersFetchAbortRef.current) {
        ordersFetchAbortRef.current.abort()
        ordersFetchAbortRef.current = null
      }
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [storeReady, fetchOrders, getKdsPollDelayMs])

  // Reconfiguración automática 24/7 a las 6:00 AM, autolimpieza de caché cada 15 min y detector de 3 horas de inactividad
  useEffect(() => {
    if (!storeReady) return
    const recordTabletTouch = () => {
      lastTabletInteractionRef.current = Date.now()
    }

    const checkDateRolloverAndInactivity = () => {
      const freshBusinessDate = getLAEffectiveBusinessDate()
      if (freshBusinessDate !== effectiveDateRef.current) {
        console.log(`[Delivery Tablet] 6:00 AM Rollover: ${effectiveDateRef.current} -> ${freshBusinessDate}`)
        effectiveDateRef.current = freshBusinessDate
        announcedGuidsRef.current.clear()
        prevKdsStatusRef.current.clear()
        stickyAuditsRef.current.clear()
        recentActiveOrdersRef.current.clear()
        clipCacheRef.current.clear()
        initializedStoreRef.current = null
        try {
          sessionStorage.removeItem(`blindaje_kds_announced_${storeId}`)
        } catch {}
        setDismissedVoided({})
        setCollisionAck({})
        setBags({})
        setEditingPacking({})
        setAllowEarlyPack({})
        setReleaseCooldownUntil({})
        setDriverPresentAck({})
        setShowHistory(false)
        setSearch('')
        setSelected(null)
        purgeTabletStaleCaches({
          activeStoreId: String(storeId),
          activeDate: freshBusinessDate,
          forceTokenRefresh: true
        }).catch(() => {})
        void syncVoiceSettings()
        void fetchOrders()
      }

      const idleMs = Date.now() - lastTabletInteractionRef.current
      if (!showWakeUpModalRef.current && idleMs >= INACTIVITY_WAKE_MODAL_MS) {
        showWakeUpModalRef.current = true
        setShowWakeUpModal(true)
      }
    }

    checkDateRolloverAndInactivity()
    purgeTabletStaleCaches({
      activeStoreId: String(storeId),
      activeDate: getLAEffectiveBusinessDate()
    }).catch(() => {})

    const rolloverInterval = window.setInterval(checkDateRolloverAndInactivity, 10_000)
    const cacheCleanerInterval = window.setInterval(() => {
      // Podar buffers de audio de órdenes pasadas si superan 80 entradas en RAM
      if (clipCacheRef.current.size > 80) {
        for (const k of Array.from(clipCacheRef.current.keys())) {
          if (k.startsWith('order:')) {
            clipCacheRef.current.delete(k)
          }
        }
      }
      purgeTabletStaleCaches({
        activeStoreId: String(storeId),
        activeDate: getLAEffectiveBusinessDate()
      }).catch(() => {})
    }, 15 * 60 * 1000)

    const onWakeFocus = () => {
      checkDateRolloverAndInactivity()
      void fetchOrders()
    }

    window.addEventListener('pointerdown', recordTabletTouch, { passive: true })
    window.addEventListener('touchstart', recordTabletTouch, { passive: true })
    window.addEventListener('keydown', recordTabletTouch, { passive: true })
    window.addEventListener('focus', onWakeFocus)
    window.addEventListener('online', onWakeFocus)
    return () => {
      window.clearInterval(rolloverInterval)
      window.clearInterval(cacheCleanerInterval)
      window.removeEventListener('pointerdown', recordTabletTouch)
      window.removeEventListener('touchstart', recordTabletTouch)
      window.removeEventListener('keydown', recordTabletTouch)
      window.removeEventListener('focus', onWakeFocus)
      window.removeEventListener('online', onWakeFocus)
    }
  }, [storeReady, storeId, fetchOrders, syncVoiceSettings])

  // Acción "Despertar Tableta" (manual desde el header o desde el modal tras 3h de inactividad)
  const handleWakeUpTablet = useCallback(async () => {
    setWakingUpTablet(true)
    try {
      lastTabletInteractionRef.current = Date.now()
      showWakeUpModalRef.current = false
      setShowWakeUpModal(false)

      // 1. Reactivar AudioContext, Screen Wake Lock y Fullscreen
      unlockAudio()
      wakeLock.requestNow()
      void ensureFullscreen()

      // 2. Verificar corte de 6:00 AM y limpiar cachés obsoletos + renovar sesión JWT (30 días)
      const freshBusinessDate = getLAEffectiveBusinessDate()
      if (freshBusinessDate !== effectiveDateRef.current) {
        effectiveDateRef.current = freshBusinessDate
        announcedGuidsRef.current.clear()
        try {
          sessionStorage.removeItem(`blindaje_kds_announced_${storeId}`)
        } catch {}
        setDismissedVoided({})
        setCollisionAck({})
        setBags({})
        setEditingPacking({})
        setAllowEarlyPack({})
        setReleaseCooldownUntil({})
        setDriverPresentAck({})
        setShowHistory(false)
        setSearch('')
        setSelected(null)
      }
      clipCacheRef.current.clear()
      await purgeTabletStaleCaches({
        activeStoreId: String(storeId),
        activeDate: freshBusinessDate,
        forceTokenRefresh: true
      })

      // 3. Re-sincronizar voz, precargar clips de sufijo y recargar órdenes de Delivery en vivo
      await syncVoiceSettings()
      void getCachedAudioBuffer(
        `suffix:${selectedVoice}:en:please-pack:kds2`,
        `/api/order-ready/announcement-tts?text=Please%20pack.&lang=en&voice=${selectedVoice}&v=kds2`
      )
      void getCachedAudioBuffer(
        `suffix:${selectedVoice}:es:favor-de-empacar:kds2`,
        `/api/order-ready/announcement-tts?text=Favor%20de%20empacar.&lang=es&voice=${selectedVoice}&v=kds2`
      )
      await fetchOrders()

      setWakeToast(true)
      window.setTimeout(() => setWakeToast(false), 3800)
    } finally {
      setWakingUpTablet(false)
    }
  }, [
    unlockAudio,
    wakeLock,
    ensureFullscreen,
    storeId,
    syncVoiceSettings,
    getCachedAudioBuffer,
    selectedVoice,
    fetchOrders
  ])

  const { phoneNotesByGuid, pendingPhoneNotes, unmatchedPendingNotes } = useMemo(() => {
    const byGuid = new Map<string, PhoneNoteUI[]>()
    const unmatched: PhoneNoteUI[] = []
    const pendingList: PhoneNoteUI[] = []

    for (const note of phoneNotes) {
      const isPending = note.status === 'pending' || note.status === 'acknowledged'
      if (isPending) pendingList.push(note)

      let targetGuid: string | null = note.toastOrderGuid || null
      if (!targetGuid && isPending) {
        const autoMatch = orders.find(o => doesUnmatchedPhoneNoteMatchOrder(note, o))
        if (autoMatch) targetGuid = autoMatch.guid
      }

      if (targetGuid) {
        const list = byGuid.get(targetGuid) || []
        list.push(note)
        byGuid.set(targetGuid, list)
      } else if (isPending) {
        unmatched.push(note)
      }
    }

    return {
      phoneNotesByGuid: byGuid,
      pendingPhoneNotes: pendingList,
      unmatchedPendingNotes: unmatched
    }
  }, [phoneNotes, orders])

  useEffect(() => {
    showScheduledRef.current = showScheduled
  }, [showScheduled])

  const scheduledOrders = useMemo(() => {
    return orders
      .filter(o => !!o.isScheduledFuture && !o.isVoided && o.audit?.status !== 'released' && o.audit?.status !== 'ready')
      .sort(
        (a, b) =>
          new Date(a.scheduledFor || a.openedAt).getTime() - new Date(b.scheduledFor || b.openedAt).getTime()
      )
  }, [orders])

  const activeQueueOrders = useMemo(() => {
    const base = showScheduled
      ? scheduledOrders
      : showHistory
      ? [...orders]
      : orders.filter(o => isOrderCurrentlyActive(o, dismissedVoided))
    if (showScheduled) return base
    return [...base].sort((a, b) => {
      const aHasPhone = (phoneNotesByGuid.get(a.guid) || []).some(n => n.status === 'pending' || n.status === 'acknowledged')
      const bHasPhone = (phoneNotesByGuid.get(b.guid) || []).some(n => n.status === 'pending' || n.status === 'acknowledged')
      if (aHasPhone !== bHasPhone) return aHasPhone ? -1 : 1
      const prioDiff = getOrderOperationalPriority(a) - getOrderOperationalPriority(b)
      if (prioDiff !== 0) return prioDiff
      return new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime()
    })
  }, [orders, scheduledOrders, showHistory, showScheduled, dismissedVoided, phoneNotesByGuid])

  // Detectar colisiones de nombres (mismo nombre exacto, mismo primer nombre con apellido diferente, o nombre muy parecido)
  // únicamente entre órdenes activas pendientes de entregar (cuando ya se entregó una de las 2 al chofer, se quita el color rojo de inmediato)
  const collisionsByGuid = useMemo(() => {
    const map = new Map<string, NameCollisionMatch[]>()
    const activeUnreleasedPool = orders.filter(
      o => !o.isVoided && o.audit?.status !== 'released' && isOrderCurrentlyActive(o, dismissedVoided)
    )

    for (const currentOrder of activeUnreleasedPool) {
      const matches: NameCollisionMatch[] = []
      for (const candidate of activeUnreleasedPool) {
        if (candidate.guid === currentOrder.guid) continue
        const check = areCustomerNamesConfusable(currentOrder.customer, candidate.customer)
        if (check.confusable && check.reason) {
          matches.push({
            order: candidate,
            reason: check.reason,
            reasonLabel: getCollisionReasonLabel(check.reason, t)
          })
        }
      }
      if (matches.length > 0) {
        map.set(currentOrder.guid, matches)
      }
    }
    return map
  }, [orders, dismissedVoided, t])

  const order = useMemo(() => orders.find(value => value.guid === selected) || null, [orders, selected])
  const bagCount = order ? (bags[order.guid] ?? order.audit?.bags ?? 1) : 1
  const cateringBoxCount = order ? (cateringBoxes[order.guid] ?? order.audit?.cateringBoxes ?? 0) : 0
  const currentCollisions = useMemo(
    () => (order ? collisionsByGuid.get(order.guid) || [] : []),
    [order, collisionsByGuid]
  )
  const isCollisionConfirmed = order ? currentCollisions.length === 0 || !!collisionAck[order.guid] : true
  const selectedOrderPhoneNotes = useMemo(
    () => (order ? phoneNotesByGuid.get(order.guid) || [] : []),
    [order, phoneNotesByGuid]
  )
  const selectedPendingPhoneNotes = useMemo(
    () => selectedOrderPhoneNotes.filter(n => n.status === 'pending' || n.status === 'acknowledged'),
    [selectedOrderPhoneNotes]
  )

  const handlePhoneNoteAction = useCallback(
    async (note: PhoneNoteUI, action: 'apply' | 'dismiss', matchedOrderObj?: Order | null) => {
      if (!packer) return
      recordCashierActivity()
      setApplyingPhoneNoteId(note.id)
      setPhoneNoteBusyAction(action)
      setError(null)
      try {
        const res = await fetch('/api/delivery-armor/phone-notes', {
          method: 'PATCH',
          headers: getTabletAuthHeaders({ 'Content-Type': 'application/json' }),
          signal: AbortSignal.timeout(8_000),
          body: JSON.stringify({
            noteId: note.id,
            storeId,
            action,
            pin: packer.pin,
            actorName: packer.name,
            matchedOrderGuid: matchedOrderObj?.guid || note.toastOrderGuid || null,
            matchedDisplayNumber: matchedOrderObj?.ticket || note.toastDisplayNumber || null
          })
        })
        const data = await res.json().catch(() => null)
        if (!res.ok || !data?.ok) {
          throw new Error(data?.error || t('blindaje_delivery.phone_note_action_error'))
        }
        setPhoneNotes(prev => prev.map(item => (item.id === note.id ? (data.note as PhoneNoteUI) : item)))
        setSuccess(
          action === 'dismiss'
            ? t('blindaje_delivery.phone_note_closed_toast')
            : t('blindaje_delivery.phone_note_applied_toast')
        )
      } catch (e: any) {
        setError(e?.message || t('blindaje_delivery.phone_note_action_error'))
      } finally {
        setApplyingPhoneNoteId(null)
        setPhoneNoteBusyAction(null)
      }
    },
    [packer, storeId, recordCashierActivity, getTabletAuthHeaders, t]
  )

  const handleApplyPhoneNote = useCallback(
    async (note: PhoneNoteUI, matchedOrderObj?: Order | null) => {
      await handlePhoneNoteAction(note, 'apply', matchedOrderObj)
    },
    [handlePhoneNoteAction]
  )

  const handleDismissPhoneNote = useCallback(
    async (note: PhoneNoteUI, matchedOrderObj?: Order | null) => {
      await handlePhoneNoteAction(note, 'dismiss', matchedOrderObj)
    },
    [handlePhoneNoteAction]
  )

  // Si la cajera abre la vista de "Pasadas" para consultar alguna orden, cerrarla automáticamente a los 45 segundos
  // para que nunca se queden visibles las órdenes con estatus ENTREGADA en la cola operativa
  useEffect(() => {
    if (!showHistory) return
    const timer = window.setTimeout(() => {
      setShowHistory(false)
    }, 45_000)
    return () => window.clearTimeout(timer)
  }, [showHistory])

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return activeQueueOrders
    return activeQueueOrders.filter(value =>
      `${value.customer} #${value.ticket} ${value.ticket} ${value.platformOrderKey} ${value.shortOrderKey} ${
        value.assignedDriverHint || ''
      } ${label(value.platform)}`
        .toLowerCase()
        .includes(q)
    )
  }, [activeQueueOrders, search])

  async function login(event?: React.FormEvent) {
    event?.preventDefault()
    if (busy || pin.length !== 4) return
    void ensureFullscreen()
    setBusy(true)
    setError(null)
    try {
      const response = await fetch('/api/delivery-armor/verify-pin', {
        method: 'POST',
        headers: getTabletAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ storeId, pin })
      })
      const data = await response.json()
      if (!response.ok || !data.ok) throw new Error(data.error || t('blindaje_delivery.error_invalid_pin'))
      const now = Date.now()
      const expiresAt = now + PIN_INACTIVITY_TIMEOUT_MS
      const sessionToken = String(data.sessionToken || `${storeId}-${now}`)
      const next: Packer = {
        pin,
        name: data.employee.fullName,
        title: data.employee.jobTitle,
        id: data.employee.id,
        storeId,
        expiresAt,
        sessionToken
      }
      lastActivityAtRef.current = now
      sessionExpiresAtRef.current = expiresAt
      lastStorageSyncAtRef.current = now
      lastServerHeartbeatAtRef.current = now
      packerRef.current = next
      setPacker(next)
      setRemainingMs(PIN_INACTIVITY_TIMEOUT_MS)
      sessionStorage.setItem('blindaje_packer_pin', pin)
      sessionStorage.setItem('blindaje_packer_name', next.name)
      sessionStorage.setItem('blindaje_packer_title', next.title)
      sessionStorage.setItem('blindaje_packer_user_id', String(next.id))
      sessionStorage.setItem('blindaje_packer_store', String(storeId))
      sessionStorage.setItem('blindaje_packer_last_activity_at', String(now))
      sessionStorage.setItem('blindaje_packer_expires_at', String(expiresAt))
      sessionStorage.setItem('blindaje_packer_session_token', sessionToken)

      // Notificar instantáneamente a cualquier otra pestaña o tableta abierta en esta misma tienda para cerrar su sesión
      try {
        localStorage.setItem(
          `blindaje_active_session_${storeId}`,
          JSON.stringify({
            storeId,
            sessionToken,
            employeeName: next.name,
            ts: now
          })
        )
      } catch {}
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          const bc = new BroadcastChannel('blindaje_delivery_session')
          bc.postMessage({
            type: 'SESSION_OPENED',
            storeId,
            sessionToken,
            employeeName: next.name
          })
          bc.close()
        }
      } catch {}
      if (supabase) {
        try {
          const ch = supabase.channel(`blindaje-delivery-session-${storeId}`)
          ch.subscribe(status => {
            if (status === 'SUBSCRIBED') {
              void ch
                .send({
                  type: 'broadcast',
                  event: 'session_opened',
                  payload: {
                    storeId,
                    sessionToken,
                    employeeName: next.name
                  }
                })
                .finally(() => {
                  setTimeout(() => {
                    supabase.removeChannel(ch)
                  }, 1500)
                })
            }
          })
        } catch {}
      }

      setPin('')
      void ensureFullscreen()
    } catch (caught: any) {
      setError(caught.message)
    } finally {
      setBusy(false)
    }
  }

  function handleKeypadDigit(digit: string) {
    setError(null)
    setPin(prev => (prev.length < 4 ? `${prev}${digit}` : prev))
  }

  function handleKeypadBackspace() {
    setError(null)
    setPin(prev => prev.slice(0, -1))
  }

  // Captura de teclado físico para pantalla de PIN sin usar <form> ni <input type="password">
  // (evita al 100% que Chrome/Edge/Safari muestren el popup "¿Quieres guardar/actualizar la contraseña?")
  useEffect(() => {
    if (packer || !storeReady || missingStoreAssignment) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.target instanceof HTMLSelectElement) return
      if (/^\d$/.test(event.key)) {
        event.preventDefault()
        void ensureFullscreen()
        setError(null)
        setPin(prev => (prev.length < 4 ? `${prev}${event.key}` : prev))
      } else if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault()
        setError(null)
        setPin(prev => prev.slice(0, -1))
      } else if (event.key === 'Escape') {
        event.preventDefault()
        setError(null)
        setPin('')
      } else if (event.key === 'Enter' && pin.length === 4 && !busy) {
        event.preventDefault()
        void login()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [packer, storeReady, missingStoreAssignment, pin, busy, ensureFullscreen])

  // Respuesta táctil instantánea (0ms al contacto) para botones fijos (teclado PIN, +/- bolsas, casillas de verificación)
  function bindInstantTouch(action: () => void) {
    return {
      onPointerDown: (e: React.PointerEvent) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return
        lastDirectTouchAtRef.current = Date.now()
        action()
      },
      onClick: () => {
        if (Date.now() - lastDirectTouchAtRef.current < 450) return
        action()
      }
    }
  }

  // Tolerancia de deslizamiento táctil (hasta 28px de movimiento del dedo) para tarjetas y botones dentro de áreas con scroll
  function bindForgivingTap(key: string, action: () => void) {
    return {
      onPointerDown: (e: React.PointerEvent) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return
        pointerStartRef.current = { x: e.clientX, y: e.clientY, key, at: Date.now() }
      },
      onPointerUp: (e: React.PointerEvent) => {
        const start = pointerStartRef.current
        pointerStartRef.current = null
        if (!start || start.key !== key) return
        const dist = Math.hypot(e.clientX - start.x, e.clientY - start.y)
        const elapsed = Date.now() - start.at
        if (dist <= 28 && elapsed <= 650) {
          lastDirectTouchAtRef.current = Date.now()
          action()
        }
      },
      onClick: () => {
        if (Date.now() - lastDirectTouchAtRef.current < 450) return
        action()
      }
    }
  }

  async function savePackingRecord(targetOrder: Order) {
    if (!packer) return
    const targetCollisions = collisionsByGuid.get(targetOrder.guid) || []
    const currentBags = bags[targetOrder.guid] ?? targetOrder.audit?.bags ?? 1
    const currentCateringBoxes = cateringBoxes[targetOrder.guid] ?? targetOrder.audit?.cateringBoxes ?? 0
    if (currentBags + currentCateringBoxes < 1) {
      throw new Error(t('blindaje_delivery.error_need_bag_or_box'))
    }
    const currentReasons = [
      targetOrder.hasDrinks ? 'con bebidas' : '',
      targetOrder.itemCount >= 8 ? '8+ artículos' : '',
      currentBags > 1 ? 'múltiples bolsas' : '',
      currentCateringBoxes > 0 ? `caja catering (${currentCateringBoxes})` : '',
      targetCollisions.length > 0
        ? `nombre repetido/parecido (${targetCollisions.map(c => `${c.order.customer} #${c.order.ticket}`).join(', ')})`
        : ''
    ].filter(Boolean)
    const isHighRisk = currentReasons.length > 0

    const response = await fetch('/api/delivery-armor/audit', {
      method: 'POST',
      headers: getTabletAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        store_id: storeId,
        order_guid: targetOrder.guid,
        ticket_number: targetOrder.ticket,
        platform: targetOrder.platform,
        dining_option_name: targetOrder.diningOption,
        customer_name: targetOrder.customer,
        opened_at: targetOrder.openedAt,
        items_ordered: targetOrder.items.map(i => ({
          id: i.id,
          displayName: i.name,
          quantity: i.quantity,
          price: i.price,
          modifiers: i.modifiers,
          isHighRiskDrink: i.isDrink
        })),
        matchedItems: ['CONTROL:foodComplete', 'CONTROL:drinksComplete', 'CONTROL:bagCountCorrect', 'CONTROL:bagSealed'],
        matchCompleted: true,
        packer_pin: packer.pin,
        session_token: packer.sessionToken,
        quick_checks: {
          ...COMPLETED_CHECKS,
          cateringBoxCount: currentCateringBoxes,
          platformOrderKey: targetOrder.platformOrderKey,
          shortOrderKey: targetOrder.shortOrderKey,
          kdsStatus: targetOrder.kdsStatus,
          kdsSentAt: targetOrder.kdsSentAt,
          kdsReadyAt: targetOrder.kdsReadyAt,
          kdsPrepSeconds: targetOrder.kdsPrepSeconds
        },
        expected_bag_count: currentBags,
        confirmed_bag_count: currentBags,
        catering_box_count: currentCateringBoxes,
        risk_level: isHighRisk ? 'HIGH' : 'NORMAL',
        risk_reasons: currentReasons,
        evidence_policy: 'NONE'
      })
    })
    const data = await response.json()
    if (!response.ok || !data.ok) {
      const errMsg = String(data.error || '')
      if (errMsg.startsWith('SESSION_REPLACED:')) {
        handleSessionReplacedError(errMsg.replace('SESSION_REPLACED:', ''))
        return
      }
      if (errMsg === 'SESSION_EXPIRED') {
        logout(t('blindaje_delivery.pin_session_expired'), true)
        return
      }
      throw new Error(errMsg || t('blindaje_delivery.error_save_packing'))
    }
  }

  async function markReady() {
    if (!order || !packer) return
    if (!recordCashierActivity()) return
    void ensureFullscreen()
    const targetGuid = order.guid
    const confirmedBags = bags[targetGuid] ?? order.audit?.bags ?? 1
    const confirmedCateringBoxes = cateringBoxes[targetGuid] ?? order.audit?.cateringBoxes ?? 0
    if (confirmedBags + confirmedCateringBoxes < 1) {
      setError(t('blindaje_delivery.error_need_bag_or_box'))
      return
    }
    // Invalidar cualquier polling de 4s que haya iniciado antes de este toque
    fetchSeqRef.current += 1
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      await savePackingRecord(order)
      if (!packerRef.current) return
      const optimisticAudit: NonNullable<Order['audit']> = {
        status: 'ready',
        bags: confirmedBags,
        cateringBoxes: confirmedCateringBoxes,
        packedBy: packer.name,
        packedAt: new Date().toISOString()
      }
      stickyAuditsRef.current.set(targetGuid, optimisticAudit)
      persistStickyAudits()
      setShowHistory(false)
      setOrders(prev =>
        prev.map(o => (o.guid === targetGuid ? { ...o, audit: optimisticAudit } : o))
      )
      setEditingPacking(prev => ({ ...prev, [targetGuid]: false }))
      setDriverPresentAck(prev => ({ ...prev, [targetGuid]: false }))
      const cooldownUntil = Date.now() + 2500
      setReleaseCooldownUntil(prev => ({ ...prev, [targetGuid]: cooldownUntil }))
      window.setTimeout(() => {
        setReleaseCooldownUntil(prev => {
          if (!prev[targetGuid] || prev[targetGuid] > Date.now()) return prev
          const next = { ...prev }
          delete next[targetGuid]
          return next
        })
      }, 2600)
      setSuccess(`${t('blindaje_delivery.success_packed')}: ${order.customer} (Check #${order.ticket})`)
      // Regresar a "Selecciona una orden" para que toda selección sea estrictamente manual y evitar equivocaciones
      // (No llamar fetchOrders() aquí porque el estado local y stickyAuditsRef ya se actualizaron de inmediato, evitando ráfagas 429 contra Toast API)
      setSelected(null)
    } catch (caught: any) {
      setError(caught.message)
    } finally {
      setBusy(false)
    }
  }

  async function undoPacking() {
    if (!order || !packer) return
    if (!recordCashierActivity()) return
    void ensureFullscreen()
    const targetGuid = order.guid
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      const response = await fetch('/api/delivery-armor/audit', {
        method: 'PATCH',
        headers: getTabletAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action: 'UNDO_PACKING',
          order_guid: targetGuid,
          store_id: storeId,
          pin: packer.pin,
          session_token: packer.sessionToken
        })
      })
      const data = await response.json()
      if (!response.ok || !data.ok) {
        const errMsg = String(data.error || '')
        if (errMsg.startsWith('SESSION_REPLACED:')) {
          handleSessionReplacedError(errMsg.replace('SESSION_REPLACED:', ''))
          return
        }
        if (errMsg === 'SESSION_EXPIRED') {
          logout(t('blindaje_delivery.pin_session_expired'), true)
          return
        }
        throw new Error(errMsg || t('blindaje_delivery.error_reopen_order'))
      }
      setEditingPacking(prev => ({ ...prev, [targetGuid]: false }))
      setDriverPresentAck(prev => ({ ...prev, [targetGuid]: false }))
      setSuccess(`${t('blindaje_delivery.undo_packing_success')}: ${order.customer} (Check #${order.ticket})`)
      await fetchOrders()
      setSelected(targetGuid)
    } catch (caught: any) {
      setError(caught.message)
    } finally {
      setBusy(false)
    }
  }

  async function reopenOrder() {
    if (!order || !packer) return
    if (!recordCashierActivity()) return
    void ensureFullscreen()
    const targetGuid = order.guid
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      const response = await fetch('/api/delivery-armor/audit', {
        method: 'PATCH',
        headers: getTabletAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action: 'REOPEN_DELIVERED',
          order_guid: targetGuid,
          store_id: storeId,
          pin: packer.pin,
          session_token: packer.sessionToken
        })
      })
      const data = await response.json()
      if (!response.ok || !data.ok) {
        const errMsg = String(data.error || '')
        if (errMsg.startsWith('SESSION_REPLACED:')) {
          handleSessionReplacedError(errMsg.replace('SESSION_REPLACED:', ''))
          return
        }
        if (errMsg === 'SESSION_EXPIRED') {
          logout(t('blindaje_delivery.pin_session_expired'), true)
          return
        }
        throw new Error(errMsg || t('blindaje_delivery.error_reopen_order'))
      }
      const existingSticky = stickyAuditsRef.current.get(targetGuid)
      if (existingSticky) {
        stickyAuditsRef.current.set(targetGuid, { ...existingSticky, status: 'ready' })
        persistStickyAudits()
      }
      setShowHistory(false)
      setDriverPresentAck(prev => ({ ...prev, [targetGuid]: false }))
      setSuccess(`${t('blindaje_delivery.reopen_success')}: ${order.customer} (Check #${order.ticket})`)
      await fetchOrders()
      setSelected(targetGuid)
    } catch (caught: any) {
      setError(caught.message)
    } finally {
      setBusy(false)
    }
  }

  async function release() {
    if (!order || !packer) return
    if (!recordCashierActivity()) return
    void ensureFullscreen()
    if ((releaseCooldownUntil[order.guid] || 0) > Date.now()) {
      return
    }
    const isPackedForRelease =
      order.audit?.status === 'ready' || (order.audit?.status === 'unclaimed' && order.audit?.bags != null)
    if (!isPackedForRelease) {
      setError(t('blindaje_delivery.error_confirm_before_release'))
      return
    }
    if (!driverPresentAck[order.guid]) {
      setError(t('blindaje_delivery.btn_confirm_driver_present_first'))
      return
    }
    if (currentCollisions.length > 0 && !collisionAck[order.guid]) {
      setError(t('blindaje_delivery.error_collision_ack_required'))
      return
    }
    const targetGuid = order.guid
    // Invalidar cualquier polling de 4s que haya iniciado antes de entregar la orden
    fetchSeqRef.current += 1
    setBusy(true)
    setError(null)
    setSuccess(null)
    try {
      const response = await fetch('/api/delivery-armor/audit', {
        method: 'PUT',
        headers: getTabletAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          order_guid: order.guid,
          store_id: storeId,
          handoff_pin: packer.pin,
          session_token: packer.sessionToken,
          courier_name: order.assignedDriverHint || t('blindaje_delivery.verified_driver'),
          courier_verified: true,
          verification_method: 'PLATFORM_ORDER_ID',
          courier_order_reference: `${order.customer} (#${order.ticket} • ${order.platformOrderKey})`,
          live_pickup_confirmed: true
        })
      })
      const data = await response.json()
      if (!response.ok || !data.ok) {
        const errMsg = String(data.error || '')
        if (errMsg.startsWith('SESSION_REPLACED:')) {
          handleSessionReplacedError(errMsg.replace('SESSION_REPLACED:', ''))
          return
        }
        if (errMsg === 'SESSION_EXPIRED') {
          logout(t('blindaje_delivery.pin_session_expired'), true)
          return
        }
        throw new Error(errMsg || t('blindaje_delivery.error_release_order'))
      }
      const releasedAudit: NonNullable<Order['audit']> = {
        status: 'released',
        bags: order.audit?.bags || bagCount,
        packedBy: order.audit?.packedBy || packer.name,
        packedAt: order.audit?.packedAt,
        handedBy: data.audit?.handed_by_ronos_name || packer.name,
        driver: order.assignedDriverHint || t('blindaje_delivery.verified_driver'),
        courierReference: `${order.customer} (#${order.ticket} • ${order.platformOrderKey})`
      }
      stickyAuditsRef.current.set(targetGuid, releasedAudit)
      persistStickyAudits()
      recentActiveOrdersRef.current.delete(targetGuid)
      setShowHistory(false)
      setOrders(prev =>
        prev.map(o => (o.guid === targetGuid ? { ...o, audit: releasedAudit } : o))
      )
      setSuccess(
        `${t('blindaje_delivery.order_of')} ${order.customer} (#${order.ticket}) ${t('blindaje_delivery.success_released')} ${data.audit.handed_by_ronos_name}.`
      )
      setSelected(null)
    } catch (caught: any) {
      setError(caught.message)
    } finally {
      setBusy(false)
    }
  }

  const driverArrivalOrders = useMemo(
    () =>
      orders.map(o => ({
        guid: o.guid,
        ticket: o.ticket,
        platform: o.platform,
        customer: o.customer,
        platformOrderKey: o.platformOrderKey,
        shortOrderKey: o.shortOrderKey,
        kdsStatus: o.kdsStatus,
        isVoided: o.isVoided,
        auditStatus: o.audit?.status,
      })),
    [orders]
  )

  const driverArrivalOverlay = (
    <DriveThruDriverArrivalOverlay
      supabase={supabase}
      storeId={storeId}
      orders={driverArrivalOrders}
      audioCtxRef={audioCtxRef}
      isTabLeader={isArmorTabLeader}
      packerName={packer?.name || null}
      onSelectOrderGuid={guid => {
        setSelected(guid)
        setSearch('')
      }}
    />
  )

  const wakeUpOverlay = (
    <>
      {wakeToast && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[999999] bg-gradient-to-r from-emerald-600 to-teal-700 text-white px-6 py-3.5 rounded-2xl font-black text-sm sm:text-base shadow-2xl flex items-center gap-3 border-2 border-emerald-300 backdrop-blur-md">
          <CheckCircle2 className="w-6 h-6 text-emerald-200 shrink-0" />
          <span>{t('prep.tabletAwakeSuccess')}</span>
        </div>
      )}
      {showWakeUpModal && (
        <div
          onClick={() => void handleWakeUpTablet()}
          className="fixed inset-0 z-[999998] bg-slate-950/92 backdrop-blur-lg flex items-center justify-center p-4 sm:p-8 cursor-pointer select-none"
        >
          <div
            onClick={e => {
              e.stopPropagation()
              void handleWakeUpTablet()
            }}
            className="bg-slate-900 border-2 border-amber-500/70 max-w-3xl w-full rounded-[36px] shadow-[0_0_120px_rgba(245,158,11,0.35)] p-6 sm:p-10 md:p-12 flex flex-col items-center text-center relative overflow-hidden"
          >
            <div className="w-24 h-24 sm:w-28 sm:h-28 rounded-full bg-amber-500/15 border-2 border-amber-400/50 flex items-center justify-center mb-5 sm:mb-6 shadow-[0_0_40px_rgba(245,158,11,0.3)]">
              <Sun className="w-14 h-14 text-amber-400 animate-spin" style={{ animationDuration: '10s' }} />
            </div>

            <h2 className="text-2xl sm:text-3xl md:text-4xl font-black text-white uppercase tracking-tight leading-tight mb-3">
              {t('prep.wakeModalTitle')}
            </h2>
            <p className="text-slate-300 font-medium text-sm sm:text-base md:text-lg mb-6 max-w-xl">
              {t('prep.wakeModalSubtitle')}
            </p>

            <div className="w-full bg-slate-800/80 border border-slate-700 rounded-2xl p-4 sm:p-5 mb-6 sm:mb-8 text-left space-y-2.5">
              <div className="flex items-center gap-3 text-xs sm:text-sm font-bold text-emerald-300">
                <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                <span>{t('prep.wakeModalCheck1')}</span>
              </div>
              <div className="flex items-center gap-3 text-xs sm:text-sm font-bold text-amber-200">
                <Clock className="w-5 h-5 text-amber-400 shrink-0" />
                <span>{t('prep.wakeModalCheck2')}</span>
              </div>
              <div className="flex items-center gap-3 text-xs sm:text-sm font-bold text-sky-200">
                <RefreshCw className="w-5 h-5 text-sky-400 shrink-0" />
                <span>{t('prep.wakeModalCheck3')}</span>
              </div>
            </div>

            <button
              type="button"
              onClick={e => {
                e.stopPropagation()
                void handleWakeUpTablet()
              }}
              disabled={wakingUpTablet}
              className="w-full py-5 sm:py-6 rounded-2xl bg-gradient-to-r from-amber-500 via-orange-500 to-amber-600 hover:from-amber-400 hover:to-orange-500 text-white font-black text-xl sm:text-2xl md:text-3xl uppercase tracking-wider shadow-[0_10px_40px_rgba(245,158,11,0.4)] transition-all active:scale-95 flex items-center justify-center gap-3 cursor-pointer border border-amber-300/50"
            >
              {wakingUpTablet ? (
                <>
                  <Loader2 className="w-7 h-7 animate-spin text-white" />
                  <span>{t('prep.wakingUpTablet')}</span>
                </>
              ) : (
                <>
                  <Sun className="w-8 h-8 animate-spin text-amber-100" style={{ animationDuration: '10s' }} />
                  <span>{t('prep.wakeUpTablet')}</span>
                </>
              )}
            </button>

            <p className="text-[11px] sm:text-xs font-bold text-slate-400 uppercase tracking-widest mt-4">
              {t('prep.wakeModalTapHint')}
            </p>
          </div>
        </div>
      )}
    </>
  )

  if (authLoading || (!storeReady && !missingStoreAssignment)) {
    return (
      <main className="fixed inset-0 z-[100] w-screen h-screen bg-slate-100 flex items-center justify-center p-6">
        <SurpriseLoader fullScreen message={t('blindaje_delivery.loading_station')} />
      </main>
    )
  }

  if (missingStoreAssignment) {
    return (
      <main className="fixed inset-0 z-[100] w-screen h-screen bg-slate-100 flex items-center justify-center p-6">
        <div className="w-full max-w-xl bg-white border border-slate-200 shadow-xl rounded-3xl p-8 text-center">
          <div className="w-16 h-16 rounded-2xl bg-red-50 border border-red-200 text-red-600 flex items-center justify-center mx-auto">
            <Lock className="w-8 h-8" />
          </div>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 mt-4">
            {t('blindaje_delivery.store_unassigned_title')}
          </h1>
          <p className="text-base text-slate-600 font-semibold mt-2">
            {t('blindaje_delivery.store_unassigned_desc')}
          </p>
        </div>
      </main>
    )
  }

  // PANTALLA DE PIN EN FULLSCREEN (AL INICIAR Y AL CERRAR/EXPIRAR SESIÓN)
  if (!packer) {
    return (
      <main
        ref={rootRef}
        onClick={() => void ensureFullscreen()}
        className="fixed inset-0 z-[100] w-screen h-screen overflow-y-auto bg-slate-100 flex flex-col justify-center items-center p-4 sm:p-6 select-none"
      >
        {wakeUpOverlay}
        {driverArrivalOverlay}
        {!isArmorTabLeader && hasDuplicateArmorTab && (
          <div className="w-full max-w-3xl mb-3 rounded-2xl overflow-hidden shadow-md">
            <DuplicateTabBanner
              mode="delivery_armor"
              isLeader={isArmorTabLeader}
              hasDuplicateTab={hasDuplicateArmorTab}
              onTakeOver={takeOverArmorTab}
            />
          </div>
        )}
        <div
          className="w-full max-w-3xl bg-white border border-slate-200 shadow-2xl rounded-[2.5rem] p-6 sm:p-10"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <span className="inline-flex items-center gap-2 text-xs sm:text-sm font-black uppercase tracking-wider text-slate-400">
              {t('blindaje_delivery.tablet_station_header')}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setLanguage(language === 'es' ? 'en' : 'es')}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs sm:text-sm font-black"
              >
                <Globe className="w-4 h-4 text-red-600" />
                <span>{language === 'es' ? 'ES | EN' : 'EN | ES'}</span>
              </button>
              <button
                type="button"
                onClick={() => void ensureFullscreen()}
                title={t('blindaje_delivery.fullscreen_title')}
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs sm:text-sm font-black"
              >
                <Maximize2 className="w-4 h-4" />
                <span>
                  {isFullscreen ? t('blindaje_delivery.fullscreen_active') : t('blindaje_delivery.fullscreen_btn')}
                </span>
              </button>
            </div>
          </div>

          {activeAnnouncement && (
            <div className="mb-4 p-4 rounded-2xl bg-slate-900 text-white text-center text-lg font-black animate-pulse">
              {activeAnnouncement}
            </div>
          )}
          {pendingPhoneNotes.length > 0 && (
            <div className="mb-4 p-4 rounded-2xl border-4 border-amber-500 bg-amber-50 text-amber-950 text-center text-base sm:text-lg font-black flex items-center justify-center gap-2 da-phone-alert-blink">
              <PhoneCall className="w-6 h-6 text-red-600 flex-shrink-0 animate-bounce" />
              <span>
                {pendingPhoneNotes.length} {t('blindaje_delivery.phone_note_pin_alert')}
              </span>
            </div>
          )}

          <ShieldCheck className="w-16 h-16 sm:w-20 sm:h-20 text-red-600 mx-auto" />
          <h1 className="text-4xl sm:text-5xl font-black text-center mt-2">{t('blindaje_delivery.station_title')}</h1>
          <p className="text-center text-base sm:text-lg text-slate-500 font-semibold mt-1">
            {t('blindaje_delivery.pin_subtitle')}
          </p>

          {isStoreLocked ? (
            <div
              title={t('blindaje_delivery.store_locked_tooltip')}
              className="w-full min-h-[4rem] rounded-2xl border-2 border-slate-200 px-5 py-3 mt-6 bg-slate-50 flex items-center justify-between gap-3 select-none"
            >
              <div className="flex items-center gap-3 min-w-0">
                <span className="w-10 h-10 rounded-xl bg-red-50 border border-red-200 text-red-600 flex items-center justify-center flex-shrink-0">
                  <Lock className="w-5 h-5" />
                </span>
                <span className="text-xl sm:text-2xl font-black text-slate-900 truncate">
                  {STORES.find(store => store.id === storeId)?.name || storePolicy.lockedStoreName}
                </span>
              </div>
              <span className="text-xs sm:text-sm font-bold text-slate-500 bg-white border border-slate-200 px-3 py-1 rounded-xl flex-shrink-0">
                {t('blindaje_delivery.store_locked_badge')}
              </span>
            </div>
          ) : (
            <select
              value={storeId}
              onChange={event => {
                void ensureFullscreen()
                const nextStore = Number(event.target.value)
                setStoreId(nextStore)
                try {
                  localStorage.setItem('blindaje_delivery_store_id', String(nextStore))
                } catch {}
              }}
              className="w-full h-16 rounded-2xl border-2 border-slate-200 px-5 text-xl sm:text-2xl font-black mt-6 bg-slate-50 text-slate-900"
            >
              {STORES.map(store => (
                <option key={store.id} value={store.id}>
                  {store.name}
                </option>
              ))}
            </select>
          )}

          {/* Indicador visual de PIN sin <input type="password"> ni <form> para impedir popups de guardado de contraseñas en Chrome/Safari */}
          <div
            role="status"
            aria-live="polite"
            aria-label={t('blindaje_delivery.ronos_pin_placeholder')}
            onClick={() => void ensureFullscreen()}
            className="w-full h-20 sm:h-24 rounded-2xl border-2 border-slate-300 mt-4 bg-white flex items-center justify-center gap-6 sm:gap-8 select-none"
          >
            {[0, 1, 2, 3].map(slot => {
              const filled = slot < pin.length
              return (
                <span
                  key={slot}
                  className={`w-6 h-6 sm:w-7 sm:h-7 rounded-full transition-all duration-100 ${
                    filled
                      ? 'bg-slate-950 scale-110'
                      : 'bg-slate-200 border-2 border-slate-300'
                  }`}
                />
              )
            })}
          </div>

          {/* TECLADO NUMÉRICO TÁCTIL DE GRAN TAMAÑO PARA TABLETA EN FULLSCREEN (DISPARO INSTANTÁNEO 0MS AL CONTACTO) */}
          <div className="grid grid-cols-3 gap-3 mt-4 touch-manipulation">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(digit => (
              <button
                key={digit}
                type="button"
                {...bindInstantTouch(() => handleKeypadDigit(digit))}
                className="h-16 sm:h-20 rounded-2xl bg-slate-100 hover:bg-slate-200 active:bg-slate-300 active:scale-[0.97] text-3xl sm:text-4xl font-black text-slate-900 transition-all touch-manipulation"
              >
                {digit}
              </button>
            ))}
            <button
              type="button"
              {...bindInstantTouch(() => {
                setError(null)
                setPin('')
              })}
              className="h-16 sm:h-20 rounded-2xl bg-slate-200 hover:bg-slate-300 active:scale-[0.97] text-base sm:text-lg font-black text-slate-700 touch-manipulation"
            >
              {t('blindaje_delivery.keypad_clear')}
            </button>
            <button
              key="0"
              type="button"
              {...bindInstantTouch(() => handleKeypadDigit('0'))}
              className="h-16 sm:h-20 rounded-2xl bg-slate-100 hover:bg-slate-200 active:bg-slate-300 active:scale-[0.97] text-3xl sm:text-4xl font-black text-slate-900 transition-all touch-manipulation"
            >
              0
            </button>
            <button
              type="button"
              {...bindInstantTouch(handleKeypadBackspace)}
              className="h-16 sm:h-20 rounded-2xl bg-slate-200 hover:bg-slate-300 active:scale-[0.97] flex items-center justify-center text-slate-700 touch-manipulation"
              title={t('blindaje_delivery.keypad_delete')}
            >
              <Delete className="w-8 h-8" />
            </button>
          </div>

          {error && <p className="text-red-600 text-lg font-black mt-4 text-center">{error}</p>}

          <button
            type="button"
            disabled={busy || pin.length !== 4}
            onClick={() => void login()}
            className="w-full h-20 rounded-2xl bg-red-600 text-white text-2xl sm:text-3xl font-black mt-5 disabled:opacity-30 shadow-lg cursor-pointer"
          >
            {busy ? t('blindaje_delivery.pin_validating') : t('blindaje_delivery.pin_enter')}
          </button>
        </div>
      </main>
    )
  }

  // ESTACIÓN DE EMPAQUE Y ENTREGA EN FULLSCREEN A ANCHO COMPLETO DE TABLETA
  return (
    <main
      ref={rootRef}
      onClick={event => {
        void ensureFullscreen()
        const target = event.target as HTMLElement | null
        if (!target) return
        if (
          target.closest(
            '[data-order-detail="true"], [data-order-card="true"], button, input, select, textarea, a, label'
          )
        ) {
          return
        }
        if (selected) {
          setSelected(null)
          setError(null)
        }
      }}
      className="fixed inset-0 z-[100] w-screen h-screen overflow-y-auto bg-slate-100 text-slate-950 pb-8"
    >
      {wakeUpOverlay}
      {driverArrivalOverlay}
      <DuplicateTabBanner
        mode="delivery_armor"
        isLeader={isArmorTabLeader}
        hasDuplicateTab={hasDuplicateArmorTab}
        onTakeOver={takeOverArmorTab}
      />
      <header className="sticky top-0 z-30 bg-white border-b px-5 py-3.5 shadow-sm">
        <div className="w-full flex justify-between items-center gap-3">
          <div className="flex items-center gap-3">
            <ShieldCheck className="w-10 h-10 text-red-600 flex-shrink-0" />
            <div>
              <h1 className="text-2xl sm:text-3xl font-black leading-none">{t('blindaje_delivery.station_title')}</h1>
              <p className="text-sm sm:text-base font-bold text-slate-500 mt-0.5">
                {STORES.find(store => store.id === storeId)?.name}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setLanguage(language === 'es' ? 'en' : 'es')}
              className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-sm font-black"
            >
              <Globe className="w-5 h-5 text-red-600" />
              <span>{language === 'es' ? 'ES | EN' : 'EN | ES'}</span>
            </button>
            <button
              type="button"
              onClick={() => void ensureFullscreen()}
              title={t('blindaje_delivery.fullscreen_title')}
              className="p-3 rounded-xl bg-slate-100 text-slate-700"
            >
              <Maximize2 className="w-6 h-6" />
            </button>
            <button
              type="button"
              onClick={fetchOrders}
              title={t('blindaje_delivery.refresh_btn')}
              className="p-3 rounded-xl bg-slate-100"
            >
              <RefreshCw className={`w-6 h-6 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <div className="flex items-center gap-2 pl-1">
              <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-slate-900 antialiased">
                <User className="w-5 h-5 text-emerald-600 stroke-[2.25] flex-shrink-0" />
                <span className="text-sm sm:text-base font-bold tracking-tight text-slate-900">{packer.name}</span>
                <span className="px-2 py-0.5 rounded-md bg-white border border-emerald-200 text-emerald-800 font-mono text-xs sm:text-sm font-bold tabular-nums">
                  {formatRemainingMs(remainingMs)}
                </span>
              </div>
              <button
                type="button"
                onClick={() => logout()}
                title={t('blindaje_delivery.logout_pin_title')}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 active:bg-red-800 border border-red-700 text-white text-sm sm:text-base font-bold tracking-normal shadow-sm transition-colors antialiased"
              >
                <LogOut className="w-5 h-5 stroke-[2.25] flex-shrink-0" />
                <span>{t('blindaje_delivery.switch_cashier_btn')}</span>
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* DISEÑO ADAPTATIVO FULLSCREEN: VERTICAL (APILADO) Y HORIZONTAL (ÓRDENES A LA IZQUIERDA + DETALLE A LA DERECHA) */}
      <div className="w-full px-4 sm:px-6 py-4 space-y-4">
        {activeAnnouncement && (
          <div className="p-4 rounded-2xl bg-slate-900 text-white text-lg sm:text-xl font-black flex items-center justify-between gap-3 shadow-md">
            <span>{activeAnnouncement}</span>
          </div>
        )}

        {pendingPhoneNotes.length > 0 && (
          <div className="rounded-3xl border-4 border-amber-500 bg-amber-50 p-4 sm:p-5 shadow-lg space-y-3 da-phone-alert-blink">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-3 text-red-700">
                <BellRing className="w-8 h-8 flex-shrink-0 animate-bounce" />
                <span className="text-xl sm:text-2xl font-black uppercase tracking-tight">
                  {t('blindaje_delivery.phone_note_banner_title')} ({pendingPhoneNotes.length})
                </span>
              </div>
              <button
                type="button"
                onClick={() => void playPhoneNoteAlertChime()}
                className="px-3.5 py-2 rounded-xl bg-amber-200 hover:bg-amber-300 text-amber-950 text-sm font-black flex items-center gap-1.5"
              >
                <Volume2 className="w-5 h-5" />
                <span>🔊</span>
              </button>
            </div>
            <div className="space-y-3">
              {pendingPhoneNotes.map(note => {
                const matchedOrder =
                  (note.toastOrderGuid ? orders.find(o => o.guid === note.toastOrderGuid) : null) ||
                  orders.find(o => doesUnmatchedPhoneNoteMatchOrder(note, o)) ||
                  null
                const summaryText = language === 'en' && note.noteSummaryEn ? note.noteSummaryEn : note.noteSummaryEs
                return (
                  <div
                    key={note.id}
                    className="p-4 sm:p-5 rounded-2xl bg-white/95 border-2 border-amber-400 flex flex-wrap items-center justify-between gap-4"
                  >
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="px-3 py-1 rounded-xl bg-slate-900 text-white text-sm sm:text-base font-black">
                          {label(note.platform)}
                        </span>
                        <strong className="text-xl sm:text-2xl font-black text-slate-950">
                          {matchedOrder?.customer || note.orderCustomerName || note.callerName}
                        </strong>
                        {(matchedOrder?.ticket || note.shortOrderKey || note.toastDisplayNumber) && (
                          <span className="px-3 py-1 rounded-xl bg-amber-100 border-2 border-amber-400 text-amber-950 text-base sm:text-lg font-mono font-black">
                            {matchedOrder
                              ? `Check #${matchedOrder.ticket}`
                              : note.shortOrderKey || `#${note.toastDisplayNumber}`}
                          </span>
                        )}
                        {!matchedOrder && (
                          <span className="px-3 py-1 rounded-xl bg-red-100 text-red-700 text-sm sm:text-base font-black">
                            {t('blindaje_delivery.phone_note_unmatched_tag')}
                          </span>
                        )}
                      </div>
                      <p className="text-2xl sm:text-3xl font-black text-red-700 leading-snug">{summaryText}</p>
                      {(note.requestedCondiments.length > 0 || note.itemModifications.length > 0) && (
                        <div className="flex flex-wrap gap-2 pt-0.5">
                          {note.requestedCondiments.map((c, idx) => (
                            <span
                              key={`banner-cond-${idx}`}
                              className="px-3.5 py-1.5 rounded-xl bg-amber-100 border-2 border-amber-400 text-amber-950 text-base sm:text-lg font-black"
                            >
                              + {c}
                            </span>
                          ))}
                          {note.itemModifications.map((m, idx) => (
                            <span
                              key={`banner-mod-${idx}`}
                              className="px-3.5 py-1.5 rounded-xl bg-red-100 border-2 border-red-400 text-red-950 text-base sm:text-lg font-black"
                            >
                              ✏️ {m}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {matchedOrder ? (
                        <button
                          type="button"
                          onClick={() => {
                            recordCashierActivity()
                            setSelected(matchedOrder.guid)
                          }}
                          className="px-5 py-3.5 rounded-2xl bg-amber-600 hover:bg-amber-700 text-white text-base sm:text-lg font-black shadow-md touch-manipulation"
                        >
                          {t('blindaje_delivery.phone_note_open_order_btn')} →
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={applyingPhoneNoteId === note.id}
                          onClick={() => void handleApplyPhoneNote(note, null)}
                          className="px-5 py-3.5 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white text-base sm:text-lg font-black disabled:opacity-40 shadow-md touch-manipulation"
                        >
                          {applyingPhoneNoteId === note.id && phoneNoteBusyAction === 'apply'
                            ? t('blindaje_delivery.phone_note_applying_btn')
                            : `✓ ${t('blindaje_delivery.phone_note_apply_btn')}`}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={applyingPhoneNoteId === note.id}
                        onClick={() => void handleDismissPhoneNote(note, matchedOrder)}
                        className="px-4 py-3.5 rounded-2xl bg-white hover:bg-red-50 text-red-700 border-2 border-red-300 text-sm sm:text-base font-black disabled:opacity-40 shadow-xs touch-manipulation"
                      >
                        {applyingPhoneNoteId === note.id && phoneNoteBusyAction === 'dismiss'
                          ? t('blindaje_delivery.phone_note_dismissing_btn')
                          : `✕ ${t('blindaje_delivery.phone_note_order_left_or_cancelled_btn')}`}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {error && (
          <div className="p-4 rounded-2xl bg-red-50 border border-red-200 text-red-700 text-lg font-bold flex gap-3 items-center">
            <AlertTriangle className="w-6 h-6 flex-shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {success && (
          <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-lg font-bold flex gap-3 items-center">
            <CheckCircle2 className="w-6 h-6 flex-shrink-0" />
            <span>{success}</span>
          </div>
        )}

        <div className="space-y-4 landscape:space-y-0 lg:space-y-0 landscape:grid landscape:grid-cols-[370px_1fr] lg:grid lg:grid-cols-[410px_1fr] landscape:gap-4 lg:gap-5 landscape:items-start lg:items-start">
          {/* COLUMNA IZQUIERDA EN HORIZONTAL / SUPERIOR EN VERTICAL: TODAS LAS ÓRDENES */}
          <section className="bg-white border rounded-3xl p-4 sm:p-5 shadow-sm space-y-3.5 landscape:sticky landscape:top-[76px] lg:sticky lg:top-[76px]">
            <div className="relative">
              <Search className="w-6 h-6 absolute left-4 top-4 text-slate-400" />
              <input
                value={search}
                onChange={event => setSearch(event.target.value)}
                placeholder={t('blindaje_delivery.tablet_search_placeholder')}
                className="w-full h-14 rounded-2xl bg-slate-100 pl-12 pr-4 text-base sm:text-lg font-black placeholder:normal-case"
              />
            </div>

            {/* LEYENDA Y CONTADORES POR ESTATUS CON COLORES */}
            <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs font-black">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-amber-100 text-amber-950 border border-amber-400">
                  <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
                  {t('blindaje_delivery.stage_prep')}:{' '}
                  {activeQueueOrders.filter(o => getOrderStageInfo(o, t).stage === 'PREPARACION').length}
                </span>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-blue-100 text-blue-900 border border-blue-400">
                  <span className="w-2 h-2 rounded-full bg-blue-600 animate-pulse" />
                  {t('blindaje_delivery.stage_packing')}:{' '}
                  {activeQueueOrders.filter(o => getOrderStageInfo(o, t).stage === 'EMPACANDO').length}
                </span>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-emerald-100 text-emerald-900 border border-emerald-400">
                  <span className="w-2 h-2 rounded-full bg-emerald-600" />
                  {t('blindaje_delivery.stage_ready')}:{' '}
                  {activeQueueOrders.filter(o => getOrderStageInfo(o, t).stage === 'LISTA').length}
                </span>
                {orders.some(o => getOrderStageInfo(o, t).stage === 'NO_RECOGIDA') && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-orange-100 text-orange-950 border border-orange-400">
                    <span className="w-2 h-2 rounded-full bg-orange-600" />
                    {t('blindaje_delivery.stage_unclaimed')}:{' '}
                    {orders.filter(o => getOrderStageInfo(o, t).stage === 'NO_RECOGIDA').length}
                  </span>
                )}
                {scheduledOrders.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowScheduled(prev => !prev)
                      setShowHistory(false)
                    }}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-black transition-colors cursor-pointer ${
                      showScheduled
                        ? 'bg-purple-600 text-white border-purple-700 shadow-sm'
                        : 'bg-purple-100 text-purple-950 border-purple-400 hover:bg-purple-200'
                    }`}
                  >
                    <Calendar className="w-3.5 h-3.5" />
                    <span>
                      {t('blindaje_delivery.scheduled_pill_label')}: {scheduledOrders.length}
                    </span>
                  </button>
                )}
              </div>

              {(() => {
                const liveActiveCount = orders.filter(o => isOrderCurrentlyActive(o, dismissedVoided)).length
                const pastOrdersCount = Math.max(0, orders.length - liveActiveCount - scheduledOrders.length)
                if (pastOrdersCount <= 0 && !showHistory) return null
                return (
                  <button
                    type="button"
                    onClick={() => {
                      setShowHistory(prev => !prev)
                      setShowScheduled(false)
                    }}
                    className={`px-2.5 py-1.5 rounded-xl border text-xs font-black transition-colors ${
                      showHistory
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-slate-100 text-slate-600 border-slate-300 hover:bg-slate-200'
                    }`}
                  >
                    {showHistory
                      ? t('blindaje_delivery.hide_past_orders')
                      : `${t('blindaje_delivery.show_past_orders')} (${pastOrdersCount})`}
                  </button>
                )
              })()}
            </div>
            {showScheduled && (
              <div className="px-3 py-2 rounded-xl bg-purple-100 border border-purple-300 text-purple-950 text-xs font-black flex items-center gap-2">
                <Calendar className="w-4 h-4 text-purple-700 shrink-0" />
                <span>{t('blindaje_delivery.scheduled_empty_hint')}</span>
              </div>
            )}

            <div className="flex gap-3 overflow-x-auto pb-1 landscape:flex-col landscape:overflow-x-hidden landscape:overflow-y-auto landscape:max-h-[calc(100vh-250px)] lg:flex-col lg:overflow-x-hidden lg:overflow-y-auto lg:max-h-[calc(100vh-250px)]">
              {visible.map(value => {
                const stageInfo = getOrderStageInfo(value, t)
                const isSelected = selected === value.guid
                const cardCollisions = collisionsByGuid.get(value.guid) || []
                const hasCollision = cardCollisions.length > 0
                const cardPhoneNotes = phoneNotesByGuid.get(value.guid) || []
                const cardPendingPhoneNotes = cardPhoneNotes.filter(
                  n => n.status === 'pending' || n.status === 'acknowledged'
                )
                const cardAppliedPhoneNotes = cardPhoneNotes.filter(n => n.status === 'applied')
                const hasPendingPhoneNote = cardPendingPhoneNotes.length > 0
                const isSealedWithPhoneNote = hasPendingPhoneNote && value.audit?.status === 'ready'
                return (
                  <button
                    key={value.guid}
                    type="button"
                    data-order-card="true"
                    {...bindForgivingTap(`card:${value.guid}`, () => {
                      setSelected(prev => (prev === value.guid ? null : value.guid))
                      setError(null)
                      setSuccess(null)
                    })}
                    className={`min-w-[245px] sm:min-w-[275px] landscape:min-w-0 landscape:w-full lg:min-w-0 lg:w-full p-4 rounded-2xl border-2 text-left flex-shrink-0 transition-all active:scale-[0.98] touch-manipulation ${
                      isSelected ? stageInfo.cardSelectedClass : stageInfo.cardClass
                    } ${hasCollision ? 'ring-4 ring-red-600/80 border-red-600' : ''} ${
                      hasPendingPhoneNote ? 'da-phone-alert-blink border-amber-600' : ''
                    }`}
                  >
                    <div className="flex justify-between items-center gap-2">
                      <span className="text-sm font-extrabold text-slate-700">{label(value.platform)}</span>
                      <span
                        className={`inline-flex items-center gap-1.5 text-xs font-black px-2.5 py-1 rounded-lg ${stageInfo.badgeClass}`}
                      >
                        <span className={`w-2 h-2 rounded-full ${stageInfo.dotClass}`} />
                        {stageInfo.label}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between gap-2 mt-1.5">
                      <strong className="text-2xl font-black truncate text-slate-950">
                        {value.customer}
                      </strong>
                      <span className="text-lg sm:text-xl font-black font-mono text-slate-950 bg-white/90 border border-slate-300 px-2.5 py-0.5 rounded-xl shrink-0 shadow-2xs">
                        Check #{value.ticket}
                      </span>
                    </div>
                    <small className="text-slate-700 text-sm font-bold block mt-1 truncate">
                      Ticket #{value.ticket} • {t('blindaje_delivery.key_label')}: {value.platformOrderKey}
                      {value.hasDrinks ? ` • ${t('blindaje_delivery.with_drinks_badge')}` : ''}
                    </small>
                    {value.isScheduledFuture && value.audit?.status !== 'ready' && value.audit?.status !== 'released' && (
                      <div className="mt-2 px-3 py-1.5 rounded-xl bg-purple-600 text-white text-xs sm:text-sm font-black flex items-center gap-1.5">
                        <Calendar className="w-4 h-4 flex-shrink-0" />
                        <span>
                          {t('blindaje_delivery.scheduled_card_for_time', {
                            time: formatScheduledTimeLA(value.scheduledFor || value.openedAt)
                          })}{' '}
                          • {t('blindaje_delivery.scheduled_card_not_in_kitchen')}
                        </span>
                      </div>
                    )}
                    {(() => {
                      const cardBulkPolicy = evaluateBulkPrepTimePolicy(
                        (value.items || []).map(it => ({ name: it.name, qty: it.quantity })),
                        'DELIVERY'
                      )
                      if (!cardBulkPolicy.requiresBulkSizeAlarm || value.audit?.status === 'released') return null
                      return (
                        <div className="mt-2 px-3 py-1.5 rounded-xl bg-purple-700 border-2 border-purple-900 text-white text-xs sm:text-sm font-black flex items-center gap-1.5 animate-pulse shadow-sm">
                          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                          <span className="truncate">
                            {cardBulkPolicy.bulkOllasQty >= 2
                              ? t('blindaje_delivery.bulk_olla_card_40min', {
                                  qty: cardBulkPolicy.bulkOllasQty,
                                  oz: cardBulkPolicy.bulkOllasTotalOz
                                })
                              : t('blindaje_delivery.bulk_olla_card_single')}
                          </span>
                        </div>
                      )
                    })()}
                    {value.audit?.packedBy && value.audit?.status !== 'released' && (
                      <small className="text-emerald-800 text-xs font-black block mt-1 truncate">
                        ✓ {t('blindaje_delivery.packed_by_staff')} {value.audit.packedBy} •{' '}
                        {formatContainersSummary(value.audit.bags ?? 1, value.audit.cateringBoxes ?? 0, t)}
                      </small>
                    )}
                    {hasPendingPhoneNote && (
                      <div className="mt-2.5 px-3.5 py-3 rounded-2xl bg-amber-600 text-white space-y-1.5 shadow-md">
                        <div className="flex items-center gap-2 text-xs sm:text-sm font-black">
                          <PhoneCall className="w-5 h-5 flex-shrink-0 animate-bounce" />
                          <span className="uppercase leading-tight">
                            {isSealedWithPhoneNote
                              ? t('blindaje_delivery.phone_note_reopen_bag_badge')
                              : t('blindaje_delivery.phone_note_card_badge')}
                          </span>
                        </div>
                        <div className="text-base sm:text-lg font-black text-white leading-snug">
                          {cardPendingPhoneNotes
                            .map(n => (language === 'en' && n.noteSummaryEn ? n.noteSummaryEn : n.noteSummaryEs))
                            .join(' • ')}
                        </div>
                      </div>
                    )}
                    {!hasPendingPhoneNote && cardAppliedPhoneNotes.length > 0 && (
                      <div className="mt-2.5 px-3 py-2 rounded-2xl bg-emerald-100 border-2 border-emerald-400 text-emerald-950 space-y-1">
                        <div className="flex items-center gap-1.5 text-xs sm:text-sm font-black text-emerald-900">
                          <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
                          <span className="truncate">{t('blindaje_delivery.phone_note_applied_badge')}</span>
                        </div>
                        <div className="text-sm sm:text-base font-black text-emerald-950 leading-snug">
                          {cardAppliedPhoneNotes
                            .map(n => (language === 'en' && n.noteSummaryEn ? n.noteSummaryEn : n.noteSummaryEs))
                            .join(' • ')}
                        </div>
                      </div>
                    )}
                    {hasCollision && (
                      <div className="mt-2 px-2.5 py-1.5 rounded-xl bg-red-600 text-white text-xs font-black flex items-center gap-1.5 animate-pulse">
                        <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                        <span className="truncate">
                          {t('blindaje_delivery.card_collision_warning')} (
                          {cardCollisions.map(c => `${c.order.customer} #${c.order.ticket}`).join(', ')})
                        </span>
                      </div>
                    )}
                  </button>
                )
              })}
              {loading && visible.length === 0 && (
                <div className="w-full py-2">
                  <SurpriseLoader size="sm" message={t('blindaje_delivery.loading_records')} />
                </div>
              )}
              {!loading && visible.length === 0 && (
                <p className="text-center text-slate-500 py-4 text-base font-semibold w-full">
                  {t('blindaje_delivery.no_active_orders')}
                </p>
              )}
            </div>
          </section>

          {/* COLUMNA DERECHA EN HORIZONTAL / INFERIOR EN VERTICAL: PANEL DE ACCIÓN DE LA ORDEN */}
          <div className="min-w-0">
            {!order ? (
              <div className="h-96 bg-white rounded-3xl border grid place-items-center text-center p-8">
                <div>
                  <ShoppingBag className="w-20 h-20 mx-auto text-slate-300" />
                  <h2 className="text-3xl font-black mt-3">{t('blindaje_delivery.select_order_prompt')}</h2>
                </div>
              </div>
            ) : (
              <div data-order-detail="true" className="space-y-4">
                {/* ALERTA PARPADEANTE DE NOTA TELEFÓNICA DE CLIENTE (CONDIMENTOS GRATIS / MODIFICACIÓN SIN COSTO) */}
                {selectedPendingPhoneNotes.length > 0 && (
                  <section className="rounded-3xl border-4 border-amber-500 bg-amber-50 overflow-hidden shadow-xl da-phone-alert-blink">
                    <div className="bg-gradient-to-r from-amber-600 to-red-600 text-white px-5 py-4 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3.5">
                        <PhoneCall className="w-9 h-9 flex-shrink-0 animate-bounce" />
                        <div>
                          <h2 className="text-2xl sm:text-3xl font-black uppercase tracking-tight leading-tight">
                            {t('blindaje_delivery.phone_note_detail_title')}
                          </h2>
                          <p className="text-amber-100 text-base sm:text-lg font-extrabold mt-0.5">
                            {label(order.platform)} • {order.customer} • Check #{order.ticket}
                          </p>
                        </div>
                      </div>
                    </div>
                    <div className="p-5 sm:p-6 space-y-4">
                      {order.audit?.status === 'ready' && (
                        <div className="p-4 rounded-2xl bg-red-600 text-white text-base sm:text-lg font-black flex items-center gap-3">
                          <AlertTriangle className="w-7 h-7 flex-shrink-0" />
                          <span>{t('blindaje_delivery.phone_note_detail_reopen_warn')}</span>
                        </div>
                      )}
                      {selectedPendingPhoneNotes.map(note => {
                        const summaryText = language === 'en' && note.noteSummaryEn ? note.noteSummaryEn : note.noteSummaryEs
                        return (
                          <div key={note.id} className="p-5 rounded-2xl bg-white border-2 border-amber-400 space-y-4 shadow-sm">
                            <p className="text-2xl sm:text-3xl lg:text-4xl font-black text-red-700 leading-snug">{summaryText}</p>
                            {note.requestedCondiments.length > 0 && (
                              <div>
                                <div className="text-sm sm:text-base font-black uppercase tracking-wider text-amber-900 mb-2">
                                  {t('blindaje_delivery.phone_note_condiments_label')}
                                </div>
                                <div className="flex flex-wrap gap-2.5">
                                  {note.requestedCondiments.map((c, idx) => (
                                    <span
                                      key={idx}
                                      className="px-4 py-2 rounded-2xl bg-amber-100 border-2 border-amber-500 text-amber-950 text-xl sm:text-2xl font-black shadow-2xs"
                                    >
                                      + {c}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}
                            {(() => {
                              const effectiveMods =
                                note.itemModifications.length > 0
                                  ? note.itemModifications
                                  : note.requestType === 'item_modification' && (note.noteSummaryEs || note.noteSummaryEn)
                                    ? [note.noteSummaryEs || note.noteSummaryEn || '']
                                    : []
                              if (effectiveMods.length === 0) return null
                              return (
                                <div>
                                  <div className="text-sm sm:text-base font-black uppercase tracking-wider text-red-800 mb-2">
                                    {t('blindaje_delivery.phone_note_modifications_label')}
                                  </div>
                                  <div className="flex flex-wrap gap-2.5">
                                    {effectiveMods.map((m, idx) => (
                                      <span
                                        key={idx}
                                        className="px-4 py-2 rounded-2xl bg-red-100 border-2 border-red-500 text-red-950 text-xl sm:text-2xl font-black shadow-2xs"
                                      >
                                        ✏️ {m}
                                      </span>
                                    ))}
                                  </div>
                                </div>
                              )
                            })()}
                            {order.items.length > 0 && (
                              <div className="pt-3 border-t border-slate-200">
                                <div className="text-sm sm:text-base font-black uppercase tracking-wider text-slate-500 mb-2">
                                  {t('blindaje_delivery.phone_note_order_items_label')}
                                </div>
                                <ul className="space-y-1.5 text-base sm:text-lg font-bold text-slate-800">
                                  {order.items.map(it => (
                                    <li key={it.id} className="flex flex-wrap items-baseline gap-2">
                                      <span className="px-2 py-0.5 rounded-lg bg-slate-200 text-slate-950 font-black text-sm sm:text-base">
                                        {it.quantity}×
                                      </span>
                                      <span>{it.name}</span>
                                      {it.modifiers.length > 0 && (
                                        <span className="text-sm sm:text-base font-semibold text-slate-500">
                                          ({it.modifiers.join(', ')})
                                        </span>
                                      )}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                              <button
                                type="button"
                                disabled={applyingPhoneNoteId === note.id}
                                onClick={() => void handleApplyPhoneNote(note, order)}
                                className="sm:col-span-2 w-full h-16 sm:h-20 px-4 rounded-2xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] text-white text-lg sm:text-2xl font-black disabled:opacity-40 shadow-md transition-transform touch-manipulation"
                              >
                                {applyingPhoneNoteId === note.id && phoneNoteBusyAction === 'apply'
                                  ? t('blindaje_delivery.phone_note_applying_btn')
                                  : `✓ ${t('blindaje_delivery.phone_note_apply_btn')} (${packer.name.split(' ')[0]})`}
                              </button>
                              <button
                                type="button"
                                disabled={applyingPhoneNoteId === note.id}
                                onClick={() => void handleDismissPhoneNote(note, order)}
                                className="sm:col-span-1 w-full h-16 sm:h-20 px-3 rounded-2xl bg-white hover:bg-red-50 active:scale-[0.98] text-red-700 border-2 border-red-300 text-base sm:text-lg font-black disabled:opacity-40 shadow-xs transition-transform touch-manipulation"
                              >
                                {applyingPhoneNoteId === note.id && phoneNoteBusyAction === 'dismiss'
                                  ? t('blindaje_delivery.phone_note_dismissing_btn')
                                  : `✕ ${t('blindaje_delivery.phone_note_order_left_or_cancelled_btn')}`}
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )}

                {/* ALERTA DE ALTO ÉNFASIS SI HAY COLISIÓN DE NOMBRE DUPLICADO O MUY PARECIDO DESDE KDS */}
                {currentCollisions.length > 0 && (
                  <section className="rounded-3xl border-4 border-red-600 bg-red-50 overflow-hidden shadow-lg">
                    <div className="bg-red-600 text-white px-5 py-4 flex items-center gap-3">
                      <AlertTriangle className="w-9 h-9 flex-shrink-0 animate-bounce" />
                      <div>
                        <h2 className="text-xl sm:text-2xl font-black uppercase tracking-tight leading-tight">
                          {t('blindaje_delivery.collision_banner_title')}
                        </h2>
                        <p className="text-sm sm:text-base font-bold text-red-100 mt-0.5">
                          {t('blindaje_delivery.collision_banner_desc')}
                        </p>
                      </div>
                    </div>

                    <div className="p-4 sm:p-5 grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="p-4 rounded-2xl bg-white border-2 border-slate-900">
                        <span className="inline-block text-xs font-black uppercase px-2.5 py-0.5 rounded-md bg-slate-900 text-white">
                          {t('blindaje_delivery.this_selected_order')}
                        </span>
                        <p className="text-2xl sm:text-3xl font-black text-slate-950 mt-1.5">{order.customer}</p>
                        <p className="text-base font-extrabold text-slate-700 mt-1">
                          Check #{order.ticket} • {label(order.platform)} • {t('blindaje_delivery.key_label')}:{' '}
                          {order.platformOrderKey}
                        </p>
                      </div>

                      {currentCollisions.map(match => {
                        const otherStage = getOrderStageInfo(match.order, t)
                        return (
                          <div key={match.order.guid} className="p-4 rounded-2xl bg-red-100/90 border-2 border-red-500">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="inline-block text-xs font-black uppercase px-2.5 py-0.5 rounded-md bg-red-700 text-white">
                                {t('blindaje_delivery.do_not_confuse_with')} ({match.reasonLabel})
                              </span>
                              <span className={`text-xs font-black px-2 py-0.5 rounded-md ${otherStage.badgeClass}`}>
                                {otherStage.label}
                              </span>
                            </div>
                            <p className="text-2xl sm:text-3xl font-black text-red-950 mt-1.5">{match.order.customer}</p>
                            <p className="text-base font-extrabold text-red-900 mt-1">
                              Check #{match.order.ticket} • {label(match.order.platform)} •{' '}
                              {t('blindaje_delivery.key_label')}: {match.order.platformOrderKey}
                            </p>
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )}

                {/* 2. CABEZAL CON NOMBRE + APELLIDO/INICIAL, ESTATUS POR COLOR, TIEMPO KDS Y RESUMEN RÁPIDO COMPACTO */}
                <section className="bg-white border rounded-3xl p-6 sm:p-7 shadow-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-3">
                      <p className="text-xl sm:text-2xl font-black text-red-600">{label(order.platform)}</p>
                      {(() => {
                        const currentStage = getOrderStageInfo(order, t)
                        return (
                          <span
                            className={`inline-flex items-center gap-2 text-sm sm:text-base font-black px-3.5 py-1.5 rounded-xl ${currentStage.badgeClass}`}
                          >
                            <span className={`w-2.5 h-2.5 rounded-full ${currentStage.dotClass}`} />
                            {currentStage.label}
                          </span>
                        )
                      })()}
                      {order.assignedDriverHint && (
                        <span className="inline-flex items-center gap-1.5 text-sm sm:text-base font-black px-3.5 py-1.5 rounded-xl bg-slate-100 text-slate-800 border border-slate-300">
                          <Truck className="w-4 h-4 text-slate-600" />
                          {t('blindaje_delivery.assigned_driver_label')}: {order.assignedDriverHint}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-2 text-sm sm:text-base font-bold text-slate-700 bg-slate-100 px-4 py-1.5 rounded-xl">
                        <Clock className="w-4 h-4" />
                        {order.kdsStatus === 'IN_KITCHEN'
                          ? t('blindaje_delivery.in_kds_kitchen')
                          : `${t('blindaje_delivery.kds_prep_time')}: ${formatDuration(order.kdsPrepSeconds)}`}
                      </span>
                      <button
                        type="button"
                        onClick={() => enqueueOrderAnnouncement(order, true)}
                        title={t('blindaje_delivery.repeat_voice_title')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-sm font-black"
                      >
                        <Volume2 className="w-4 h-4" />
                        <span>
                          {t('blindaje_delivery.announce_btn')} #{order.ticket}
                        </span>
                      </button>
                    </div>
                  </div>

                  <div className="mt-4 flex flex-wrap items-baseline justify-between gap-4">
                    <div>
                      <span className="text-sm font-black uppercase tracking-wider text-slate-400 block">
                        {t('blindaje_delivery.customer_full_name_label')}
                      </span>
                      <h2 className="text-5xl sm:text-6xl font-black tracking-tight mt-0.5 text-slate-950">
                        {order.customer}
                      </h2>
                    </div>
                    <div className="text-right">
                      <span className="text-3xl sm:text-4xl font-black font-mono text-slate-900 block">
                        Check #{order.ticket}
                      </span>
                      <span className="text-lg sm:text-xl text-slate-600 font-black font-mono block mt-0.5">
                        {t('blindaje_delivery.key_label')}: {order.platformOrderKey}
                      </span>
                    </div>
                  </div>

                  {order.isVoided && (
                    <div className="mt-4 p-4 rounded-2xl bg-red-600 text-white border-2 border-red-800 space-y-2 animate-pulse">
                      <strong className="block text-lg sm:text-xl font-black">
                        {order.audit?.status === 'ready'
                          ? t('blindaje_delivery.voided_packed_banner_title')
                          : t('blindaje_delivery.order_voided_alert')}
                      </strong>
                      {order.audit?.status === 'ready' && (
                        <>
                          <p className="text-sm sm:text-base font-bold text-red-100">
                            {t('blindaje_delivery.voided_packed_banner_desc')}
                          </p>
                          <button
                            type="button"
                            onClick={() =>
                              setDismissedVoided(prev => ({ ...prev, [order.guid]: true }))
                            }
                            className="px-4 py-2 rounded-xl bg-white text-red-700 text-sm font-black"
                          >
                            {t('blindaje_delivery.voided_ack_remove_bag_btn')}
                          </button>
                        </>
                      )}
                    </div>
                  )}

                  {getOrderStageInfo(order, t).stage === 'NO_RECOGIDA' && (
                    <div className="mt-4 p-4 rounded-2xl bg-orange-50 border-2 border-orange-500 text-orange-950 text-base sm:text-lg font-black">
                      {t('blindaje_delivery.unclaimed_2h_alert')}
                    </div>
                  )}

                  {order.isScheduledFuture && order.audit?.status !== 'ready' && order.audit?.status !== 'released' && (
                    <div className="mt-4 p-4 sm:p-5 rounded-2xl bg-purple-600 text-white border-2 border-purple-800 space-y-1.5 shadow-md">
                      <strong className="block text-xl sm:text-2xl font-black">
                        {t('blindaje_delivery.scheduled_banner_title', {
                          time: formatScheduledTimeLA(order.scheduledFor || order.openedAt)
                        })}
                      </strong>
                      <p className="text-sm sm:text-base font-bold text-purple-100">
                        {t('blindaje_delivery.scheduled_banner_desc')}
                      </p>
                    </div>
                  )}

                  {(() => {
                    const detailSummary = summarizeDeliveryOrderContents(order.items)
                    if (detailSummary.totalUnits === 0) {
                      return order.hasDrinks ? (
                        <div className="mt-4 inline-block px-4 py-2 rounded-xl bg-slate-100 border-2 border-slate-300 text-slate-900 text-base font-black">
                          {t('blindaje_delivery.with_drinks_badge')}
                        </div>
                      ) : null
                    }
                    return (
                      <div className="mt-4 rounded-2xl bg-slate-50 border border-slate-200 px-4 py-3 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-black uppercase tracking-wider text-slate-500">
                            <Utensils className="w-4 h-4 text-slate-400" />
                            <span>{t('blindaje_delivery.quick_summary_title')}</span>
                            <span className="text-slate-300">•</span>
                            <span className="text-slate-700">
                              {t('blindaje_delivery.quick_summary_items_count', {
                                count: detailSummary.totalUnits
                              })}
                            </span>
                          </span>
                          {detailSummary.totalDrinkUnits > 0 && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-sky-100 border border-sky-300 text-sky-900 text-xs sm:text-sm font-black">
                              <CupSoda className="w-4 h-4 text-sky-700" />
                              <span>
                                {t('blindaje_delivery.quick_summary_drinks_label')}: {detailSummary.totalDrinkUnits}
                              </span>
                            </span>
                          )}
                        </div>

                        {detailSummary.foodItems.length > 0 && (
                          <div className="flex flex-wrap gap-2">
                            {detailSummary.foodItems.map(it => (
                              <span
                                key={it.key}
                                className="inline-flex items-baseline gap-1.5 px-3 py-1 rounded-xl bg-white border border-slate-200 text-sm sm:text-base font-bold text-slate-900"
                              >
                                <strong className="font-black text-red-600">{it.quantity}×</strong>
                                <span>{it.name}</span>
                              </span>
                            ))}
                          </div>
                        )}

                        {detailSummary.drinkItems.length > 0 && (
                          <div className="rounded-xl bg-sky-50 border-2 border-sky-300 px-3.5 py-2.5 flex flex-wrap items-center gap-2">
                            <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-black uppercase tracking-wider text-sky-800 mr-1">
                              <CupSoda className="w-4 h-4 sm:w-5 sm:h-5 text-sky-700" />
                              <span>
                                {t('blindaje_delivery.quick_summary_drinks_label')} ({detailSummary.totalDrinkUnits}):
                              </span>
                            </span>
                            {detailSummary.drinkItems.map(it => (
                              <span
                                key={it.key}
                                className="inline-flex items-baseline gap-1.5 px-3 py-1 rounded-xl bg-white border border-sky-300 text-sm sm:text-base font-black text-sky-950"
                              >
                                <strong className="text-sky-700">{it.quantity}×</strong>
                                <span>{it.name}</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })()}

                  {(() => {
                    const orderBulkPolicy = evaluateBulkPrepTimePolicy(
                      (order.items || []).map(it => ({ name: it.name, qty: it.quantity })),
                      'DELIVERY'
                    )
                    if (!orderBulkPolicy.requiresBulkSizeAlarm) return null
                    return (
                      <div className="mt-4 rounded-2xl border-4 border-purple-700 bg-purple-50 overflow-hidden shadow-md">
                        <div className="bg-purple-700 text-white px-4 py-3 flex items-center gap-3 animate-pulse">
                          <AlertTriangle className="w-7 h-7 flex-shrink-0" />
                          <div className="font-black text-lg sm:text-xl uppercase tracking-tight leading-tight">
                            {t('blindaje_delivery.bulk_olla_banner_title')}
                            {orderBulkPolicy.bulkOllasQty >= 2 ? ` · ${orderBulkPolicy.estimatedPrepMinutes} MIN PREP` : ''}
                          </div>
                        </div>
                        <div className="p-4 space-y-2">
                          <p className="text-base sm:text-lg font-extrabold text-purple-950 leading-snug">
                            {orderBulkPolicy.bulkOllasQty >= 2
                              ? t('blindaje_delivery.bulk_olla_banner_desc_40min', {
                                  qty: orderBulkPolicy.bulkOllasQty,
                                  oz: orderBulkPolicy.bulkOllasTotalOz
                                })
                              : t('blindaje_delivery.bulk_olla_banner_desc_single')}
                          </p>
                          <div className="flex flex-wrap gap-2">
                            {orderBulkPolicy.bulkItemNames.map((itemLabel, idx) => (
                              <span
                                key={idx}
                                className="px-3 py-1 rounded-xl bg-white border-2 border-purple-400 text-purple-950 text-base font-black"
                              >
                                {itemLabel}
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                    )
                  })()}
                </section>

                {/* 3. CONFIRMAR ORDEN COMPLETA Y SELLADA + BLINDAR LA ENTREGA */}
                {(() => {
                  const isOrderPacked =
                    order.audit?.status === 'ready' ||
                    (order.audit?.status === 'unclaimed' && order.audit?.bags != null)
                  const hasBagCountChanged =
                    isOrderPacked &&
                    ((order.audit?.bags != null && bagCount !== order.audit.bags) ||
                      cateringBoxCount !== (order.audit?.cateringBoxes ?? 0))
                  const isEditingStep1 = !!editingPacking[order.guid] || hasBagCountChanged
                  const isScheduledLocked = !!order.isScheduledFuture && !isOrderPacked
                  const isInKitchenBlocked =
                    isScheduledLocked ||
                    (order.kdsStatus === 'IN_KITCHEN' && !isOrderPacked && !allowEarlyPack[order.guid])
                  const isReleaseInCooldown = (releaseCooldownUntil[order.guid] || 0) > Date.now()
                  const isDriverPresentConfirmed = !!driverPresentAck[order.guid]
                  const cashierShortName = packer.name.split(' ')[0]
                  const minBagsAllowed = cateringBoxCount > 0 ? 0 : 1

                  return (
                    <section className="bg-white border rounded-3xl p-6 sm:p-7 shadow-sm space-y-6">
                      {/* PASO 1: CONFIRMAR ORDEN COMPLETA Y SELLADA (OBLIGATORIO) */}
                      <div className="space-y-4">
                        <div className="flex flex-wrap items-start justify-between gap-4">
                          <div>
                            <h3 className="text-2xl font-black">{t('blindaje_delivery.step1_title')}</h3>
                            <p className="text-base text-slate-500 font-medium">{t('blindaje_delivery.step1_desc')}</p>
                          </div>

                          <div className="flex flex-wrap items-center gap-4">
                            {/* CONTADOR DE BOLSAS */}
                            <div className="flex items-center gap-2.5 bg-slate-50 border border-slate-200 px-3.5 py-2.5 rounded-2xl">
                              <strong className="text-lg font-black text-slate-900">{t('blindaje_delivery.bags_label')}</strong>
                              <button
                                type="button"
                                disabled={order.audit?.status === 'released' || order.isVoided || bagCount <= minBagsAllowed}
                                {...bindInstantTouch(() =>
                                  setBags(previous => ({ ...previous, [order.guid]: Math.max(minBagsAllowed, bagCount - 1) }))
                                )}
                                className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-slate-200 active:scale-95 text-2xl font-black disabled:opacity-30 touch-manipulation"
                              >
                                −
                              </button>
                              <span className="text-3xl font-black w-9 text-center">{bagCount}</span>
                              <button
                                type="button"
                                disabled={order.audit?.status === 'released' || order.isVoided}
                                {...bindInstantTouch(() =>
                                  setBags(previous => ({ ...previous, [order.guid]: Math.min(20, bagCount + 1) }))
                                )}
                                className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-slate-950 active:scale-95 text-white text-2xl font-black disabled:opacity-30 touch-manipulation"
                              >
                                +
                              </button>
                            </div>

                            {/* CONTADOR DE CAJAS CATERING (SKU 231880 — DESCUENTA EN COGS) */}
                            <div
                              className={`flex items-center gap-2.5 px-3.5 py-2.5 rounded-2xl border-2 transition-colors ${
                                cateringBoxCount > 0
                                  ? 'bg-amber-50 border-amber-500'
                                  : 'bg-slate-50 border-slate-200'
                              }`}
                            >
                              <div>
                                <strong className="text-lg font-black text-slate-950 flex items-center gap-1.5 leading-tight">
                                  <Package className="w-5 h-5 text-amber-600" />
                                  <span>{t('blindaje_delivery.catering_boxes_label')}</span>
                                </strong>
                                {cateringBoxCount > 0 && (
                                  <span className="block text-[11px] font-black text-amber-800">
                                    {t('blindaje_delivery.catering_box_cogs_hint')}
                                  </span>
                                )}
                              </div>
                              <button
                                type="button"
                                disabled={order.audit?.status === 'released' || order.isVoided || cateringBoxCount <= 0}
                                {...bindInstantTouch(() => {
                                  const nextBoxes = Math.max(0, cateringBoxCount - 1)
                                  setCateringBoxes(previous => ({ ...previous, [order.guid]: nextBoxes }))
                                  if (nextBoxes === 0 && bagCount === 0) {
                                    setBags(previous => ({ ...previous, [order.guid]: 1 }))
                                  }
                                })}
                                className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-amber-200/80 active:scale-95 text-amber-950 text-2xl font-black disabled:opacity-30 touch-manipulation"
                              >
                                −
                              </button>
                              <span className="text-3xl font-black w-9 text-center text-amber-950">
                                {cateringBoxCount}
                              </span>
                              <button
                                type="button"
                                disabled={order.audit?.status === 'released' || order.isVoided}
                                {...bindInstantTouch(() =>
                                  setCateringBoxes(previous => ({
                                    ...previous,
                                    [order.guid]: Math.min(20, cateringBoxCount + 1)
                                  }))
                                )}
                                className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-amber-600 active:scale-95 text-white text-2xl font-black disabled:opacity-30 touch-manipulation"
                              >
                                +
                              </button>
                            </div>
                          </div>
                        </div>

                        {/* CANDADO PREVENTIVO SI LA ORDEN AÚN ESTÁ EN PREPARACIÓN EN EL KDS DE COCINA */}
                        {!isScheduledLocked && order.kdsStatus === 'IN_KITCHEN' && !isOrderPacked && order.audit?.status !== 'released' && (
                          <div className="p-4 rounded-2xl bg-amber-50 border-2 border-amber-400 text-amber-950 flex flex-wrap items-center justify-between gap-3">
                            <div className="space-y-0.5">
                              <strong className="block text-base sm:text-lg font-black">
                                {t('blindaje_delivery.in_kitchen_pack_warning_title')}
                              </strong>
                              <p className="text-sm font-bold text-amber-900">
                                {t('blindaje_delivery.in_kitchen_pack_warning_desc')}
                              </p>
                            </div>
                            {!allowEarlyPack[order.guid] && (
                              <button
                                type="button"
                                onClick={() => setAllowEarlyPack(prev => ({ ...prev, [order.guid]: true }))}
                                className="px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 text-sm font-black whitespace-nowrap"
                              >
                                {t('blindaje_delivery.in_kitchen_allow_pack_btn')}
                              </button>
                            )}
                          </div>
                        )}

                        {selectedPendingPhoneNotes.length > 0 && order.audit?.status !== 'released' && !order.isVoided && (
                          <div className="p-3.5 rounded-2xl bg-amber-100 border-2 border-amber-500 text-amber-950 text-sm sm:text-base font-black flex items-center gap-2.5">
                            <PhoneCall className="w-5 h-5 text-red-600 flex-shrink-0" />
                            <span>{t('blindaje_delivery.phone_note_block_seal_warn')}</span>
                          </div>
                        )}

                        {order.audit?.status !== 'released' && !order.isVoided && (!isOrderPacked || isEditingStep1) && (
                          <button
                            type="button"
                            {...bindForgivingTap(`markReady:${order.guid}`, () => {
                              void markReady()
                            })}
                            disabled={
                              busy ||
                              isInKitchenBlocked ||
                              selectedPendingPhoneNotes.length > 0 ||
                              bagCount + cateringBoxCount < 1
                            }
                            className="w-full h-16 sm:h-20 rounded-2xl bg-slate-950 active:scale-[0.98] text-white text-xl sm:text-2xl font-black disabled:opacity-30 transition-transform touch-manipulation"
                          >
                            {isScheduledLocked
                              ? t('blindaje_delivery.scheduled_lock_btn', {
                                  time: formatScheduledTimeLA(order.scheduledFor || order.openedAt)
                                })
                              : isOrderPacked
                              ? `${t('blindaje_delivery.update_bags_and_reconfirm_btn')} (${cashierShortName})`
                              : `${t('blindaje_delivery.confirm_complete_sealed_btn')} (${cashierShortName})`}
                          </button>
                        )}

                        {isOrderPacked && (
                          <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-900 flex flex-wrap items-center justify-between gap-3">
                            <div>
                              <strong className="block text-lg font-black">
                                {t('blindaje_delivery.order_complete_sealed_done')} ({order.customer})
                              </strong>
                              {order.audit?.packedBy && (
                                <span className="block text-sm font-bold text-emerald-700 mt-0.5">
                                  {t('blindaje_delivery.packed_by_staff')} {order.audit.packedBy}
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-lg font-black px-3 py-1 rounded-xl bg-emerald-100 text-emerald-950">
                                {formatContainersSummary(
                                  order.audit?.bags ?? bagCount,
                                  order.audit?.cateringBoxes ?? cateringBoxCount,
                                  t
                                )}
                              </span>
                              {!isEditingStep1 && !order.isVoided && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => setEditingPacking(prev => ({ ...prev, [order.guid]: true }))}
                                  className="px-3.5 py-2 rounded-xl bg-white border border-emerald-400 hover:bg-emerald-100 text-emerald-900 text-xs sm:text-sm font-black"
                                >
                                  {t('blindaje_delivery.reconfirm_packing_btn')}
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>

                      {/* PASO 2: BLINDAR ENTREGA AL CHOFER */}
                      <div className="pt-6 border-t space-y-4">
                        <div>
                          <h3 className="text-2xl font-black">{t('blindaje_delivery.step2_title')}</h3>
                          <p className="text-base text-slate-600 font-medium mt-0.5">
                            {order.platform === 'DOORDASH'
                              ? t('blindaje_delivery.step2_desc_doordash', {
                                  customer: order.customer,
                                  ticket: order.ticket,
                                  key: order.platformOrderKey
                                })
                              : t('blindaje_delivery.step2_desc_other', {
                                  customer: order.customer,
                                  ticket: order.ticket,
                                  key: order.platformOrderKey
                                })}
                          </p>
                        </div>

                        {/* CASILLA DE VERIFICACIÓN DE CHOFER PRESENTE (EVITA MARCAR ENTREGADA MIENTRAS SOLO SE ARMAN BOLSAS) */}
                        {isOrderPacked && !hasBagCountChanged && order.audit?.status !== 'released' && !order.isVoided && (
                          <button
                            type="button"
                            {...bindInstantTouch(() =>
                              setDriverPresentAck(prev => ({ ...prev, [order.guid]: !prev[order.guid] }))
                            )}
                            className={`w-full p-4 rounded-2xl border-2 text-left transition-all active:scale-[0.99] flex items-center gap-3 touch-manipulation ${
                              isDriverPresentConfirmed
                                ? 'bg-emerald-50 border-emerald-600 text-emerald-950'
                                : 'bg-slate-50 border-slate-300 text-slate-900 hover:bg-slate-100'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={isDriverPresentConfirmed}
                              readOnly
                              className="w-7 h-7 accent-emerald-600 flex-shrink-0 pointer-events-none"
                            />
                            <span className="text-base sm:text-lg font-black leading-snug">
                              {t('blindaje_delivery.driver_present_checkbox')} — {order.customer} (Check #{order.ticket})
                            </span>
                          </button>
                        )}

                        {/* DOBLE CANDADO OBLIGATORIO CUANDO EXISTE OTRO CLIENTE CON EL MISMO NOMBRE O MUY PARECIDO */}
                        {currentCollisions.length > 0 && order.audit?.status !== 'released' && (
                          <button
                            type="button"
                            {...bindInstantTouch(() =>
                              setCollisionAck(prev => ({ ...prev, [order.guid]: !prev[order.guid] }))
                            )}
                            className={`w-full p-4 rounded-2xl border-2 text-left transition-all active:scale-[0.99] flex items-start gap-3 touch-manipulation ${
                              isCollisionConfirmed
                                ? 'bg-emerald-50 border-emerald-600 text-emerald-950'
                                : 'bg-red-50 border-red-600 text-red-950 animate-pulse'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={isCollisionConfirmed}
                              readOnly
                              className="w-7 h-7 mt-0.5 accent-emerald-600 flex-shrink-0 pointer-events-none"
                            />
                            <div className="text-base sm:text-lg font-black leading-snug">
                              {t('blindaje_delivery.collision_checkbox_prefix')} &ldquo;{order.customer}&rdquo; (CHECK #{order.ticket} •{' '}
                              {order.platformOrderKey}) {t('blindaje_delivery.collision_checkbox_middle')}{' '}
                              {currentCollisions.map(c => `"${c.order.customer}" (CHECK #${c.order.ticket})`).join(', ')}
                            </div>
                          </button>
                        )}

                        {order.audit?.status === 'released' ? (
                          <div className="p-5 rounded-2xl bg-slate-100 border border-slate-300 flex flex-wrap items-center justify-between gap-4">
                            <div>
                              <strong className="block text-xl font-black text-slate-900">
                                {t('blindaje_delivery.delivered_status_prefix')}: {order.customer} (Check #{order.ticket})
                              </strong>
                              <p className="text-base text-slate-600 font-semibold mt-1">
                                {order.audit.packedBy ? `${t('blindaje_delivery.packed_by_staff')} ${order.audit.packedBy} • ` : ''}
                                {t('blindaje_delivery.by_staff')} {order.audit.handedBy} •{' '}
                                {order.audit.driver || t('blindaje_delivery.verified_driver')}
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={reopenOrder}
                              className="px-4 py-3 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 text-sm font-black disabled:opacity-40"
                            >
                              {t('blindaje_delivery.reopen_delivered_btn')}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            {...bindForgivingTap(`release:${order.guid}`, () => {
                              void release()
                            })}
                            disabled={
                              busy ||
                              order.isVoided ||
                              !isOrderPacked ||
                              hasBagCountChanged ||
                              isReleaseInCooldown ||
                              !isDriverPresentConfirmed ||
                              !isCollisionConfirmed
                            }
                            className="w-full h-16 sm:h-20 rounded-2xl bg-red-600 active:scale-[0.98] text-white text-xl sm:text-2xl font-black disabled:bg-slate-300 disabled:text-slate-600 flex items-center justify-center gap-3 transition-transform touch-manipulation"
                          >
                            {isOrderPacked &&
                            !hasBagCountChanged &&
                            !isReleaseInCooldown &&
                            isDriverPresentConfirmed &&
                            isCollisionConfirmed &&
                            !order.isVoided ? (
                              <Truck className="w-7 h-7" />
                            ) : (
                              <Lock className="w-7 h-7" />
                            )}
                            <span>
                              {busy
                                ? t('blindaje_delivery.btn_processing')
                                : !isOrderPacked || hasBagCountChanged
                                ? t('blindaje_delivery.btn_confirm_step1_first')
                                : isReleaseInCooldown
                                ? t('blindaje_delivery.cooldown_before_release_btn')
                                : !isDriverPresentConfirmed
                                ? t('blindaje_delivery.btn_confirm_driver_present_first')
                                : !isCollisionConfirmed
                                ? t('blindaje_delivery.btn_check_collision_box')
                                : `${t('blindaje_delivery.btn_release_order_prefix')} ${order.customer.toUpperCase()} (#${order.ticket}) (${cashierShortName})`}
                            </span>
                          </button>
                        )}
                      </div>
                    </section>
                  )
                })()}
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}

