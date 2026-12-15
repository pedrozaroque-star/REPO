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
 *   2. Si el navegador actual está en espera (ej. pantalla o tableta de la cajera en caja), se suscribe
 *      automáticamente al canal Supabase Realtime Broadcast `kore-dt-live:store-{storeId}:lane-{1|2}`
 *      y refleja en tiempo real (`< 150 ms`) todo lo que Kore está tomando en la Mini PC, con `0`
 *      consultas ni escrituras en PostgreSQL.
 * - **Palomeo inteligente por línea (`Capturado en Toast`)**: la cajera puede tocar cada tarjeta al
 *   capturarla en Toast POS; si el cliente modifica cantidad, modificadores o notas de una línea ya
 *   palomeada, el tablero la **desmarca automáticamente** y enciende la alerta ámbar
 *   `MODIFICADO · ACTUALIZAR EN TOAST`. Si el cliente quita una línea, aparece un aviso rojo visible
 *   durante `18 s` (o hasta tocar `Entendido`) para quitarla también de Toast.
 * - **Diseño Nativo SM TEG + Cero Audio Local**: interfaz clara limpia sin banners oscuros "tipo IA",
 *   100% bilingüe ES/EN (`useLanguage`) y sin emitir sonidos locales para jamás colarse en la salida
 *   de audio de la Mini PC hacia el poste exterior.
 *
 * @dataFlow
 * - Props locales desde `KoreDriveThruSimulator` + suscripción opcional Supabase Realtime Broadcast
 *   (`createClient().channel(buildKoreLiveLaneChannelName(storeId, watchLane))`) -> diff reactivo
 *   (`computeCashierLineChanges`) -> tarjetas gigantes de captura POS + panel en vivo de voz del cliente.
 *
 * @notes
 * - Usa `useTabletFullscreen` (`lib/tablet-fullscreen.ts`) para pantalla completa nativa confiable y
 *   soporte de tecla `Escape` para cerrar la vista.
 */
'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import {
    Bot,
    Car,
    Check,
    CheckCircle2,
    Headphones,
    Maximize,
    Minimize,
    Radio,
    RotateCcw,
    ShoppingBag,
    Trash2,
    Truck,
    User,
    Volume2,
    X,
    XCircle,
    MapPin,
    AlertTriangle,
    Plus,
    PhoneCall,
    PhoneOff,
    Loader2,
    VolumeX,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { formatStoreDisplayName } from '@/lib/store-display'
import { createClient } from '@/lib/supabase-client'
import { useTabletFullscreen } from '@/lib/tablet-fullscreen'
import { formatUsdCents } from '@/components/drive-thru/KoreLiveTicket'
import type { KoreOrderLine, KoreOrderState, KoreOrderTotals } from '@/lib/drive-thru-kore-order'
import {
    buildKoreLiveLaneChannelName,
    classifyCashierModifierTone,
    computeCashierLineChanges,
    KORE_LIVE_BROADCAST_EVENT_CONTROL,
    KORE_LIVE_BROADCAST_EVENT_REQUEST,
    KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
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

function formatElapsedMmSs(sec: number): string {
    const safe = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0
    const m = Math.floor(safe / 60)
    const s = safe % 60
    return `${m}:${String(s).padStart(2, '0')}`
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
    const { isFullscreen: isNativeFullscreen, toggleFullscreen: toggleNativeFullscreen } = useTabletFullscreen({ containerRef })

    const [watchLane, setWatchLane] = useState<KoreLiveLaneNumber>(defaultLaneNum)
    const [remoteSnapshot, setRemoteSnapshot] = useState<KoreLiveBroadcastSnapshot | null>(null)
    const [mirrorConnected, setMirrorConnected] = useState(false)
    const [remoteCmdPending, setRemoteCmdPending] = useState<KoreLiveControlAction | null>(null)

    // Estado de captura de la cajera en Toast POS
    const [checkedLineIds, setCheckedLineIds] = useState<Record<string, boolean>>({})
    const [modifiedAlertIds, setModifiedAlertIds] = useState<Record<string, boolean>>({})
    const [newLineIds, setNewLineIds] = useState<Record<string, boolean>>({})
    const [removedAlerts, setRemovedAlerts] = useState<RemovedAlertEntry[]>([])

    const prevLinesRef = useRef<KoreOrderLine[]>([])
    const prevSigsRef = useRef<Record<string, string>>({})
    const lastResetKeyRef = useRef<string>('')
    const timersRef = useRef<number[]>([])

    useEffect(() => {
        setWatchLane(defaultLaneNum)
    }, [defaultLaneNum])

    // Determina si mostramos el estado local directo o el espejo Realtime desde la Mini PC
    const useLocalFeed = isLocalHostActive && watchLane === defaultLaneNum

    // Suscripción Supabase Realtime Broadcast cuando actúa en modo Espejo (otra PC/tableta o viendo la otra torre)
    useEffect(() => {
        if (!open || useLocalFeed || !storeId) {
            setMirrorConnected(false)
            return
        }
        let cancelled = false
        const supabase = createClient()
        const channelName = buildKoreLiveLaneChannelName(storeId, watchLane)
        const channel = supabase.channel(channelName, {
            config: { broadcast: { self: false } },
        })
        mirrorChannelRef.current = channel

        let hasReceivedSnapshot = false
        let reqRetryId: number | null = null
        const sendSnapshotRequest = () => {
            if (cancelled) return
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
            void channel.send({
                type: 'broadcast',
                event: KORE_LIVE_BROADCAST_EVENT_REQUEST,
                payload: { storeId, laneNum: watchLane, requestedAtMs: Date.now() },
            })
        }
        setRemoteSnapshot(null)

        channel
            .on('broadcast', { event: KORE_LIVE_BROADCAST_EVENT_SNAPSHOT }, (msg: { payload?: unknown }) => {
                if (cancelled) return
                const payload = msg?.payload as KoreLiveBroadcastSnapshot | undefined
                if (!payload || payload.v !== 1 || payload.storeId !== storeId || payload.laneNum !== watchLane) return
                hasReceivedSnapshot = true
                if (reqRetryId !== null) {
                    window.clearInterval(reqRetryId)
                    reqRetryId = null
                }
                setRemoteSnapshot(payload)
                setRemoteCmdPending(null)
            })
            .subscribe(status => {
                if (cancelled) return
                if (status === 'SUBSCRIBED') {
                    setMirrorConnected(true)
                    sendSnapshotRequest()
                    if (!hasReceivedSnapshot && reqRetryId === null) {
                        reqRetryId = window.setInterval(() => {
                            if (!hasReceivedSnapshot) sendSnapshotRequest()
                        }, 5000)
                    }
                } else if (status === 'CHANNEL_ERROR' || status === 'CLOSED' || status === 'TIMED_OUT') {
                    setMirrorConnected(false)
                }
            })

        return () => {
            cancelled = true
            if (reqRetryId !== null) window.clearInterval(reqRetryId)
            setMirrorConnected(false)
            mirrorChannelRef.current = null
            void supabase.removeChannel(channel)
        }
    }, [open, useLocalFeed, storeId, watchLane])

    // Snapshot efectivo unificado (local 0 ms o espejo en vivo < 150 ms)
    const activePhase: KoreLiveBroadcastPhase = useLocalFeed ? localPhase : (remoteSnapshot?.phase ?? 'idle')
    const activeOrder: KoreOrderState = useLocalFeed
        ? localOrder
        : (remoteSnapshot?.order ?? { lines: [], status: 'building', version: 0, nextLineNumber: 1 })
    const activeTotals: KoreOrderTotals = useLocalFeed
        ? localTotals
        : (remoteSnapshot?.totals ?? { lineCount: 0, itemCount: 0, subtotalCents: 0, taxRatePct: 0, taxCents: 0, totalCents: 0 })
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
    const activeResetToken = useLocalFeed
        ? `local:${watchLane}:${localResetKey}`
        : `remote:${watchLane}:${remoteSnapshot?.resetKey ?? 0}`
    const displayStoreName = formatStoreDisplayName(useLocalFeed ? storeName : (remoteSnapshot?.storeName || storeName))
    const displayCustomerStore = useLocalFeed ? customerStoreName : (remoteSnapshot?.customerStoreName ?? customerStoreName)

    // Limpieza de timers
    useEffect(() => {
        return () => {
            timersRef.current.forEach(id => window.clearTimeout(id))
            timersRef.current = []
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

    // Detector inteligente de altas, ediciones (desmarca automáticamente líneas ya palomeadas!) y bajas
    useEffect(() => {
        if (!open) return
        if (lastResetKeyRef.current !== activeResetToken) {
            lastResetKeyRef.current = activeResetToken
            timersRef.current.forEach(id => window.clearTimeout(id))
            timersRef.current = []
            const initialSigs: Record<string, string> = {}
            const diffInit = computeCashierLineChanges([], {}, activeOrder.lines)
            Object.assign(initialSigs, diffInit.nextSignatures)
            prevLinesRef.current = [...activeOrder.lines]
            prevSigsRef.current = initialSigs
            setCheckedLineIds({})
            setModifiedAlertIds({})
            setNewLineIds({})
            setRemovedAlerts([])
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
    }, [open, activeOrder.lines, activeResetToken])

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
    const pickup = activeOrder.driverPickup ?? null
    const pickupOrders = Array.isArray(pickup?.orders) ? pickup.orders : []
    const totalLinesCount = activeOrder.lines.length
    const checkedCount = activeOrder.lines.reduce((acc, l) => acc + (checkedLineIds[l.lineId] ? 1 : 0), 0)
    const allCaptured = totalLinesCount > 0 && checkedCount === totalLinesCount
    const isLiveNow = activePhase === 'live' || activePhase === 'connecting' || activePhase === 'requesting'
    const isConnectingNow = activePhase === 'connecting' || activePhase === 'requesting' || remoteCmdPending === 'start'

    const handleTriggerLiveInteraction = (action: KoreLiveControlAction) => {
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

    const statusBadge = (() => {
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

    return (
        <div
            ref={containerRef}
            data-no-touch-booster="true"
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
                            <span
                                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border ${
                                    useLocalFeed
                                        ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                        : mirrorConnected
                                            ? 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                                            : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                                }`}
                            >
                                <Radio size={12} className={useLocalFeed || mirrorConnected ? 'animate-pulse' : ''} />
                                <span>
                                    {useLocalFeed
                                        ? t('drive_thru.kore_cashier_fs_subtitle_host')
                                        : mirrorConnected && remoteSnapshot
                                            ? t('drive_thru.kore_cashier_fs_subtitle_mirror_live', { lane: watchLane })
                                            : t('drive_thru.kore_cashier_fs_subtitle_mirror_wait', { lane: watchLane })}
                                </span>
                            </span>
                            {activeVehiclePresent === true && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-700 font-bold">
                                    <Car size={12} />
                                    <span>{t('drive_thru.kore_cashier_fs_car_at_post', { lane: watchLane })}</span>
                                </span>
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
                    {/* Botón prominente Iniciar / Detener interacción en tiempo real */}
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
                                    className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-black bg-amber-500 hover:bg-amber-600 text-white shadow-sm transition-colors disabled:opacity-50 cursor-pointer"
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
                                disabled={remoteCmdPending === 'stop'}
                                onClick={() => handleTriggerLiveInteraction('stop')}
                                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-black bg-rose-600 hover:bg-rose-700 text-white shadow-sm transition-colors disabled:opacity-50 cursor-pointer"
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
                                onClick={() => setWatchLane(ln)}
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
                            onClick={() => setCheckedLineIds({})}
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
                <section className="lg:col-span-8 min-h-0 flex flex-col bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
                    {/* Subcabecera de captura */}
                    <div className="shrink-0 px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 flex-wrap bg-slate-50/70 dark:bg-slate-900">
                        <div>
                            <h2 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
                                {t('drive_thru.kore_cashier_fs_board_heading')}
                            </h2>
                            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                                {t('drive_thru.kore_cashier_fs_tap_hint')}
                            </p>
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
                            <span className="inline-flex items-center px-3 py-1.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900/60 text-xs sm:text-sm font-black tabular-nums">
                                {t('drive_thru.kore_cashier_fs_pieces_count', { count: activeTotals.itemCount })}
                            </span>
                        </div>
                    </div>

                    {/* Aviso de líneas quitadas por el cliente */}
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
                                        {r.line.quantity}× {r.line.name}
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

                    {/* Tarjeta Repartidor Delivery (si aplica, puro o híbrido) */}
                    {pickup && pickupOrders.length > 0 && (
                        <div className="shrink-0 mx-4 mt-3 rounded-2xl border-2 border-sky-300 dark:border-sky-700 bg-sky-50 dark:bg-sky-950/40 p-4 space-y-2">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-2 flex-wrap">
                                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-sky-600 text-white text-sm font-black">
                                        <Truck size={16} />
                                        <span>{pickup.platform}</span>
                                    </span>
                                    <span className="inline-flex items-center gap-1 px-3 py-1 rounded-xl bg-amber-400 text-slate-950 text-sm font-black">
                                        <MapPin size={15} />
                                        <span>{t('drive_thru.kore_driver_window2_badge')}</span>
                                    </span>
                                </div>
                                <span className="text-sm font-bold text-sky-900 dark:text-sky-200">
                                    {t('drive_thru.kore_driver_orders_count', { count: pickupOrders.length })}
                                </span>
                            </div>
                            <div className="flex flex-wrap gap-2">
                                {pickupOrders.map((po, idx) => (
                                    <div
                                        key={`${po.customerName}-${idx}`}
                                        className="px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-sky-200 dark:border-sky-800 text-base font-black text-slate-900 dark:text-white flex items-center gap-2"
                                    >
                                        <span className="w-6 h-6 rounded-lg bg-sky-600 text-white text-xs flex items-center justify-center">
                                            {idx + 1}
                                        </span>
                                        <span>{po.customerName}</span>
                                        {po.orderCode && (
                                            <span className="text-xs font-mono px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                                                #{po.orderCode}
                                            </span>
                                        )}
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Lista gigante de artículos */}
                    <div className={`flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-3 ${activeOrder.status === 'cancelled' ? 'opacity-55' : ''}`}>
                        {!isDriverPickup && activeOrder.lines.length === 0 ? (
                            <div className="h-full min-h-[280px] flex flex-col items-center justify-center text-center px-6">
                                <div className="w-20 h-20 rounded-3xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center mb-4">
                                    <Car size={40} className={activeVehiclePresent ? 'text-emerald-600' : 'text-slate-400'} />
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
                        ) : (
                            activeOrder.lines.map(line => {
                                const isChecked = Boolean(checkedLineIds[line.lineId])
                                const isModified = Boolean(modifiedAlertIds[line.lineId])
                                const isNew = Boolean(newLineIds[line.lineId])
                                return (
                                    <button
                                        key={line.lineId}
                                        type="button"
                                        onClick={() => toggleLineCaptured(line.lineId)}
                                        className={`w-full text-left rounded-2xl border-2 p-4 sm:p-5 transition-all cursor-pointer flex items-start gap-4 ${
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

                                        {/* Nombre + Modificadores por color + Notas */}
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

                                            {/* Notas especiales (empaque, orden separada, hielo, etc.) */}
                                            {line.notes && (
                                                <div className="mt-2.5 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-sky-50 dark:bg-sky-950/50 border border-sky-300 dark:border-sky-700 text-sky-900 dark:text-sky-200 text-base sm:text-lg font-extrabold">
                                                    <span>{t('drive_thru.kore_note')}:</span>
                                                    <span className="break-words">{line.notes}</span>
                                                </div>
                                            )}
                                        </div>

                                        {/* Precio de referencia */}
                                        <span className="shrink-0 text-xl sm:text-2xl font-black tabular-nums text-slate-700 dark:text-slate-200 pt-1">
                                            {formatUsdCents(line.lineTotalCents)}
                                        </span>
                                    </button>
                                )
                            })
                        )}
                    </div>

                    {/* Pie de comanda claro nativo SM TEG (sin barra negra) */}
                    <div className="shrink-0 px-5 py-3.5 bg-slate-100 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 flex items-center justify-between gap-4 flex-wrap">
                        <div className="flex items-center gap-4 text-sm sm:text-base font-bold text-slate-600 dark:text-slate-300 flex-wrap">
                            <span>
                                {t('drive_thru.kore_subtotal')}:{' '}
                                <strong className="text-slate-900 dark:text-white tabular-nums">
                                    {formatUsdCents(activeTotals.subtotalCents)}
                                </strong>
                            </span>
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
                                {t('drive_thru.kore_cashier_fs_est_total')}
                            </span>
                            <span className="text-3xl sm:text-4xl font-black tabular-nums text-slate-900 dark:text-white">
                                {formatUsdCents(activeTotals.totalCents)}
                            </span>
                        </div>
                    </div>
                </section>

                {/* DERECHA (4 cols): Voz en vivo del cliente + últimos turnos */}
                <aside className="lg:col-span-4 min-h-0 flex flex-col bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
                    <div className="shrink-0 px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 bg-slate-50/70 dark:bg-slate-900">
                        <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                            <User size={18} className="text-red-600 shrink-0" />
                            <span>{t('drive_thru.kore_cashier_fs_customer_live_title')}</span>
                        </h2>
                        {isLiveNow && activeKoreSpeaking && (
                            <Volume2 size={18} className="text-red-600 animate-pulse shrink-0" />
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
