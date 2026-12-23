/**
 * @module app/gavilan-pos/kds/page
 * @description Estación dedicada a pantalla completa del Kitchen Display System (KDS) y Arquitectura
 *              Drive-Thru 2-KDS para Tacos Gavilan (tabletas Android 14 sin batería 12V DC YF_031B y
 *              monitores HDMI 1080p en cocina). Soporta estaciones estándar (`ALL_EXPO`, `PARRILLA`,
 *              `LINEA`, `TORTILLAS`, `BEBIDAS`) y las dos pantallas dedicadas de Drive-Thru:
 *              - `DT_WINDOW` (Pantalla 1): Cola de Autos, semáforo SOS (`<90s`/`90-180s`/`>180s`),
 *                avance de cocina por platillo en vivo (`3/4 listos`), pago (`PAGADA` / `COBRAR EN VENTANILLA`),
 *                `EN VENTANILLA`, `ESTACIONAR / PULL FORWARD` y `ENTREGADO / BUMP`.
 *              - `DT_PREP` (Pantalla 2): Comandas Drive-Thru priorizadas, marcado táctil por platillo
 *                (`TOGGLE_KDS_ITEM_READY`) sincronizado en tiempo real a Ventanilla y botón `LISTO PARA VENTANILLA`.
 *              Incluye barra lateral en vivo `ALL DAY` con selector Por Platillo / Por Modificadores,
 *              ordenamiento estricto True FIFO por `sentDate || createdAt` (ignorando `openedDate`),
 *              cobertura universal de canales (cero comandas invisibles), resaltado de extras pagados 3PD,
 *              bandera `RUSH`, campanilla de nueva orden (nativa APK + Web Audio), Bump Bar físico USB y
 *              evento nativo Android `gavilan-bump-key` (`1-9`, `Enter`, `R`, `A`, `P`), Screen Wake Lock 24/7
 *              y diagnóstico Gavilan Guardian.
 *
 * @businessRules
 * - **Diseño 100% Light Mode SM TEG (Cero emojis, cero cabeceras oscuras tipo IA)**: Cabecera compacta de 44px
 *   (`bg-white border-slate-200`, CTA primario `red-600`).
 * - **Semáforos SLA**:
 *   * Drive-Thru SOS (`DT_WINDOW` / `DT_PREP`): `< 90s` verde, `90-180s` ámbar, `> 180s` rojo.
 *   * Cocina Estándar: `< 3m` verde, `3-6m` ámbar, `> 6m` rojo.
 * - **Protección de Servidores (`server-db-protection.md`)**: Sondeo ligero exclusivo `?view=kds&store=<n>`,
 *   pausado al ocultar pestaña (`visibilityState`), `AbortController` + `AbortSignal.timeout(15_000)`,
 *   60s en horas muertas (`04:15-06:59 PT`) y backoff ante 401/403/521/522/524.
 * - **Persistencia Local ante Cortes de Corriente 12V**: `gavilan_pos_kds_config_v1` + soporte `?station=DT_WINDOW&store=14`.
 * - **Marca Estricta**: `Tacos Gavilan`, moneda `USD`.
 *
 * @dataFlow
 * - `GET /api/gavilan-pos/overview?view=kds&store=<n>` -> tiendas + órdenes activas/recientes de la sucursal.
 * - `POST /api/gavilan-pos/overview` -> `BUMP_ORDER`, `RECALL_ORDER`, `TOGGLE_KDS_ITEM_READY`,
 *   `MARK_DT_PREP_READY`, `SET_DT_STAGE`, `UPDATE_DRIVETHRU_ORDER`, `SET_ORDER_RUSH`.
 * - Control Remoto -> `RemoteDeviceBridge` (rol `kds_display`).
 * - Puente Nativo Android -> `window.GavilanHardware` (`readNativeGuardianStatus`, `playKdsChime`, `openServerConfigDialog`).
 */

'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import {
    Wifi,
    WifiOff,
    Settings,
    RefreshCw,
    RotateCcw,
    Check,
    Clock,
    X,
    Maximize2,
    Lock,
    Unlock,
    ShieldCheck,
    ExternalLink,
    Server,
    CreditCard,
    Keyboard,
    Car,
    CheckCircle2,
    AlertTriangle,
    Volume2,
    VolumeX,
    Flame,
    PanelRightClose,
    PanelRightOpen,
    CornerUpRight,
    DollarSign,
    Navigation,
    Banknote,
    Monitor,
    Printer,
    ChevronUp,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    ArrowRight,
    Ban,
    Radio,
    Filter,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { supabase } from '@/lib/supabase'
import SurpriseLoader from '@/components/SurpriseLoader'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import {
    getNativeAndroidBridge,
    readNativeAndroidDeviceInfo,
    readNativeGuardianStatus,
    loadTerminalConfig,
    dispatchHardwarePrint,
    type NativeAndroidDeviceInfo,
    type GuardianStatusInfo,
} from '@/lib/gavilan-pos/escpos-builder'
import {
    checkEdgeHubHealth,
    dispatchActionToEdgeHub,
    fetchKdsOrdersFromEdgeHub,
    getSavedEdgeHubUrl,
    normalizeEdgeHubUrl,
    subscribeEdgeHubWebSocket,
} from '@/lib/gavilan-pos/edge-hub-client'
import { OfflineModeBanner } from '@/components/gavilan-pos/OfflineModeBanner'
import type { PrepStation, RegisterCartLine } from '@/lib/gavilan-pos/register-layout'
import {
    ALL_KDS_STATIONS,
    KITCHEN_STANDARD_STATIONS,
    DRIVE_THRU_KDS_STATIONS,
    DT_SOS_PRESET_HME,
    DT_SOS_PRESET_FAST,
    resolveDriveThruSosThresholds,
    normalizeKdsStationParam,
    normalizeItemPrepStation,
    resolveDiningChannel,
    isThirdPartyDeliveryChannel,
    isDriveThruChannel,
    isDriveThruStation,
    isActiveKdsStatus,
    isOrderRelevantForStation,
    resolveChimeKindForOrders,
    resolveOrderSentTimestampMs,
    compareKdsTicketsFifo,
    moveDtCarInQueue,
    parseDriveThruLane,
    computeSlaSeverity,
    computeItemReadiness,
    getStoreTaxRatePct,
    detectOrderRushFlag,
    isOrderPendingWindowPayment,
    normalizeKitchenModifier,
    aggregateAllDayWithModifiers,
    compactKitchenProteinTag,
    filterNonContainerModifiers,
    buildKdsColumnLayout,
    type KdsStationId,
    type KdsDiningChannel,
    type KdsNormalizedModifier,
    type KdsChimeKind,
    type DriveThruStage,
    type DriveThruSosPreset,
    type ItemReadinessSummary,
    type KdsTicketSlice,
} from '@/lib/gavilan-pos/kds-drivethru'
import {
    evaluateBulkPrepTimePolicy,
    evaluateKdsEarlyBumpGuard,
    isBulkHotBeverage96Oz,
    type KdsEarlyBumpGuardResult,
} from '@/lib/gavilan-pos/pos-engine'
import { resolveToastKdsItemVisual } from '@/lib/gavilan-pos/toast-kds-style'
import { playPosKeyTap, playPosSuccessChime } from '@/lib/gavilan-pos/pos-audio'

type AllDayViewMode = 'item' | 'modifiers'

interface KdsConfig {
    station: KdsStationId
    storeNumber: number
    audioEnabled: boolean
    showAllDay: boolean
    allDayMode: AllDayViewMode
    excludeDriveThruOnExpo: boolean
    tvMode: boolean
    dtSosPreset: DriveThruSosPreset
    dtSosWarnSec: number
    dtSosCritSec: number
}

interface KdsStoreInfo {
    id: string
    storeNumber: number
    name: string
}

interface KdsOrderItem {
    id: string
    originalIndex: number
    name: string
    qty: number
    unitPrice: number
    station: KdsStationId
    plate?: number
    separatorGroup?: number
    modifiers: KdsNormalizedModifier[]
    done: boolean
    rush?: boolean
}

interface RawPosOrder {
    id?: string
    client_order_id?: string
    order_number?: number
    store_number?: number
    dining_option?: string
    customer_name?: string
    items?: any[]
    subtotal?: number | null
    tax_rate?: number | null
    tax_amount?: number | null
    discount_amount?: number | null
    discount_reason?: string | null
    total_amount?: number
    payment_method?: string
    payment_capture_mode?: string
    kds_status?: string
    station_code?: string
    prep_seconds?: number
    sent_at?: string | null
    sentDate?: string | null
    fired_at?: string | null
    firedDate?: string | null
    opened_at?: string | null
    openedDate?: string | null
    created_at?: string
    createdDate?: string | null
    bumped_at?: string | null
    is_voided?: boolean
    void_reason?: string | null
    drive_thru_lane?: number | string | null
    drive_thru_stage?: string | null
    vehicle_type?: string | null
    vehicle_color?: string | null
}

interface KdsDisplayTicket {
    key: string
    orderId: string
    clientOrderId: string
    orderNumber: number
    storeNumber: number
    diningOption: string
    channel: KdsDiningChannel
    customChannelLabel: string | null
    isThirdParty: boolean
    hasPaidExtras: boolean
    customerName: string
    subtotal: number
    taxRate: number
    taxAmount: number
    discountAmount: number
    totalAmount: number
    paymentMethod: string
    vehicleLabel: string | null
    driveThruLane: number | null
    driveThruStage: DriveThruStage
    isDriveThru: boolean
    isPendingWindowPay: boolean
    isRush: boolean
    readiness: ItemReadinessSummary
    sentAtMs: number
    createdAtMs: number
    bumpedAtMs: number | null
    elapsedSeconds: number
    elapsedMinutes: number
    allItems: KdsOrderItem[]
    visibleItems: KdsOrderItem[]
}

const KDS_CONFIG_STORAGE_KEY = 'gavilan_pos_kds_config_v2'
const KDS_CONFIG_LEGACY_KEY = 'gavilan_pos_kds_config_v1'
const KDS_STORES_CACHE_KEY = 'gavilan_pos_kds_stores_v1'
const KDS_DT_QUEUE_ORDER_KEY = 'gavilan_pos_dt_queue_order_v1'
const KDS_POLL_ACTIVE_MS = 5_000
const KDS_POLL_REALTIME_BACKOFF_MS = 20_000
const KDS_POLL_DEAD_HOURS_MS = 60_000
const KDS_POLL_ERROR_BACKOFF_MS = 60_000

const DEFAULT_KDS_CONFIG: KdsConfig = {
    station: 'ALL_EXPO',
    storeNumber: 14,
    audioEnabled: true,
    showAllDay: false,
    allDayMode: 'item',
    excludeDriveThruOnExpo: false,
    tvMode: false,
    dtSosPreset: 'HME_ZOOM_NITRO',
    dtSosWarnSec: DT_SOS_PRESET_HME.warnSec,
    dtSosCritSec: DT_SOS_PRESET_HME.critSec,
}

const FALLBACK_STORES: KdsStoreInfo[] = [
    { id: '1', storeNumber: 1, name: 'Rialto' },
    { id: '3', storeNumber: 3, name: 'West Covina' },
    { id: '4', storeNumber: 4, name: 'Azusa' },
    { id: '5', storeNumber: 5, name: 'LA Broadway' },
    { id: '6', storeNumber: 6, name: 'LA Central' },
    { id: '7', storeNumber: 7, name: 'Slauson' },
    { id: '8', storeNumber: 8, name: 'Hollywood' },
    { id: '9', storeNumber: 9, name: 'Santa Ana' },
    { id: '10', storeNumber: 10, name: 'La Puente' },
    { id: '11', storeNumber: 11, name: 'Huntington Park' },
    { id: '12', storeNumber: 12, name: 'Norwalk' },
    { id: '13', storeNumber: 13, name: 'Bell' },
    { id: '14', storeNumber: 14, name: 'Lynwood' },
    { id: '15', storeNumber: 15, name: 'South Gate' },
    { id: '16', storeNumber: 16, name: 'Downey' },
]

function formatKdsModifierDisplay(raw: string): string {
    const clean = String(raw || '').trim()
    if (!clean) return ''
    // Convert shouting ALL-CAPS strings ("SIN FRIJOL", "CON CEBOLLA") to crisp Toast-style Title Case
    const letters = clean.replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g, '')
    if (letters.length >= 3 && letters === letters.toUpperCase()) {
        return clean
            .toLowerCase()
            .replace(/(^|[\s(\/-])([a-záéíóúüñ])/g, (_, sep: string, ch: string) => sep + ch.toUpperCase())
    }
    return clean
}

function formatKdsChannelDisplay(raw: string): string {
    const clean = String(raw || '').trim()
    if (!clean) return ''
    const upper = clean.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ')
    if (upper === 'DOORDASH' || upper === 'DOOR DASH') return 'DoorDash'
    if (upper === 'UBER EATS' || upper === 'UBEREATS') return 'Uber Eats'
    if (upper === 'GRUBHUB' || upper === 'GRUB HUB') return 'Grubhub'
    if (upper === 'DRIVE-THRU' || upper === 'DRIVE THRU') return 'Drive-Thru'
    if (upper === 'PARA AQUI') return 'Para Aquí'
    if (upper === 'FOR HERE') return 'For Here'
    if (upper === 'PARA LLEVAR') return 'Para Llevar'
    if (upper === 'TO GO') return 'To Go'
    if (upper === 'KIOSCO') return 'Kiosco'
    if (upper === 'KIOSK') return 'Kiosk'
    if (upper === 'APP') return 'App'
    return formatKdsModifierDisplay(clean)
}

function isGenericOrderGuestName(name: string | null | undefined, orderNumber: string | number): boolean {
    const clean = String(name || '').trim()
    if (!clean) return true
    const norm = clean.toUpperCase().replace(/\s+/g, ' ')
    if (norm === 'GUEST' || norm === 'CLIENTE' || norm === 'WALK-IN' || norm === 'MOSTRADOR') return true
    const cleanNum = String(orderNumber || '').trim().toUpperCase()
    if (cleanNum && (norm === `ORDEN #${cleanNum}` || norm === `ORDEN ${cleanNum}` || norm === `ORDER #${cleanNum}` || norm === `ORDER ${cleanNum}` || norm === `TICKET #${cleanNum}` || norm === `#${cleanNum}`)) {
        return true
    }
    return false
}

function loadKdsConfig(): KdsConfig {
    if (typeof window === 'undefined') return { ...DEFAULT_KDS_CONFIG }
    try {
        const rawV2 = window.localStorage.getItem(KDS_CONFIG_STORAGE_KEY)
        const raw = rawV2 || window.localStorage.getItem(KDS_CONFIG_LEGACY_KEY)
        if (!raw) return { ...DEFAULT_KDS_CONFIG }
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_KDS_CONFIG }
        const station = normalizeKdsStationParam(parsed.station) || DEFAULT_KDS_CONFIG.station
        const storeNum = Number(parsed.storeNumber)
        const rawPreset = parsed.dtSosPreset
        const dtSosPreset: DriveThruSosPreset =
            rawPreset === 'FAST_90_180' || rawPreset === 'CUSTOM' ? rawPreset : 'HME_ZOOM_NITRO'
        const warnNum = Number(parsed.dtSosWarnSec)
        const critNum = Number(parsed.dtSosCritSec)
        return {
            station,
            storeNumber: Number.isInteger(storeNum) && storeNum >= 1 && storeNum <= 30
                ? storeNum
                : DEFAULT_KDS_CONFIG.storeNumber,
            audioEnabled: typeof parsed.audioEnabled === 'boolean' ? parsed.audioEnabled : true,
            // Only honor saved showAllDay from v2+; v1 migrated sessions open full-width (Toast default)
            showAllDay: rawV2 && typeof parsed.showAllDay === 'boolean' ? parsed.showAllDay : false,
            allDayMode: parsed.allDayMode === 'modifiers' ? 'modifiers' : 'item',
            excludeDriveThruOnExpo: Boolean(parsed.excludeDriveThruOnExpo),
            tvMode: Boolean(parsed.tvMode),
            dtSosPreset,
            dtSosWarnSec: Number.isFinite(warnNum) && warnNum >= 30 ? Math.round(warnNum) : DT_SOS_PRESET_HME.warnSec,
            dtSosCritSec: Number.isFinite(critNum) && critNum >= 45 ? Math.round(critNum) : DT_SOS_PRESET_HME.critSec,
        }
    } catch {
        return { ...DEFAULT_KDS_CONFIG }
    }
}

function saveKdsConfig(cfg: KdsConfig): void {
    if (typeof window === 'undefined') return
    try {
        window.localStorage.setItem(KDS_CONFIG_STORAGE_KEY, JSON.stringify(cfg))
    } catch {
        // ignore storage quota errors
    }
}

function getPosAuthHeaders(withJson = false): Record<string, string> {
    const headers: Record<string, string> = {}
    if (withJson) headers['Content-Type'] = 'application/json'
    if (typeof window !== 'undefined') {
        try {
            const token = window.localStorage.getItem('teg_token')
            if (token && token !== 'null' && token !== 'undefined') {
                headers['Authorization'] = `Bearer ${token}`
            }
        } catch {
            // ignore storage errors
        }
    }
    return headers
}

function isCaliforniaDeadHours(now: Date = new Date()): boolean {
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
        }).formatToParts(now)
        const rawH = parseInt(parts.find(p => p.type === 'hour')?.value || '12', 10)
        const hh = rawH === 24 ? 0 : rawH
        const mm = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10)
        const mins = hh * 60 + mm
        return mins >= 255 && mins < 420
    } catch {
        return false
    }
}

function createTimedAbortController(timeoutMs: number): {
    controller: AbortController
    signal: AbortSignal
    cleanup: () => void
} {
    const controller = new AbortController()
    let timeoutId: ReturnType<typeof setTimeout> | null = null

    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && typeof (AbortSignal as any).any === 'function') {
        const signal = (AbortSignal as any).any([controller.signal, AbortSignal.timeout(timeoutMs)]) as AbortSignal
        return { controller, signal, cleanup: () => {} }
    }

    timeoutId = setTimeout(() => {
        try {
            controller.abort(new DOMException('Timeout', 'TimeoutError'))
        } catch {
            controller.abort()
        }
    }, timeoutMs)

    return {
        controller,
        signal: controller.signal,
        cleanup: () => {
            if (timeoutId) clearTimeout(timeoutId)
        },
    }
}

function formatTimerClock(totalSeconds: number): string {
    const safe = Math.max(0, Math.floor(totalSeconds))
    const mins = Math.floor(safe / 60)
    const secs = safe % 60
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

function formatBumpedClock(ms: number | null): string {
    if (!ms || !Number.isFinite(ms)) return '--:--'
    try {
        return new Date(ms).toLocaleTimeString('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
        })
    } catch {
        return '--:--'
    }
}

function formatLiveCaliforniaClock(ms: number): string {
    try {
        return new Date(ms).toLocaleTimeString('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: 'numeric',
            minute: '2-digit',
            second: '2-digit',
            hour12: true,
        })
    } catch {
        return '--:--:--'
    }
}

function normalizeBumpBarKey(raw: string | null | undefined): string {
    const clean = String(raw || '').trim()
    if (!clean) return ''
    const upper = clean.toUpperCase()
    const numMatch = upper.match(/^(?:KEYCODE_)?(?:NUMPAD_|DIGIT)?([1-9])$/)
    if (numMatch) return numMatch[1]
    if (
        upper === 'ENTER' ||
        upper === 'NUMPADENTER' ||
        upper === 'KEYCODE_ENTER' ||
        upper === 'KEYCODE_NUMPAD_ENTER' ||
        upper === 'BUMP' ||
        upper === 'BUMP_OLDEST'
    ) {
        return 'ENTER'
    }
    if (upper === 'R' || upper === 'KEYR' || upper === 'KEYCODE_R' || upper === 'RECALL') return 'R'
    if (upper === 'A' || upper === 'KEYA' || upper === 'KEYCODE_A' || upper === 'ALL_DAY' || upper === 'ALLDAY') return 'A'
    if (upper === 'P' || upper === 'KEYP' || upper === 'KEYCODE_P' || upper === 'PULL_FORWARD') return 'P'
    return ''
}

function playGentleKdsChime(kind: KdsChimeKind = 'NEW_ORDER'): void {
    try {
        const bridge = getNativeAndroidBridge() as (ReturnType<typeof getNativeAndroidBridge> & {
            playKdsChime?: (chimeKind?: KdsChimeKind) => boolean
        }) | null
        if (bridge && typeof bridge.playKdsChime === 'function') {
            if (bridge.playKdsChime(kind)) return
        }
    } catch {
        // fallback to Web Audio API
    }
    try {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
        if (!AudioCtx) return
        const ctx = new AudioCtx()
        const playTone = (freq: number, startOffset: number, durSec: number, gainPeak = 0.18) => {
            const osc = ctx.createOscillator()
            const gain = ctx.createGain()
            osc.type = kind === 'RUSH' ? 'triangle' : 'sine'
            osc.frequency.setValueAtTime(freq, ctx.currentTime + startOffset)
            gain.gain.setValueAtTime(0.001, ctx.currentTime + startOffset)
            gain.gain.exponentialRampToValueAtTime(gainPeak, ctx.currentTime + startOffset + 0.02)
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startOffset + durSec)
            osc.connect(gain)
            gain.connect(ctx.destination)
            osc.start(ctx.currentTime + startOffset)
            osc.stop(ctx.currentTime + startOffset + durSec + 0.02)
        }
        if (kind === 'RUSH') {
            playTone(1174.66, 0, 0.12, 0.22)
            playTone(1396.91, 0.12, 0.12, 0.22)
            playTone(1567.98, 0.24, 0.22, 0.24)
        } else if (kind === 'DRIVE_THRU') {
            playTone(659.25, 0, 0.15, 0.2)
            playTone(987.77, 0.15, 0.24, 0.2)
        } else {
            playTone(784, 0, 0.16, 0.18)
            playTone(1046.5, 0.16, 0.24, 0.18)
        }
        setTimeout(() => {
            try {
                ctx.close()
            } catch {
                // ignore
            }
        }, 750)
    } catch {
        // autoplay locked until first gesture
    }
}

function loadDtManualQueueOrder(storeNumber: number): string[] {
    if (typeof window === 'undefined') return []
    try {
        const raw = window.localStorage.getItem(KDS_DT_QUEUE_ORDER_KEY)
        if (!raw) return []
        const parsed = JSON.parse(raw)
        const list = parsed?.[String(storeNumber)]
        return Array.isArray(list) ? list.filter((x: unknown): x is string => typeof x === 'string') : []
    } catch {
        return []
    }
}

function saveDtManualQueueOrder(storeNumber: number, keys: string[]): void {
    if (typeof window === 'undefined') return
    try {
        const raw = window.localStorage.getItem(KDS_DT_QUEUE_ORDER_KEY)
        const parsed = raw ? JSON.parse(raw) : {}
        const map = parsed && typeof parsed === 'object' ? parsed : {}
        map[String(storeNumber)] = keys.slice(0, 40)
        window.localStorage.setItem(KDS_DT_QUEUE_ORDER_KEY, JSON.stringify(map))
    } catch {
        // ignore storage quota errors
    }
}

function mapStationToPrepStation(st: KdsStationId): PrepStation {
    if (st === 'PARRILLA' || st === 'LINEA' || st === 'TORTILLAS' || st === 'BEBIDAS') return st
    return 'PARRILLA'
}

function getChannelMeta(
    channel: KdsDiningChannel,
    customLabel: string | null,
    isEs: boolean,
    tk: (k: string, o?: Record<string, unknown>) => string
): { label: string; badgeClass: string; stripeClass: string; isDriveThru: boolean } {
    if (channel === 'DRIVE_THRU') {
        return {
            label: tk('channel_drive_thru'),
            badgeClass: 'bg-red-100 border-red-400 text-red-950',
            stripeClass: 'border-l-red-600',
            isDriveThru: true,
        }
    }
    if (channel === 'FOR_HERE') {
        return {
            label: tk('channel_for_here'),
            badgeClass: 'bg-emerald-100 border-emerald-400 text-emerald-950',
            stripeClass: 'border-l-emerald-600',
            isDriveThru: false,
        }
    }
    if (channel === 'KIOSK') {
        return {
            label: tk('channel_kiosk'),
            badgeClass: 'bg-sky-100 border-sky-400 text-sky-950',
            stripeClass: 'border-l-sky-500',
            isDriveThru: false,
        }
    }
    if (channel === 'DOORDASH') {
        return {
            label: tk('channel_doordash'),
            badgeClass: 'bg-orange-100 border-orange-400 text-orange-950',
            stripeClass: 'border-l-orange-500',
            isDriveThru: false,
        }
    }
    if (channel === 'UBER_EATS') {
        return {
            label: tk('channel_uber'),
            badgeClass: 'bg-green-100 border-green-500 text-green-950',
            stripeClass: 'border-l-green-600',
            isDriveThru: false,
        }
    }
    if (channel === 'GRUBHUB') {
        return {
            label: tk('channel_grubhub'),
            badgeClass: 'bg-purple-100 border-purple-400 text-purple-950',
            stripeClass: 'border-l-purple-600',
            isDriveThru: false,
        }
    }
    if (channel === 'APP') {
        return {
            label: 'APP',
            badgeClass: 'bg-indigo-100 border-indigo-400 text-indigo-950',
            stripeClass: 'border-l-indigo-600',
            isDriveThru: false,
        }
    }
    if (channel === 'OTHER') {
        return {
            label: customLabel || (isEs ? 'ORDEN' : 'ORDER'),
            badgeClass: 'bg-slate-100 border-slate-400 text-slate-900',
            stripeClass: 'border-l-slate-500',
            isDriveThru: false,
        }
    }
    return {
        label: tk('channel_to_go'),
        badgeClass: 'bg-blue-100 border-blue-400 text-blue-950',
        stripeClass: 'border-l-blue-600',
        isDriveThru: false,
    }
}

function normalizeStage(raw: string | null | undefined, isDt: boolean): DriveThruStage {
    const clean = String(raw || '').trim().toUpperCase()
    if (
        clean === 'SPEAKER_PREFIRE' ||
        clean === 'IN_CAR_QUEUE' ||
        clean === 'AT_PAY_WINDOW' ||
        clean === 'READY_FOR_WINDOW' ||
        clean === 'PULLED_FORWARD' ||
        clean === 'COMPLETED'
    ) {
        return clean
    }
    return isDt ? 'IN_CAR_QUEUE' : 'COMPLETED'
}

export default function GavilanPosKdsPage() {
    const { language, setLanguage, t } = useLanguage()
    const isEs = language === 'es'
    const tk = useCallback((k: string, o?: Record<string, unknown>) => t(`gavilan_pos.kds.${k}`, o), [t])

    // Persistent KDS configuration
    const [config, setConfig] = useState<KdsConfig>(() => ({ ...DEFAULT_KDS_CONFIG }))
    const [configHydrated, setConfigHydrated] = useState(false)
    const [stores, setStores] = useState<KdsStoreInfo[]>(FALLBACK_STORES)
    const [rawOrders, setRawOrders] = useState<RawPosOrder[]>([])

    // Live connection, polling, Realtime Broadcast, wake lock & Guardian telemetry
    const [isOnline, setIsOnline] = useState(true)
    const [authExpired, setAuthExpired] = useState(false)
    const [isPolling, setIsPolling] = useState(false)
    const [initialLoaded, setInitialLoaded] = useState(false)
    const [realtimeConnected, setRealtimeConnected] = useState(false)
    const [edgeHubConnected, setEdgeHubConnected] = useState(false)
    const [edgeHubPendingSync, setEdgeHubPendingSync] = useState(0)
    const [retryingOnline, setRetryingOnline] = useState(false)
    const [deadHoursMode, setDeadHoursMode] = useState(false)
    const [wakeLockActive, setWakeLockActive] = useState(false)
    const [nativeInfo, setNativeInfo] = useState<NativeAndroidDeviceInfo | null>(null)
    const [guardianStatus, setGuardianStatus] = useState<GuardianStatusInfo | null>(null)
    const wakeLockRef = useRef<any>(null)
    const sessionMountedMsRef = useRef<number>(Date.now())

    // UI state
    const [viewMode, setViewMode] = useState<'active' | 'completed'>('active')
    const [settingsOpen, setSettingsOpen] = useState(false)
    const [recalledOrderIds, setRecalledOrderIds] = useState<Set<string>>(() => new Set())
    const [busyOrderKey, setBusyOrderKey] = useState<string | null>(null)
    const [recallBusy, setRecallBusy] = useState(false)
    const [notice, setNotice] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null)
    const [nowMs, setNowMs] = useState<number>(() => Date.now())
    const [dtManualOrderKeys, setDtManualOrderKeys] = useState<string[]>([])
    const [armedBumpTicketKey, setArmedBumpTicketKey] = useState<string | null>(null)
    const lastTicketTapRef = useRef<Map<string, number>>(new Map())
    const armedBumpTimerRef = useRef<number | null>(null)

    useEffect(() => {
        return () => {
            if (armedBumpTimerRef.current) window.clearTimeout(armedBumpTimerRef.current)
        }
    }, [])

    // Drive-Off modal state (DT_WINDOW)
    const [driveOffTarget, setDriveOffTarget] = useState<KdsDisplayTicket | null>(null)
    const [driveOffPin, setDriveOffPin] = useState('')
    const [driveOffNeedsPin, setDriveOffNeedsPin] = useState(false)
    const [driveOffError, setDriveOffError] = useState<string | null>(null)
    const [driveOffBusy, setDriveOffBusy] = useState(false)

    // Anti-premature-bump confirmation modal for extended-prep orders (Fiesta Platters 60/90m, >=2 Ollas 40m)
    const [earlyBumpTarget, setEarlyBumpTarget] = useState<{
        ticket: KdsDisplayTicket
        guard: KdsEarlyBumpGuardResult
    } | null>(null)

    // Audio chime new-ticket tracking (station-filtered!)
    const seenOrderKeysRef = useRef<Set<string>>(new Set())
    const initialLoadDoneRef = useRef<boolean>(false)
    const audioEnabledRef = useRef<boolean>(true)
    audioEnabledRef.current = config.audioEnabled
    const activeStationForChimeRef = useRef<KdsStationId>(config.station)
    activeStationForChimeRef.current = config.station
    const excludeDtExpoRef = useRef<boolean>(config.excludeDriveThruOnExpo)
    excludeDtExpoRef.current = config.excludeDriveThruOnExpo

    // Realtime Broadcast fast-sync refs (<500ms cross-screen sync + polling backoff)
    const clientInstanceIdRef = useRef<string>(`kds-${Math.random().toString(36).slice(2, 10)}`)
    const realtimeConnectedRef = useRef<boolean>(false)
    realtimeConnectedRef.current = realtimeConnected
    const realtimeChannelRef = useRef<any>(null)

    // Local stack of recently bumped orders (preserves previousStage for PULLED_FORWARD recall!)
    const recentBumpedStackRef = useRef<
        Array<{
            orderId: string
            clientOrderId: string
            orderNumber: number
            storeNumber: number
            previousStage?: DriveThruStage
        }>
    >([])
    const backoffUntilMsRef = useRef<number>(0)
    const inFlightPollRef = useRef<boolean>(false)
    const activeAbortRef = useRef<AbortController | null>(null)

    const refreshNativeDiagnostics = useCallback(() => {
        setNativeInfo(readNativeAndroidDeviceInfo())
        setGuardianStatus(readNativeGuardianStatus())
    }, [])

    // ------------------------------------------------------------------ hydrate config + URL params + native APK info
    useEffect(() => {
        const stored = loadKdsConfig()
        const params = new URLSearchParams(window.location.search)
        const next: KdsConfig = { ...stored }

        const qStation = normalizeKdsStationParam(params.get('station') || params.get('mode'))
        const qStore = Number(params.get('store') || params.get('storeNumber'))
        const qTv = params.get('tv')
        const qExcludeDt = params.get('excludeDt')
        if (qStation) next.station = qStation
        if (Number.isInteger(qStore) && qStore >= 1 && qStore <= 30) next.storeNumber = qStore
        if (qTv === '1' || qTv === 'true') next.tvMode = true
        if (qExcludeDt === '1' || qExcludeDt === 'true') next.excludeDriveThruOnExpo = true

        setConfig(next)
        saveKdsConfig(next)
        setDtManualOrderKeys(loadDtManualQueueOrder(next.storeNumber))
        setConfigHydrated(true)
        sessionMountedMsRef.current = Date.now()
        refreshNativeDiagnostics()

        try {
            const cachedStores = window.localStorage.getItem(KDS_STORES_CACHE_KEY)
            if (cachedStores) {
                const parsed = JSON.parse(cachedStores)
                if (Array.isArray(parsed) && parsed.length > 0) setStores(parsed)
            }
        } catch {
            // ignore
        }

        setIsOnline(typeof navigator !== 'undefined' ? navigator.onLine : true)
        const onOnline = () => setIsOnline(true)
        const onOffline = () => setIsOnline(false)
        window.addEventListener('online', onOnline)
        window.addEventListener('offline', onOffline)
        return () => {
            window.removeEventListener('online', onOnline)
            window.removeEventListener('offline', onOffline)
        }
    }, [refreshNativeDiagnostics])

    // ------------------------------------------------------------------ 1-second visual clock tick for live SLA/SOS timers
    useEffect(() => {
        const id = setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
                setNowMs(Date.now())
            }
        }, 1000)
        return () => clearInterval(id)
    }, [])

    // ------------------------------------------------------------------ auto-dismiss notice banner
    useEffect(() => {
        if (!notice) return
        const id = setTimeout(() => setNotice(null), 5000)
        return () => clearTimeout(id)
    }, [notice])

    // ------------------------------------------------------------------ Screen Wake Lock API (keeps KDS tablet awake 24/7)
    useEffect(() => {
        let cancelled = false
        const acquire = async () => {
            try {
                const wlApi = (navigator as any)?.wakeLock
                if (!wlApi || document.visibilityState !== 'visible') return
                const sentinel = await wlApi.request('screen')
                if (cancelled) {
                    await sentinel.release().catch(() => {})
                    return
                }
                wakeLockRef.current = sentinel
                setWakeLockActive(true)
                sentinel.addEventListener?.('release', () => {
                    if (!cancelled) setWakeLockActive(false)
                })
            } catch {
                setWakeLockActive(false)
            }
        }
        void acquire()
        const onVis = () => {
            if (document.visibilityState === 'visible') void acquire()
        }
        document.addEventListener('visibilitychange', onVis)
        return () => {
            cancelled = true
            document.removeEventListener('visibilitychange', onVis)
            wakeLockRef.current?.release?.().catch(() => {})
        }
    }, [])

    // ------------------------------------------------------------------ lightweight KDS overview fetch (?view=kds&store=<n>)
    const storeNumberRef = useRef(config.storeNumber)
    storeNumberRef.current = config.storeNumber

    const fetchKdsOverview = useCallback(async (manual = false) => {
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible' && !manual) return
        if (inFlightPollRef.current && !manual) return
        if (!manual && Date.now() < backoffUntilMsRef.current) return

        if (activeAbortRef.current) {
            activeAbortRef.current.abort()
        }
        const { controller, signal, cleanup } = createTimedAbortController(15_000)
        activeAbortRef.current = controller
        inFlightPollRef.current = true
        setIsPolling(true)
        setDeadHoursMode(isCaliforniaDeadHours())

        try {
            const url = `/api/gavilan-pos/overview?view=kds&store=${encodeURIComponent(String(storeNumberRef.current))}`
            const res = await fetch(url, {
                cache: 'no-store',
                credentials: 'include',
                headers: getPosAuthHeaders(false),
                signal,
            })

            if (res.status === 401 || res.status === 403) {
                setAuthExpired(true)
                backoffUntilMsRef.current = Date.now() + KDS_POLL_ERROR_BACKOFF_MS
                return
            }
            if (res.status === 521 || res.status === 522 || res.status === 524) {
                setIsOnline(false)
                backoffUntilMsRef.current = Date.now() + KDS_POLL_ERROR_BACKOFF_MS
                return
            }
            if (!res.ok) return

            setIsOnline(true)
            setAuthExpired(false)
            const activeHubUrlOnline = normalizeEdgeHubUrl(loadTerminalConfig().edgeHubUrl || getSavedEdgeHubUrl())
            if (activeHubUrlOnline) {
                void checkEdgeHubHealth(activeHubUrlOnline).then(h => {
                    setEdgeHubConnected(h.ok)
                    setEdgeHubPendingSync(h.ok ? Number(h.pendingSyncCount || 0) : 0)
                })
            } else {
                setEdgeHubPendingSync(0)
            }
            backoffUntilMsRef.current = 0
            const data = await res.json()

            if (Array.isArray(data?.stores) && data.stores.length > 0) {
                const mapped: KdsStoreInfo[] = data.stores.map((s: any) => ({
                    id: String(s.id || s.storeNumber),
                    storeNumber: Number(s.storeNumber),
                    name: String(s.name || `Store ${s.storeNumber}`),
                }))
                setStores(mapped)
                try {
                    window.localStorage.setItem(KDS_STORES_CACHE_KEY, JSON.stringify(mapped))
                } catch {
                    // ignore
                }
            }

            const incomingOrders: RawPosOrder[] | null = Array.isArray(data?.orders)
                ? data.orders
                : Array.isArray(data?.rawOrders)
                    ? data.rawOrders
                    : null

            if (incomingOrders) {
                // Detect genuinely new active orders AFTER config.station filter (zero Drive-Thru <-> Counter sound collision!)
                const newlyArrivedRelevant: RawPosOrder[] = []
                for (const o of incomingOrders) {
                    const k = String(o.id || o.client_order_id || '')
                    if (!k) continue
                    const scopedKey = `${storeNumberRef.current}::${k}`
                    if (!seenOrderKeysRef.current.has(scopedKey)) {
                        if (
                            initialLoadDoneRef.current &&
                            Number(o.store_number || storeNumberRef.current) === storeNumberRef.current &&
                            isOrderRelevantForStation(o, activeStationForChimeRef.current, excludeDtExpoRef.current)
                        ) {
                            newlyArrivedRelevant.push(o)
                        }
                    }
                    seenOrderKeysRef.current.add(scopedKey)
                }
                initialLoadDoneRef.current = true
                const chimeKind = resolveChimeKindForOrders(newlyArrivedRelevant)
                if (chimeKind && audioEnabledRef.current) {
                    playGentleKdsChime(chimeKind)
                }
                setRawOrders(incomingOrders)
            }
        } catch (err: any) {
            // Ignore deliberate abort when a newer fetch supersedes an older in-flight poll
            if (err?.name === 'AbortError' && activeAbortRef.current !== controller) {
                return
            }
            setIsOnline(false)
            // Offline fallback: hydrate KDS tickets directly from Store Edge Hub LAN (<2ms SQLite WAL!)
            const activeHubUrl = normalizeEdgeHubUrl(loadTerminalConfig().edgeHubUrl || getSavedEdgeHubUrl())
            if (activeHubUrl) {
                const [hubFeed, hubHealth] = await Promise.all([
                    fetchKdsOrdersFromEdgeHub(activeHubUrl, storeNumberRef.current),
                    checkEdgeHubHealth(activeHubUrl),
                ])
                setEdgeHubConnected(hubHealth.ok)
                setEdgeHubPendingSync(hubHealth.ok ? Number(hubHealth.pendingSyncCount || 0) : 0)
                if (hubFeed.ok) {
                    setRawOrders(hubFeed.orders as RawPosOrder[])
                }
            }
        } finally {
            cleanup()
            if (activeAbortRef.current === controller) {
                activeAbortRef.current = null
            }
            inFlightPollRef.current = false
            setIsPolling(false)
            setInitialLoaded(true)
        }
    }, [])

    const broadcastKdsSync = useCallback((action: string, extra?: Record<string, unknown>) => {
        const msg = {
            action,
            storeNumber: storeNumberRef.current,
            sourceId: clientInstanceIdRef.current,
            ts: Date.now(),
            ...(extra || {}),
        }
        try {
            realtimeChannelRef.current?.send({
                type: 'broadcast',
                event: 'kds_sync',
                payload: msg,
            })
        } catch {
            // non-blocking realtime broadcast
        }
        try {
            if (typeof BroadcastChannel !== 'undefined') {
                const bc = new BroadcastChannel('gavilan_pos_lan_v1')
                bc.postMessage(msg)
                bc.close()
            }
        } catch {
            // non-blocking same-device broadcast
        }
    }, [])

    // Reload persisted manual DT car-queue order when switching stores
    useEffect(() => {
        if (!configHydrated) return
        setDtManualOrderKeys(loadDtManualQueueOrder(config.storeNumber))
    }, [configHydrated, config.storeNumber])

    // Store Edge Hub LAN WebSocket (<3ms real-time KDS sync even when store internet is 100% unplugged!)
    useEffect(() => {
        if (!configHydrated) return
        const activeHubUrl = normalizeEdgeHubUrl(loadTerminalConfig().edgeHubUrl || getSavedEdgeHubUrl())
        if (!activeHubUrl) {
            setEdgeHubConnected(false)
            return
        }
        return subscribeEdgeHubWebSocket(activeHubUrl, {
            storeNumber: config.storeNumber,
            role: config.station,
            onStatusChange: (connected) => setEdgeHubConnected(connected),
            onEvent: (ev) => {
                if ((ev.type === 'ORDER_UPSERT' || ev.type === 'ORDER_UPDATED') && ev.order) {
                    const ord = ev.order as RawPosOrder
                    const ordKey = String(ord.client_order_id || ord.id || '')
                    if (!ordKey) return
                    setRawOrders(prev => {
                        const idx = prev.findIndex(o => String(o.client_order_id || o.id || '') === ordKey)
                        if (idx >= 0) {
                            const next = [...prev]
                            next[idx] = { ...next[idx], ...ord }
                            return next
                        }
                        if (audioEnabledRef.current && isOrderRelevantForStation(ord, activeStationForChimeRef.current, excludeDtExpoRef.current)) {
                            const chimeKind = resolveChimeKindForOrders([ord])
                            if (chimeKind) playGentleKdsChime(chimeKind)
                        }
                        return [ord, ...prev]
                    })
                }
            },
        })
    }, [configHydrated, config.storeNumber, config.station])

    // Supabase Realtime Broadcast (<500ms cross-device KDS sync) + adaptive polling backoff (20s subscribed / 5s fallback / 60s dead hours)
    useEffect(() => {
        if (!configHydrated) return
        let cancelled = false
        let timerId: ReturnType<typeof setTimeout> | null = null
        let rtDebounceId: ReturnType<typeof setTimeout> | null = null

        const triggerFastSyncFetch = () => {
            if (cancelled) return
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            if (rtDebounceId) clearTimeout(rtDebounceId)
            rtDebounceId = setTimeout(() => {
                if (!cancelled && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
                    void fetchKdsOverview(false)
                }
            }, 150)
        }

        const scheduleNext = () => {
            if (cancelled) return
            if (timerId) clearTimeout(timerId)
            const now = Date.now()
            const delayMs =
                backoffUntilMsRef.current > now
                    ? Math.max(15_000, backoffUntilMsRef.current - now)
                    : isCaliforniaDeadHours()
                        ? KDS_POLL_DEAD_HOURS_MS
                        : realtimeConnectedRef.current
                            ? KDS_POLL_REALTIME_BACKOFF_MS
                            : KDS_POLL_ACTIVE_MS
            timerId = setTimeout(async () => {
                if (cancelled) return
                if (typeof document === 'undefined' || document.visibilityState === 'visible') {
                    await fetchKdsOverview(false)
                }
                scheduleNext()
            }, delayMs)
        }

        void fetchKdsOverview(true).finally(() => scheduleNext())

        const onVis = () => {
            if (cancelled) return
            if (document.visibilityState === 'visible') {
                setNowMs(Date.now())
                void fetchKdsOverview(false)
            }
        }
        document.addEventListener('visibilitychange', onVis)

        let bc: BroadcastChannel | null = null
        try {
            if (typeof BroadcastChannel !== 'undefined') {
                bc = new BroadcastChannel('gavilan_pos_lan_v1')
                bc.onmessage = (ev: MessageEvent) => {
                    if (cancelled) return
                    const data = ev?.data
                    if (data?.sourceId === clientInstanceIdRef.current) return
                    if (Array.isArray(data?.dtQueueOrder) && Number(data?.storeNumber) === config.storeNumber) {
                        setDtManualOrderKeys(data.dtQueueOrder)
                        saveDtManualQueueOrder(config.storeNumber, data.dtQueueOrder)
                    }
                    triggerFastSyncFetch()
                }
            }
        } catch {
            // ignore
        }

        let rtChannel: any = null
        try {
            rtChannel = supabase
                .channel(`gavilan_pos_kds_store_${config.storeNumber}`, {
                    config: { broadcast: { self: false } },
                })
                .on('broadcast', { event: 'kds_sync' }, ({ payload }: { payload: any }) => {
                    if (cancelled) return
                    if (payload?.sourceId === clientInstanceIdRef.current) return
                    if (Array.isArray(payload?.dtQueueOrder) && Number(payload?.storeNumber) === config.storeNumber) {
                        setDtManualOrderKeys(payload.dtQueueOrder)
                        saveDtManualQueueOrder(config.storeNumber, payload.dtQueueOrder)
                    }
                    triggerFastSyncFetch()
                })
                .on('broadcast', { event: 'order_created' }, () => triggerFastSyncFetch())
                .on('broadcast', { event: 'order_updated' }, () => triggerFastSyncFetch())
                .subscribe((status: string) => {
                    if (cancelled) return
                    const subscribed = status === 'SUBSCRIBED'
                    realtimeConnectedRef.current = subscribed
                    setRealtimeConnected(subscribed)
                })
            realtimeChannelRef.current = rtChannel
        } catch {
            realtimeConnectedRef.current = false
            setRealtimeConnected(false)
        }

        return () => {
            cancelled = true
            if (timerId) clearTimeout(timerId)
            if (rtDebounceId) clearTimeout(rtDebounceId)
            if (activeAbortRef.current) activeAbortRef.current.abort()
            document.removeEventListener('visibilitychange', onVis)
            try {
                bc?.close()
            } catch {
                // ignore
            }
            if (rtChannel) {
                realtimeChannelRef.current = null
                realtimeConnectedRef.current = false
                setRealtimeConnected(false)
                try {
                    void supabase.removeChannel(rtChannel)
                } catch {
                    // ignore
                }
            }
        }
    }, [configHydrated, config.storeNumber, fetchKdsOverview])

    const updateConfig = useCallback((patch: Partial<KdsConfig>) => {
        setConfig(prev => {
            const next = { ...prev, ...patch }
            saveKdsConfig(next)
            return next
        })
    }, [])

    // ------------------------------------------------------------------ map raw orders to display tickets
    const mapOrderToTicket = useCallback(
        (o: RawPosOrder, stationFilter: KdsStationId): KdsDisplayTicket | null => {
            const orderId = String(o.id || o.client_order_id || '')
            const clientOrderId = String(o.client_order_id || o.id || '')
            if (!orderId) return null

            const resolvedChannel = resolveDiningChannel(o.dining_option)
            const isDt = resolvedChannel.channel === 'DRIVE_THRU'
            if (isDriveThruStation(stationFilter) && !isDt) return null

            const allItems: KdsOrderItem[] = Array.isArray(o.items)
                ? o.items.map((it: any, idx: number) => ({
                    id: String(it?.id || `${orderId}-item-${idx}`),
                    originalIndex: idx,
                    name: String(it?.name || 'Platillo'),
                    qty: Math.max(1, Number(it?.qty || 1)),
                    unitPrice: Math.max(0, Number(it?.unitPrice ?? it?.unit_price ?? it?.price ?? 0)),
                    station: normalizeItemPrepStation(it?.station || it?.prepStation, o.station_code),
                    plate: typeof it?.plate === 'number' ? it.plate : undefined,
                    separatorGroup:
                        typeof it?.separatorGroup === 'number'
                            ? it.separatorGroup
                            : typeof it?.separator_group === 'number'
                                ? it.separator_group
                                : undefined,
                    modifiers: Array.isArray(it?.modifiers)
                        ? it.modifiers
                            .map((m: any) => normalizeKitchenModifier(m))
                            .filter((m: KdsNormalizedModifier | null): m is KdsNormalizedModifier => Boolean(m))
                        : [],
                    done: Boolean(it?.done),
                    rush: Boolean(it?.rush),
                }))
                : []

            const visibleItems =
                stationFilter === 'ALL_EXPO' || isDriveThruStation(stationFilter)
                    ? allItems
                    : allItems.filter(it => it.station === stationFilter)

            if (visibleItems.length === 0 && stationFilter !== 'ALL_EXPO') return null

            const sentAtMsRaw = resolveOrderSentTimestampMs(o, nowMs)
            const createdAtMs = o.created_at ? Date.parse(o.created_at) : sentAtMsRaw
            const validCreatedMs = Number.isFinite(createdAtMs) ? createdAtMs : sentAtMsRaw
            const bumpedAtMs = o.bumped_at ? Date.parse(o.bumped_at) : null
            const validBumpedMs = bumpedAtMs && Number.isFinite(bumpedAtMs) ? bumpedAtMs : null

            const elapsedSeconds = Math.max(0, Math.floor((nowMs - sentAtMsRaw) / 1000))
            const effectiveSentAtMs = sentAtMsRaw

            const rawColor = String(o.vehicle_color || '').trim()
            const rawType = String(o.vehicle_type || '').trim()
            const vehicleParts = [rawType, rawColor].filter(v => v && v.toUpperCase() !== 'N/A')
            const vehicleLabel = vehicleParts.length > 0 ? vehicleParts.join(' ') : null

            const stage = normalizeStage(o.drive_thru_stage, isDt)
            const readiness = computeItemReadiness(allItems, o.kds_status, stage)
            const isRush = detectOrderRushFlag(o)
            const hasPaidExtras = allItems.some(it => it.modifiers.some(m => m.isPaidExtra))

            const storeNum = Number(o.store_number || 14)
            const totalAmount = Math.max(0, Number(o.total_amount || 0))
            const taxAmount = Math.max(0, Number(o.tax_amount || 0))
            const rawSub = o.subtotal !== null && o.subtotal !== undefined ? Math.max(0, Number(o.subtotal || 0)) : 0
            const subtotal = rawSub > 0 ? rawSub : Math.max(0, Math.round((totalAmount - taxAmount) * 100) / 100)
            const taxRate =
                o.tax_rate !== null && o.tax_rate !== undefined && Number.isFinite(Number(o.tax_rate))
                    ? Math.max(0, Number(o.tax_rate))
                    : getStoreTaxRatePct(storeNum)
            const discountAmount = Math.max(0, Number(o.discount_amount || 0))

            return {
                key: orderId,
                orderId,
                clientOrderId,
                orderNumber: Number(o.order_number || 0),
                storeNumber: storeNum,
                diningOption: String(o.dining_option || 'TO_GO'),
                channel: resolvedChannel.channel,
                customChannelLabel: resolvedChannel.customLabel,
                isThirdParty: isThirdPartyDeliveryChannel(resolvedChannel.channel),
                hasPaidExtras,
                customerName: String(o.customer_name || `#${o.order_number || ''}`),
                subtotal,
                taxRate,
                taxAmount,
                discountAmount,
                totalAmount,
                paymentMethod: String(o.payment_method || ''),
                vehicleLabel,
                driveThruLane: parseDriveThruLane(o.drive_thru_lane),
                driveThruStage: stage,
                isDriveThru: isDt,
                isPendingWindowPay: isOrderPendingWindowPayment(o),
                isRush,
                readiness,
                sentAtMs: effectiveSentAtMs,
                createdAtMs: validCreatedMs,
                bumpedAtMs: validBumpedMs,
                elapsedSeconds,
                elapsedMinutes: elapsedSeconds / 60,
                allItems,
                visibleItems,
            }
        },
        [nowMs]
    )

    // Store active orders (Zero Invisible Tickets across ALL dining channels & active statuses)
    const storeActiveRawOrders = useMemo(
        () =>
            rawOrders.filter(
                o =>
                    Number(o.store_number || 14) === config.storeNumber &&
                    isActiveKdsStatus(o.kds_status, o.is_voided)
            ),
        [rawOrders, config.storeNumber]
    )

    // Store completed/bumped orders
    const storeCompletedRawOrders = useMemo(
        () =>
            rawOrders.filter(
                o =>
                    Number(o.store_number || 14) === config.storeNumber &&
                    o.kds_status === 'BUMPED' &&
                    !o.is_voided
            ),
        [rawOrders, config.storeNumber]
    )

    // Live station counts across all 7 stations
    const stationCounts = useMemo<Record<KdsStationId, number>>(() => {
        const counts: Record<KdsStationId, number> = {
            ALL_EXPO: 0,
            PARRILLA: 0,
            LINEA: 0,
            TORTILLAS: 0,
            BEBIDAS: 0,
            DT_WINDOW: 0,
            DT_PREP: 0,
        }
        for (const o of storeActiveRawOrders) {
            const items = Array.isArray(o.items) ? o.items : []
            const isDt = isDriveThruChannel(o.dining_option)
            if (!config.excludeDriveThruOnExpo || !isDt) {
                counts.ALL_EXPO += 1
            }
            if (items.length === 0) continue
            const seenStations = new Set<KdsStationId>()
            for (const it of items) {
                const st = normalizeItemPrepStation(it?.station || it?.prepStation, o.station_code)
                if (!isDt || !it?.done) {
                    seenStations.add(st)
                }
            }
            for (const st of seenStations) {
                counts[st] += 1
            }
            if (isDt) {
                const stage = normalizeStage(o.drive_thru_stage, true)
                const rd = computeItemReadiness(items, o.kds_status, stage)
                if (stage !== 'COMPLETED') {
                    counts.DT_WINDOW += 1
                    if (stage !== 'READY_FOR_WINDOW' && o.kds_status !== 'DT_READY' && !(rd.totalItems > 0 && rd.allReady)) {
                        counts.DT_PREP += 1
                    }
                }
            }
        }
        return counts
    }, [storeActiveRawOrders, config.excludeDriveThruOnExpo])

    // Active tickets filtered & ordered per active station
    const activeTickets = useMemo(() => {
        return storeActiveRawOrders
            .filter(o => {
                if (config.station === 'ALL_EXPO' && config.excludeDriveThruOnExpo && isDriveThruChannel(o.dining_option)) {
                    return false
                }
                if (config.station === 'DT_WINDOW') {
                    return isDriveThruChannel(o.dining_option) && normalizeStage(o.drive_thru_stage, true) !== 'COMPLETED'
                }
                if (config.station === 'DT_PREP') {
                    const st = normalizeStage(o.drive_thru_stage, true)
                    const rd = computeItemReadiness(o.items, o.kds_status, st)
                    return (
                        isDriveThruChannel(o.dining_option) &&
                        st !== 'READY_FOR_WINDOW' &&
                        st !== 'COMPLETED' &&
                        o.kds_status !== 'DT_READY' &&
                        !(rd.totalItems > 0 && rd.allReady)
                    )
                }
                return true
            })
            .map(o => mapOrderToTicket(o, config.station))
            .filter((tkt): tkt is KdsDisplayTicket => {
                if (!tkt) return false
                // Dining-room prep stations hide Drive-Thru orders once all items belonging to THIS station are marked done
                if (
                    tkt.isDriveThru &&
                    config.station !== 'ALL_EXPO' &&
                    !isDriveThruStation(config.station) &&
                    tkt.visibleItems.every(it => it.done)
                ) {
                    return false
                }
                return true
            })
            .sort((a, b) => compareKdsTicketsFifo(a, b, config.station, dtManualOrderKeys))
    }, [storeActiveRawOrders, config.station, config.excludeDriveThruOnExpo, dtManualOrderKeys, mapOrderToTicket])

    // In DT_WINDOW, split Main Car Queue vs Pulled Forward Strip
    const dtMainQueueTickets = useMemo(
        () => (config.station === 'DT_WINDOW' ? activeTickets.filter(t => t.driveThruStage !== 'PULLED_FORWARD') : activeTickets),
        [config.station, activeTickets]
    )
    const dtPulledForwardTickets = useMemo(
        () => (config.station === 'DT_WINDOW' ? activeTickets.filter(t => t.driveThruStage === 'PULLED_FORWARD') : []),
        [config.station, activeTickets]
    )

    // Completed tickets
    const completedTickets = useMemo(() => {
        return storeCompletedRawOrders
            .map(o => mapOrderToTicket(o, config.station))
            .filter((tkt): tkt is KdsDisplayTicket => Boolean(tkt))
            .sort((a, b) => (b.bumpedAtMs || b.createdAtMs) - (a.bumpedAtMs || a.createdAtMs))
            .slice(0, 24)
    }, [storeCompletedRawOrders, config.station, mapOrderToTicket])

    // Live ALL DAY aggregated counts (grouped by item + sub-grouped by modifiers)
    const allDayEntries = useMemo(
        () => aggregateAllDayWithModifiers(activeTickets, true, isEs ? 'Estándar' : 'Standard'),
        [activeTickets, isEs]
    )
    const allDayTotalUnits = useMemo(
        () => allDayEntries.reduce((sum, entry) => sum + entry.qty, 0),
        [allDayEntries]
    )

    // Average SOS / ticket prep seconds across active station (zero-division safe)
    const avgActiveSosSec = useMemo(() => {
        if (activeTickets.length === 0) return 0
        const sum = activeTickets.reduce((acc, tkt) => acc + tkt.elapsedSeconds, 0)
        return Math.round(sum / activeTickets.length)
    }, [activeTickets])

    // ------------------------------------------------------------------ shared POST helper (Cloud + Store Edge Hub LAN failover)
    const postKdsMutation = useCallback(async (body: Record<string, unknown>) => {
        const activeHubUrl = normalizeEdgeHubUrl(loadTerminalConfig().edgeHubUrl || getSavedEdgeHubUrl())
        const actionName = String(body.action || '')
        let edgeOk = false
        if (activeHubUrl && actionName) {
            const edgeRes = await dispatchActionToEdgeHub(activeHubUrl, actionName, body)
            edgeOk = edgeRes.ok
        }
        try {
            const res = await fetch('/api/gavilan-pos/overview', {
                method: 'POST',
                credentials: 'include',
                headers: getPosAuthHeaders(true),
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify(body),
            })
            const data = await res.json().catch(() => ({}))
            return { ok: res.ok && Boolean(data?.ok), status: res.status, data }
        } catch {
            // Internet down: if Store Edge Hub LAN accepted the mutation, keep kitchen 100% running!
            if (edgeOk) {
                return { ok: true, status: 200, data: { ok: true, source: 'EDGE_HUB_LAN' } }
            }
            return { ok: false, status: 0, data: { error: 'Sin conexión a internet ni Store Edge Hub LAN.' } }
        }
    }, [])

    // ------------------------------------------------------------------ Item-level ready toggle (uses true originalIndex + itemId!)
    const handleToggleItemReady = useCallback(
        async (ticket: KdsDisplayTicket, item: KdsOrderItem) => {
            const nextDone = !item.done
            const prevSnapshot = rawOrders
            setRawOrders(prev =>
                prev.map(o => {
                    const match =
                        (o.id && o.id === ticket.orderId) ||
                        (o.client_order_id && o.client_order_id === ticket.clientOrderId)
                    if (!match || !Array.isArray(o.items)) return o
                    const hasId = o.items.some((x: any) => String(x?.id || '') === item.id)
                    return {
                        ...o,
                        items: o.items.map((it: any, idx: number) => {
                            const isTarget = hasId ? String(it?.id || '') === item.id : idx === item.originalIndex
                            return isTarget ? { ...it, done: nextDone } : it
                        }),
                    }
                })
            )

            const res = await postKdsMutation({
                action: 'TOGGLE_KDS_ITEM_READY',
                orderId: ticket.orderId,
                clientOrderId: ticket.clientOrderId,
                orderNumber: ticket.orderNumber,
                itemId: item.id,
                itemIndex: item.originalIndex,
                done: nextDone,
            })
            if (!res.ok) {
                setRawOrders(prevSnapshot)
                setNotice({ tone: 'err', text: res.data?.error || tk('notice_error') })
                return
            }
            broadcastKdsSync('TOGGLE_KDS_ITEM_READY')
        },
        [rawOrders, postKdsMutation, broadcastKdsSync, tk]
    )

    // ------------------------------------------------------------------ DT_PREP "LISTO PARA VENTANILLA" (keeps car alive on DT_WINDOW!)
    const handleMarkDtPrepReady = useCallback(
        async (ticket: KdsDisplayTicket) => {
            if (busyOrderKey === ticket.key) return
            setBusyOrderKey(ticket.key)
            const prevSnapshot = rawOrders

            setRawOrders(prev =>
                prev.map(o =>
                    (o.id && o.id === ticket.orderId) ||
                    (o.client_order_id && o.client_order_id === ticket.clientOrderId)
                        ? {
                            ...o,
                            kds_status: 'IN_PREP',
                            drive_thru_stage: o.drive_thru_stage === 'PULLED_FORWARD' ? 'PULLED_FORWARD' : 'READY_FOR_WINDOW',
                            items: Array.isArray(o.items) ? o.items.map((it: any) => ({ ...it, done: true })) : o.items,
                        }
                        : o
                )
            )

            try {
                const res = await postKdsMutation({
                    action: 'MARK_DT_PREP_READY',
                    orderId: ticket.orderId,
                    clientOrderId: ticket.clientOrderId,
                    orderNumber: ticket.orderNumber,
                    prepSeconds: Math.max(15, ticket.elapsedSeconds),
                })
                if (!res.ok) {
                    setRawOrders(prevSnapshot)
                    setNotice({ tone: 'err', text: res.data?.error || tk('notice_error') })
                    return
                }
                setNotice({ tone: 'ok', text: tk('notice_dt_ready', { num: ticket.orderNumber }) })
                broadcastKdsSync('MARK_DT_PREP_READY')
            } finally {
                setBusyOrderKey(null)
            }
        },
        [busyOrderKey, rawOrders, postKdsMutation, broadcastKdsSync, tk]
    )

    // ------------------------------------------------------------------ Drive-Thru Window Stage Transitions (AT_PAY_WINDOW / PULLED_FORWARD / PAID)
    const handleSetDtStage = useCallback(
        async (ticket: KdsDisplayTicket, nextStage: DriveThruStage) => {
            if (busyOrderKey === ticket.key) return
            setBusyOrderKey(ticket.key)
            const prevSnapshot = rawOrders

            setRawOrders(prev =>
                prev.map(o =>
                    (o.id && o.id === ticket.orderId) ||
                    (o.client_order_id && o.client_order_id === ticket.clientOrderId)
                        ? { ...o, drive_thru_stage: nextStage }
                        : o
                )
            )

            try {
                const res = await postKdsMutation({
                    action: 'SET_DT_STAGE',
                    orderId: ticket.orderId,
                    clientOrderId: ticket.clientOrderId,
                    orderNumber: ticket.orderNumber,
                    driveThruStage: nextStage,
                })
                if (!res.ok) {
                    setRawOrders(prevSnapshot)
                    setNotice({ tone: 'err', text: res.data?.error || tk('notice_error') })
                    return
                }
                setNotice({
                    tone: 'ok',
                    text: nextStage === 'PULLED_FORWARD'
                        ? tk('notice_dt_pulled', { num: ticket.orderNumber })
                        : tk('notice_dt_window', { num: ticket.orderNumber }),
                })
                broadcastKdsSync('SET_DT_STAGE')
            } finally {
                setBusyOrderKey(null)
            }
        },
        [busyOrderKey, rawOrders, postKdsMutation, broadcastKdsSync, tk]
    )

    // Build full TP200_80MM customer receipt (plus optional RJ12 cash drawer kick) for DT_WINDOW
    const printDtWindowCustomerReceipt = useCallback(
        async (
            ticket: KdsDisplayTicket,
            method: 'CASH' | 'CARD_NFC' | 'EBT_FOOD' | string,
            overrides?: { subtotal: number; taxRatePct: number; taxAmount: number; totalAmount: number; openDrawer: boolean }
        ): Promise<boolean> => {
            try {
                const termCfg = loadTerminalConfig()
                if (termCfg.printerTransport === 'NONE') return false
                const storeInfo = stores.find(s => s.storeNumber === ticket.storeNumber)
                const storeName = storeInfo?.name || `Store ${ticket.storeNumber}`
                const receiptLines: RegisterCartLine[] = ticket.allItems.map(it => ({
                    id: it.id,
                    guid: it.id,
                    name: it.name,
                    unitPrice: it.unitPrice,
                    qty: it.qty,
                    prepStation: mapStationToPrepStation(it.station),
                    plate: it.plate,
                    separatorGroup: it.separatorGroup,
                    modifiers: it.modifiers.map(m => ({
                        name: m.baseLabel || m.cleanLabel,
                        price: m.price,
                        isAlert: m.isAlert,
                    })),
                }))
                const sub = overrides ? overrides.subtotal : ticket.subtotal
                const taxRatePct = overrides ? overrides.taxRatePct : ticket.taxRate
                const taxAmt = overrides ? overrides.taxAmount : ticket.taxAmount
                const totalAmt = overrides ? overrides.totalAmount : ticket.totalAmount
                const upperMethod = String(method || '').toUpperCase()
                const tenderLabel =
                    upperMethod === 'CASH'
                        ? isEs
                            ? 'EFECTIVO'
                            : 'CASH'
                        : upperMethod === 'EBT_FOOD' || upperMethod === 'EBT_CALFRESH'
                            ? 'EBT CALFRESH (0.00% TAX)'
                            : isEs
                                ? 'TARJETA / NFC'
                                : 'CARD / NFC'

                const res = await dispatchHardwarePrint({
                    config: termCfg,
                    payload: {
                        profile: 'TP200_80MM',
                        terminalLabel: 'DT WINDOW',
                        storeName,
                        orderNumber: ticket.orderNumber,
                        diningOption: 'DRIVE-THRU',
                        customerName: ticket.customerName,
                        vehicleLabel: ticket.vehicleLabel || undefined,
                        lines: receiptLines,
                        rawSubtotal: Math.round((sub + ticket.discountAmount) * 100) / 100,
                        totalDiscount: ticket.discountAmount,
                        subtotal: sub,
                        taxRatePct,
                        taxAmount: taxAmt,
                        totalAmount: totalAmt,
                        tenderLabel,
                        isRush: ticket.isRush,
                        openDrawer: overrides ? overrides.openDrawer : false,
                    },
                    authHeaders: getPosAuthHeaders(false),
                })
                return res.ok
            } catch {
                return false
            }
        },
        [stores, isEs]
    )

    const handleMarkDtPaid = useCallback(
        async (ticket: KdsDisplayTicket, method: 'CASH' | 'CARD_NFC' | 'EBT_FOOD') => {
            if (busyOrderKey === ticket.key) return
            setBusyOrderKey(ticket.key)
            const prevSnapshot = rawOrders

            // CA EBT CalFresh RMP: 0.00% tax exemption recalculation at Drive-Thru Window
            const fallbackRate = ticket.taxRate > 0 ? ticket.taxRate : getStoreTaxRatePct(ticket.storeNumber)
            const ebtSubtotal =
                ticket.subtotal > 0
                    ? Math.round(ticket.subtotal * 100) / 100
                    : Math.round((ticket.totalAmount / (1 + fallbackRate / 100)) * 100) / 100
            const nextSubtotal = method === 'EBT_FOOD' ? ebtSubtotal : ticket.subtotal
            const nextTaxRate = method === 'EBT_FOOD' ? 0 : ticket.taxRate
            const nextTaxAmount = method === 'EBT_FOOD' ? 0 : ticket.taxAmount
            const nextTotal = method === 'EBT_FOOD' ? ebtSubtotal : ticket.totalAmount

            setRawOrders(prev =>
                prev.map(o =>
                    (o.id && o.id === ticket.orderId) ||
                    (o.client_order_id && o.client_order_id === ticket.clientOrderId)
                        ? {
                            ...o,
                            payment_method: method,
                            payment_capture_mode: 'ONLINE_AUTH',
                            ...(method === 'EBT_FOOD'
                                ? {
                                    subtotal: nextSubtotal,
                                    tax_rate: 0,
                                    tax_amount: 0,
                                    total_amount: nextTotal,
                                }
                                : {}),
                        }
                        : o
                )
            )

            try {
                const mutationBody: Record<string, unknown> = {
                    action: 'UPDATE_DRIVETHRU_ORDER',
                    orderId: ticket.orderId,
                    clientOrderId: ticket.clientOrderId,
                    orderNumber: ticket.orderNumber,
                    paymentMethod: method,
                    paymentCaptureMode: 'ONLINE_AUTH',
                }
                if (method === 'EBT_FOOD') {
                    mutationBody.subtotal = nextSubtotal
                    mutationBody.taxRate = 0
                    mutationBody.taxAmount = 0
                    mutationBody.totalAmount = nextTotal
                }

                const res = await postKdsMutation(mutationBody)
                if (!res.ok) {
                    setRawOrders(prevSnapshot)
                    setNotice({ tone: 'err', text: res.data?.error || tk('notice_error') })
                    return
                }

                // Always print full ESC/POS customer receipt on DT_WINDOW payment (plus RJ12 drawer kick for CASH)
                await printDtWindowCustomerReceipt(ticket, method, {
                    subtotal: nextSubtotal,
                    taxRatePct: nextTaxRate,
                    taxAmount: nextTaxAmount,
                    totalAmount: nextTotal,
                    openDrawer: method === 'CASH',
                })

                broadcastKdsSync('UPDATE_DRIVETHRU_ORDER')
                setNotice({
                    tone: 'ok',
                    text:
                        method === 'CASH'
                            ? tk('notice_dt_paid_cash', { num: ticket.orderNumber })
                            : method === 'EBT_FOOD'
                                ? isEs
                                    ? `Orden #${ticket.orderNumber} cobrada con EBT CalFresh (0.00% Tax · $${nextTotal.toFixed(2)})`
                                    : `Order #${ticket.orderNumber} paid via EBT CalFresh (0.00% Tax · $${nextTotal.toFixed(2)})`
                                : tk('notice_dt_paid_card', { num: ticket.orderNumber }),
                })
            } finally {
                setBusyOrderKey(null)
            }
        },
        [busyOrderKey, rawOrders, postKdsMutation, printDtWindowCustomerReceipt, broadcastKdsSync, tk, isEs]
    )

    // ------------------------------------------------------------------ Drive-Thru Up/Down Car-Queue Reorder
    const handleMoveDtCar = useCallback(
        (targetKey: string, direction: 'up' | 'down') => {
            const currentVisibleKeys = dtMainQueueTickets.map(t => t.key)
            const nextOrder = moveDtCarInQueue(currentVisibleKeys, targetKey, direction)
            setDtManualOrderKeys(nextOrder)
            saveDtManualQueueOrder(config.storeNumber, nextOrder)
            broadcastKdsSync('DT_QUEUE_REORDER', { dtQueueOrder: nextOrder })
        },
        [dtMainQueueTickets, config.storeNumber, broadcastKdsSync]
    )

    // ------------------------------------------------------------------ Drive-Thru Drive-Off (Void + Waste Audit)
    const handleConfirmDriveOff = useCallback(async () => {
        if (!driveOffTarget || driveOffBusy) return
        setDriveOffBusy(true)
        setDriveOffError(null)
        const target = driveOffTarget
        try {
            let managerPinUsed: string | undefined
            const cleanPin = driveOffPin.trim()
            if (cleanPin) {
                const verifyRes = await fetch('/api/gavilan-pos/manager-approval', {
                    method: 'POST',
                    credentials: 'include',
                    headers: getPosAuthHeaders(true),
                    signal: AbortSignal.timeout(15_000),
                    body: JSON.stringify({
                        action: 'VERIFY',
                        pin: cleanPin,
                        approvalType: 'VOID_ORDER',
                        storeNumber: target.storeNumber,
                        orderNumber: target.orderNumber,
                        note: 'DRIVE_OFF',
                    }),
                })
                const verifyData = await verifyRes.json().catch(() => ({}))
                if (!verifyRes.ok || !verifyData?.ok) {
                    setDriveOffError(
                        verifyData?.error || (isEs ? 'PIN de gerente inválido.' : 'Invalid manager PIN.')
                    )
                    return
                }
                managerPinUsed = String(verifyData.approverName || '').trim() || undefined
            }

            const res = await postKdsMutation({
                action: 'VOID_OR_COMP_ORDER',
                orderId: target.orderId,
                clientOrderId: target.clientOrderId,
                orderNumber: target.orderNumber,
                isVoided: true,
                voidReason: 'DRIVE_OFF',
                isWaste: true,
                ...(managerPinUsed ? { managerPinUsed } : {}),
            })

            if (!res.ok) {
                if (res.status === 403) {
                    setDriveOffNeedsPin(true)
                    setDriveOffError(
                        res.data?.error ||
                            (isEs
                                ? 'Se requiere PIN de gerente para registrar Drive-Off.'
                                : 'Manager PIN required to void a Drive-Off order.')
                    )
                    return
                }
                setDriveOffError(res.data?.error || tk('notice_error'))
                return
            }

            setRawOrders(prev =>
                prev.map(o =>
                    (o.id && o.id === target.orderId) ||
                    (o.client_order_id && o.client_order_id === target.clientOrderId)
                        ? {
                            ...o,
                            is_voided: true,
                            void_reason: 'DRIVE_OFF',
                            kds_status: 'BUMPED',
                            drive_thru_stage: 'COMPLETED',
                            total_amount: 0,
                            tax_amount: 0,
                        }
                        : o
                )
            )
            broadcastKdsSync('DRIVE_OFF')
            setDriveOffTarget(null)
            setDriveOffPin('')
            setDriveOffNeedsPin(false)
            setDriveOffError(null)
            setNotice({
                tone: 'warn',
                text: isEs
                    ? `Orden #${target.orderNumber} marcada como Drive-Off (auto retirado sin pagar)`
                    : `Order #${target.orderNumber} marked as Drive-Off (car left without paying)`,
            })
        } finally {
            setDriveOffBusy(false)
        }
    }, [driveOffTarget, driveOffBusy, driveOffPin, postKdsMutation, broadcastKdsSync, tk, isEs])

    // ------------------------------------------------------------------ Priority RUSH toggle
    const handleToggleRush = useCallback(
        async (ticket: KdsDisplayTicket) => {
            if (busyOrderKey === ticket.key) return
            const nextRush = !ticket.isRush
            const prevSnapshot = rawOrders

            setRawOrders(prev =>
                prev.map(o =>
                    (o.id && o.id === ticket.orderId) ||
                    (o.client_order_id && o.client_order_id === ticket.clientOrderId)
                        ? {
                            ...o,
                            items: Array.isArray(o.items) ? o.items.map((it: any) => ({ ...it, rush: nextRush })) : o.items,
                        }
                        : o
                )
            )

            const res = await postKdsMutation({
                action: 'SET_ORDER_RUSH',
                orderId: ticket.orderId,
                clientOrderId: ticket.clientOrderId,
                orderNumber: ticket.orderNumber,
                isRush: nextRush,
            })
            if (!res.ok) {
                setRawOrders(prevSnapshot)
                setNotice({ tone: 'err', text: res.data?.error || tk('notice_error') })
                return
            }
            setNotice({
                tone: 'ok',
                text: nextRush
                    ? tk('notice_rush_on', { num: ticket.orderNumber })
                    : tk('notice_rush_off', { num: ticket.orderNumber }),
            })
            broadcastKdsSync('SET_ORDER_RUSH')
        },
        [busyOrderKey, rawOrders, postKdsMutation, broadcastKdsSync, tk]
    )

    // ------------------------------------------------------------------ BUMP_ORDER mutation (strict DT_WINDOW isolation + anti-premature-bump guard!)
    const handleBumpTicket = useCallback(
        async (ticket: KdsDisplayTicket, opts?: { forceEarlyConfirm?: boolean }) => {
            if (config.station === 'DT_PREP') {
                await handleMarkDtPrepReady(ticket)
                return
            }
            if (busyOrderKey === ticket.key) return

            // Anti-premature-bump guard (prevents 5-9 min accidental bumps on Fiesta Platters / >=2 Ollas)
            const isStationPartialBump = ticket.isDriveThru && config.station !== 'DT_WINDOW'
            if (!isStationPartialBump && !opts?.forceEarlyConfirm) {
                const policyChannel =
                    ticket.channel === 'DOORDASH' || ticket.channel === 'UBER_EATS' || ticket.channel === 'GRUBHUB'
                        ? 'DELIVERY'
                        : ticket.isDriveThru
                            ? 'DRIVE_THRU'
                            : 'PICKUP'
                const guard = evaluateKdsEarlyBumpGuard(
                    ticket.allItems.map(it => ({ name: it.name, qty: it.qty })),
                    policyChannel,
                    ticket.elapsedSeconds,
                    { subtotalUsd: ticket.subtotal }
                )
                if (guard.shouldConfirmEarlyBump) {
                    setEarlyBumpTarget({ ticket, guard })
                    return
                }
            }

            setBusyOrderKey(ticket.key)

            const prevSnapshot = rawOrders

            // Dining-room prep stations (PARRILLA/LINEA/TORTILLAS/BEBIDAS) NEVER close a Drive-Thru car;
            // they mark only their own station items ready so DT_WINDOW keeps tracking the vehicle until handoff.
            if (ticket.isDriveThru && config.station !== 'DT_WINDOW') {
                const targetStation = config.station
                setRawOrders(prev =>
                    prev.map(o => {
                        const match =
                            (o.id && o.id === ticket.orderId) ||
                            (o.client_order_id && o.client_order_id === ticket.clientOrderId)
                        if (!match || !Array.isArray(o.items)) return o
                        return {
                            ...o,
                            items: o.items.map((it: any) => {
                                const itSt = normalizeItemPrepStation(it?.station || it?.prepStation, o.station_code)
                                return targetStation === 'ALL_EXPO' || itSt === targetStation ? { ...it, done: true } : it
                            }),
                        }
                    })
                )
                try {
                    const res = await postKdsMutation({
                        action: 'MARK_STATION_ITEMS_READY',
                        orderId: ticket.orderId,
                        clientOrderId: ticket.clientOrderId,
                        orderNumber: ticket.orderNumber,
                        station: targetStation,
                    })
                    if (!res.ok) {
                        setRawOrders(prevSnapshot)
                        setNotice({ tone: 'err', text: res.data?.error || tk('notice_error') })
                        return
                    }
                    setNotice({
                        tone: 'ok',
                        text: tk('notice_station_ready', { station: targetStation, num: ticket.orderNumber }),
                    })
                    broadcastKdsSync('MARK_STATION_ITEMS_READY')
                } finally {
                    setBusyOrderKey(null)
                }
                return
            }

            const nowIso = new Date().toISOString()
            const shouldCompleteDriveThru = config.station === 'DT_WINDOW' && ticket.isDriveThru
            const stageBeforeBump = ticket.driveThruStage

            setRawOrders(prev =>
                prev.map(o =>
                    (o.id && o.id === ticket.orderId) ||
                    (o.client_order_id && o.client_order_id === ticket.clientOrderId)
                        ? {
                            ...o,
                            kds_status: 'BUMPED',
                            bumped_at: nowIso,
                            ...(shouldCompleteDriveThru && stageBeforeBump !== 'PULLED_FORWARD'
                                ? { drive_thru_stage: 'COMPLETED' }
                                : {}),
                        }
                        : o
                )
            )
            recentBumpedStackRef.current = [
                {
                    orderId: ticket.orderId,
                    clientOrderId: ticket.clientOrderId,
                    orderNumber: ticket.orderNumber,
                    storeNumber: ticket.storeNumber,
                    previousStage: stageBeforeBump,
                },
                ...recentBumpedStackRef.current.filter(x => x.orderId !== ticket.orderId),
            ].slice(0, 15)

            try {
                const res = await postKdsMutation({
                    action: 'BUMP_ORDER',
                    orderId: ticket.orderId,
                    clientOrderId: ticket.clientOrderId,
                    orderNumber: ticket.orderNumber,
                    prepSeconds: Math.max(15, ticket.elapsedSeconds),
                    completeDriveThru: shouldCompleteDriveThru && stageBeforeBump !== 'PULLED_FORWARD',
                    sosWindowSec: shouldCompleteDriveThru ? ticket.elapsedSeconds : undefined,
                })
                if (!res.ok) {
                    setRawOrders(prevSnapshot)
                    setNotice({ tone: 'err', text: res.data?.error || tk('notice_error') })
                    return
                }
                setNotice({ tone: 'ok', text: tk('notice_bumped', { num: ticket.orderNumber }) })
                broadcastKdsSync('BUMP_ORDER')
            } finally {
                setBusyOrderKey(null)
            }
        },
        [config.station, handleMarkDtPrepReady, busyOrderKey, rawOrders, postKdsMutation, broadcastKdsSync, tk]
    )

    // ------------------------------------------------------------------ RECALL_ORDER mutation (preserves PULLED_FORWARD!)
    const handleRecallOrder = useCallback(
        async (
            specificTicket?: {
                orderId: string
                clientOrderId: string
                orderNumber: number
                previousStage?: DriveThruStage
            },
            options?: { stayInCurrentView?: boolean }
        ) => {
            if (recallBusy) return
            setRecallBusy(true)

            try {
                const stackMatch = recentBumpedStackRef.current.find(x => x.storeNumber === config.storeNumber)
                const dbBumpedMatch = completedTickets[0]
                const target =
                    specificTicket ||
                    stackMatch ||
                    (dbBumpedMatch
                        ? {
                            orderId: dbBumpedMatch.orderId,
                            clientOrderId: dbBumpedMatch.clientOrderId,
                            orderNumber: dbBumpedMatch.orderNumber,
                            previousStage: dbBumpedMatch.driveThruStage,
                        }
                        : null)

                const matchingStackEntry = target
                    ? recentBumpedStackRef.current.find(
                        x => x.orderId === target.orderId || x.clientOrderId === target.clientOrderId
                    )
                    : stackMatch
                const matchingRaw = target
                    ? rawOrders.find(
                        o =>
                            (o.id && o.id === target.orderId) ||
                            (o.client_order_id && o.client_order_id === target.clientOrderId)
                    )
                    : null
                const wasPulledForward =
                    target?.previousStage === 'PULLED_FORWARD' ||
                    matchingStackEntry?.previousStage === 'PULLED_FORWARD' ||
                    String(matchingRaw?.drive_thru_stage || '').toUpperCase() === 'PULLED_FORWARD'

                const payload: Record<string, unknown> = {
                    action: 'RECALL_ORDER',
                    storeNumber: config.storeNumber,
                }
                if (config.station === 'DT_WINDOW') {
                    payload.driveThruStage = wasPulledForward ? 'PULLED_FORWARD' : 'AT_PAY_WINDOW'
                } else if (config.station === 'DT_PREP') {
                    payload.driveThruStage = wasPulledForward ? 'PULLED_FORWARD' : 'IN_CAR_QUEUE'
                } else if (wasPulledForward) {
                    payload.driveThruStage = 'PULLED_FORWARD'
                }
                if (target) {
                    payload.orderId = target.orderId
                    payload.clientOrderId = target.clientOrderId
                    payload.orderNumber = target.orderNumber
                }

                const res = await postKdsMutation(payload)
                if (!res.ok) {
                    setNotice({
                        tone: res.status === 404 ? 'warn' : 'err',
                        text: res.status === 404 ? tk('notice_no_recall') : (res.data?.error || tk('notice_error')),
                    })
                    return
                }

                const recalledList = Array.isArray(res.data?.recalledOrders) ? res.data.recalledOrders : []
                const recalled = recalledList[0]
                if (!recalled) {
                    setNotice({ tone: 'warn', text: tk('notice_no_recall') })
                    return
                }

                const recalledKey = String(recalled.id || recalled.client_order_id || '')
                recentBumpedStackRef.current = recentBumpedStackRef.current.filter(
                    x => x.orderId !== recalledKey && x.clientOrderId !== recalled.client_order_id
                )

                const restoredStage = wasPulledForward
                    ? 'PULLED_FORWARD'
                    : recalled.drive_thru_stage || (payload.driveThruStage as string | undefined)

                setRawOrders(prev => {
                    const exists = prev.some(
                        o =>
                            (o.id && o.id === recalled.id) ||
                            (o.client_order_id && o.client_order_id === recalled.client_order_id)
                    )
                    const patched = {
                        ...recalled,
                        kds_status: 'IN_PREP',
                        bumped_at: null,
                        ...(restoredStage ? { drive_thru_stage: restoredStage } : {}),
                    }
                    if (exists) {
                        return prev.map(o =>
                            (o.id && o.id === recalled.id) ||
                            (o.client_order_id && o.client_order_id === recalled.client_order_id)
                                ? { ...o, ...patched }
                                : o
                        )
                    }
                    return [patched, ...prev]
                })

                if (recalledKey) {
                    setRecalledOrderIds(prev => {
                        const next = new Set(prev)
                        next.add(recalledKey)
                        return next
                    })
                }
                if (!options?.stayInCurrentView) {
                    setViewMode('active')
                }
                broadcastKdsSync('RECALL_ORDER')
                setNotice({
                    tone: 'ok',
                    text: tk('notice_recalled', { num: Number(recalled.order_number || target?.orderNumber || 0) }),
                })
            } finally {
                setRecallBusy(false)
            }
        },
        [recallBusy, config.storeNumber, config.station, completedTickets, rawOrders, postKdsMutation, broadcastKdsSync, tk]
    )

    // ------------------------------------------------------------------ Physical USB Bump Bar keyboard listener (1-9, R, A, P)
    const primaryListRef = useRef(dtMainQueueTickets)
    primaryListRef.current = dtMainQueueTickets
    const viewModeRef = useRef(viewMode)
    viewModeRef.current = viewMode
    const stationRef = useRef(config.station)
    stationRef.current = config.station
    const settingsOpenRef = useRef(settingsOpen || Boolean(driveOffTarget) || Boolean(earlyBumpTarget))
    settingsOpenRef.current = settingsOpen || Boolean(driveOffTarget) || Boolean(earlyBumpTarget)
    const handleBumpRef = useRef(handleBumpTicket)
    handleBumpRef.current = handleBumpTicket

    /** Reliable touchscreen double-tap handler (<= 450ms):
     * - Active view: double-tap anywhere on a ticket bumps it cleanly.
     * - Recently fulfilled view (green tickets): double-tap anywhere recalls that ticket back to kitchen
     *   AND STAYS in Recently fulfilled until the user explicitly taps Recently fulfilled again.
     */
    const handleTicketDoubleTap = useCallback(
        (ticket: KdsDisplayTicket) => {
            if (busyOrderKey === ticket.key) return
            if (viewMode === 'completed' && recallBusy) return
            const now = Date.now()
            const prev = lastTicketTapRef.current.get(ticket.key) || 0
            if (now - prev <= 450) {
                lastTicketTapRef.current.delete(ticket.key)
                setArmedBumpTicketKey(null)
                if (armedBumpTimerRef.current) window.clearTimeout(armedBumpTimerRef.current)
                playPosSuccessChime()
                if (viewMode === 'completed') {
                    void handleRecallRef.current(
                        {
                            orderId: ticket.orderId,
                            clientOrderId: ticket.clientOrderId,
                            orderNumber: ticket.orderNumber,
                            previousStage: ticket.driveThruStage,
                        },
                        { stayInCurrentView: true }
                    )
                } else {
                    void handleBumpRef.current(ticket)
                }
            } else {
                lastTicketTapRef.current.set(ticket.key, now)
                playPosKeyTap()
                setArmedBumpTicketKey(ticket.key)
                if (armedBumpTimerRef.current) window.clearTimeout(armedBumpTimerRef.current)
                armedBumpTimerRef.current = window.setTimeout(() => {
                    setArmedBumpTicketKey(curr => (curr === ticket.key ? null : curr))
                }, 550)
            }
        },
        [viewMode, busyOrderKey, recallBusy]
    )
    const handleRecallRef = useRef(handleRecallOrder)
    handleRecallRef.current = handleRecallOrder
    const handleSetDtStageRef = useRef(handleSetDtStage)
    handleSetDtStageRef.current = handleSetDtStage
    const updateConfigRef = useRef(updateConfig)
    updateConfigRef.current = updateConfig
    const showAllDayRef = useRef(config.showAllDay)
    showAllDayRef.current = config.showAllDay

    useEffect(() => {
        const executeBumpKey = (normalizedKey: string): boolean => {
            if (!normalizedKey || settingsOpenRef.current) return false

            if (normalizedKey >= '1' && normalizedKey <= '9') {
                if (viewModeRef.current !== 'active') return false
                const idx = parseInt(normalizedKey, 10) - 1
                const target = primaryListRef.current[idx]
                if (target) {
                    void handleBumpRef.current(target)
                    return true
                }
                return false
            }

            if (normalizedKey === 'ENTER') {
                if (viewModeRef.current !== 'active') return false
                const oldest = primaryListRef.current[0]
                if (oldest) {
                    void handleBumpRef.current(oldest)
                    return true
                }
                return false
            }

            if (normalizedKey === 'R') {
                void handleRecallRef.current()
                return true
            }

            if (normalizedKey === 'A') {
                updateConfigRef.current({ showAllDay: !showAllDayRef.current })
                return true
            }

            if (normalizedKey === 'P') {
                if (stationRef.current === 'DT_WINDOW' && viewModeRef.current === 'active') {
                    const firstCar = primaryListRef.current[0]
                    if (firstCar) {
                        void handleSetDtStageRef.current(firstCar, 'PULLED_FORWARD')
                        return true
                    }
                }
            }

            return false
        }

        const onKeyDown = (e: KeyboardEvent) => {
            if (settingsOpenRef.current) return
            if (e.ctrlKey || e.metaKey || e.altKey) return
            const tag = (e.target as HTMLElement | null)?.tagName
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return

            const normKey = normalizeBumpBarKey(e.key) || normalizeBumpBarKey(e.code)
            if (!normKey) return
            if (executeBumpKey(normKey)) {
                e.preventDefault()
                e.stopPropagation()
            }
        }

        const onNativeBumpKey = (ev: Event) => {
            if (settingsOpenRef.current) return
            const detail = (ev as CustomEvent<any>)?.detail
            const rawKey =
                typeof detail === 'string'
                    ? detail
                    : detail?.key ?? detail?.domKey ?? detail?.action ?? detail?.code ?? ''
            const normKey = normalizeBumpBarKey(rawKey)
            if (normKey) {
                // Cancel event so Android MainActivity.dispatchKeyEvent does not fire fallback keydown (prevents double-bump!)
                ev.preventDefault()
                executeBumpKey(normKey)
            }
        }

        window.addEventListener('keydown', onKeyDown)
        window.addEventListener('gavilan-bump-key', onNativeBumpKey as EventListener)
        return () => {
            window.removeEventListener('keydown', onKeyDown)
            window.removeEventListener('gavilan-bump-key', onNativeBumpKey as EventListener)
        }
    }, [])

    const toggleBrowserFullscreen = async () => {
        try {
            if (!document.fullscreenElement) {
                await document.documentElement.requestFullscreen?.()
            } else {
                await document.exitFullscreen?.()
            }
        } catch {
            // ignore
        }
    }

    const stationShortLabel = useCallback(
        (st: KdsStationId) => {
            if (st === 'ALL_EXPO') return tk('station_all_expo')
            if (st === 'PARRILLA') return tk('station_parrilla')
            if (st === 'LINEA') return tk('station_linea')
            if (st === 'TORTILLAS') return tk('station_tortillas')
            if (st === 'BEBIDAS') return tk('station_bebidas')
            if (st === 'DT_WINDOW') return tk('station_dt_window')
            return tk('station_dt_prep')
        },
        [tk]
    )

    const stationFullLabel = useCallback(
        (st: KdsStationId) => {
            if (st === 'ALL_EXPO') return tk('station_all_expo_full')
            if (st === 'PARRILLA') return tk('station_parrilla_full')
            if (st === 'LINEA') return tk('station_linea_full')
            if (st === 'TORTILLAS') return tk('station_tortillas_full')
            if (st === 'BEBIDAS') return tk('station_bebidas_full')
            if (st === 'DT_WINDOW') return tk('station_dt_window_full')
            return tk('station_dt_prep_full')
        },
        [tk]
    )

    const nativeBridge = getNativeAndroidBridge()
    const sortedStores = useMemo(() => sortStoresAlphabetically(stores, s => s.name), [stores])
    const isDtStation = isDriveThruStation(config.station)
    const isDtWindow = config.station === 'DT_WINDOW'
    const isDtPrep = config.station === 'DT_PREP'
    const isTv = config.tvMode
    const dtSosThresholds = useMemo(
        () => resolveDriveThruSosThresholds(config.dtSosPreset, config.dtSosWarnSec, config.dtSosCritSec),
        [config.dtSosPreset, config.dtSosWarnSec, config.dtSosCritSec]
    )
    const displayedPrimaryTickets = viewMode === 'active' ? dtMainQueueTickets : completedTickets

    // Measure exact live KDS board dimensions for Zero-Vertical-Scroll Multi-Column Packing & Finger Horizontal Swipe
    const boardContainerRef = useRef<HTMLDivElement | null>(null)
    const boardScrollRef = useRef<HTMLDivElement | null>(null)
    const [boardSize, setBoardSize] = useState<{ width: number; height: number }>({ width: 1080, height: 660 })
    const [colPage, setColPage] = useState(0)
    const [scrollEdges, setScrollEdges] = useState<{ canLeft: boolean; canRight: boolean }>({
        canLeft: false,
        canRight: false,
    })

    // Swipe-safe gesture tracking: prevents accidental ticket bumps while swiping horizontally with finger or mouse
    const lastBoardSwipeAtRef = useRef<number>(0)
    const scrollRafRef = useRef<number | null>(null)
    const boardTouchRef = useRef<{
        startX: number
        startY: number
        startScrollLeft: number
        didSwipe: boolean
        isMultiTouch: boolean
    }>({
        startX: 0,
        startY: 0,
        startScrollLeft: 0,
        didSwipe: false,
        isMultiTouch: false,
    })
    const cardPointerStartRef = useRef<{
        pointerId: number
        x: number
        y: number
        scrollLeft: number
        ticketKey: string
    } | null>(null)
    const mouseDragRef = useRef<{
        active: boolean
        pointerId: number
        startX: number
        startScrollLeft: number
        didDrag: boolean
    }>({
        active: false,
        pointerId: -1,
        startX: 0,
        startScrollLeft: 0,
        didDrag: false,
    })

    useEffect(() => {
        const el = boardContainerRef.current
        if (!el || typeof ResizeObserver === 'undefined') return
        const measure = () => {
            const rect = el.getBoundingClientRect()
            if (rect.width > 0 && rect.height > 0) {
                const w = Math.floor(rect.width - 20)
                const h = Math.floor(rect.height - 20)
                setBoardSize(prev => (Math.abs(prev.width - w) > 2 || Math.abs(prev.height - h) > 2 ? { width: w, height: h } : prev))
            }
        }
        measure()
        const ro = new ResizeObserver(measure)
        ro.observe(el)
        return () => ro.disconnect()
    }, [config.showAllDay, isDtPrep, isDtWindow, dtPulledForwardTickets.length, viewMode])

    const columnLayout = useMemo(
        () =>
            buildKdsColumnLayout<KdsDisplayTicket, KdsOrderItem>(displayedPrimaryTickets, {
                boardHeightPx: boardSize.height,
                boardWidthPx: boardSize.width,
                isTv,
                isEs,
                hasDtWindowFooter: isDtWindow && viewMode === 'active',
                isCompletedView: viewMode === 'completed',
                hasBulkAlarm: isBulkHotBeverage96Oz,
                hasTicketExtraHeader: key => {
                    const t = displayedPrimaryTickets.find(x => x.key === key)
                    if (!t) return 0
                    const hasGuestSub = Boolean(
                        (t.isDriveThru && t.vehicleLabel) || !isGenericOrderGuestName(t.customerName, t.orderNumber)
                    )
                    const hasRow2 = hasGuestSub || (isDtWindow && t.isPendingWindowPay)
                    const bulk = evaluateBulkPrepTimePolicy(
                        t.visibleItems.map(it => ({ name: it.name, qty: it.qty })),
                        t.channel === 'DOORDASH' || t.channel === 'UBER_EATS' || t.channel === 'GRUBHUB'
                            ? 'DELIVERY'
                            : 'PICKUP',
                        { subtotalUsd: t.subtotal }
                    )
                    return (hasRow2 ? 22 : 0) + ((bulk.bulkOllasQty >= 1 || bulk.requiresExtendedPrep) && viewMode === 'active' ? 24 : 0)
                },
            }),
        [displayedPrimaryTickets, boardSize.height, boardSize.width, isTv, isEs, isDtWindow, viewMode]
    )

    const syncBoardScrollState = useCallback(() => {
        const el = boardScrollRef.current
        if (!el) return
        const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
        const left = el.scrollLeft
        const canLeft = left > 8
        const canRight = maxScroll - left > 8
        setScrollEdges(prev => (prev.canLeft === canLeft && prev.canRight === canRight ? prev : { canLeft, canRight }))
        const pageWidth = Math.max(1, el.clientWidth)
        const nextPage = maxScroll <= 4 ? 0 : Math.min(columnLayout.totalPages - 1, Math.round(left / pageWidth))
        setColPage(prev => (prev === nextPage ? prev : nextPage))
    }, [columnLayout.totalPages])

    useEffect(() => {
        const raf = window.requestAnimationFrame(() => syncBoardScrollState())
        return () => window.cancelAnimationFrame(raf)
    }, [columnLayout.columns.length, columnLayout.visibleColumns, boardSize.width, viewMode, syncBoardScrollState])

    // Reset horizontal swipe position when switching store, station, or active/completed view
    useEffect(() => {
        if (boardScrollRef.current) {
            boardScrollRef.current.scrollLeft = 0
        }
        setColPage(0)
        setScrollEdges({ canLeft: false, canRight: columnLayout.columns.length > columnLayout.visibleColumns })
    }, [config.storeNumber, config.station, viewMode])

    useEffect(() => {
        return () => {
            if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current)
        }
    }, [])

    const scrollBoardByPage = useCallback((delta: -1 | 1) => {
        const el = boardScrollRef.current
        if (!el) return
        const step = Math.max(240, el.clientWidth - 20)
        const target = Math.max(0, Math.min(el.scrollWidth - el.clientWidth, el.scrollLeft + delta * step))
        lastBoardSwipeAtRef.current = Date.now()
        el.scrollTo({ left: target, behavior: 'smooth' })
    }, [])

    const hasHorizontalOverflow = columnLayout.columns.length > columnLayout.visibleColumns
    const safeColPage = Math.min(colPage, Math.max(0, columnLayout.totalPages - 1))

    return (
        <div className="fixed inset-0 z-40 bg-[#DDE3EA] text-slate-900 flex flex-col overflow-hidden select-none touch-manipulation">
            {/* ===== COMPACT SINGLE-ROW 52px TOAST "NEW KDS VIEW" TOP BAR (100% FIT AT 1396px / 220dpi) ===== */}
            <header className="h-[52px] shrink-0 bg-white border-b-2 border-slate-200 px-2 flex items-center justify-between gap-1 overflow-x-auto">
                {/* Left: Official Tacos Gavilan Logo + Store + Station Switcher */}
                <div className="flex items-center gap-1 shrink-0">
                    <span className="h-8 w-8 rounded-lg bg-white border border-slate-200 p-0.5 flex items-center justify-center shrink-0 overflow-hidden">
                        <img
                            src="/logo-icon.png"
                            alt="Tacos Gavilan"
                            width={28}
                            height={28}
                            className="h-7 w-7 object-contain"
                            draggable={false}
                        />
                    </span>

                    <select
                        aria-label={tk('store_label')}
                        value={config.storeNumber}
                        onChange={e => updateConfig({ storeNumber: Number(e.target.value) })}
                        className="h-8 max-w-[106px] px-1.5 rounded-lg border border-slate-300 bg-white text-slate-900 text-[11.5px] font-bold outline-none focus:border-red-500 cursor-pointer shrink-0"
                    >
                        {sortedStores.map(s => (
                            <option key={s.storeNumber} value={s.storeNumber}>
                                {formatStoreDisplayName(s.name)}
                            </option>
                        ))}
                    </select>

                    <span className="h-5 w-px bg-slate-200 shrink-0" />

                    {/* Kitchen Stations */}
                    <div className="flex items-center gap-1 shrink-0">
                        {KITCHEN_STANDARD_STATIONS.map(st => {
                            const selected = config.station === st
                            const count = stationCounts[st]
                            return (
                                <button
                                    key={st}
                                    type="button"
                                    onClick={() => updateConfig({ station: st })}
                                    className={`h-8 px-1.5 rounded-lg border text-[11px] font-extrabold inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap ${
                                        selected
                                            ? 'bg-red-600 border-red-600 text-white shadow-2xs'
                                            : 'bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-700'
                                    }`}
                                >
                                    <span>{stationShortLabel(st)}</span>
                                    <span
                                        className={`px-1 rounded text-[10px] font-black tabular-nums ${
                                            selected ? 'bg-red-800 text-white' : 'bg-white border border-slate-200 text-slate-800'
                                        }`}
                                    >
                                        {count}
                                    </span>
                                </button>
                            )
                        })}
                    </div>

                    <span className="h-5 w-px bg-slate-300 shrink-0" />

                    {/* Drive-Thru 2-KDS Stations */}
                    <div className="flex items-center gap-1 shrink-0">
                        {DRIVE_THRU_KDS_STATIONS.map(st => {
                            const selected = config.station === st
                            const count = stationCounts[st]
                            const compactDtLabel = st === 'DT_WINDOW' ? (isEs ? 'DT Vent.' : 'DT Win.') : (isEs ? 'DT Coc.' : 'DT Prep')
                            return (
                                <button
                                    key={st}
                                    type="button"
                                    onClick={() => updateConfig({ station: st })}
                                    className={`h-8 px-1.5 rounded-lg border text-[11px] font-extrabold inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap ${
                                        selected
                                            ? 'bg-red-600 border-red-600 text-white shadow-2xs'
                                            : 'bg-amber-50 hover:bg-amber-100 border-amber-300 text-amber-950'
                                    }`}
                                >
                                    <Car size={11} />
                                    <span className="2xl:hidden">{compactDtLabel}</span>
                                    <span className="hidden 2xl:inline">{stationShortLabel(st)}</span>
                                    <span
                                        className={`px-1 rounded text-[10px] font-black tabular-nums ${
                                            selected ? 'bg-red-800 text-white' : 'bg-white border border-amber-300 text-amber-950'
                                        }`}
                                    >
                                        {count}
                                    </span>
                                </button>
                            )
                        })}
                    </div>
                </div>

                {/* Right: Clean Toast-style 3 Primary Actions (All day view · Recently fulfilled · Recall) + Settings */}
                <div className="flex items-center gap-1.5 shrink-0">
                    {/* 1. All day view */}
                    <button
                        type="button"
                        onClick={() => updateConfig({ showAllDay: !config.showAllDay })}
                        title={tk('all_day_toggle_btn')}
                        className={`h-8 px-2.5 rounded-lg border text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors ${
                            config.showAllDay
                                ? 'bg-slate-900 border-slate-900 text-white shadow-2xs'
                                : 'bg-white border-slate-300 text-slate-800 hover:bg-slate-50'
                        }`}
                    >
                        {config.showAllDay ? <PanelRightClose size={13} /> : <PanelRightOpen size={13} />}
                        <span>{tk('all_day_view_btn')}</span>
                    </button>

                    {/* 2. Recently fulfilled (stays black while ON, green recall board until toggled OFF) */}
                    <button
                        type="button"
                        onClick={() => setViewMode(v => (v === 'completed' ? 'active' : 'completed'))}
                        aria-pressed={viewMode === 'completed'}
                        className={`h-8 px-2.5 rounded-lg border text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer tabular-nums whitespace-nowrap ${
                            viewMode === 'completed'
                                ? 'bg-slate-900 border-slate-900 text-white shadow-2xs'
                                : 'bg-white border-slate-300 text-slate-800 hover:bg-slate-50'
                        }`}
                    >
                        <Clock size={13} className={viewMode === 'completed' ? 'text-emerald-400' : 'text-slate-600'} />
                        <span>{tk('recently_fulfilled_btn')}</span>
                        {completedTickets.length > 0 && (
                            <span
                                className={`px-1.5 py-0.2 rounded text-[10.5px] font-black tabular-nums ${
                                    viewMode === 'completed'
                                        ? 'bg-emerald-500/25 text-emerald-200'
                                        : 'bg-slate-100 text-slate-700'
                                }`}
                            >
                                {completedTickets.length}
                            </span>
                        )}
                    </button>

                    {/* 3. Recall */}
                    <button
                        type="button"
                        disabled={recallBusy}
                        onClick={() => void handleRecallOrder()}
                        title={tk('recall_last_btn')}
                        className="h-8 px-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                        <RotateCcw size={13} />
                        <span>{tk('recall_short_btn')}</span>
                    </button>

                    <span className="h-5 w-px bg-slate-200 shrink-0" />

                    {/* Compact Secondary Utilities: Audio, Refresh, ES/EN, Settings (TV 10ft & Filters inside Settings) */}
                    <button
                        type="button"
                        onClick={() => {
                            const next = !config.audioEnabled
                            updateConfig({ audioEnabled: next })
                            if (next) playGentleKdsChime(isDtStation ? 'DRIVE_THRU' : 'NEW_ORDER')
                        }}
                        title={config.audioEnabled ? tk('chime_on') : tk('chime_off')}
                        className={`h-8 w-8 rounded-lg border inline-flex items-center justify-center cursor-pointer ${
                            config.audioEnabled
                                ? 'border-slate-300 bg-white text-emerald-700 hover:bg-slate-50'
                                : 'border-slate-200 bg-slate-50 text-slate-400'
                        }`}
                    >
                        {config.audioEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
                    </button>

                    <button
                        type="button"
                        onClick={() => void fetchKdsOverview(true)}
                        disabled={isPolling}
                        title={tk('refresh_now')}
                        className="h-8 w-8 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
                    >
                        <RefreshCw size={13} className={isPolling ? 'animate-spin' : ''} />
                    </button>

                    <button
                        type="button"
                        onClick={() => setLanguage(isEs ? 'en' : 'es')}
                        className="h-8 px-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-extrabold text-slate-800 cursor-pointer"
                    >
                        {isEs ? 'ES' : 'EN'}
                    </button>

                    <button
                        type="button"
                        onClick={() => {
                            refreshNativeDiagnostics()
                            setSettingsOpen(true)
                        }}
                        title={tk('settings_btn')}
                        className="h-8 w-8 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 inline-flex items-center justify-center cursor-pointer"
                    >
                        <Settings size={14} />
                    </button>
                </div>
            </header>

            {/* ===== PERSISTENT TOAST-STYLE YELLOW OFFLINE / SYNC ALERT BANNER ===== */}
            <OfflineModeBanner
                surface="kds"
                isOnline={isOnline}
                edgeHubPendingCount={edgeHubPendingSync}
                edgeHubConnected={edgeHubConnected}
                isRetrying={retryingOnline}
                onRetryConnection={() => {
                    if (retryingOnline) return
                    setRetryingOnline(true)
                    void fetchKdsOverview(true).finally(() => setRetryingOnline(false))
                }}
                onSyncNow={() => {
                    if (retryingOnline) return
                    setRetryingOnline(true)
                    void fetchKdsOverview(true).finally(() => setRetryingOnline(false))
                }}
            />

            {/* ===== EXPIRED AUTH ALERT BANNER (NEVER SHOW SILENT BLANK GREEN) ===== */}
            {authExpired && (
                <div className="shrink-0 px-3 py-2 bg-red-50 border-b-2 border-red-300 text-red-950 text-xs font-bold flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                        <AlertTriangle size={15} className="text-red-600 shrink-0" />
                        <span className="truncate">{tk('auth_expired_title')}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        <button
                            type="button"
                            onClick={() => void fetchKdsOverview(true)}
                            className="h-8 px-3 rounded-lg border border-red-300 bg-white hover:bg-red-100 text-red-900 text-xs font-semibold cursor-pointer"
                        >
                            {tk('refresh_now')}
                        </button>
                        <Link
                            href="/login"
                            className="h-8 px-3 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold inline-flex items-center"
                        >
                            {tk('auth_expired_action')}
                        </Link>
                    </div>
                </div>
            )}

            {/* ===== TRANSIENT ACTION NOTICE BANNER ===== */}
            {notice && (
                <div
                    className={`shrink-0 px-3 py-1.5 text-xs font-semibold border-b flex items-center justify-between ${
                        notice.tone === 'ok'
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                            : notice.tone === 'warn'
                                ? 'bg-amber-50 border-amber-200 text-amber-950'
                                : 'bg-red-50 border-red-200 text-red-900'
                    }`}
                >
                    <div className="flex items-center gap-2 truncate">
                        {notice.tone === 'ok' ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                        <span className="truncate">{notice.text}</span>
                    </div>
                    <button type="button" onClick={() => setNotice(null)} className="p-0.5 rounded hover:bg-black/5 cursor-pointer">
                        <X size={14} />
                    </button>
                </div>
            )}

            {/* ===== WORKSPACE: TICKET GRID + OPTIONAL ALL-DAY PRODUCTION SIDEBAR ===== */}
            <div className="flex-1 min-h-0 flex overflow-hidden">
                <main className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
                    <div ref={boardContainerRef} className="flex-1 min-h-0 overflow-hidden p-2.5 flex flex-col gap-2">
                        {isDtPrep && viewMode === 'active' && (
                            <div className="shrink-0 px-3 py-1.5 rounded-xl bg-red-50 border border-red-200 text-red-900 text-xs font-semibold flex items-center justify-between">
                                <span className="inline-flex items-center gap-1.5">
                                    <Car size={14} className="text-red-600" />
                                    <span>{tk('station_dt_prep_full')}</span>
                                </span>
                                <span className="text-[11px] font-medium text-red-700">{tk('dt_tap_item_hint')}</span>
                            </div>
                        )}

                        {!initialLoaded && rawOrders.length === 0 ? (
                            <div className="h-full min-h-[340px] flex items-center justify-center">
                                <SurpriseLoader size="md" message={tk('loading_orders')} />
                            </div>
                        ) : displayedPrimaryTickets.length === 0 && dtPulledForwardTickets.length === 0 ? (
                            <div className="h-full min-h-[340px] flex items-center justify-center">
                                <div className="max-w-md w-full bg-white rounded-2xl border border-slate-200 p-8 text-center space-y-3 shadow-2xs">
                                    <div className="h-12 w-12 mx-auto rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center">
                                        <CheckCircle2 size={24} />
                                    </div>
                                    <h2 className="text-base font-bold text-slate-900">
                                        {viewMode === 'completed'
                                            ? tk('empty_completed_title')
                                            : isDtWindow
                                                ? tk('dt_window_empty_title')
                                                : isDtPrep
                                                    ? tk('dt_prep_empty_title')
                                                    : tk('empty_active_title')}
                                    </h2>
                                    <p className="text-xs text-slate-500 leading-relaxed">
                                        {viewMode === 'completed'
                                            ? tk('empty_completed_subtitle')
                                            : isDtWindow
                                                ? tk('dt_window_empty_subtitle')
                                                : isDtPrep
                                                    ? tk('dt_prep_empty_subtitle')
                                                    : tk('empty_active_subtitle')}
                                    </p>
                                    {viewMode === 'active' && completedTickets.length > 0 && (
                                        <button
                                            type="button"
                                            disabled={recallBusy}
                                            onClick={() => void handleRecallOrder()}
                                            className="mt-2 h-10 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                        >
                                            <RotateCcw size={13} />
                                            <span>{tk('recall_last_btn')}</span>
                                        </button>
                                    )}
                                </div>
                            </div>
                        ) : (
                            <div className="relative flex-1 min-h-0 h-full overflow-hidden">
                                {/* Left Edge Swipe Hint (bottom-left pill inside reserved 44px bottom margin so it NEVER covers ticket items) */}
                                {scrollEdges.canLeft && (
                                    <button
                                        type="button"
                                        onClick={() => scrollBoardByPage(-1)}
                                        aria-label={tk('swipe_left_aria')}
                                        className="absolute left-3 bottom-1.5 z-20 h-9 px-3 rounded-full bg-slate-900/90 hover:bg-slate-950 text-white shadow-md border border-white/20 inline-flex items-center gap-1 backdrop-blur-xs cursor-pointer transition-opacity"
                                    >
                                        <ChevronLeft size={17} strokeWidth={2.8} />
                                        <span className="text-xs font-extrabold tracking-wide leading-none">
                                            {tk('swipe_prev')}
                                        </span>
                                    </button>
                                )}

                                {/* Right Edge Swipe Hint (bottom-right pill inside reserved 44px bottom margin so it NEVER covers ticket items) */}
                                {scrollEdges.canRight && (
                                    <button
                                        type="button"
                                        onClick={() => scrollBoardByPage(1)}
                                        aria-label={tk('swipe_right_aria')}
                                        className="absolute right-3 bottom-1.5 z-20 h-9 px-3 rounded-full bg-slate-900/90 hover:bg-slate-950 text-white shadow-md border border-white/20 inline-flex items-center gap-1 backdrop-blur-xs cursor-pointer transition-opacity"
                                    >
                                        <span className="text-xs font-extrabold tracking-wide leading-none">
                                            {tk('swipe_more')}
                                        </span>
                                        <ChevronRight size={17} strokeWidth={2.8} />
                                    </button>
                                )}

                                <div
                                    ref={boardScrollRef}
                                    onScroll={() => {
                                        lastBoardSwipeAtRef.current = Date.now()
                                        boardTouchRef.current.didSwipe = true
                                        if (scrollRafRef.current !== null) return
                                        scrollRafRef.current = window.requestAnimationFrame(() => {
                                            scrollRafRef.current = null
                                            syncBoardScrollState()
                                        })
                                    }}
                                    onTouchStart={e => {
                                        const el = boardScrollRef.current
                                        if (e.touches.length > 1) {
                                            boardTouchRef.current.isMultiTouch = true
                                            boardTouchRef.current.didSwipe = true
                                            return
                                        }
                                        const t = e.touches[0]
                                        boardTouchRef.current = {
                                            startX: t.clientX,
                                            startY: t.clientY,
                                            startScrollLeft: el ? el.scrollLeft : 0,
                                            didSwipe: false,
                                            isMultiTouch: false,
                                        }
                                    }}
                                    onTouchMove={e => {
                                        const g = boardTouchRef.current
                                        if (e.touches.length > 1) {
                                            g.isMultiTouch = true
                                            g.didSwipe = true
                                            return
                                        }
                                        const t = e.touches[0]
                                        const dist = Math.hypot(t.clientX - g.startX, t.clientY - g.startY)
                                        const scrollDrift = Math.abs((boardScrollRef.current?.scrollLeft || 0) - g.startScrollLeft)
                                        if (dist > 10 || scrollDrift > 2) {
                                            g.didSwipe = true
                                            lastBoardSwipeAtRef.current = Date.now()
                                        }
                                    }}
                                    onTouchEnd={() => {
                                        window.setTimeout(() => {
                                            boardTouchRef.current.didSwipe = false
                                            boardTouchRef.current.isMultiTouch = false
                                        }, 0)
                                    }}
                                    onTouchCancel={() => {
                                        boardTouchRef.current.didSwipe = true
                                        lastBoardSwipeAtRef.current = Date.now()
                                        window.setTimeout(() => {
                                            boardTouchRef.current.didSwipe = false
                                            boardTouchRef.current.isMultiTouch = false
                                        }, 50)
                                    }}
                                    onPointerDown={e => {
                                        if (e.pointerType !== 'mouse' || e.button !== 0 || !hasHorizontalOverflow) return
                                        const targetEl = e.target as HTMLElement | null
                                        if (targetEl?.closest('button, input, select')) return
                                        const el = boardScrollRef.current
                                        if (!el) return
                                        mouseDragRef.current = {
                                            active: true,
                                            pointerId: e.pointerId,
                                            startX: e.clientX,
                                            startScrollLeft: el.scrollLeft,
                                            didDrag: false,
                                        }
                                    }}
                                    onPointerMove={e => {
                                        const m = mouseDragRef.current
                                        if (!m.active || e.pointerType !== 'mouse' || m.pointerId !== e.pointerId) return
                                        const dx = e.clientX - m.startX
                                        if (!m.didDrag && Math.abs(dx) > 8) {
                                            m.didDrag = true
                                            lastBoardSwipeAtRef.current = Date.now()
                                        }
                                        if (m.didDrag && boardScrollRef.current) {
                                            boardScrollRef.current.scrollLeft = m.startScrollLeft - dx
                                            lastBoardSwipeAtRef.current = Date.now()
                                        }
                                    }}
                                    onPointerUp={e => {
                                        if (mouseDragRef.current.active && mouseDragRef.current.pointerId === e.pointerId) {
                                            mouseDragRef.current.active = false
                                            window.setTimeout(() => {
                                                mouseDragRef.current.didDrag = false
                                            }, 0)
                                        }
                                    }}
                                    onPointerLeave={() => {
                                        mouseDragRef.current.active = false
                                    }}
                                    className={`kds-swipe-track h-full w-full flex flex-nowrap gap-2.5 overflow-x-auto overflow-y-hidden ${
                                        hasHorizontalOverflow ? 'cursor-grab active:cursor-grabbing' : ''
                                    }`}
                                    style={{
                                        touchAction: hasHorizontalOverflow ? 'pan-x' : 'manipulation',
                                        overscrollBehaviorX: 'contain',
                                    }}
                                >
                                    {columnLayout.columns.map((colSlices, colIdx) => (
                                        <div
                                            key={`col-${colIdx}`}
                                            className="shrink-0 h-full flex flex-col gap-2.5 overflow-hidden"
                                            style={{
                                                width: `calc((100% - ${(columnLayout.visibleColumns - 1) * 10}px) / ${columnLayout.visibleColumns})`,
                                            }}
                                        >
                                        {colSlices.map(slice => {
                                            const ticket = slice.ticket
                                            const idx = slice.ticketIndex
                                            const channelMeta = getChannelMeta(ticket.channel, ticket.customChannelLabel, isEs, tk)
                                            const isRecalled = recalledOrderIds.has(ticket.orderId)
                                            const isBusy = busyOrderKey === ticket.key
                                            const bumpKeyNum = !slice.isContinuation && viewMode === 'active' && idx < 9 ? idx + 1 : null
                                            const isAtWindow = ticket.driveThruStage === 'AT_PAY_WINDOW'
                                            const isOverdue5Min = viewMode === 'active' && ticket.elapsedSeconds >= 300
                                            const isWarn3Min = viewMode === 'active' && ticket.elapsedSeconds >= 180 && ticket.elapsedSeconds < 300
                                            const isArmedForBump = armedBumpTicketKey === ticket.key

                                            // Toast KDS Standard Time-Color Progression:
                                            // - Recently Fulfilled (viewMode === 'completed'): dark charcoal header + SOFT GREEN ticket body (#d9ead3), double-tap recalls & stays in screen
                                            // - >= 5:00 (300s) or RUSH: unmistakable pulsing RED header (#dc2626 <-> #991b1b, never black!)
                                            // - Recalled active ticket: solid RED header (#dc2626) + centered RECALLED label
                                            // - 3:00–4:59 (180–299s): Toast GOLDEN YELLOW header (#EAB308) with crisp black text
                                            // - < 3:00: Toast CHARCOAL BLACK header (#1F2937) with crisp white text
                                            const isFulfilledView = viewMode === 'completed'
                                            const bannerBgClass = isFulfilledView
                                                ? 'bg-[#1F2937] text-white'
                                                : isOverdue5Min || ticket.isRush
                                                    ? 'kds-overdue-blink text-white'
                                                    : isRecalled
                                                        ? 'bg-[#DC2626] text-white'
                                                        : isWarn3Min
                                                            ? 'bg-[#EAB308] text-slate-950'
                                                            : 'bg-[#1F2937] text-white'

                                            const isLightBanner = !isFulfilledView && isWarn3Min && !isOverdue5Min && !ticket.isRush && !isRecalled
                                            const guestSubLabel = channelMeta.isDriveThru && ticket.vehicleLabel
                                                ? ticket.vehicleLabel + (ticket.driveThruLane ? ` · ${tk('lane_label', { lane: ticket.driveThruLane })}` : '')
                                                : !isGenericOrderGuestName(ticket.customerName, ticket.orderNumber)
                                                    ? ticket.customerName
                                                    : ''

                                            const bulkPolicy = viewMode === 'active'
                                                ? evaluateBulkPrepTimePolicy(
                                                    ticket.visibleItems.map(it => ({ name: it.name, qty: it.qty })),
                                                    ticket.channel === 'DOORDASH' || ticket.channel === 'UBER_EATS' || ticket.channel === 'GRUBHUB'
                                                        ? 'DELIVERY'
                                                        : 'PICKUP',
                                                    { subtotalUsd: ticket.subtotal }
                                                )
                                                : null

                                            // Flatten groups into crisp high-contrast dashed separators (zero "1", zero colors) + monochrome BOLSA/PLATO dividers when multi-bag
                                            const flatRenderUnits: Array<
                                                | { kind: 'bag'; key: string; label: string; isContinued: boolean; isFirstInSlice: boolean }
                                                | { kind: 'sep'; key: string }
                                                | { kind: 'item'; key: string; item: KdsOrderItem }
                                            > = []
                                            let prevGroupSig = ''
                                            slice.containers.forEach((container, cIdx) => {
                                                if (slice.hasMultiContainers) {
                                                    flatRenderUnits.push({
                                                        kind: 'bag',
                                                        key: `${slice.sliceKey}::bag::${container.plate}::${cIdx}`,
                                                        label: container.label,
                                                        isContinued: container.isContinuedFromPrev,
                                                        isFirstInSlice: flatRenderUnits.length === 0,
                                                    })
                                                }
                                                container.subgroups.forEach((sg, sgIdx) => {
                                                    const groupSig = `${container.plate}:${sg.separatorGroup}`
                                                    const needSep = slice.hasMultiContainers
                                                        ? sgIdx > 0
                                                        : slice.showGroupedUi && flatRenderUnits.length > 0 && groupSig !== prevGroupSig
                                                    if (needSep) {
                                                        flatRenderUnits.push({
                                                            kind: 'sep',
                                                            key: `${slice.sliceKey}::sep::${cIdx}::${sgIdx}`,
                                                        })
                                                    }
                                                    prevGroupSig = groupSig
                                                    sg.items.forEach((item, iIdx) => {
                                                        flatRenderUnits.push({
                                                            kind: 'item',
                                                            key: `${slice.sliceKey}::${item.id}::${cIdx}::${sgIdx}::${iIdx}`,
                                                            item,
                                                        })
                                                    })
                                                })
                                            })

                                            return (
                                                <article
                                                    key={slice.sliceKey}
                                                    onPointerDown={e => {
                                                        const targetEl = e.target as HTMLElement | null
                                                        if (targetEl?.closest('button, input, select')) return
                                                        cardPointerStartRef.current = {
                                                            pointerId: e.pointerId,
                                                            x: e.clientX,
                                                            y: e.clientY,
                                                            scrollLeft: boardScrollRef.current?.scrollLeft || 0,
                                                            ticketKey: ticket.key,
                                                        }
                                                    }}
                                                    onPointerCancel={() => {
                                                        cardPointerStartRef.current = null
                                                    }}
                                                    onPointerUp={e => {
                                                        const start = cardPointerStartRef.current
                                                        cardPointerStartRef.current = null
                                                        if (!start || start.pointerId !== e.pointerId || start.ticketKey !== ticket.key) return
                                                        const targetEl = e.target as HTMLElement | null
                                                        if (targetEl?.closest('button, input, select')) return
                                                        // Swipe-safe guard: NEVER fire bump/recall if user swiped horizontally or during momentum cooldown
                                                        const movePx = Math.hypot(e.clientX - start.x, e.clientY - start.y)
                                                        const scrollDrift = Math.abs((boardScrollRef.current?.scrollLeft || 0) - start.scrollLeft)
                                                        if (
                                                            boardTouchRef.current.didSwipe ||
                                                            boardTouchRef.current.isMultiTouch ||
                                                            mouseDragRef.current.didDrag ||
                                                            movePx > 10 ||
                                                            scrollDrift > 2 ||
                                                            Date.now() - lastBoardSwipeAtRef.current < 320
                                                        ) {
                                                            return
                                                        }
                                                        handleTicketDoubleTap(ticket)
                                                    }}
                                                    title={bumpKeyNum !== null ? tk('key_hint', { num: bumpKeyNum }) : undefined}
                                                    className={`shrink-0 ${isFulfilledView ? 'bg-[#D9EAD3]' : 'bg-white'} rounded-md border ${
                                                        isArmedForBump
                                                            ? isFulfilledView
                                                                ? 'border-emerald-700 ring-2 ring-emerald-600/50'
                                                                : 'border-slate-900 ring-2 ring-slate-900/40'
                                                            : isFulfilledView
                                                                ? 'border-emerald-400/90'
                                                                : 'border-slate-300/90'
                                                    } shadow-sm flex flex-col overflow-hidden transition-shadow touch-manipulation select-none cursor-pointer`}
                                                >
                                                    {/* ===== CONTINUATION STRIP (SUBTLE NEUTRAL) vs PART 1 TOAST-STYLE COLORED HEADER ===== */}
                                                    {slice.isContinuation ? (
                                                        <div
                                                            className={`px-2.5 py-1 border-b border-dashed flex items-center justify-between gap-2 ${
                                                                isFulfilledView
                                                                    ? 'bg-[#c5dfb9] border-emerald-500/70 text-slate-800'
                                                                    : 'bg-slate-100 border-slate-400 text-slate-700'
                                                            }`}
                                                        >
                                                            <span className={`${isTv ? 'text-[14px]' : 'text-[12px]'} font-bold tracking-tight truncate`}>
                                                                {tk('continued_strip', {
                                                                    num: ticket.orderNumber,
                                                                    part: slice.partIndex,
                                                                    total: slice.totalParts,
                                                                })}
                                                            </span>
                                                        </div>
                                                    ) : (
                                                        <div className={`px-2.5 pt-1.5 pb-1.5 space-y-1 ${bannerBgClass}`}>
                                                            <div className="flex items-center justify-between gap-2">
                                                                <div className="flex items-center gap-1.5 min-w-0">
                                                                    {isDtStation && viewMode === 'active' && (
                                                                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-black uppercase shrink-0 ${isLightBanner ? 'bg-black/15 text-slate-950' : 'bg-white/20 text-white'}`}>
                                                                            {tk('dt_car_seq', { num: idx + 1 })}
                                                                        </span>
                                                                    )}
                                                                    <span className={`${isTv ? 'text-2xl' : 'text-[18px]'} font-bold tabular-nums leading-none tracking-tight`}>
                                                                        #{ticket.orderNumber}
                                                                    </span>
                                                                    {ticket.isRush && viewMode === 'active' && (
                                                                        <span className="px-1.5 py-0.5 rounded bg-white text-red-700 text-[10px] font-black uppercase inline-flex items-center gap-0.5 shrink-0">
                                                                            <Flame size={10} />
                                                                            <span>{tk('rush_badge')}</span>
                                                                        </span>
                                                                    )}
                                                                </div>

                                                                {/* Right: Drive-Thru Reorder + Subtle Rush + Live Timer */}
                                                                <div className="flex items-center gap-1 shrink-0">
                                                                    {isDtWindow && viewMode === 'active' && dtMainQueueTickets.length > 1 && (
                                                                        <div className="inline-flex items-center gap-0.5">
                                                                            <button
                                                                                type="button"
                                                                                disabled={idx === 0}
                                                                                onClick={() => handleMoveDtCar(ticket.key, 'up')}
                                                                                title={tk('dt_move_up_title')}
                                                                                className={`h-5 w-5 rounded inline-flex items-center justify-center cursor-pointer disabled:opacity-35 ${isLightBanner ? 'bg-black/10 hover:bg-black/20 text-slate-950' : 'bg-white/20 hover:bg-white/30 text-white'}`}
                                                                            >
                                                                                <ChevronUp size={12} />
                                                                            </button>
                                                                            <button
                                                                                type="button"
                                                                                disabled={idx >= dtMainQueueTickets.length - 1}
                                                                                onClick={() => handleMoveDtCar(ticket.key, 'down')}
                                                                                title={tk('dt_move_down_title')}
                                                                                className={`h-5 w-5 rounded inline-flex items-center justify-center cursor-pointer disabled:opacity-35 ${isLightBanner ? 'bg-black/10 hover:bg-black/20 text-slate-950' : 'bg-white/20 hover:bg-white/30 text-white'}`}
                                                                            >
                                                                                <ChevronDown size={12} />
                                                                            </button>
                                                                        </div>
                                                                    )}
                                                                    {viewMode === 'active' && (
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => void handleToggleRush(ticket)}
                                                                            title={tk('rush_toggle_btn')}
                                                                            className={`h-5 w-5 rounded inline-flex items-center justify-center cursor-pointer ${
                                                                                ticket.isRush
                                                                                    ? 'bg-white text-red-600'
                                                                                    : isLightBanner
                                                                                        ? 'bg-black/10 hover:bg-black/20 text-slate-900'
                                                                                        : 'bg-white/15 hover:bg-white/25 text-white/85'
                                                                            }`}
                                                                        >
                                                                            <Flame size={11} />
                                                                        </button>
                                                                    )}
                                                                    <span className={`font-mono font-bold tabular-nums leading-none tracking-tight ${isTv ? 'text-2xl' : 'text-[17px]'}`}>
                                                                        {viewMode === 'active'
                                                                            ? formatTimerClock(ticket.elapsedSeconds)
                                                                            : formatBumpedClock(ticket.bumpedAtMs)}
                                                                    </span>
                                                                </div>
                                                            </div>

                                                            {/* Row 2 of Header: Optional Guest/Vehicle left + NOT PAID badge ONLY on DT_WINDOW */}
                                                            {(guestSubLabel || (isDtWindow && ticket.isPendingWindowPay)) && (
                                                                <div className="flex items-center justify-between gap-2 min-h-[20px]">
                                                                    <span className={`text-[12px] font-semibold truncate ${isLightBanner ? 'text-slate-900' : 'text-white/95'}`}>
                                                                        {guestSubLabel}
                                                                    </span>
                                                                    {isDtWindow && ticket.isPendingWindowPay && (
                                                                        <span className="px-1.5 py-0.5 rounded-[3px] text-[10.5px] font-extrabold tracking-wide inline-flex items-center gap-1 shrink-0 bg-white text-red-700 border border-red-400">
                                                                            <X size={11} strokeWidth={3} className="text-red-600" />
                                                                            <span>{tk('badge_not_paid')}</span>
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}

                                                    {/* ===== CENTERED LARGE DINING OPTION TITLE (EXACT TOAST STYLE, PART 1 ONLY) ===== */}
                                                    {!slice.isContinuation && (
                                                        <div className={`px-2.5 pt-2 pb-1 text-center ${isFulfilledView ? 'bg-[#D9EAD3]' : 'bg-white'}`}>
                                                            <div className={`${isTv ? 'text-2xl' : 'text-[21px]'} font-bold leading-tight text-slate-950 tracking-tight`}>
                                                                {formatKdsChannelDisplay(channelMeta.label)}
                                                            </div>
                                                            {isRecalled && viewMode === 'active' && (
                                                                <div className={`mt-0.5 ${isTv ? 'text-lg' : 'text-[15px]'} font-extrabold uppercase tracking-wide text-red-600`}>
                                                                    {tk('recalled_badge')}
                                                                </div>
                                                            )}
                                                            {(ticket.hasPaidExtras || (bulkPolicy && (bulkPolicy.bulkOllasQty >= 1 || bulkPolicy.requiresExtendedPrep)) || (isDtWindow && isAtWindow)) && viewMode === 'active' && (
                                                                <div className="mt-1 flex flex-wrap items-center justify-center gap-1">
                                                                    {ticket.hasPaidExtras && (
                                                                        <span className="px-1.5 py-0.5 rounded bg-amber-100 border border-amber-500 text-amber-950 text-[10px] font-black inline-flex items-center gap-0.5">
                                                                            <DollarSign size={10} strokeWidth={2.8} />
                                                                            <span>{tk('badge_paid_extra')}</span>
                                                                        </span>
                                                                    )}
                                                                    {bulkPolicy && bulkPolicy.partyTrayQty >= 1 && (
                                                                        <span className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-black inline-flex items-center gap-1">
                                                                            <AlertTriangle size={10} strokeWidth={2.8} />
                                                                            <span>
                                                                                {tk('badge_fiesta_prep', {
                                                                                    mins: bulkPolicy.estimatedPrepMinutes,
                                                                                })}
                                                                            </span>
                                                                        </span>
                                                                    )}
                                                                    {bulkPolicy && bulkPolicy.partyTrayQty === 0 && bulkPolicy.requiresExtendedPrep && bulkPolicy.bulkOllasQty < 2 && (
                                                                        <span className="px-1.5 py-0.5 rounded bg-amber-600 text-white text-[10px] font-black inline-flex items-center gap-1">
                                                                            <AlertTriangle size={10} strokeWidth={2.8} />
                                                                            <span>
                                                                                {tk('badge_large_order_prep', {
                                                                                    mins: bulkPolicy.estimatedPrepMinutes,
                                                                                })}
                                                                            </span>
                                                                        </span>
                                                                    )}
                                                                    {bulkPolicy && bulkPolicy.bulkOllasQty >= 2 && (
                                                                        <span className="px-1.5 py-0.5 rounded bg-purple-700 text-white text-[10px] font-black inline-flex items-center gap-1">
                                                                            <AlertTriangle size={10} strokeWidth={2.8} />
                                                                            <span>
                                                                                {tk('badge_bulk_ollas_multi', {
                                                                                    mins: bulkPolicy.estimatedPrepMinutes,
                                                                                    qty: bulkPolicy.bulkOllasQty,
                                                                                    oz: bulkPolicy.bulkOllasTotalOz,
                                                                                })}
                                                                            </span>
                                                                        </span>
                                                                    )}
                                                                    {bulkPolicy && bulkPolicy.bulkOllasQty === 1 && (
                                                                        <span className="px-1.5 py-0.5 rounded bg-purple-100 border border-purple-500 text-purple-950 text-[10px] font-black inline-flex items-center gap-1">
                                                                            <AlertTriangle size={10} strokeWidth={2.8} />
                                                                            <span>{tk('badge_96oz_box')}</span>
                                                                        </span>
                                                                    )}
                                                                    {isDtWindow && isAtWindow && (
                                                                        <span className="px-1.5 py-0.5 rounded bg-blue-600 text-white text-[10px] font-black uppercase">
                                                                            {tk('dt_stage_window')}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            )}
                                                            {isDtWindow && viewMode === 'active' && (
                                                                <div className="mt-1.5 space-y-1 text-left">
                                                                    <div className="flex items-center justify-between text-[11px] font-extrabold">
                                                                        <span className={ticket.readiness.allReady ? 'text-emerald-700' : 'text-slate-700'}>
                                                                            {ticket.readiness.allReady
                                                                                ? tk('dt_kitchen_ready_badge')
                                                                                : tk('dt_readiness_label', {
                                                                                    ready: ticket.readiness.readyItems,
                                                                                    total: ticket.readiness.totalItems,
                                                                                })}
                                                                        </span>
                                                                        <span className="tabular-nums text-slate-600">{ticket.readiness.pct}%</span>
                                                                    </div>
                                                                    <div className="h-2 w-full rounded-full bg-slate-200 overflow-hidden">
                                                                        <div
                                                                            className={`h-full rounded-full transition-all duration-300 ${
                                                                                ticket.readiness.allReady ? 'bg-emerald-600' : 'bg-blue-600'
                                                                            }`}
                                                                            style={{ width: `${ticket.readiness.pct}%` }}
                                                                        />
                                                                    </div>
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}

                                                    {/* ===== CLEAN KDS BODY: FLAT WHITE (OR GREEN FULFILLED) + SIMPLE DASHED SEPARATORS ===== */}
                                                    <div className={`flex-1 px-2 pt-1 pb-2.5 space-y-1 ${isFulfilledView ? 'bg-[#D9EAD3]' : 'bg-white'}`}>
                                                        {flatRenderUnits.map(unit => {
                                                            if (unit.kind === 'bag') {
                                                                return (
                                                                    <div
                                                                        key={unit.key}
                                                                        className={`-mx-2 px-2.5 py-1.5 flex items-center justify-between gap-2 border-l-[6px] ${
                                                                            unit.isFirstInSlice ? 'mt-0.5 border-t' : 'mt-2.5 border-t-[3px]'
                                                                        } border-b ${
                                                                            isFulfilledView
                                                                                ? 'bg-emerald-300/75 border-l-emerald-950 border-t-emerald-950 border-b-emerald-700/60'
                                                                                : 'bg-slate-200 border-l-slate-950 border-t-slate-900 border-b-slate-400'
                                                                        }`}
                                                                    >
                                                                        <span
                                                                            className={`${isTv ? 'text-[16px]' : 'text-[13.5px]'} font-black uppercase tracking-wider leading-none ${
                                                                                isFulfilledView ? 'text-emerald-950' : 'text-slate-950'
                                                                            }`}
                                                                        >
                                                                            {unit.label}{unit.isContinued ? ` ${tk('group_continued_suffix')}` : ''}
                                                                        </span>
                                                                    </div>
                                                                )
                                                            }

                                                            if (unit.kind === 'sep') {
                                                                return (
                                                                    <div
                                                                        key={unit.key}
                                                                        className={`-mx-2 my-2 px-2 py-1.5 flex items-center gap-2 border-y ${
                                                                            isFulfilledView
                                                                                ? 'bg-emerald-300/55 border-emerald-700/50'
                                                                                : 'bg-slate-200/85 border-slate-300'
                                                                        }`}
                                                                    >
                                                                        <span
                                                                            aria-hidden="true"
                                                                            className={`flex-1 border-t-[3px] border-dashed ${
                                                                                isFulfilledView ? 'border-emerald-950' : 'border-slate-950'
                                                                            }`}
                                                                        />
                                                                        <span
                                                                            className={`${
                                                                                isTv ? 'text-[13px] px-3 py-0.5' : 'text-[11px] px-2.5 py-0.5'
                                                                            } font-black uppercase tracking-[0.14em] leading-none rounded border-2 shrink-0 ${
                                                                                isFulfilledView
                                                                                    ? 'bg-[#D9EAD3] border-emerald-950 text-emerald-950'
                                                                                    : 'bg-white border-slate-950 text-slate-950'
                                                                            }`}
                                                                        >
                                                                            {tk('separator_divider')}
                                                                        </span>
                                                                        <span
                                                                            aria-hidden="true"
                                                                            className={`flex-1 border-t-[3px] border-dashed ${
                                                                                isFulfilledView ? 'border-emerald-950' : 'border-slate-950'
                                                                            }`}
                                                                        />
                                                                    </div>
                                                                )
                                                            }

                                                            const item = unit.item
                                                            const isDone = item.done
                                                            const toastVisual = resolveToastKdsItemVisual(item.name)
                                                            const hasToastHighlight = toastVisual.bgHex !== '#FFFFFF'
                                                            const displayMods = slice.showGroupedUi
                                                                ? filterNonContainerModifiers(item.modifiers)
                                                                : item.modifiers

                                                            return (
                                                                <div
                                                                    key={unit.key}
                                                                    onClick={e => {
                                                                        if (viewMode === 'active' && isDtPrep) {
                                                                            e.stopPropagation()
                                                                            void handleToggleItemReady(ticket, item)
                                                                        }
                                                                    }}
                                                                    className={`px-1 py-0.5 rounded transition-colors ${
                                                                        isFulfilledView
                                                                            ? 'bg-transparent'
                                                                            : isDone
                                                                                ? 'bg-emerald-50/85 text-emerald-900'
                                                                                : ''
                                                                    }`}
                                                                >
                                                                    <div className="flex items-center gap-1.5 min-w-0">
                                                                        {isFulfilledView && (
                                                                            <span
                                                                                aria-hidden="true"
                                                                                className="h-2 w-2 rounded-full bg-emerald-700 shrink-0"
                                                                            />
                                                                        )}
                                                                        <span
                                                                            className={`${isTv ? 'min-w-[26px] text-[22px]' : 'min-w-[22px] text-[17.5px]'} font-bold tabular-nums leading-none inline-flex items-center justify-center shrink-0 ${
                                                                                isDone && !isFulfilledView
                                                                                    ? 'text-emerald-700'
                                                                                    : item.qty >= 2
                                                                                        ? 'text-red-600'
                                                                                        : 'text-slate-950'
                                                                            }`}
                                                                        >
                                                                            {isDone && !isFulfilledView ? <Check size={isTv ? 18 : 14} strokeWidth={3} /> : item.qty}
                                                                        </span>
                                                                        <span
                                                                            style={
                                                                                !isDone && hasToastHighlight
                                                                                    ? {
                                                                                        backgroundColor: toastVisual.bgHex,
                                                                                        color: '#000000',
                                                                                    }
                                                                                    : undefined
                                                                            }
                                                                            className={`${isTv ? 'text-[21px]' : 'text-[17px]'} font-semibold leading-snug tracking-tight ${
                                                                                !isDone && hasToastHighlight
                                                                                    ? 'flex-1 px-1.5 py-0.5 rounded-[2px]'
                                                                                    : ''
                                                                            } ${
                                                                                isDone && !isFulfilledView ? 'line-through text-emerald-800/70' : !hasToastHighlight ? 'text-black' : ''
                                                                            }`}
                                                                        >
                                                                            {toastVisual.kitchenName}
                                                                        </span>
                                                                    </div>

                                                                    {isBulkHotBeverage96Oz(item.name) && (
                                                                        <div className="mt-1 pl-7">
                                                                            <span className={`${isTv ? 'px-2 py-0.5 text-xs' : 'px-1.5 py-0.5 text-[10.5px]'} rounded bg-purple-100 border border-purple-600 text-purple-950 font-black tracking-wide inline-flex items-center gap-1`}>
                                                                                <AlertTriangle size={isTv ? 13 : 11} strokeWidth={2.8} />
                                                                                <span>
                                                                                    {tk('badge_96oz_item_alert', { oz: item.qty * 96 })}
                                                                                </span>
                                                                            </span>
                                                                        </div>
                                                                    )}

                                                                    {displayMods.length > 0 && (
                                                                        <div className="mt-0.5 pl-7 flex flex-col gap-0.5">
                                                                            {displayMods.map((mod, mIdx) => {
                                                                                if (mod.isPaidExtra) {
                                                                                    return (
                                                                                        <span
                                                                                            key={mIdx}
                                                                                            className={`${isTv ? 'text-[15px]' : 'text-[13.5px]'} text-red-700 font-semibold leading-tight inline-flex items-center gap-1`}
                                                                                        >
                                                                                            <span>{formatKdsModifierDisplay(mod.baseLabel)}</span>
                                                                                            <span className="px-1 py-0 rounded bg-amber-500 text-white text-[10px] font-black tabular-nums">
                                                                                                {mod.price > 0
                                                                                                    ? `+$${mod.price.toFixed(2)}`
                                                                                                    : tk('badge_extra_short')}
                                                                                            </span>
                                                                                        </span>
                                                                                    )
                                                                                }
                                                                                if (mod.isSideNote) {
                                                                                    return (
                                                                                        <span
                                                                                            key={mIdx}
                                                                                            className={`${isTv ? 'text-[15px]' : 'text-[13.5px]'} text-blue-800 font-semibold leading-tight`}
                                                                                        >
                                                                                            {formatKdsModifierDisplay(mod.cleanLabel)}
                                                                                        </span>
                                                                                    )
                                                                                }
                                                                                return (
                                                                                    <span
                                                                                        key={mIdx}
                                                                                        className={`${isTv ? 'text-[15px]' : 'text-[13.5px]'} text-red-700 font-semibold leading-tight`}
                                                                                    >
                                                                                        {formatKdsModifierDisplay(mod.cleanLabel)}
                                                                                    </span>
                                                                                )
                                                                            })}
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            )
                                                        })}
                                                    </div>

                                            {/* ===== NEXT-COLUMN CONTINUATION BANNER (WHEN TALL TICKET CONTINUES RIGHT) ===== */}
                                            {slice.continuesNext && (
                                                <div className="px-2.5 py-1 bg-slate-900 text-amber-300 border-t border-slate-800 flex items-center justify-between gap-1.5 text-[10.5px] font-black uppercase tracking-wide">
                                                    <span className="truncate">
                                                        {tk('continues_next_col', { part: slice.partIndex, total: slice.totalParts })}
                                                    </span>
                                                    <ArrowRight size={13} className="shrink-0" />
                                                </div>
                                            )}

                                            {/* ===== OPTIONAL FOOTER (ONLY ON FINAL PART FOR DRIVE-THRU WINDOW CONTROLS — RECENTLY FULFILLED USES DOUBLE-TAP!) ===== */}
                                            {!slice.continuesNext && viewMode === 'active' && isDtWindow && (
                                            <div className="p-2 bg-slate-50/80 border-t border-slate-200 space-y-1.5">
                                                {viewMode === 'active' && isDtWindow && (
                                                    <div className="space-y-1.5">
                                                        {/* Row 1: Payment Capture (CASH / CARD / EBT 0%) or Print Receipt */}
                                                        {ticket.isPendingWindowPay ? (
                                                            <div className="grid grid-cols-3 gap-1">
                                                                <button
                                                                    type="button"
                                                                    disabled={isBusy}
                                                                    onClick={() => void handleMarkDtPaid(ticket, 'CASH')}
                                                                    className="h-8 px-1.5 rounded-lg border border-emerald-400 bg-emerald-50 hover:bg-emerald-100 text-emerald-950 text-[11px] font-extrabold inline-flex items-center justify-center gap-1 cursor-pointer"
                                                                >
                                                                    <Banknote size={12} />
                                                                    <span className="truncate">{tk('dt_btn_pay_cash')}</span>
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    disabled={isBusy}
                                                                    onClick={() => void handleMarkDtPaid(ticket, 'CARD_NFC')}
                                                                    className="h-8 px-1.5 rounded-lg border border-blue-400 bg-blue-50 hover:bg-blue-100 text-blue-950 text-[11px] font-extrabold inline-flex items-center justify-center gap-1 cursor-pointer"
                                                                >
                                                                    <CreditCard size={12} />
                                                                    <span className="truncate">{tk('dt_btn_pay_card')}</span>
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    disabled={isBusy}
                                                                    onClick={() => void handleMarkDtPaid(ticket, 'EBT_FOOD')}
                                                                    title="EBT CalFresh (0.00% Tax)"
                                                                    className="h-8 px-1.5 rounded-lg border border-indigo-400 bg-indigo-50 hover:bg-indigo-100 text-indigo-950 text-[11px] font-extrabold inline-flex items-center justify-center gap-1 cursor-pointer"
                                                                >
                                                                    <span className="truncate">EBT 0%</span>
                                                                </button>
                                                            </div>
                                                        ) : (
                                                            <button
                                                                type="button"
                                                                disabled={isBusy}
                                                                onClick={async () => {
                                                                    const printed = await printDtWindowCustomerReceipt(
                                                                        ticket,
                                                                        ticket.paymentMethod || 'CARD_NFC'
                                                                    )
                                                                    setNotice({
                                                                        tone: printed ? 'ok' : 'warn',
                                                                        text: printed
                                                                            ? isEs
                                                                                ? `Recibo de cliente #${ticket.orderNumber} enviado a impresora`
                                                                                : `Customer receipt #${ticket.orderNumber} sent to printer`
                                                                            : isEs
                                                                                ? 'Sin impresora térmica configurada en este dispositivo'
                                                                                : 'No thermal printer configured on this device',
                                                                    })
                                                                }}
                                                                className="w-full h-8 px-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-[11px] font-extrabold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                                                            >
                                                                <Printer size={12} />
                                                                <span>{isEs ? 'Imprimir Recibo' : 'Print Receipt'}</span>
                                                            </button>
                                                        )}

                                                        {/* Row 2: Compact Window Control Dock (EN VENTANILLA / ESTACIONAR / DRIVE-OFF) */}
                                                        <div className="grid grid-cols-3 gap-1">
                                                            {!isAtWindow ? (
                                                                <button
                                                                    type="button"
                                                                    disabled={isBusy}
                                                                    onClick={() => void handleSetDtStage(ticket, 'AT_PAY_WINDOW')}
                                                                    className="h-8 px-1 rounded-lg border border-blue-300 bg-blue-50 hover:bg-blue-100 text-blue-950 text-[10.5px] font-extrabold inline-flex items-center justify-center gap-1 cursor-pointer"
                                                                >
                                                                    <Navigation size={11} />
                                                                    <span className="truncate">{tk('dt_btn_at_window')}</span>
                                                                </button>
                                                            ) : (
                                                                <span className="h-8 px-1 rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 text-[10.5px] font-extrabold inline-flex items-center justify-center gap-1">
                                                                    <CheckCircle2 size={11} />
                                                                    <span className="truncate">{tk('dt_stage_window')}</span>
                                                                </span>
                                                            )}

                                                            <button
                                                                type="button"
                                                                disabled={isBusy}
                                                                onClick={() => void handleSetDtStage(ticket, 'PULLED_FORWARD')}
                                                                className="h-8 px-1 rounded-lg border border-amber-400 bg-amber-50 hover:bg-amber-100 text-amber-950 text-[10.5px] font-extrabold inline-flex items-center justify-center gap-1 cursor-pointer"
                                                            >
                                                                <CornerUpRight size={11} />
                                                                <span className="truncate">{tk('dt_btn_pull_forward')}</span>
                                                            </button>

                                                            <button
                                                                type="button"
                                                                disabled={isBusy}
                                                                onClick={() => {
                                                                    setDriveOffTarget(ticket)
                                                                    setDriveOffPin('')
                                                                    setDriveOffNeedsPin(false)
                                                                    setDriveOffError(null)
                                                                }}
                                                                className="h-8 px-1 rounded-lg border border-red-300 bg-red-50 hover:bg-red-100 text-red-900 text-[10.5px] font-extrabold inline-flex items-center justify-center gap-1 cursor-pointer"
                                                            >
                                                                <Ban size={11} />
                                                                <span className="truncate">Drive-Off</span>
                                                            </button>
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                            )}
                                        </article>
                                            )
                                        })}
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>

                    {/* ===== DRIVE-THRU SCREEN 1: PULLED FORWARD (ESTACIONADOS) DEDICATED STRIP ===== */}
                    {isDtWindow && viewMode === 'active' && dtPulledForwardTickets.length > 0 && (
                        <section className="shrink-0 border-t-2 border-amber-300 bg-amber-50/70 px-3 py-2.5 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                    <CornerUpRight size={15} className="text-amber-700" />
                                    <span className="text-xs font-bold text-amber-950">
                                        {tk('dt_pulled_strip_title', { count: dtPulledForwardTickets.length })}
                                    </span>
                                    <span className="hidden md:inline text-[11px] text-amber-800">
                                        {tk('dt_pulled_strip_hint')}
                                    </span>
                                </div>
                            </div>
                            <div className="flex gap-2.5 overflow-x-auto pb-0.5">
                                {dtPulledForwardTickets.map(ticket => {
                                    const sev = computeSlaSeverity(ticket.elapsedSeconds, true, dtSosThresholds)
                                    const isBusy = busyOrderKey === ticket.key
                                    return (
                                        <div
                                            key={ticket.key}
                                            className="min-w-[270px] max-w-[310px] shrink-0 bg-white rounded-xl border-2 border-amber-300 p-2.5 flex flex-col gap-2 shadow-2xs"
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <div className="flex items-center gap-1.5 min-w-0">
                                                    <span className="text-sm font-extrabold text-slate-900 tabular-nums">
                                                        #{ticket.orderNumber}
                                                    </span>
                                                    {ticket.vehicleLabel && (
                                                        <span className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-[11px] font-bold text-slate-800 truncate">
                                                            {ticket.vehicleLabel}
                                                        </span>
                                                    )}
                                                </div>
                                                <span
                                                    className={`px-1.5 py-0.5 rounded text-[11px] font-bold tabular-nums ${
                                                        sev === 'crit'
                                                            ? 'bg-red-600 text-white'
                                                            : sev === 'warn'
                                                                ? 'bg-amber-100 text-amber-950'
                                                                : 'bg-emerald-50 text-emerald-800'
                                                    }`}
                                                >
                                                    {formatTimerClock(ticket.elapsedSeconds)}
                                                </span>
                                            </div>
                                            <div className="flex items-center justify-between text-[11px] font-semibold">
                                                <span className={ticket.readiness.allReady ? 'text-emerald-700 font-bold' : 'text-slate-600'}>
                                                    {ticket.readiness.allReady
                                                        ? tk('dt_kitchen_ready_badge')
                                                        : tk('dt_readiness_label', {
                                                            ready: ticket.readiness.readyItems,
                                                            total: ticket.readiness.totalItems,
                                                        })}
                                                </span>
                                                <span className={ticket.isPendingWindowPay ? 'text-amber-800 font-bold' : 'text-emerald-700'}>
                                                    {ticket.isPendingWindowPay ? `$${ticket.totalAmount.toFixed(2)}` : tk('dt_paid_badge')}
                                                </span>
                                            </div>
                                            <button
                                                type="button"
                                                disabled={isBusy}
                                                onClick={() => void handleBumpTicket(ticket)}
                                                className="h-9 w-full rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold inline-flex items-center justify-center gap-1 cursor-pointer"
                                            >
                                                <Check size={14} />
                                                <span>{tk('dt_btn_handoff')}</span>
                                            </button>
                                        </div>
                                    )
                                })}
                            </div>
                        </section>
                    )}
                </main>

                {/* ===== TOAST-STYLE COLLAPSIBLE RIGHT ALL DAY PRODUCTION PANEL (6-10FT READABLE) ===== */}
                {config.showAllDay && viewMode === 'active' && (
                    <aside className={`hidden md:flex ${isTv ? 'w-76 xl:w-84' : 'w-68 xl:w-76'} shrink-0 bg-white border-l-2 border-slate-200 flex-col overflow-hidden`}>
                        <div className="px-3 py-2 border-b border-slate-200 bg-slate-50 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="text-xs font-black uppercase tracking-wider text-slate-950 truncate">
                                        {tk('all_day_sidebar_title')}
                                    </span>
                                    <span className="px-2 py-0.5 rounded-md bg-red-600 text-white text-[11px] font-black tabular-nums">
                                        {allDayTotalUnits}
                                    </span>
                                </div>
                                <span className="px-1.5 py-0.5 rounded bg-white border border-slate-300 text-[10px] font-mono font-bold text-slate-700 shrink-0">
                                    A
                                </span>
                            </div>

                            <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-slate-200/80 border border-slate-200">
                                <button
                                    type="button"
                                    onClick={() => updateConfig({ allDayMode: 'item' })}
                                    className={`h-7 px-2 rounded-md text-[11px] font-extrabold transition-colors cursor-pointer truncate ${
                                        config.allDayMode === 'item'
                                            ? 'bg-white text-slate-950 shadow-2xs border border-slate-200'
                                            : 'text-slate-600 hover:text-slate-950'
                                    }`}
                                >
                                    {isEs ? 'Por Platillo' : 'By Item'}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => updateConfig({ allDayMode: 'modifiers' })}
                                    className={`h-7 px-2 rounded-md text-[11px] font-extrabold transition-colors cursor-pointer truncate ${
                                        config.allDayMode === 'modifiers'
                                            ? 'bg-white text-slate-950 shadow-2xs border border-slate-200'
                                            : 'text-slate-600 hover:text-slate-950'
                                    }`}
                                >
                                    {isEs ? 'Por Modificador' : 'By Modifier'}
                                </button>
                            </div>
                        </div>

                        <div className="flex-1 overflow-y-auto p-2 space-y-2">
                            {allDayEntries.length === 0 ? (
                                <p className="py-10 text-center text-xs font-semibold text-slate-400">{tk('all_day_empty')}</p>
                            ) : (
                                allDayEntries.map(entry => {
                                    const toastVisual = resolveToastKdsItemVisual(entry.name)
                                    const hasToastHighlight = toastVisual.bgHex !== '#FFFFFF'
                                    return (
                                    <div
                                        key={entry.name}
                                        className="rounded-xl bg-white border border-slate-200 overflow-hidden shadow-2xs"
                                    >
                                        <div className="p-2 flex items-center gap-2.5">
                                            <span
                                                className={`${isTv ? 'h-11 min-w-[50px] text-xl' : 'h-9 min-w-[40px] text-base'} px-2 rounded-lg bg-[#111827] text-white font-black tabular-nums inline-flex items-center justify-center shrink-0`}
                                            >
                                                {entry.qty}
                                            </span>
                                            <div className="min-w-0 flex-1">
                                                <span
                                                    style={
                                                        hasToastHighlight
                                                            ? {
                                                                backgroundColor: toastVisual.bgHex,
                                                                color: toastVisual.isDarkBg ? '#FFFFFF' : '#000000',
                                                            }
                                                            : undefined
                                                    }
                                                    className={`${isTv ? 'text-base' : 'text-[15px]'} font-black leading-tight break-words ${
                                                        hasToastHighlight
                                                            ? 'inline-block px-2 py-0.5 rounded-md'
                                                            : 'text-black'
                                                    }`}
                                                >
                                                    {toastVisual.kitchenName}
                                                </span>
                                            </div>
                                        </div>

                                        {config.allDayMode === 'modifiers' && entry.subgroups.length > 0 && (
                                            <div className="px-2 pb-2 pt-1.5 border-t border-black/10 bg-white/85 space-y-1">
                                                {entry.subgroups.map(sub => (
                                                    <div
                                                        key={sub.signature}
                                                        className={`px-2 py-1 rounded-lg border text-[11.5px] font-bold flex items-center justify-between gap-2 ${
                                                            sub.hasPaidExtra
                                                                ? 'bg-amber-50 border-amber-400 text-amber-950'
                                                                : sub.hasSideNote
                                                                    ? 'bg-blue-50 border-blue-400 text-blue-950'
                                                                    : sub.hasAlert
                                                                        ? 'bg-red-50 border-red-300 text-red-950'
                                                                        : 'bg-white border-slate-200 text-slate-800'
                                                        }`}
                                                    >
                                                        <span className="leading-snug break-words min-w-0">
                                                            {sub.label}
                                                        </span>
                                                        <span
                                                            className={`px-1.5 py-0.5 rounded font-black tabular-nums text-[11px] shrink-0 ${
                                                                sub.hasPaidExtra
                                                                    ? 'bg-amber-500 text-white'
                                                                    : 'bg-slate-900/10 text-slate-950'
                                                            }`}
                                                        >
                                                            {sub.qty}x
                                                        </span>
                                                    </div>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                    )
                                })
                            )}
                        </div>
                    </aside>
                )}
            </div>

            {/* ===== COMPACT 30px BOTTOM BUMP BAR, REALTIME STATUS & LIVE CLOCK STRIP ===== */}
            <footer className="h-[30px] shrink-0 bg-white border-t-2 border-slate-200 px-3 flex items-center justify-between gap-3 text-[11px] text-slate-700 overflow-x-auto">
                <div className="flex items-center gap-3 shrink-0">
                    <span className="inline-flex items-center gap-1 font-extrabold text-slate-800">
                        <Keyboard size={12} className="text-slate-500" />
                    </span>
                    <span className="inline-flex items-center gap-1 font-semibold">
                        <kbd className="px-1.5 py-0.2 rounded bg-slate-100 border border-slate-300 font-mono text-[10px] font-black text-slate-900">
                            1-9
                        </kbd>
                        <span>{tk('kbd_bump')}</span>
                    </span>
                    <span className="inline-flex items-center gap-1 font-semibold">
                        <kbd className="px-1.5 py-0.2 rounded bg-slate-100 border border-slate-300 font-mono text-[10px] font-black text-slate-900">
                            Enter
                        </kbd>
                        <span>{tk('kbd_oldest')}</span>
                    </span>
                    <span className="inline-flex items-center gap-1 font-semibold">
                        <kbd className="px-1.5 py-0.2 rounded bg-slate-100 border border-slate-300 font-mono text-[10px] font-black text-slate-900">
                            R
                        </kbd>
                        <span>{tk('kbd_recall')}</span>
                    </span>
                    <span className="inline-flex items-center gap-1 font-semibold">
                        <kbd className="px-1.5 py-0.2 rounded bg-slate-100 border border-slate-300 font-mono text-[10px] font-black text-slate-900">
                            A
                        </kbd>
                        <span>{tk('kbd_all_day')}</span>
                    </span>
                    {isDtWindow && (
                        <span className="inline-flex items-center gap-1 font-semibold">
                            <kbd className="px-1.5 py-0.2 rounded bg-amber-50 border border-amber-400 font-mono text-[10px] font-black text-amber-950">
                                P
                            </kbd>
                            <span>{tk('kbd_pull_forward')}</span>
                        </span>
                    )}
                    <div className="inline-flex items-center gap-1 ml-2 pl-2 border-l border-slate-200">
                        <button
                            type="button"
                            disabled={!scrollEdges.canLeft}
                            onClick={() => scrollBoardByPage(-1)}
                            className="h-6 px-1.5 rounded bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 inline-flex items-center justify-center disabled:opacity-35 cursor-pointer"
                        >
                            <ChevronLeft size={13} />
                        </button>
                        <span className="px-2 py-0.5 rounded bg-slate-900 text-white text-[10.5px] font-black tabular-nums">
                            {tk('tickets_counter', { count: displayedPrimaryTickets.length })}
                            {columnLayout.totalPages > 1 ? ` · ${safeColPage + 1}/${columnLayout.totalPages}` : ''}
                        </span>
                        <button
                            type="button"
                            disabled={!scrollEdges.canRight}
                            onClick={() => scrollBoardByPage(1)}
                            className="h-6 px-1.5 rounded bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-900 inline-flex items-center justify-center disabled:opacity-35 cursor-pointer"
                        >
                            <ChevronRight size={13} />
                        </button>
                    </div>
                </div>

                <div className="flex items-center gap-3 shrink-0">
                    <span
                        className={`inline-flex items-center gap-1.5 font-extrabold ${
                            authExpired
                                ? 'text-red-700'
                                : !isOnline
                                    ? 'text-amber-700'
                                    : 'text-emerald-700'
                        }`}
                    >
                        {authExpired ? (
                            <AlertTriangle size={12} className="text-red-600" />
                        ) : !isOnline ? (
                            <WifiOff size={12} className="text-amber-600" />
                        ) : realtimeConnected ? (
                            <span className="relative flex h-2.5 w-2.5">
                                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-600" />
                            </span>
                        ) : (
                            <Wifi size={12} className={isPolling ? 'animate-pulse text-emerald-600' : 'text-emerald-600'} />
                        )}
                        <Radio size={11} className={realtimeConnected ? 'text-emerald-600' : 'text-slate-400'} />
                        <span>
                            {authExpired
                                ? tk('auth_expired_badge')
                                : !isOnline
                                    ? tk('status_offline')
                                    : deadHoursMode
                                        ? tk('dead_hours_badge')
                                        : realtimeConnected
                                            ? tk('status_realtime')
                                            : isPolling
                                                ? tk('status_polling')
                                                : tk('status_online')}
                        </span>
                    </span>

                    {edgeHubConnected && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-300 text-emerald-800 text-[10.5px] font-extrabold">
                            <Server size={11} className="text-emerald-600" />
                            <span>LAN HUB</span>
                        </span>
                    )}

                    <span className="hidden lg:inline text-slate-300">|</span>
                    <span className="hidden lg:inline text-[10.5px] font-bold text-slate-500">
                        {tk('fifo_label')}
                    </span>
                    <span className="text-slate-300">|</span>
                    <span className="font-mono font-black text-slate-900 tabular-nums">
                        {formatLiveCaliforniaClock(nowMs)}
                    </span>
                </div>
            </footer>

            {/* ===== DRIVE-OFF CONFIRMATION MODAL (DT_WINDOW, LIGHT MODE SM TEG) ===== */}
            {driveOffTarget && (
                <div
                    className="fixed inset-0 z-[90] bg-slate-900/45 flex items-center justify-center p-4"
                    role="dialog"
                    aria-modal="true"
                >
                    <div className="w-full max-w-sm bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden">
                        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                            <div className="flex items-center gap-2">
                                <span className="h-8 w-8 rounded-lg bg-red-50 border border-red-200 text-red-600 flex items-center justify-center">
                                    <Ban size={16} />
                                </span>
                                <div>
                                    <h3 className="text-sm font-bold text-slate-900">
                                        {isEs ? 'Registrar Drive-Off' : 'Record Drive-Off'} #{driveOffTarget.orderNumber}
                                    </h3>
                                    <p className="text-[11px] text-slate-500">
                                        {isEs
                                            ? 'El auto se retiró sin pagar ni recoger la orden.'
                                            : 'Vehicle left Drive-Thru without paying or picking up.'}
                                    </p>
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={() => setDriveOffTarget(null)}
                                className="h-8 w-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center cursor-pointer"
                            >
                                <X size={15} />
                            </button>
                        </div>

                        <div className="p-5 space-y-3 text-xs">
                            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between">
                                <span className="font-semibold text-slate-700">
                                    {driveOffTarget.vehicleLabel || driveOffTarget.customerName}
                                </span>
                                <span className="font-extrabold text-slate-900 tabular-nums">
                                    ${driveOffTarget.totalAmount.toFixed(2)} USD
                                </span>
                            </div>

                            <label className="block space-y-1">
                                <span className="text-[11px] font-bold text-slate-700">
                                    {driveOffNeedsPin
                                        ? isEs
                                            ? 'PIN de Gerente (Requerido)'
                                            : 'Manager PIN (Required)'
                                        : isEs
                                            ? 'PIN de Gerente (si aplica en cuenta de cajero)'
                                            : 'Manager PIN (if required for cashier account)'}
                                </span>
                                <input
                                    type="password"
                                    inputMode="numeric"
                                    autoComplete="off"
                                    value={driveOffPin}
                                    onChange={e => setDriveOffPin(e.target.value)}
                                    placeholder={isEs ? 'Opcional para gerentes' : 'Optional for managers'}
                                    className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-slate-900 font-bold tracking-widest outline-none focus:border-red-500"
                                />
                            </label>

                            {driveOffError && (
                                <p className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-900 text-[11.5px] font-semibold">
                                    {driveOffError}
                                </p>
                            )}
                        </div>

                        <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 grid grid-cols-2 gap-2">
                            <button
                                type="button"
                                disabled={driveOffBusy}
                                onClick={() => setDriveOffTarget(null)}
                                className="h-10 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-bold cursor-pointer"
                            >
                                {isEs ? 'Cancelar' : 'Cancel'}
                            </button>
                            <button
                                type="button"
                                disabled={driveOffBusy}
                                onClick={() => void handleConfirmDriveOff()}
                                className="h-10 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer disabled:bg-slate-300"
                            >
                                {driveOffBusy
                                    ? isEs
                                        ? 'Registrando...'
                                        : 'Recording...'
                                    : isEs
                                        ? 'Confirmar Drive-Off'
                                        : 'Confirm Drive-Off'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ===== AJUSTES KDS DRAWER (LIGHT MODE SM TEG + GAVILAN GUARDIAN DIAGNOSTICS) ===== */}
            {settingsOpen && (
                <div
                    className="fixed inset-0 z-[80] bg-slate-900/45 flex items-center justify-end"
                    role="dialog"
                    aria-modal="true"
                >
                    <div className="w-full max-w-md h-full bg-white border-l border-slate-200 shadow-2xl flex flex-col">
                        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                            <div>
                                <h2 className="text-base font-bold text-slate-900">{tk('settings_title')}</h2>
                                <p className="text-xs text-slate-500">{tk('settings_subtitle')}</p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setSettingsOpen(false)}
                                className="h-9 w-9 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center cursor-pointer"
                            >
                                <X size={16} />
                            </button>
                        </div>

                        <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
                            {/* 1. Station Picker (Standard + Drive-Thru 2-KDS) */}
                            <div className="space-y-2">
                                <label className="text-[11px] font-bold uppercase tracking-wide text-slate-600">
                                    {tk('station_label')}
                                </label>
                                <div className="grid grid-cols-1 gap-1.5">
                                    {ALL_KDS_STATIONS.map(st => {
                                        const active = config.station === st
                                        const dt = isDriveThruStation(st)
                                        return (
                                            <button
                                                key={st}
                                                type="button"
                                                onClick={() => updateConfig({ station: st })}
                                                className={`px-3 py-2.5 rounded-xl border text-left font-semibold flex items-center justify-between cursor-pointer ${
                                                    active
                                                        ? 'bg-red-50 border-red-400 text-red-900'
                                                        : dt
                                                            ? 'bg-amber-50/70 border-amber-200 hover:bg-amber-100/70 text-amber-950'
                                                            : 'bg-white border-slate-200 hover:bg-slate-50 text-slate-800'
                                                }`}
                                            >
                                                <span>{stationFullLabel(st)}</span>
                                                <span
                                                    className={`px-2 py-0.5 rounded-md text-[11px] font-bold tabular-nums ${
                                                        active ? 'bg-red-600 text-white' : 'bg-white border border-slate-200 text-slate-700'
                                                    }`}
                                                >
                                                    {stationCounts[st]}
                                                </span>
                                            </button>
                                        )
                                    })}
                                </div>
                            </div>

                            {/* 2. Store Picker */}
                            <div className="pt-4 border-t border-slate-200 space-y-2">
                                <label className="text-[11px] font-bold uppercase tracking-wide text-slate-600">
                                    {tk('store_label')}
                                </label>
                                <select
                                    value={config.storeNumber}
                                    onChange={e => updateConfig({ storeNumber: Number(e.target.value) })}
                                    className="w-full px-3 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 font-semibold"
                                >
                                    {sortedStores.map(s => (
                                        <option key={s.storeNumber} value={s.storeNumber}>
                                            {formatStoreDisplayName(s.name)}
                                        </option>
                                    ))}
                                </select>
                            </div>

                            {/* 2.5. TV 10ft Mode, ALL_EXPO Filter & Drive-Thru SOS Thresholds */}
                            <div className="pt-4 border-t border-slate-200 space-y-3">
                                <label className="text-[11px] font-bold uppercase tracking-wide text-slate-600 block">
                                    {tk('settings_tv_sos_section')}
                                </label>

                                <div className="grid grid-cols-1 gap-2">
                                    <button
                                        type="button"
                                        onClick={() => updateConfig({ tvMode: !config.tvMode })}
                                        className={`px-3 py-2.5 rounded-xl border text-left font-semibold flex items-center justify-between cursor-pointer ${
                                            config.tvMode
                                                ? 'bg-red-50 border-red-400 text-red-900'
                                                : 'bg-white border-slate-200 hover:bg-slate-50 text-slate-800'
                                        }`}
                                    >
                                        <span className="inline-flex items-center gap-2">
                                            <Monitor size={14} className="text-red-600" />
                                            <span>{tk('settings_tv_mode_label')}</span>
                                        </span>
                                        <span className="text-[11px] font-bold">
                                            {config.tvMode ? tk('settings_on') : tk('settings_off')}
                                        </span>
                                    </button>

                                    <button
                                        type="button"
                                        onClick={() => updateConfig({ excludeDriveThruOnExpo: !config.excludeDriveThruOnExpo })}
                                        className={`px-3 py-2.5 rounded-xl border text-left font-semibold flex items-center justify-between cursor-pointer ${
                                            config.excludeDriveThruOnExpo
                                                ? 'bg-blue-50 border-blue-400 text-blue-900'
                                                : 'bg-white border-slate-200 hover:bg-slate-50 text-slate-800'
                                        }`}
                                    >
                                        <span className="inline-flex items-center gap-2">
                                            <Filter size={14} className="text-blue-600" />
                                            <span>{tk('settings_expo_no_dt_label')}</span>
                                        </span>
                                        <span className="text-[11px] font-bold">
                                            {config.excludeDriveThruOnExpo ? tk('settings_on') : tk('settings_off')}
                                        </span>
                                    </button>
                                </div>

                                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                                    <span className="text-[11px] font-bold text-slate-800 block">
                                        {tk('settings_dt_sos_title')}
                                    </span>
                                    <div className="grid grid-cols-2 gap-1.5">
                                        <button
                                            type="button"
                                            onClick={() =>
                                                updateConfig({
                                                    dtSosPreset: 'HME_ZOOM_NITRO',
                                                    dtSosWarnSec: DT_SOS_PRESET_HME.warnSec,
                                                    dtSosCritSec: DT_SOS_PRESET_HME.critSec,
                                                })
                                            }
                                            className={`px-2.5 py-2 rounded-lg border text-left cursor-pointer ${
                                                config.dtSosPreset === 'HME_ZOOM_NITRO'
                                                    ? 'bg-red-50 border-red-400 text-red-900 font-bold'
                                                    : 'bg-white border-slate-200 text-slate-700 font-semibold'
                                            }`}
                                        >
                                            <div className="text-[11px]">HME ZOOM Nitro</div>
                                            <div className="text-[10px] opacity-80">{'<=3:30 / 3:31-5:00 / >5:00'}</div>
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                updateConfig({
                                                    dtSosPreset: 'FAST_90_180',
                                                    dtSosWarnSec: DT_SOS_PRESET_FAST.warnSec,
                                                    dtSosCritSec: DT_SOS_PRESET_FAST.critSec,
                                                })
                                            }
                                            className={`px-2.5 py-2 rounded-lg border text-left cursor-pointer ${
                                                config.dtSosPreset === 'FAST_90_180'
                                                    ? 'bg-red-50 border-red-400 text-red-900 font-bold'
                                                    : 'bg-white border-slate-200 text-slate-700 font-semibold'
                                            }`}
                                        >
                                            <div className="text-[11px]">{tk('settings_dt_fast_preset')}</div>
                                            <div className="text-[10px] opacity-80">{'<1:30 / 1:30-3:00 / >3:00'}</div>
                                        </button>
                                    </div>
                                    <div className="grid grid-cols-2 gap-2 pt-1">
                                        <label className="space-y-1">
                                            <span className="text-[10.5px] font-semibold text-slate-600 block">
                                                {tk('settings_amber_sec')}
                                            </span>
                                            <input
                                                type="number"
                                                min={30}
                                                max={600}
                                                value={config.dtSosWarnSec}
                                                onChange={e =>
                                                    updateConfig({
                                                        dtSosPreset: 'CUSTOM',
                                                        dtSosWarnSec: Math.max(30, Number(e.target.value) || DT_SOS_PRESET_HME.warnSec),
                                                    })
                                                }
                                                className="w-full h-8 px-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-bold tabular-nums"
                                            />
                                        </label>
                                        <label className="space-y-1">
                                            <span className="text-[10.5px] font-semibold text-slate-600 block">
                                                {tk('settings_red_sec')}
                                            </span>
                                            <input
                                                type="number"
                                                min={45}
                                                max={900}
                                                value={config.dtSosCritSec}
                                                onChange={e =>
                                                    updateConfig({
                                                        dtSosPreset: 'CUSTOM',
                                                        dtSosCritSec: Math.max(45, Number(e.target.value) || DT_SOS_PRESET_HME.critSec),
                                                    })
                                                }
                                                className="w-full h-8 px-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-bold tabular-nums"
                                            />
                                        </label>
                                    </div>
                                </div>
                            </div>

                            {/* 3. POS / KDS Mode Switch */}
                            <div className="pt-4 border-t border-slate-200 space-y-2.5">
                                <span className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                                    <CreditCard size={14} className="text-red-600" />
                                    <span>{tk('switch_mode_section')}</span>
                                </span>
                                <p className="text-[11.5px] text-slate-500">{tk('switch_mode_desc')}</p>

                                {nativeBridge?.openServerConfigDialog ? (
                                    <div className="space-y-2">
                                        <button
                                            type="button"
                                            onClick={() => nativeBridge.openServerConfigDialog?.()}
                                            className="w-full py-2.5 px-3 rounded-xl bg-red-600 hover:bg-red-700 text-white font-semibold flex items-center justify-center gap-2 cursor-pointer"
                                        >
                                            <Server size={14} />
                                            <span>{tk('switch_to_pos')}</span>
                                        </button>
                                        <Link
                                            href={`/gavilan-pos/terminal?station=caja_1&store=${config.storeNumber}`}
                                            className="w-full py-2.5 px-3 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold flex items-center justify-center gap-1.5"
                                        >
                                            <CreditCard size={13} />
                                            <span>{tk('switch_to_pos_direct')}</span>
                                        </Link>
                                    </div>
                                ) : (
                                    <Link
                                        href={`/gavilan-pos/terminal?station=caja_1&store=${config.storeNumber}`}
                                        className="w-full py-2.5 px-3 rounded-xl bg-red-600 hover:bg-red-700 text-white font-semibold flex items-center justify-center gap-2"
                                    >
                                        <CreditCard size={14} />
                                        <span>{tk('switch_to_pos')}</span>
                                    </Link>
                                )}

                                <Link
                                    href="/gavilan-pos"
                                    className="w-full py-2.5 px-3 rounded-xl border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-800 font-semibold flex items-center justify-center gap-1.5"
                                >
                                    <ExternalLink size={13} />
                                    <span>{tk('open_admin_suite')}</span>
                                </Link>
                            </div>

                            {/* 4. Gavilan Guardian & Hardware Diagnostics */}
                            <div className="pt-4 border-t border-slate-200 space-y-3">
                                <span className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                                    <ShieldCheck size={14} className="text-red-600" />
                                    <span>{tk('guardian_section')}</span>
                                </span>

                                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5 text-[11.5px]">
                                    <div className="flex justify-between gap-2">
                                        <span className="text-slate-500">{tk('guardian_device_owner')}:</span>
                                        <span
                                            className={`font-bold ${
                                                guardianStatus?.isDeviceOwner ? 'text-emerald-700' : 'text-slate-600'
                                            }`}
                                        >
                                            {guardianStatus?.isDeviceOwner
                                                ? tk('guardian_owner_active')
                                                : tk('guardian_owner_standard')}
                                        </span>
                                    </div>
                                    <div className="flex justify-between gap-2">
                                        <span className="text-slate-500">{tk('hw_kiosk')}:</span>
                                        <span
                                            className={`font-semibold ${
                                                guardianStatus?.isLockTaskActive ? 'text-emerald-700' : 'text-slate-600'
                                            }`}
                                        >
                                            {guardianStatus?.isLockTaskActive ? tk('hw_kiosk_active') : tk('hw_kiosk_inactive')}
                                        </span>
                                    </div>
                                    <div className="flex justify-between gap-2">
                                        <span className="text-slate-500">{tk('guardian_status_bar')}:</span>
                                        <span className="font-semibold text-slate-900">
                                            {guardianStatus?.statusBarDisabled
                                                ? tk('guardian_status_bar_hidden')
                                                : tk('guardian_status_bar_visible')}
                                        </span>
                                    </div>
                                    <div className="flex justify-between gap-2">
                                        <span className="text-slate-500">{tk('hw_model')}:</span>
                                        <span className="font-semibold text-slate-900">
                                            {guardianStatus?.deviceModel || nativeInfo?.model || (typeof navigator !== 'undefined' ? navigator.platform : 'Web')}
                                        </span>
                                    </div>
                                    <div className="flex justify-between gap-2">
                                        <span className="text-slate-500">{tk('hw_android')}:</span>
                                        <span className="font-semibold text-slate-900">
                                            {guardianStatus
                                                ? `Android ${guardianStatus.androidRelease} (SDK ${guardianStatus.sdkInt})`
                                                : nativeInfo
                                                    ? `Android ${nativeInfo.androidRelease} (SDK ${nativeInfo.sdkInt})`
                                                    : 'Browser'}
                                        </span>
                                    </div>
                                    <div className="flex justify-between gap-2">
                                        <span className="text-slate-500">{tk('guardian_network')}:</span>
                                        <span className="font-mono font-semibold text-slate-900">
                                            {guardianStatus?.networkType ? `${guardianStatus.networkType} · ` : ''}
                                            {guardianStatus?.ipAddress || nativeInfo?.localIpv4 || (typeof window !== 'undefined' ? window.location.host : '-')}
                                        </span>
                                    </div>
                                    {guardianStatus && guardianStatus.totalRamMb > 0 && (
                                        <div className="flex justify-between gap-2">
                                            <span className="text-slate-500">{tk('guardian_ram')}:</span>
                                            <span className="font-mono font-semibold text-slate-900">
                                                {guardianStatus.freeRamMb} / {guardianStatus.totalRamMb} MB
                                            </span>
                                        </div>
                                    )}
                                    {guardianStatus && guardianStatus.uptimeMinutes > 0 && (
                                        <div className="flex justify-between gap-2">
                                            <span className="text-slate-500">{tk('guardian_uptime')}:</span>
                                            <span className="font-mono font-semibold text-slate-900">
                                                {guardianStatus.uptimeMinutes}m
                                            </span>
                                        </div>
                                    )}
                                    <div className="flex justify-between gap-2">
                                        <span className="text-slate-500">{tk('hw_bridge')}:</span>
                                        <span className={`font-semibold ${nativeInfo || guardianStatus ? 'text-emerald-700' : 'text-slate-600'}`}>
                                            {guardianStatus || nativeInfo
                                                ? `${tk('hw_bridge_connected')} v${guardianStatus?.appVersion || nativeInfo?.appVersion}`
                                                : tk('hw_bridge_browser')}
                                        </span>
                                    </div>
                                    <div className="flex justify-between gap-2">
                                        <span className="text-slate-500">{tk('hw_wakelock')}:</span>
                                        <span className={`font-semibold ${wakeLockActive ? 'text-emerald-700' : 'text-slate-700'}`}>
                                            {wakeLockActive ? tk('hw_wakelock_on') : tk('hw_wakelock_off')}
                                        </span>
                                    </div>
                                </div>

                                <div className="flex flex-wrap gap-2">
                                    <button
                                        type="button"
                                        onClick={() => void toggleBrowserFullscreen()}
                                        className="px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                    >
                                        <Maximize2 size={13} />
                                        <span>{tk('hw_fullscreen')}</span>
                                    </button>
                                    {nativeBridge?.enterKioskMode && (
                                        <button
                                            type="button"
                                            onClick={() => {
                                                nativeBridge.enterKioskMode?.()
                                                refreshNativeDiagnostics()
                                            }}
                                            className="px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                        >
                                            <Lock size={13} />
                                            <span>{tk('hw_enter_kiosk')}</span>
                                        </button>
                                    )}
                                    {nativeBridge?.exitKioskMode && (
                                        <button
                                            type="button"
                                            onClick={() => {
                                                nativeBridge.exitKioskMode?.()
                                                refreshNativeDiagnostics()
                                            }}
                                            className="px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                        >
                                            <Unlock size={13} />
                                            <span>{tk('hw_exit_kiosk')}</span>
                                        </button>
                                    )}
                                </div>
                            </div>
                        </div>

                        <div className="p-4 border-t border-slate-200 bg-slate-50">
                            <button
                                type="button"
                                onClick={() => setSettingsOpen(false)}
                                className="w-full py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-semibold cursor-pointer"
                            >
                                {tk('save_close')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Anti-Premature-Bump Confirmation Modal (Fiesta Platters 60/90m & >=2 Ollas 40m) */}
            {earlyBumpTarget && (
                <div
                    className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[2px] flex items-center justify-center p-4"
                    role="dialog"
                    aria-modal="true"
                >
                    <div className="w-full max-w-md bg-white rounded-2xl border-2 border-red-300 shadow-2xl overflow-hidden">
                        <div className="px-5 py-4 bg-red-50 border-b border-red-200 flex items-start gap-3">
                            <div className="h-10 w-10 rounded-xl bg-red-600 text-white flex items-center justify-center shrink-0">
                                <AlertTriangle size={20} />
                            </div>
                            <div className="min-w-0">
                                <h2 className="text-base font-extrabold text-slate-900">{tk('early_bump_title')}</h2>
                                <p className="text-xs font-bold text-red-700 mt-0.5">
                                    {tk('early_bump_subtitle', {
                                        num: earlyBumpTarget.ticket.orderNumber,
                                        elapsed: earlyBumpTarget.guard.elapsedMinutes,
                                        mins: earlyBumpTarget.guard.requiredPrepMinutes,
                                    })}
                                </p>
                            </div>
                        </div>
                        <div className="p-5 space-y-3 text-sm text-slate-700">
                            <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 text-xs font-bold leading-relaxed">
                                {tk('early_bump_warning')}
                            </div>
                            <p className="text-xs font-semibold text-slate-700 leading-relaxed">
                                {tk('early_bump_checklist')}
                            </p>
                            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-800 space-y-1 max-h-36 overflow-y-auto">
                                {earlyBumpTarget.ticket.allItems.map((it, idx) => (
                                    <div key={idx} className="font-bold">
                                        {it.qty}× {it.name}
                                    </div>
                                ))}
                            </div>
                        </div>
                        <div className="px-5 py-4 bg-slate-50 border-t border-slate-200 flex flex-col gap-2">
                            <button
                                type="button"
                                onClick={() => setEarlyBumpTarget(null)}
                                className="w-full py-3 rounded-xl bg-white hover:bg-slate-100 border-2 border-slate-300 text-slate-900 text-sm font-extrabold cursor-pointer"
                            >
                                {tk('early_bump_cancel')}
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    const targetTicket = earlyBumpTarget.ticket
                                    setEarlyBumpTarget(null)
                                    void handleBumpTicket(targetTicket, { forceEarlyConfirm: true })
                                }}
                                className="w-full py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer"
                            >
                                {tk('early_bump_confirm')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
