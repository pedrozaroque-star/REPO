/**
 * @module components/sales/DailyOrdersList
 * @description Listado interactivo de **Órdenes del Día** al pie del módulo **Ventas** (`/ventas`),
 *   con diseño **Gavilán Heritage 1992** (claro/oscuro), ordenamiento por Fecha/Hora (más recientes arriba por defecto),
 *   # Orden, Dining Option y Total (`USD`), y apertura del recibo oficial térmico `ReceiptDetailModal` al hacer clic.
 *
 * @businessRules
 * - Opera únicamente para **1 sucursal y 1 solo día laboral** (`America/Los_Angeles`, 06:00 AM–05:59 AM), evitando
 *   *fan-out* de 15 sucursales contra Toast POS. En `"Todas las Sucursales"`, los roles globales cuentan con un selector
 *   A–Z limpio (sin `#`) dentro de la misma tarjeta para no alterar los KPIs globales superiores.
 * - Los managers (`isManagerScoped`) ven exclusivamente su sucursal asignada sin selector de otras tiendas.
 * - Los nombres de `Dining Option` provienen dinámicamente de Toast (`getDiningOptionsMap`) — nunca hardcodeados.
 * - Moneda estrictamente `USD` (`tabular-nums`), fechas en formato estadounidense (`MM/DD/YYYY`) y horas `PT`.
 * - Usa `<SurpriseLoader size="sm" />` para carga de datos; `Loader2` solo dentro del botón compacto de recarga.
 * - Renderiza `<ReceiptDetailModal />` mediante `createPortal(..., document.body)` para evitar recorte por contextos `z-10`.
 *
 * @dataFlow
 * - `GET /api/ventas/orders?storeId=...&date=YYYY-MM-DD` -> ordenamiento/filtros locales -> clic en fila/tarjeta
 *   -> `GET /api/toast-order-detail?guid=...&storeId=...` -> `<ReceiptDetailModal />`.
 */

'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
    AlertTriangle,
    ArrowDown,
    ArrowUp,
    ArrowUpDown,
    ChevronRight,
    Loader2,
    Receipt,
    RefreshCw,
    RotateCcw,
    Search,
    Store,
    X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { ReceiptDetailModal } from '@/components/descuentos/ReceiptDetailModal'
import type { ToastOrderDetailResponse } from '@/components/descuentos/types'
import { formatStoreDisplayName } from '@/lib/store-display'
import { formatIsoToUsDate } from '@/lib/us-date-format'
import {
    formatOrderDateTimeLA,
    sortDailyOrders,
    type VentasDailyOrderItem,
    type VentasOrderSortDirection,
    type VentasOrderSortKey,
} from '@/lib/ventas-orders-utils'

export interface DailyOrdersStoreOption {
    id: string
    name: string
}

export interface DailyOrdersListProps {
    storeId: string | null
    storeName: string | null
    date: string
    isSingleDay: boolean
    availableStores: DailyOrdersStoreOption[]
    isManagerScoped: boolean
    refreshKey?: number
}

const INITIAL_PAGE_LIMIT = 25
const PAGE_STEP = 25

const USD_FMT = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
})

function formatUsd(value: number): string {
    const n = Number(value)
    return USD_FMT.format(Number.isFinite(n) ? n : 0)
}

function getAuthHeaders(): Record<string, string> {
    if (typeof window === 'undefined') return {}
    const token = localStorage.getItem('teg_token')
    return token && token !== 'null' && token !== 'undefined'
        ? { Authorization: `Bearer ${token}` }
        : {}
}

function formatDisplayOrderNumber(order: VentasDailyOrderItem): string {
    if (order.orderNumber) return `#${order.orderNumber}`
    return `#${order.orderGuid.slice(-6).toUpperCase()}`
}

export default function DailyOrdersList({
    storeId,
    storeName,
    date,
    isSingleDay,
    availableStores,
    isManagerScoped,
    refreshKey = 0,
}: DailyOrdersListProps) {
    const { t } = useLanguage()

    const [mounted, setMounted] = useState(false)
    useEffect(() => {
        setMounted(true)
    }, [])

    // Local store picker for global roles when main dashboard filter is on "Todas las Sucursales"
    const [pickerStoreId, setPickerStoreId] = useState<string>('')

    // Reset picker only if selected store is no longer present in availableStores
    useEffect(() => {
        if (!pickerStoreId) return
        if (availableStores.length > 0 && !availableStores.some((s) => s.id === pickerStoreId)) {
            setPickerStoreId('')
        }
    }, [availableStores, pickerStoreId])

    const effectiveStoreId = isManagerScoped
        ? storeId
        : (storeId || pickerStoreId || null)

    const effectiveStoreName = useMemo(() => {
        if (storeId && storeName) return formatStoreDisplayName(storeName)
        if (effectiveStoreId) {
            const found = availableStores.find((s) => s.id === effectiveStoreId)
            if (found?.name) return formatStoreDisplayName(found.name)
        }
        return null
    }, [storeId, storeName, effectiveStoreId, availableStores])

    // Orders list state
    const [orders, setOrders] = useState<VentasDailyOrderItem[]>([])
    const [diningOptions, setDiningOptions] = useState<string[]>([])
    const [serverTotalAmount, setServerTotalAmount] = useState<number>(0)
    const [truncated, setTruncated] = useState(false)
    const [loading, setLoading] = useState(false)
    const [refreshing, setRefreshing] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [resolvedStoreName, setResolvedStoreName] = useState<string | null>(null)

    // Local filter & sort state (default: most recent first)
    const [searchQuery, setSearchQuery] = useState('')
    const [diningFilter, setDiningFilter] = useState<string>('all')
    const [sortKey, setSortKey] = useState<VentasOrderSortKey>('openedAt')
    const [sortDirection, setSortDirection] = useState<VentasOrderSortDirection>('desc')
    const [visibleLimit, setVisibleLimit] = useState<number>(INITIAL_PAGE_LIMIT)

    // Receipt modal state
    const [selectedOrder, setSelectedOrder] = useState<VentasDailyOrderItem | null>(null)
    const [ticketLoading, setTicketLoading] = useState(false)
    const [ticketError, setTicketError] = useState<string | null>(null)
    const [ticketData, setTicketData] = useState<ToastOrderDetailResponse | null>(null)

    const listAbortRef = useRef<AbortController | null>(null)
    const ticketAbortRef = useRef<AbortController | null>(null)
    const lastRefreshKeyRef = useRef<number>(refreshKey)

    // Reset filter/pagination when switching store or date
    useEffect(() => {
        setVisibleLimit(INITIAL_PAGE_LIMIT)
        setDiningFilter('all')
        setSearchQuery('')
        setSelectedOrder(null)
        setTicketData(null)
        setTicketError(null)
    }, [effectiveStoreId, date])

    const fetchOrders = useCallback(async (opts?: { skipCache?: boolean; isManual?: boolean }) => {
        if (!isSingleDay || !effectiveStoreId || !date) {
            listAbortRef.current?.abort()
            setOrders([])
            setDiningOptions([])
            setServerTotalAmount(0)
            setTruncated(false)
            setError(null)
            setLoading(false)
            setRefreshing(false)
            return
        }

        listAbortRef.current?.abort()
        const controller = new AbortController()
        listAbortRef.current = controller

        if (opts?.isManual) {
            setRefreshing(true)
        } else {
            setLoading(true)
        }
        setError(null)

        try {
            const params = new URLSearchParams({
                storeId: effectiveStoreId,
                date,
            })
            if (opts?.skipCache) params.set('skipCache', '1')

            const res = await fetch(`/api/ventas/orders?${params.toString()}`, {
                headers: getAuthHeaders(),
                signal: controller.signal,
            })
            if (controller.signal.aborted) return

            const json = await res.json().catch(() => null)
            if (controller.signal.aborted) return

            if (!res.ok) {
                setOrders([])
                setDiningOptions([])
                setServerTotalAmount(0)
                setTruncated(false)
                setError(json?.error || t('sales.orders_list.error'))
                return
            }

            const items = Array.isArray(json?.orders) ? (json.orders as VentasDailyOrderItem[]) : []
            setOrders(items)
            setDiningOptions(Array.isArray(json?.diningOptions) ? (json.diningOptions as string[]) : [])
            setServerTotalAmount(Number(json?.totalAmount || 0))
            setTruncated(Boolean(json?.truncated))
            setResolvedStoreName(json?.storeName ? formatStoreDisplayName(String(json.storeName)) : null)
        } catch (err: any) {
            if (err?.name === 'AbortError' || controller.signal.aborted) return
            setOrders([])
            setDiningOptions([])
            setServerTotalAmount(0)
            setTruncated(false)
            setError(t('sales.orders_list.error'))
        } finally {
            if (!controller.signal.aborted) {
                setLoading(false)
                setRefreshing(false)
            }
        }
    }, [isSingleDay, effectiveStoreId, date, t])

    useEffect(() => {
        const isTriggeredRefresh = refreshKey !== lastRefreshKeyRef.current
        lastRefreshKeyRef.current = refreshKey
        fetchOrders({ skipCache: isTriggeredRefresh, isManual: isTriggeredRefresh && orders.length > 0 })
        return () => {
            listAbortRef.current?.abort()
        }
    }, [isSingleDay, effectiveStoreId, date, refreshKey, fetchOrders])

    useEffect(() => {
        return () => {
            listAbortRef.current?.abort()
            ticketAbortRef.current?.abort()
        }
    }, [])

    const handleSort = (key: VentasOrderSortKey) => {
        if (sortKey === key) {
            setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'))
        } else {
            setSortKey(key)
            // Most recent date/time & highest total first; order # & dining option A-Z ascending
            setSortDirection(key === 'openedAt' || key === 'total' ? 'desc' : 'asc')
        }
        setVisibleLimit(INITIAL_PAGE_LIMIT)
    }

    const renderSortIcon = (key: VentasOrderSortKey) => {
        if (sortKey !== key) return <ArrowUpDown size={13} className="opacity-45 shrink-0" />
        return sortDirection === 'asc'
            ? <ArrowUp size={13} className="text-[#B91C1C] dark:text-red-400 shrink-0" />
            : <ArrowDown size={13} className="text-[#B91C1C] dark:text-red-400 shrink-0" />
    }

    const hasUnassignedDining = useMemo(
        () => orders.some((o) => !o.diningOption.trim()),
        [orders]
    )

    const filteredAndSortedOrders = useMemo(() => {
        const cleanSearch = searchQuery.trim().replace(/^#/, '').toLowerCase()
        const filtered = orders.filter((order) => {
            if (diningFilter === '__unassigned__') {
                if (order.diningOption.trim()) return false
            } else if (diningFilter !== 'all') {
                if (order.diningOption !== diningFilter) return false
            }
            if (cleanSearch) {
                const ordNum = (order.orderNumber || order.orderGuid.slice(-6)).toLowerCase()
                if (!ordNum.includes(cleanSearch)) return false
            }
            return true
        })
        return sortDailyOrders(filtered, sortKey, sortDirection)
    }, [orders, diningFilter, searchQuery, sortKey, sortDirection])

    const visibleOrders = useMemo(
        () => filteredAndSortedOrders.slice(0, visibleLimit),
        [filteredAndSortedOrders, visibleLimit]
    )

    const filteredTotalAmount = useMemo(() => {
        if (diningFilter === 'all' && !searchQuery.trim()) return serverTotalAmount
        const cents = filteredAndSortedOrders.reduce((acc, o) => acc + Math.round(o.total * 100), 0)
        return Number((cents / 100).toFixed(2))
    }, [filteredAndSortedOrders, diningFilter, searchQuery, serverTotalAmount])

    const hasActiveLocalFilter = diningFilter !== 'all' || searchQuery.trim().length > 0

    const loadTicketDetail = useCallback(async (order: VentasDailyOrderItem) => {
        if (!effectiveStoreId) return
        ticketAbortRef.current?.abort()
        const controller = new AbortController()
        ticketAbortRef.current = controller

        setSelectedOrder(order)
        setTicketData(null)
        setTicketError(null)
        setTicketLoading(true)

        try {
            const params = new URLSearchParams({
                guid: order.orderGuid,
                storeId: effectiveStoreId,
            })
            const res = await fetch(`/api/toast-order-detail?${params.toString()}`, {
                headers: getAuthHeaders(),
                signal: controller.signal,
            })
            if (controller.signal.aborted) return

            const json = await res.json().catch(() => null)
            if (controller.signal.aborted) return

            if (!res.ok) {
                setTicketError(json?.error || t('sales.orders_list.ticket_error'))
                return
            }
            setTicketData(json as ToastOrderDetailResponse)
        } catch (err: any) {
            if (err?.name === 'AbortError' || controller.signal.aborted) return
            setTicketError(t('sales.orders_list.ticket_error'))
        } finally {
            if (!controller.signal.aborted) {
                setTicketLoading(false)
            }
        }
    }, [effectiveStoreId, t])

    const closeTicket = useCallback(() => {
        ticketAbortRef.current?.abort()
        setSelectedOrder(null)
        setTicketData(null)
        setTicketError(null)
        setTicketLoading(false)
    }, [])

    const displayDate = date ? formatIsoToUsDate(date) : ''
    const displayStoreBadge = effectiveStoreName || resolvedStoreName || null
    const countLabel =
        filteredAndSortedOrders.length === 1
            ? t('sales.orders_list.count_singular')
            : t('sales.orders_list.count_plural')

    const showingText = t('sales.orders_list.showing_count')
        .replace('{shown}', visibleOrders.length.toLocaleString('en-US'))
        .replace('{total}', filteredAndSortedOrders.length.toLocaleString('en-US'))

    return (
        <>
            <section className="mt-6 bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 shadow-2xs overflow-hidden">
                {/* Header */}
                <div className="px-4 sm:px-5 py-3.5 border-b border-[#E7E2D8] dark:border-stone-800 bg-[#FAF8F4]/70 dark:bg-stone-900 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                        <span className="p-2 rounded-xl bg-red-50 dark:bg-red-950/40 text-[#B91C1C] dark:text-red-400 border border-red-200 dark:border-red-900/60 shrink-0">
                            <Receipt size={17} />
                        </span>
                        <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                                <h2 className="text-sm sm:text-base font-bold text-[#1C1917] dark:text-stone-100">
                                    {t('sales.orders_list.title')}
                                </h2>
                                {displayStoreBadge && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#F2EDE4] dark:bg-stone-800 text-stone-700 dark:text-stone-300 border border-[#E7E2D8] dark:border-stone-700 truncate max-w-[190px]">
                                        <Store size={11} className="text-[#9A6708] dark:text-amber-400 shrink-0" />
                                        <span className="truncate">{displayStoreBadge}</span>
                                    </span>
                                )}
                                {isSingleDay && displayDate && (
                                    <span className="text-[11px] font-mono font-semibold text-stone-500 dark:text-stone-400">
                                        {displayDate}
                                    </span>
                                )}
                            </div>
                            <p className="text-[11px] sm:text-xs text-stone-500 dark:text-stone-400 truncate">
                                {t('sales.orders_list.subtitle')}
                            </p>
                        </div>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                        {isSingleDay && effectiveStoreId && !loading && !error && orders.length > 0 && (
                            <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-xl bg-white dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-700 text-xs tabular-nums">
                                <span className="font-semibold text-stone-600 dark:text-stone-300">
                                    {filteredAndSortedOrders.length.toLocaleString('en-US')} {countLabel}
                                </span>
                                <span className="text-stone-300 dark:text-stone-700">·</span>
                                <span className="font-bold text-[#1C1917] dark:text-stone-100">
                                    {formatUsd(filteredTotalAmount)}
                                </span>
                            </div>
                        )}

                        {isSingleDay && effectiveStoreId && (
                            <button
                                type="button"
                                onClick={() => fetchOrders({ skipCache: true, isManual: true })}
                                disabled={loading || refreshing}
                                title={t('sales.orders_list.refresh')}
                                aria-label={t('sales.orders_list.refresh')}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-700 text-stone-700 dark:text-stone-200 hover:bg-[#FAF8F4] dark:hover:bg-stone-800 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
                            >
                                {refreshing
                                    ? <Loader2 size={13} className="animate-spin text-[#B91C1C]" />
                                    : <RefreshCw size={13} />}
                                <span className="hidden sm:inline">{t('sales.orders_list.refresh')}</span>
                            </button>
                        )}
                    </div>
                </div>

                {/* Case 1: Multi-day range */}
                {!isSingleDay && (
                    <div className="px-5 py-8 text-center">
                        <p className="text-sm text-stone-500 dark:text-stone-400 max-w-md mx-auto">
                            {t('sales.orders_list.multi_day_hint')}
                        </p>
                    </div>
                )}

                {/* Case 2: Single day, global user on "Todas las Sucursales" */}
                {isSingleDay && !effectiveStoreId && (
                    <div className="px-5 py-8 flex flex-col items-center justify-center gap-3 text-center">
                        <p className="text-sm text-stone-600 dark:text-stone-300 max-w-lg">
                            {t('sales.orders_list.select_store_hint')}
                        </p>
                        {availableStores.length > 0 && (
                            <div className="relative w-full max-w-xs">
                                <Store size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#9A6708] dark:text-amber-400" />
                                <select
                                    value={pickerStoreId}
                                    onChange={(e) => setPickerStoreId(e.target.value)}
                                    aria-label={t('sales.orders_list.select_store_placeholder')}
                                    className="w-full h-10 pl-9 pr-3 rounded-xl bg-white dark:bg-stone-950 border border-[#D8D0C3] dark:border-stone-700 text-sm font-semibold text-[#1C1917] dark:text-stone-100 focus:outline-none focus:border-[#B91C1C] cursor-pointer"
                                >
                                    <option value="">{t('sales.orders_list.select_store_placeholder')}</option>
                                    {availableStores.map((st) => (
                                        <option key={st.id} value={st.id}>
                                            {st.name}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )}
                    </div>
                )}

                {/* Case 3: Active single-store single-day view */}
                {isSingleDay && effectiveStoreId && (
                    <>
                        {/* Toolbar: optional inline store switcher (only when global & main filter = 'all'), search, dining pills, mobile sort */}
                        <div className="px-4 sm:px-5 py-3 border-b border-[#E7E2D8] dark:border-stone-800 space-y-2.5 bg-white dark:bg-stone-900">
                            <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
                                {!isManagerScoped && !storeId && availableStores.length > 0 && (
                                    <div className="relative sm:w-52 shrink-0">
                                        <Store size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#9A6708] dark:text-amber-400" />
                                        <select
                                            value={pickerStoreId}
                                            onChange={(e) => setPickerStoreId(e.target.value)}
                                            aria-label={t('sales.orders_list.select_store_placeholder')}
                                            className="w-full h-9 pl-8 pr-2.5 rounded-xl bg-[#FAF8F4] dark:bg-stone-950 border border-[#D8D0C3] dark:border-stone-700 text-xs font-semibold text-[#1C1917] dark:text-stone-100 focus:outline-none focus:border-[#B91C1C] cursor-pointer"
                                        >
                                            {availableStores.map((st) => (
                                                <option key={st.id} value={st.id}>
                                                    {st.name}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                )}

                                {/* Search by order # */}
                                <div className="relative flex-1 min-w-0">
                                    <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-stone-400" />
                                    <input
                                        type="text"
                                        inputMode="search"
                                        value={searchQuery}
                                        onChange={(e) => {
                                            setSearchQuery(e.target.value)
                                            setVisibleLimit(INITIAL_PAGE_LIMIT)
                                        }}
                                        placeholder={t('sales.orders_list.search_placeholder')}
                                        className="w-full h-9 pl-8 pr-8 rounded-xl bg-white dark:bg-stone-950 border border-[#D8D0C3] dark:border-stone-700 text-xs sm:text-sm text-[#1C1917] dark:text-stone-100 placeholder:text-stone-400 focus:outline-none focus:border-[#B91C1C]"
                                    />
                                    {searchQuery && (
                                        <button
                                            type="button"
                                            onClick={() => setSearchQuery('')}
                                            aria-label={t('sales.orders_list.clear_filters')}
                                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-700 dark:hover:text-stone-200 cursor-pointer"
                                        >
                                            <X size={14} />
                                        </button>
                                    )}
                                </div>

                                {/* Mobile sort selector */}
                                <div className="flex md:hidden items-center gap-2 shrink-0">
                                    <span className="text-[11px] font-semibold text-stone-500 dark:text-stone-400">
                                        {t('sales.orders_list.sort_label')}
                                    </span>
                                    <select
                                        value={sortKey}
                                        onChange={(e) => {
                                            const next = e.target.value as VentasOrderSortKey
                                            setSortKey(next)
                                            setSortDirection(next === 'openedAt' || next === 'total' ? 'desc' : 'asc')
                                            setVisibleLimit(INITIAL_PAGE_LIMIT)
                                        }}
                                        aria-label={t('sales.orders_list.sort_label')}
                                        className="flex-1 h-9 px-2.5 rounded-xl bg-white dark:bg-stone-950 border border-[#D8D0C3] dark:border-stone-700 text-xs font-semibold text-[#1C1917] dark:text-stone-100 cursor-pointer"
                                    >
                                        <option value="openedAt">{t('sales.orders_list.col_datetime')}</option>
                                        <option value="orderNumber">{t('sales.orders_list.col_order')}</option>
                                        <option value="diningOption">{t('sales.orders_list.col_dining')}</option>
                                        <option value="total">{t('sales.orders_list.col_total')}</option>
                                    </select>
                                    <button
                                        type="button"
                                        onClick={() => setSortDirection((d) => (d === 'asc' ? 'desc' : 'asc'))}
                                        aria-label={sortDirection === 'asc' ? t('sales.orders_list.sort_asc_aria') : t('sales.orders_list.sort_desc_aria')}
                                        className="h-9 w-9 inline-flex items-center justify-center rounded-xl bg-[#FAF8F4] dark:bg-stone-800 border border-[#D8D0C3] dark:border-stone-700 text-[#1C1917] dark:text-stone-100 cursor-pointer"
                                    >
                                        {sortDirection === 'asc' ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
                                    </button>
                                </div>
                            </div>

                            {/* Dynamic Dining Option pills */}
                            {(diningOptions.length > 0 || hasUnassignedDining) && (
                                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap no-scrollbar">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setDiningFilter('all')
                                            setVisibleLimit(INITIAL_PAGE_LIMIT)
                                        }}
                                        className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border whitespace-nowrap transition-colors cursor-pointer ${
                                            diningFilter === 'all'
                                                ? 'bg-[#B91C1C] text-white border-[#B91C1C]'
                                                : 'bg-[#FAF8F4] dark:bg-stone-800 text-stone-700 dark:text-stone-300 border-[#E7E2D8] dark:border-stone-700 hover:bg-[#F2EDE4] dark:hover:bg-stone-700'
                                        }`}
                                    >
                                        {t('sales.orders_list.all_dining')}
                                    </button>
                                    {diningOptions.map((opt) => (
                                        <button
                                            key={opt}
                                            type="button"
                                            onClick={() => {
                                                setDiningFilter(opt)
                                                setVisibleLimit(INITIAL_PAGE_LIMIT)
                                            }}
                                            className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border whitespace-nowrap transition-colors cursor-pointer ${
                                                diningFilter === opt
                                                    ? 'bg-[#B91C1C] text-white border-[#B91C1C]'
                                                    : 'bg-[#FAF8F4] dark:bg-stone-800 text-stone-700 dark:text-stone-300 border-[#E7E2D8] dark:border-stone-700 hover:bg-[#F2EDE4] dark:hover:bg-stone-700'
                                            }`}
                                        >
                                            {opt}
                                        </button>
                                    ))}
                                    {hasUnassignedDining && (
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setDiningFilter('__unassigned__')
                                                setVisibleLimit(INITIAL_PAGE_LIMIT)
                                            }}
                                            className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border whitespace-nowrap transition-colors cursor-pointer ${
                                                diningFilter === '__unassigned__'
                                                    ? 'bg-[#B91C1C] text-white border-[#B91C1C]'
                                                    : 'bg-[#FAF8F4] dark:bg-stone-800 text-stone-700 dark:text-stone-300 border-[#E7E2D8] dark:border-stone-700 hover:bg-[#F2EDE4] dark:hover:bg-stone-700'
                                            }`}
                                        >
                                            {t('sales.orders_list.unassigned_dining')}
                                        </button>
                                    )}
                                </div>
                            )}

                            {truncated && (
                                <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-[#FDF6E7] dark:bg-amber-950/30 border border-[#EAD9B0] dark:border-amber-800/50 text-[11px] font-medium text-[#9A6708] dark:text-amber-300">
                                    <AlertTriangle size={13} className="shrink-0" />
                                    <span>{t('sales.orders_list.truncated_note')}</span>
                                </div>
                            )}
                        </div>

                        {/* Loading state */}
                        {loading && (
                            <div className="py-6">
                                <SurpriseLoader size="sm" message={t('sales.orders_list.loading')} />
                            </div>
                        )}

                        {/* Error state */}
                        {!loading && error && (
                            <div className="px-5 py-8 text-center space-y-3">
                                <div className="inline-flex p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-[#B91C1C] dark:text-red-400 border border-red-200 dark:border-red-900/60">
                                    <AlertTriangle size={18} />
                                </div>
                                <p className="text-sm text-[#B91C1C] dark:text-red-300 max-w-md mx-auto">
                                    {error}
                                </p>
                                <button
                                    type="button"
                                    onClick={() => fetchOrders({ skipCache: true })}
                                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-red-300 dark:border-red-800 text-[#B91C1C] dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 text-xs font-semibold cursor-pointer"
                                >
                                    <RefreshCw size={13} />
                                    <span>{t('sales.orders_list.retry')}</span>
                                </button>
                            </div>
                        )}

                        {/* Empty store day */}
                        {!loading && !error && orders.length === 0 && (
                            <div className="px-5 py-8 text-center">
                                <p className="text-sm text-stone-500 dark:text-stone-400">
                                    {t('sales.orders_list.empty')}
                                </p>
                            </div>
                        )}

                        {/* No results after local filter */}
                        {!loading && !error && orders.length > 0 && filteredAndSortedOrders.length === 0 && (
                            <div className="px-5 py-8 text-center space-y-2.5">
                                <p className="text-sm text-stone-500 dark:text-stone-400">
                                    {t('sales.orders_list.no_results')}
                                </p>
                                {hasActiveLocalFilter && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setSearchQuery('')
                                            setDiningFilter('all')
                                        }}
                                        className="px-3.5 py-1.5 rounded-xl bg-[#FAF8F4] dark:bg-stone-800 border border-[#E7E2D8] dark:border-stone-700 text-xs font-semibold text-[#1C1917] dark:text-stone-100 hover:bg-[#F2EDE4] cursor-pointer"
                                    >
                                        {t('sales.orders_list.clear_filters')}
                                    </button>
                                )}
                            </div>
                        )}

                        {/* Data view: Desktop Table + Mobile Cards */}
                        {!loading && !error && visibleOrders.length > 0 && (
                            <div className="relative">
                                {refreshing && (
                                    <SurpriseLoader overlay size="sm" message={t('sales.orders_list.loading')} />
                                )}

                                {/* Desktop table */}
                                <div className="hidden md:block overflow-x-auto">
                                    <table className="w-full text-sm border-collapse">
                                        <thead>
                                            <tr className="bg-[#FAF8F4] dark:bg-stone-800/70 border-b border-[#E7E2D8] dark:border-stone-800 text-[11px] uppercase tracking-wider text-stone-500 dark:text-stone-400">
                                                <th className="px-5 py-2.5 text-left font-bold">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleSort('openedAt')}
                                                        className="inline-flex items-center gap-1.5 hover:text-[#1C1917] dark:hover:text-white cursor-pointer"
                                                    >
                                                        <span>{t('sales.orders_list.col_datetime')}</span>
                                                        {renderSortIcon('openedAt')}
                                                    </button>
                                                </th>
                                                <th className="px-4 py-2.5 text-left font-bold">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleSort('orderNumber')}
                                                        className="inline-flex items-center gap-1.5 hover:text-[#1C1917] dark:hover:text-white cursor-pointer"
                                                    >
                                                        <span>{t('sales.orders_list.col_order')}</span>
                                                        {renderSortIcon('orderNumber')}
                                                    </button>
                                                </th>
                                                <th className="px-4 py-2.5 text-left font-bold">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleSort('diningOption')}
                                                        className="inline-flex items-center gap-1.5 hover:text-[#1C1917] dark:hover:text-white cursor-pointer"
                                                    >
                                                        <span>{t('sales.orders_list.col_dining')}</span>
                                                        {renderSortIcon('diningOption')}
                                                    </button>
                                                </th>
                                                <th className="px-4 py-2.5 text-right font-bold">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleSort('total')}
                                                        className="inline-flex items-center justify-end gap-1.5 hover:text-[#1C1917] dark:hover:text-white cursor-pointer"
                                                    >
                                                        <span>{t('sales.orders_list.col_total')}</span>
                                                        {renderSortIcon('total')}
                                                    </button>
                                                </th>
                                                <th className="px-4 py-2.5 w-10" aria-hidden="true" />
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-[#F0EBE1] dark:divide-stone-800/80">
                                            {visibleOrders.map((order) => {
                                                const dt = formatOrderDateTimeLA(order.openedAt)
                                                const diningLabel = order.diningOption || t('sales.orders_list.unassigned_dining')
                                                return (
                                                    <tr
                                                        key={order.orderGuid}
                                                        onClick={() => loadTicketDetail(order)}
                                                        role="button"
                                                        tabIndex={0}
                                                        onKeyDown={(e) => {
                                                            if (e.key === 'Enter' || e.key === ' ') {
                                                                e.preventDefault()
                                                                loadTicketDetail(order)
                                                            }
                                                        }}
                                                        className="group hover:bg-[#FAF8F4] dark:hover:bg-stone-800/60 transition-colors cursor-pointer focus-visible:outline-none focus-visible:bg-[#FAF8F4] dark:focus-visible:bg-stone-800"
                                                    >
                                                        <td className="px-5 py-3 whitespace-nowrap tabular-nums">
                                                            <div className="flex items-center gap-2">
                                                                <span className="font-mono text-xs text-stone-500 dark:text-stone-400">
                                                                    {dt.date}
                                                                </span>
                                                                {dt.time && (
                                                                    <span className="font-mono text-xs font-bold text-[#1C1917] dark:text-stone-100">
                                                                        {dt.time}
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </td>
                                                        <td className="px-4 py-3 whitespace-nowrap">
                                                            <div className="inline-flex items-center gap-2">
                                                                <span className="font-mono font-bold text-[#1C1917] dark:text-stone-100 group-hover:text-[#B91C1C] dark:group-hover:text-red-400 transition-colors">
                                                                    {formatDisplayOrderNumber(order)}
                                                                </span>
                                                                {order.checkCount > 1 && (
                                                                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[#F2EDE4] dark:bg-stone-800 text-stone-600 dark:text-stone-400">
                                                                        {t('sales.orders_list.checks_count').replace('{count}', String(order.checkCount))}
                                                                    </span>
                                                                )}
                                                                {order.hasRefund && (
                                                                    <span className="inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded bg-[#FDF6E7] dark:bg-amber-950/40 text-[#9A6708] dark:text-amber-300 border border-[#EAD9B0] dark:border-amber-800/60">
                                                                        <RotateCcw size={10} />
                                                                        {t('sales.orders_list.refund_badge')}
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </td>
                                                        <td className="px-4 py-3">
                                                            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#FAF8F4] dark:bg-stone-800 text-stone-700 dark:text-stone-300 border border-[#E7E2D8] dark:border-stone-700">
                                                                {diningLabel}
                                                            </span>
                                                        </td>
                                                        <td className="px-4 py-3 text-right whitespace-nowrap font-mono font-bold text-[#1C1917] dark:text-stone-100 tabular-nums">
                                                            {formatUsd(order.total)}
                                                        </td>
                                                        <td className="px-4 py-3 text-right">
                                                            <ChevronRight
                                                                size={16}
                                                                className="inline-block text-stone-300 dark:text-stone-600 group-hover:text-[#B91C1C] dark:group-hover:text-red-400 transition-colors"
                                                            />
                                                        </td>
                                                    </tr>
                                                )
                                            })}
                                        </tbody>
                                    </table>
                                </div>

                                {/* Mobile stacked cards */}
                                <div className="md:hidden divide-y divide-[#F0EBE1] dark:divide-stone-800">
                                    {visibleOrders.map((order) => {
                                        const dt = formatOrderDateTimeLA(order.openedAt)
                                        const diningLabel = order.diningOption || t('sales.orders_list.unassigned_dining')
                                        return (
                                            <button
                                                key={order.orderGuid}
                                                type="button"
                                                onClick={() => loadTicketDetail(order)}
                                                className="w-full px-4 py-3 text-left flex items-center justify-between gap-3 active:bg-[#FAF8F4] dark:active:bg-stone-800/70 transition-colors cursor-pointer"
                                            >
                                                <div className="min-w-0 space-y-1">
                                                    <div className="flex flex-wrap items-center gap-1.5">
                                                        <span className="font-mono text-sm font-bold text-[#1C1917] dark:text-stone-100">
                                                            {formatDisplayOrderNumber(order)}
                                                        </span>
                                                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#FAF8F4] dark:bg-stone-800 text-stone-700 dark:text-stone-300 border border-[#E7E2D8] dark:border-stone-700 truncate max-w-[160px]">
                                                            {diningLabel}
                                                        </span>
                                                        {order.hasRefund && (
                                                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-[#FDF6E7] dark:bg-amber-950/40 text-[#9A6708] dark:text-amber-300 border border-[#EAD9B0] dark:border-amber-800/60">
                                                                <RotateCcw size={9} />
                                                                {t('sales.orders_list.refund_badge')}
                                                            </span>
                                                        )}
                                                    </div>
                                                    <div className="flex items-center gap-1.5 text-[11px] font-mono text-stone-500 dark:text-stone-400 tabular-nums">
                                                        <span>{dt.date}</span>
                                                        {dt.time && (
                                                            <>
                                                                <span>·</span>
                                                                <span className="font-semibold text-stone-700 dark:text-stone-300">{dt.time}</span>
                                                            </>
                                                        )}
                                                        {order.checkCount > 1 && (
                                                            <>
                                                                <span>·</span>
                                                                <span>{t('sales.orders_list.checks_count').replace('{count}', String(order.checkCount))}</span>
                                                            </>
                                                        )}
                                                    </div>
                                                </div>
                                                <div className="flex items-center gap-1.5 shrink-0">
                                                    <div className="text-right">
                                                        <div className="font-mono text-sm font-bold text-[#1C1917] dark:text-stone-100 tabular-nums">
                                                            {formatUsd(order.total)}
                                                        </div>
                                                        <div className="text-[10px] font-semibold text-[#B91C1C] dark:text-red-400">
                                                            {t('sales.orders_list.view_ticket')}
                                                        </div>
                                                    </div>
                                                    <ChevronRight size={15} className="text-stone-300 dark:text-stone-600" />
                                                </div>
                                            </button>
                                        )
                                    })}
                                </div>

                                {/* Footer pagination controls */}
                                <div className="px-4 sm:px-5 py-3 bg-[#FAF8F4]/70 dark:bg-stone-900 border-t border-[#E7E2D8] dark:border-stone-800 flex flex-wrap items-center justify-between gap-2.5">
                                    <span className="text-xs font-medium text-stone-500 dark:text-stone-400 tabular-nums">
                                        {showingText}
                                    </span>
                                    {visibleOrders.length < filteredAndSortedOrders.length && (
                                        <div className="flex items-center gap-2">
                                            <button
                                                type="button"
                                                onClick={() => setVisibleLimit((prev) => prev + PAGE_STEP)}
                                                className="px-3.5 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-[#D8D0C3] dark:border-stone-700 text-xs font-bold text-[#1C1917] dark:text-stone-100 hover:bg-[#F2EDE4] dark:hover:bg-stone-800 transition-colors cursor-pointer"
                                            >
                                                {t('sales.orders_list.show_more')}
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setVisibleLimit(filteredAndSortedOrders.length)}
                                                className="px-3 py-1.5 rounded-xl text-xs font-semibold text-[#B91C1C] dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors cursor-pointer"
                                            >
                                                {t('sales.orders_list.show_all')}
                                            </button>
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}
                    </>
                )}
            </section>

            {/* Official printable thermal receipt modal portaled to body so it floats cleanly above z-10 containers */}
            {mounted && createPortal(
                <ReceiptDetailModal
                    open={Boolean(selectedOrder)}
                    loading={ticketLoading}
                    error={ticketError}
                    checkId={selectedOrder?.checkGuid || selectedOrder?.orderNumber || null}
                    orderId={selectedOrder?.orderGuid || null}
                    storeId={effectiveStoreId}
                    storeName={displayStoreBadge}
                    data={ticketData}
                    onClose={closeTicket}
                    onRetry={() => {
                        if (selectedOrder) loadTicketDetail(selectedOrder)
                    }}
                />,
                document.body
            )}
        </>
    )
}
