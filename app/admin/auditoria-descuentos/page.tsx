/**
 * @module app/admin/auditoria-descuentos/page
 * @description Orquestador principal (delgado) del módulo **Auditoría de Descuentos** de **Tacos Gavilan**.
 *              Coordina filtros, KPIs ejecutivos, pestañas analíticas (Resumen, Por Motivo, Por Cajero,
 *              Doble Descuento, Transacciones y Radar 15 Días), sincronización con Toast POS, exportación
 *              CSV segura y modales de drill-down / recibo térmico imprimible / guía C.O.R.E.
 *
 * @businessRules
 * - Día laboral en `America/Los_Angeles` de `06:00 AM` a `05:59 AM` del día siguiente (`getTodayBusinessDateLA`).
 * - Moneda estrictamente **USD** (`$1,234.56`), fechas visibles **MM/DD/YYYY**, nombres de sucursal limpios A–Z sin `#`.
 * - Cero lecturas directas de `sales_discounts_log` desde el navegador: TODO se obtiene vía `/api/discounts/audit`
 *   (protección Supabase `ci_small` 2 GB RAM, sin bucles de 16 días ni `SELECT *`).
 * - Preserva enlaces profundos del Dashboard (`?startDate=...&endDate=...&store=...`), aceptando tanto
 *   `store_name` limpio/crudo como Toast External GUID (`external_id`) sin provocar carreras de doble petición.
 * - Correcciones históricas integradas en el motor compartido del servidor (`lib/discounts/toast-discount-engine.ts`):
 *   #940 Lynwood (doble descuento real), #285 West Covina (Taco Tuesday multi-ítem), #141 West Covina (fantasma),
 *   #1160 LA Central (reemplazado), #696 Santa Ana (suprimido) y #402 Hollywood (paridad tabla vs. modal).
 * - El Radar de Riesgos de 15 Días se muestra inline con *banner* descartable (cero modal bloqueante al cargar).
 * - Sincronización Toast (`POST /api/sync-discounts`) acotada a `<= 7` días secuenciales.
 *
 * @dataFlow
 * - `GET /api/discounts/audit?mode=summary|double|radar|transactions|export` -> componentes `components/descuentos/*`.
 * - `POST /api/sync-discounts` -> actualización atómica RPC -> recarga de vistas.
 * - `GET /api/toast-order-detail?guid=...&storeId=...` -> `ReceiptDetailModal` (`discountAudit` multi-cheque).
 *
 * @notes
 * - Envuelto en `<Suspense fallback={<SurpriseLoader fullScreen ... />}>` para compatibilidad con `useSearchParams()`.
 * - Cero `alert()`, cero `confirm()`, cero `<style jsx global>`, cero `bg-slate-900` en botones/inputs/tfoot claros.
 * - Concurrencia de red acotada a `<= 2` peticiones simultáneas con `AbortController` y contador de secuencia.
 */

'use client'

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import {
    AlertTriangle,
    Clock,
    FileSpreadsheet,
    Info,
    Loader2,
    Printer,
    RefreshCw,
    X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { SurpriseLoader } from '@/components/SurpriseLoader'
import DiscountsFilterBar from '@/components/descuentos/DiscountsFilterBar'
import DiscountsKpiStrip from '@/components/descuentos/DiscountsKpiStrip'
import DiscountsOverviewTab from '@/components/descuentos/DiscountsOverviewTab'
import {
    ByCashierTable,
    ByReasonTable,
    DoubleDiscountsTable,
    TransactionsTable,
    type DoubleSeverityFilter,
} from '@/components/descuentos/DiscountsTablesTabs'
import { RiskRadarTab } from '@/components/descuentos/RiskRadarTab'
import { CoreGuideDrawer } from '@/components/descuentos/CoreGuideDrawer'
import { DrillDownModal } from '@/components/descuentos/DrillDownModal'
import { ReceiptDetailModal } from '@/components/descuentos/ReceiptDetailModal'
import type {
    AllowedStoreOption,
    DiscountAuditSummaryResponse,
    DiscountStoreSummary,
    DoubleDiscountResponse,
    DoubleDiscountTicket,
    ExportType,
    FeedbackBanner,
    FocusValue,
    RiskRadarEntry,
    RiskRadarResponse,
    SyncDiscountsResponse,
    TabId,
    ToastOrderDetailResponse,
    TransactionRow,
    TransactionsCursor,
    TransactionsResponse,
} from '@/components/descuentos/types'
import {
    cleanStoreName,
    countInclusiveDays,
    formatUsd,
    getTodayBusinessDateLA,
    isValidIsoYmd,
    shiftIsoDate,
} from '@/components/descuentos/utils'

const STRICT_GUID_RE = /^[a-f0-9-]{8,64}$/i
const DOUBLE_PAGE_SIZE = 50
const TX_PAGE_SIZE = 50

interface ActiveDrillDown {
    title: string
    subtitle?: string
    startDate: string
    endDate: string
    storeId: string
    focus: string
    initialSearch?: string
}

interface ActiveReceipt {
    open: boolean
    loading: boolean
    error: string | null
    checkId: string | null
    orderId: string | null
    storeId: string | null
    storeName: string | null
    fallbackCashier: string | null
    data: ToastOrderDetailResponse | null
}

function getErrMsg(err: unknown, fallback: string): string {
    if (err instanceof Error && err.message) return err.message
    return fallback
}

function AuditoriaDescuentosContent() {
    const { t } = useLanguage()
    const urlParams = useSearchParams()
    const todayLA = useMemo(() => getTodayBusinessDateLA(), [])

    // Initial URL params (preserves Dashboard deep-links: ?startDate=...&endDate=...&store=...)
    const initialStart = useMemo(() => {
        const s = urlParams.get('startDate')
        return s && isValidIsoYmd(s) ? s : todayLA
    }, [urlParams, todayLA])

    const initialEnd = useMemo(() => {
        const e = urlParams.get('endDate')
        return e && isValidIsoYmd(e) ? e : initialStart
    }, [urlParams, initialStart])

    const urlStoreRaw = useMemo(() => (urlParams.get('store') || '').trim(), [urlParams])

    // If URL store param is already a Toast GUID, use it immediately (zero double-fetch).
    // If it's a raw store_name, wait for scope.allowedStores from first summary response before resolving.
    const pendingStoreNameRef = useRef<string | null>(
        urlStoreRaw && urlStoreRaw !== 'all' && !STRICT_GUID_RE.test(urlStoreRaw)
            ? urlStoreRaw
            : null
    )

    const [period, setPeriod] = useState<string>(() =>
        urlParams.get('startDate') && urlParams.get('endDate') ? 'custom' : 'today'
    )
    const [startDate, setStartDate] = useState<string>(initialStart)
    const [endDate, setEndDate] = useState<string>(initialEnd)
    const [storeId, setStoreId] = useState<string>(() =>
        urlStoreRaw && STRICT_GUID_RE.test(urlStoreRaw) ? urlStoreRaw : 'all'
    )
    const [focus, setFocus] = useState<FocusValue>('all')
    const [search, setSearch] = useState<string>('')
    const [activeTab, setActiveTab] = useState<TabId>('overview')
    const [refreshTick, setRefreshTick] = useState<number>(0)

    // Feedback & UI state
    const [feedback, setFeedback] = useState<FeedbackBanner | null>(null)
    const [guideOpen, setGuideOpen] = useState<boolean>(false)
    const [radarBannerDismissed, setRadarBannerDismissed] = useState<boolean>(false)
    const [syncing, setSyncing] = useState<boolean>(false)
    const [exporting, setExporting] = useState<boolean>(false)

    // Summary state
    const [summary, setSummary] = useState<DiscountAuditSummaryResponse | null>(null)
    const [summaryLoading, setSummaryLoading] = useState<boolean>(false)
    const [allowedStores, setAllowedStores] = useState<AllowedStoreOption[]>([])
    const [storeLocked, setStoreLocked] = useState<boolean>(false)

    // Double discount state
    const [doubleTickets, setDoubleTickets] = useState<DoubleDiscountTicket[]>([])
    const [doubleTotalCount, setDoubleTotalCount] = useState<number>(0)
    const [doubleLoaded, setDoubleLoaded] = useState<boolean>(false)
    const [doubleLoading, setDoubleLoading] = useState<boolean>(false)
    const [doubleError, setDoubleError] = useState<string | null>(null)
    const [doublePage, setDoublePage] = useState<number>(0)
    const [doubleSeverity, setDoubleSeverity] = useState<DoubleSeverityFilter>('ALL')

    // Risk Radar 15-day state
    const [radarEntries, setRadarEntries] = useState<RiskRadarEntry[]>([])
    const [radarDays, setRadarDays] = useState<number>(15)
    const [radarLoaded, setRadarLoaded] = useState<boolean>(false)
    const [radarLoading, setRadarLoading] = useState<boolean>(false)
    const [radarError, setRadarError] = useState<string | null>(null)

    // Transactions state (shared preview <= 15 on Overview + keyset ledger on Transactions tab)
    const [txItems, setTxItems] = useState<TransactionRow[]>([])
    const [txCursor, setTxCursor] = useState<TransactionsCursor | null>(null)
    const [txHasMore, setTxHasMore] = useState<boolean>(false)
    const [txLoading, setTxLoading] = useState<boolean>(false)
    const [txLoadingMore, setTxLoadingMore] = useState<boolean>(false)
    const [txError, setTxError] = useState<string | null>(null)
    const [txSortBy, setTxSortBy] = useState<string>('business_date')
    const [txSortDir, setTxSortDir] = useState<'asc' | 'desc'>('desc')
    const txSortRef = useRef<{ sortBy: string; sortDir: 'asc' | 'desc' }>({
        sortBy: 'business_date',
        sortDir: 'desc',
    })

    // Modals
    const [drillDown, setDrillDown] = useState<ActiveDrillDown | null>(null)
    const [receipt, setReceipt] = useState<ActiveReceipt>({
        open: false,
        loading: false,
        error: null,
        checkId: null,
        orderId: null,
        storeId: null,
        storeName: null,
        fallbackCashier: null,
        data: null,
    })

    // Sequence + AbortController refs to prevent stale-response races
    const summaryAbortRef = useRef<AbortController | null>(null)
    const doubleAbortRef = useRef<AbortController | null>(null)
    const radarAbortRef = useRef<AbortController | null>(null)
    const txAbortRef = useRef<AbortController | null>(null)
    const receiptAbortRef = useRef<AbortController | null>(null)
    const dataSeqRef = useRef<number>(0)
    const txSeqRef = useRef<number>(0)
    const radarSeqRef = useRef<number>(0)
    const doubleSeqRef = useRef<number>(0)
    const receiptSeqRef = useRef<number>(0)

    const isMultiDay = startDate !== endDate
    const rangeDays = countInclusiveDays(startDate, endDate)

    // Wait briefly only if URL had a raw store name we still need to match against scope.allowedStores
    const fetchSummary = useCallback(
        async (signal: AbortSignal, seq: number): Promise<boolean> => {
            setSummaryLoading(true)
            try {
                const params = new URLSearchParams({
                    mode: 'summary',
                    startDate,
                    endDate,
                    storeId: storeId || 'all',
                    focus: focus || 'all',
                })
                if (search) params.set('search', search.slice(0, 80))

                const res = await fetch(`/api/discounts/audit?${params.toString()}`, {
                    cache: 'no-store',
                    signal,
                })
                const json = (await res.json().catch(() => ({}))) as Partial<DiscountAuditSummaryResponse> & {
                    error?: string
                }
                if (seq !== dataSeqRef.current) return false
                if (!res.ok || !json.ok) {
                    throw new Error(json.error || t('descuentos.error_loading'))
                }

                const stores = Array.isArray(json.scope?.allowedStores)
                    ? json.scope!.allowedStores
                    : []
                setAllowedStores(stores)
                const locked = json.scope?.mode === 'store' && stores.length === 1
                setStoreLocked(locked)

                // Normalize raw ?store=<name> deep-link exactly once against authorized store list
                if (pendingStoreNameRef.current && stores.length > 0) {
                    const target = cleanStoreName(pendingStoreNameRef.current).toLowerCase()
                    const matched = stores.find(
                        s =>
                            s.id.toLowerCase() === target ||
                            cleanStoreName(s.name).toLowerCase() === target ||
                            s.name.toLowerCase().trim() === pendingStoreNameRef.current!.toLowerCase().trim()
                    )
                    pendingStoreNameRef.current = null
                    if (matched && matched.id !== storeId) {
                        setStoreId(matched.id)
                        return false
                    }
                } else if (locked && stores[0] && storeId !== stores[0].id) {
                    setStoreId(stores[0].id)
                    return false
                }

                setSummary(json as DiscountAuditSummaryResponse)
                return true
            } catch (err) {
                if ((err as { name?: string })?.name === 'AbortError') return false
                if (seq === dataSeqRef.current) {
                    setFeedback({ tone: 'error', message: getErrMsg(err, t('descuentos.error_loading')) })
                }
                return false
            } finally {
                if (seq === dataSeqRef.current) setSummaryLoading(false)
            }
        },
        [startDate, endDate, storeId, focus, search, t]
    )

    const fetchDouble = useCallback(
        async (signal: AbortSignal, page: number) => {
            const seq = ++doubleSeqRef.current
            setDoubleLoading(true)
            setDoubleError(null)
            try {
                const params = new URLSearchParams({
                    mode: 'double',
                    startDate,
                    endDate,
                    storeId: storeId || 'all',
                    focus: focus || 'all',
                    limit: String(DOUBLE_PAGE_SIZE),
                    offset: String(page * DOUBLE_PAGE_SIZE),
                })
                if (search) params.set('search', search.slice(0, 80))

                const res = await fetch(`/api/discounts/audit?${params.toString()}`, {
                    cache: 'no-store',
                    signal,
                })
                const json = (await res.json().catch(() => ({}))) as Partial<DoubleDiscountResponse> & {
                    error?: string
                }
                if (seq !== doubleSeqRef.current) return
                if (!res.ok || !json.ok) {
                    throw new Error(json.error || t('descuentos.error_loading'))
                }
                setDoubleTickets(Array.isArray(json.tickets) ? json.tickets : [])
                setDoubleTotalCount(typeof json.totalCount === 'number' ? json.totalCount : 0)
                setDoubleLoaded(true)
            } catch (err) {
                if ((err as { name?: string })?.name === 'AbortError') return
                if (seq === doubleSeqRef.current) {
                    setDoubleError(getErrMsg(err, t('descuentos.error_loading')))
                }
            } finally {
                if (seq === doubleSeqRef.current) setDoubleLoading(false)
            }
        },
        [startDate, endDate, storeId, focus, search, t]
    )

    const fetchRadar = useCallback(
        async (signal: AbortSignal) => {
            const seq = ++radarSeqRef.current
            setRadarLoading(true)
            setRadarError(null)
            try {
                const params = new URLSearchParams({
                    mode: 'radar',
                    endDate,
                    days: '15',
                    storeId: storeId || 'all',
                })
                const res = await fetch(`/api/discounts/audit?${params.toString()}`, {
                    cache: 'no-store',
                    signal,
                })
                const json = (await res.json().catch(() => ({}))) as Partial<RiskRadarResponse> & {
                    error?: string
                }
                if (seq !== radarSeqRef.current) return
                if (!res.ok || !json.ok) {
                    throw new Error(json.error || t('descuentos.error_loading'))
                }
                setRadarEntries(Array.isArray(json.entries) ? json.entries : [])
                setRadarDays(typeof json.days === 'number' ? json.days : 15)
                setRadarLoaded(true)
            } catch (err) {
                if ((err as { name?: string })?.name === 'AbortError') return
                if (seq === radarSeqRef.current) {
                    setRadarError(getErrMsg(err, t('descuentos.error_loading')))
                }
            } finally {
                if (seq === radarSeqRef.current) setRadarLoading(false)
            }
        },
        [endDate, storeId, t]
    )

    const fetchTransactions = useCallback(
        async (
            cursor: TransactionsCursor | null,
            append: boolean,
            signal?: AbortSignal,
            sortOverride?: { sortBy: string; sortDir: 'asc' | 'desc' }
        ) => {
            const seq = ++txSeqRef.current
            if (append) setTxLoadingMore(true)
            else setTxLoading(true)
            setTxError(null)
            const activeSort = sortOverride ?? txSortRef.current
            try {
                // Clamp transactions window to <= 31 days per server contract
                const txStart = rangeDays > 31 ? shiftIsoDate(endDate, -30) : startDate
                const params = new URLSearchParams({
                    mode: 'transactions',
                    startDate: txStart,
                    endDate,
                    storeId: storeId || 'all',
                    focus: focus || 'all',
                    sortBy: activeSort.sortBy,
                    sortDir: activeSort.sortDir,
                    limit: String(TX_PAGE_SIZE),
                })
                if (search) params.set('search', search.slice(0, 80))
                if (cursor) {
                    params.set('cursorDate', cursor.date)
                    params.set('cursorId', cursor.id)
                }

                const res = await fetch(`/api/discounts/audit?${params.toString()}`, {
                    cache: 'no-store',
                    signal,
                })
                const json = (await res.json().catch(() => ({}))) as Partial<TransactionsResponse> & {
                    error?: string
                }
                if (seq !== txSeqRef.current) return
                if (!res.ok || !json.ok) {
                    throw new Error(json.error || t('descuentos.error_loading'))
                }
                const fetched = Array.isArray(json.items) ? json.items : []
                setTxItems(prev => {
                    if (!append) return fetched
                    const seen = new Set(prev.map(i => i.id))
                    return [...prev, ...fetched.filter(i => !seen.has(i.id))]
                })
                setTxCursor(json.nextCursor ?? null)
                setTxHasMore(Boolean(json.hasMore))
            } catch (err) {
                if ((err as { name?: string })?.name === 'AbortError') return
                if (seq === txSeqRef.current) {
                    setTxError(getErrMsg(err, t('descuentos.error_loading')))
                }
            } finally {
                if (seq === txSeqRef.current) {
                    setTxLoading(false)
                    setTxLoadingMore(false)
                }
            }
        },
        [startDate, endDate, rangeDays, storeId, focus, search, t]
    )

    // Primary staged loader: concurrency strictly <= 2 (protects Supabase ci_small 2 GB RAM)
    useEffect(() => {
        summaryAbortRef.current?.abort()
        doubleAbortRef.current?.abort()
        txAbortRef.current?.abort()

        const sumCtrl = new AbortController()
        const dblCtrl = new AbortController()
        const txCtrl = new AbortController()
        summaryAbortRef.current = sumCtrl
        doubleAbortRef.current = dblCtrl
        txAbortRef.current = txCtrl

        const seq = ++dataSeqRef.current

        const run = async () => {
            const ok = await fetchSummary(sumCtrl.signal, seq)
            if (!ok || sumCtrl.signal.aborted || seq !== dataSeqRef.current) return
            await Promise.all([
                fetchDouble(dblCtrl.signal, 0),
                fetchTransactions(null, false, txCtrl.signal),
            ])
        }

        void run()
        return () => {
            sumCtrl.abort()
            dblCtrl.abort()
            txCtrl.abort()
        }
    }, [fetchSummary, fetchDouble, fetchTransactions, refreshTick])

    // Radar 15-day loader (1 single indexed call per endDate / storeId / refresh)
    useEffect(() => {
        radarAbortRef.current?.abort()
        const ctrl = new AbortController()
        radarAbortRef.current = ctrl
        void fetchRadar(ctrl.signal)
        return () => ctrl.abort()
    }, [fetchRadar, refreshTick])

    // Re-fetch double tickets on page change (> 0)
    const handleDoublePageChange = useCallback(
        (nextPage: number) => {
            setDoublePage(nextPage)
            doubleAbortRef.current?.abort()
            const ctrl = new AbortController()
            doubleAbortRef.current = ctrl
            void fetchDouble(ctrl.signal, nextPage)
        },
        [fetchDouble]
    )

    // Reset double page when core filters change
    useEffect(() => {
        setDoublePage(0)
    }, [startDate, endDate, storeId, focus, search])

    const handleDateChange = useCallback((nextPeriod: string, nextStart: string, nextEnd: string) => {
        if (!isValidIsoYmd(nextStart) || !isValidIsoYmd(nextEnd)) return
        setPeriod(nextPeriod)
        setStartDate(nextStart)
        setEndDate(nextEnd)
    }, [])

    const handleShiftDate = useCallback(
        (deltaDays: number) => {
            const span = Math.max(0, countInclusiveDays(startDate, endDate) - 1)
            const nextEnd = shiftIsoDate(endDate, deltaDays)
            if (nextEnd > todayLA) return
            const nextStart = shiftIsoDate(nextEnd, -span)
            setPeriod('custom')
            setStartDate(nextStart)
            setEndDate(nextEnd)
        },
        [startDate, endDate, todayLA]
    )

    const handleResetFilters = useCallback(() => {
        setPeriod('today')
        setStartDate(todayLA)
        setEndDate(todayLA)
        if (!storeLocked) setStoreId('all')
        setFocus('all')
        setSearch('')
        setDoubleSeverity('ALL')
        setDoublePage(0)
        setFeedback(null)
    }, [todayLA, storeLocked])

    const handleRefresh = useCallback(() => {
        setFeedback(null)
        setRefreshTick(n => n + 1)
    }, [])

    const handleSyncToast = useCallback(async () => {
        if (syncing) return
        if (rangeDays > 7) {
            setFeedback({ tone: 'warning', message: t('descuentos.sync_range_limit') })
            return
        }
        setSyncing(true)
        setFeedback(null)
        try {
            const body: Record<string, string> =
                startDate === endDate ? { date: startDate } : { startDate, endDate }
            if (storeId && storeId !== 'all') body.storeId = storeId

            const res = await fetch('/api/sync-discounts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
            const json = (await res.json().catch(() => ({}))) as SyncDiscountsResponse
            if (!res.ok || json.ok === false || json.success === false) {
                throw new Error(json.error || t('descuentos.sync_error'))
            }

            if (json.partial || (json.storesFailed && json.storesFailed.length > 0)) {
                setFeedback({
                    tone: 'warning',
                    message: `${t('descuentos.sync_partial')} (${json.storesSynced ?? 0} ${t('descuentos.top_stores_count')} · ${json.storesFailed?.length ?? 0} ! · ${json.totalInserted ?? 0})`,
                })
            } else {
                setFeedback({
                    tone: 'success',
                    message: `${t('descuentos.sync_success')} (${json.storesSynced ?? 0} ${t('descuentos.top_stores_count')} · ${json.totalInserted ?? 0})`,
                })
            }
            setRefreshTick(n => n + 1)
        } catch (err) {
            setFeedback({
                tone: 'error',
                message: getErrMsg(err, t('descuentos.sync_error')),
            })
        } finally {
            setSyncing(false)
        }
    }, [syncing, rangeDays, startDate, endDate, storeId, t])

    const handleExportCsv = useCallback(
        async (exportType: ExportType) => {
            if (exporting) return
            setExporting(true)
            setFeedback(null)
            try {
                const isTxRange = exportType === 'transactions'
                const expStart = isTxRange && rangeDays > 31 ? shiftIsoDate(endDate, -30) : startDate
                const params = new URLSearchParams({
                    mode: 'export',
                    exportType,
                    startDate: expStart,
                    endDate,
                    storeId: storeId || 'all',
                    focus: focus || 'all',
                })
                if (search) params.set('search', search.slice(0, 80))

                const res = await fetch(`/api/discounts/audit?${params.toString()}`, {
                    cache: 'no-store',
                })
                if (!res.ok) {
                    const errJson = (await res.json().catch(() => ({}))) as { error?: string }
                    throw new Error(errJson.error || t('descuentos.error_loading'))
                }
                const blob = await res.blob()
                const url = URL.createObjectURL(blob)
                const link = document.createElement('a')
                link.href = url
                link.download = `tacos-gavilan-discounts-${exportType}-${expStart}_${endDate}.csv`
                document.body.appendChild(link)
                link.click()
                document.body.removeChild(link)
                setTimeout(() => URL.revokeObjectURL(url), 1000)
            } catch (err) {
                setFeedback({
                    tone: 'error',
                    message: getErrMsg(err, t('descuentos.error_loading')),
                })
            } finally {
                setExporting(false)
            }
        },
        [exporting, rangeDays, startDate, endDate, storeId, focus, search, t]
    )

    const openReceipt = useCallback(
        async (target: {
            orderId: string | null
            checkId: string | null
            storeId: string
            storeName: string
            cashier?: string | null
        }) => {
            receiptAbortRef.current?.abort()
            const seq = ++receiptSeqRef.current

            if (!target.orderId || !target.storeId) {
                setReceipt({
                    open: true,
                    loading: false,
                    error: null,
                    checkId: target.checkId,
                    orderId: target.orderId,
                    storeId: target.storeId,
                    storeName: target.storeName,
                    fallbackCashier: target.cashier || null,
                    data: null,
                })
                return
            }

            const ctrl = new AbortController()
            receiptAbortRef.current = ctrl
            setReceipt({
                open: true,
                loading: true,
                error: null,
                checkId: target.checkId,
                orderId: target.orderId,
                storeId: target.storeId,
                storeName: target.storeName,
                fallbackCashier: target.cashier || null,
                data: null,
            })

            try {
                const res = await fetch(
                    `/api/toast-order-detail?guid=${encodeURIComponent(target.orderId)}&storeId=${encodeURIComponent(target.storeId)}`,
                    { cache: 'no-store', signal: ctrl.signal }
                )
                const json = (await res.json().catch(() => ({}))) as ToastOrderDetailResponse
                if (seq !== receiptSeqRef.current) return
                if (!res.ok) {
                    throw new Error(json.error || t('descuentos.receipt_error'))
                }
                setReceipt(prev => ({ ...prev, loading: false, data: json }))
            } catch (err) {
                if ((err as { name?: string })?.name === 'AbortError') return
                if (seq === receiptSeqRef.current) {
                    setReceipt(prev => ({
                        ...prev,
                        loading: false,
                        error: getErrMsg(err, t('descuentos.receipt_error')),
                    }))
                }
            }
        },
        [t]
    )

    const closeReceipt = useCallback(() => {
        receiptAbortRef.current?.abort()
        setReceipt(prev => ({ ...prev, open: false }))
    }, [])

    const handleOpenReceiptFromTx = useCallback(
        (row: TransactionRow) => {
            void openReceipt({
                orderId: row.orderId,
                checkId: row.checkId,
                storeId: row.storeId,
                storeName: row.storeName,
                cashier: row.serverName || row.approverName,
            })
        },
        [openReceipt]
    )

    const handleOpenReceiptFromDouble = useCallback(
        (ticket: DoubleDiscountTicket) => {
            void openReceipt({
                orderId: ticket.orderId,
                checkId: ticket.checkId,
                storeId: ticket.storeId,
                storeName: ticket.storeName,
                cashier: ticket.cashier,
            })
        },
        [openReceipt]
    )

    const handleSelectStore = useCallback(
        (store: DiscountStoreSummary) => {
            setDrillDown({
                title: `${t('descuentos.modal_title_store')}: ${cleanStoreName(store.storeName)}`,
                subtitle: formatUsd(store.amount),
                startDate: rangeDays > 31 ? shiftIsoDate(endDate, -30) : startDate,
                endDate,
                storeId: store.storeId,
                focus,
            })
        },
        [t, rangeDays, startDate, endDate, focus]
    )

    const handleSelectReason = useCallback(
        (reasonName: string) => {
            setDrillDown({
                title: `${t('descuentos.modal_title_reason')}: ${reasonName}`,
                startDate: rangeDays > 31 ? shiftIsoDate(endDate, -30) : startDate,
                endDate,
                storeId,
                focus: reasonName,
            })
        },
        [t, rangeDays, startDate, endDate, storeId]
    )

    const handleSelectCashier = useCallback(
        (cashierName: string) => {
            setDrillDown({
                title: `${t('descuentos.modal_title_employee')}: ${cashierName}`,
                startDate: rangeDays > 31 ? shiftIsoDate(endDate, -30) : startDate,
                endDate,
                storeId,
                focus,
                initialSearch: cashierName,
            })
        },
        [t, rangeDays, startDate, endDate, storeId, focus]
    )

    const handleSelectCashierReason = useCallback(
        (cashierName: string, reasonName: string) => {
            setDrillDown({
                title: `${cashierName} · ${reasonName}`,
                startDate: rangeDays > 31 ? shiftIsoDate(endDate, -30) : startDate,
                endDate,
                storeId,
                focus: reasonName,
                initialSearch: cashierName,
            })
        },
        [rangeDays, startDate, endDate, storeId]
    )

    const handleViewRadarCashier = useCallback(
        (entry: RiskRadarEntry) => {
            const winStart = shiftIsoDate(endDate, -(Math.max(1, radarDays) - 1))
            setDrillDown({
                title: `${t('descuentos.modal_title_employee')}: ${entry.cashier}`,
                subtitle: `${cleanStoreName(entry.highestStore)} · ${formatUsd(entry.totalAmount)}`,
                startDate: winStart,
                endDate,
                storeId: 'all',
                focus: 'all',
                initialSearch: entry.cashier,
            })
        },
        [endDate, radarDays, t]
    )

    const handleTxSortChange = useCallback(
        (col: string) => {
            const cur = txSortRef.current
            const nextDir: 'asc' | 'desc' =
                cur.sortBy === col
                    ? cur.sortDir === 'asc'
                        ? 'desc'
                        : 'asc'
                    : col === 'discount_amount' || col === 'business_date'
                      ? 'desc'
                      : 'asc'
            const nextSort = { sortBy: col, sortDir: nextDir }
            txSortRef.current = nextSort
            setTxSortBy(nextSort.sortBy)
            setTxSortDir(nextSort.sortDir)
            txAbortRef.current?.abort()
            const ctrl = new AbortController()
            txAbortRef.current = ctrl
            void fetchTransactions(null, false, ctrl.signal, nextSort)
        },
        [fetchTransactions]
    )

    const handleLoadMoreTx = useCallback(() => {
        if (!txHasMore || !txCursor || txLoadingMore) return
        txAbortRef.current?.abort()
        const ctrl = new AbortController()
        txAbortRef.current = ctrl
        void fetchTransactions(txCursor, true, ctrl.signal)
    }, [txHasMore, txCursor, txLoadingMore, fetchTransactions])

    const doubleAmountSum = useMemo(
        () => doubleTickets.reduce((s, tk) => s + (Number.isFinite(tk.totalAmount) ? tk.totalAmount : 0), 0),
        [doubleTickets]
    )

    const radarTopAmount = useMemo(
        () => radarEntries.reduce((m, r) => Math.max(m, Number.isFinite(r.totalAmount) ? r.totalAmount : 0), 0),
        [radarEntries]
    )

    const activeExportType: ExportType =
        activeTab === 'by_reason'
            ? 'reasons'
            : activeTab === 'by_cashier'
              ? 'cashiers'
              : activeTab === 'double'
                ? 'double'
                : 'transactions'

    const tabs: { id: TabId; label: string; badge?: number; badgeTone?: 'red' | 'amber' | 'neutral' }[] = [
        { id: 'overview', label: t('descuentos.tab_overview') },
        {
            id: 'by_reason',
            label: t('descuentos.tab_by_reason'),
            badge: summary?.byReason.length,
            badgeTone: 'neutral',
        },
        {
            id: 'by_cashier',
            label: t('descuentos.tab_by_cashier'),
            badge: summary?.byCashier.length,
            badgeTone: 'neutral',
        },
        {
            id: 'double',
            label: t('descuentos.tab_double'),
            badge: doubleLoaded ? doubleTotalCount : undefined,
            badgeTone: doubleTotalCount > 0 ? 'red' : 'neutral',
        },
        { id: 'transactions', label: t('descuentos.tab_transactions') },
        {
            id: 'radar',
            label: t('descuentos.tab_radar'),
            badge: radarLoaded ? radarEntries.length : undefined,
            badgeTone: radarEntries.length > 0 ? 'amber' : 'neutral',
        },
    ]

    return (
        <div className="max-w-7xl xl:max-w-[1440px] mx-auto px-3 sm:px-6 py-5 sm:py-6 space-y-5 print:p-0">
            {/* Official Tacos Gavilan Header */}
            <header className="border-b border-slate-200 dark:border-slate-800 pb-4 flex flex-wrap items-center justify-between gap-4 print:hidden">
                <div className="flex items-start sm:items-center gap-3 min-w-0">
                    <div className="w-11 h-11 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-1.5 shadow-2xs shrink-0 flex items-center justify-center">
                        <img
                            src="/logo.png"
                            alt="Tacos Gavilan"
                            width={40}
                            height={40}
                            className="w-full h-full object-contain"
                        />
                    </div>
                    <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                            <h1 className="text-xl md:text-2xl font-bold text-slate-900 dark:text-white tracking-tight">
                                {t('descuentos.title')}
                            </h1>
                            <button
                                type="button"
                                onClick={() => setGuideOpen(true)}
                                title={t('descuentos.guide_button')}
                                aria-label={t('descuentos.guide_button')}
                                className="p-1.5 rounded-lg text-slate-500 hover:text-red-600 dark:text-slate-400 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors cursor-pointer"
                            >
                                <Info className="w-4 h-4" />
                            </button>
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                                <Clock className="w-3 h-3" />
                                <span>{t('descuentos.business_day_badge')}</span>
                            </span>
                        </div>
                        <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                            {t('descuentos.subtitle')}
                        </p>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={() => void handleExportCsv(activeExportType)}
                        disabled={exporting}
                        className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer"
                    >
                        {exporting ? (
                            <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />
                        ) : (
                            <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                        )}
                        <span>{exporting ? t('descuentos.exporting') : t('descuentos.export_csv')}</span>
                    </button>

                    <button
                        type="button"
                        onClick={() => window.print()}
                        className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                        <Printer className="w-4 h-4" />
                        <span>{t('descuentos.print')}</span>
                    </button>

                    <button
                        type="button"
                        onClick={() => void handleSyncToast()}
                        disabled={syncing}
                        className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-semibold bg-red-600 hover:bg-red-700 text-white disabled:opacity-60 transition-colors cursor-pointer shadow-2xs"
                    >
                        {syncing ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                            <RefreshCw className="w-4 h-4" />
                        )}
                        <span>{syncing ? t('descuentos.syncing') : t('descuentos.sync_toast')}</span>
                    </button>
                </div>
            </header>

            {/* Non-blocking inline 15-Day Risk Radar Alert Strip */}
            {!radarBannerDismissed && radarLoaded && radarEntries.length > 0 && (
                <div
                    role="status"
                    className="rounded-xl bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/60 border-l-4 border-l-amber-500 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 print:hidden"
                >
                    <div className="flex items-center gap-2.5 min-w-0 text-xs sm:text-sm text-amber-900 dark:text-amber-200">
                        <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                        <span className="font-medium">
                            {t('descuentos.radar_banner')} ({radarEntries.length})
                        </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        <button
                            type="button"
                            onClick={() => setActiveTab('radar')}
                            className="px-3 py-1 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 hover:bg-amber-100/60 dark:hover:bg-amber-900/40 transition-colors cursor-pointer"
                        >
                            {t('descuentos.radar_banner_cta')}
                        </button>
                        <button
                            type="button"
                            onClick={() => setRadarBannerDismissed(true)}
                            aria-label={t('descuentos.radar_dismiss')}
                            className="p-1 rounded-lg text-amber-700 dark:text-amber-300 hover:bg-amber-200/50 dark:hover:bg-amber-900/50 cursor-pointer"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    </div>
                </div>
            )}

            {/* Filter Bar */}
            <div className="print:hidden">
                <DiscountsFilterBar
                    period={period}
                    startDate={startDate}
                    endDate={endDate}
                    todayLA={todayLA}
                    storeId={storeId}
                    allowedStores={allowedStores}
                    storeLocked={storeLocked}
                    focus={focus}
                    availableReasons={summary?.availableReasons || []}
                    search={search}
                    loading={summaryLoading || doubleLoading}
                    feedback={feedback}
                    onDateChange={handleDateChange}
                    onShiftDate={handleShiftDate}
                    onStoreChange={setStoreId}
                    onFocusChange={setFocus}
                    onSearchChange={setSearch}
                    onRefresh={handleRefresh}
                    onReset={handleResetFilters}
                    onDismissFeedback={() => setFeedback(null)}
                />
            </div>

            {/* 5-Card Executive KPI Strip */}
            <DiscountsKpiStrip
                kpis={summary?.kpis || null}
                focus={focus}
                doubleCount={doubleTotalCount}
                doubleAmount={doubleAmountSum}
                doubleLoaded={doubleLoaded}
                radarCount={radarEntries.length}
                radarTopAmount={radarTopAmount}
                radarLoaded={radarLoaded}
                onNavigateTab={setActiveTab}
            />

            {/* Scrollable Native Tab Bar */}
            <nav
                aria-label={t('descuentos.title')}
                className="border-b border-slate-200 dark:border-slate-800 overflow-x-auto print:hidden"
            >
                <div className="flex items-center gap-1 min-w-max">
                    {tabs.map(tab => {
                        const isActive = activeTab === tab.id
                        const badgeClass =
                            tab.badgeTone === 'red'
                                ? 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900/60'
                                : tab.badgeTone === 'amber'
                                  ? 'bg-amber-50 dark:bg-amber-950/45 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'

                        return (
                            <button
                                key={tab.id}
                                type="button"
                                onClick={() => setActiveTab(tab.id)}
                                className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs sm:text-sm font-semibold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                                    isActive
                                        ? 'border-red-600 text-red-700 dark:text-red-400'
                                        : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                                }`}
                            >
                                <span>{tab.label}</span>
                                {tab.badge !== undefined && (
                                    <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold border tabular-nums ${badgeClass}`}>
                                        {tab.badge}
                                    </span>
                                )}
                            </button>
                        )
                    })}
                </div>
            </nav>

            {/* Active Tab Panel */}
            <main className="min-w-0 print:hidden">
                {activeTab === 'overview' && (
                    <DiscountsOverviewTab
                        summary={summary}
                        latestTransactions={txItems.slice(0, 15)}
                        loading={summaryLoading}
                        focus={focus}
                        storeId={storeId}
                        isMultiDay={isMultiDay}
                        onSelectStore={handleSelectStore}
                        onSelectCashier={handleSelectCashier}
                        onSelectReason={handleSelectReason}
                        onOpenReceipt={handleOpenReceiptFromTx}
                        onNavigateTab={setActiveTab}
                    />
                )}

                {activeTab === 'by_reason' && (
                    <ByReasonTable
                        reasons={summary?.byReason || []}
                        totalAmount={summary?.kpis.totalAmount ?? 0}
                        totalCount={summary?.kpis.totalCount ?? 0}
                        loading={summaryLoading}
                        onSelectReason={handleSelectReason}
                        onExportCsv={() => void handleExportCsv('reasons')}
                        exporting={exporting}
                    />
                )}

                {activeTab === 'by_cashier' && (
                    <ByCashierTable
                        cashiers={summary?.byCashier || []}
                        loading={summaryLoading}
                        onSelectCashier={handleSelectCashier}
                        onSelectCashierReason={handleSelectCashierReason}
                        onExportCsv={() => void handleExportCsv('cashiers')}
                        exporting={exporting}
                    />
                )}

                {activeTab === 'double' && (
                    <DoubleDiscountsTable
                        tickets={doubleTickets}
                        totalCount={doubleTotalCount}
                        loading={doubleLoading}
                        error={doubleError}
                        onRetry={() => handleDoublePageChange(doublePage)}
                        severityFilter={doubleSeverity}
                        onSeverityFilterChange={setDoubleSeverity}
                        page={doublePage}
                        pageSize={DOUBLE_PAGE_SIZE}
                        onPageChange={handleDoublePageChange}
                        onOpenReceipt={handleOpenReceiptFromDouble}
                        onExportCsv={() => void handleExportCsv('double')}
                        exporting={exporting}
                    />
                )}

                {activeTab === 'transactions' && (
                    <TransactionsTable
                        items={txItems}
                        loading={txLoading}
                        loadingMore={txLoadingMore}
                        error={txError}
                        hasMore={txHasMore}
                        sortBy={txSortBy}
                        sortDir={txSortDir}
                        onSortChange={handleTxSortChange}
                        onLoadMore={handleLoadMoreTx}
                        onRetry={() => {
                            txAbortRef.current?.abort()
                            const ctrl = new AbortController()
                            txAbortRef.current = ctrl
                            void fetchTransactions(null, false, ctrl.signal)
                        }}
                        onOpenReceipt={handleOpenReceiptFromTx}
                        onExportCsv={() => void handleExportCsv('transactions')}
                        exporting={exporting}
                    />
                )}

                {activeTab === 'radar' && (
                    <RiskRadarTab
                        entries={radarEntries}
                        endDate={endDate}
                        days={radarDays}
                        loading={radarLoading}
                        error={radarError}
                        onRetry={() => {
                            radarAbortRef.current?.abort()
                            const ctrl = new AbortController()
                            radarAbortRef.current = ctrl
                            void fetchRadar(ctrl.signal)
                        }}
                        onViewCashier={handleViewRadarCashier}
                        onOpenGuide={() => setGuideOpen(true)}
                    />
                )}
            </main>

            {/* On-demand C.O.R.E. Forensic Guide Drawer */}
            <CoreGuideDrawer open={guideOpen} onClose={() => setGuideOpen(false)} />

            {/* Detail Drill-Down Modal */}
            <DrillDownModal
                open={Boolean(drillDown)}
                title={drillDown?.title || ''}
                subtitle={drillDown?.subtitle}
                startDate={drillDown?.startDate || startDate}
                endDate={drillDown?.endDate || endDate}
                storeId={drillDown?.storeId || storeId}
                focus={drillDown?.focus || 'all'}
                initialSearch={drillDown?.initialSearch || ''}
                onClose={() => setDrillDown(null)}
                onOpenReceipt={handleOpenReceiptFromTx}
            />

            {/* Official Printable Tacos Gavilan Thermal Receipt Modal */}
            <ReceiptDetailModal
                open={receipt.open}
                loading={receipt.loading}
                error={receipt.error}
                checkId={receipt.checkId}
                orderId={receipt.orderId}
                storeId={receipt.storeId}
                storeName={receipt.storeName}
                fallbackCashier={receipt.fallbackCashier}
                data={receipt.data}
                onClose={closeReceipt}
                onRetry={() =>
                    void openReceipt({
                        orderId: receipt.orderId,
                        checkId: receipt.checkId,
                        storeId: receipt.storeId || '',
                        storeName: receipt.storeName || '',
                        cashier: receipt.fallbackCashier,
                    })
                }
            />
        </div>
    )
}

function AuditoriaDescuentosFallback() {
    const { t } = useLanguage()
    return <SurpriseLoader fullScreen message={t('descuentos.loading')} />
}

export default function AuditoriaDescuentosPage() {
    return (
        <Suspense fallback={<AuditoriaDescuentosFallback />}>
            <AuditoriaDescuentosContent />
        </Suspense>
    )
}
