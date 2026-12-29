/**
 * @module components/drive-thru/KoreCashierFullscreenBoard
 * @description Vista de **Pantalla Completa para Cajera (Captura en Vivo en Toast POS)** del módulo
 *   Kore Drive-Thru. Diseñada en estilo claro nativo SM TEG de alto contraste para que la cajera vea
 *   en letra gigante todo lo que el cliente está pidiendo en Torre 1 (o Torre 2) y lo vaya capturando
 *   en Toast POS línea por línea sin errores.
 *
 * @businessRules
 * - **Modo Híbrido Automático (Anfitrión + Espejo en Vivo)**:
 *   1. Si el navegador actual tiene una sesión activa de Kore (ej. Mini PC o laptop probando), muestra
 *      el estado local con `0 ms` de latencia (sin interrumpir micrófono, WebSocket ni `COM3`).
 *   2. Si el navegador actual está en espera (ej. pantalla o tableta de la cajera en caja `?cashier=1`),
 *      se suscribe automáticamente al canal Supabase Realtime Broadcast
 *      `kore-dt-live:store-{storeId}:lane-{1|2}` y refleja en tiempo real (`< 150 ms`) todo lo que
 *      Kore está tomando en la Mini PC, con `0` consultas ni escrituras en PostgreSQL.
 * - **Screen Wake Lock 24/7 (`[UI-1]`)**: mantiene encendida la tableta de caja durante todo el turno
 *   mediante `useWakeLock(open)` (API nativa + fallback de video silencioso en iPadOS/Android con
 *   ahorro de batería) y re-adquiere en toques del tablero y al entrar a pantalla completa.
 * - **Auto-Reconexión Infalible + Preservación Total de Palomitas (`[UI-2 + UI-3]`)**:
 *   * Ante `CHANNEL_ERROR | TIMED_OUT | CLOSED`, ejecuta `supabase.removeChannel(channel)` y re-suscribe
 *     con backoff exponencial con jitter (`1.5s -> 3s -> 6s -> máx 15s`, pausado si `visibilityState !== 'visible'`).
 *   * Re-solicita `request_snapshot` en `visibilitychange -> visible`, `window.online` y por watchdog
 *     pasivo si pasan `> 22s` sin latido del Host mientras la pestaña es visible.
 *   * Jamás limpia `remoteSnapshot` a `null` en reconexiones de la misma tienda y torre, preservando
 *     intactas las palomitas `checkedLineIds` ya capturadas por la cajera en Toast POS.
 * - **Claridad Total en Intervención de Cajera (`[UI-4]`)**: cuando `cashierTakeoverActive === true`,
 *   muestra badge inequívoco `CAJERA ATENDIENDO · KORE SILENCIADA` y franja superior destacada con botón
 *   rápido para devolver la voz a Kore.
 * - **Fila Continua (`Bumper-to-Bumper`, `90 s`), Café `>7` Condimentos y Paridad Delivery (`[UI-5]`)**:
 *   * Guarda durante `90 s` la orden del carro saliente en un cajón colapsable superior
 *     (`📋 Carro anterior ({capturadas}/{total})`), auto-expandido si quedaron líneas sin palomear.
 *   * Indicador pulsante de `6 s` al llegar auto nuevo a Torre 1 / Torre 2.
 *   * Alerta ámbar cuando `Coffee` rebasa el tope `7` de Toast POS (`10x Sugar, 10x Liquid Creamer`) y
 *     etiqueta `📦 Empaque separado` cuando `line.notes` pide separación.
 *   * Paridad completa con `KoreLiveTicket` en `driverPickup` (`#ticket` Toast, `LISTA`/`EN COCINA`,
 *     piezas, sello y notas), `cancelReason` (ej. EBT comedor), `needsSalsaChoice` y modificadores en
 *     chips rojos de `removedAlerts`.
 * - **Diseño Nativo SM TEG + Cero Audio Local**: interfaz clara limpia sin banners oscuros "tipo IA",
 *   100% bilingüe ES/EN (`useLanguage`) y sin emitir sonidos locales para jamás colarse en la salida
 *   de audio de la Mini PC hacia el poste exterior.
 *
 * @dataFlow
 * - Props locales desde `KoreDriveThruSimulator` + suscripción Supabase Realtime Broadcast
 *   (`createClient().channel(buildKoreLiveLaneChannelName(storeId, watchLane))`) -> diff reactivo
 *   (`computeCashierLineChanges`) -> cajón de carro anterior (`90 s`) + tarjetas gigantes de captura POS
 *   + panel en vivo de voz del cliente.
 *
 * @notes
 * - Usa `useTabletFullscreen` (`lib/tablet-fullscreen.ts`) acoplado con `useWakeLock` (`lib/use-wake-lock.ts`).
 * - Cumple `.agents/rules/mandatory-surprise-loader.md` y `.agents/rules/ui-design-native-teg.md`.
 * - TEG-KoreNative v1.5.9 (2026-12-23): muestra renglón de descuento automático (`activeTotals.discountCents` /
 *   `promoApplied`, ej. `Taco Tuesday −$0.60`) y subtotal bruto antes del descuento cuando `discountCents > 0`.
 * - TEG-KoreNative v1.6.0 (2026-12-23): agrupa visualmente múltiples sub-órdenes (`ORDEN 1` rojo, `ORDEN 2` sky,
 *   `ORDEN 3` violet, `ORDEN 4` orange) con totales independientes, `X/Y capturados`, `TOMANDO AHORA` y badge
 *   `ORDEN N` en `Carro anterior` (`90 s`); una orden normal se mantiene plana idéntica.
 */
'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    AlertTriangle,
    Bot,
    Car,
    Check,
    CheckCircle2,
    ChevronDown,
    ChevronUp,
    ClipboardList,
    Hash,
    Headphones,
    Loader2,
    MapPin,
    Maximize,
    Minimize,
    Package,
    PhoneCall,
    PhoneOff,
    Plus,
    Radio,
    RotateCcw,
    ShieldCheck,
    ShoppingBag,
    Sun,
    Trash2,
    Truck,
    User,
    Volume2,
    VolumeX,
    X,
    XCircle,
} from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import KoreOutOfStockButton from './KoreOutOfStockModal'
import { formatStoreDisplayName } from '@/lib/store-display'
import { createClient } from '@/lib/supabase-client'
import { useTabletFullscreen } from '@/lib/tablet-fullscreen'
import { useWakeLock } from '@/lib/use-wake-lock'
import { formatUsdCents } from '@/components/drive-thru/KoreLiveTicket'
import type {
    KoreDriverOrderLookupStatus,
    KoreDriverPickup,
    KoreDriverPickupOrder,
    KoreOrderLine,
    KoreOrderState,
    KoreOrderTotals,
} from '@/lib/drive-thru-kore-order'
import {
    analyzeCashierLineNotes,
    buildArchivedPreviousCarOrder,
    buildKoreLiveLaneChannelName,
    classifyCashierModifierTone,
    computeCashierLineChanges,
    computeKoreBroadcastReconnectDelayMs,
    formatCashierRemovedLineChip,
    groupOrderLinesBySubOrder,
    KORE_LIVE_BROADCAST_EVENT_CONTROL,
    KORE_LIVE_BROADCAST_EVENT_REQUEST,
    KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
    KORE_LIVE_HOST_HEARTBEAT_WATCHDOG_MS,
    KORE_NEW_CAR_PULSE_MS,
    resolveCashierResetToken,
    shouldTriggerNewCarArrivalPulse,
    type CashierArchivedCarOrder,
    type KoreLiveBroadcastPhase,
    type KoreLiveBroadcastSnapshot,
    type KoreLiveControlAction,
    type KoreLiveLaneNumber,
    type KoreLiveTranscriptItem,
} from '@/lib/kore-live-broadcast'

interface RemovedAlertEntry {
    line: KoreOrderLine
    removedAtMs: number
}

interface OutgoingCarTracker {
    resetToken: string | null
    laneNum: KoreLiveLaneNumber | null
    order: KoreOrderState | null
    totals: KoreOrderTotals | null
    checkedLineIds: Record<string, boolean>
}

export interface KoreCashierFullscreenBoardProps {
    open: boolean
    onClose: () => void
    storeId: number
    storeName: string
    customerStoreName: string | null
    defaultLaneNum: KoreLiveLaneNumber
    /** Estado local en memoria del simulador (usado en modo Anfitrión cuando este equipo corre Kore). */
    localPhase: KoreLiveBroadcastPhase
    localOrder: KoreOrderState
    localTotals: KoreOrderTotals
    localTaxRatePct: number | null
    localTaxIsEstimate: boolean
    localTranscript: readonly KoreLiveTranscriptItem[]
    localInterimText: string
    localVehiclePresent: boolean | null
    localKoreSpeaking: boolean
    localCashierTakeoverActive?: boolean
    localElapsedSec: number
    localResetKey: number
    /** `true` si este navegador es quien opera el audio/COM3 local en el carril actual. */
    isLocalHostActive: boolean
    /** Inicia o detiene la interacción en tiempo real con Kore (localmente en este equipo). */
    onLocalStartSession: () => void
    onLocalStopSession: () => void
    onLocalCashierTakeover?: () => void
    onLocalReleaseCashierTakeover?: () => void
    localStartDisabled?: boolean
}

function getSubOrderVisualSpec(subOrder: number): {
    container: string
    header: string
    badge: string
    pill: string
    totalText: string
} {
    switch (subOrder) {
        case 2:
            return {
                container: 'border-sky-300 dark:border-sky-800 bg-sky-50/25 dark:bg-sky-950/15',
                header: 'bg-sky-50 dark:bg-sky-950/45 border-b border-sky-200 dark:border-sky-800/80',
                badge: 'bg-sky-600 text-white',
                pill: 'bg-sky-100 dark:bg-sky-950/70 text-sky-900 dark:text-sky-200 border-sky-300 dark:border-sky-700',
                totalText: 'text-sky-900 dark:text-sky-200',
            }
        case 3:
            return {
                container: 'border-violet-300 dark:border-violet-800 bg-violet-50/25 dark:bg-violet-950/15',
                header: 'bg-violet-50 dark:bg-violet-950/45 border-b border-violet-200 dark:border-violet-800/80',
                badge: 'bg-violet-600 text-white',
                pill: 'bg-violet-100 dark:bg-violet-950/70 text-violet-900 dark:text-violet-200 border-violet-300 dark:border-violet-700',
                totalText: 'text-violet-900 dark:text-violet-200',
            }
        case 4:
            return {
                container: 'border-orange-300 dark:border-orange-800 bg-orange-50/25 dark:bg-orange-950/15',
                header: 'bg-orange-50 dark:bg-orange-950/45 border-b border-orange-200 dark:border-orange-800/80',
                badge: 'bg-orange-600 text-white',
                pill: 'bg-orange-100 dark:bg-orange-950/70 text-orange-900 dark:text-orange-200 border-orange-300 dark:border-orange-700',
                totalText: 'text-orange-900 dark:text-orange-200',
            }
        default:
            return {
                container: 'border-red-300 dark:border-red-800 bg-red-50/20 dark:bg-red-950/15',
                header: 'bg-red-50 dark:bg-red-950/45 border-b border-red-200 dark:border-red-800/80',
                badge: 'bg-red-600 text-white',
                pill: 'bg-red-100 dark:bg-red-950/70 text-red-900 dark:text-red-200 border-red-300 dark:border-red-700',
                totalText: 'text-red-900 dark:text-red-200',
            }
    }
}

function formatElapsedMmSs(sec: number): string {
    const safe = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0
    const m = Math.floor(safe / 60)
    const s = safe % 60
    return `${m}:${String(s).padStart(2, '0')}`
}

function platformBadgeLightDarkClasses(platform: string): string {
    const norm = platform.trim().toLowerCase()
    if (norm.includes('doordash')) return 'bg-rose-600 text-white'
    if (norm.includes('uber')) return 'bg-emerald-600 text-white'
    if (norm.includes('grubhub')) return 'bg-orange-600 text-white'
    if (norm.includes('postmates') || norm.includes('caviar')) return 'bg-indigo-600 text-white'
    if (norm.includes('gavilan')) return 'bg-amber-400 text-slate-950'
    return 'bg-sky-600 text-white'
}

function driverLookupNativeBadgeSpec(
    lookupStatus: KoreDriverOrderLookupStatus | string | null | undefined
): { i18nKey: string; classes: string } | null {
    switch (lookupStatus) {
        case 'ready':
            return {
                i18nKey: 'drive_thru.kore_driver_status_ready',
                classes:
                    'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-700',
            }
        case 'preparing':
            return {
                i18nKey: 'drive_thru.kore_driver_status_preparing',
                classes:
                    'bg-amber-100 dark:bg-amber-950/60 text-amber-950 dark:text-amber-200 border-amber-300 dark:border-amber-700',
            }
        case 'already_handed':
            return {
                i18nKey: 'drive_thru.kore_driver_status_handed',
                classes:
                    'bg-orange-100 dark:bg-orange-950/60 text-orange-950 dark:text-orange-200 border-orange-300 dark:border-orange-700',
            }
        case 'ambiguous':
        case 'not_found':
            return {
                i18nKey: 'drive_thru.kore_driver_status_verify',
                classes:
                    'bg-rose-100 dark:bg-rose-950/60 text-rose-900 dark:text-rose-200 border-rose-300 dark:border-rose-700',
            }
        default:
            return null
    }
}

const EMPTY_ORDER_STATE: KoreOrderState = {
    lines: [],
    status: 'building',
    version: 0,
    nextLineNumber: 1,
}

const EMPTY_TOTALS_STATE: KoreOrderTotals = {
    lineCount: 0,
    itemCount: 0,
    subtotalCents: 0,
    taxRatePct: 0,
    taxCents: 0,
    totalCents: 0,
}

export default function KoreCashierFullscreenBoard({
    open,
    onClose,
    storeId,
    storeName,
    customerStoreName,
    defaultLaneNum,
    localPhase,
    localOrder,
    localTotals,
    localTaxRatePct,
    localTaxIsEstimate,
    localTranscript,
    localInterimText,
    localVehiclePresent,
    localKoreSpeaking,
    localCashierTakeoverActive = false,
    localElapsedSec,
    localResetKey,
    isLocalHostActive,
    onLocalStartSession,
    onLocalStopSession,
    onLocalCashierTakeover,
    onLocalReleaseCashierTakeover,
    localStartDisabled = false,
}: KoreCashierFullscreenBoardProps) {
    const { t } = useLanguage()
    const containerRef = useRef<HTMLDivElement | null>(null)
    const speechScrollRef = useRef<HTMLDivElement | null>(null)
    const mirrorChannelRef = useRef<ReturnType<ReturnType<typeof createClient>['channel']> | null>(null)

    // [UI-1] Screen Wake Lock 24/7 para tableta de cajera durante todo el turno
    const wakeLock = useWakeLock(open)
    const nudgeWakeLock = useCallback(() => {
        if (open && !wakeLock.isActive) {
            void wakeLock.requestNow()
        }
    }, [open, wakeLock])

    const { isFullscreen: isNativeFullscreen, toggleFullscreen: toggleNativeFullscreen } = useTabletFullscreen({
        containerRef,
        onBeforeEnter: () => {
            void wakeLock.requestNow()
        },
    })

    const [watchLane, setWatchLane] = useState<KoreLiveLaneNumber>(defaultLaneNum)
    const [remoteSnapshot, setRemoteSnapshot] = useState<KoreLiveBroadcastSnapshot | null>(null)
    const [mirrorConnected, setMirrorConnected] = useState(false)
    const [mirrorReconnecting, setMirrorReconnecting] = useState(false)
    const [reconnectEpoch, setReconnectEpoch] = useState(0)
    const [remoteCmdPending, setRemoteCmdPending] = useState<KoreLiveControlAction | null>(null)

    // Estado de captura de la cajera en Toast POS
    const [checkedLineIds, setCheckedLineIds] = useState<Record<string, boolean>>({})
    const [modifiedAlertIds, setModifiedAlertIds] = useState<Record<string, boolean>>({})
    const [newLineIds, setNewLineIds] = useState<Record<string, boolean>>({})
    const [removedAlerts, setRemovedAlerts] = useState<RemovedAlertEntry[]>([])

    // [UI-5] Cajón "Orden del carro anterior" (90 s) para fila continua Bumper-to-Bumper
    const [previousCar, setPreviousCar] = useState<CashierArchivedCarOrder | null>(null)
    const [previousCarExpanded, setPreviousCarExpanded] = useState<boolean>(false)
    const [previousCarSecLeft, setPreviousCarSecLeft] = useState<number>(0)

    // [UI-5] Indicador pulsante de llegada de vehículo (6 s)
    const [newCarArrivalPulse, setNewCarArrivalPulse] = useState<boolean>(false)

    const mirrorConnectedRef = useRef<boolean>(false)
    const remoteSnapshotRef = useRef<KoreLiveBroadcastSnapshot | null>(null)
    remoteSnapshotRef.current = remoteSnapshot
    const remoteScopeKeyRef = useRef<string>('')
    const lastHostHeartbeatAtRef = useRef<number>(0)
    const reconnectAttemptRef = useRef<number>(0)
    const needsReconnectOnVisibleRef = useRef<boolean>(false)

    const prevLinesRef = useRef<KoreOrderLine[]>([])
    const prevSigsRef = useRef<Record<string, string>>({})
    const lastResetKeyRef = useRef<string>('')
    const savedChecksByTokenRef = useRef<Record<string, Record<string, boolean>>>({})
    const outgoingCarRef = useRef<OutgoingCarTracker>({
        resetToken: null,
        laneNum: null,
        order: null,
        totals: null,
        checkedLineIds: {},
    })
    const arrivalTrackerRef = useRef<{
        initialized: boolean
        vehiclePresent: boolean | null
        phase: KoreLiveBroadcastPhase
        resetToken: string | null
    }>({
        initialized: false,
        vehiclePresent: null,
        phase: 'idle',
        resetToken: null,
    })
    const arrivalPulseTimerRef = useRef<number | null>(null)
    const timersRef = useRef<number[]>([])

    useEffect(() => {
        setWatchLane(defaultLaneNum)
    }, [defaultLaneNum])

    // Determina si mostramos el estado local directo o el espejo Realtime desde la Mini PC
    const useLocalFeed = isLocalHostActive && watchLane === defaultLaneNum

    // [UI-3] Solo limpiar remoteSnapshot cuando cambia realmente la tienda o el carril vigilado (JAMÁS en reconexiones del mismo carril)
    useEffect(() => {
        const nextScopeKey = `${storeId}:${watchLane}`
        if (remoteScopeKeyRef.current !== nextScopeKey) {
            remoteScopeKeyRef.current = nextScopeKey
            lastHostHeartbeatAtRef.current = 0
            reconnectAttemptRef.current = 0
            needsReconnectOnVisibleRef.current = false
            setRemoteSnapshot(null)
            setMirrorReconnecting(false)
        }
    }, [storeId, watchLane])

    // [UI-2 + UI-3] Suscripción Supabase Realtime Broadcast con Auto-Reconexión Exponencial + Watchdog 22s + Preservación de Snapshot
    useEffect(() => {
        if (!open || useLocalFeed || !storeId) {
            mirrorConnectedRef.current = false
            setMirrorConnected(false)
            setMirrorReconnecting(false)
            return
        }

        let cancelled = false
        let reconnectScheduled = false
        let reconnectTimerId: number | null = null
        let healthyResetTimerId: number | null = null
        let wakeVerifyTimerId: number | null = null

        const supabase = createClient()
        const channelName = buildKoreLiveLaneChannelName(storeId, watchLane)
        const channel = supabase.channel(channelName, {
            config: { broadcast: { self: false } },
        })
        mirrorChannelRef.current = channel

        const sendSnapshotRequest = () => {
            if (cancelled || !mirrorConnectedRef.current) return
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            void channel.send({
                type: 'broadcast',
                event: KORE_LIVE_BROADCAST_EVENT_REQUEST,
                payload: { storeId, laneNum: watchLane, requestedAtMs: Date.now() },
            })
        }

        const scheduleReconnect = (immediate = false) => {
            if (cancelled || reconnectScheduled) return
            reconnectScheduled = true
            mirrorConnectedRef.current = false
            setMirrorConnected(false)
            setMirrorReconnecting(true)
            if (healthyResetTimerId !== null) {
                window.clearTimeout(healthyResetTimerId)
                healthyResetTimerId = null
            }
            if (mirrorChannelRef.current === channel) {
                mirrorChannelRef.current = null
            }
            void supabase.removeChannel(channel)

            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
                needsReconnectOnVisibleRef.current = true
                return
            }

            const delayMs = immediate
                ? 120
                : computeKoreBroadcastReconnectDelayMs(reconnectAttemptRef.current)
            if (!immediate) {
                reconnectAttemptRef.current = Math.min(10, reconnectAttemptRef.current + 1)
            }
            reconnectTimerId = window.setTimeout(() => {
                reconnectTimerId = null
                if (!cancelled) {
                    setReconnectEpoch(prev => prev + 1)
                }
            }, delayMs)
        }

        channel
            .on('broadcast', { event: KORE_LIVE_BROADCAST_EVENT_SNAPSHOT }, (msg: { payload?: unknown }) => {
                if (cancelled) return
                const payload = msg?.payload as KoreLiveBroadcastSnapshot | undefined
                if (!payload || payload.v !== 1 || payload.storeId !== storeId || payload.laneNum !== watchLane) {
                    return
                }
                lastHostHeartbeatAtRef.current = Date.now()
                reconnectAttemptRef.current = 0
                needsReconnectOnVisibleRef.current = false
                if (wakeVerifyTimerId !== null) {
                    window.clearTimeout(wakeVerifyTimerId)
                    wakeVerifyTimerId = null
                }
                setMirrorReconnecting(false)
                setRemoteSnapshot(payload)
                setRemoteCmdPending(null)
            })
            .subscribe(status => {
                if (cancelled) return
                if (status === 'SUBSCRIBED') {
                    mirrorConnectedRef.current = true
                    needsReconnectOnVisibleRef.current = false
                    setMirrorConnected(true)
                    setMirrorReconnecting(false)
                    sendSnapshotRequest()
                    if (healthyResetTimerId !== null) window.clearTimeout(healthyResetTimerId)
                    healthyResetTimerId = window.setTimeout(() => {
                        healthyResetTimerId = null
                        if (!cancelled && mirrorConnectedRef.current) {
                            reconnectAttemptRef.current = 0
                        }
                    }, 4_500)
                } else if (status === 'CHANNEL_ERROR' || status === 'CLOSED' || status === 'TIMED_OUT') {
                    scheduleReconnect(false)
                }
            })

        // Watchdog pasivo continuo (nunca muere tras el primer snapshot de la mañana):
        // - Si aún no hay snapshot inicial, re-solicita cada 5 s mientras la pestaña esté visible.
        // - Si ya había snapshot y pasan > 22 s sin latido del Host mientras está visible, re-envía request_snapshot.
        const watchdogIntervalId = window.setInterval(() => {
            if (cancelled) return
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            if (!mirrorConnectedRef.current) return
            const now = Date.now()
            const hasSnap = remoteSnapshotRef.current !== null
            if (!hasSnap) {
                sendSnapshotRequest()
                return
            }
            if (
                lastHostHeartbeatAtRef.current > 0 &&
                now - lastHostHeartbeatAtRef.current > KORE_LIVE_HOST_HEARTBEAT_WATCHDOG_MS
            ) {
                sendSnapshotRequest()
            }
        }, 5_500)

        const onVisibilityChange = () => {
            if (cancelled || typeof document === 'undefined') return
            if (document.visibilityState !== 'visible') return

            if (needsReconnectOnVisibleRef.current || !mirrorConnectedRef.current) {
                needsReconnectOnVisibleRef.current = false
                reconnectAttemptRef.current = 0
                if (reconnectTimerId !== null) {
                    window.clearTimeout(reconnectTimerId)
                    reconnectTimerId = null
                }
                if (reconnectScheduled) {
                    setReconnectEpoch(prev => prev + 1)
                } else {
                    scheduleReconnect(true)
                }
                return
            }

            const heartbeatBeforeWake = lastHostHeartbeatAtRef.current
            const wasStaleBeforeWake =
                heartbeatBeforeWake > 0 &&
                Date.now() - heartbeatBeforeWake > KORE_LIVE_HOST_HEARTBEAT_WATCHDOG_MS
            sendSnapshotRequest()

            if (wasStaleBeforeWake) {
                if (wakeVerifyTimerId !== null) window.clearTimeout(wakeVerifyTimerId)
                wakeVerifyTimerId = window.setTimeout(() => {
                    wakeVerifyTimerId = null
                    if (cancelled || typeof document === 'undefined' || document.visibilityState !== 'visible') return
                    if (lastHostHeartbeatAtRef.current === heartbeatBeforeWake) {
                        reconnectAttemptRef.current = 0
                        scheduleReconnect(true)
                    }
                }, 4_000)
            }
        }

        const onWindowOnline = () => {
            if (cancelled) return
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
                needsReconnectOnVisibleRef.current = true
                return
            }
            reconnectAttemptRef.current = 0
            if (!mirrorConnectedRef.current) {
                if (reconnectTimerId !== null) {
                    window.clearTimeout(reconnectTimerId)
                    reconnectTimerId = null
                }
                if (reconnectScheduled) {
                    setReconnectEpoch(prev => prev + 1)
                } else {
                    scheduleReconnect(true)
                }
                return
            }
            sendSnapshotRequest()
        }

        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', onVisibilityChange)
        }
        if (typeof window !== 'undefined') {
            window.addEventListener('online', onWindowOnline)
        }

        return () => {
            cancelled = true
            window.clearInterval(watchdogIntervalId)
            if (reconnectTimerId !== null) window.clearTimeout(reconnectTimerId)
            if (healthyResetTimerId !== null) window.clearTimeout(healthyResetTimerId)
            if (wakeVerifyTimerId !== null) window.clearTimeout(wakeVerifyTimerId)
            if (typeof document !== 'undefined') {
                document.removeEventListener('visibilitychange', onVisibilityChange)
            }
            if (typeof window !== 'undefined') {
                window.removeEventListener('online', onWindowOnline)
            }
            mirrorConnectedRef.current = false
            setMirrorConnected(false)
            if (mirrorChannelRef.current === channel) {
                mirrorChannelRef.current = null
            }
            void supabase.removeChannel(channel)
        }
    }, [open, useLocalFeed, storeId, watchLane, reconnectEpoch])

    // Snapshot efectivo unificado (local 0 ms o espejo en vivo < 150 ms)
    const activePhase: KoreLiveBroadcastPhase = useLocalFeed ? localPhase : (remoteSnapshot?.phase ?? 'idle')
    const activeOrder: KoreOrderState = useLocalFeed
        ? localOrder
        : (remoteSnapshot?.order ?? EMPTY_ORDER_STATE)
    const activeTotals: KoreOrderTotals = useLocalFeed
        ? localTotals
        : (remoteSnapshot?.totals ?? EMPTY_TOTALS_STATE)
    const activeTaxRatePct = useLocalFeed ? localTaxRatePct : (remoteSnapshot?.taxRatePct ?? null)
    const activeTaxIsEstimate = useLocalFeed ? localTaxIsEstimate : (remoteSnapshot?.taxIsEstimate ?? true)
    const activeTranscript: readonly KoreLiveTranscriptItem[] = useLocalFeed
        ? localTranscript
        : (remoteSnapshot?.transcript ?? [])
    const activeInterimText = useLocalFeed ? localInterimText : (remoteSnapshot?.interimText ?? '')
    const activeVehiclePresent = useLocalFeed ? localVehiclePresent : (remoteSnapshot?.vehiclePresent ?? null)
    const activeKoreSpeaking = useLocalFeed ? localKoreSpeaking : (remoteSnapshot?.koreSpeaking ?? false)
    const activeCashierTakeover = useLocalFeed
        ? localCashierTakeoverActive
        : (remoteSnapshot?.cashierTakeoverActive === true)
    const activeElapsedSec = useLocalFeed ? localElapsedSec : (remoteSnapshot?.elapsedSec ?? 0)
    const activeResetToken = resolveCashierResetToken({
        useLocalFeed,
        storeId,
        watchLane,
        localResetKey,
        remoteSnapshot,
    })
    const displayStoreName = formatStoreDisplayName(useLocalFeed ? storeName : (remoteSnapshot?.storeName || storeName))
    const displayCustomerStore = useLocalFeed ? customerStoreName : (remoteSnapshot?.customerStoreName ?? customerStoreName)

    // Limpieza de timers al desmontar
    useEffect(() => {
        return () => {
            timersRef.current.forEach(id => window.clearTimeout(id))
            timersRef.current = []
            if (arrivalPulseTimerRef.current !== null) {
                window.clearTimeout(arrivalPulseTimerRef.current)
                arrivalPulseTimerRef.current = null
            }
        }
    }, [])

    // Tecla Escape para cerrar cuando no está en fullscreen nativo
    useEffect(() => {
        if (!open) return
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !document.fullscreenElement) {
                onClose()
            }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [open, onClose])

    // [UI-5] Expiración automática (90 s) y contador visible del cajón "Carro anterior"
    useEffect(() => {
        if (!open || !previousCar) {
            setPreviousCarSecLeft(0)
            return
        }
        const updateCountdown = () => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            const remainingMs = previousCar.expiresAtMs - Date.now()
            if (remainingMs <= 0) {
                setPreviousCar(null)
                setPreviousCarSecLeft(0)
                return
            }
            setPreviousCarSecLeft(Math.ceil(remainingMs / 1000))
        }
        updateCountdown()
        const expireDelayMs = Math.max(50, previousCar.expiresAtMs - Date.now())
        const expireId = window.setTimeout(() => {
            setPreviousCar(null)
            setPreviousCarSecLeft(0)
        }, expireDelayMs)
        const tickId = window.setInterval(updateCountdown, 1_000)
        return () => {
            window.clearTimeout(expireId)
            window.clearInterval(tickId)
        }
    }, [open, previousCar?.resetToken, previousCar?.expiresAtMs])

    // [UI-5] Detector de flanco de subida de llegada de auto (6 s pulsante)
    useEffect(() => {
        if (!open) {
            arrivalTrackerRef.current.initialized = false
            return
        }
        const prev = arrivalTrackerRef.current
        if (!prev.initialized) {
            arrivalTrackerRef.current = {
                initialized: true,
                vehiclePresent: activeVehiclePresent,
                phase: activePhase,
                resetToken: activeResetToken,
            }
            return
        }

        const triggered = shouldTriggerNewCarArrivalPulse({
            prevVehiclePresent: prev.vehiclePresent,
            nextVehiclePresent: activeVehiclePresent,
            prevPhase: prev.phase,
            nextPhase: activePhase,
            prevResetToken: prev.resetToken,
            nextResetToken: activeResetToken,
        })

        arrivalTrackerRef.current = {
            initialized: true,
            vehiclePresent: activeVehiclePresent,
            phase: activePhase,
            resetToken: activeResetToken,
        }

        if (triggered) {
            setNewCarArrivalPulse(true)
            if (arrivalPulseTimerRef.current !== null) {
                window.clearTimeout(arrivalPulseTimerRef.current)
            }
            arrivalPulseTimerRef.current = window.setTimeout(() => {
                arrivalPulseTimerRef.current = null
                setNewCarArrivalPulse(false)
            }, KORE_NEW_CAR_PULSE_MS)
        }
    }, [open, activeVehiclePresent, activePhase, activeResetToken])

    // Mantener sincronizado el respaldo de palomitas del carro actual para restaurarlo tras cambios de torre o archivarlo al llegar el carro #2
    useEffect(() => {
        if (!activeResetToken || lastResetKeyRef.current !== activeResetToken) return
        outgoingCarRef.current = {
            resetToken: activeResetToken,
            laneNum: watchLane,
            order: activeOrder,
            totals: activeTotals,
            checkedLineIds,
        }
        const cache = savedChecksByTokenRef.current
        cache[activeResetToken] = checkedLineIds
        const keys = Object.keys(cache)
        if (keys.length > 8) {
            delete cache[keys[0]]
        }
    }, [activeResetToken, watchLane, activeOrder, activeTotals, checkedLineIds])

    // Detector inteligente de altas, ediciones (desmarca automáticamente líneas ya palomeadas) y bajas + archivado de Carro Anterior (90 s)
    useEffect(() => {
        if (!open) return
        // Si aún estamos esperando el primer snapshot remoto (activeResetToken === null), NO tocar lastResetKeyRef ni borrar palomitas
        if (activeResetToken === null) return

        if (lastResetKeyRef.current !== activeResetToken) {
            // [UI-5] Antes de limpiar la pantalla para el carro entrante, archivar durante 90 s la orden del carro saliente
            const archived = buildArchivedPreviousCarOrder({
                outgoingResetToken: outgoingCarRef.current.resetToken,
                incomingResetToken: activeResetToken,
                laneNum: watchLane,
                outgoingLaneNum: outgoingCarRef.current.laneNum,
                outgoingOrder: outgoingCarRef.current.order,
                outgoingTotals: outgoingCarRef.current.totals,
                outgoingCheckedLineIds: outgoingCarRef.current.checkedLineIds,
            })
            if (archived) {
                setPreviousCar(archived)
                setPreviousCarExpanded(archived.autoExpanded)
            }

            lastResetKeyRef.current = activeResetToken
            timersRef.current.forEach(id => window.clearTimeout(id))
            timersRef.current = []
            const diffInit = computeCashierLineChanges([], {}, activeOrder.lines)
            prevLinesRef.current = [...activeOrder.lines]
            prevSigsRef.current = { ...diffInit.nextSignatures }

            const restoredChecks = savedChecksByTokenRef.current[activeResetToken]
            const validRestored: Record<string, boolean> = {}
            if (restoredChecks) {
                for (const line of activeOrder.lines) {
                    if (restoredChecks[line.lineId]) {
                        validRestored[line.lineId] = true
                    }
                }
            }
            setCheckedLineIds(validRestored)
            setModifiedAlertIds({})
            setNewLineIds({})
            setRemovedAlerts([])
            outgoingCarRef.current = {
                resetToken: activeResetToken,
                laneNum: watchLane,
                order: activeOrder,
                totals: activeTotals,
                checkedLineIds: validRestored,
            }
            return
        }

        const diff = computeCashierLineChanges(prevLinesRef.current, prevSigsRef.current, activeOrder.lines)
        prevLinesRef.current = [...activeOrder.lines]
        prevSigsRef.current = diff.nextSignatures

        if (diff.addedLineIds.length > 0) {
            setNewLineIds(prev => {
                const next = { ...prev }
                for (const id of diff.addedLineIds) next[id] = true
                return next
            })
            const addedCopy = [...diff.addedLineIds]
            const tid = window.setTimeout(() => {
                setNewLineIds(prev => {
                    const copy = { ...prev }
                    for (const id of addedCopy) delete copy[id]
                    return copy
                })
            }, 4500)
            timersRef.current.push(tid)
        }

        if (diff.modifiedLineIds.length > 0) {
            // Si el cliente editó una línea que la cajera ya había capturado, desmarcarla y encender aviso ámbar
            setCheckedLineIds(prev => {
                const copy = { ...prev }
                for (const id of diff.modifiedLineIds) delete copy[id]
                return copy
            })
            setModifiedAlertIds(prev => {
                const next = { ...prev }
                for (const id of diff.modifiedLineIds) next[id] = true
                return next
            })
        }

        if (diff.removedLines.length > 0) {
            const nowMs = Date.now()
            setCheckedLineIds(prev => {
                const copy = { ...prev }
                for (const rl of diff.removedLines) delete copy[rl.lineId]
                return copy
            })
            setModifiedAlertIds(prev => {
                const copy = { ...prev }
                for (const rl of diff.removedLines) delete copy[rl.lineId]
                return copy
            })
            setRemovedAlerts(prev => [
                ...prev.filter(x => nowMs - x.removedAtMs < 18_000),
                ...diff.removedLines.map(line => ({ line, removedAtMs: nowMs })),
            ])
            const tid = window.setTimeout(() => {
                setRemovedAlerts(prev => prev.filter(x => Date.now() - x.removedAtMs < 18_000))
            }, 18_500)
            timersRef.current.push(tid)
        }
    }, [open, activeOrder, activeTotals, activeResetToken, watchLane])

    // Auto-scroll suave del panel de voz del cliente
    const dialogueTurns = useMemo(
        () => activeTranscript.filter(e => e.role !== 'system' && String(e.text || '').trim().length > 0),
        [activeTranscript]
    )

    const latestCustomerSpeech = useMemo(() => {
        if (activeInterimText.trim()) return activeInterimText.trim()
        for (let i = dialogueTurns.length - 1; i >= 0; i--) {
            if (dialogueTurns[i].role === 'customer') return dialogueTurns[i].text.trim()
        }
        return ''
    }, [dialogueTurns, activeInterimText])

    useEffect(() => {
        if (!open) return
        const el = speechScrollRef.current
        if (el) el.scrollTop = el.scrollHeight
    }, [open, dialogueTurns.length, activeInterimText])

    if (!open) return null

    const isDriverPickup = activeOrder.sessionKind === 'driver_pickup'
    const pickup: KoreDriverPickup | null = activeOrder.driverPickup ?? null
    const pickupOrders: KoreDriverPickupOrder[] = Array.isArray(pickup?.orders) ? pickup.orders : []
    const hasDriverCard = isDriverPickup || pickupOrders.length > 0
    const rawPlatform = typeof pickup?.platform === 'string' && pickup.platform.trim() ? pickup.platform.trim() : 'Other'
    const platformLabel = rawPlatform.toLowerCase() === 'other' ? t('drive_thru.kore_driver_platform_other') : rawPlatform

    const totalLinesCount = activeOrder.lines.length
    const checkedCount = activeOrder.lines.reduce((acc, l) => acc + (checkedLineIds[l.lineId] ? 1 : 0), 0)
    const allCaptured = totalLinesCount > 0 && checkedCount === totalLinesCount
    const isLiveNow = activePhase === 'live' || activePhase === 'connecting' || activePhase === 'requesting'
    const isConnectingNow = activePhase === 'connecting' || activePhase === 'requesting' || remoteCmdPending === 'start'
    const isInitialMirrorLoading = !useLocalFeed && !mirrorConnected && remoteSnapshot === null
    // Bloqueo temporal solo sobre 'stop' para evitar cierres accidentales; 'takeover' ("Silenciar Kore") SIEMPRE habilitado en 1 toque
    const isCashierStopLocked = true

    const handleTriggerLiveInteraction = (action: KoreLiveControlAction) => {
        nudgeWakeLock()
        if (isCashierStopLocked && action === 'stop') {
            return
        }
        // Solo corre Kore en este mismo dispositivo cuando ESTE dispositivo es el Anfitrión (Mini PC / simulador local activo).
        // En una tableta/pantalla de cajera (Espejo), JAMÁS abre el micrófono ni la voz en la tableta:
        // SIEMPRE envía el comando remoto por Broadcast a la Mini PC de Torre 1/Torre 2.
        if (useLocalFeed) {
            if (action === 'start') onLocalStartSession()
            else if (action === 'stop') onLocalStopSession()
            else if (action === 'takeover') onLocalCashierTakeover?.()
            else if (action === 'release_takeover') onLocalReleaseCashierTakeover?.()
            return
        }
        if (mirrorConnected && mirrorChannelRef.current) {
            setRemoteCmdPending(action)
            void mirrorChannelRef.current.send({
                type: 'broadcast',
                event: KORE_LIVE_BROADCAST_EVENT_CONTROL,
                payload: {
                    action,
                    storeId,
                    laneNum: watchLane,
                    requestedAtMs: Date.now(),
                },
            })
            const tid = window.setTimeout(() => {
                setRemoteCmdPending(curr => (curr === action ? null : curr))
            }, 3500)
            timersRef.current.push(tid)
        }
    }

    const canTriggerStart = useLocalFeed ? !localStartDisabled : mirrorConnected && remoteSnapshot !== null

    const toggleLineCaptured = (lineId: string) => {
        nudgeWakeLock()
        setCheckedLineIds(prev => {
            const nextVal = !prev[lineId]
            return { ...prev, [lineId]: nextVal }
        })
        setModifiedAlertIds(prev => {
            if (!prev[lineId]) return prev
            const copy = { ...prev }
            delete copy[lineId]
            return copy
        })
    }

    const togglePreviousCarLineCaptured = (lineId: string) => {
        nudgeWakeLock()
        setPreviousCar(prev => {
            if (!prev) return null
            const nextChecked = {
                ...prev.checkedLineIds,
                [lineId]: !prev.checkedLineIds[lineId],
            }
            savedChecksByTokenRef.current[prev.resetToken] = nextChecked
            return {
                ...prev,
                checkedLineIds: nextChecked,
            }
        })
    }

    // [UI-4] Claridad total en statusBadge cuando Kore está silenciada y la cajera atiende en vivo
    const statusBadge = (() => {
        if (activeCashierTakeover && isLiveNow) {
            return {
                label: t('drive_thru.kore_cashier_board_takeover_badge'),
                cls: 'bg-amber-400 dark:bg-amber-500 text-slate-950 border-amber-600 shadow-2xs',
                icon: <Headphones size={16} className="shrink-0" />,
            }
        }
        if (activeOrder.status === 'confirmed') {
            return {
                label: t('drive_thru.kore_cashier_fs_status_confirmed'),
                cls: 'bg-emerald-600 text-white border-emerald-700',
                icon: <CheckCircle2 size={16} className="shrink-0" />,
            }
        }
        if (activeOrder.status === 'cancelled') {
            return {
                label: t('drive_thru.kore_cashier_fs_status_cancelled'),
                cls: 'bg-rose-600 text-white border-rose-700',
                icon: <XCircle size={16} className="shrink-0" />,
            }
        }
        if (isLiveNow) {
            return {
                label: t('drive_thru.kore_cashier_fs_status_live'),
                cls: 'bg-red-600 text-white border-red-700',
                icon: <span className="w-2.5 h-2.5 rounded-full bg-white animate-pulse shrink-0" />,
            }
        }
        return {
            label: t('drive_thru.kore_cashier_fs_status_idle'),
            cls: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700',
            icon: <Car size={16} className="shrink-0" />,
        }
    })()

    const prevCarTotalLines = previousCar ? previousCar.order.lines.length : 0
    const prevCarCheckedCount = previousCar
        ? previousCar.order.lines.reduce((acc, l) => acc + (previousCar.checkedLineIds[l.lineId] ? 1 : 0), 0)
        : 0
    const prevCarPendingCount = Math.max(0, prevCarTotalLines - prevCarCheckedCount)
    const prevCarDriverOrders = Array.isArray(previousCar?.order.driverPickup?.orders)
        ? previousCar.order.driverPickup.orders
        : []

    const subOrderGroups = groupOrderLinesBySubOrder(activeOrder, activeTaxRatePct, {
        applyTacoTuesday: true,
    })
    const hasMultiSubOrders = subOrderGroups.length >= 2
    const prevCarSubOrderSet = new Set(
        (previousCar?.order.lines || []).map(l => {
            const raw = (l as { subOrder?: unknown }).subOrder
            return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1
        })
    )
    const prevCarHasMultiSubOrders = prevCarSubOrderSet.size >= 2

    const renderLineNotesAndAlerts = (line: KoreOrderLine) => {
        const noteText = typeof line.notes === 'string' ? line.notes.trim() : ''
        const lineSubOrder = (line as { subOrder?: unknown }).subOrder
        const noteAlerts = analyzeCashierLineNotes(
            noteText,
            typeof lineSubOrder === 'number' ? lineSubOrder : undefined
        )
        const isExtraCondimentNote =
            /\bEXTRA\b/.test(noteText) &&
            !/\bextra\s+(?:hielo|ice|queso|cheese|crispy|dorad[oa]|bien\s+dorad[oa]|tortillas?|carne|meat|guac|guacamole|crema|sour\s+cream|arroz|rice|frijol(?:es)?|beans?)\b/i.test(
                noteText
            )
        if (!noteText && !line.needsSalsaChoice) return null

        return (
            <div className="mt-2.5 flex flex-col items-start gap-1.5">
                {(line.needsSalsaChoice || noteAlerts.hasSeparatePackaging || noteAlerts.hasCondimentExactQtyOverride || isExtraCondimentNote) && (
                    <div className="flex flex-wrap items-center gap-1.5">
                        {isExtraCondimentNote && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-red-600 text-white border border-red-700 text-xs sm:text-sm font-black shadow-2xs tracking-wide">
                                <span>{t('drive_thru.kore_extra_badge')}</span>
                            </span>
                        )}
                        {line.needsSalsaChoice && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-amber-100 dark:bg-amber-950/70 border border-amber-400 dark:border-amber-600 text-amber-950 dark:text-amber-200 text-xs sm:text-sm font-black">
                                <AlertTriangle size={14} className="shrink-0 text-amber-600 dark:text-amber-400" />
                                <span>{t('drive_thru.kore_cashier_fs_needs_salsa_badge')}</span>
                            </span>
                        )}
                        {noteAlerts.hasSeparatePackaging && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-amber-100 dark:bg-amber-950/70 border-2 border-amber-400 dark:border-amber-600 text-amber-950 dark:text-amber-100 text-xs sm:text-sm font-black">
                                <span>{t('drive_thru.kore_cashier_fs_separate_pack_badge')}</span>
                            </span>
                        )}
                        {noteAlerts.hasCondimentExactQtyOverride && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-amber-400 dark:bg-amber-500 text-slate-950 border border-amber-600 text-xs sm:text-sm font-black shadow-2xs">
                                <span>{t('drive_thru.kore_cashier_fs_exact_qty_note_alert')}</span>
                            </span>
                        )}
                    </div>
                )}

                {noteText && (
                    <div
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-base sm:text-lg font-extrabold ${
                            noteAlerts.hasCondimentExactQtyOverride
                                ? 'bg-amber-50 dark:bg-amber-950/60 border-2 border-amber-400 dark:border-amber-600 text-amber-950 dark:text-amber-100'
                                : 'bg-sky-50 dark:bg-sky-950/50 border-sky-300 dark:border-sky-700 text-sky-900 dark:text-sky-200'
                        }`}
                    >
                        <span>{t('drive_thru.kore_note')}:</span>
                        <span className="break-words">{noteText}</span>
                    </div>
                )}
            </div>
        )
    }

    return (
        <div
            ref={containerRef}
            data-no-touch-booster="true"
            onPointerDownCapture={nudgeWakeLock}
            className="fixed inset-0 z-[9999] h-dvh w-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col overflow-hidden"
        >
            {/* Cabecera limpia nativa SM TEG */}
            <header className="shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3 flex items-center justify-between gap-3 flex-wrap shadow-2xs">
                <div className="flex items-center gap-3 min-w-0 flex-wrap">
                    <div className="p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 rounded-xl shrink-0">
                        <ShoppingBag size={22} />
                    </div>
                    <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                            <h1 className="text-lg sm:text-2xl font-black text-slate-900 dark:text-white leading-tight truncate">
                                {t('drive_thru.kore_cashier_fs_title', { lane: watchLane })}
                            </h1>
                            <span className="text-sm font-bold text-slate-500 dark:text-slate-400 truncate">
                                · {displayStoreName}
                            </span>
                        </div>
                        <div className="flex items-center gap-2 flex-wrap mt-0.5 text-xs font-semibold">
                            {/* Estado de enlace Local / Espejo / Reconexión sin pérdida */}
                            <span
                                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border ${
                                    useLocalFeed
                                        ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                        : mirrorConnected && remoteSnapshot
                                            ? 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                                            : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-700'
                                }`}
                            >
                                <Radio size={12} className={useLocalFeed || mirrorConnected || mirrorReconnecting ? 'animate-pulse' : ''} />
                                <span>
                                    {useLocalFeed
                                        ? t('drive_thru.kore_cashier_fs_subtitle_host')
                                        : mirrorConnected && remoteSnapshot
                                            ? t('drive_thru.kore_cashier_fs_subtitle_mirror_live', { lane: watchLane })
                                            : mirrorReconnecting || remoteSnapshot !== null
                                                ? t('drive_thru.kore_cashier_fs_subtitle_mirror_reconnecting', { lane: watchLane })
                                                : t('drive_thru.kore_cashier_fs_subtitle_mirror_wait', { lane: watchLane })}
                                </span>
                            </span>

                            {/* [UI-1] Indicador discreto de Screen Wake Lock 24/7 */}
                            {wakeLock.isActive ? (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                                    <Sun size={11} className="shrink-0" />
                                    <span>{t('drive_thru.kore_cashier_fs_wakelock_on')}</span>
                                </span>
                            ) : (
                                <button
                                    type="button"
                                    onClick={() => void wakeLock.requestNow()}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-300 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
                                >
                                    <Sun size={11} className="shrink-0 text-amber-500" />
                                    <span>{t('drive_thru.kore_cashier_fs_wakelock_tap')}</span>
                                </button>
                            )}

                            {/* [UI-5] Indicador pulsante 6s de llegada de auto nuevo */}
                            {newCarArrivalPulse ? (
                                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-600 text-white border border-emerald-700 font-black animate-pulse shadow-xs">
                                    <span>{t('drive_thru.kore_cashier_fs_new_car_arrival', { lane: watchLane })}</span>
                                </span>
                            ) : (
                                activeVehiclePresent === true && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-700 font-bold">
                                        <Car size={12} />
                                        <span>{t('drive_thru.kore_cashier_fs_car_at_post', { lane: watchLane })}</span>
                                    </span>
                                )
                            )}

                            {isLiveNow && activeElapsedSec > 0 && (
                                <span className="text-slate-500 dark:text-slate-400 tabular-nums font-bold">
                                    {formatElapsedMmSs(activeElapsedSec)}
                                </span>
                            )}
                            {displayCustomerStore && (
                                <span className="hidden xl:inline text-slate-400 dark:text-slate-500 truncate">
                                    {displayCustomerStore}
                                </span>
                            )}
                        </div>
                    </div>
                </div>

                {/* Selector Torre 1 / Torre 2 + Iniciar/Detener en vivo + Estado + Botones */}
                <div className="flex items-center gap-2 flex-wrap shrink-0">
                    <KoreOutOfStockButton storeId={storeId} compact />
                    {!isLiveNow ? (
                        <button
                            type="button"
                            disabled={!canTriggerStart || isConnectingNow}
                            onClick={() => handleTriggerLiveInteraction('start')}
                            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-black bg-red-600 hover:bg-red-700 text-white shadow-sm transition-colors disabled:opacity-50 cursor-pointer"
                        >
                            {isConnectingNow ? (
                                <Loader2 size={16} className="animate-spin shrink-0" />
                            ) : (
                                <PhoneCall size={16} className="shrink-0" />
                            )}
                            <span>
                                {isConnectingNow
                                    ? t('drive_thru.kore_cashier_fs_starting_btn')
                                    : t('drive_thru.kore_cashier_fs_start_btn')}
                            </span>
                        </button>
                    ) : (
                        <>
                            {!activeCashierTakeover ? (
                                <button
                                    type="button"
                                    disabled={remoteCmdPending === 'takeover' || activePhase !== 'live'}
                                    onClick={() => handleTriggerLiveInteraction('takeover')}
                                    className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-black bg-amber-500 hover:bg-amber-600 text-white shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                                >
                                    {remoteCmdPending === 'takeover' ? (
                                        <Loader2 size={16} className="animate-spin shrink-0" />
                                    ) : (
                                        <VolumeX size={16} className="shrink-0" />
                                    )}
                                    <span>{t('drive_thru.kore_cashier_fs_silence_btn')}</span>
                                </button>
                            ) : (
                                <button
                                    type="button"
                                    disabled={remoteCmdPending === 'release_takeover'}
                                    onClick={() => handleTriggerLiveInteraction('release_takeover')}
                                    className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-black bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm transition-colors disabled:opacity-50 cursor-pointer"
                                >
                                    {remoteCmdPending === 'release_takeover' ? (
                                        <Loader2 size={16} className="animate-spin shrink-0" />
                                    ) : (
                                        <Headphones size={16} className="shrink-0" />
                                    )}
                                    <span>{t('drive_thru.kore_cashier_fs_resume_kore_btn')}</span>
                                </button>
                            )}
                            <button
                                type="button"
                                disabled={isCashierStopLocked || remoteCmdPending === 'stop'}
                                onClick={() => handleTriggerLiveInteraction('stop')}
                                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-black bg-rose-600 hover:bg-rose-700 text-white shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                            >
                                {remoteCmdPending === 'stop' ? (
                                    <Loader2 size={16} className="animate-spin shrink-0" />
                                ) : (
                                    <PhoneOff size={16} className="shrink-0" />
                                )}
                                <span>{t('drive_thru.kore_cashier_fs_stop_btn')}</span>
                            </button>
                        </>
                    )}

                    {/* Switch rápido Torre 1 / Torre 2 */}
                    <div className="inline-flex rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 p-0.5">
                        {([1, 2] as const).map(ln => (
                            <button
                                key={ln}
                                type="button"
                                onClick={() => {
                                    nudgeWakeLock()
                                    setWatchLane(ln)
                                }}
                                className={`px-3 py-1.5 rounded-lg text-xs sm:text-sm font-extrabold transition-colors cursor-pointer ${
                                    watchLane === ln
                                        ? 'bg-red-600 text-white shadow-xs'
                                        : 'text-slate-700 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-slate-700'
                                }`}
                            >
                                {t('drive_thru.kore_cashier_fs_tower_label', { lane: ln })}
                            </button>
                        ))}
                    </div>

                    <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black border ${statusBadge.cls}`}>
                        {statusBadge.icon}
                        <span>{statusBadge.label}</span>
                    </span>

                    {checkedCount > 0 && (
                        <button
                            type="button"
                            onClick={() => {
                                nudgeWakeLock()
                                setCheckedLineIds({})
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                        >
                            <RotateCcw size={14} />
                            <span>{t('drive_thru.kore_cashier_fs_reset_checks')}</span>
                        </button>
                    )}

                    <button
                        type="button"
                        onClick={toggleNativeFullscreen}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                        {isNativeFullscreen ? <Minimize size={15} /> : <Maximize size={15} />}
                        <span className="hidden sm:inline">
                            {isNativeFullscreen
                                ? t('drive_thru.kore_cashier_fs_exit_native_fs')
                                : t('drive_thru.kore_cashier_fs_native_fs')}
                        </span>
                    </button>

                    <button
                        type="button"
                        onClick={onClose}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs sm:text-sm font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                    >
                        <X size={16} />
                        <span>{t('drive_thru.kore_cashier_fs_close')}</span>
                    </button>
                </div>
            </header>

            {/* Cuerpo principal 12 columnas: 8 Comanda gigante POS + 4 Voz en vivo del cliente */}
            <main className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 gap-4 p-4 sm:p-5 overflow-hidden">
                {/* IZQUIERDA (8 cols): Comanda grande para captura en Toast */}
                <section
                    className={`lg:col-span-8 min-h-0 flex flex-col bg-white dark:bg-slate-900 rounded-2xl border shadow-2xs overflow-hidden transition-shadow ${
                        newCarArrivalPulse
                            ? 'border-emerald-500 dark:border-emerald-400 ring-2 ring-emerald-500/60'
                            : 'border-slate-200 dark:border-slate-800'
                    }`}
                >
                    {/* Subcabecera de captura */}
                    <div className="shrink-0 px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 flex-wrap bg-slate-50/70 dark:bg-slate-900">
                        <div className="flex items-center gap-3 flex-wrap">
                            <div>
                                <h2 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
                                    {t('drive_thru.kore_cashier_fs_board_heading')}
                                </h2>
                                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                                    {t('drive_thru.kore_cashier_fs_tap_hint')}
                                </p>
                            </div>
                            {newCarArrivalPulse && (
                                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-emerald-600 text-white text-xs sm:text-sm font-black animate-pulse shadow-xs">
                                    <span>{t('drive_thru.kore_cashier_fs_new_car_arrival', { lane: watchLane })}</span>
                                </span>
                            )}
                        </div>
                        <div className="flex items-center gap-2.5 flex-wrap">
                            {totalLinesCount > 0 && (
                                <span
                                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black border ${
                                        allCaptured
                                            ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-700'
                                            : 'bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 border-slate-300 dark:border-slate-700'
                                    }`}
                                >
                                    <CheckCircle2 size={15} className={allCaptured ? 'text-emerald-600' : 'text-slate-400'} />
                                    <span>
                                        {allCaptured
                                            ? t('drive_thru.kore_cashier_fs_all_captured')
                                            : t('drive_thru.kore_cashier_fs_captured_progress', {
                                                  done: checkedCount,
                                                  total: totalLinesCount,
                                              })}
                                    </span>
                                </span>
                            )}
                            {hasMultiSubOrders && (
                                <span className="inline-flex items-center px-3 py-1.5 rounded-xl bg-sky-50 dark:bg-sky-950/40 text-sky-800 dark:text-sky-200 border border-sky-300 dark:border-sky-800 text-xs sm:text-sm font-black tabular-nums">
                                    {t('drive_thru.kore_cashier_fs_suborder_multi_badge', { count: subOrderGroups.length })}
                                </span>
                            )}
                            <span className="inline-flex items-center px-3 py-1.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900/60 text-xs sm:text-sm font-black tabular-nums">
                                {t('drive_thru.kore_cashier_fs_pieces_count', { count: activeTotals.itemCount })}
                            </span>
                        </div>
                    </div>

                    {/* [UI-4] Franja destacada cuando Kore está silenciada y la cajera atiende por diadema */}
                    {activeCashierTakeover && isLiveNow && (
                        <div className="shrink-0 mx-4 mt-3 rounded-2xl border-2 border-amber-400 dark:border-amber-600 bg-amber-50 dark:bg-amber-950/45 px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
                            <div className="flex items-center gap-3 min-w-0 flex-1">
                                <div className="p-2 rounded-xl bg-amber-500 text-white shrink-0">
                                    <Headphones size={20} />
                                </div>
                                <div className="min-w-0">
                                    <p className="text-sm sm:text-base font-black text-amber-950 dark:text-amber-100 leading-snug">
                                        {t('drive_thru.kore_cashier_board_takeover_banner_title', { lane: watchLane })}
                                    </p>
                                    <p className="text-xs sm:text-sm font-semibold text-amber-800 dark:text-amber-300">
                                        {t('drive_thru.kore_cashier_board_takeover_banner_desc')}
                                    </p>
                                </div>
                            </div>
                            <button
                                type="button"
                                disabled={remoteCmdPending === 'release_takeover'}
                                onClick={() => handleTriggerLiveInteraction('release_takeover')}
                                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs sm:text-sm font-black shadow-xs transition-colors disabled:opacity-50 cursor-pointer shrink-0"
                            >
                                {remoteCmdPending === 'release_takeover' ? (
                                    <Loader2 size={16} className="animate-spin shrink-0" />
                                ) : (
                                    <Headphones size={16} className="shrink-0" />
                                )}
                                <span>{t('drive_thru.kore_cashier_board_takeover_return_btn')}</span>
                            </button>
                        </div>
                    )}

                    {/* [UI-5] Cajón colapsable "Orden del carro anterior" (90 s) para fila continua Bumper-to-Bumper */}
                    {previousCar && (
                        <div
                            className={`shrink-0 mx-4 mt-3 rounded-2xl border-2 overflow-hidden ${
                                prevCarPendingCount > 0
                                    ? 'border-amber-400 dark:border-amber-600 bg-amber-50/85 dark:bg-amber-950/35'
                                    : 'border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60'
                            }`}
                        >
                            <div className="px-4 py-2.5 flex items-center justify-between gap-2 flex-wrap">
                                <button
                                    type="button"
                                    onClick={() => {
                                        nudgeWakeLock()
                                        setPreviousCarExpanded(prev => !prev)
                                    }}
                                    className="flex items-center gap-2.5 flex-wrap text-left cursor-pointer min-w-0 flex-1"
                                >
                                    <ClipboardList
                                        size={18}
                                        className={
                                            prevCarPendingCount > 0
                                                ? 'text-amber-700 dark:text-amber-300 shrink-0'
                                                : 'text-slate-600 dark:text-slate-300 shrink-0'
                                        }
                                    />
                                    <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-200/80 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-extrabold">
                                        {t('drive_thru.kore_cashier_fs_tower_label', { lane: previousCar.laneNum })}
                                    </span>
                                    <span className="text-sm sm:text-base font-black text-slate-900 dark:text-white">
                                        {prevCarTotalLines > 0
                                            ? t('drive_thru.kore_cashier_fs_prev_car_title', {
                                                  done: prevCarCheckedCount,
                                                  total: prevCarTotalLines,
                                              })
                                            : t('drive_thru.kore_cashier_fs_prev_car_driver_title', {
                                                  platform:
                                                      previousCar.order.driverPickup?.platform &&
                                                      previousCar.order.driverPickup.platform.trim().toLowerCase() !== 'other'
                                                          ? previousCar.order.driverPickup.platform.trim()
                                                          : t('drive_thru.kore_driver_platform_other'),
                                                  count: prevCarDriverOrders.length,
                                              })}
                                    </span>
                                    {prevCarTotalLines > 0 && (
                                        <span
                                            className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-black border ${
                                                prevCarPendingCount > 0
                                                    ? 'bg-amber-400 text-slate-950 border-amber-500'
                                                    : 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200 border-emerald-300 dark:border-emerald-700'
                                            }`}
                                        >
                                            {prevCarPendingCount > 0
                                                ? t('drive_thru.kore_cashier_fs_prev_car_pending_badge', {
                                                      pending: prevCarPendingCount,
                                                  })
                                                : t('drive_thru.kore_cashier_fs_prev_car_done_badge')}
                                        </span>
                                    )}
                                    {previousCar.order.status === 'cancelled' && (
                                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-600 text-white text-xs font-black">
                                            <XCircle size={12} />
                                            <span>{t('drive_thru.kore_order_cancelled')}</span>
                                        </span>
                                    )}
                                    <span className="text-xs font-bold text-slate-600 dark:text-slate-300 tabular-nums">
                                        · {formatUsdCents(previousCar.totals.totalCents)}
                                    </span>
                                </button>

                                <div className="flex items-center gap-2 shrink-0">
                                    {previousCarSecLeft > 0 && (
                                        <span className="px-2 py-0.5 rounded-lg bg-white/80 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold tabular-nums text-slate-600 dark:text-slate-300">
                                            {t('drive_thru.kore_cashier_fs_prev_car_ttl', { sec: previousCarSecLeft })}
                                        </span>
                                    )}
                                    <button
                                        type="button"
                                        onClick={() => {
                                            nudgeWakeLock()
                                            setPreviousCarExpanded(prev => !prev)
                                        }}
                                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                    >
                                        {previousCarExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                                        <span>
                                            {previousCarExpanded
                                                ? t('drive_thru.kore_cashier_fs_prev_car_collapse')
                                                : t('drive_thru.kore_cashier_fs_prev_car_expand')}
                                        </span>
                                    </button>
                                    <button
                                        type="button"
                                        aria-label={t('drive_thru.kore_cashier_fs_prev_car_dismiss')}
                                        onClick={() => {
                                            nudgeWakeLock()
                                            setPreviousCar(null)
                                        }}
                                        className="p-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                    >
                                        <X size={14} />
                                    </button>
                                </div>
                            </div>

                            {previousCarExpanded && (
                                <div className="border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-3 max-h-60 overflow-y-auto space-y-2">
                                    {previousCar.order.lines.map(pLine => {
                                        const pChecked = Boolean(previousCar.checkedLineIds[pLine.lineId])
                                        return (
                                            <button
                                                key={`prev-${previousCar.resetToken}-${pLine.lineId}`}
                                                type="button"
                                                onClick={() => togglePreviousCarLineCaptured(pLine.lineId)}
                                                className={`w-full text-left rounded-xl border p-3 flex items-start gap-3 transition-colors cursor-pointer ${
                                                    pChecked
                                                        ? 'bg-emerald-50/70 dark:bg-emerald-950/25 border-emerald-300 dark:border-emerald-800 opacity-75'
                                                        : 'bg-white dark:bg-slate-900 border-amber-300 dark:border-amber-700 hover:bg-amber-50/40 dark:hover:bg-slate-800/70'
                                                }`}
                                            >
                                                <span
                                                    className={`shrink-0 w-8 h-8 rounded-lg border-2 flex items-center justify-center mt-0.5 ${
                                                        pChecked
                                                            ? 'bg-emerald-600 border-emerald-600 text-white'
                                                            : 'bg-slate-50 dark:bg-slate-800 border-slate-300 dark:border-slate-600 text-transparent'
                                                    }`}
                                                >
                                                    <Check size={18} strokeWidth={3} />
                                                </span>
                                                <span
                                                    className={`shrink-0 min-w-[2.75rem] h-9 px-2 rounded-lg text-lg font-black flex items-center justify-center tabular-nums ${
                                                        pChecked
                                                            ? 'bg-emerald-600/20 text-emerald-800 dark:text-emerald-200'
                                                            : 'bg-red-600 text-white'
                                                    }`}
                                                >
                                                    {pLine.quantity}×
                                                </span>
                                                <div className="flex-1 min-w-0">
                                                    <div className="flex items-center gap-2 flex-wrap">
                                                        {prevCarHasMultiSubOrders && (() => {
                                                            const rawPSub = (pLine as { subOrder?: unknown }).subOrder
                                                            const pSub = typeof rawPSub === 'number' && Number.isFinite(rawPSub) && rawPSub >= 1 ? Math.floor(rawPSub) : 1
                                                            const spec = getSubOrderVisualSpec(pSub)
                                                            return (
                                                                <span className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-black tracking-wide ${spec.badge}`}>
                                                                    {t('drive_thru.kore_cashier_fs_suborder_header', { num: pSub })}
                                                                </span>
                                                            )
                                                        })()}
                                                        <span
                                                            className={`text-base sm:text-lg font-black leading-snug break-words ${
                                                                pChecked
                                                                    ? 'line-through text-slate-500 dark:text-slate-400'
                                                                    : 'text-slate-900 dark:text-white'
                                                            }`}
                                                        >
                                                            {pLine.name}
                                                        </span>
                                                    </div>
                                                    {pLine.modifiers && pLine.modifiers.length > 0 && (
                                                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                                                            {pLine.modifiers.map((m, idx) => {
                                                                const tone = classifyCashierModifierTone(m.name)
                                                                const modQty = Number.isInteger(m.quantity) && m.quantity > 1 ? m.quantity : 1
                                                                const pillCls =
                                                                    tone === 'exclusion'
                                                                        ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 border-rose-300 dark:border-rose-700'
                                                                        : tone === 'prep'
                                                                            ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700'
                                                                            : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-700'
                                                                return (
                                                                    <span
                                                                        key={`${m.guid || m.name}-${idx}`}
                                                                        className={`inline-flex items-center px-2 py-0.5 rounded-lg border text-xs sm:text-sm font-extrabold ${pillCls}`}
                                                                    >
                                                                        {modQty > 1 ? `${modQty}× ` : ''}
                                                                        {m.name}
                                                                    </span>
                                                                )
                                                            })}
                                                        </div>
                                                    )}
                                                    {renderLineNotesAndAlerts(pLine)}
                                                </div>
                                                <span className="shrink-0 text-sm sm:text-base font-black tabular-nums text-slate-700 dark:text-slate-200">
                                                    {formatUsdCents(pLine.lineTotalCents)}
                                                </span>
                                            </button>
                                        )
                                    })}

                                    {prevCarDriverOrders.length > 0 && (
                                        <div className="flex flex-wrap gap-2 pt-1">
                                            {prevCarDriverOrders.map((po, idx) => {
                                                const rawTicket =
                                                    typeof po.matchedDisplayNumber === 'string'
                                                        ? po.matchedDisplayNumber.replace(/^#+/, '').trim()
                                                        : ''
                                                return (
                                                    <span
                                                        key={`prev-drv-${po.customerName}-${idx}`}
                                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 text-xs sm:text-sm font-black text-slate-900 dark:text-white"
                                                    >
                                                        <Truck size={14} className="text-sky-600 shrink-0" />
                                                        <span>{po.customerName}</span>
                                                        {rawTicket && (
                                                            <span className="px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-900 text-sky-800 dark:text-sky-200 text-xs">
                                                                {t('drive_thru.kore_driver_ticket_num', { num: rawTicket })}
                                                            </span>
                                                        )}
                                                    </span>
                                                )
                                            })}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    )}

                    {/* [UI-5] Aviso prominente de orden cancelada y motivo (ej. EBT: pasa al comedor) */}
                    {(activeOrder.status === 'cancelled' || Boolean(activeOrder.cancelReason)) && (
                        <div className="shrink-0 mx-4 mt-3 rounded-xl border-2 border-rose-400 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/50 px-4 py-3 flex items-center gap-3 flex-wrap">
                            <XCircle size={20} className="text-rose-600 dark:text-rose-400 shrink-0" />
                            <div className="min-w-0 flex-1">
                                <p className="text-sm sm:text-base font-black text-rose-900 dark:text-rose-100">
                                    {t('drive_thru.kore_cashier_fs_cancelled_banner_title')}
                                </p>
                                {activeOrder.cancelReason && (
                                    <p className="text-xs sm:text-sm font-bold text-rose-800 dark:text-rose-200 mt-0.5">
                                        {t('drive_thru.kore_cashier_fs_cancel_reason_label', {
                                            reason: activeOrder.cancelReason,
                                        })}
                                    </p>
                                )}
                            </div>
                        </div>
                    )}

                    {/* [UI-5] Aviso de líneas quitadas por el cliente con modificadores/notas desambiguados */}
                    {removedAlerts.length > 0 && (
                        <div className="shrink-0 mx-4 mt-3 rounded-xl border-2 border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/50 px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap">
                            <div className="flex items-center gap-2.5 flex-wrap min-w-0">
                                <Trash2 size={18} className="text-rose-600 dark:text-rose-400 shrink-0" />
                                <span className="text-sm font-black text-rose-800 dark:text-rose-200">
                                    {t('drive_thru.kore_cashier_fs_removed_banner')}
                                </span>
                                {removedAlerts.map(r => (
                                    <span
                                        key={`${r.line.lineId}-${r.removedAtMs}`}
                                        className="inline-flex items-center px-2.5 py-1 rounded-lg bg-white dark:bg-rose-900/60 border border-rose-300 dark:border-rose-700 text-sm font-black text-rose-800 dark:text-rose-100 line-through"
                                    >
                                        {formatCashierRemovedLineChip(r.line)}
                                    </span>
                                ))}
                            </div>
                            <button
                                type="button"
                                onClick={() => setRemovedAlerts([])}
                                className="px-3 py-1 rounded-lg bg-white dark:bg-slate-900 border border-rose-300 dark:border-rose-700 text-xs font-bold text-rose-700 dark:text-rose-200 hover:bg-rose-100 cursor-pointer shrink-0"
                            >
                                {t('drive_thru.kore_cashier_fs_dismiss_removed')}
                            </button>
                        </div>
                    )}

                    {/* [UI-5] Tarjeta Repartidor Delivery con paridad completa de Blindaje Delivery (igual que KoreLiveTicket) */}
                    {hasDriverCard && (
                        <div className="shrink-0 mx-4 mt-3 rounded-2xl border-2 border-sky-300 dark:border-sky-700 bg-sky-50 dark:bg-sky-950/40 p-4 space-y-2.5">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-2 flex-wrap">
                                    <span
                                        className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-xl text-sm font-black shadow-2xs ${platformBadgeLightDarkClasses(rawPlatform)}`}
                                    >
                                        <Truck size={16} />
                                        <span>{platformLabel}</span>
                                    </span>
                                    <span className="inline-flex items-center gap-1 px-3 py-1 rounded-xl bg-amber-400 text-slate-950 text-sm font-black">
                                        <MapPin size={15} />
                                        <span>{t('drive_thru.kore_driver_window2_badge')}</span>
                                    </span>
                                    <span className="text-sm font-bold text-sky-900 dark:text-sky-200">
                                        {t('drive_thru.kore_driver_orders_count', { count: pickupOrders.length })}
                                    </span>
                                </div>
                                <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                                    {t('drive_thru.kore_driver_subtitle')}
                                </span>
                            </div>

                            {activeOrder.status !== 'cancelled' && (
                                <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/50 px-3 py-1.5 text-xs font-bold text-amber-900 dark:text-amber-200 flex items-center gap-2">
                                    <ShieldCheck size={15} className="text-amber-600 dark:text-amber-400 shrink-0" />
                                    <span>{t('drive_thru.kore_driver_window2_banner')}</span>
                                </div>
                            )}

                            {pickupOrders.length === 0 ? (
                                <div className="py-4 text-center text-sm font-semibold text-slate-500 dark:text-slate-400">
                                    {t('drive_thru.kore_driver_empty')}
                                </div>
                            ) : (
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                                    {pickupOrders.map((po, idx) => {
                                        const code = typeof po.orderCode === 'string' ? po.orderCode.trim() : ''
                                        const badgeSpec = driverLookupNativeBadgeSpec(po.lookupStatus)
                                        const rawTicket =
                                            typeof po.matchedDisplayNumber === 'string'
                                                ? po.matchedDisplayNumber.replace(/^#+/, '').trim()
                                                : ''
                                        const piecesCount =
                                            typeof po.itemsCount === 'number' &&
                                            Number.isFinite(po.itemsCount) &&
                                            po.itemsCount > 0
                                                ? Math.round(po.itemsCount)
                                                : null
                                        const matchedPlat =
                                            typeof po.matchedPlatform === 'string' &&
                                            po.matchedPlatform.trim() &&
                                            po.matchedPlatform.trim().toLowerCase() !== rawPlatform.toLowerCase()
                                                ? po.matchedPlatform.trim()
                                                : null

                                        return (
                                            <div
                                                key={`${po.customerName}-${code}-${idx}`}
                                                className="px-3.5 py-3 rounded-xl bg-white dark:bg-slate-900 border border-sky-200 dark:border-sky-800 flex items-start gap-3"
                                            >
                                                <span className="shrink-0 w-8 h-8 rounded-lg bg-sky-600 text-white text-sm font-black flex items-center justify-center tabular-nums mt-0.5">
                                                    {idx + 1}
                                                </span>
                                                <div className="flex-1 min-w-0">
                                                    <div className="flex items-center justify-between gap-2 flex-wrap">
                                                        <span className="text-base sm:text-lg font-black text-slate-900 dark:text-white leading-snug break-words">
                                                            {po.customerName}
                                                        </span>
                                                        {badgeSpec && (
                                                            <span
                                                                className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-black tracking-wide ${badgeSpec.classes}`}
                                                            >
                                                                {t(badgeSpec.i18nKey)}
                                                            </span>
                                                        )}
                                                    </div>
                                                    <div className="mt-1.5 flex items-center gap-2 flex-wrap text-xs font-bold text-slate-600 dark:text-slate-300">
                                                        <span className="inline-flex items-center gap-1">
                                                            <Hash size={12} className="text-sky-600 dark:text-sky-400 shrink-0" />
                                                            <span>
                                                                {code
                                                                    ? t('drive_thru.kore_driver_code', { code })
                                                                    : t('drive_thru.kore_driver_no_code')}
                                                            </span>
                                                        </span>
                                                        {rawTicket && (
                                                            <span className="inline-flex items-center rounded-lg bg-sky-100 dark:bg-sky-950/70 border border-sky-300 dark:border-sky-700 px-2 py-0.5 text-sky-900 dark:text-sky-200 font-black tabular-nums">
                                                                {t('drive_thru.kore_driver_ticket_num', { num: rawTicket })}
                                                            </span>
                                                        )}
                                                        {piecesCount !== null && (
                                                            <span className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 px-2 py-0.5 text-slate-800 dark:text-slate-200 font-bold tabular-nums">
                                                                <Package size={12} className="shrink-0" />
                                                                <span>{t('drive_thru.kore_driver_pieces', { count: piecesCount })}</span>
                                                            </span>
                                                        )}
                                                        {po.packedAndSealed === true && (
                                                            <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-100 dark:bg-emerald-950/60 border border-emerald-300 dark:border-emerald-700 px-2 py-0.5 text-emerald-900 dark:text-emerald-200 font-bold">
                                                                <ShieldCheck size={12} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                                                                <span>{t('drive_thru.kore_driver_sealed')}</span>
                                                            </span>
                                                        )}
                                                        {matchedPlat && (
                                                            <span className="inline-flex items-center rounded-lg bg-indigo-100 dark:bg-indigo-950/60 border border-indigo-300 dark:border-indigo-700 px-2 py-0.5 text-indigo-900 dark:text-indigo-200 font-bold">
                                                                {matchedPlat}
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>
                                            </div>
                                        )
                                    })}
                                </div>
                            )}

                            {pickup?.notes && (
                                <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 text-amber-950 dark:text-amber-200 text-sm font-extrabold">
                                    <span>{t('drive_thru.kore_note')}:</span>
                                    <span className="break-words">{pickup.notes}</span>
                                </div>
                            )}

                            {activeOrder.status === 'confirmed' && pickupOrders.length > 0 && (
                                <div className="rounded-xl bg-emerald-100 dark:bg-emerald-950/60 border border-emerald-300 dark:border-emerald-700 px-3.5 py-2 text-sm font-black text-emerald-900 dark:text-emerald-200 flex items-center justify-between gap-2 flex-wrap">
                                    <div className="flex items-center gap-2">
                                        <CheckCircle2 size={18} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                                        <span>{t('drive_thru.kore_driver_pull_forward')}</span>
                                    </div>
                                    <span className="inline-flex items-center gap-1 rounded-lg bg-amber-400 px-2.5 py-0.5 text-xs font-black text-slate-950">
                                        <MapPin size={13} />
                                        <span>{t('drive_thru.kore_driver_window2_badge')}</span>
                                    </span>
                                </div>
                            )}
                        </div>
                    )}

                    {/* Lista gigante de artículos */}
                    <div className={`flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-3 ${activeOrder.status === 'cancelled' ? 'opacity-55' : ''}`}>
                        {!hasDriverCard && activeOrder.lines.length === 0 ? (
                            isInitialMirrorLoading ? (
                                <div className="h-full min-h-[260px] flex items-center justify-center">
                                    <SurpriseLoader
                                        size="sm"
                                        message={t('drive_thru.kore_cashier_fs_connecting_feed', { lane: watchLane })}
                                    />
                                </div>
                            ) : (
                                <div className="h-full min-h-[260px] flex flex-col items-center justify-center text-center px-6">
                                    <div
                                        className={`w-20 h-20 rounded-3xl border flex items-center justify-center mb-4 ${
                                            newCarArrivalPulse
                                                ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-400 dark:border-emerald-600 animate-pulse'
                                                : 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700'
                                        }`}
                                    >
                                        <Car
                                            size={40}
                                            className={
                                                activeVehiclePresent || newCarArrivalPulse
                                                    ? 'text-emerald-600 dark:text-emerald-400'
                                                    : 'text-slate-400'
                                            }
                                        />
                                    </div>
                                    <h3 className="text-2xl font-black text-slate-800 dark:text-slate-100">
                                        {t('drive_thru.kore_cashier_fs_empty_title', { lane: watchLane })}
                                    </h3>
                                    <p className="mt-2 text-base text-slate-500 dark:text-slate-400 max-w-lg">
                                        {t('drive_thru.kore_cashier_fs_empty_desc')}
                                    </p>
                                    {!isLiveNow && (
                                        <button
                                            type="button"
                                            disabled={!canTriggerStart || isConnectingNow}
                                            onClick={() => handleTriggerLiveInteraction('start')}
                                            className="mt-6 inline-flex items-center gap-2.5 px-6 py-3.5 rounded-2xl text-base sm:text-lg font-black bg-red-600 hover:bg-red-700 text-white shadow-md transition-colors disabled:opacity-50 cursor-pointer"
                                        >
                                            {isConnectingNow ? (
                                                <Loader2 size={20} className="animate-spin shrink-0" />
                                            ) : (
                                                <PhoneCall size={20} className="shrink-0" />
                                            )}
                                            <span>
                                                {isConnectingNow
                                                    ? t('drive_thru.kore_cashier_fs_starting_btn')
                                                    : t('drive_thru.kore_cashier_fs_start_btn')}
                                            </span>
                                        </button>
                                    )}
                                </div>
                            )
                        ) : (() => {
                            const renderOrderLineCard = (line: KoreOrderLine) => {
                                const isChecked = Boolean(checkedLineIds[line.lineId])
                                const isModified = Boolean(modifiedAlertIds[line.lineId])
                                const isNew = Boolean(newLineIds[line.lineId])
                                return (
                                    <button
                                        key={line.lineId}
                                        type="button"
                                        onClick={() => toggleLineCaptured(line.lineId)}
                                        className={`w-full text-left rounded-2xl border-2 p-4 sm:p-5 transition-colors cursor-pointer flex items-start gap-4 ${
                                            isChecked
                                                ? 'bg-emerald-50/70 dark:bg-emerald-950/25 border-emerald-300 dark:border-emerald-800 opacity-75'
                                                : isModified
                                                    ? 'bg-amber-50 dark:bg-amber-950/35 border-amber-400 dark:border-amber-600 shadow-sm'
                                                    : isNew
                                                        ? 'bg-white dark:bg-slate-900 border-red-400 dark:border-red-600 shadow-sm'
                                                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                                        }`}
                                    >
                                        {/* Botón Palomita de captura */}
                                        <span
                                            className={`shrink-0 w-11 h-11 rounded-xl border-2 flex items-center justify-center mt-1 transition-colors ${
                                                isChecked
                                                    ? 'bg-emerald-600 border-emerald-600 text-white'
                                                    : 'bg-slate-50 dark:bg-slate-800 border-slate-300 dark:border-slate-600 text-transparent'
                                            }`}
                                        >
                                            <Check size={24} strokeWidth={3} />
                                        </span>

                                        {/* Cantidad gigante */}
                                        <span
                                            className={`shrink-0 min-w-[4.25rem] h-14 px-3 rounded-xl text-2xl sm:text-3xl font-black flex items-center justify-center tabular-nums ${
                                                isChecked
                                                    ? 'bg-emerald-600/20 text-emerald-800 dark:text-emerald-200'
                                                    : 'bg-red-600 text-white shadow-xs'
                                            }`}
                                        >
                                            {line.quantity}×
                                        </span>

                                        {/* Nombre + Modificadores por color + Notas y Alertas */}
                                        <div className="flex-1 min-w-0">
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <span
                                                    className={`text-2xl sm:text-3xl font-black leading-tight break-words ${
                                                        isChecked
                                                            ? 'line-through text-slate-500 dark:text-slate-400'
                                                            : 'text-slate-900 dark:text-white'
                                                    }`}
                                                >
                                                    {line.name}
                                                </span>
                                                {isModified && !isChecked && (
                                                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-500 text-white text-xs font-black tracking-wide">
                                                        <AlertTriangle size={12} />
                                                        <span>{t('drive_thru.kore_cashier_fs_badge_modified')}</span>
                                                    </span>
                                                )}
                                                {isNew && !isModified && !isChecked && (
                                                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-red-600 text-white text-xs font-black tracking-wide">
                                                        <Plus size={12} strokeWidth={3} />
                                                        <span>{t('drive_thru.kore_cashier_fs_badge_new')}</span>
                                                    </span>
                                                )}
                                                {isChecked && (
                                                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-600 text-white text-xs font-black tracking-wide">
                                                        <Check size={12} />
                                                        <span>{t('drive_thru.kore_cashier_fs_badge_captured')}</span>
                                                    </span>
                                                )}
                                            </div>

                                            {/* Modificadores con semáforo de color POS */}
                                            {line.modifiers && line.modifiers.length > 0 && (
                                                <div className="mt-2.5 flex flex-wrap gap-2">
                                                    {line.modifiers.map((m, idx) => {
                                                        const tone = classifyCashierModifierTone(m.name)
                                                        const modQty = Number.isInteger(m.quantity) && m.quantity > 1 ? m.quantity : 1
                                                        const pillCls =
                                                            tone === 'exclusion'
                                                                ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 border-rose-300 dark:border-rose-700'
                                                                : tone === 'prep'
                                                                    ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700'
                                                                    : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-700'
                                                        return (
                                                            <span
                                                                key={`${m.guid || m.name}-${idx}`}
                                                                className={`inline-flex items-center px-3 py-1 rounded-xl border text-base sm:text-lg font-extrabold ${pillCls}`}
                                                            >
                                                                {modQty > 1 ? `${modQty}× ` : ''}
                                                                {m.name}
                                                            </span>
                                                        )
                                                    })}
                                                </div>
                                            )}

                                            {/* Notas especiales, alerta Café >7 condimentos, empaque separado y salsa pendiente */}
                                            {renderLineNotesAndAlerts(line)}
                                        </div>

                                        {/* Precio de referencia */}
                                        <span className="shrink-0 text-xl sm:text-2xl font-black tabular-nums text-slate-700 dark:text-slate-200 pt-1">
                                            {formatUsdCents(line.lineTotalCents)}
                                        </span>
                                    </button>
                                )
                            }

                            if (!hasMultiSubOrders) {
                                return activeOrder.lines.map(renderOrderLineCard)
                            }

                            return (
                                <div className="space-y-4">
                                    {subOrderGroups.map(group => {
                                        const spec = getSubOrderVisualSpec(group.subOrder)
                                        const grpDone = group.lines.reduce(
                                            (acc, l) => acc + (checkedLineIds[l.lineId] ? 1 : 0),
                                            0
                                        )
                                        const grpDisc =
                                            typeof group.totals.discountCents === 'number' &&
                                            Number.isFinite(group.totals.discountCents) &&
                                            group.totals.discountCents > 0
                                                ? Math.round(group.totals.discountCents)
                                                : 0
                                        return (
                                            <div
                                                key={`suborder-${group.subOrder}`}
                                                className={`rounded-2xl border-2 overflow-hidden ${spec.container}`}
                                            >
                                                <div className={`px-4 py-2.5 flex items-center justify-between gap-2 flex-wrap ${spec.header}`}>
                                                    <div className="flex items-center gap-2 flex-wrap">
                                                        <span className={`inline-flex items-center px-3 py-1 rounded-lg text-xs sm:text-sm font-black tracking-wide ${spec.badge}`}>
                                                            {t('drive_thru.kore_cashier_fs_suborder_header', { num: group.subOrder })}
                                                        </span>
                                                        <span className="text-xs font-bold text-slate-600 dark:text-slate-300">
                                                            {t('drive_thru.kore_cashier_fs_suborder_separate_check')}
                                                        </span>
                                                        {group.isActive && (
                                                            <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[11px] font-black tracking-wide ${spec.pill}`}>
                                                                <span className="h-2 w-2 rounded-full bg-current animate-pulse" aria-hidden="true" />
                                                                <span>{t('drive_thru.kore_cashier_fs_suborder_active_badge')}</span>
                                                            </span>
                                                        )}
                                                    </div>
                                                    <div className="flex items-center gap-3 text-xs sm:text-sm font-bold text-slate-600 dark:text-slate-300 flex-wrap tabular-nums">
                                                        {group.lines.length > 0 && (
                                                            <span>
                                                                {t('drive_thru.kore_cashier_fs_suborder_captured', {
                                                                    done: grpDone,
                                                                    total: group.lines.length,
                                                                })}
                                                            </span>
                                                        )}
                                                        <span>
                                                            {t('drive_thru.kore_subtotal')}: {formatUsdCents(group.totals.subtotalCents + grpDisc)}
                                                        </span>
                                                        {grpDisc > 0 && (
                                                            <span className="text-emerald-700 dark:text-emerald-400">
                                                                −{formatUsdCents(grpDisc)}
                                                            </span>
                                                        )}
                                                        <span>
                                                            {t('drive_thru.kore_tax')}: {formatUsdCents(group.totals.taxCents)}
                                                        </span>
                                                        <span className={`text-sm sm:text-base font-black ${spec.totalText}`}>
                                                            {t('drive_thru.kore_total')}: {formatUsdCents(group.totals.totalCents)}
                                                        </span>
                                                    </div>
                                                </div>
                                                <div className="p-3 space-y-2.5">
                                                    {group.lines.length === 0 ? (
                                                        <div className="py-5 text-center text-sm font-semibold text-slate-500 dark:text-slate-400">
                                                            {t('drive_thru.kore_cashier_fs_suborder_waiting')}
                                                        </div>
                                                    ) : (
                                                        group.lines.map(renderOrderLineCard)
                                                    )}
                                                </div>
                                            </div>
                                        )
                                    })}
                                </div>
                            )
                        })()}
                    </div>

                    {/* Pie de comanda claro nativo SM TEG (sin barra negra) */}
                    {(() => {
                        const activeDiscountCents =
                            typeof activeTotals.discountCents === 'number' &&
                            Number.isFinite(activeTotals.discountCents) &&
                            activeTotals.discountCents > 0
                                ? Math.round(activeTotals.discountCents)
                                : 0
                        const rawActivePromo = (activeOrder as { promoApplied?: unknown }).promoApplied
                        const activePromoLabel =
                            typeof rawActivePromo === 'string' && rawActivePromo.trim()
                                ? rawActivePromo.trim()
                                : t('drive_thru.kore_taco_tuesday_badge')
                        const activeGrossSubtotalCents =
                            (Number.isFinite(activeTotals.subtotalCents) ? Math.round(activeTotals.subtotalCents) : 0) +
                            activeDiscountCents
                        return (
                    <div className="shrink-0 px-5 py-3.5 bg-slate-100 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 flex items-center justify-between gap-4 flex-wrap">
                        <div className="flex items-center gap-4 text-sm sm:text-base font-bold text-slate-600 dark:text-slate-300 flex-wrap">
                            <span>
                                {t('drive_thru.kore_subtotal')}:{' '}
                                <strong className="text-slate-900 dark:text-white tabular-nums">
                                    {formatUsdCents(activeGrossSubtotalCents)}
                                </strong>
                            </span>
                            {activeDiscountCents > 0 && (
                                <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
                                    <span className="rounded-md bg-amber-100 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700 px-1.5 py-0.5 text-[11px] font-black uppercase tracking-wide text-amber-900 dark:text-amber-200">
                                        {activePromoLabel}
                                    </span>
                                    <span>{t('drive_thru.kore_promo_discount')}:</span>
                                    <strong className="tabular-nums font-black">
                                        −{formatUsdCents(activeDiscountCents)}
                                    </strong>
                                </span>
                            )}
                            <span>
                                {t('drive_thru.kore_tax')}
                                {typeof activeTaxRatePct === 'number' && Number.isFinite(activeTaxRatePct)
                                    ? ` (${activeTaxRatePct.toFixed(2)}%)`
                                    : ''}
                                :{' '}
                                <strong className="text-slate-900 dark:text-white tabular-nums">
                                    {formatUsdCents(activeTotals.taxCents)}
                                </strong>
                                {activeTaxIsEstimate && (
                                    <span className="ml-1.5 text-xs font-semibold text-slate-500">
                                        ({t('drive_thru.kore_tax_estimated')})
                                    </span>
                                )}
                            </span>
                        </div>
                        <div className="flex items-baseline gap-2.5">
                            <span className="text-xs sm:text-sm font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                                {hasMultiSubOrders
                                    ? t('drive_thru.kore_cashier_fs_suborder_car_total')
                                    : t('drive_thru.kore_cashier_fs_est_total')}
                            </span>
                            <span className="text-3xl sm:text-4xl font-black tabular-nums text-slate-900 dark:text-white">
                                {formatUsdCents(activeTotals.totalCents)}
                            </span>
                        </div>
                    </div>
                        )
                    })()}
                </section>

                {/* DERECHA (4 cols): Voz en vivo del cliente + últimos turnos */}
                <aside className="lg:col-span-4 min-h-0 flex flex-col bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
                    <div className="shrink-0 px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 bg-slate-50/70 dark:bg-slate-900">
                        <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                            <User size={18} className="text-red-600 shrink-0" />
                            <span>{t('drive_thru.kore_cashier_fs_customer_live_title')}</span>
                        </h2>
                        {isLiveNow && activeCashierTakeover ? (
                            <Headphones size={18} className="text-amber-600 dark:text-amber-400 shrink-0" />
                        ) : (
                            isLiveNow && activeKoreSpeaking && (
                                <Volume2 size={18} className="text-red-600 animate-pulse shrink-0" />
                            )
                        )}
                    </div>

                    {/* Destacado gigante: lo que está diciendo el cliente ahora mismo */}
                    <div className="shrink-0 p-4 border-b border-slate-200 dark:border-slate-800 bg-orange-50/80 dark:bg-orange-950/25">
                        <p className="text-[11px] font-black uppercase tracking-wider text-orange-700 dark:text-orange-300 mb-1.5">
                            {activeInterimText.trim()
                                ? t('drive_thru.kore_cashier_fs_speaking_now')
                                : t('drive_thru.kore_cashier_fs_last_said')}
                        </p>
                        <p className="text-lg sm:text-xl font-black text-slate-900 dark:text-white leading-snug break-words min-h-[3.25rem]">
                            {latestCustomerSpeech || (
                                <span className="text-sm font-medium text-slate-400">
                                    {t('drive_thru.kore_cashier_fs_no_speech_yet', { lane: watchLane })}
                                </span>
                            )}
                        </p>
                    </div>

                    {/* Historial reciente de diálogo */}
                    <div ref={speechScrollRef} className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-2.5">
                        {dialogueTurns.length === 0 && !activeInterimText.trim() ? (
                            <p className="text-sm text-slate-400 text-center py-10 px-4">
                                {t('drive_thru.kore_cashier_fs_no_speech_yet', { lane: watchLane })}
                            </p>
                        ) : (
                            dialogueTurns.map(entry => {
                                const isCustomer = entry.role === 'customer'
                                const isCashier = entry.role === 'cashier'
                                return (
                                    <div key={entry.id} className={`flex ${isCustomer ? 'justify-end' : 'justify-start'}`}>
                                        <div
                                            className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-sm sm:text-base ${
                                                isCustomer
                                                    ? 'bg-orange-500 text-white rounded-br-md font-bold'
                                                    : isCashier
                                                        ? 'bg-emerald-50 dark:bg-emerald-950/50 text-slate-900 dark:text-emerald-50 border border-emerald-300 dark:border-emerald-700 rounded-bl-md'
                                                        : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-bl-md'
                                            }`}
                                        >
                                            <p
                                                className={`flex items-center gap-1 text-[10px] font-black uppercase tracking-wide mb-0.5 ${
                                                    isCustomer
                                                        ? 'text-orange-100'
                                                        : isCashier
                                                            ? 'text-emerald-700 dark:text-emerald-300'
                                                            : 'text-slate-500 dark:text-slate-400'
                                                }`}
                                            >
                                                {isCustomer ? (
                                                    <User size={11} />
                                                ) : isCashier ? (
                                                    <Headphones size={11} />
                                                ) : (
                                                    <Bot size={11} />
                                                )}
                                                <span>
                                                    {isCustomer
                                                        ? t('drive_thru.kore_role_customer')
                                                        : isCashier
                                                            ? t('drive_thru.kore_role_cashier')
                                                            : t('drive_thru.kore_role_kore')}
                                                </span>
                                            </p>
                                            <p className="whitespace-pre-wrap break-words leading-snug">{entry.text.trim()}</p>
                                        </div>
                                    </div>
                                )
                            })
                        )}
                    </div>
                </aside>
            </main>
        </div>
    )
}
