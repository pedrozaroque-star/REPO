/**
 * @module components/descuentos/DrillDownModal
 * @description Modal de detalle transaccional (drill-down) para Tacos Gavilan Auditoría de Descuentos.
 *              Consulta `/api/discounts/audit?mode=transactions` con búsqueda, ordenamiento, paginación keyset
 *              y exportación CSV segura sin leer Supabase directamente desde el navegador.
 *
 * @businessRules
 * - Respeta RBAC del servidor y el rango `startDate..endDate` acotado (avisa si excede 31 días para transacciones).
 * - Preserva signo real de `discountAmount` (`USD`, `tabular-nums`); fechas `MM/DD/YYYY` y hora `America/Los_Angeles`.
 * - Nombres de sucursal siempre limpios (sin prefijos `#`) vía `cleanStoreName`.
 * - Pie de tabla (`<tfoot>`) estrictamente `bg-slate-100 dark:bg-slate-800/90`.
 *
 * @dataFlow
 * - `DrillDownModal` -> `GET /api/discounts/audit?mode=transactions&...` (con `AbortController`) -> filas -> click `#Check` abre `ReceiptDetailModal`.
 *
 * @notes
 * - Soporta cierre con `Escape`, clic fuera, búsqueda con debounce (300ms), `<SurpriseLoader size="sm" />` en carga y `Loader2` compacto solo dentro de botones.
 */

'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    AlertTriangle,
    ArrowUpDown,
    FileSpreadsheet,
    Loader2,
    Receipt,
    Search,
    X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { SurpriseLoader } from '@/components/SurpriseLoader'
import type { TransactionRow, TransactionsResponse } from './types'
import {
    cleanStoreName,
    downloadCsvFile,
    formatLaDateTimeUs,
    formatUsDate,
    formatUsd,
} from './utils'

export interface DrillDownModalProps {
    open: boolean
    title: string
    subtitle?: string
    startDate: string
    endDate: string
    storeId: string
    focus: string
    initialSearch?: string
    onClose: () => void
    onOpenReceipt: (row: TransactionRow) => void
}

type SortDir = 'asc' | 'desc'

function safeFinite(n: number | null | undefined): number {
    return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

function ModalSortIcon({ active, dir }: { active: boolean; dir: SortDir }) {
    if (!active) return <ArrowUpDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
    return (
        <span className="text-[11px] font-bold text-red-600 dark:text-red-400 shrink-0" aria-hidden="true">
            {dir === 'asc' ? '↑' : '↓'}
        </span>
    )
}

export function DrillDownModal({
    open,
    title,
    subtitle,
    startDate,
    endDate,
    storeId,
    focus,
    initialSearch = '',
    onClose,
    onOpenReceipt,
}: DrillDownModalProps) {
    const { t } = useLanguage()
    const [searchInput, setSearchInput] = useState(initialSearch)
    const [debouncedSearch, setDebouncedSearch] = useState(initialSearch)
    const [sortBy, setSortBy] = useState<string>('business_date')
    const [sortDir, setSortDir] = useState<SortDir>('desc')
    const [items, setItems] = useState<TransactionRow[]>([])
    const [nextCursor, setNextCursor] = useState<{ date: string; id: string } | null>(null)
    const [hasMore, setHasMore] = useState(false)
    const [loading, setLoading] = useState(false)
    const [loadingMore, setLoadingMore] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const abortRef = useRef<AbortController | null>(null)
    const reqSeqRef = useRef(0)

    // Sync initial search when opening for a new target
    useEffect(() => {
        if (!open) return
        setSearchInput(initialSearch)
        setDebouncedSearch(initialSearch)
        setItems([])
        setNextCursor(null)
        setHasMore(false)
        setError(null)
    }, [open, initialSearch, focus, storeId, startDate, endDate, title])

    // Escape key & scroll lock
    useEffect(() => {
        if (!open) return
        const prevOverflow = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => {
            document.body.style.overflow = prevOverflow
            window.removeEventListener('keydown', onKeyDown)
        }
    }, [open, onClose])

    // Debounce search input
    useEffect(() => {
        if (!open) return
        const timer = window.setTimeout(() => {
            setDebouncedSearch(searchInput.trim())
        }, 300)
        return () => window.clearTimeout(timer)
    }, [searchInput, open])

    const fetchPage = useCallback(
        async (cursor: { date: string; id: string } | null, append: boolean) => {
            if (!open) return
            if (abortRef.current) abortRef.current.abort()
            const controller = new AbortController()
            abortRef.current = controller
            const seq = ++reqSeqRef.current

            if (append) setLoadingMore(true)
            else setLoading(true)
            setError(null)

            try {
                const params = new URLSearchParams({
                    mode: 'transactions',
                    startDate,
                    endDate,
                    storeId: storeId || 'all',
                    focus: focus || 'all',
                    sortBy,
                    sortDir,
                    limit: '50',
                })
                if (debouncedSearch) params.set('search', debouncedSearch.slice(0, 80))
                if (cursor) {
                    params.set('cursorDate', cursor.date)
                    params.set('cursorId', cursor.id)
                }

                const res = await fetch(`/api/discounts/audit?${params.toString()}`, {
                    method: 'GET',
                    cache: 'no-store',
                    signal: controller.signal,
                })
                const json = (await res.json().catch(() => ({}))) as Partial<TransactionsResponse> & {
                    error?: string
                }
                if (seq !== reqSeqRef.current) return
                if (!res.ok || !json.ok) {
                    throw new Error(json.error || t('descuentos.error_loading'))
                }
                const fetched = Array.isArray(json.items) ? json.items : []
                setItems(prev => {
                    if (!append) return fetched
                    const seen = new Set(prev.map(r => r.id))
                    return [...prev, ...fetched.filter(r => !seen.has(r.id))]
                })
                setNextCursor(json.nextCursor ?? null)
                setHasMore(Boolean(json.hasMore))
            } catch (err: unknown) {
                if ((err as { name?: string })?.name === 'AbortError') return
                if (seq !== reqSeqRef.current) return
                const msg = err instanceof Error ? err.message : t('descuentos.error_loading')
                setError(msg)
            } finally {
                if (seq === reqSeqRef.current) {
                    setLoading(false)
                    setLoadingMore(false)
                }
            }
        },
        [open, startDate, endDate, storeId, focus, sortBy, sortDir, debouncedSearch, t]
    )

    useEffect(() => {
        if (!open) return
        fetchPage(null, false)
        return () => {
            if (abortRef.current) abortRef.current.abort()
        }
    }, [open, fetchPage])

    const handleSort = (col: string) => {
        if (sortBy === col) {
            setSortDir(prev => (prev === 'asc' ? 'desc' : 'asc'))
        } else {
            setSortBy(col)
            setSortDir(col === 'discount_amount' || col === 'business_date' ? 'desc' : 'asc')
        }
    }

    const totalUsd = useMemo(
        () => items.reduce((sum, r) => sum + safeFinite(r.discountAmount), 0),
        [items]
    )

    const handleExportLoaded = () => {
        if (items.length === 0) return
        const headers = [
            'Business Date',
            'Opened Date (PT)',
            'Store',
            'Discount Reason',
            'Cashier',
            'Approver',
            'Order ID',
            'Check ID',
            'Scope',
            'Amount (USD)',
        ]
        const rows = items.map(r => [
            formatUsDate(r.businessDate),
            r.openedDate ? formatLaDateTimeUs(r.openedDate) : '',
            cleanStoreName(r.storeName),
            r.discountName,
            r.serverName || '',
            r.approverName || '',
            r.orderId || '',
            r.checkId || '',
            r.discountScope || '',
            safeFinite(r.discountAmount).toFixed(2),
        ])
        downloadCsvFile(`tacos-gavilan-discounts-detail-${startDate}_${endDate}.csv`, headers, rows)
    }

    if (!open) return null

    return (
        <div
            className="fixed inset-0 z-[100] flex items-center justify-center p-2 sm:p-4 print:hidden"
            role="dialog"
            aria-modal="true"
            aria-labelledby="drilldown-modal-title"
        >
            <div
                className="absolute inset-0 bg-slate-900/45 dark:bg-slate-950/75 backdrop-blur-[2px]"
                onClick={onClose}
                aria-hidden="true"
            />

            <div className="relative z-10 w-full max-w-5xl max-h-[90vh] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
                {/* Header */}
                <div className="px-4 sm:px-6 py-4 bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-700 flex flex-wrap items-start justify-between gap-3 shrink-0">
                    <div className="min-w-0">
                        <h2
                            id="drilldown-modal-title"
                            className="text-base sm:text-lg font-bold text-slate-900 dark:text-white break-words"
                        >
                            {title}
                        </h2>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 font-mono tabular-nums">
                            {subtitle ? `${subtitle} · ` : ''}
                            {formatUsDate(startDate)} – {formatUsDate(endDate)}
                        </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        <button
                            type="button"
                            onClick={handleExportLoaded}
                            disabled={items.length === 0}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
                        >
                            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                            <span>{t('descuentos.modal_export')}</span>
                        </button>
                        <button
                            type="button"
                            onClick={onClose}
                            aria-label={t('descuentos.modal_close')}
                            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-700/70 transition-colors cursor-pointer"
                        >
                            <X className="w-5 h-5" />
                        </button>
                    </div>
                </div>

                {/* Search bar */}
                <div className="px-4 sm:px-6 py-3 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
                    <div className="relative max-w-md">
                        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                            type="text"
                            value={searchInput}
                            onChange={e => setSearchInput(e.target.value)}
                            placeholder={t('descuentos.modal_search')}
                            className="w-full pl-9 pr-8 py-2 rounded-xl text-base sm:text-sm bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-600/25 focus:border-red-600"
                        />
                        {searchInput && (
                            <button
                                type="button"
                                onClick={() => setSearchInput('')}
                                aria-label={t('descuentos.search_clear')}
                                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer"
                            >
                                <X className="w-3.5 h-3.5" />
                            </button>
                        )}
                    </div>
                </div>

                {/* Body */}
                <div className="relative flex-1 overflow-y-auto">
                    {loading && items.length > 0 && (
                        <SurpriseLoader overlay size="sm" message={t('descuentos.loading')} />
                    )}

                    {error && (
                        <div
                            role="alert"
                            className="m-4 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/35 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-sm text-red-800 dark:text-red-200"
                        >
                            <div className="flex items-center gap-2 min-w-0">
                                <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                                <span className="break-words">{error}</span>
                            </div>
                            <button
                                type="button"
                                onClick={() => fetchPage(null, false)}
                                className="px-3 py-1 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-50 cursor-pointer"
                            >
                                {t('descuentos.retry')}
                            </button>
                        </div>
                    )}

                    {loading && items.length === 0 ? (
                        <SurpriseLoader size="sm" message={t('descuentos.loading')} />
                    ) : !error && items.length === 0 ? (
                        <div className="py-16 px-4 text-center text-sm text-slate-500 dark:text-slate-400">
                            {t('descuentos.modal_empty')}
                        </div>
                    ) : (
                        <div className="overflow-x-auto">
                            <table className="w-full text-left border-collapse min-w-[780px]">
                                <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-[11px] uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400">
                                    <tr>
                                        <th className="px-4 py-2.5">
                                            <button
                                                type="button"
                                                onClick={() => handleSort('business_date')}
                                                className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                            >
                                                <span>{t('descuentos.col_time')}</span>
                                                <ModalSortIcon active={sortBy === 'business_date'} dir={sortDir} />
                                            </button>
                                        </th>
                                        <th className="px-4 py-2.5">
                                            <button
                                                type="button"
                                                onClick={() => handleSort('store_name')}
                                                className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                            >
                                                <span>{t('descuentos.store')}</span>
                                                <ModalSortIcon active={sortBy === 'store_name'} dir={sortDir} />
                                            </button>
                                        </th>
                                        <th className="px-4 py-2.5">
                                            <button
                                                type="button"
                                                onClick={() => handleSort('discount_name')}
                                                className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                            >
                                                <span>{t('descuentos.col_reason')}</span>
                                                <ModalSortIcon active={sortBy === 'discount_name'} dir={sortDir} />
                                            </button>
                                        </th>
                                        <th className="px-4 py-2.5">{t('descuentos.col_cashier_approver')}</th>
                                        <th className="px-4 py-2.5">{t('descuentos.col_check')}</th>
                                        <th className="px-4 py-2.5 text-right">
                                            <button
                                                type="button"
                                                onClick={() => handleSort('discount_amount')}
                                                className="inline-flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                            >
                                                <span>{t('descuentos.amount')}</span>
                                                <ModalSortIcon active={sortBy === 'discount_amount'} dir={sortDir} />
                                            </button>
                                        </th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs sm:text-sm">
                                    {items.map(row => {
                                        const primary = row.serverName || row.approverName || t('descuentos.unknown_cashier')
                                        const showApprover =
                                            row.approverName &&
                                            row.serverName &&
                                            row.approverName.toLowerCase().trim() !== row.serverName.toLowerCase().trim()
                                        return (
                                            <tr key={row.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition-colors">
                                                <td className="px-4 py-2.5 whitespace-nowrap font-mono tabular-nums text-xs text-slate-600 dark:text-slate-400">
                                                    {row.openedDate
                                                        ? formatLaDateTimeUs(row.openedDate)
                                                        : formatUsDate(row.businessDate)}
                                                </td>
                                                <td className="px-4 py-2.5 whitespace-nowrap font-semibold text-slate-900 dark:text-slate-100">
                                                    {cleanStoreName(row.storeName)}
                                                </td>
                                                <td className="px-4 py-2.5 font-medium text-slate-800 dark:text-slate-200">
                                                    {row.discountName}
                                                </td>
                                                <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300">
                                                    <div>{primary}</div>
                                                    {showApprover && (
                                                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                                            {t('descuentos.receipt_approver')}: {row.approverName}
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="px-4 py-2.5 whitespace-nowrap">
                                                    {row.orderId ? (
                                                        <button
                                                            type="button"
                                                            onClick={() => onOpenReceipt(row)}
                                                            className="inline-flex items-center gap-1 font-mono tabular-nums font-semibold text-red-700 dark:text-red-400 hover:underline cursor-pointer"
                                                        >
                                                            <Receipt className="w-3.5 h-3.5 shrink-0" />
                                                            <span>#{row.checkId || row.orderId.slice(0, 6)}</span>
                                                        </button>
                                                    ) : (
                                                        <span className="font-mono text-slate-400">
                                                            {row.checkId ? `#${row.checkId}` : '—'}
                                                        </span>
                                                    )}
                                                </td>
                                                <td className="px-4 py-2.5 text-right whitespace-nowrap font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                                                    {formatUsd(row.discountAmount)}
                                                </td>
                                            </tr>
                                        )
                                    })}
                                </tbody>
                                <tfoot className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-t-2 border-slate-300 dark:border-slate-700 text-xs sm:text-sm font-bold">
                                    <tr>
                                        <td colSpan={5} className="px-4 py-3 uppercase tracking-wide">
                                            {t('descuentos.modal_showing').replace('{count}', String(items.length))}
                                        </td>
                                        <td className="px-4 py-3 text-right font-mono tabular-nums text-red-700 dark:text-red-400">
                                            {formatUsd(totalUsd)}
                                        </td>
                                    </tr>
                                </tfoot>
                            </table>
                        </div>
                    )}

                    {hasMore && nextCursor && (
                        <div className="py-3 flex justify-center border-t border-slate-100 dark:border-slate-800">
                            <button
                                type="button"
                                onClick={() => fetchPage(nextCursor, true)}
                                disabled={loadingMore}
                                className="inline-flex items-center gap-2 px-4 py-1.5 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                            >
                                {loadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin text-red-600" />}
                                <span>{t('descuentos.load_more')}</span>
                            </button>
                        </div>
                    )}
                </div>

                {/* Footer */}
                <div className="px-4 sm:px-6 py-3 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-700 flex items-center justify-between gap-3 shrink-0">
                    <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        {t('descuentos.modal_showing').replace('{count}', String(items.length))}
                        {hasMore ? '+' : ''}
                    </span>
                    <button
                        type="button"
                        onClick={onClose}
                        className="px-4 py-1.5 rounded-xl text-xs sm:text-sm font-semibold bg-red-600 hover:bg-red-700 text-white transition-colors cursor-pointer"
                    >
                        {t('descuentos.modal_close')}
                    </button>
                </div>
            </div>
        </div>
    )
}
