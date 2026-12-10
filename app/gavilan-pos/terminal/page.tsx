/**
 * @module app/gavilan-pos/terminal/page
 * @description Terminal Física Dedicada de Caja Registradora Gavilan POS (ej. Caja 1 en Android 14 YF_031B).
 *              Arranca directamente a pantalla completa en la Caja Registradora sin menús administrativos,
 *              con persistencia local ante apagones 12V, impresión física ESC/POS (TCP :9100 nativo APK /
 *              LAN PC / USB) + apertura de cajón RJ12, Wake Lock y pago dividido universal de 4 modalidades.
 *
 * @businessRules
 * - **Diseño Light Mode SM TEG (Cero emojis, cero cabeceras negras tipo IA)**: Barra superior compacta de
 *   44px con estado de terminal (`CAJA 1`), sucursal asignada, estado Online/Offline, impresora y botón de
 *   Ajustes (protegido por PIN de gerente cuando `kioskPinLocked` está activo).
 * - **Recuperación ante cortes de corriente (tableta sin batería 12V DC)**: `gavilan_pos_terminal_config_v1`
 *   guarda estación, sucursal, modo de servicio e IP de impresora en `localStorage`; la cola offline
 *   (`gavilan_pos_terminal_outbox_v1`) garantiza 0 órdenes perdidas e idempotencia vía `client_order_id`.
 * - **Regla CDTFA Reg. 1603 (EBT CalFresh RMP)**: 0% Sales Tax en EBT Food (total o parcial en Pago Dividido).
 * - **Marca y Sucursales LA**: Recibos impresos siempre con marca `TACOS GAVILAN` y nombres públicos de
 *   sucursal vía `formatCustomerStoreName` (`lib/gavilan-pos/escpos-builder.ts`).
 *
 * @dataFlow
 * - `GET /api/gavilan-pos/overview` -> tiendas, tasas de tax, siguiente orden y órdenes activas (con caché offline).
 * - `CashierRegister` -> `POST /api/gavilan-pos/overview` (`CREATE_ORDER` / `VOID_OR_COMP_ORDER` / `SYNC_OFFLINE_OUTBOX`).
 * - Impresión física -> `dispatchHardwarePrint()` (`window.GavilanHardware` APK Android 14 | LAN PC | WebUSB).
 * - Control Remoto -> `RemoteDeviceBridge` (rol `pos_terminal` en `/admin/control-remoto`).
 *
 * @notes
 * - Soporta parámetros URL opcionales al abrir por primera vez: `?station=caja_1&label=CAJA%201&store=14`.
 */

'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import {
    Wifi, WifiOff, Printer, Settings, Lock, Unlock, RefreshCw, Maximize2,
    CheckCircle2, AlertTriangle, X, CreditCard, Banknote, Landmark, Split,
    Delete, ExternalLink, Search, Inbox, ShieldCheck, Server, RotateCcw, Monitor, Ban, PauseCircle, Car, Flame,
    Receipt, ClipboardCheck, Gift, Phone, Clock, UserCheck, KeyRound, Coffee, Menu, Globe,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { playPosSuccessChime } from '@/lib/gavilan-pos/pos-audio'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import CashierRegister, { type AppliedDiscount, type QuickTenderMethod } from '@/components/gavilan-pos/CashierRegister'
import CashDrawerShiftModal, { type CashLedgerEvent } from '@/components/gavilan-pos/CashDrawerShiftModal'
import Stock86QuickModal from '@/components/gavilan-pos/Stock86QuickModal'
import CheckLookupRefundModal, { type LookupOrderRecord } from '@/components/gavilan-pos/CheckLookupRefundModal'
import ZReportModal from '@/components/gavilan-pos/ZReportModal'
import TimeClockModal, { type TimeClockModalInitialMode } from '@/components/gavilan-pos/TimeClockModal'
import { getStoreTaxRatePct } from '@/lib/gavilan-pos/kds-drivethru'
import {
    GAVILAN_POS_TIPS_ENABLED,
    computeTipPresets,
    evaluateTipApproval,
    isStoreEbtEnabled,
    validateEbtEligibility,
    validateEbtGiftCardCompliance,
    computeLoyaltyPointsEarned,
    validateGiftCardNumber,
    validateGiftCardLoadAmount,
    computeDiscountableCartSplit,
    computeOrderDiscountMath,
    isCaliforniaBusinessTuesday,
    evaluateOfflineSafCap,
    requiresCardSignatureOrAutoPrint,
    getEffectiveJobPermissions,
    groupTimeclockEntriesByEmployee,
    normalizeEmployeeNameKey,
    DEFAULT_OFFLINE_SAF_LIMIT_USD,
    GIFT_CARD_MIN_USD,
    GIFT_CARD_MAX_USD,
    type PosJobCode,
    type TimeclockEntryRecord,
} from '@/lib/gavilan-pos/pos-engine'
import {
    CFD_CHANNEL_NAME,
    publishCfdSnapshot,
    syncCfdSnapshotToBridge,
    subscribeCfdRealtime,
    type CfdGuestMessage,
    type CfdReceiptChoice,
    type CfdSnapshot,
} from '@/lib/gavilan-pos/cfd-sync'
import {
    checkEdgeHubHealth,
    dispatchActionToEdgeHub,
    getSavedEdgeHubUrl,
    normalizeEdgeHubUrl,
    pushCfdSnapshotToEdgeHub,
    pushOrderToEdgeHub,
    saveEdgeHubUrl,
} from '@/lib/gavilan-pos/edge-hub-client'
import { OfflineModeBanner } from '@/components/gavilan-pos/OfflineModeBanner'
import {
    lineTotal,
    groupLinesByPlate,
    groupLinesBySeparator,
    plateWord,
    kitchenModifierLabels,
    computeMultiTenderSummary,
    computeEqualSplitLegs,
    computeGroupSplitLegs,
    formatSplitTenderReceiptLabel,
    SPLIT_TENDER_METHOD_META,
    type RegisterCartLine,
    type RegisterCatalogItem,
    type DiningMode,
    type SplitPaymentMode,
    type SplitTenderMethod,
    type SplitTenderLeg,
} from '@/lib/gavilan-pos/register-layout'
import {
    DEFAULT_TERMINAL_CONFIG,
    loadTerminalConfig,
    saveTerminalConfig,
    getNativeAndroidBridge,
    readNativeAndroidDeviceInfo,
    readNativeGuardianStatus,
    dispatchHardwarePrint,
    dispatchLanPrinterScan,
    type TerminalConfig,
    type NativeAndroidDeviceInfo,
    type GuardianStatusInfo,
    type EscPosReceiptPayload,
    type PrinterTransportMode,
} from '@/lib/gavilan-pos/escpos-builder'

interface TerminalStoreInfo {
    id: string
    storeNumber: number
    name: string
    taxRate: number
    phone?: string
}

interface OutboxEvent {
    id: string
    action: string
    payload: Record<string, any>
    queuedAt: string
}

const STORES_CACHE_KEY = 'gavilan_pos_terminal_stores_v1'
const OUTBOX_STORAGE_KEY = 'gavilan_pos_terminal_outbox_v1'

const FALLBACK_STORES: TerminalStoreInfo[] = [
    { id: '1', storeNumber: 1, name: 'Rialto', taxRate: getStoreTaxRatePct(1), phone: '(909) 562-0430' },
    { id: '3', storeNumber: 3, name: 'West Covina', taxRate: getStoreTaxRatePct(3), phone: '(626) 917-2662' },
    { id: '4', storeNumber: 4, name: 'Azusa', taxRate: getStoreTaxRatePct(4), phone: '(626) 969-1011' },
    { id: '5', storeNumber: 5, name: 'LA Broadway', taxRate: getStoreTaxRatePct(5), phone: '(323) 233-2302' },
    { id: '6', storeNumber: 6, name: 'LA Central', taxRate: getStoreTaxRatePct(6), phone: '(213) 742-6677' },
    { id: '7', storeNumber: 7, name: 'Slauson', taxRate: getStoreTaxRatePct(7), phone: '(323) 615-0084' },
    { id: '8', storeNumber: 8, name: 'Hollywood', taxRate: getStoreTaxRatePct(8), phone: '(323) 963-7993' },
    { id: '9', storeNumber: 9, name: 'Santa Ana', taxRate: getStoreTaxRatePct(9), phone: '(714) 480-0713' },
    { id: '10', storeNumber: 10, name: 'La Puente', taxRate: getStoreTaxRatePct(10), phone: '(626) 336-3000' },
    { id: '11', storeNumber: 11, name: 'Huntington Park', taxRate: getStoreTaxRatePct(11), phone: '(323) 581-7309' },
    { id: '12', storeNumber: 12, name: 'Norwalk', taxRate: getStoreTaxRatePct(12), phone: '(562) 651-0045' },
    { id: '13', storeNumber: 13, name: 'Bell', taxRate: getStoreTaxRatePct(13), phone: '(323) 771-1722' },
    { id: '14', storeNumber: 14, name: 'Lynwood', taxRate: getStoreTaxRatePct(14), phone: '(424) 785-5535' },
    { id: '15', storeNumber: 15, name: 'South Gate', taxRate: getStoreTaxRatePct(15), phone: '(562) 806-1200' },
    { id: '16', storeNumber: 16, name: 'Downey', taxRate: getStoreTaxRatePct(16), phone: '(562) 927-7486' },
]

function getPosAuthHeaders(withJson = false): Record<string, string> {
    const headers: Record<string, string> = {}
    if (withJson) headers['Content-Type'] = 'application/json'
    if (typeof window !== 'undefined') {
        try {
            const token = window.localStorage.getItem('teg_token')
            if (token && token !== 'null' && token !== 'undefined') {
                headers['Authorization'] = `Bearer ${token}`
            }
        } catch { /* ignore */ }
    }
    return headers
}

export default function GavilanPosTerminalPage() {
    const { language, setLanguage, t } = useLanguage()
    const isEs = language === 'es'
    const tt = useCallback((k: string, o?: Record<string, unknown>) => t(`gavilan_pos.terminal.${k}`, o), [t])

    // Persistent terminal hardware configuration (survives 12V power cycles on batteryless YF_031B)
    const [config, setConfig] = useState<TerminalConfig>(() => ({ ...DEFAULT_TERMINAL_CONFIG }))
    const [configHydrated, setConfigHydrated] = useState(false)
    const [nativeInfo, setNativeInfo] = useState<NativeAndroidDeviceInfo | null>(null)
    const [guardianStatus, setGuardianStatus] = useState<GuardianStatusInfo | null>(null)
    const [isOnline, setIsOnline] = useState(true)
    const [wakeLockActive, setWakeLockActive] = useState(false)
    const wakeLockRef = useRef<any>(null)

    // Store catalog & active orders state
    const [stores, setStores] = useState<TerminalStoreInfo[]>(FALLBACK_STORES)
    const [currentBusinessDate, setCurrentBusinessDate] = useState<string | null>(null)
    const [orderCounter, setOrderCounter] = useState<number>(1050)
    const [rawOrders, setRawOrders] = useState<any[]>([])
    const [cashEvents, setCashEvents] = useState<CashLedgerEvent[]>([])
    const [timeclockEntries, setTimeclockEntries] = useState<any[]>([])
    const [catalogItems, setCatalogItems] = useState<RegisterCatalogItem[]>([])
    const [stockOverrides, setStockOverrides] = useState<Record<string, boolean>>({})
    const [offlineOutbox, setOfflineOutbox] = useState<OutboxEvent[]>([])
    const [syncingOutbox, setSyncingOutbox] = useState(false)

    // Register order entry state
    const [cart, setCart] = useState<RegisterCartLine[]>([])
    const [diningOption, setDiningOption] = useState<DiningMode>('TO GO')
    const [customerName, setCustomerName] = useState('')
    const [vehicleColor, setVehicleColor] = useState('')
    const [vehicleType, setVehicleType] = useState('')
    const [appliedDiscount, setAppliedDiscount] = useState<AppliedDiscount | null>(null)
    const [isRush, setIsRush] = useState(false)

    // Wave 2 POS Pro modals
    const [shiftModalOpen, setShiftModalOpen] = useState(false)
    const [stock86Open, setStock86Open] = useState(false)
    const [heldModalOpen, setHeldModalOpen] = useState(false)
    const [firingOrderId, setFiringOrderId] = useState<string | null>(null)

    // Wave 3 Toast-Killer Pro modals & operational controls
    const [lookupModalOpen, setLookupModalOpen] = useState(false)
    const [zReportModalOpen, setZReportModalOpen] = useState(false)
    // Require employee PIN fullscreen on every terminal start until a cashier explicitly unlocks the register
    const [timeClockModalOpen, setTimeClockModalOpen] = useState(true)
    const [timeClockInitialMode, setTimeClockInitialMode] = useState<TimeClockModalInitialMode>('PASSCODE_LOCK')
    const [lockReason, setLockReason] = useState<'MANUAL' | 'IDLE_TIMEOUT' | null>(null)
    const lastActivityAtRef = useRef<number>(Date.now())
    const [activeCashierName, setActiveCashierName] = useState<string>('')
    const [giftCardModalOpen, setGiftCardModalOpen] = useState(false)
    const [giftCardNumberInput, setGiftCardNumberInput] = useState('8627')
    const [giftCardLoadAmount, setGiftCardLoadAmount] = useState('25.00')
    const [giftCardError, setGiftCardError] = useState('')
    const [loyaltyPhone, setLoyaltyPhone] = useState('')
    const [tipAmount, setTipAmount] = useState<number>(0)
    const [customTipText, setCustomTipText] = useState('')
    const [tipOverridePin, setTipOverridePin] = useState('')
    const [safLimitUsd, setSafLimitUsd] = useState<number>(DEFAULT_OFFLINE_SAF_LIMIT_USD)
    const [safOverridePin, setSafOverridePin] = useState('')
    const [ebtFoodBalanceText, setEbtFoodBalanceText] = useState('')
    const [cfdSignatureCaptured, setCfdSignatureCaptured] = useState(false)
    const [cfdReceiptChoice, setCfdReceiptChoice] = useState<CfdReceiptChoice | null>(null)
    const cfdThankYouUntilRef = useRef<number>(0)
    const latestCfdSnapshotRef = useRef<CfdSnapshot | null>(null)
    const processedCfdEventIdsRef = useRef<Set<string>>(new Set())
    const [removedItemsStats, setRemovedItemsStats] = useState<{ count: number; estimatedUsd: number }>({ count: 0, estimatedUsd: 0 })

    // Strict Clocked-In Job RBAC (fixes Toast limitPermissionsToClockedInJob: false)
    const [clockedInJob, setClockedInJob] = useState<PosJobCode>('CASHIER')
    const jobPerms = useMemo(() => getEffectiveJobPermissions(clockedInJob), [clockedInJob])
    const [rbacPinGate, setRbacPinGate] = useState<{ kind: 'JOB'; targetJob: PosJobCode } | { kind: 'Z_REPORT' } | null>(null)
    const [rbacPinInput, setRbacPinInput] = useState('')
    const [rbacPinError, setRbacPinError] = useState('')
    const [rbacPinBusy, setRbacPinBusy] = useState(false)

    // Live clock tick for real California Break Enforcement Shield derived from today's DB timeclock entries
    const [timeclockTickMs, setTimeclockTickMs] = useState<number>(() => Date.now())

    // Payment & Universal Split Tender state
    const [paymentSheetOpen, setPaymentSheetOpen] = useState(false)
    const [selectedTender, setSelectedTender] = useState<'CARD' | 'EBT_FOOD' | 'SPLIT_EBT_MIXED' | 'EBT_CASH' | 'CASH' | 'GIFT_CARD'>('CARD')
    const [cashTendered, setCashTendered] = useState<number>(20)
    const [chargeBusy, setChargeBusy] = useState(false)
    const [splitMode, setSplitMode] = useState<SplitPaymentMode>('BY_AMOUNT')
    const [splitTenderLegs, setSplitTenderLegs] = useState<SplitTenderLeg[]>([])
    const [newLegMethod, setNewLegMethod] = useState<SplitTenderMethod>('EBT_FOOD')
    const [newLegAmount, setNewLegAmount] = useState<number>(15)
    const [newLegCashTendered, setNewLegCashTendered] = useState<number>(0)
    const [equalWays, setEqualWays] = useState<number>(2)
    const [equalShareMethods, setEqualShareMethods] = useState<Record<number, SplitTenderMethod>>({ 0: 'CARD_NFC', 1: 'CARD_NFC' })
    const [plateMethods, setPlateMethods] = useState<Record<number, SplitTenderMethod>>({ 1: 'CARD_NFC', 2: 'CASH' })
    const [itemPayerMap, setItemPayerMap] = useState<Record<string, number>>({})
    const [itemPayerMethods, setItemPayerMethods] = useState<Record<number, SplitTenderMethod>>({ 1: 'CARD_NFC', 2: 'CASH', 3: 'EBT_FOOD', 4: 'GIFT_CARD' })

    // Last receipt + print/status toast
    const [lastReceiptPayload, setLastReceiptPayload] = useState<EscPosReceiptPayload | null>(null)
    const [edgeHubTestText, setEdgeHubTestText] = useState('')
    const [edgeHubConnected, setEdgeHubConnected] = useState(false)
    const [edgeHubPendingSync, setEdgeHubPendingSync] = useState(0)
    const [retryingOnline, setRetryingOnline] = useState(false)
    const [terminalNotice, setTerminalNotice] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null)
    const [saleConfirmation, setSaleConfirmation] = useState<{
        orderNum: number
        total: number
        tenderLabel: string
        isCash: boolean
        cashHanded: number
        changeDue: number
    } | null>(null)

    useEffect(() => {
        if (!saleConfirmation) return
        playPosSuccessChime()
        const id = window.setTimeout(() => setSaleConfirmation(null), 5500)
        return () => window.clearTimeout(id)
    }, [saleConfirmation])

    // Settings drawer + Manager PIN gate + Clean Top Manager Menu Drawer
    const [settingsOpen, setSettingsOpen] = useState(false)
    const [topMenuOpen, setTopMenuOpen] = useState(false)

    // 5-Minute Cashier Inactivity Auto-Lock (300,000 ms) -> Closes active session & opens Fullscreen Sign-In ONLY after 5 full minutes of zero interaction
    useEffect(() => {
        const IDLE_LOCK_MS = 5 * 60 * 1000
        const bump = () => { lastActivityAtRef.current = Date.now() }
        const events: Array<keyof WindowEventMap> = [
            'pointerdown',
            'touchstart',
            'touchmove',
            'keydown',
            'input',
            'click',
            'wheel',
            'scroll',
        ]
        for (const ev of events) window.addEventListener(ev, bump, { passive: true, capture: true })

        const timer = window.setInterval(() => {
            if (timeClockModalOpen && timeClockInitialMode === 'PASSCODE_LOCK') return
            if (chargeBusy) {
                lastActivityAtRef.current = Date.now()
                return
            }
            if (Date.now() - lastActivityAtRef.current >= IDLE_LOCK_MS) {
                setPaymentSheetOpen(false)
                setTopMenuOpen(false)
                setShiftModalOpen(false)
                setLookupModalOpen(false)
                setStock86Open(false)
                setHeldModalOpen(false)
                setZReportModalOpen(false)
                setGiftCardModalOpen(false)
                setSettingsOpen(false)
                setPinGateOpen(false)
                setRbacPinGate(null)
                setActiveCashierName('')
                setClockedInJob('CASHIER')
                setLockReason('IDLE_TIMEOUT')
                setTimeClockInitialMode('PASSCODE_LOCK')
                setTimeClockModalOpen(true)
            }
        }, 1000)

        return () => {
            for (const ev of events) window.removeEventListener(ev, bump, { capture: true })
            window.clearInterval(timer)
        }
    }, [timeClockModalOpen, timeClockInitialMode, chargeBusy])
    const [pinGateOpen, setPinGateOpen] = useState(false)
    const [pinDraft, setPinDraft] = useState('')
    const [pinError, setPinError] = useState('')
    const [pinBusy, setPinBusy] = useState(false)
    const [scanningLan, setScanningLan] = useState(false)
    const [discoveredPrinters, setDiscoveredPrinters] = useState<{ ipPort: string; latencyMs: number }[]>([])
    const [lastScanText, setLastScanText] = useState('')
    const [hwTestBusy, setHwTestBusy] = useState(false)
    const [hwTestResult, setHwTestResult] = useState<{ ok: boolean; text: string } | null>(null)

    // ------------------------------------------------------------------ hydrate config + URL params + native Android info
    useEffect(() => {
        const stored = loadTerminalConfig()
        const params = new URLSearchParams(window.location.search)
        const next: TerminalConfig = { ...stored }
        const qStation = params.get('station')
        const qLabel = params.get('label')
        const qStore = Number(params.get('store') || params.get('storeNumber'))
        const qPrinter = params.get('printer')
        if (qStation && /^[a-z0-9_-]{2,32}$/i.test(qStation)) next.terminalId = qStation.toLowerCase()
        if (qLabel && qLabel.trim()) next.terminalLabel = qLabel.trim().slice(0, 28)
        if (Number.isInteger(qStore) && qStore >= 1 && qStore <= 30) next.storeNumber = qStore
        if (qPrinter && qPrinter.trim()) next.printerIpPort = qPrinter.trim()
        setConfig(next)
        setDiningOption(next.defaultDiningOption)
        saveTerminalConfig(next)
        setConfigHydrated(true)

        const qOpenModal = String(params.get('openModal') || '').trim().toLowerCase()
        if (qOpenModal === 'timeclock') {
            setTimeClockInitialMode('TIMECLOCK')
            setTimeClockModalOpen(true)
        } else if (qOpenModal === 'lock' || qOpenModal === 'pin') {
            setTimeClockInitialMode('PASSCODE_LOCK')
            setTimeClockModalOpen(true)
        } else if (qOpenModal === 'staff') {
            setTimeClockInitialMode('ACTIVE_STAFF')
            setTimeClockModalOpen(true)
        } else if (qOpenModal === 'none') {
            setTimeClockModalOpen(false)
        }

        const info = readNativeAndroidDeviceInfo()
        if (info) setNativeInfo(info)
        const gs = readNativeGuardianStatus()
        if (gs) setGuardianStatus(gs)

        try {
            const cachedStores = window.localStorage.getItem(STORES_CACHE_KEY)
            if (cachedStores) {
                const parsed = JSON.parse(cachedStores)
                if (Array.isArray(parsed) && parsed.length > 0) setStores(parsed)
            }
            const savedOutbox = window.localStorage.getItem(OUTBOX_STORAGE_KEY)
            if (savedOutbox) {
                const parsed = JSON.parse(savedOutbox)
                if (Array.isArray(parsed)) setOfflineOutbox(parsed)
            }
        } catch { /* ignore */ }

        setIsOnline(typeof navigator !== 'undefined' ? navigator.onLine : true)
        const onOnline = () => setIsOnline(true)
        const onOffline = () => setIsOnline(false)
        window.addEventListener('online', onOnline)
        window.addEventListener('offline', onOffline)
        return () => {
            window.removeEventListener('online', onOnline)
            window.removeEventListener('offline', onOffline)
        }
    }, [])

    // Screen Wake Lock (keeps YF_031B display awake 24/7 even in Chrome mode)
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

    // Load live store list + store-scoped shift orders & cash events from /api/gavilan-pos/overview
    const loadTerminalOverview = useCallback(async (targetStoreNumber?: number) => {
        try {
            const storeNum = targetStoreNumber ?? config.storeNumber
            const res = await fetch(`/api/gavilan-pos/overview?store=${encodeURIComponent(String(storeNum))}&timeclockDate=current`, {
                cache: 'no-store',
                credentials: 'include',
                headers: getPosAuthHeaders(false),
                signal: AbortSignal.timeout(6_000),
            })
            if (!res.ok) return
            setIsOnline(true)
            const data = await res.json()
            if (Array.isArray(data?.stores) && data.stores.length > 0) {
                const mapped: TerminalStoreInfo[] = data.stores.map((s: any) => ({
                    id: String(s.id || s.storeNumber),
                    storeNumber: Number(s.storeNumber),
                    name: String(s.name || `Tienda ${s.storeNumber}`),
                    taxRate: Number(s.taxRate || 9.5),
                    phone: s.phone ? String(s.phone) : undefined,
                }))
                setStores(mapped)
                try { window.localStorage.setItem(STORES_CACHE_KEY, JSON.stringify(mapped)) } catch { /* ignore */ }
            }
            if (data?.currentBusinessDate) {
                setCurrentBusinessDate(String(data.currentBusinessDate))
            }
            if (Array.isArray(data?.cashEvents)) {
                setCashEvents(data.cashEvents)
            }
            if (Array.isArray(data?.timeclockEntries)) {
                setTimeclockEntries(data.timeclockEntries)
            }
            const incomingOrders = Array.isArray(data?.orders)
                ? data.orders
                : Array.isArray(data?.rawOrders)
                    ? data.rawOrders
                    : null
            if (incomingOrders) {
                setRawOrders(incomingOrders)
                const maxOrd = incomingOrders.reduce((mx: number, o: any) => Math.max(mx, Number(o?.order_number || 0)), 1049)
                setOrderCounter(prev => Math.max(prev, maxOrd + 1))
            }
        } catch {
            // True network/server timeout: flip offline immediately while preserving cached stores & active shift data
            setIsOnline(false)
        }
    }, [config.storeNumber])

    useEffect(() => {
        if (!configHydrated) return
        void loadTerminalOverview(config.storeNumber)
    }, [configHydrated, config.storeNumber, loadTerminalOverview])

    // Visibility-safe 10s server-reachability reconnect probe ONLY while !isOnline
    // (fixes store Wi-Fi where navigator.onLine stays true while local server/internet is unreachable)
    useEffect(() => {
        if (!configHydrated || isOnline) return
        let ctrl: AbortController | null = null
        let timeoutId: number | null = null
        let inFlight = false
        const probeServer = async () => {
            if (inFlight) return
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            inFlight = true
            ctrl?.abort()
            if (timeoutId !== null) window.clearTimeout(timeoutId)
            ctrl = new AbortController()
            timeoutId = window.setTimeout(() => ctrl?.abort(), 4_000)
            try {
                const res = await fetch(
                    `/api/gavilan-pos/overview?store=${encodeURIComponent(String(config.storeNumber))}&timeclockDate=current`,
                    {
                        cache: 'no-store',
                        credentials: 'include',
                        headers: getPosAuthHeaders(false),
                        signal: ctrl.signal,
                    }
                )
                if (res.ok) {
                    setIsOnline(true)
                    void loadTerminalOverview(config.storeNumber)
                }
            } catch {
                // still unreachable; retry in 10s
            } finally {
                inFlight = false
                if (timeoutId !== null) {
                    window.clearTimeout(timeoutId)
                    timeoutId = null
                }
            }
        }
        const iv = window.setInterval(() => {
            void probeServer()
        }, 10_000)
        const onVisChange = () => {
            if (document.visibilityState === 'visible') void probeServer()
        }
        document.addEventListener('visibilitychange', onVisChange)
        return () => {
            window.clearInterval(iv)
            document.removeEventListener('visibilitychange', onVisChange)
            if (timeoutId !== null) window.clearTimeout(timeoutId)
            ctrl?.abort()
        }
    }, [configHydrated, isOnline, config.storeNumber, loadTerminalOverview])

    // Visibility-safe Store Edge Hub LAN health check (tracks LAN availability & SQLite pending sync count)
    useEffect(() => {
        const hubUrl = normalizeEdgeHubUrl(config.edgeHubUrl || getSavedEdgeHubUrl())
        if (!configHydrated || !hubUrl) {
            setEdgeHubConnected(false)
            setEdgeHubPendingSync(0)
            return
        }
        let cancelled = false
        const probeHub = async () => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            const h = await checkEdgeHubHealth(hubUrl)
            if (cancelled) return
            setEdgeHubConnected(h.ok)
            setEdgeHubPendingSync(h.ok ? Number(h.pendingSyncCount || 0) : 0)
        }
        void probeHub()
        if (isOnline && edgeHubPendingSync === 0) {
            return () => { cancelled = true }
        }
        const iv = window.setInterval(() => { void probeHub() }, 15_000)
        return () => {
            cancelled = true
            window.clearInterval(iv)
        }
    }, [configHydrated, config.edgeHubUrl, isOnline, edgeHubPendingSync])

    const handleRetryOnlineConnection = useCallback(async () => {
        if (retryingOnline) return
        setRetryingOnline(true)
        try {
            await loadTerminalOverview(config.storeNumber)
            const hubUrl = normalizeEdgeHubUrl(config.edgeHubUrl || getSavedEdgeHubUrl())
            if (hubUrl) {
                const h = await checkEdgeHubHealth(hubUrl)
                setEdgeHubConnected(h.ok)
                setEdgeHubPendingSync(h.ok ? Number(h.pendingSyncCount || 0) : 0)
            }
        } finally {
            setRetryingOnline(false)
        }
    }, [retryingOnline, loadTerminalOverview, config.storeNumber, config.edgeHubUrl])

    // Auto-clear notice banner after 6s
    useEffect(() => {
        if (!terminalNotice) return
        const id = setTimeout(() => setTerminalNotice(null), 6500)
        return () => clearTimeout(id)
    }, [terminalNotice])

    // Active store resolved from config.storeNumber
    const activeStore = useMemo(
        () => stores.find(s => s.storeNumber === config.storeNumber) || FALLBACK_STORES.find(s => s.storeNumber === config.storeNumber) || stores[0],
        [stores, config.storeNumber]
    )
    const currentTaxRate = activeStore?.taxRate ?? 10.25

    // Environment indicator (Native APK vs Local LAN PC vs Vercel Cloud)
    const envKind = useMemo<'apk' | 'local' | 'cloud'>(() => {
        if (nativeInfo) return 'apk'
        if (typeof window !== 'undefined') {
            const h = window.location.hostname
            if (h === 'localhost' || h === '127.0.0.1' || h.startsWith('192.168.') || h.startsWith('10.') || h.startsWith('172.')) {
                return 'local'
            }
        }
        return 'cloud'
    }, [nativeInfo])

    // ------------------------------------------------------------------ cart & multi-tender math
    const isTacoTuesday = useMemo(() => isCaliforniaBusinessTuesday(currentBusinessDate || undefined), [currentBusinessDate])

    // Auto-clear stale ITEM-scope discount if all targeted lines were removed from the cart
    useEffect(() => {
        if (!appliedDiscount || appliedDiscount.scope !== 'ITEM') return
        const targets = appliedDiscount.targetLineIds || []
        if (targets.length === 0) return
        const cartIds = new Set(cart.map(l => l.id))
        if (!targets.some(id => cartIds.has(id))) {
            setAppliedDiscount(null)
        }
    }, [cart, appliedDiscount])

    const baseCartMath = useMemo(() => {
        // Canonical Gavilan POS discount math (ToastWeb exact rules + discountGiftCards = false)
        return computeOrderDiscountMath(cart, appliedDiscount, {
            isTuesday: isTacoTuesday,
            isEs,
        })
    }, [cart, appliedDiscount, isTacoTuesday, isEs])

    const ebtStoreEnabled = useMemo(() => isStoreEbtEnabled(config.storeNumber), [config.storeNumber])
    const ebtEligibility = useMemo(() => validateEbtEligibility(config.storeNumber, isOnline), [config.storeNumber, isOnline])
    const tipPresets = useMemo(() => computeTipPresets(baseCartMath.subtotal), [baseCartMath.subtotal])
    const tipApprovalCheck = useMemo(() => evaluateTipApproval(tipAmount, baseCartMath.subtotal), [tipAmount, baseCartMath.subtotal])

    const activeSplitLegs = useMemo<SplitTenderLeg[]>(() => {
        const sub = baseCartMath.subtotal
        if (sub <= 0) return []
        if (splitMode === 'BY_EQUAL') {
            const methods: SplitTenderMethod[] = []
            for (let i = 0; i < equalWays; i++) methods.push(equalShareMethods[i] || 'CARD_NFC')
            return computeEqualSplitLegs(sub, currentTaxRate, equalWays, methods, isEs)
        }
        if (splitMode === 'BY_PLATE') {
            const groups = groupLinesByPlate(cart).map(g => ({
                key: `plate-${g.plate}`,
                label: `${plateWord(diningOption, isEs)} ${g.plate}`,
                rawSubtotal: Number(g.lines.reduce((s, l) => s + lineTotal(l), 0).toFixed(2)),
                method: plateMethods[g.plate] || (g.plate === 1 ? 'CARD_NFC' : 'CASH'),
            }))
            return computeGroupSplitLegs(groups, sub, currentTaxRate)
        }
        if (splitMode === 'BY_ITEM') {
            const byPayer = new Map<number, number>()
            cart.forEach((line, idx) => {
                const payer = itemPayerMap[line.id] || ((idx % 2) + 1)
                byPayer.set(payer, Number(((byPayer.get(payer) || 0) + lineTotal(line)).toFixed(2)))
            })
            const groups = [...byPayer.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([payer, rawSubtotal]) => ({
                    key: `payer-${payer}`,
                    label: isEs ? `Pagador ${payer}` : `Payer ${payer}`,
                    rawSubtotal,
                    method: itemPayerMethods[payer] || (payer === 1 ? 'CARD_NFC' : 'CASH'),
                }))
            return computeGroupSplitLegs(groups, sub, currentTaxRate)
        }
        if (splitTenderLegs.length > 0) return splitTenderLegs
        if (!ebtEligibility.allowed || baseCartMath.hasGiftCards) {
            const taxableFood = Number(Math.max(0, baseCartMath.foodSubtotal - baseCartMath.totalDiscount).toFixed(2))
            const fullTax = Number(((taxableFood * currentTaxRate) / 100).toFixed(2))
            const fullTotal = Number((sub + fullTax).toFixed(2))
            const half = Number((fullTotal / 2).toFixed(2))
            const rest = Number(Math.max(0, fullTotal - half).toFixed(2))
            return [
                { id: 'default-card', method: 'CARD_NFC', amount: half, label: isEs ? 'Tramo #1 · Tarjeta' : 'Leg #1 · Card' },
                ...(rest > 0 ? [{ id: 'default-cash', method: 'CASH' as const, amount: rest, cashTendered: rest, label: isEs ? 'Tramo #2 · Efectivo' : 'Leg #2 · Cash' }] : []),
            ]
        }
        const ebtDefault = Number(Math.min(sub, 15).toFixed(2))
        const remSub = Number(Math.max(0, sub - ebtDefault).toFixed(2))
        const remTax = Number(((remSub * currentTaxRate) / 100).toFixed(2))
        const remDue = Number((remSub + remTax).toFixed(2))
        return [
            { id: 'default-ebt', method: 'EBT_FOOD', amount: ebtDefault, label: isEs ? 'Tramo #1 · EBT Food (0% Tax)' : 'Leg #1 · EBT Food (0% Tax)' },
            ...(remDue > 0 ? [{ id: 'default-cash', method: 'CASH' as const, amount: remDue, cashTendered: remDue, label: isEs ? 'Tramo #2 · Resto' : 'Leg #2 · Balance' }] : []),
        ]
    }, [baseCartMath.subtotal, baseCartMath.foodSubtotal, baseCartMath.totalDiscount, baseCartMath.hasGiftCards, ebtEligibility.allowed, splitMode, equalWays, equalShareMethods, cart, diningOption, isEs, plateMethods, itemPayerMap, itemPayerMethods, splitTenderLegs, currentTaxRate])

    const multiTenderSummary = useMemo(
        () => computeMultiTenderSummary(baseCartMath.subtotal, currentTaxRate, activeSplitLegs),
        [baseCartMath.subtotal, currentTaxRate, activeSplitLegs]
    )

    const cartTotals = useMemo(() => {
        const { rawSubtotal, totalDiscount, subtotal, foodSubtotal } = baseCartMath
        if (selectedTender === 'EBT_FOOD') {
            return { rawSubtotal, totalDiscount, subtotal, tax: 0, total: subtotal, isEbtFood: true }
        }
        if (selectedTender === 'SPLIT_EBT_MIXED') {
            return {
                rawSubtotal,
                totalDiscount,
                subtotal,
                tax: multiTenderSummary.taxAmount,
                total: multiTenderSummary.adjustedOrderTotal,
                isEbtFood: false,
            }
        }
        // California CDTFA rule: Gift Card loads/purchases are 0.00% sales tax; tax applies only to net food subtotal
        const taxableFoodSubtotal = Number(Math.max(0, foodSubtotal - totalDiscount).toFixed(2))
        const tax = Number(((taxableFoodSubtotal * currentTaxRate) / 100).toFixed(2))
        return { rawSubtotal, totalDiscount, subtotal, tax, total: Number((subtotal + tax).toFixed(2)), isEbtFood: false }
    }, [baseCartMath, selectedTender, multiTenderSummary, currentTaxRate])

    // Auto-switch off EBT_FOOD across direct & split-tender selectors if a Gift Card is added or EBT is unavailable (USDA FNS compliance)
    useEffect(() => {
        const blockEbtFood = baseCartMath.hasGiftCards || !ebtEligibility.allowed
        if (!blockEbtFood) return
        if (selectedTender === 'EBT_FOOD') {
            setSelectedTender('CARD')
        }
        if (newLegMethod === 'EBT_FOOD') {
            setNewLegMethod('CASH')
        }
        setSplitTenderLegs(prev =>
            prev.some(l => l.method === 'EBT_FOOD')
                ? prev.map(l => (l.method === 'EBT_FOOD' ? { ...l, method: 'CARD_NFC' as SplitTenderMethod } : l))
                : prev
        )
        setEqualShareMethods(prev => {
            const changed = Object.values(prev).some(m => m === 'EBT_FOOD')
            if (!changed) return prev
            const next: Record<number, SplitTenderMethod> = {}
            for (const [k, v] of Object.entries(prev)) {
                next[Number(k)] = v === 'EBT_FOOD' ? 'CARD_NFC' : v
            }
            return next
        })
        setPlateMethods(prev => {
            const changed = Object.values(prev).some(m => m === 'EBT_FOOD')
            if (!changed) return prev
            const next: Record<number, SplitTenderMethod> = {}
            for (const [k, v] of Object.entries(prev)) {
                next[Number(k)] = v === 'EBT_FOOD' ? 'CARD_NFC' : v
            }
            return next
        })
        setItemPayerMethods(prev => {
            const changed = Object.values(prev).some(m => m === 'EBT_FOOD')
            if (!changed) return prev
            const next: Record<number, SplitTenderMethod> = {}
            for (const [k, v] of Object.entries(prev)) {
                next[Number(k)] = v === 'EBT_FOOD' ? 'CARD_NFC' : v
            }
            return next
        })
    }, [baseCartMath.hasGiftCards, ebtEligibility.allowed, selectedTender, newLegMethod])

    // ------------------------------------------------------------------ offline outbox + mutation dispatcher
    const saveOutbox = useCallback((next: OutboxEvent[]) => {
        setOfflineOutbox(next)
        try { window.localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(next)) } catch { /* ignore */ }
    }, [])

    const enqueueOutboxEvent = useCallback((event: OutboxEvent) => {
        setOfflineOutbox(prev => {
            const next = [...prev, event]
            try { window.localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(next)) } catch { /* ignore */ }
            return next
        })
    }, [])

    const flushOfflineOutbox = useCallback(async () => {
        if (syncingOutbox || offlineOutbox.length === 0) return
        setSyncingOutbox(true)
        try {
            const res = await fetch('/api/gavilan-pos/overview', {
                method: 'POST',
                credentials: 'include',
                headers: getPosAuthHeaders(true),
                signal: AbortSignal.timeout(20_000),
                body: JSON.stringify({ action: 'SYNC_OFFLINE_OUTBOX', events: offlineOutbox }),
            })
            if (res.ok) {
                const data = await res.json()
                const failedIds = new Set(
                    (Array.isArray(data?.results) ? data.results : [])
                        .filter((r: any) => !r.ok)
                        .map((r: any) => String(r.id))
                )
                const remaining = offlineOutbox.filter(ev => failedIds.has(ev.id))
                saveOutbox(remaining)
                setTerminalNotice({
                    tone: remaining.length === 0 ? 'ok' : 'warn',
                    text: remaining.length === 0
                        ? (isEs ? 'Cola offline sincronizada 100% con Supabase.' : 'Offline queue 100% synced to Supabase.')
                        : (isEs ? `Quedan ${remaining.length} eventos pendientes en cola.` : `${remaining.length} events still pending in queue.`),
                })
            }
        } catch {
            // remain queued
        } finally {
            setSyncingOutbox(false)
        }
    }, [syncingOutbox, offlineOutbox, saveOutbox, isEs])

    useEffect(() => {
        if (isOnline && offlineOutbox.length > 0) {
            void flushOfflineOutbox()
        }
    }, [isOnline, offlineOutbox.length, flushOfflineOutbox])

    const sendPosMutation = useCallback(async (action: string, payload: Record<string, any>) => {
        const event: OutboxEvent = {
            id: `EVT-${config.terminalId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            action,
            payload,
            queuedAt: new Date().toISOString(),
        }
        // Always mirror CREATE_ORDER & VOID_OR_COMP_ORDER immediately to Store Edge Hub LAN (<3ms KDS offline continuity!)
        const activeHubUrl = normalizeEdgeHubUrl(config.edgeHubUrl || getSavedEdgeHubUrl())
        if (activeHubUrl) {
            if (action === 'CREATE_ORDER') {
                void pushOrderToEdgeHub(activeHubUrl, payload)
            } else if (action === 'VOID_OR_COMP_ORDER' || action === 'BUMP_ORDER' || action === 'UPDATE_DRIVETHRU_ORDER') {
                void dispatchActionToEdgeHub(activeHubUrl, action, payload)
            }
        }
        if (!isOnline) {
            enqueueOutboxEvent(event)
            return { ok: true, queuedOffline: true, error: null as string | null }
        }
        try {
            const res = await fetch('/api/gavilan-pos/overview', {
                method: 'POST',
                credentials: 'include',
                headers: getPosAuthHeaders(true),
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify({ action, ...payload }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) {
                // HTTP 4xx/5xx from live server must NEVER silently fake-queue into offline SAF!
                setIsOnline(true)
                const errMsg = String(data?.error || `HTTP ${res.status}`)
                setTerminalNotice({ tone: 'err', text: errMsg })
                return { ok: false, queuedOffline: false, error: errMsg }
            }
            setIsOnline(true)
            return { ok: true, queuedOffline: false, error: null as string | null }
        } catch (err: any) {
            // Only true network disconnection / timeout enters offline SAF outbox
            setIsOnline(false)
            enqueueOutboxEvent(event)
            return { ok: true, queuedOffline: true, error: err?.message || null }
        }
    }, [config.terminalId, config.edgeHubUrl, isOnline, enqueueOutboxEvent])

    // Visibility-safe live ticker for active breaks/lunches & CA §512 countdowns
    const hasActiveBreakOrLunchToday = useMemo(
        () => timeclockEntries.some(e => e?.punch_type === 'START_REST_BREAK_10' || e?.punch_type === 'START_MEAL_BREAK_30'),
        [timeclockEntries]
    )
    useEffect(() => {
        const intervalMs = hasActiveBreakOrLunchToday ? 1000 : 30_000
        const timer = window.setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            setTimeclockTickMs(Date.now())
        }, intervalMs)
        return () => window.clearInterval(timer)
    }, [hasActiveBreakOrLunchToday])

    // Shared deduplicated handler for CFD guest messages (BroadcastChannel, Supabase Realtime, HTTP bridge)
    const handleCfdGuestMessage = useCallback((msg: CfdGuestMessage) => {
        if (!msg || typeof msg !== 'object') return
        if (msg.storeNumber !== config.storeNumber || msg.terminalId.toLowerCase() !== config.terminalId.toLowerCase()) return
        if (msg.eventId) {
            if (processedCfdEventIdsRef.current.has(msg.eventId)) return
            processedCfdEventIdsRef.current.add(msg.eventId)
            if (processedCfdEventIdsRef.current.size > 200) {
                const first = processedCfdEventIdsRef.current.values().next().value
                if (first) processedCfdEventIdsRef.current.delete(first)
            }
        }
        if (msg.type === 'CFD_LOYALTY_CHECKIN') {
            setLoyaltyPhone(msg.phone)
            setTerminalNotice({ tone: 'ok', text: `CFD Rewards Check-In: ${msg.phone}` })
        } else if (msg.type === 'CFD_TIP_SELECTED') {
            if (GAVILAN_POS_TIPS_ENABLED) setTipAmount(Math.max(0, Number(msg.tipAmount || 0)))
        } else if (msg.type === 'CFD_SIGNATURE_CAPTURED') {
            setCfdSignatureCaptured(Boolean(msg.signed))
        } else if (msg.type === 'CFD_RECEIPT_CHOICE') {
            setCfdReceiptChoice(msg.choice)
            setTerminalNotice({
                tone: 'ok',
                text: msg.contact
                    ? (isEs ? `CFD Recibo ${msg.choice}: ${msg.contact}` : `CFD Receipt ${msg.choice}: ${msg.contact}`)
                    : (isEs ? `CFD Recibo seleccionado: ${msg.choice}` : `CFD Receipt selected: ${msg.choice}`),
            })
        } else if (msg.type === 'CFD_UPSELL_ADDED' && msg.item) {
            const it = msg.item
            setCart(prev => [
                ...prev,
                {
                    id: `cfd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    guid: it.guid,
                    name: isEs ? it.nameEs : it.nameEn,
                    unitPrice: it.price,
                    qty: 1,
                    prepStation: it.prepStation,
                    modifiers: [],
                    plate: 1,
                },
            ])
        }
    }, [config.storeNumber, config.terminalId, isEs])

    // Two-way live CFD Broadcast Sync (Register <-> /gavilan-pos/cfd)
    useEffect(() => {
        if (!configHydrated) return
        if (cart.length === 0 && !paymentSheetOpen && Date.now() < cfdThankYouUntilRef.current) return
        const snapshot: CfdSnapshot = {
            storeNumber: config.storeNumber,
            storeName: activeStore?.name || `Sucursal ${config.storeNumber}`,
            terminalId: config.terminalId,
            terminalLabel: config.terminalLabel,
            orderNumber: orderCounter,
            diningOption,
            stage: paymentSheetOpen ? 'TIP_SIGN' : cart.length > 0 ? 'ORDERING' : 'STANDBY',
            lines: cart.map(c => ({
                id: c.id,
                name: c.name,
                qty: c.qty,
                unitPrice: c.unitPrice,
                lineTotal: lineTotal(c),
                modifiers: c.modifiers.map(m => m.name),
                plate: c.plate || 1,
            })),
            rawSubtotal: baseCartMath.rawSubtotal,
            totalDiscount: baseCartMath.totalDiscount,
            discountLabel: baseCartMath.discountLabel,
            subtotal: baseCartMath.subtotal,
            taxRatePct: cartTotals.isEbtFood ? 0 : currentTaxRate,
            taxAmount: cartTotals.tax,
            tipAmount,
            totalAmount: Number((cartTotals.total + tipAmount).toFixed(2)),
            isEbtEligible: ebtStoreEnabled,
            isEbtOrder: cartTotals.isEbtFood,
            ebtTaxSaved: cartTotals.isEbtFood ? Number(((baseCartMath.subtotal * currentTaxRate) / 100).toFixed(2)) : 0,
            requiresSignature: requiresCardSignatureOrAutoPrint(cartTotals.total + tipAmount),
            signatureCaptured: cfdSignatureCaptured,
            loyaltyPhone,
            loyaltyCustomerName: customerName,
            loyaltyPoints: computeLoyaltyPointsEarned(baseCartMath.subtotal),
            receiptChoice: cfdReceiptChoice,
            updatedAt: new Date().toISOString(),
        }
        latestCfdSnapshotRef.current = snapshot
        publishCfdSnapshot(snapshot)

        // Debounced zero-DB HTTP bridge sync for separate-tablet CFD over LAN (+ Store Edge Hub LAN <3ms!)
        const ctrl = new AbortController()
        const timer = window.setTimeout(() => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            const activeHubUrl = normalizeEdgeHubUrl(config.edgeHubUrl || getSavedEdgeHubUrl())
            if (activeHubUrl) {
                void pushCfdSnapshotToEdgeHub(activeHubUrl, snapshot as unknown as Record<string, any>).then(res => {
                    for (const gMsg of res.guestMessages) handleCfdGuestMessage(gMsg)
                })
            }
            void syncCfdSnapshotToBridge(snapshot, getPosAuthHeaders(false), ctrl.signal).then(guestMsgs => {
                for (const msg of guestMsgs) {
                    handleCfdGuestMessage(msg)
                }
            })
        }, 280)
        return () => {
            window.clearTimeout(timer)
            ctrl.abort()
        }
    }, [
        configHydrated, config.storeNumber, config.terminalId, config.terminalLabel, activeStore,
        orderCounter, diningOption, paymentSheetOpen, cart, baseCartMath, appliedDiscount,
        cartTotals, currentTaxRate, tipAmount, ebtStoreEnabled, cfdSignatureCaptured,
        cfdReceiptChoice, loyaltyPhone, customerName, handleCfdGuestMessage,
    ])

    useEffect(() => {
        if (!configHydrated) return
        let bc: BroadcastChannel | null = null
        if (typeof BroadcastChannel !== 'undefined') {
            bc = new BroadcastChannel(CFD_CHANNEL_NAME)
            bc.onmessage = (ev: MessageEvent) => {
                handleCfdGuestMessage(ev.data as CfdGuestMessage)
            }
        }
        const unsubscribeRealtime = subscribeCfdRealtime(config.storeNumber, config.terminalId, {
            onGuestMessage: handleCfdGuestMessage,
            onSyncRequest: () => {
                if (latestCfdSnapshotRef.current) {
                    publishCfdSnapshot({
                        ...latestCfdSnapshotRef.current,
                        updatedAt: new Date().toISOString(),
                    })
                }
            },
        })
        return () => {
            bc?.close()
            unsubscribeRealtime()
        }
    }, [configHydrated, config.storeNumber, config.terminalId, handleCfdGuestMessage])

    // ------------------------------------------------------------------ checkout & physical receipt print
    const executeCheckout = useCallback(async (
        tenderOverride?: 'CARD' | 'EBT_FOOD' | 'SPLIT_EBT_MIXED' | 'EBT_CASH' | 'CASH' | 'GIFT_CARD',
        cashReceivedOverride?: number
    ) => {
        if (cart.length === 0 || chargeBusy) return
        const activeTender = tenderOverride || selectedTender

        // Guard 1: EBT store eligibility, USDA FNS offline block & USDA FNS Gift Card block
        const involvesEbtFood =
            activeTender === 'EBT_FOOD' ||
            (activeTender === 'SPLIT_EBT_MIXED' &&
                (multiTenderSummary.ebtFoodSubtotalCovered > 0 ||
                    activeSplitLegs.some(l => l.method === 'EBT_FOOD' && l.amount > 0)))
        const involvesEbt =
            involvesEbtFood ||
            activeTender === 'EBT_CASH' ||
            (activeTender === 'SPLIT_EBT_MIXED' &&
                activeSplitLegs.some(l => l.method === 'EBT_CASH' && l.amount > 0))
        if (involvesEbt && !ebtEligibility.allowed) {
            setTerminalNotice({
                tone: 'err',
                text: ebtEligibility.reasonCode === 'STORE_NOT_ELIGIBLE'
                    ? (isEs ? 'EBT CalFresh RMP solo está habilitado en las 13 sucursales del Condado de Los Ángeles.' : 'EBT CalFresh RMP is enabled only for the 13 LA County stores.')
                    : (isEs ? 'Regulación USDA FNS: pagos EBT bloqueados en modo sin conexión (Offline).' : 'USDA FNS Rule: EBT payments are blocked while offline.'),
            })
            return
        }
        const ebtGiftCardCompliance = validateEbtGiftCardCompliance(cart, involvesEbtFood)
        if (!ebtGiftCardCompliance.allowed) {
            setTerminalNotice({
                tone: 'err',
                text: isEs
                    ? 'Cumplimiento Federal USDA FNS: No se permite comprar Gift Cards con EBT CalFresh.'
                    : 'Federal USDA FNS Compliance: Gift Cards cannot be purchased with EBT.',
            })
            return
        }

        // Guard 2: Gift Card 8627... 16-digit validation
        let giftCardMasked: string | null = null
        if (activeTender === 'GIFT_CARD') {
            const gcCheck = validateGiftCardNumber(giftCardNumberInput)
            if (!gcCheck.valid) {
                setTerminalNotice({
                    tone: 'err',
                    text: isEs ? 'Ingresa una Gift Card válida de 16 dígitos con prefijo 8627.' : 'Enter a valid 16-digit Gift Card starting with 8627.',
                })
                return
            }
            giftCardMasked = gcCheck.masked
        }

        if (activeTender === 'SPLIT_EBT_MIXED' && !multiTenderSummary.isFullyPaid) {
            setTerminalNotice({
                tone: 'err',
                text: isEs
                    ? `Faltan $${multiTenderSummary.remainingDue.toFixed(2)} por cubrir en el pago dividido.`
                    : `Remaining balance of $${multiTenderSummary.remainingDue.toFixed(2)} is unpaid.`,
            })
            return
        }

        const verifyOverridePin = async (pin: string, approvalType: 'TIP_OVERRIDE' | 'SAF_OVERRIDE', note: string): Promise<{ ok: boolean; approverName?: string }> => {
            if (!/^\d{4,8}$/.test(pin.trim())) return { ok: false }
            try {
                const res = await fetch('/api/gavilan-pos/manager-approval', {
                    method: 'POST',
                    credentials: 'include',
                    headers: getPosAuthHeaders(true),
                    signal: AbortSignal.timeout(12_000),
                    body: JSON.stringify({ action: 'VERIFY', pin: pin.trim(), approvalType, storeNumber: config.storeNumber, note }),
                })
                const data = await res.json().catch(() => ({}))
                return { ok: Boolean(res.ok && data?.ok), approverName: data?.approverName ? String(data.approverName) : undefined }
            } catch {
                return { ok: false }
            }
        }

        let overrideApprover: string | null = appliedDiscount?.approverName || null
        const effectiveTip = !GAVILAN_POS_TIPS_ENABLED || activeTender === 'EBT_FOOD' || activeTender === 'CASH' ? 0 : Math.max(0, Number(tipAmount.toFixed(2)))
        const tipEval = evaluateTipApproval(effectiveTip, baseCartMath.subtotal)
        if (tipEval.requiresManagerPin && !jobPerms.canOverrideHighTip) {
            const pinRes = await verifyOverridePin(tipOverridePin, 'TIP_OVERRIDE', `High tip $${effectiveTip.toFixed(2)} (${tipEval.tipPct}%)`)
            if (!pinRes.ok) {
                setTerminalNotice({
                    tone: 'err',
                    text: isEs ? 'Propina >=$40 o >=300% requiere PIN de Gerente verificado.' : 'Tip >=$40 or >=300% requires verified Manager PIN.',
                })
                return
            }
            overrideApprover = pinRes.approverName || overrideApprover
        }

        const isEbtFood = activeTender === 'EBT_FOOD'
        const isSplit = activeTender === 'SPLIT_EBT_MIXED'
        const sub = baseCartMath.subtotal
        const taxableFoodSub = Number(Math.max(0, baseCartMath.foodSubtotal - baseCartMath.totalDiscount).toFixed(2))
        const ebtCovered = isEbtFood ? sub : isSplit ? multiTenderSummary.ebtFoodSubtotalCovered : 0
        const taxableRem = isSplit
            ? Number(Math.max(0, taxableFoodSub - ebtCovered).toFixed(2))
            : Number(Math.max(0, taxableFoodSub - ebtCovered).toFixed(2))
        const taxAmt = isEbtFood ? 0 : Number(((taxableRem * currentTaxRate) / 100).toFixed(2))
        const grandTotal = Number((sub + taxAmt + effectiveTip).toFixed(2))

        // Guard 3: Offline Store-and-Forward (SAF) strict cap ($75 default, fixing Toast unlimited "")
        const safEval = evaluateOfflineSafCap(grandTotal, isOnline, safLimitUsd)
        if (activeTender === 'CARD' && safEval.requiresManagerPin && !jobPerms.canOverrideSafCap) {
            const pinRes = await verifyOverridePin(safOverridePin, 'SAF_OVERRIDE', `Offline SAF $${grandTotal.toFixed(2)} > $${safLimitUsd}`)
            if (!pinRes.ok) {
                setTerminalNotice({
                    tone: 'err',
                    text: isEs
                        ? `Tope Offline SAF ($${safLimitUsd.toFixed(2)}) excedido por $${safEval.excessUsd.toFixed(2)}. Se requiere PIN de Gerente.`
                        : `Offline SAF cap ($${safLimitUsd.toFixed(2)}) exceeded by $${safEval.excessUsd.toFixed(2)}. Manager PIN required.`,
                })
                return
            }
            overrideApprover = pinRes.approverName || overrideApprover
        }

        setChargeBusy(true)
        try {
            const checkNum = orderCounter
            const totalAmt = grandTotal

            const cashHanded = activeTender === 'CASH'
                ? Number((cashReceivedOverride ?? Math.max(totalAmt, cashTendered)).toFixed(2))
                : 0
            const changeDue = activeTender === 'CASH'
                ? Number(Math.max(0, cashHanded - totalAmt).toFixed(2))
                : isSplit
                    ? multiTenderSummary.changeDue
                    : 0

            const openDrawer =
                config.autoOpenDrawerOnCash &&
                (activeTender === 'CASH' || (isSplit && multiTenderSummary.requiresCashDrawerKick))

            const tenderLabel =
                activeTender === 'EBT_FOOD'
                    ? 'EBT CALFRESH RMP (0% TAX)'
                    : activeTender === 'GIFT_CARD'
                        ? `GIFT CARD ${giftCardMasked || '8627'}`
                        : activeTender === 'SPLIT_EBT_MIXED'
                            ? formatSplitTenderReceiptLabel(splitMode, activeSplitLegs, multiTenderSummary)
                            : activeTender === 'EBT_CASH'
                                ? 'EBT CASH (CALWORKS)'
                                : activeTender === 'CASH'
                                    ? (changeDue > 0 ? `EFECTIVO ($${cashHanded.toFixed(2)} / CAMBIO $${changeDue.toFixed(2)})` : 'EFECTIVO')
                                    : 'TARJETA / NFC'

            const authCode = activeTender === 'CASH' ? 'CASH-OK' : `A${Math.floor(10000 + Math.random() * 89999)}`
            const plateGroupsForSer = groupLinesByPlate(cart)
            const plateCount = plateGroupsForSer.length
            const sepCountByPlate = new Map(plateGroupsForSer.map(g => [g.plate, groupLinesBySeparator(g.lines).length]))
            const vehicleDesc = diningOption === 'DRIVE-THRU' ? [vehicleColor, vehicleType].filter(Boolean).join(' ') : ''
            const serializedItems = cart.map(c => ({
                id: c.id,
                guid: c.guid,
                name: c.name,
                qty: c.qty,
                unitPrice: c.unitPrice,
                station: c.prepStation,
                plate: c.plate || 1,
                separatorGroup: c.separatorGroup || 1,
                modifiers: kitchenModifierLabels(c, plateCount, diningOption, sepCountByPlate.get(c.plate || 1) || 1),
                done: false,
            }))

            const clientOrderId = `POS-${config.terminalId.toUpperCase()}-S${config.storeNumber}-${checkNum}-${Date.now()}`
            const splitSecSummary = isSplit
                ? activeSplitLegs.filter(l => l.method !== 'EBT_FOOD' && l.amount > 0).map(l => `${l.method}:${l.amount.toFixed(2)}`).join('+')
                : null
            const cleanLoyalty = loyaltyPhone.replace(/\D/g, '').length >= 10 ? loyaltyPhone.trim() : null
            const parsedEbtBal = ebtFoodBalanceText.trim() !== '' && Number.isFinite(Number(ebtFoodBalanceText)) ? Number(ebtFoodBalanceText) : null
            const sigRequired = activeTender === 'CARD' && requiresCardSignatureOrAutoPrint(totalAmt)

            const orderPayload = {
                clientOrderId,
                orderNumber: checkNum,
                storeNumber: config.storeNumber,
                diningOption: diningOption.replace(/[\s-]+/g, '_'),
                customerName: customerName.trim() || `ORDEN #${checkNum}`,
                items: serializedItems,
                subtotal: sub,
                taxRate: isEbtFood ? 0 : currentTaxRate,
                taxAmount: taxAmt,
                totalAmount: totalAmt,
                paymentMethod: activeTender === 'CARD' ? 'CARD_NFC' : activeTender,
                paymentCaptureMode: isOnline ? 'ONLINE_AUTH' : 'OFFLINE_SAF_LOCAL',
                stationCode: cart[0]?.prepStation || 'PARRILLA',
                createdOffline: !isOnline,
                powerSourceMode: 'AC_12V_TERMINAL',
                vehicleType: diningOption === 'DRIVE-THRU' ? (vehicleType || 'N/A') : 'N/A',
                vehicleColor: diningOption === 'DRIVE-THRU' ? (vehicleColor || 'N/A') : 'N/A',
                splitEbtAmount: ebtCovered,
                splitSecondaryAmount: isSplit ? multiTenderSummary.nonEbtPaid : 0,
                splitSecondaryMethod: splitSecSummary,
                discountAmount: baseCartMath.totalDiscount,
                discountReason: baseCartMath.discountReason,
                managerPinUsed: overrideApprover || (baseCartMath.tacoTuesdayAmount > 0 ? 'Sistema (Taco Tuesday)' : null),
                loyaltyPhone: cleanLoyalty,
                isRush,
            }

            const persistRes = await sendPosMutation('CREATE_ORDER', orderPayload)
            if (!persistRes.ok) return

            // In-Register Loyalty Points Enrollment (1 pt per $1 USD pre-tax; queued cleanly to outbox if offline)
            const pointsEarned = cleanLoyalty ? computeLoyaltyPointsEarned(sub) : 0
            if (cleanLoyalty && pointsEarned > 0) {
                void sendPosMutation('UPDATE_LOYALTY_OR_GIFTCARD', {
                    phone: cleanLoyalty,
                    customerName: customerName.trim() || 'Cliente Gavilan Rewards',
                    pointsDelta: pointsEarned,
                    giftcardDeltaUsd: 0,
                    orderTotalUsd: totalAmt,
                })
            }

            setRawOrders(prev => [{
                id: clientOrderId,
                client_order_id: clientOrderId,
                order_number: checkNum,
                store_number: config.storeNumber,
                business_date: currentBusinessDate,
                dining_option: orderPayload.diningOption,
                customer_name: orderPayload.customerName,
                items: serializedItems,
                subtotal: sub,
                tax_rate: orderPayload.taxRate,
                tax_amount: taxAmt,
                total_amount: totalAmt,
                discount_amount: baseCartMath.totalDiscount,
                discount_reason: orderPayload.discountReason,
                payment_method: orderPayload.paymentMethod,
                loyalty_phone: cleanLoyalty,
                tip_amount: effectiveTip,
                created_offline: !isOnline,
                created_at: new Date().toISOString(),
                is_voided: false,
            }, ...prev])

            const receiptData: EscPosReceiptPayload = {
                profile: 'TP200_80MM',
                terminalLabel: config.terminalLabel,
                storeName: activeStore?.name || `Sucursal ${config.storeNumber}`,
                storePhone: activeStore?.phone,
                orderNumber: checkNum,
                diningOption,
                customerName: customerName.trim() || undefined,
                vehicleLabel: vehicleDesc || undefined,
                lines: cart,
                rawSubtotal: baseCartMath.rawSubtotal,
                totalDiscount: baseCartMath.totalDiscount,
                discountLabel: baseCartMath.discountLabel,
                subtotal: sub,
                taxRatePct: isEbtFood ? 0 : currentTaxRate,
                taxAmount: taxAmt,
                tipAmount: effectiveTip > 0 ? effectiveTip : undefined,
                totalAmount: totalAmt,
                tenderLabel,
                cashChangeDue: changeDue > 0 ? changeDue : undefined,
                ebtFoodBalance: involvesEbt ? parsedEbtBal : null,
                giftCardMaskedNumber: giftCardMasked,
                loyaltyPhone: cleanLoyalty,
                loyaltyPointsEarned: pointsEarned,
                signatureRequired: sigRequired,
                signatureCaptured: cfdSignatureCaptured,
                isOfflineSaf: !isOnline && activeTender === 'CARD',
                authCode,
                openDrawer,
                headerText: config.receiptHeader,
                footerText: config.receiptFooter,
                isRush,
            }
            setLastReceiptPayload(receiptData)

            let printNote = ''
            const guestDeclinedPaper = cfdReceiptChoice === 'NONE' && !sigRequired
            const shouldAutoPrint = (config.autoPrintReceipt && !guestDeclinedPaper) || sigRequired
            if (shouldAutoPrint && config.printerTransport !== 'NONE') {
                const pr = await dispatchHardwarePrint({
                    config,
                    payload: receiptData,
                    authHeaders: getPosAuthHeaders(false),
                })
                if (!pr.ok) printNote = ` · ${pr.message}`
            } else if (guestDeclinedPaper && openDrawer && config.printerTransport !== 'NONE') {
                await dispatchHardwarePrint({
                    config,
                    payload: { ...receiptData, profile: 'DRAWER_ONLY', openDrawer: true },
                    authHeaders: getPosAuthHeaders(false),
                })
            }
            if (config.autoPrintBagLabel && config.printerTransport === 'TCP_9100' && config.labelPrinterIpPort) {
                await dispatchHardwarePrint({
                    config,
                    payload: { ...receiptData, profile: 'EPSON_L90_LABEL', openDrawer: false },
                    targetIpOverride: config.labelPrinterIpPort,
                    authHeaders: getPosAuthHeaders(false),
                })
            }

            // Broadcast THANK_YOU confirmation to Customer-Facing Display before returning to standby
            const thankYouSnapshot: CfdSnapshot = {
                storeNumber: config.storeNumber,
                storeName: activeStore?.name || `Sucursal ${config.storeNumber}`,
                terminalId: config.terminalId,
                terminalLabel: config.terminalLabel,
                orderNumber: checkNum,
                diningOption,
                stage: 'THANK_YOU',
                lines: [],
                rawSubtotal: baseCartMath.rawSubtotal,
                totalDiscount: baseCartMath.totalDiscount,
                discountLabel: null,
                subtotal: sub,
                taxRatePct: isEbtFood ? 0 : currentTaxRate,
                taxAmount: taxAmt,
                tipAmount: effectiveTip,
                totalAmount: totalAmt,
                isEbtEligible: ebtStoreEnabled,
                isEbtOrder: isEbtFood,
                ebtTaxSaved: 0,
                requiresSignature: false,
                signatureCaptured: cfdSignatureCaptured,
                loyaltyPhone: cleanLoyalty || '',
                loyaltyCustomerName: customerName,
                loyaltyPoints: pointsEarned,
                receiptChoice: cfdReceiptChoice,
                updatedAt: new Date(Date.now() + 200).toISOString(),
            }
            cfdThankYouUntilRef.current = Date.now() + 5000
            latestCfdSnapshotRef.current = thankYouSnapshot
            publishCfdSnapshot(thankYouSnapshot)
            void syncCfdSnapshotToBridge(thankYouSnapshot, getPosAuthHeaders(false))

            setOrderCounter(prev => prev + 1)
            setCart([])
            setSplitTenderLegs([])
            setCustomerName('')
            setVehicleColor('')
            setVehicleType('')
            setAppliedDiscount(null)
            setIsRush(false)
            setTipAmount(0)
            setCustomTipText('')
            setTipOverridePin('')
            setSafOverridePin('')
            setEbtFoodBalanceText('')
            setLoyaltyPhone('')
            setCfdSignatureCaptured(false)
            setCfdReceiptChoice(null)
            setPaymentSheetOpen(false)
            try {
                if (typeof BroadcastChannel !== 'undefined') {
                    const bc = new BroadcastChannel('gavilan_pos_lan_v1')
                    bc.postMessage({ type: 'NEW_POS_ORDER', orderNumber: checkNum })
                    bc.close()
                }
            } catch { /* ignore */ }

            setSaleConfirmation({
                orderNum: checkNum,
                total: totalAmt,
                tenderLabel,
                isCash: activeTender === 'CASH' || (isSplit && changeDue > 0),
                cashHanded,
                changeDue,
            })
            setTerminalNotice({
                tone: printNote ? 'warn' : 'ok',
                text: `${tt('order_saved_banner', {
                    num: checkNum,
                    total: `$${totalAmt.toFixed(2)}`,
                    tender: tenderLabel,
                })}${persistRes.queuedOffline ? ' [SAF OFFLINE]' : ''}${printNote}`,
            })
        } finally {
            setChargeBusy(false)
        }
    }, [
        cart, chargeBusy, selectedTender, multiTenderSummary, isEs, orderCounter, baseCartMath,
        currentTaxRate, cashTendered, config, splitMode, activeSplitLegs, diningOption,
        vehicleColor, vehicleType, customerName, isOnline, appliedDiscount, sendPosMutation,
        activeStore, tt, ebtEligibility, giftCardNumberInput, tipAmount, jobPerms, tipOverridePin,
        safLimitUsd, safOverridePin, loyaltyPhone, ebtFoodBalanceText, cfdSignatureCaptured,
        cfdReceiptChoice, ebtStoreEnabled, currentBusinessDate, isRush,
    ])

    const handleQuickTender = useCallback((method: QuickTenderMethod, cashReceived?: number) => {
        void executeCheckout(method, cashReceived)
    }, [executeCheckout])

    const broadcastKdsRefresh = useCallback((orderNum: number) => {
        try {
            if (typeof BroadcastChannel !== 'undefined') {
                const bc = new BroadcastChannel('gavilan_pos_lan_v1')
                bc.postMessage({ type: 'NEW_POS_ORDER', orderNumber: orderNum })
                bc.close()
            }
        } catch {
            // ignore
        }
    }, [])

    /** Drive-Thru Order-Taker 1-Tap Send to Kitchen & Window KDS (Pay at Window) */
    const handleSendDriveThruToWindow = useCallback(async () => {
        if (cart.length === 0 || chargeBusy) return
        setChargeBusy(true)
        try {
            const checkNum = orderCounter
            const sub = baseCartMath.subtotal
            const taxableFoodSub = Number(Math.max(0, baseCartMath.foodSubtotal - baseCartMath.totalDiscount).toFixed(2))
            const taxAmt = Number(((taxableFoodSub * currentTaxRate) / 100).toFixed(2))
            const totalAmt = Number((sub + taxAmt).toFixed(2))
            const plateGroupsForSer = groupLinesByPlate(cart)
            const plateCount = plateGroupsForSer.length
            const sepCountByPlate = new Map(plateGroupsForSer.map(g => [g.plate, groupLinesBySeparator(g.lines).length]))
            const vehicleDesc = [vehicleType, vehicleColor].filter(Boolean).join(' ')
            const serializedItems = cart.map(c => ({
                id: c.id,
                guid: c.guid,
                name: c.name,
                qty: c.qty,
                unitPrice: c.unitPrice,
                station: c.prepStation,
                plate: c.plate || 1,
                separatorGroup: c.separatorGroup || 1,
                modifiers: kitchenModifierLabels(c, plateCount, 'DRIVE-THRU', sepCountByPlate.get(c.plate || 1) || 1),
                done: false,
                ...(isRush ? { rush: true } : {}),
            }))
            const clientOrderId = `POS-DT-${config.terminalId.toUpperCase()}-S${config.storeNumber}-${checkNum}-${Date.now()}`
            const orderPayload = {
                clientOrderId,
                orderNumber: checkNum,
                storeNumber: config.storeNumber,
                diningOption: 'DRIVE_THRU',
                customerName: customerName.trim() || (vehicleDesc ? `DT ${vehicleDesc.toUpperCase()} #${checkNum}` : `DRIVE-THRU #${checkNum}`),
                items: serializedItems,
                subtotal: sub,
                taxRate: currentTaxRate,
                taxAmount: taxAmt,
                totalAmount: totalAmt,
                paymentMethod: 'PENDING_WINDOW',
                paymentCaptureMode: 'PENDING_WINDOW',
                kdsStatus: 'IN_PREP',
                driveThruStage: 'IN_CAR_QUEUE',
                driveThruLane: 1,
                stationCode: cart[0]?.prepStation || 'PARRILLA',
                createdOffline: !isOnline,
                powerSourceMode: 'AC_12V_TERMINAL',
                vehicleType: vehicleType || 'N/A',
                vehicleColor: vehicleColor || 'N/A',
                discountAmount: baseCartMath.totalDiscount,
                discountReason: baseCartMath.discountReason,
                managerPinUsed: appliedDiscount?.approverName || (baseCartMath.tacoTuesdayAmount > 0 ? 'Sistema (Taco Tuesday)' : null),
                isRush,
            }
            const persistRes = await sendPosMutation('CREATE_ORDER', orderPayload)
            if (!persistRes.ok) return
            setRawOrders(prev => [{
                id: clientOrderId,
                client_order_id: clientOrderId,
                order_number: checkNum,
                store_number: config.storeNumber,
                business_date: currentBusinessDate,
                dining_option: 'DRIVE_THRU',
                customer_name: orderPayload.customerName,
                items: serializedItems,
                subtotal: sub,
                tax_amount: taxAmt,
                total_amount: totalAmt,
                payment_method: 'PENDING_WINDOW',
                payment_capture_mode: 'PENDING_WINDOW',
                kds_status: 'IN_PREP',
                drive_thru_stage: 'IN_CAR_QUEUE',
                vehicle_type: orderPayload.vehicleType,
                vehicle_color: orderPayload.vehicleColor,
                is_voided: false,
            }, ...prev])
            setOrderCounter(prev => prev + 1)
            setCart([])
            setCustomerName('')
            setVehicleColor('')
            setVehicleType('')
            setAppliedDiscount(null)
            setIsRush(false)
            broadcastKdsRefresh(checkNum)
            setTerminalNotice({
                tone: 'ok',
                text: `${tt('dt_sent_banner', { num: checkNum })}${persistRes.queuedOffline ? ' [SAF OFFLINE]' : ''}`,
            })
        } finally {
            setChargeBusy(false)
        }
    }, [
        cart, chargeBusy, orderCounter, baseCartMath, currentTaxRate, vehicleType, vehicleColor,
        isRush, config, customerName, isOnline, appliedDiscount, sendPosMutation, currentBusinessDate,
        broadcastKdsRefresh, tt,
    ])

    /** Hold & Fire: saves order as HELD until cashier fires it to KDS */
    const handleHoldOrder = useCallback(async () => {
        if (cart.length === 0 || chargeBusy) return
        setChargeBusy(true)
        try {
            const checkNum = orderCounter
            const sub = baseCartMath.subtotal
            const taxableFoodSub = Number(Math.max(0, baseCartMath.foodSubtotal - baseCartMath.totalDiscount).toFixed(2))
            const taxAmt = Number(((taxableFoodSub * currentTaxRate) / 100).toFixed(2))
            const totalAmt = Number((sub + taxAmt).toFixed(2))
            const plateGroupsForSer = groupLinesByPlate(cart)
            const plateCount = plateGroupsForSer.length
            const sepCountByPlate = new Map(plateGroupsForSer.map(g => [g.plate, groupLinesBySeparator(g.lines).length]))
            const cleanLoyalty = loyaltyPhone.replace(/\D/g, '').length >= 10 ? loyaltyPhone.trim() : null
            const serializedItems = cart.map(c => ({
                id: c.id,
                guid: c.guid,
                name: c.name,
                qty: c.qty,
                unitPrice: c.unitPrice,
                station: c.prepStation,
                plate: c.plate || 1,
                separatorGroup: c.separatorGroup || 1,
                modifiers: kitchenModifierLabels(c, plateCount, diningOption, sepCountByPlate.get(c.plate || 1) || 1),
                done: false,
                ...(isRush ? { rush: true } : {}),
            }))
            const clientOrderId = `POS-HOLD-${config.terminalId.toUpperCase()}-S${config.storeNumber}-${checkNum}-${Date.now()}`
            const orderPayload = {
                clientOrderId,
                orderNumber: checkNum,
                storeNumber: config.storeNumber,
                diningOption: diningOption.replace(/[\s-]+/g, '_'),
                customerName: customerName.trim() || `ORDEN #${checkNum}`,
                items: serializedItems,
                subtotal: sub,
                taxRate: currentTaxRate,
                taxAmount: taxAmt,
                totalAmount: totalAmt,
                paymentMethod: 'PENDING_WINDOW',
                paymentCaptureMode: 'PENDING_WINDOW',
                kdsStatus: 'HELD',
                isHeld: true,
                isRush,
                discountAmount: baseCartMath.totalDiscount,
                discountReason: baseCartMath.discountReason,
                managerPinUsed: appliedDiscount?.approverName || (baseCartMath.tacoTuesdayAmount > 0 ? 'Sistema (Taco Tuesday)' : null),
                loyaltyPhone: cleanLoyalty,
                stationCode: cart[0]?.prepStation || 'PARRILLA',
                createdOffline: !isOnline,
                powerSourceMode: 'AC_12V_TERMINAL',
                vehicleType: diningOption === 'DRIVE-THRU' ? (vehicleType || 'N/A') : 'N/A',
                vehicleColor: diningOption === 'DRIVE-THRU' ? (vehicleColor || 'N/A') : 'N/A',
            }
            const persistRes = await sendPosMutation('CREATE_ORDER', orderPayload)
            if (!persistRes.ok) return
            setRawOrders(prev => [{
                id: clientOrderId,
                client_order_id: clientOrderId,
                order_number: checkNum,
                store_number: config.storeNumber,
                business_date: currentBusinessDate,
                dining_option: orderPayload.diningOption,
                customer_name: orderPayload.customerName,
                items: serializedItems,
                subtotal: sub,
                tax_amount: taxAmt,
                total_amount: totalAmt,
                discount_amount: baseCartMath.totalDiscount,
                discount_reason: orderPayload.discountReason,
                loyalty_phone: cleanLoyalty,
                kds_status: 'HELD',
                is_voided: false,
            }, ...prev])
            setOrderCounter(prev => prev + 1)
            setCart([])
            setCustomerName('')
            setVehicleColor('')
            setVehicleType('')
            setAppliedDiscount(null)
            setLoyaltyPhone('')
            setIsRush(false)
            setTerminalNotice({
                tone: 'ok',
                text: `${tt('order_held_banner', { num: checkNum })}${persistRes.queuedOffline ? ' [SAF OFFLINE]' : ''}`,
            })
        } finally {
            setChargeBusy(false)
        }
    }, [
        cart, chargeBusy, orderCounter, baseCartMath, currentTaxRate, diningOption, isRush,
        config, customerName, isOnline, vehicleType, vehicleColor, appliedDiscount, loyaltyPhone,
        sendPosMutation, currentBusinessDate, tt,
    ])

    /** Toast SEND action for To-Go / For-Here: fires order immediately to Kitchen Display (KDS) */
    const handleSendOrderToKitchen = useCallback(async () => {
        if (cart.length === 0 || chargeBusy) return
        setChargeBusy(true)
        try {
            const checkNum = orderCounter
            const sub = baseCartMath.subtotal
            const taxableFoodSub = Number(Math.max(0, baseCartMath.foodSubtotal - baseCartMath.totalDiscount).toFixed(2))
            const taxAmt = Number(((taxableFoodSub * currentTaxRate) / 100).toFixed(2))
            const totalAmt = Number((sub + taxAmt).toFixed(2))
            const plateGroupsForSer = groupLinesByPlate(cart)
            const plateCount = plateGroupsForSer.length
            const sepCountByPlate = new Map(plateGroupsForSer.map(g => [g.plate, groupLinesBySeparator(g.lines).length]))
            const cleanLoyalty = loyaltyPhone.replace(/\D/g, '').length >= 10 ? loyaltyPhone.trim() : null
            const serializedItems = cart.map(c => ({
                id: c.id,
                guid: c.guid,
                name: c.name,
                qty: c.qty,
                unitPrice: c.unitPrice,
                station: c.prepStation,
                plate: c.plate || 1,
                separatorGroup: c.separatorGroup || 1,
                modifiers: kitchenModifierLabels(c, plateCount, diningOption, sepCountByPlate.get(c.plate || 1) || 1),
                done: false,
                ...(isRush ? { rush: true } : {}),
            }))
            const clientOrderId = `POS-SEND-${config.terminalId.toUpperCase()}-S${config.storeNumber}-${checkNum}-${Date.now()}`
            const orderPayload = {
                clientOrderId,
                orderNumber: checkNum,
                storeNumber: config.storeNumber,
                diningOption: diningOption.replace(/[\s-]+/g, '_'),
                customerName: customerName.trim() || `ORDEN #${checkNum}`,
                items: serializedItems,
                subtotal: sub,
                taxRate: currentTaxRate,
                taxAmount: taxAmt,
                totalAmount: totalAmt,
                paymentMethod: 'PENDING_WINDOW',
                paymentCaptureMode: 'PENDING_WINDOW',
                kdsStatus: 'IN_PREP',
                isHeld: false,
                isRush,
                discountAmount: baseCartMath.totalDiscount,
                discountReason: baseCartMath.discountReason,
                managerPinUsed: appliedDiscount?.approverName || (baseCartMath.tacoTuesdayAmount > 0 ? 'Sistema (Taco Tuesday)' : null),
                loyaltyPhone: cleanLoyalty,
                stationCode: cart[0]?.prepStation || 'PARRILLA',
                createdOffline: !isOnline,
                powerSourceMode: 'AC_12V_TERMINAL',
                vehicleType: 'N/A',
                vehicleColor: 'N/A',
            }
            const persistRes = await sendPosMutation('CREATE_ORDER', orderPayload)
            if (!persistRes.ok) return
            setRawOrders(prev => [{
                id: clientOrderId,
                client_order_id: clientOrderId,
                order_number: checkNum,
                store_number: config.storeNumber,
                business_date: currentBusinessDate,
                dining_option: orderPayload.diningOption,
                customer_name: orderPayload.customerName,
                items: serializedItems,
                subtotal: sub,
                tax_amount: taxAmt,
                total_amount: totalAmt,
                discount_amount: baseCartMath.totalDiscount,
                discount_reason: orderPayload.discountReason,
                loyalty_phone: cleanLoyalty,
                kds_status: 'IN_PREP',
                is_voided: false,
            }, ...prev])
            broadcastKdsRefresh(checkNum)
            setOrderCounter(prev => prev + 1)
            setCart([])
            setCustomerName('')
            setAppliedDiscount(null)
            setLoyaltyPhone('')
            setIsRush(false)
            setTerminalNotice({
                tone: 'ok',
                text: `${tt('order_sent_kitchen_banner', { num: checkNum })}${persistRes.queuedOffline ? ' [SAF OFFLINE]' : ''}`,
            })
        } finally {
            setChargeBusy(false)
        }
    }, [
        cart, chargeBusy, orderCounter, baseCartMath, currentTaxRate, diningOption, isRush,
        config, customerName, isOnline, appliedDiscount, loyaltyPhone,
        sendPosMutation, currentBusinessDate, broadcastKdsRefresh, tt,
    ])

    const activeBusinessDate = currentBusinessDate || getCaliforniaBusinessDate()

    const todayTimeclockEntries = useMemo(
        () =>
            (timeclockEntries as TimeclockEntryRecord[]).filter(
                e =>
                    (!e.business_date || e.business_date === activeBusinessDate) &&
                    (!e.store_number || Number(e.store_number) === config.storeNumber)
            ),
        [timeclockEntries, activeBusinessDate, config.storeNumber]
    )

    const todayStaffSummaries = useMemo(
        () => groupTimeclockEntriesByEmployee(todayTimeclockEntries, timeclockTickMs),
        [todayTimeclockEntries, timeclockTickMs]
    )

    const timeclockBadgeStats = useMemo(() => {
        const activeCount = todayStaffSummaries.filter(
            s => s.status === 'CLOCKED_IN' || s.status === 'ON_BREAK_10' || s.status === 'ON_LUNCH_30'
        ).length
        const breakAlertCount = todayStaffSummaries.filter(s =>
            s.anomalies.some(a =>
                a === 'APPROACHING_5TH_HR' ||
                a === 'MEAL_PENALTY_5TH_HR' ||
                a === 'SECOND_MEAL_DUE_10H' ||
                a === 'SHORT_LUNCH_UNDER_30M'
            )
        ).length
        return { activeCount, breakAlertCount }
    }, [todayStaffSummaries])

    const activeBreakBannerSummary = useMemo(() => {
        const cashierKey = normalizeEmployeeNameKey(activeCashierName)
        if (cashierKey) {
            const match = todayStaffSummaries.find(s => normalizeEmployeeNameKey(s.employeeName) === cashierKey)
            if (match && (match.status === 'ON_BREAK_10' || match.status === 'ON_LUNCH_30' || match.breakEval.requiresAction)) {
                return match
            }
        }
        return (
            todayStaffSummaries.find(
                s =>
                    s.status === 'ON_LUNCH_30' ||
                    s.status === 'ON_BREAK_10' ||
                    (s.status === 'CLOCKED_IN' && s.breakEval.requiresAction)
            ) || null
        )
    }, [todayStaffSummaries, activeCashierName])

    const heldOrders = useMemo(
        () =>
            rawOrders.filter(
                o =>
                    Number(o.store_number || 14) === config.storeNumber &&
                    (o.kds_status === 'HELD' || o.kds_status === 'SCHEDULED_HOLD') &&
                    !o.is_voided
            ),
        [rawOrders, config.storeNumber]
    )

    const handleFireHeldOrder = useCallback(async (order: any) => {
        const key = String(order.id || order.client_order_id || '')
        if (!key || firingOrderId) return
        setFiringOrderId(key)
        try {
            await sendPosMutation('FIRE_HELD_ORDER', {
                orderId: order.id || order.client_order_id,
                clientOrderId: order.client_order_id,
                orderNumber: order.order_number,
            })
            setRawOrders(prev =>
                prev.map(o =>
                    (o.id === order.id || o.client_order_id === order.client_order_id)
                        ? { ...o, kds_status: 'IN_PREP' }
                        : o
                )
            )
            broadcastKdsRefresh(Number(order.order_number || 0))
            setTerminalNotice({ tone: 'ok', text: tt('order_fired_banner', { num: Number(order.order_number || 0) }) })
        } finally {
            setFiringOrderId(null)
        }
    }, [firingOrderId, sendPosMutation, broadcastKdsRefresh, tt])

    const handleVoidLastOrder = useCallback(async (approverName: string, isWaste: boolean) => {
        const target = rawOrders.find(o => !o.is_voided)
        if (!target) return
        await sendPosMutation('VOID_OR_COMP_ORDER', {
            orderId: target.id || target.client_order_id,
            clientOrderId: target.client_order_id,
            orderNumber: target.order_number,
            isVoided: true,
            voidReason: isWaste
                ? `Anulacion Post-Cocina Merma (${config.terminalLabel} · Autorizo: ${approverName})`
                : `Anulacion Pre-Cocina (${config.terminalLabel} · Autorizo: ${approverName})`,
            isWaste,
            managerPinUsed: approverName,
        })
        setRawOrders(prev => prev.map(o =>
            (o.id === target.id || o.client_order_id === target.client_order_id)
                ? { ...o, is_voided: true }
                : o
        ))
        setTerminalNotice({
            tone: 'ok',
            text: isEs
                ? `Orden #${target.order_number} anulada (Autorizo: ${approverName}).`
                : `Order #${target.order_number} voided (Approved by: ${approverName}).`,
        })
    }, [rawOrders, sendPosMutation, config.terminalLabel, isEs])

    // ------------------------------------------------------------------ hardware actions (reprint, drawer, tests, scan)
    const runHardwareTest = async (profile: 'TP200_80MM' | 'EPSON_L90_LABEL' | 'DRAWER_ONLY', useLastOrder = false) => {
        setHwTestBusy(true)
        setHwTestResult(null)
        try {
            const payload: EscPosReceiptPayload = useLastOrder && lastReceiptPayload
                ? { ...lastReceiptPayload, profile, openDrawer: profile === 'DRAWER_ONLY' }
                : {
                    profile,
                    terminalLabel: config.terminalLabel,
                    storeName: activeStore?.name || `Sucursal ${config.storeNumber}`,
                    storePhone: activeStore?.phone,
                    orderNumber: orderCounter,
                    diningOption,
                    customerName: 'PRUEBA HARDWARE CAJA 1',
                    lines: cart.length > 0 ? cart : [
                        {
                            id: 'test-1',
                            guid: 'test-asada',
                            name: 'Taco Asada',
                            family: 'tacos',
                            unitPrice: 3.49,
                            qty: 2,
                            prepStation: 'PARRILLA',
                            plate: 1,
                            modifiers: [{ name: 'Con cebolla', price: 0, kind: 'CHIP', groupKey: 'chips', isAlert: false }],
                        },
                        {
                            id: 'test-2',
                            guid: 'test-horchata',
                            name: 'Large Horchata',
                            family: 'bebidas',
                            unitPrice: 4.09,
                            qty: 1,
                            prepStation: 'BEBIDAS',
                            plate: 1,
                            modifiers: [],
                        },
                    ],
                    rawSubtotal: 11.07,
                    totalDiscount: 0,
                    subtotal: 11.07,
                    taxRatePct: currentTaxRate,
                    taxAmount: Number(((11.07 * currentTaxRate) / 100).toFixed(2)),
                    totalAmount: Number((11.07 + (11.07 * currentTaxRate) / 100).toFixed(2)),
                    tenderLabel: 'PRUEBA FISICA TERMINAL',
                    openDrawer: profile === 'DRAWER_ONLY' || profile === 'TP200_80MM',
                    headerText: config.receiptHeader,
                    footerText: config.receiptFooter,
                }
            const res = await dispatchHardwarePrint({
                config,
                payload,
                authHeaders: getPosAuthHeaders(false),
            })
            setHwTestResult({ ok: res.ok, text: `[${res.transportUsed}] ${res.message}` })
            setTerminalNotice({ tone: res.ok ? 'ok' : 'warn', text: res.message })
        } finally {
            setHwTestBusy(false)
        }
    }

    const handleScanLan = async () => {
        setScanningLan(true)
        setLastScanText('')
        try {
            const res = await dispatchLanPrinterScan({ authHeaders: getPosAuthHeaders(false) })
            setDiscoveredPrinters(res.printers)
            if (res.printers.length > 0) {
                setLastScanText(`${tt('printers_found', { count: res.printers.length })} (${res.scannedSubnet})`)
            } else {
                setLastScanText(res.message || `${tt('no_printers_found')} (${res.scannedSubnet || 'LAN'})`)
            }
        } finally {
            setScanningLan(false)
        }
    }

    const updateConfig = (patch: Partial<TerminalConfig>) => {
        setConfig(prev => {
            const next = { ...prev, ...patch }
            saveTerminalConfig(next)
            return next
        })
    }

    // Settings button with optional Manager PIN gate
    const handleOpenSettingsClick = () => {
        if (config.kioskPinLocked) {
            setPinDraft('')
            setPinError('')
            setPinGateOpen(true)
        } else {
            setNativeInfo(readNativeAndroidDeviceInfo())
            setGuardianStatus(readNativeGuardianStatus())
            setSettingsOpen(true)
        }
    }

    const submitSettingsPin = async () => {
        if (pinDraft.length < 4 || pinBusy) return
        setPinBusy(true)
        setPinError('')
        try {
            const res = await fetch('/api/gavilan-pos/manager-approval', {
                method: 'POST',
                credentials: 'include',
                headers: getPosAuthHeaders(true),
                signal: AbortSignal.timeout(12_000),
                body: JSON.stringify({
                    action: 'VERIFY',
                    pin: pinDraft,
                    approvalType: 'TERMINAL_UNLOCK',
                    storeNumber: config.storeNumber,
                }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) {
                setPinError(data?.error || 'PIN incorrecto.')
                setPinDraft('')
                return
            }
            setPinGateOpen(false)
            setPinDraft('')
            setNativeInfo(readNativeAndroidDeviceInfo())
            setGuardianStatus(readNativeGuardianStatus())
            setSettingsOpen(true)
        } catch {
            setPinError(isEs ? 'Error de red verificando PIN.' : 'Network error verifying PIN.')
        } finally {
            setPinBusy(false)
        }
    }

    const toggleBrowserFullscreen = async () => {
        try {
            if (!document.fullscreenElement) {
                await document.documentElement.requestFullscreen?.()
            } else {
                await document.exitFullscreen?.()
            }
        } catch { /* ignore */ }
    }

    const handleLookupReprint = useCallback(async (order: LookupOrderRecord) => {
        const lines: RegisterCartLine[] = (order.items || []).map((it, idx) => ({
            id: String(it.id || `reprint-${idx}`),
            guid: String(it.guid || `reprint-${idx}`),
            name: String(it.name || 'Item'),
            unitPrice: Number(it.unitPrice || 0),
            qty: Math.max(1, Number(it.qty || 1)),
            prepStation: (it.station as any) || 'PARRILLA',
            plate: Number(it.plate || 1),
            separatorGroup: Number((it as any).separatorGroup || 1),
            modifiers: Array.isArray(it.modifiers)
                ? it.modifiers.map((m: any) => ({ name: typeof m === 'string' ? m : String(m?.name || ''), price: 0 }))
                : [],
        }))
        const diningRaw = String(order.dining_option || 'TO_GO').toUpperCase()
        const diningMode: DiningMode = diningRaw === 'FOR_HERE' ? 'FOR HERE' : diningRaw === 'DRIVE_THRU' ? 'DRIVE-THRU' : 'TO GO'
        const payload: EscPosReceiptPayload = {
            profile: 'TP200_80MM',
            terminalLabel: config.terminalLabel,
            storeName: activeStore?.name || `Sucursal ${config.storeNumber}`,
            storePhone: activeStore?.phone,
            orderNumber: order.order_number,
            diningOption: diningMode,
            customerName: order.customer_name || undefined,
            lines,
            rawSubtotal: Number(order.subtotal || 0) + Number(order.discount_amount || 0),
            totalDiscount: Number(order.discount_amount || 0),
            discountLabel: order.discount_reason || null,
            subtotal: Number(order.subtotal || 0),
            taxRatePct: Number(order.tax_rate || currentTaxRate),
            taxAmount: Number(order.tax_amount || 0),
            totalAmount: Number(order.total_amount || 0),
            tenderLabel: `${order.payment_method || 'PAID'} (REIMPRESION)`,
            loyaltyPhone: order.loyalty_phone || null,
            openDrawer: false,
            headerText: config.receiptHeader,
            footerText: config.receiptFooter,
        }
        const pr = await dispatchHardwarePrint({ config, payload, authHeaders: getPosAuthHeaders(false) })
        setTerminalNotice({ tone: pr.ok ? 'ok' : 'warn', text: pr.message })
    }, [config, activeStore, currentTaxRate])

    const handleLookupVoid = useCallback(async (
        order: LookupOrderRecord,
        params: { reason: string; isWaste: boolean; approverName: string; managerPin?: string }
    ): Promise<boolean> => {
        const res = await sendPosMutation('VOID_OR_COMP_ORDER', {
            orderId: order.id || order.client_order_id,
            clientOrderId: order.client_order_id,
            orderNumber: order.order_number,
            isVoided: true,
            voidReason: params.reason,
            isWaste: params.isWaste,
            managerPinUsed: params.approverName,
            ...(params.managerPin ? { managerPin: params.managerPin } : {}),
        })
        if (!res.ok) return false
        setRawOrders(prev => prev.map(o =>
            (o.id === order.id || o.client_order_id === order.client_order_id)
                ? { ...o, is_voided: true, void_reason: params.reason, is_waste: params.isWaste }
                : o
        ))
        return true
    }, [sendPosMutation])

    const handleLookupRefund = useCallback(async (
        order: LookupOrderRecord,
        params: { reason: string; refundMethod: 'CASH' | 'CARD'; amount: number; approverName: string; managerPin?: string }
    ): Promise<boolean> => {
        const res = await sendPosMutation('REFUND_ORDER', {
            orderId: order.id || order.client_order_id,
            clientOrderId: order.client_order_id,
            orderNumber: order.order_number,
            refundReason: params.reason,
            refundMethod: params.refundMethod,
            refundAmount: params.amount,
            storeNumber: config.storeNumber,
            terminalId: config.terminalId,
            managerPinUsed: params.approverName,
            ...(params.managerPin ? { managerPin: params.managerPin } : {}),
        })
        if (!res.ok) return false
        const isFullNonCashRefund =
            params.refundMethod !== 'CASH' && params.amount >= Number(order.total_amount || 0) - 0.005
        setRawOrders(prev => prev.map(o =>
            (o.id === order.id || o.client_order_id === order.client_order_id)
                ? { ...o, is_voided: isFullNonCashRefund, void_reason: `REFUND (${params.refundMethod} $${params.amount.toFixed(2)}): ${params.reason}` }
                : o
        ))
        if (params.refundMethod === 'CASH') {
            setCashEvents(prev => [{
                id: `refund-${Date.now()}`,
                store_number: config.storeNumber,
                business_date: currentBusinessDate || undefined,
                event_type: 'CASH_REFUND',
                amount: params.amount,
                reason: `Refund #${order.order_number}`,
                performed_by: params.approverName,
                created_at: new Date().toISOString(),
            }, ...prev])
        }
        return true
    }, [sendPosMutation, config.storeNumber, config.terminalId, currentBusinessDate])

    const handleSaveZReportCloseout = useCallback(async (params: {
        expectedCash: number
        countedCash: number
        closedBy: string
    }): Promise<{ ok: boolean; error?: string }> => {
        const res = await sendPosMutation('CREATE_CLOSEOUT', {
            storeNumber: config.storeNumber,
            expectedCash: params.expectedCash,
            countedCash: params.countedCash,
            closedBy: params.closedBy,
            createdOffline: !isOnline,
        })
        return { ok: res.ok, error: res.error || undefined }
    }, [sendPosMutation, config.storeNumber, isOnline])

    const handleAddGiftCardToCart = () => {
        setGiftCardError('')
        const numRes = validateGiftCardNumber(giftCardNumberInput)
        if (!numRes.valid) {
            setGiftCardError(isEs ? 'La Gift Card debe tener 16 dígitos iniciando con 8627.' : 'Gift Card must be 16 digits starting with 8627.')
            return
        }
        const amtRes = validateGiftCardLoadAmount(Number(giftCardLoadAmount))
        if (!amtRes.valid) {
            setGiftCardError(isEs ? `Monto permitido: $${GIFT_CARD_MIN_USD.toFixed(2)} a $${GIFT_CARD_MAX_USD.toFixed(2)} USD.` : `Allowed amount: $${GIFT_CARD_MIN_USD.toFixed(2)} to $${GIFT_CARD_MAX_USD.toFixed(2)} USD.`)
            return
        }
        setCart(prev => [
            ...prev,
            {
                id: `gc-${Date.now()}`,
                guid: `giftcard-${numRes.digits.slice(-4)}`,
                name: `Gift Card ${numRes.masked}`,
                unitPrice: amtRes.amount,
                qty: 1,
                prepStation: 'NONE',
                modifiers: [{ name: 'NO DISCOUNT · $5-$250', price: 0, kind: 'NOTE', groupKey: 'giftcard' }],
                plate: 1,
            },
        ])
        setGiftCardModalOpen(false)
        setTerminalNotice({ tone: 'ok', text: isEs ? `Gift Card ${numRes.masked} ($${amtRes.amount.toFixed(2)}) agregada (0% descuento aplicado).` : `Gift Card ${numRes.masked} ($${amtRes.amount.toFixed(2)}) added (discount excluded).` })
    }

    const handleRequestJobChange = (nextJob: PosJobCode) => {
        if (nextJob === 'CASHIER' || nextJob === 'COOK' || nextJob === clockedInJob) {
            setClockedInJob(nextJob)
            return
        }
        setRbacPinInput('')
        setRbacPinError('')
        setRbacPinGate({ kind: 'JOB', targetJob: nextJob })
    }

    const handleConfirmRbacPinGate = async () => {
        if (!rbacPinGate || rbacPinBusy) return
        const cleanPin = rbacPinInput.trim()
        if (!/^\d{4,8}$/.test(cleanPin)) {
            setRbacPinError(isEs ? 'Ingresa un PIN gerencial de 4 a 8 dígitos.' : 'Enter a 4–8 digit manager PIN.')
            return
        }
        setRbacPinBusy(true)
        setRbacPinError('')
        try {
            const res = await fetch('/api/gavilan-pos/manager-approval', {
                method: 'POST',
                credentials: 'include',
                headers: getPosAuthHeaders(true),
                signal: AbortSignal.timeout(10_000),
                body: JSON.stringify({
                    action: 'VERIFY',
                    pin: cleanPin,
                    approvalType: rbacPinGate.kind === 'Z_REPORT' ? 'Z_REPORT' : 'TERMINAL_UNLOCK',
                    storeNumber: config.storeNumber,
                    note: rbacPinGate.kind === 'JOB' ? `Elevate POS job to ${rbacPinGate.targetJob}` : 'Open 16-Section Z-Report',
                }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) {
                setRbacPinError(data?.error || (isEs ? 'PIN de gerente incorrecto.' : 'Invalid manager PIN.'))
                return
            }
            if (rbacPinGate.kind === 'JOB') {
                setClockedInJob(rbacPinGate.targetJob)
                setTerminalNotice({
                    tone: 'ok',
                    text: isEs
                        ? `RBAC actualizado a ${rbacPinGate.targetJob} (Autorizado por ${data.approverName})`
                        : `RBAC updated to ${rbacPinGate.targetJob} (Approved by ${data.approverName})`,
                })
            } else {
                setZReportModalOpen(true)
            }
            setRbacPinGate(null)
            setRbacPinInput('')
        } catch (err: any) {
            setRbacPinError(err?.message || (isEs ? 'Error verificando PIN.' : 'Error verifying PIN.'))
        } finally {
            setRbacPinBusy(false)
        }
    }

    const nativeBridge = getNativeAndroidBridge()

    return (
        <div className="fixed inset-0 z-40 bg-slate-100 text-slate-900 flex flex-col overflow-hidden select-none touch-manipulation [-webkit-tap-highlight-color:transparent]">
            {/* ===== CALM, MINIMAL TERMINAL HEADER BAR (56px — ZERO CLUTTER, ZERO RAINBOW, CLEAR OF TOP BEZEL) ===== */}
            <header className="relative h-14 shrink-0 bg-white border-b border-slate-200 px-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                    <span className="h-9 w-9 rounded-lg bg-white border border-slate-200 flex items-center justify-center shrink-0 overflow-hidden p-0.5">
                        <img
                            src="/logo-icon.png"
                            alt="Tacos Gavilan"
                            width={32}
                            height={32}
                            className="h-8 w-8 object-contain"
                            draggable={false}
                        />
                    </span>
                    <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-800 text-[12px] font-bold tracking-wide shrink-0">
                        {config.terminalLabel}
                    </span>
                    <span className="text-[14px] font-bold text-slate-900 whitespace-nowrap truncate">
                        {activeStore ? formatStoreDisplayName(activeStore.name) : `Sucursal ${config.storeNumber}`}
                    </span>
                    {activeCashierName && (
                        <span className="hidden lg:inline-flex items-center px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200 text-slate-700 text-[11.5px] font-semibold truncate max-w-[160px]">
                            {activeCashierName}
                        </span>
                    )}
                    {!isOnline ? (
                        <span className="h-7 px-2.5 rounded-md border border-amber-400 bg-amber-100 text-amber-950 text-[11.5px] font-extrabold flex items-center gap-1.5 shrink-0">
                            <WifiOff size={12} className="text-amber-800 shrink-0" />
                            <span>
                                {offlineOutbox.length > 0
                                    ? tt('offline_queued_badge', { count: offlineOutbox.length })
                                    : tt('offline_mode_badge')}
                            </span>
                        </span>
                    ) : offlineOutbox.length > 0 ? (
                        <button
                            type="button"
                            onClick={() => void flushOfflineOutbox()}
                            disabled={syncingOutbox}
                            className="h-7 px-2.5 rounded-md border border-amber-400 bg-amber-50 hover:bg-amber-100 text-amber-950 text-[11.5px] font-extrabold flex items-center gap-1.5 cursor-pointer shrink-0 transition"
                        >
                            <RefreshCw size={12} className={syncingOutbox ? 'animate-spin' : ''} />
                            <span>{syncingOutbox ? tt('syncing') : tt('sync_pending_badge', { count: offlineOutbox.length })}</span>
                        </button>
                    ) : (
                        <span
                            title={tt('status_online')}
                            className="h-2.5 w-2.5 rounded-full shrink-0 bg-emerald-500"
                        />
                    )}
                </div>

                {/* Right Calm Cashier Controls (max 5 clean buttons — all Manager/Shift tools inside Menú) */}
                <div className="flex items-center gap-1.5 shrink-0">
                    {heldOrders.length > 0 && (
                        <button
                            type="button"
                            onClick={() => setHeldModalOpen(true)}
                            className="h-10 px-3 rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-900 text-[12px] font-bold flex items-center gap-1.5 cursor-pointer shrink-0"
                        >
                            <PauseCircle size={14} className="text-slate-600" />
                            <span>{tt('held_orders_btn', { count: heldOrders.length })}</span>
                        </button>
                    )}

                    <button
                        type="button"
                        onClick={() => setLookupModalOpen(true)}
                        className="h-10 px-3 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
                    >
                        <Receipt size={14} className="text-slate-500" />
                        <span className="hidden md:inline">{tt('lookup_btn')}</span>
                    </button>

                    <button
                        type="button"
                        onClick={() => {
                            setTimeClockInitialMode('TIMECLOCK')
                            setTimeClockModalOpen(true)
                        }}
                        className={`h-10 px-3 rounded-lg border text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer transition shrink-0 ${
                            timeclockBadgeStats.breakAlertCount > 0
                                ? 'border-red-300 bg-red-50 text-red-900 font-bold'
                                : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                        }`}
                    >
                        <Clock size={14} className={timeclockBadgeStats.breakAlertCount > 0 ? 'text-red-600' : 'text-slate-500'} />
                        <span className="hidden sm:inline">{tt('timeclock_btn')}</span>
                        <span className={`px-1.5 py-0.2 rounded-full text-[11px] font-bold tabular-nums ${
                            timeclockBadgeStats.breakAlertCount > 0
                                ? 'bg-red-600 text-white'
                                : 'bg-slate-100 text-slate-700'
                        }`}>
                            {timeclockBadgeStats.activeCount}
                        </span>
                    </button>

                    <button
                        type="button"
                        onClick={() => {
                            setActiveCashierName('')
                            setClockedInJob('CASHIER')
                            setLockReason('MANUAL')
                            setTimeClockInitialMode('PASSCODE_LOCK')
                            setTimeClockModalOpen(true)
                        }}
                        className="h-10 px-3 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
                    >
                        <Lock size={14} className="text-slate-500" />
                        <span className="hidden md:inline">{tt('lock_pin_btn')}</span>
                    </button>

                    <button
                        type="button"
                        onClick={() => setLanguage(isEs ? 'en' : 'es')}
                        title={isEs ? 'Cambiar idioma a English' : 'Switch language to Español'}
                        className="h-10 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-[12px] font-bold flex items-center gap-1.5 cursor-pointer shrink-0 transition"
                    >
                        <Globe size={14} className="text-red-600 shrink-0" />
                        <span>{isEs ? 'EN' : 'ES'}</span>
                    </button>

                    <button
                        type="button"
                        aria-expanded={topMenuOpen}
                        onClick={() => setTopMenuOpen(o => !o)}
                        className={`h-10 px-3 rounded-lg border text-[12px] font-bold flex items-center gap-1.5 cursor-pointer shrink-0 transition ${
                            topMenuOpen
                                ? 'bg-slate-900 border-slate-900 text-white'
                                : 'border-slate-300 bg-white hover:bg-slate-50 text-slate-800'
                        }`}
                    >
                        {topMenuOpen ? <X size={15} /> : <Menu size={15} />}
                        <span>{isEs ? 'Menú' : 'Menu'}</span>
                    </button>
                </div>
            </header>

            {/* Clean Slide-Down Manager & Hardware Tools Popover (keeps header bar calm & uncluttered) */}
            {topMenuOpen && (
                <div className="fixed inset-0 z-[75]" onClick={() => setTopMenuOpen(false)}>
                    <div
                        className="absolute top-14 right-3 w-80 bg-white rounded-2xl border border-slate-200 shadow-2xl p-3 space-y-2"
                        onClick={e => e.stopPropagation()}
                    >
                        <div className="flex items-center justify-between px-1 pb-1.5 border-b border-slate-100">
                            <span className="text-[11.5px] font-bold uppercase tracking-wide text-slate-500">
                                {isEs ? 'Caja y Herramientas de Gerente' : 'Register & Manager Tools'}
                            </span>
                            <span className="text-[11px] font-medium text-slate-400 tabular-nums">Tax {currentTaxRate}%</span>
                        </div>

                        <div className="grid grid-cols-2 gap-1.5">
                            <button
                                type="button"
                                onClick={() => { setTopMenuOpen(false); setShiftModalOpen(true) }}
                                className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12.5px] font-semibold flex items-center gap-2 cursor-pointer"
                            >
                                <Banknote size={15} className="text-slate-500 shrink-0" />
                                <span className="truncate">{tt('shift_cash_btn')}</span>
                            </button>

                            <button
                                type="button"
                                onClick={() => {
                                    setTopMenuOpen(false)
                                    if (jobPerms.canOpenZReport) {
                                        setZReportModalOpen(true)
                                    } else {
                                        setRbacPinInput('')
                                        setRbacPinError('')
                                        setRbacPinGate({ kind: 'Z_REPORT' })
                                    }
                                }}
                                className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12.5px] font-semibold flex items-center gap-2 cursor-pointer"
                            >
                                <ClipboardCheck size={15} className="text-slate-500 shrink-0" />
                                <span className="truncate">{tt('zreport_btn')}</span>
                            </button>

                            <button
                                type="button"
                                onClick={() => { setTopMenuOpen(false); setStock86Open(true) }}
                                className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12.5px] font-semibold flex items-center gap-2 cursor-pointer"
                            >
                                <Ban size={15} className="text-slate-500 shrink-0" />
                                <span className="truncate">{tt('stock_86_header_btn')}</span>
                            </button>

                            <button
                                type="button"
                                disabled={hwTestBusy || (jobPerms.canNoSaleWithoutPin && config.printerTransport === 'NONE')}
                                onClick={() => {
                                    setTopMenuOpen(false)
                                    if (!jobPerms.canNoSaleWithoutPin) {
                                        setShiftModalOpen(true)
                                        setTerminalNotice({
                                            tone: 'warn',
                                            text: isEs
                                                ? 'Cajero (RBAC Estricto): abrir cajón sin venta (No-Sale) requiere PIN de Gerente y motivo en Turno/Caja.'
                                                : 'Cashier (Strict RBAC): No-Sale drawer open requires Manager PIN and reason in Shift/Cash.',
                                        })
                                        return
                                    }
                                    void runHardwareTest('DRAWER_ONLY')
                                }}
                                className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12.5px] font-semibold flex items-center gap-2 cursor-pointer disabled:opacity-40"
                            >
                                <Inbox size={15} className="text-slate-500 shrink-0" />
                                <span className="truncate">{tt('drawer_btn')}</span>
                            </button>

                            {lastReceiptPayload && (
                                <button
                                    type="button"
                                    disabled={hwTestBusy}
                                    onClick={() => { setTopMenuOpen(false); void runHardwareTest('TP200_80MM', true) }}
                                    className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12.5px] font-semibold flex items-center gap-2 cursor-pointer"
                                >
                                    <RotateCcw size={15} className="text-slate-500 shrink-0" />
                                    <span className="truncate">{tt('reprint_btn')}</span>
                                </button>
                            )}

                            <Link
                                href={`/gavilan-pos/cfd?store=${config.storeNumber}&terminal=${encodeURIComponent(config.terminalId)}`}
                                target="_blank"
                                onClick={() => setTopMenuOpen(false)}
                                className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12.5px] font-semibold flex items-center gap-2"
                            >
                                <Monitor size={15} className="text-slate-500 shrink-0" />
                                <span className="truncate">{isEs ? 'Pantalla Cliente' : 'Customer CFD'}</span>
                            </Link>

                            <button
                                type="button"
                                onClick={() => { setLanguage(isEs ? 'en' : 'es'); setTopMenuOpen(false) }}
                                className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12.5px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                            >
                                <span>{isEs ? 'Cambiar a English' : 'Switch to Español'}</span>
                            </button>

                            <button
                                type="button"
                                onClick={() => { setTopMenuOpen(false); handleOpenSettingsClick() }}
                                className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12.5px] font-semibold flex items-center gap-2 cursor-pointer"
                            >
                                {config.kioskPinLocked ? <Lock size={15} className="text-slate-500 shrink-0" /> : <Settings size={15} className="text-slate-500 shrink-0" />}
                                <span className="truncate">{tt('settings_btn')}</span>
                            </button>
                        </div>

                        <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold text-slate-500 flex items-center gap-1">
                                <UserCheck size={12} />
                                {isEs ? 'Puesto:' : 'Role:'}
                            </span>
                            <select
                                aria-label="Clocked-in Job RBAC"
                                value={clockedInJob}
                                onChange={e => { setTopMenuOpen(false); handleRequestJobChange(e.target.value as PosJobCode) }}
                                className="flex-1 h-8 px-2 rounded-lg border border-slate-200 bg-slate-50 text-[11.5px] font-semibold text-slate-800 outline-none cursor-pointer"
                            >
                                <option value="CASHIER">{isEs ? 'Cajero (RBAC Estricto)' : 'Cashier (Strict RBAC)'}</option>
                                <option value="COOK">{tt('role_cook_short')}</option>
                                <option value="SHIFT_LEADER">{isEs ? 'Líder de Turno' : 'Shift Leader'}</option>
                                <option value="ASST_MANAGER">{isEs ? 'Asistente Gerente' : 'Asst Manager'}</option>
                                <option value="MANAGER">{isEs ? 'Gerente (Manager)' : 'Manager'}</option>
                            </select>
                        </div>
                    </div>
                </div>
            )}

            {/* Persistent Toast-Style Yellow Offline / Pending Sync Alert Banner */}
            <OfflineModeBanner
                surface="terminal"
                isOnline={isOnline}
                localPendingCount={offlineOutbox.length}
                edgeHubPendingCount={edgeHubPendingSync}
                edgeHubConnected={edgeHubConnected}
                isSyncing={syncingOutbox}
                isRetrying={retryingOnline}
                onRetryConnection={() => void handleRetryOnlineConnection()}
                onSyncNow={() => void flushOfflineOutbox()}
            />

            {/* Real California Break Enforcement Shield Banner (100% synced with today's live DB timeclock entries) */}
            {activeBreakBannerSummary && (
                <div className={`px-3 py-1.5 text-[12px] font-semibold border-b flex flex-wrap items-center justify-between gap-2 ${
                    activeBreakBannerSummary.breakEval.level === 'MEAL_LOCKOUT' || activeBreakBannerSummary.breakEval.level === 'MEAL_URGENT'
                        ? 'bg-rose-50 border-rose-300 text-rose-950'
                        : activeBreakBannerSummary.status === 'ON_BREAK_10' || activeBreakBannerSummary.status === 'ON_LUNCH_30'
                            ? 'bg-blue-50 border-blue-200 text-blue-950'
                            : 'bg-amber-50 border-amber-200 text-amber-950'
                }`}>
                    <div className="flex items-center gap-2 min-w-0">
                        <Coffee size={14} className="text-red-600 shrink-0" />
                        <span className="truncate">
                            {activeBreakBannerSummary.employeeName} ·{' '}
                            {activeBreakBannerSummary.status === 'ON_LUNCH_30'
                                ? (isEs
                                    ? `LUNCH CA §512 (30 min) · Restante: ${Math.floor(activeBreakBannerSummary.breakEval.activeBreakRemainingSec / 60)}m ${String(activeBreakBannerSummary.breakEval.activeBreakRemainingSec % 60).padStart(2, '0')}s`
                                    : `CA §512 LUNCH (30 min) · Remaining: ${Math.floor(activeBreakBannerSummary.breakEval.activeBreakRemainingSec / 60)}m ${String(activeBreakBannerSummary.breakEval.activeBreakRemainingSec % 60).padStart(2, '0')}s`)
                                : activeBreakBannerSummary.status === 'ON_BREAK_10'
                                    ? (isEs
                                        ? `BREAK Pagado CA §226.7 (10 min) · Restante: ${Math.floor(activeBreakBannerSummary.breakEval.activeBreakRemainingSec / 60)}m ${String(activeBreakBannerSummary.breakEval.activeBreakRemainingSec % 60).padStart(2, '0')}s`
                                        : `CA §226.7 Paid BREAK (10 min) · Remaining: ${Math.floor(activeBreakBannerSummary.breakEval.activeBreakRemainingSec / 60)}m ${String(activeBreakBannerSummary.breakEval.activeBreakRemainingSec % 60).padStart(2, '0')}s`)
                                    : (isEs
                                        ? `Escudo Descansos CA (§512/§226.7): ${Math.floor(activeBreakBannerSummary.overtime.payableMinutes / 60)}h ${activeBreakBannerSummary.overtime.payableMinutes % 60}m trabajados · ${activeBreakBannerSummary.breakEval.minutesUntil5thHour} min para 5.ª hora`
                                        : `CA Break Shield (§512/§226.7): ${Math.floor(activeBreakBannerSummary.overtime.payableMinutes / 60)}h ${activeBreakBannerSummary.overtime.payableMinutes % 60}m worked · ${activeBreakBannerSummary.breakEval.minutesUntil5thHour} min until 5th-hour limit`)}
                        </span>
                    </div>
                    <button
                        type="button"
                        onClick={() => {
                            setTimeClockInitialMode('TIMECLOCK')
                            setTimeClockModalOpen(true)
                        }}
                        className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[11px] font-bold cursor-pointer shrink-0"
                    >
                        {tt('open_timeclock_shield_btn')}
                    </button>
                </div>
            )}

            {/* Transient Checkout / Print Notice */}
            {terminalNotice && (
                <div className={`px-3 py-1.5 text-[12.5px] font-medium border-b flex items-center justify-between ${
                    terminalNotice.tone === 'ok'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : terminalNotice.tone === 'warn'
                            ? 'bg-amber-50 border-amber-200 text-amber-950'
                            : 'bg-rose-50 border-rose-200 text-rose-900'
                }`}>
                    <span className="truncate">{terminalNotice.text}</span>
                    <button type="button" onClick={() => setTerminalNotice(null)} className="ml-2 p-0.5 rounded hover:bg-black/5 cursor-pointer">
                        <X size={14} />
                    </button>
                </div>
            )}

            {/* ===== MAIN EDGE-TO-EDGE CASHIER REGISTER ===== */}
            <main className="flex-1 min-h-0 flex flex-col">
                <CashierRegister
                    embeddedInTerminal
                    cart={cart}
                    setCart={setCart}
                    diningOption={diningOption}
                    setDiningOption={setDiningOption}
                    customerName={customerName}
                    setCustomerName={setCustomerName}
                    vehicleColor={vehicleColor}
                    setVehicleColor={setVehicleColor}
                    vehicleType={vehicleType}
                    setVehicleType={setVehicleType}
                    orderNumber={orderCounter}
                    storeNumber={config.storeNumber}
                    taxRatePct={cartTotals.isEbtFood ? 0 : currentTaxRate}
                    totals={cartTotals}
                    appliedDiscount={appliedDiscount}
                    onApplyDiscount={d => setAppliedDiscount(d)}
                    onClearDiscount={() => setAppliedDiscount(null)}
                    activeCashierName={activeCashierName}
                    lineDiscounts={baseCartMath.lineDiscounts}
                    tacoTuesdayActive={isTacoTuesday}
                    tacoTuesdayAmount={baseCartMath.tacoTuesdayAmount}
                    tacoTuesdayTacoCount={baseCartMath.tacoTuesdayTacoCount}
                    onCharge={() => {
                        setSelectedTender('CARD')
                        setTipAmount(0)
                        setCustomTipText('')
                        setCashTendered(Math.ceil(cartTotals.total / 5) * 5 || 20)
                        setPaymentSheetOpen(true)
                    }}
                    onOpenSplitPayment={() => {
                        setSelectedTender('SPLIT_EBT_MIXED')
                        setPaymentSheetOpen(true)
                    }}
                    onQuickTender={handleQuickTender}
                    chargeBusy={chargeBusy}
                    onVoidLastOrder={handleVoidLastOrder}
                    canVoidLastOrder={rawOrders.some(o => !o.is_voided)}
                    isRush={isRush}
                    onToggleRush={() => setIsRush(prev => !prev)}
                    onSendDriveThruToWindow={() => void handleSendDriveThruToWindow()}
                    onSendToKitchen={() => void handleSendOrderToKitchen()}
                    onHoldOrder={() => void handleHoldOrder()}
                    heldOrdersCount={heldOrders.length}
                    onOpenHeldOrders={() => setHeldModalOpen(true)}
                    onOpenStock86={() => setStock86Open(true)}
                    stockOverrides={stockOverrides}
                    onCatalogLoaded={setCatalogItems}
                    isOnline={isOnline}
                    loyaltyPhone={loyaltyPhone}
                    onLoyaltyPhoneChange={setLoyaltyPhone}
                    canOpenPriceWithoutPin={jobPerms.canOpenPriceAboveCap}
                    onOpenGiftCardModal={() => {
                        setGiftCardError('')
                        setGiftCardModalOpen(true)
                    }}
                    onItemRemoved={line => {
                        setRemovedItemsStats(prev => ({
                            count: prev.count + Math.max(1, line.qty),
                            estimatedUsd: Number((prev.estimatedUsd + lineTotal(line)).toFixed(2)),
                        }))
                    }}
                />
            </main>

            {/* ===== PAYMENT & UNIVERSAL 4-MODE SPLIT SHEET MODAL (Sticky Header + Scrollable Body + Sticky Footer) ===== */}
            {paymentSheetOpen && (
                <div className="fixed inset-0 z-[75] bg-slate-900/45 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                    <div className="w-full max-w-2xl max-h-[90vh] bg-white rounded-2xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
                        <div className="shrink-0 px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-white">
                            <div className="flex items-center gap-2">
                                <CreditCard size={18} className="text-red-600" />
                                <h2 className="text-base font-bold text-slate-900">
                                    {t('gavilan_pos.register.payment_sheet_title')}
                                </h2>
                            </div>
                            <button
                                type="button"
                                onClick={() => {
                                    setPaymentSheetOpen(false)
                                    // Reset transient EBT 0% tax preview back to standard taxed tender when checkout is dismissed
                                    if (selectedTender === 'EBT_FOOD' || selectedTender === 'SPLIT_EBT_MIXED') {
                                        setSelectedTender('CARD')
                                    }
                                }}
                                className="min-h-[40px] px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 flex items-center gap-1 cursor-pointer"
                            >
                                <X size={15} /> {t('gavilan_pos.register.close_payment_sheet')}
                            </button>
                        </div>

                        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-3.5">

                        {/* Tender Method Selector — Symmetrical 3×2 Grid (Card & Cash first; EBT strictly gated to 13 LA County stores & online USDA FNS) */}
                        <div className="grid grid-cols-2 gap-2">
                            {([
                                { id: 'CARD' as const, label: tt('payment_card_title'), sub: tt('payment_card_sub'), icon: <CreditCard size={15} />, disabled: false },
                                { id: 'CASH' as const, label: tt('payment_cash_title'), sub: tt('payment_cash_sub'), icon: <Banknote size={15} />, disabled: false },
                                ...(ebtStoreEnabled ? [{
                                    id: 'EBT_FOOD' as const,
                                    label: tt('payment_ebt_title'),
                                    sub: baseCartMath.hasGiftCards
                                        ? (isEs ? 'Bloqueado con Gift Card (USDA FNS)' : 'Blocked with Gift Card (USDA FNS)')
                                        : isOnline ? tt('payment_ebt_sub') : (isEs ? 'Bloqueado Offline (USDA FNS)' : 'Blocked Offline (USDA FNS)'),
                                    icon: <Landmark size={15} />,
                                    disabled: !isOnline || baseCartMath.hasGiftCards,
                                }] : []),
                                ...(ebtStoreEnabled ? [{
                                    id: 'EBT_CASH' as const,
                                    label: tt('payment_ebt_cash_title'),
                                    sub: tt('payment_ebt_cash_sub'),
                                    icon: <Landmark size={15} />,
                                    disabled: !isOnline,
                                }] : []),
                                { id: 'GIFT_CARD' as const, label: isEs ? 'Gift Card (8627...)' : 'Gift Card (8627...)', sub: isEs ? '16 dígitos · Sin descuento en recarga' : '16-digit · No discount on load', icon: <Gift size={15} />, disabled: false },
                                { id: 'SPLIT_EBT_MIXED' as const, label: tt('payment_split_title'), sub: tt('payment_split_sub'), icon: <Split size={15} />, disabled: false },
                            ]).map(opt => (
                                <button
                                    key={opt.id}
                                    type="button"
                                    disabled={opt.disabled}
                                    onClick={() => {
                                        setSelectedTender(opt.id)
                                        if (opt.id === 'CASH' || opt.id === 'EBT_FOOD') {
                                            setTipAmount(0)
                                            setCustomTipText('')
                                        }
                                    }}
                                    className={`p-3 rounded-xl border text-left cursor-pointer transition disabled:opacity-45 disabled:cursor-not-allowed ${'span2' in opt && opt.span2 ? 'col-span-2 ' : ''}${
                                        selectedTender === opt.id
                                            ? 'bg-red-50 border-red-500 text-slate-900 shadow-2xs'
                                            : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                                    }`}
                                >
                                    <div className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-900">
                                        {opt.icon}
                                        <span>{opt.label}</span>
                                    </div>
                                    <p className="text-[11px] font-normal text-slate-500 mt-0.5">{opt.sub}</p>
                                </button>
                            ))}
                        </div>

                        {/* Gift Card 8627... Number Input */}
                        {selectedTender === 'GIFT_CARD' && (
                            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                                <label className="text-xs font-semibold text-slate-800 block">
                                    {isEs ? 'Número de Gift Card Tacos Gavilan (16 dígitos, prefijo 8627)' : 'Tacos Gavilan Gift Card Number (16 digits, 8627 prefix)'}
                                </label>
                                <input
                                    type="text"
                                    inputMode="numeric"
                                    value={giftCardNumberInput}
                                    onChange={e => setGiftCardNumberInput(e.target.value.replace(/\D/g, '').slice(0, 16))}
                                    placeholder="8627000012345678"
                                    className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-sm font-mono font-bold tracking-wider text-slate-900"
                                />
                            </div>
                        )}

                        {/* EBT FoodBalance Optional Entry (USDA FNS Receipt Line) */}
                        {(selectedTender === 'EBT_FOOD' || selectedTender === 'EBT_CASH') && (
                            <div className="p-3 rounded-xl bg-teal-50/70 border border-teal-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                                <span className="font-semibold text-teal-950">
                                    {isEs ? 'Saldo restante EBT FoodBalance (para imprimir en recibo ESC/POS):' : 'Remaining EBT FoodBalance (printed on ESC/POS receipt):'}
                                </span>
                                <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={ebtFoodBalanceText}
                                    onChange={e => setEbtFoodBalanceText(e.target.value)}
                                    placeholder="0.00"
                                    className="w-28 h-8 px-2.5 rounded-lg border border-teal-300 bg-white text-right font-bold tabular-nums text-slate-900"
                                />
                            </div>
                        )}

                        {/* Exact ToastWeb Live Pre-Tax Dual-Mode Tipping Engine (hidden while GAVILAN_POS_TIPS_ENABLED=false) */}
                        {GAVILAN_POS_TIPS_ENABLED && selectedTender !== 'EBT_FOOD' && selectedTender !== 'CASH' && (
                            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                                <div className="flex items-center justify-between text-xs">
                                    <span className="font-bold text-slate-800">
                                        {isEs ? 'Propina Pre-Impuesto (Modo Dual)' : 'Pre-Tax Tip (Dual Mode)'}
                                    </span>
                                    <span className="text-[11px] text-slate-500">
                                        {tipPresets.mode === 'DOLLARS' ? '< $8.00 ($2 / $1.50 / $1)' : '>= $8.00 (25% / 20% / 18%)'}
                                    </span>
                                </div>
                                <div className="grid grid-cols-5 gap-1.5">
                                    {tipPresets.options.map(opt => {
                                        const selected = Math.abs(tipAmount - opt.amount) < 0.005 && customTipText === ''
                                        return (
                                            <button
                                                key={opt.id}
                                                type="button"
                                                onClick={() => { setTipAmount(opt.amount); setCustomTipText('') }}
                                                className={`py-2 px-1.5 rounded-lg border text-center cursor-pointer transition ${
                                                    selected
                                                        ? 'bg-red-600 text-white border-red-600 font-bold'
                                                        : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-100 font-semibold'
                                                }`}
                                            >
                                                <div className="text-xs leading-tight">{opt.label}</div>
                                                {opt.subLabel && <div className="text-[10px] opacity-85 tabular-nums">{opt.subLabel}</div>}
                                            </button>
                                        )
                                    })}
                                    <input
                                        type="number"
                                        step="0.50"
                                        min="0"
                                        value={customTipText}
                                        onChange={e => {
                                            setCustomTipText(e.target.value)
                                            setTipAmount(Math.max(0, Number(e.target.value) || 0))
                                        }}
                                        placeholder={isEs ? 'Otro $' : 'Custom'}
                                        className="px-2 rounded-lg border border-slate-300 bg-white text-xs font-bold tabular-nums text-slate-900"
                                    />
                                </div>
                                {tipApprovalCheck.requiresManagerPin && !jobPerms.canOverrideHighTip && (
                                    <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-300 flex flex-wrap items-center justify-between gap-2 text-xs">
                                        <span className="font-bold text-amber-950 flex items-center gap-1">
                                            <KeyRound size={13} className="text-red-600" />
                                            {isEs ? 'Propina >=$40 o >=300% exige PIN Gerente:' : 'Tip >=$40 or >=300% requires Manager PIN:'}
                                        </span>
                                        <input
                                            type="password"
                                            inputMode="numeric"
                                            value={tipOverridePin}
                                            onChange={e => setTipOverridePin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                                            placeholder="PIN"
                                            className="w-28 h-8 px-2.5 rounded-lg border border-amber-300 bg-white text-xs tracking-widest text-slate-900"
                                        />
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Offline SAF Cap Guard ($75 default — fixing Toast unlimited offline risk!) */}
                        {!isOnline && selectedTender === 'CARD' && (cartTotals.total + tipAmount) > safLimitUsd && !jobPerms.canOverrideSafCap && (
                            <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 flex flex-wrap items-center justify-between gap-2 text-xs">
                                <span className="font-bold text-rose-950 flex items-center gap-1.5">
                                    <AlertTriangle size={14} />
                                    {isEs
                                        ? `Tope Offline SAF ($${safLimitUsd.toFixed(2)}) excedido · PIN Gerente requerido:`
                                        : `Offline SAF cap ($${safLimitUsd.toFixed(2)}) exceeded · Manager PIN required:`}
                                </span>
                                <input
                                    type="password"
                                    inputMode="numeric"
                                    value={safOverridePin}
                                    onChange={e => setSafOverridePin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                                    placeholder="PIN"
                                    className="w-28 h-8 px-2.5 rounded-lg border border-rose-300 bg-white text-xs tracking-widest text-slate-900"
                                />
                            </div>
                        )}

                        {/* In-Payment Loyalty Phone Prompt (Cash & Card) + $100 Signature Threshold Badge */}
                        <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs">
                            <div className="flex items-center gap-1.5 flex-1 min-w-[200px]">
                                <Phone size={13} className="text-emerald-700 shrink-0" />
                                <input
                                    type="tel"
                                    value={loyaltyPhone}
                                    onChange={e => setLoyaltyPhone(e.target.value.replace(/[^\d-]/g, '').slice(0, 14))}
                                    placeholder={isEs ? 'Teléfono Gavilan Rewards (Efectivo y Tarjeta)...' : 'Gavilan Rewards Phone (Cash & Card)...'}
                                    className="flex-1 bg-transparent font-semibold text-emerald-950 placeholder:text-emerald-700/70 outline-none"
                                />
                            </div>
                            {selectedTender === 'CARD' && requiresCardSignatureOrAutoPrint(cartTotals.total + tipAmount) && (
                                <span className="px-2 py-0.5 rounded-md bg-amber-100 border border-amber-300 text-amber-950 text-[11px] font-bold">
                                    {isEs ? 'Firma + Recibo Auto (>=$100)' : 'Signature + Auto-Print (>=$100)'}
                                </span>
                            )}
                        </div>

                        {/* Cash Denominations Helper */}
                        {selectedTender === 'CASH' && (
                            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <label className="text-xs font-semibold text-slate-700">{tt('cash_tendered_label')}</label>
                                    <div className="flex items-center gap-1.5">
                                        {[Number((cartTotals.total + tipAmount).toFixed(2)), 10, 20, 50, 100].map((v, idx) => (
                                            <button
                                                key={`${v}-${idx}`}
                                                type="button"
                                                onClick={() => setCashTendered(Number(v.toFixed(2)))}
                                                className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-semibold tabular-nums text-slate-800 cursor-pointer"
                                            >
                                                {idx === 0 ? `${t('gavilan_pos.register.fast_exact')}` : `$${v}`}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                                <div className="flex items-center justify-between gap-3">
                                    <input
                                        type="number"
                                        step="0.50"
                                        min="0"
                                        value={cashTendered}
                                        onChange={e => setCashTendered(Math.max(0, Number(e.target.value)))}
                                        className="w-36 px-3 py-2 rounded-xl border border-slate-300 bg-white text-base font-semibold tabular-nums text-slate-900"
                                    />
                                    <div className="text-right">
                                        <span className="text-[11px] font-medium text-slate-500 uppercase">{tt('change_due_label')}</span>
                                        <p className="text-xl font-bold tabular-nums text-emerald-700">
                                            ${Math.max(0, cashTendered - (cartTotals.total + tipAmount)).toFixed(2)}
                                        </p>
                                    </div>
                                </div>
                            </div>
                        )}

                        {/* Universal 4-Mode Split Payment Builder */}
                        {selectedTender === 'SPLIT_EBT_MIXED' && (
                            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-300 space-y-3 text-xs">
                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                                    {([
                                        { id: 'BY_AMOUNT', title: isEs ? '1. Monto Libre' : '1. Custom Amount' },
                                        { id: 'BY_EQUAL', title: isEs ? '2. Partes Iguales' : '2. Equal Split' },
                                        { id: 'BY_PLATE', title: isEs ? '3. Por Plato/Bolsa' : '3. By Plate/Bag' },
                                        { id: 'BY_ITEM', title: isEs ? '4. Por Artículos' : '4. By Item' },
                                    ] as const).map(tab => (
                                        <button
                                            key={tab.id}
                                            type="button"
                                            onClick={() => setSplitMode(tab.id)}
                                            className={`py-2 px-2.5 rounded-lg border text-[11.5px] font-semibold cursor-pointer ${
                                                splitMode === tab.id
                                                    ? 'bg-slate-900 text-white border-slate-900'
                                                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                                            }`}
                                        >
                                            {tab.title}
                                        </button>
                                    ))}
                                </div>

                                {splitMode === 'BY_AMOUNT' && (
                                    <div className="p-2.5 rounded-lg bg-white border border-slate-200 grid grid-cols-1 sm:grid-cols-4 gap-2 items-end">
                                        <div>
                                            <label className="text-[10.5px] font-medium text-slate-500">Método</label>
                                            <select
                                                value={newLegMethod}
                                                onChange={e => setNewLegMethod(e.target.value as SplitTenderMethod)}
                                                className="w-full mt-0.5 px-2 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-900 font-medium"
                                            >
                                                {ebtEligibility.allowed && !baseCartMath.hasGiftCards && <option value="EBT_FOOD">EBT Food (0% Tax)</option>}
                                                <option value="CASH">Efectivo</option>
                                                <option value="CARD_NFC">Tarjeta / NFC</option>
                                                <option value="GIFT_CARD">Gift Card</option>
                                                {ebtEligibility.allowed && <option value="EBT_CASH">EBT Cash</option>}
                                            </select>
                                        </div>
                                        <div>
                                            <label className="text-[10.5px] font-medium text-slate-500">Monto ($)</label>
                                            <input
                                                type="number"
                                                step="0.50"
                                                min="0"
                                                value={newLegAmount}
                                                onChange={e => setNewLegAmount(Math.max(0, Number(e.target.value)))}
                                                className="w-full mt-0.5 px-2 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-900 font-semibold tabular-nums"
                                            />
                                        </div>
                                        {newLegMethod === 'CASH' ? (
                                            <div>
                                                <label className="text-[10.5px] font-medium text-slate-500">Billete ($)</label>
                                                <input
                                                    type="number"
                                                    step="1"
                                                    min="0"
                                                    value={newLegCashTendered || newLegAmount}
                                                    onChange={e => setNewLegCashTendered(Math.max(0, Number(e.target.value)))}
                                                    className="w-full mt-0.5 px-2 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-900 font-semibold tabular-nums"
                                                />
                                            </div>
                                        ) : <div />}
                                        <button
                                            type="button"
                                            onClick={() => {
                                                if (newLegAmount <= 0) return
                                                const base = splitTenderLegs.length > 0 ? splitTenderLegs : activeSplitLegs
                                                setSplitTenderLegs([
                                                    ...base,
                                                    {
                                                        id: `leg-${Date.now()}`,
                                                        method: newLegMethod,
                                                        amount: Number(newLegAmount.toFixed(2)),
                                                        cashTendered: newLegMethod === 'CASH' ? Math.max(newLegAmount, newLegCashTendered) : undefined,
                                                        label: `Tramo #${base.length + 1}`,
                                                    },
                                                ])
                                            }}
                                            className="h-9 px-3 rounded-lg bg-red-600 hover:bg-red-700 text-white font-semibold cursor-pointer"
                                        >
                                            + Agregar
                                        </button>
                                    </div>
                                )}

                                {splitMode === 'BY_EQUAL' && (
                                    <div className="p-2.5 rounded-lg bg-white border border-slate-200 space-y-2">
                                        <div className="flex items-center gap-1.5">
                                            {[2, 3, 4, 5, 6].map(n => (
                                                <button
                                                    key={n}
                                                    type="button"
                                                    onClick={() => setEqualWays(n)}
                                                    className={`px-3 py-1 rounded-lg border font-semibold cursor-pointer ${
                                                        equalWays === n ? 'bg-slate-900 text-white border-slate-900' : 'bg-white text-slate-700 border-slate-300'
                                                    }`}
                                                >
                                                    ÷{n}
                                                </button>
                                            ))}
                                        </div>
                                        {activeSplitLegs.map((leg, idx) => (
                                            <div key={leg.id} className="flex items-center justify-between gap-2 p-1.5 rounded bg-slate-50 border border-slate-200">
                                                <span className="font-medium text-slate-800">{leg.label}</span>
                                                <div className="flex items-center gap-2">
                                                    <select
                                                        value={equalShareMethods[idx] || 'CARD_NFC'}
                                                        onChange={e => setEqualShareMethods(p => ({ ...p, [idx]: e.target.value as SplitTenderMethod }))}
                                                        className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-900"
                                                    >
                                                        <option value="CARD_NFC">Tarjeta / NFC</option>
                                                        <option value="CASH">Efectivo</option>
                                                        {ebtEligibility.allowed && !baseCartMath.hasGiftCards && <option value="EBT_FOOD">EBT Food (0% Tax)</option>}
                                                        <option value="GIFT_CARD">Gift Card</option>
                                                        {ebtEligibility.allowed && <option value="EBT_CASH">EBT Cash</option>}
                                                    </select>
                                                    <span className="font-semibold tabular-nums text-slate-900 min-w-[60px] text-right">${leg.amount.toFixed(2)}</span>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}

                                {splitMode === 'BY_PLATE' && (
                                    <div className="p-2.5 rounded-lg bg-white border border-slate-200 space-y-1.5">
                                        {groupLinesByPlate(cart).map((pg, idx) => (
                                            <div key={pg.plate} className="flex items-center justify-between gap-2 p-1.5 rounded bg-slate-50 border border-slate-200">
                                                <span className="font-medium text-slate-800">{plateWord(diningOption, isEs)} {pg.plate}</span>
                                                <div className="flex items-center gap-2">
                                                    <select
                                                        value={plateMethods[pg.plate] || (pg.plate === 1 ? 'CARD_NFC' : 'CASH')}
                                                        onChange={e => setPlateMethods(p => ({ ...p, [pg.plate]: e.target.value as SplitTenderMethod }))}
                                                        className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-900"
                                                    >
                                                        <option value="CARD_NFC">Tarjeta / NFC</option>
                                                        <option value="CASH">Efectivo</option>
                                                        {ebtEligibility.allowed && !baseCartMath.hasGiftCards && <option value="EBT_FOOD">EBT Food (0% Tax)</option>}
                                                        <option value="GIFT_CARD">Gift Card</option>
                                                        {ebtEligibility.allowed && <option value="EBT_CASH">EBT Cash</option>}
                                                    </select>
                                                    <span className="font-semibold tabular-nums text-slate-900 min-w-[60px] text-right">
                                                        ${(activeSplitLegs[idx]?.amount || 0).toFixed(2)}
                                                    </span>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}

                                {splitMode === 'BY_ITEM' && (
                                    <div className="p-2.5 rounded-lg bg-white border border-slate-200 space-y-2">
                                        {cart.map((line, idx) => {
                                            const payer = itemPayerMap[line.id] || ((idx % 2) + 1)
                                            return (
                                                <div key={line.id} className="flex items-center justify-between gap-2 p-1.5 rounded bg-slate-50 border border-slate-200">
                                                    <span className="truncate text-slate-800 font-medium">{line.qty}x {line.name}</span>
                                                    <div className="flex gap-1">
                                                        {[1, 2, 3, 4].map(p => (
                                                            <button
                                                                key={p}
                                                                type="button"
                                                                onClick={() => setItemPayerMap(prev => ({ ...prev, [line.id]: p }))}
                                                                className={`px-2 py-0.5 rounded border font-semibold cursor-pointer ${
                                                                    payer === p ? 'bg-slate-900 text-white border-slate-900' : 'bg-white text-slate-700 border-slate-300'
                                                                }`}
                                                            >
                                                                P{p}
                                                            </button>
                                                        ))}
                                                    </div>
                                                </div>
                                            )
                                        })}
                                    </div>
                                )}

                                {/* Applied Legs Ledger */}
                                <div className="p-2.5 rounded-lg bg-white border border-slate-200 space-y-1.5">
                                    {activeSplitLegs.map((leg, i) => {
                                        const meta = SPLIT_TENDER_METHOD_META[leg.method]
                                        return (
                                            <div key={leg.id} className="flex items-center justify-between gap-2 text-xs">
                                                <div className="flex items-center gap-1.5 min-w-0">
                                                    <span className={`px-2 py-0.5 rounded border text-[10.5px] font-semibold ${meta.badgeCls}`}>
                                                        {isEs ? meta.shortEs : meta.shortEn}
                                                    </span>
                                                    <span className="truncate text-slate-700">{leg.label}</span>
                                                </div>
                                                <div className="flex items-center gap-2 shrink-0">
                                                    <span className="font-semibold tabular-nums text-slate-900">${leg.amount.toFixed(2)}</span>
                                                    {splitMode === 'BY_AMOUNT' && (
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                const base = splitTenderLegs.length > 0 ? splitTenderLegs : activeSplitLegs
                                                                setSplitTenderLegs(base.filter((_, idx) => idx !== i))
                                                            }}
                                                            className="text-slate-400 hover:text-rose-600 cursor-pointer"
                                                        >
                                                            <X size={13} />
                                                        </button>
                                                    )}
                                                </div>
                                            </div>
                                        )
                                    })}
                                    <div className="pt-1.5 border-t border-slate-200 flex items-center justify-between text-[11.5px]">
                                        <span className="text-slate-600">
                                            EBT 0% Tax: <strong>${multiTenderSummary.ebtFoodSubtotalCovered.toFixed(2)}</strong> · Tax: <strong>${multiTenderSummary.taxAmount.toFixed(2)}</strong>
                                        </span>
                                        {multiTenderSummary.remainingDue > 0.009 ? (
                                            <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-950 font-semibold">
                                                Falta: ${multiTenderSummary.remainingDue.toFixed(2)}
                                            </span>
                                        ) : (
                                            <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-900 font-semibold">
                                                100% Cubierto (${multiTenderSummary.adjustedOrderTotal.toFixed(2)})
                                            </span>
                                        )}
                                    </div>
                                </div>
                            </div>
                        )}

                        </div>

                        {/* Sticky Footer: Totals + Final Confirm Button (never clips!) */}
                        <div className="shrink-0 px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
                            <div>
                                <p className="text-xs text-slate-500 tabular-nums">
                                    Subtotal ${cartTotals.subtotal.toFixed(2)} · Tax ({cartTotals.isEbtFood ? 0 : currentTaxRate}%) ${cartTotals.tax.toFixed(2)}{GAVILAN_POS_TIPS_ENABLED && tipAmount > 0 && selectedTender !== 'EBT_FOOD' && selectedTender !== 'CASH' ? ` · Tip $${tipAmount.toFixed(2)}` : ''}
                                </p>
                                <p className="text-2xl font-extrabold tabular-nums text-slate-950">
                                    ${(cartTotals.total + (!GAVILAN_POS_TIPS_ENABLED || selectedTender === 'EBT_FOOD' || selectedTender === 'CASH' ? 0 : tipAmount)).toFixed(2)}
                                </p>
                            </div>
                            <button
                                type="button"
                                disabled={chargeBusy || cart.length === 0}
                                onClick={() => void executeCheckout()}
                                className="min-h-[54px] px-7 rounded-xl bg-[#DC2626] hover:bg-red-700 disabled:bg-slate-300 text-white text-base font-extrabold cursor-pointer shadow-xs transition"
                            >
                                {chargeBusy ? tt('processing_payment') : tt('charge_confirm_btn', { total: `$${(cartTotals.total + (!GAVILAN_POS_TIPS_ENABLED || selectedTender === 'EBT_FOOD' || selectedTender === 'CASH' ? 0 : tipAmount)).toFixed(2)}` })}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ===== BIG POST-SALE CONFIRMATION & CHANGE DUE CARD (Auto-dismisses in 5.5s or 1 tap) ===== */}
            {saleConfirmation && (
                <div
                    onClick={() => setSaleConfirmation(null)}
                    className="fixed top-16 left-1/2 -translate-x-1/2 z-[88] w-full max-w-md px-4 cursor-pointer"
                    role="status"
                    aria-live="polite"
                >
                    <div className="bg-white rounded-2xl border-2 border-slate-900 shadow-2xl p-4 flex items-center justify-between gap-4">
                        <div className="flex items-center gap-3 min-w-0">
                            <span className="h-11 w-11 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
                                <CheckCircle2 size={24} />
                            </span>
                            <div className="min-w-0">
                                <p className="text-[12px] font-bold uppercase tracking-wide text-slate-500">
                                    {isEs ? `Cobro Completado · Orden #${saleConfirmation.orderNum}` : `Payment Complete · Order #${saleConfirmation.orderNum}`}
                                </p>
                                {saleConfirmation.isCash ? (
                                    <>
                                        <p className="text-[22px] font-extrabold tabular-nums text-slate-950 leading-tight">
                                            {isEs ? 'Cambio: ' : 'Change: '}
                                            <span className="text-emerald-700">${saleConfirmation.changeDue.toFixed(2)}</span>
                                        </p>
                                        <p className="text-[12px] font-medium text-slate-500 tabular-nums">
                                            {isEs
                                                ? `Total $${saleConfirmation.total.toFixed(2)} · Recibido $${saleConfirmation.cashHanded.toFixed(2)}`
                                                : `Total $${saleConfirmation.total.toFixed(2)} · Received $${saleConfirmation.cashHanded.toFixed(2)}`}
                                        </p>
                                    </>
                                ) : (
                                    <>
                                        <p className="text-[20px] font-extrabold tabular-nums text-slate-950 leading-tight">
                                            ${saleConfirmation.total.toFixed(2)}
                                        </p>
                                        <p className="text-[12px] font-medium text-slate-500 truncate">
                                            {saleConfirmation.tenderLabel}
                                        </p>
                                    </>
                                )}
                            </div>
                        </div>
                        <button
                            type="button"
                            onClick={() => setSaleConfirmation(null)}
                            className="h-9 w-9 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-600 flex items-center justify-center shrink-0 cursor-pointer"
                            aria-label="Cerrar"
                        >
                            <X size={16} />
                        </button>
                    </div>
                </div>
            )}

            {/* ===== MANAGER PIN GATE FOR SETTINGS ===== */}
            {pinGateOpen && (
                <div className="fixed inset-0 z-[85] bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                    <div className="w-full max-w-sm bg-white rounded-2xl border border-slate-200 p-5 shadow-2xl space-y-4">
                        <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                                <Lock size={17} className="text-red-600" />
                                <h3 className="text-sm font-bold text-slate-900">{tt('pin_gate_title')}</h3>
                            </div>
                            <button type="button" onClick={() => setPinGateOpen(false)} className="p-1 rounded-lg hover:bg-slate-100 cursor-pointer">
                                <X size={16} />
                            </button>
                        </div>
                        <p className="text-xs text-slate-500">{tt('pin_gate_subtitle')}</p>
                        <div className="h-12 rounded-xl border border-slate-300 bg-slate-50 flex items-center justify-center text-2xl tracking-[0.45em] font-bold text-slate-900">
                            {'*'.repeat(pinDraft.length) || '----'}
                        </div>
                        {pinError && <p className="text-xs font-semibold text-rose-700 text-center">{pinError}</p>}
                        <div className="grid grid-cols-3 gap-2">
                            {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', 'BS'].map(k => (
                                <button
                                    key={k}
                                    type="button"
                                    onClick={() => {
                                        if (k === 'C') setPinDraft('')
                                        else if (k === 'BS') setPinDraft(p => p.slice(0, -1))
                                        else if (pinDraft.length < 8) setPinDraft(p => p + k)
                                    }}
                                    className="h-12 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-base font-semibold text-slate-900 flex items-center justify-center cursor-pointer"
                                >
                                    {k === 'BS' ? <Delete size={17} /> : k}
                                </button>
                            ))}
                        </div>
                        <button
                            type="button"
                            disabled={pinDraft.length < 4 || pinBusy}
                            onClick={() => void submitSettingsPin()}
                            className="w-full h-12 rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-sm font-semibold cursor-pointer"
                        >
                            {pinBusy ? '...' : t('gavilan_pos.register.authorize')}
                        </button>
                    </div>
                </div>
            )}

            {/* ===== PHYSICAL TERMINAL SETUP & HARDWARE DIAGNOSTICS DRAWER ===== */}
            {settingsOpen && (
                <div className="fixed inset-0 z-[80] bg-slate-900/45 flex items-center justify-end" role="dialog" aria-modal="true">
                    <div className="w-full max-w-lg h-full bg-white border-l border-slate-200 shadow-2xl flex flex-col">
                        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                            <div>
                                <h2 className="text-base font-bold text-slate-900">{tt('settings_title')}</h2>
                                <p className="text-xs text-slate-500">{tt('settings_subtitle')}</p>
                            </div>
                            <button type="button" onClick={() => setSettingsOpen(false)} className="h-9 w-9 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center cursor-pointer">
                                <X size={16} />
                            </button>
                        </div>

                        <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
                            {/* 1. Station Identity & Store */}
                            <div className="space-y-3">
                                <div className="grid grid-cols-2 gap-3">
                                    <div>
                                        <label className="text-[11px] font-semibold text-slate-600">{tt('station_name')}</label>
                                        <input
                                            type="text"
                                            value={config.terminalLabel}
                                            onChange={e => updateConfig({ terminalLabel: e.target.value.slice(0, 28) })}
                                            className="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 font-semibold"
                                        />
                                    </div>
                                    <div>
                                        <label className="text-[11px] font-semibold text-slate-600">{tt('station_id')}</label>
                                        <input
                                            type="text"
                                            value={config.terminalId}
                                            onChange={e => updateConfig({ terminalId: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24) || 'caja_1' })}
                                            className="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 font-mono"
                                        />
                                    </div>
                                </div>

                                <div className="grid grid-cols-2 gap-3">
                                    <div>
                                        <label className="text-[11px] font-semibold text-slate-600">{tt('assigned_store')}</label>
                                        <select
                                            value={config.storeNumber}
                                            onChange={e => updateConfig({ storeNumber: Number(e.target.value) })}
                                            className="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 font-medium"
                                        >
                                            {sortStoresAlphabetically(stores, s => s.name).map(s => (
                                                <option key={s.storeNumber} value={s.storeNumber}>
                                                    {formatStoreDisplayName(s.name)} ({s.taxRate}%)
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                    <div>
                                        <label className="text-[11px] font-semibold text-slate-600">{tt('default_mode')}</label>
                                        <select
                                            value={config.defaultDiningOption}
                                            onChange={e => {
                                                const m = e.target.value as DiningMode
                                                updateConfig({ defaultDiningOption: m })
                                                setDiningOption(m)
                                            }}
                                            className="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 font-medium"
                                        >
                                            <option value="TO GO">{t('gavilan_pos.register.mode_to_go')}</option>
                                            <option value="FOR HERE">{t('gavilan_pos.register.mode_for_here')}</option>
                                            <option value="DRIVE-THRU">{t('gavilan_pos.register.mode_drive_thru')}</option>
                                        </select>
                                    </div>
                                </div>
                            </div>

                            {/* 2. Thermal Printer & Cash Drawer RJ12 */}
                            <div className="pt-4 border-t border-slate-200 space-y-3">
                                <div className="flex items-center justify-between">
                                    <span className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                                        <Printer size={14} className="text-red-600" /> {tt('printer_section')}
                                    </span>
                                    {config.printerTransport === 'TCP_9100' && (
                                        <button
                                            type="button"
                                            disabled={scanningLan}
                                            onClick={() => void handleScanLan()}
                                            className="px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                                        >
                                            <Search size={12} /> {scanningLan ? tt('scanning_lan') : tt('scan_lan_btn')}
                                        </button>
                                    )}
                                </div>

                                <div>
                                    <label className="text-[11px] font-semibold text-slate-600">{tt('printer_transport')}</label>
                                    <select
                                        value={config.printerTransport}
                                        onChange={e => updateConfig({ printerTransport: e.target.value as PrinterTransportMode })}
                                        className="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 font-medium"
                                    >
                                        <option value="TCP_9100">{tt('transport_tcp')}</option>
                                        <option value="USB">{tt('transport_usb')}</option>
                                        <option value="NONE">{tt('transport_none')}</option>
                                    </select>
                                </div>

                                {config.printerTransport === 'TCP_9100' && (
                                    <div className="space-y-3">
                                        <div className="grid grid-cols-2 gap-3">
                                            <div>
                                                <label className="text-[11px] font-semibold text-slate-600">{tt('receipt_ip_label')}</label>
                                                <input
                                                    type="text"
                                                    value={config.printerIpPort}
                                                    onChange={e => updateConfig({ printerIpPort: e.target.value.trim() })}
                                                    placeholder="192.168.192.172:9100"
                                                    className="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 font-mono"
                                                />
                                            </div>
                                            <div>
                                                <label className="text-[11px] font-semibold text-slate-600">{tt('label_ip_label')}</label>
                                                <input
                                                    type="text"
                                                    value={config.labelPrinterIpPort}
                                                    onChange={e => updateConfig({ labelPrinterIpPort: e.target.value.trim() })}
                                                    placeholder="192.168.192.168:9100"
                                                    className="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 font-mono"
                                                />
                                            </div>
                                        </div>
                                        <div className="grid grid-cols-2 gap-3">
                                            <div>
                                                <label className="text-[11px] font-semibold text-slate-600">{tt('backup_printer_ip_label')}</label>
                                                <input
                                                    type="text"
                                                    value={config.backupPrinterIpPort || ''}
                                                    onChange={e => updateConfig({ backupPrinterIpPort: e.target.value.trim() })}
                                                    placeholder="192.168.192.173:9100"
                                                    className="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 font-mono"
                                                />
                                            </div>
                                            <div>
                                                <label className="text-[11px] font-semibold text-slate-600">{tt('edge_hub_url_label')}</label>
                                                <div className="flex gap-1.5 mt-1">
                                                    <input
                                                        type="text"
                                                        value={config.edgeHubUrl || ''}
                                                        onChange={e => {
                                                            const v = e.target.value.trim()
                                                            updateConfig({ edgeHubUrl: v })
                                                            saveEdgeHubUrl(v)
                                                        }}
                                                        placeholder="http://192.168.192.10:8765"
                                                        className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 font-mono text-[12px]"
                                                    />
                                                    <button
                                                        type="button"
                                                        onClick={async () => {
                                                            const res = await checkEdgeHubHealth(config.edgeHubUrl || '')
                                                            setEdgeHubTestText(
                                                                res.ok
                                                                    ? tt('edge_hub_ok', { ms: res.latencyMs, ws: res.wsClients ?? 0, pending: res.pendingSyncCount ?? 0 })
                                                                    : tt('edge_hub_fail', { err: res.error || 'Error' })
                                                            )
                                                        }}
                                                        className="px-2.5 py-2 rounded-xl border border-slate-300 bg-slate-50 hover:bg-slate-100 text-[11px] font-bold text-slate-800 shrink-0 cursor-pointer"
                                                    >
                                                        {tt('edge_hub_test_btn')}
                                                    </button>
                                                </div>
                                                {edgeHubTestText && <p className="mt-1 text-[11px] font-semibold text-slate-700">{edgeHubTestText}</p>}
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {lastScanText && (
                                    <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
                                        <p className="text-[11px] font-medium text-slate-700">{lastScanText}</p>
                                        {discoveredPrinters.length > 0 && (
                                            <div className="flex flex-wrap gap-1.5">
                                                {discoveredPrinters.map(p => (
                                                    <button
                                                        key={p.ipPort}
                                                        type="button"
                                                        onClick={() => updateConfig({ printerIpPort: p.ipPort })}
                                                        className="px-2 py-1 rounded-lg bg-emerald-50 border border-emerald-300 text-emerald-900 text-[11px] font-semibold cursor-pointer"
                                                    >
                                                        {p.ipPort} ({p.latencyMs}ms)
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                )}

                                <div className="space-y-2 pt-1">
                                    <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                                        <input type="checkbox" checked={config.autoPrintReceipt} onChange={e => updateConfig({ autoPrintReceipt: e.target.checked })} className="rounded" />
                                        <span>{tt('auto_print_receipt')}</span>
                                    </label>
                                    <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                                        <input type="checkbox" checked={config.autoOpenDrawerOnCash} onChange={e => updateConfig({ autoOpenDrawerOnCash: e.target.checked })} className="rounded" />
                                        <span>{tt('auto_open_drawer')}</span>
                                    </label>
                                    <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                                        <input type="checkbox" checked={config.autoPrintBagLabel} onChange={e => updateConfig({ autoPrintBagLabel: e.target.checked })} className="rounded" />
                                        <span>{tt('auto_print_label')}</span>
                                    </label>
                                </div>

                                <div className="grid grid-cols-3 gap-2 pt-1">
                                    <button
                                        type="button"
                                        disabled={hwTestBusy || config.printerTransport === 'NONE'}
                                        onClick={() => void runHardwareTest('TP200_80MM')}
                                        className="py-2 px-2 rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-[11.5px] font-semibold cursor-pointer"
                                    >
                                        {tt('test_receipt_btn')}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={hwTestBusy || config.printerTransport === 'NONE'}
                                        onClick={() => void runHardwareTest('EPSON_L90_LABEL')}
                                        className="py-2 px-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-[11.5px] font-semibold cursor-pointer"
                                    >
                                        {tt('test_label_btn')}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={hwTestBusy || config.printerTransport === 'NONE'}
                                        onClick={() => void runHardwareTest('DRAWER_ONLY')}
                                        className="py-2 px-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-[11.5px] font-semibold cursor-pointer"
                                    >
                                        {tt('test_drawer_btn')}
                                    </button>
                                </div>

                                {hwTestResult && (
                                    <div className={`p-2.5 rounded-xl border text-[11.5px] flex items-start gap-2 ${
                                        hwTestResult.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-amber-50 border-amber-200 text-amber-950'
                                    }`}>
                                        {hwTestResult.ok ? <CheckCircle2 size={15} className="shrink-0 mt-0.5" /> : <AlertTriangle size={15} className="shrink-0 mt-0.5" />}
                                        <span>{hwTestResult.text}</span>
                                    </div>
                                )}
                            </div>

                            {/* 3. Hardware Diagnostics & Android 14 Kiosk Controls */}
                            <div className="pt-4 border-t border-slate-200 space-y-3">
                                <span className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                                    <ShieldCheck size={14} className="text-red-600" /> {tt('guardian_section')}
                                </span>

                                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5 text-[11.5px]">
                                    <div className="flex justify-between">
                                        <span className="text-slate-500">{tt('guardian_device_owner')}:</span>
                                        <span className={`font-bold ${guardianStatus?.isDeviceOwner ? 'text-emerald-700' : 'text-slate-600'}`}>
                                            {guardianStatus?.isDeviceOwner ? tt('guardian_owner_active') : tt('guardian_owner_standard')}
                                        </span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-slate-500">{tt('hw_kiosk')}:</span>
                                        <span className={`font-semibold ${guardianStatus?.isLockTaskActive || nativeInfo?.isLockTaskActive ? 'text-emerald-700' : 'text-slate-600'}`}>
                                            {guardianStatus?.isLockTaskActive || nativeInfo?.isLockTaskActive ? tt('hw_kiosk_active') : tt('hw_kiosk_inactive')}
                                        </span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-slate-500">{tt('guardian_status_bar')}:</span>
                                        <span className="font-semibold text-slate-900">
                                            {guardianStatus?.statusBarDisabled ? tt('guardian_status_bar_hidden') : tt('guardian_status_bar_visible')}
                                        </span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-slate-500">{tt('hw_model')}:</span>
                                        <span className="font-semibold text-slate-900">{guardianStatus?.deviceModel || nativeInfo?.model || (typeof navigator !== 'undefined' ? navigator.platform : 'Web')}</span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-slate-500">{tt('hw_android')}:</span>
                                        <span className="font-semibold text-slate-900">
                                            {guardianStatus
                                                ? `Android ${guardianStatus.androidRelease} (SDK ${guardianStatus.sdkInt})`
                                                : nativeInfo
                                                    ? `Android ${nativeInfo.androidRelease} (SDK ${nativeInfo.sdkInt})`
                                                    : 'Browser'}
                                        </span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-slate-500">{tt('guardian_network')}:</span>
                                        <span className="font-mono font-semibold text-slate-900">
                                            {guardianStatus?.networkType ? `${guardianStatus.networkType} · ` : ''}
                                            {guardianStatus?.ipAddress || nativeInfo?.localIpv4 || (typeof window !== 'undefined' ? window.location.host : '-')}
                                        </span>
                                    </div>
                                    {guardianStatus && guardianStatus.totalRamMb > 0 && (
                                        <div className="flex justify-between">
                                            <span className="text-slate-500">{tt('guardian_ram')}:</span>
                                            <span className="font-mono font-semibold text-slate-900">
                                                {guardianStatus.freeRamMb} / {guardianStatus.totalRamMb} MB
                                            </span>
                                        </div>
                                    )}
                                    {guardianStatus && guardianStatus.uptimeMinutes > 0 && (
                                        <div className="flex justify-between">
                                            <span className="text-slate-500">{tt('guardian_uptime')}:</span>
                                            <span className="font-mono font-semibold text-slate-900">{guardianStatus.uptimeMinutes}m</span>
                                        </div>
                                    )}
                                    <div className="flex justify-between">
                                        <span className="text-slate-500">{tt('guardian_usb')}:</span>
                                        <span className="font-mono font-semibold text-slate-900">
                                            {guardianStatus?.usbDevicesCount ?? nativeInfo?.usbPrinterCount ?? 0}
                                        </span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-slate-500">{tt('hw_bridge')}:</span>
                                        <span className={`font-semibold ${guardianStatus || nativeInfo ? 'text-emerald-700' : 'text-slate-600'}`}>
                                            {guardianStatus || nativeInfo ? `${tt('hw_bridge_connected')} v${guardianStatus?.appVersion || nativeInfo?.appVersion}` : tt('hw_bridge_browser')}
                                        </span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-slate-500">Wake Lock:</span>
                                        <span className="font-semibold text-slate-900">{wakeLockActive ? tt('wakelock_on') : 'Standard'}</span>
                                    </div>
                                </div>

                                <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={config.kioskPinLocked}
                                        onChange={e => updateConfig({ kioskPinLocked: e.target.checked })}
                                        className="rounded"
                                    />
                                    <span>{tt('kiosk_pin_lock_label')}</span>
                                </label>

                                <div className="p-3 rounded-xl border border-slate-200 bg-slate-50 space-y-2">
                                    <div className="flex items-center justify-between gap-2">
                                        <label className="text-xs font-semibold text-slate-800">
                                            {isEs ? 'Tope Offline SAF Tarjeta (USD):' : 'Offline Card SAF Max Cap (USD):'}
                                        </label>
                                        <input
                                            type="number"
                                            min="10"
                                            max="500"
                                            step="5"
                                            value={safLimitUsd}
                                            onChange={e => setSafLimitUsd(Math.max(10, Math.min(500, Number(e.target.value) || DEFAULT_OFFLINE_SAF_LIMIT_USD)))}
                                            className="w-24 h-8 px-2 rounded-lg border border-slate-300 bg-white text-right text-xs font-bold tabular-nums text-slate-900"
                                        />
                                    </div>
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="text-xs font-semibold text-slate-800">
                                            {isEs ? 'Escudo CA §512/§226.7 y Reloj Checador en Vivo:' : 'Live CA §512/§226.7 Shield & Time Clock:'}
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setSettingsOpen(false)
                                                setTimeClockInitialMode('TIMECLOCK')
                                                setTimeClockModalOpen(true)
                                            }}
                                            className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer"
                                        >
                                            {tt('open_timeclock_shield_btn')}
                                        </button>
                                    </div>
                                </div>

                                <div className="flex flex-wrap gap-2">
                                    <button
                                        type="button"
                                        onClick={() => void toggleBrowserFullscreen()}
                                        className="px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold flex items-center gap-1.5 cursor-pointer"
                                    >
                                        <Maximize2 size={13} /> {tt('hw_fullscreen')}
                                    </button>
                                    {nativeBridge?.enterKioskMode && (
                                        <button
                                            type="button"
                                            onClick={() => {
                                                nativeBridge.enterKioskMode?.()
                                                setNativeInfo(readNativeAndroidDeviceInfo())
                                            }}
                                            className="px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold flex items-center gap-1.5 cursor-pointer"
                                        >
                                            <Lock size={13} /> {tt('hw_enter_kiosk')}
                                        </button>
                                    )}
                                    {nativeBridge?.exitKioskMode && (
                                        <button
                                            type="button"
                                            onClick={() => {
                                                nativeBridge.exitKioskMode?.()
                                                setNativeInfo(readNativeAndroidDeviceInfo())
                                            }}
                                            className="px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold flex items-center gap-1.5 cursor-pointer"
                                        >
                                            <Unlock size={13} /> {tt('hw_exit_kiosk')}
                                        </button>
                                    )}
                                    {nativeBridge?.openServerConfigDialog && (
                                        <button
                                            type="button"
                                            onClick={() => nativeBridge.openServerConfigDialog?.()}
                                            className="px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold flex items-center gap-1.5 cursor-pointer"
                                        >
                                            <Server size={13} /> {tt('switch_mode_apk')}
                                        </button>
                                    )}
                                </div>

                                <div className="pt-3 border-t border-slate-200 space-y-2">
                                    <span className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                                        <Monitor size={14} className="text-red-600" /> {tt('device_mode_section')}
                                    </span>
                                    <p className="text-[11.5px] text-slate-500">{tt('device_mode_desc')}</p>
                                    <Link
                                        href={`/gavilan-pos/kds?store=${config.storeNumber}`}
                                        className="w-full py-2.5 px-3 rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-800 font-semibold flex items-center justify-center gap-1.5"
                                    >
                                        <Monitor size={14} /> {tt('switch_to_kds')}
                                    </Link>
                                    <div className="grid grid-cols-2 gap-2">
                                        <Link
                                            href={`/gavilan-pos/kds?station=DT_WINDOW&store=${config.storeNumber}`}
                                            className="py-2 px-2.5 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-950 text-[11px] font-semibold flex items-center justify-center gap-1 text-center"
                                        >
                                            <Car size={12} /> {tt('switch_to_dt_window')}
                                        </Link>
                                        <Link
                                            href={`/gavilan-pos/kds?station=DT_PREP&store=${config.storeNumber}`}
                                            className="py-2 px-2.5 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-950 text-[11px] font-semibold flex items-center justify-center gap-1 text-center"
                                        >
                                            <Car size={12} /> {tt('switch_to_dt_prep')}
                                        </Link>
                                    </div>
                                </div>

                                <Link
                                    href="/gavilan-pos"
                                    className="w-full py-2.5 px-3 rounded-xl border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-800 font-semibold flex items-center justify-center gap-1.5"
                                >
                                    <ExternalLink size={13} /> {tt('open_admin_suite')}
                                </Link>
                            </div>
                        </div>

                        <div className="p-4 border-t border-slate-200 bg-slate-50">
                            <button
                                type="button"
                                onClick={() => setSettingsOpen(false)}
                                className="w-full py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-semibold cursor-pointer"
                            >
                                {tt('save_close')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ===== WAVE 2: SHIFT REVIEW & CASH DRAWER MANAGEMENT MODAL ===== */}
            <CashDrawerShiftModal
                open={shiftModalOpen}
                onClose={() => setShiftModalOpen(false)}
                storeNumber={config.storeNumber}
                storeName={activeStore ? formatStoreDisplayName(activeStore.name) : `Sucursal ${config.storeNumber}`}
                terminalLabel={config.terminalLabel}
                businessDate={currentBusinessDate}
                orders={rawOrders}
                cashEvents={cashEvents}
                authHeaders={getPosAuthHeaders}
                onEventRecorded={ev => setCashEvents(prev => [ev, ...prev])}
                onTriggerDrawerKick={async () => {
                    if (config.printerTransport !== 'NONE') {
                        await runHardwareTest('DRAWER_ONLY')
                    }
                }}
            />

            {/* ===== WAVE 2: QUICK 86 / OUT-OF-STOCK MODAL ===== */}
            <Stock86QuickModal
                open={stock86Open}
                onClose={() => setStock86Open(false)}
                items={catalogItems}
                stockOverrides={stockOverrides}
                authHeaders={getPosAuthHeaders}
                onStockChanged={(guid, nextInStock) =>
                    setStockOverrides(prev => ({ ...prev, [guid]: nextInStock }))
                }
            />

            {/* ===== WAVE 2: HELD ORDERS (HOLD & FIRE) MODAL ===== */}
            {heldModalOpen && (
                <div className="fixed inset-0 z-[85] bg-slate-900/45 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                    <div className="w-full max-w-lg max-h-[82vh] bg-white rounded-2xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
                        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
                            <div className="flex items-center gap-2.5">
                                <div className="h-9 w-9 rounded-xl bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center">
                                    <PauseCircle size={18} />
                                </div>
                                <div>
                                    <h2 className="text-base font-bold text-slate-900">{tt('held_modal_title')}</h2>
                                    <p className="text-xs text-slate-500">{tt('held_modal_subtitle')}</p>
                                </div>
                            </div>
                            <button type="button" onClick={() => setHeldModalOpen(false)} className="h-9 w-9 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center cursor-pointer">
                                <X size={16} />
                            </button>
                        </div>
                        <div className="flex-1 overflow-y-auto p-4 space-y-2.5 text-xs">
                            {heldOrders.length === 0 ? (
                                <p className="py-10 text-center text-slate-500">{tt('held_empty')}</p>
                            ) : (
                                heldOrders.map(ord => {
                                    const ordKey = String(ord.id || ord.client_order_id || ord.order_number)
                                    const itemsList: any[] = Array.isArray(ord.items) ? ord.items : []
                                    const isBusy = firingOrderId === ordKey
                                    return (
                                        <div key={ordKey} className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                                            <div className="flex items-center justify-between gap-2">
                                                <div className="flex items-center gap-2">
                                                    <span className="text-sm font-extrabold text-slate-900 tabular-nums">#{ord.order_number}</span>
                                                    <span className="px-2 py-0.5 rounded bg-white border border-slate-300 text-[10.5px] font-bold text-slate-700">
                                                        {String(ord.dining_option || 'TO_GO').replace('_', ' ')}
                                                    </span>
                                                    <span className="font-semibold text-slate-700 truncate">{ord.customer_name}</span>
                                                </div>
                                                <span className="font-bold text-slate-900 tabular-nums">${Number(ord.total_amount || 0).toFixed(2)}</span>
                                            </div>
                                            <div className="space-y-0.5 text-[11.5px] text-slate-700">
                                                {itemsList.map((it, i) => (
                                                    <p key={i}>{it.qty || 1}x {it.name}</p>
                                                ))}
                                            </div>
                                            <button
                                                type="button"
                                                disabled={isBusy}
                                                onClick={() => void handleFireHeldOrder(ord)}
                                                className="w-full py-2.5 rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                                            >
                                                <Flame size={13} />
                                                <span>{isBusy ? '...' : tt('held_fire_now')}</span>
                                            </button>
                                        </div>
                                    )
                                })
                            )}
                        </div>
                    </div>
                </div>
            )}
            {/* ===== WAVE 3: CHECK LOOKUP / SAME-DAY VOID & REFUND / REPRINT MODAL ===== */}
            <CheckLookupRefundModal
                open={lookupModalOpen}
                onClose={() => setLookupModalOpen(false)}
                orders={rawOrders}
                storeNumber={config.storeNumber}
                requirePinForActions={!jobPerms.canVoidWithoutPin}
                authHeaders={getPosAuthHeaders(false)}
                onReprintOrder={handleLookupReprint}
                onVoidOrder={handleLookupVoid}
                onRefundOrder={handleLookupRefund}
            />

            {/* ===== WAVE 3: COMPLETE 16-SECTION MANAGER Z-REPORT + 4-STEP BLIND SHIFT REVIEW ===== */}
            <ZReportModal
                open={zReportModalOpen}
                onClose={() => setZReportModalOpen(false)}
                storeNumber={config.storeNumber}
                storeName={activeStore ? formatStoreDisplayName(activeStore.name) : `Sucursal ${config.storeNumber}`}
                businessDate={activeBusinessDate}
                orders={rawOrders}
                cashEvents={cashEvents}
                timeclockEntries={todayTimeclockEntries}
                removedItemsCount={removedItemsStats.count}
                removedItemsEstimatedUsd={removedItemsStats.estimatedUsd}
                terminalConfig={config}
                authHeaders={getPosAuthHeaders(false)}
                onSaveCloseout={handleSaveZReportCloseout}
            />

            {/* ===== WAVE 4: TOAST PASSCODE LOCK & CALIFORNIA TIME CLOCK ON STEROIDS ===== */}
            <TimeClockModal
                open={timeClockModalOpen}
                initialMode={timeClockInitialMode}
                lockReason={lockReason}
                onClose={() => {
                    if (timeClockInitialMode === 'PASSCODE_LOCK' && !activeCashierName) return
                    lastActivityAtRef.current = Date.now()
                    setTimeClockModalOpen(false)
                    try {
                        const url = new URL(window.location.href)
                        if (url.searchParams.has('openModal')) {
                            url.searchParams.delete('openModal')
                            window.history.replaceState({}, '', url.pathname + (url.search || ''))
                        }
                    } catch { /* ignore */ }
                }}
                storeNumber={config.storeNumber}
                storeName={activeStore ? formatStoreDisplayName(activeStore.name) : `Sucursal ${config.storeNumber}`}
                terminalLabel={config.terminalLabel}
                businessDate={activeBusinessDate}
                timeclockEntries={todayTimeclockEntries}
                terminalConfig={config}
                authHeaders={getPosAuthHeaders(false)}
                activeCashierName={activeCashierName}
                activeCashierJob={clockedInJob}
                isOnline={isOnline}
                onNetworkStatusChange={setIsOnline}
                onUnlockRegister={(empName, job) => {
                    lastActivityAtRef.current = Date.now()
                    setLockReason(null)
                    setActiveCashierName(empName)
                    setClockedInJob(job)
                    setTimeClockModalOpen(false)
                    try {
                        const url = new URL(window.location.href)
                        if (url.searchParams.has('openModal')) {
                            url.searchParams.delete('openModal')
                            window.history.replaceState({}, '', url.pathname + (url.search || ''))
                        }
                    } catch { /* ignore */ }
                    setTerminalNotice({
                        tone: 'ok',
                        text: tt('register_unlocked_banner', { name: empName, role: job }),
                    })
                }}
                onPunchSuccess={entry => {
                    setTimeclockEntries(prev => [entry, ...prev.filter(x => x.id !== entry.id)])
                }}
                onRefreshTimeclock={async () => {
                    await loadTerminalOverview()
                }}
            />

            {/* ===== WAVE 3: STRICT RBAC MANAGER PIN ELEVATION MODAL ===== */}
            {rbacPinGate && (
                <div className="fixed inset-0 z-[90] bg-slate-900/45 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                    <div className="w-full max-w-sm bg-white rounded-2xl border border-slate-200 p-5 shadow-2xl space-y-4">
                        <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                            <div className="flex items-center gap-2">
                                <span className="p-2 rounded-xl bg-red-50 border border-red-200 text-red-600"><KeyRound size={16} /></span>
                                <h3 className="text-sm font-bold text-slate-900">
                                    {rbacPinGate.kind === 'Z_REPORT'
                                        ? (isEs ? 'PIN de Gerente — Reporte Z' : 'Manager PIN — Z-Report')
                                        : (isEs ? 'PIN de Gerente — Elevar Puesto RBAC' : 'Manager PIN — Elevate RBAC Role')}
                                </h3>
                            </div>
                            <button type="button" onClick={() => setRbacPinGate(null)} className="h-8 w-8 rounded-lg border border-slate-200 flex items-center justify-center text-slate-600 cursor-pointer">
                                <X size={15} />
                            </button>
                        </div>
                        <p className="text-xs text-slate-600">
                            {rbacPinGate.kind === 'Z_REPORT'
                                ? (isEs ? 'El puesto actual (Cajero) no tiene permiso para abrir el Reporte Z sin PIN de Gerente.' : 'Current clocked-in Cashier role requires Manager PIN to open Z-Report.')
                                : (isEs ? `Se requiere PIN verificado para cambiar el puesto ponchado a ${rbacPinGate.targetJob}.` : `Verified Manager PIN required to switch clocked-in job to ${rbacPinGate.targetJob}.`)}
                        </p>
                        <input
                            type="password"
                            inputMode="numeric"
                            value={rbacPinInput}
                            onChange={e => setRbacPinInput(e.target.value.replace(/\D/g, '').slice(0, 8))}
                            placeholder="••••"
                            className="w-full h-11 px-3 rounded-xl border border-slate-300 bg-white text-center text-lg font-bold tracking-widest text-slate-900"
                        />
                        {rbacPinError && <p className="text-xs font-semibold text-rose-700">{rbacPinError}</p>}
                        <div className="flex gap-2">
                            <button type="button" onClick={() => setRbacPinGate(null)} className="flex-1 h-10 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer">
                                {isEs ? 'Cancelar' : 'Cancel'}
                            </button>
                            <button type="button" disabled={rbacPinBusy} onClick={() => void handleConfirmRbacPinGate()} className="flex-1 h-10 rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-xs font-bold cursor-pointer">
                                {rbacPinBusy ? (isEs ? 'Verificando...' : 'Verifying...') : (isEs ? 'Autorizar' : 'Authorize')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ===== WAVE 3: GIFT CARD (8627...) LOAD MODAL ($5-$250, NO DISCOUNT) ===== */}
            {giftCardModalOpen && (
                <div className="fixed inset-0 z-[88] bg-slate-900/45 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                    <div className="w-full max-w-md bg-white rounded-2xl border border-slate-200 p-5 shadow-2xl space-y-4">
                        <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                            <div className="flex items-center gap-2">
                                <span className="p-2 rounded-xl bg-red-50 border border-red-200 text-red-600"><Gift size={17} /></span>
                                <div>
                                    <h3 className="text-sm font-bold text-slate-900">
                                        {isEs ? 'Vender / Recargar Gift Card Tacos Gavilan' : 'Load / Issue Tacos Gavilan Gift Card'}
                                    </h3>
                                    <p className="text-[11px] text-slate-500">
                                        {isEs ? 'Prefijo 8627 (16 dígitos) · Límites $5–$250 · 0% Descuento' : '8627 Prefix (16 digits) · $5–$250 Limits · Non-Discountable'}
                                    </p>
                                </div>
                            </div>
                            <button type="button" onClick={() => setGiftCardModalOpen(false)} className="h-8 w-8 rounded-lg border border-slate-200 flex items-center justify-center text-slate-600 hover:bg-slate-50 cursor-pointer">
                                <X size={15} />
                            </button>
                        </div>

                        <div className="space-y-3">
                            <div>
                                <label className="block text-xs font-semibold text-slate-700 mb-1">
                                    {isEs ? 'Número de Tarjeta (16 dígitos)' : 'Card Number (16 digits)'}
                                </label>
                                <input
                                    type="text"
                                    inputMode="numeric"
                                    value={giftCardNumberInput}
                                    onChange={e => setGiftCardNumberInput(e.target.value.replace(/\D/g, '').slice(0, 16))}
                                    placeholder="8627000012345678"
                                    className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white font-mono text-sm font-bold tracking-wider text-slate-900"
                                />
                            </div>
                            <div>
                                <label className="block text-xs font-semibold text-slate-700 mb-1">
                                    {isEs ? 'Monto de Carga USD ($5.00 – $250.00)' : 'Load Amount USD ($5.00 – $250.00)'}
                                </label>
                                <div className="grid grid-cols-5 gap-1.5 mb-2">
                                    {[10, 25, 50, 100, 250].map(v => (
                                        <button
                                            key={v}
                                            type="button"
                                            onClick={() => setGiftCardLoadAmount(v.toFixed(2))}
                                            className="h-9 rounded-lg border border-slate-300 bg-white hover:bg-red-50 hover:border-red-400 text-xs font-bold tabular-nums text-slate-800 cursor-pointer"
                                        >
                                            ${v}
                                        </button>
                                    ))}
                                </div>
                                <input
                                    type="number"
                                    step="1"
                                    min={GIFT_CARD_MIN_USD}
                                    max={GIFT_CARD_MAX_USD}
                                    value={giftCardLoadAmount}
                                    onChange={e => setGiftCardLoadAmount(e.target.value)}
                                    className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-sm font-bold tabular-nums text-slate-900"
                                />
                            </div>
                            {giftCardError && <p className="text-xs font-semibold text-rose-700">{giftCardError}</p>}
                        </div>

                        <div className="flex gap-2">
                            <button type="button" onClick={() => setGiftCardModalOpen(false)} className="flex-1 h-10 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer">
                                {isEs ? 'Cancelar' : 'Cancel'}
                            </button>
                            <button type="button" onClick={handleAddGiftCardToCart} className="flex-1 h-10 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer">
                                {isEs ? 'Agregar al Ticket' : 'Add to Ticket'}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
