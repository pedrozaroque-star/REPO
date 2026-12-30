/**
 * @module components/descuentos/DiscountsTablesTabs
 * @description Tablas nativas SM TEG del módulo Auditoría de Descuentos (Tacos Gavilan):
 *              - `ByReasonTable`: resumen ordenable por tipo de descuento con barra de participación (`% Share`).
 *              - `ByCashierTable`: filas expandibles alineadas con sub-tabla de desglose (corrige desalineación vertical).
 *              - `DoubleDiscountsTable`: detector de doble descuento con severidad, verificación DB vs legado y advertencia de montos iguales.
 *              - `TransactionsTable`: libro mayor paginado por keyset desde `/api/discounts/audit?mode=transactions`.
 *
 * @businessRules
 * - Valores monetarios siempre en `USD` (`tabular-nums`); fechas en `MM/DD/YYYY` y hora en `America/Los_Angeles`.
 * - Nombres de sucursal siempre limpios (sin prefijos `#`) y ordenados alfabéticamente (A–Z) vía `cleanStoreName`.
 * - Cero lecturas directas de Supabase desde el navegador: todo proviene de `/api/discounts/audit`.
 * - Preserva el signo real de `discountAmount` (reembolsos o reversos negativos no se convierten con `Math.abs`).
 * - Pies de tabla (`<tfoot>`) siempre `bg-slate-100 dark:bg-slate-800/90` (nunca `bg-slate-900` en modo claro).
 *
 * @dataFlow
 * - `app/admin/auditoria-descuentos/page.tsx` -> props tipadas (`./types`) -> callbacks de drill-down, recibo Toast y exportación CSV.
 *
 * @notes
 * - Usa `<SurpriseLoader size="sm" />` (o `overlay`) en toda carga de datos; `<Loader2 />` únicamente dentro del botón compacto activo de exportación o "Cargar más".
 * - 100% bilingüe ES/EN mediante `useLanguage()` (`descuentos.*`).
 */

'use client'

import React, { useMemo, useState } from 'react'
import {
    AlertTriangle,
    ArrowUpDown,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    FileSpreadsheet,
    Loader2,
    Receipt,
    ShieldAlert,
    ShieldCheck,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { SurpriseLoader } from '@/components/SurpriseLoader'
import type {
    DiscountAuditSummaryResponse,
    DoubleDiscountTicket,
    TransactionRow,
} from './types'
import {
    cleanStoreName,
    formatLaDateTimeUs,
    formatLaTime,
    formatPct,
    formatUsDate,
    formatUsd,
} from './utils'

type ReasonRow = DiscountAuditSummaryResponse['byReason'][number]
type CashierRow = DiscountAuditSummaryResponse['byCashier'][number]

type SortDir = 'asc' | 'desc'

export interface ByReasonTableProps {
    reasons: ReasonRow[]
    totalAmount: number
    totalCount: number
    loading?: boolean
    onSelectReason: (reasonName: string) => void
    onExportCsv: () => void
    exporting?: boolean
}

export interface ByCashierTableProps {
    cashiers: CashierRow[]
    loading?: boolean
    onSelectCashier: (cashierName: string) => void
    onSelectCashierReason?: (cashierName: string, reasonName: string) => void
    onExportCsv: () => void
    exporting?: boolean
    initialExpandedCashier?: string | null
}

export type DoubleSeverityFilter = 'ALL' | 'HIGH' | 'MEDIUM' | 'LOW'

export interface DoubleDiscountsTableProps {
    tickets: DoubleDiscountTicket[]
    totalCount: number
    loading?: boolean
    error?: string | null
    onRetry?: () => void
    severityFilter: DoubleSeverityFilter
    onSeverityFilterChange: (severity: DoubleSeverityFilter) => void
    page: number
    pageSize: number
    onPageChange: (nextPage: number) => void
    onOpenReceipt: (ticket: DoubleDiscountTicket) => void
    onExportCsv: () => void
    exporting?: boolean
}

export interface TransactionsTableProps {
    items: TransactionRow[]
    loading?: boolean
    loadingMore?: boolean
    error?: string | null
    hasMore: boolean
    sortBy: string
    sortDir: SortDir
    onSortChange: (col: string) => void
    onLoadMore: () => void
    onRetry?: () => void
    onOpenReceipt: (row: TransactionRow) => void
    onExportCsv: () => void
    exporting?: boolean
}

function safeFinite(n: number | null | undefined): number {
    return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

function SortIcon({ active, dir }: { active: boolean; dir: SortDir }) {
    if (!active) {
        return <ArrowUpDown className="w-3.5 h-3.5 text-slate-400 dark:text-slate-500 shrink-0" />
    }
    return (
        <span className="text-[11px] font-bold text-red-600 dark:text-red-400 shrink-0" aria-hidden="true">
            {dir === 'asc' ? '↑' : '↓'}
        </span>
    )
}

function ExportButton({
    onClick,
    exporting,
    label,
    exportingLabel,
    disabled,
}: {
    onClick: () => void
    exporting?: boolean
    label: string
    exportingLabel: string
    disabled?: boolean
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled || exporting}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer shrink-0"
        >
            {exporting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600 dark:text-emerald-400" />
            ) : (
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            )}
            <span>{exporting ? exportingLabel : label}</span>
        </button>
    )
}

function TableErrorBanner({
    message,
    retryLabel,
    onRetry,
}: {
    message: string
    retryLabel: string
    onRetry?: () => void
}) {
    return (
        <div
            role="alert"
            className="m-4 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/35 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-sm text-red-800 dark:text-red-200"
        >
            <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                <span className="break-words">{message}</span>
            </div>
            {onRetry && (
                <button
                    type="button"
                    onClick={onRetry}
                    className="px-3 py-1 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/60 transition-colors cursor-pointer"
                >
                    {retryLabel}
                </button>
            )}
        </div>
    )
}

export function ByReasonTable({
    reasons,
    totalAmount,
    totalCount,
    loading = false,
    onSelectReason,
    onExportCsv,
    exporting = false,
}: ByReasonTableProps) {
    const { t } = useLanguage()
    const [sortCol, setSortCol] = useState<'name' | 'count' | 'avgAmount' | 'amount' | 'pctShare'>('amount')
    const [sortDir, setSortDir] = useState<SortDir>('desc')

    const handleSort = (col: typeof sortCol) => {
        if (sortCol === col) {
            setSortDir(prev => (prev === 'asc' ? 'desc' : 'asc'))
        } else {
            setSortCol(col)
            setSortDir(col === 'name' ? 'asc' : 'desc')
        }
    }

    const sortedRows = useMemo(() => {
        const list = [...reasons]
        list.sort((a, b) => {
            let cmp = 0
            if (sortCol === 'name') {
                cmp = String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' })
            } else {
                cmp = safeFinite(a[sortCol]) - safeFinite(b[sortCol])
            }
            return sortDir === 'asc' ? cmp : -cmp
        })
        return list
    }, [reasons, sortCol, sortDir])

    const footerAvg = totalCount > 0 ? safeFinite(totalAmount) / totalCount : 0

    return (
        <div className="relative bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xs overflow-hidden">
            {loading && reasons.length > 0 && (
                <SurpriseLoader overlay size="sm" message={t('descuentos.loading')} />
            )}

            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-800/40">
                <div className="flex items-center gap-2.5 min-w-0">
                    <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                        {t('descuentos.general_summary')}
                    </h2>
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 tabular-nums">
                        {reasons.length}
                    </span>
                </div>
                <ExportButton
                    onClick={onExportCsv}
                    exporting={exporting}
                    disabled={reasons.length === 0}
                    label={t('descuentos.export_csv')}
                    exportingLabel={t('descuentos.exporting')}
                />
            </div>

            {loading && reasons.length === 0 ? (
                <SurpriseLoader size="sm" message={t('descuentos.loading')} />
            ) : reasons.length === 0 ? (
                <div className="py-14 px-4 text-center text-sm text-slate-500 dark:text-slate-400">
                    {t('descuentos.no_discounts')}
                </div>
            ) : (
                <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse min-w-[640px]">
                        <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400">
                            <tr>
                                <th className="px-4 sm:px-5 py-3">
                                    <button
                                        type="button"
                                        onClick={() => handleSort('name')}
                                        className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                    >
                                        <span>{t('descuentos.col_reason')}</span>
                                        <SortIcon active={sortCol === 'name'} dir={sortDir} />
                                    </button>
                                </th>
                                <th className="px-4 py-3 text-right">
                                    <button
                                        type="button"
                                        onClick={() => handleSort('count')}
                                        className="inline-flex items-center justify-end gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                    >
                                        <span>{t('descuentos.col_count')}</span>
                                        <SortIcon active={sortCol === 'count'} dir={sortDir} />
                                    </button>
                                </th>
                                <th className="px-4 py-3 text-right">
                                    <button
                                        type="button"
                                        onClick={() => handleSort('avgAmount')}
                                        className="inline-flex items-center justify-end gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                    >
                                        <span>{t('descuentos.col_avg')}</span>
                                        <SortIcon active={sortCol === 'avgAmount'} dir={sortDir} />
                                    </button>
                                </th>
                                <th className="px-4 py-3 text-right">
                                    <button
                                        type="button"
                                        onClick={() => handleSort('amount')}
                                        className="inline-flex items-center justify-end gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                    >
                                        <span>{t('descuentos.col_total')}</span>
                                        <SortIcon active={sortCol === 'amount'} dir={sortDir} />
                                    </button>
                                </th>
                                <th className="px-4 sm:px-5 py-3 w-[200px]">
                                    <button
                                        type="button"
                                        onClick={() => handleSort('pctShare')}
                                        className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                    >
                                        <span>{t('descuentos.col_share')}</span>
                                        <SortIcon active={sortCol === 'pctShare'} dir={sortDir} />
                                    </button>
                                </th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-sm">
                            {sortedRows.map(row => {
                                const share = Math.max(0, Math.min(100, safeFinite(row.pctShare)))
                                return (
                                    <tr
                                        key={row.name}
                                        role="button"
                                        tabIndex={0}
                                        onClick={() => onSelectReason(row.name)}
                                        onKeyDown={e => {
                                            if (e.key === 'Enter' || e.key === ' ') {
                                                e.preventDefault()
                                                onSelectReason(row.name)
                                            }
                                        }}
                                        className="hover:bg-red-50/40 dark:hover:bg-slate-800/60 transition-colors cursor-pointer focus:outline-none focus:bg-red-50/50 dark:focus:bg-slate-800/70"
                                    >
                                        <td className="px-4 sm:px-5 py-3 font-semibold text-slate-900 dark:text-slate-100">
                                            {row.name}
                                        </td>
                                        <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                                            {safeFinite(row.count).toLocaleString('en-US')}
                                        </td>
                                        <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                                            {formatUsd(row.avgAmount)}
                                        </td>
                                        <td className="px-4 py-3 text-right font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                                            {formatUsd(row.amount)}
                                        </td>
                                        <td className="px-4 sm:px-5 py-3">
                                            <div className="flex items-center gap-2.5">
                                                <div className="flex-1 h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                                                    <div
                                                        className="h-full rounded-full bg-red-600 transition-all duration-300"
                                                        style={{ width: `${share}%` }}
                                                    />
                                                </div>
                                                <span className="w-12 text-right text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400 shrink-0">
                                                    {formatPct(row.pctShare)}
                                                </span>
                                            </div>
                                        </td>
                                    </tr>
                                )
                            })}
                        </tbody>
                        <tfoot className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-t-2 border-slate-300 dark:border-slate-700 text-xs sm:text-sm font-bold">
                            <tr>
                                <td className="px-4 sm:px-5 py-3 uppercase tracking-wide">
                                    {t('descuentos.kpi_grand_total')}
                                </td>
                                <td className="px-4 py-3 text-right font-mono tabular-nums">
                                    {safeFinite(totalCount).toLocaleString('en-US')}
                                </td>
                                <td className="px-4 py-3 text-right font-mono tabular-nums">
                                    {formatUsd(footerAvg)}
                                </td>
                                <td className="px-4 py-3 text-right font-mono tabular-nums text-red-700 dark:text-red-400">
                                    {formatUsd(totalAmount)}
                                </td>
                                <td className="px-4 sm:px-5 py-3 text-right font-mono tabular-nums">
                                    {totalAmount > 0 ? '100.00%' : '—'}
                                </td>
                            </tr>
                        </tfoot>
                    </table>
                </div>
            )}
        </div>
    )
}

export function ByCashierTable({
    cashiers,
    loading = false,
    onSelectCashier,
    onSelectCashierReason,
    onExportCsv,
    exporting = false,
    initialExpandedCashier = null,
}: ByCashierTableProps) {
    const { t } = useLanguage()
    const [sortCol, setSortCol] = useState<'name' | 'totalCount' | 'totalAmount' | 'topDiscount'>('totalAmount')
    const [sortDir, setSortDir] = useState<SortDir>('desc')
    const [expanded, setExpanded] = useState<Set<string>>(() => {
        const s = new Set<string>()
        if (initialExpandedCashier) s.add(initialExpandedCashier)
        return s
    })

    const toggleExpand = (cashierKey: string) => {
        setExpanded(prev => {
            const next = new Set(prev)
            if (next.has(cashierKey)) next.delete(cashierKey)
            else next.add(cashierKey)
            return next
        })
    }

    const handleSort = (col: typeof sortCol) => {
        if (sortCol === col) {
            setSortDir(prev => (prev === 'asc' ? 'desc' : 'asc'))
        } else {
            setSortCol(col)
            setSortDir(col === 'name' || col === 'topDiscount' ? 'asc' : 'desc')
        }
    }

    const sortedCashiers = useMemo(() => {
        const list = [...cashiers]
        list.sort((a, b) => {
            let cmp = 0
            if (sortCol === 'name') {
                cmp = String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' })
            } else if (sortCol === 'topDiscount') {
                cmp = String(a.topDiscount || '').localeCompare(String(b.topDiscount || ''), 'en', { sensitivity: 'base' })
            } else {
                cmp = safeFinite(a[sortCol]) - safeFinite(b[sortCol])
            }
            return sortDir === 'asc' ? cmp : -cmp
        })
        return list
    }, [cashiers, sortCol, sortDir])

    const totals = useMemo(() => {
        return cashiers.reduce(
            (acc, c) => ({
                count: acc.count + safeFinite(c.totalCount),
                amount: acc.amount + safeFinite(c.totalAmount),
            }),
            { count: 0, amount: 0 }
        )
    }, [cashiers])

    return (
        <div className="relative bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xs overflow-hidden">
            {loading && cashiers.length > 0 && (
                <SurpriseLoader overlay size="sm" message={t('descuentos.loading')} />
            )}

            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-800/40">
                <div className="flex items-center gap-2.5 min-w-0">
                    <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                        {t('descuentos.breakdown_by_cashier')}
                    </h2>
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 tabular-nums">
                        {cashiers.length}
                    </span>
                </div>
                <ExportButton
                    onClick={onExportCsv}
                    exporting={exporting}
                    disabled={cashiers.length === 0}
                    label={t('descuentos.export_csv')}
                    exportingLabel={t('descuentos.exporting')}
                />
            </div>

            {loading && cashiers.length === 0 ? (
                <SurpriseLoader size="sm" message={t('descuentos.loading')} />
            ) : cashiers.length === 0 ? (
                <div className="py-14 px-4 text-center text-sm text-slate-500 dark:text-slate-400">
                    {t('descuentos.no_discounts')}
                </div>
            ) : (
                <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse min-w-[740px]">
                        <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400">
                            <tr>
                                <th className="w-10 px-3 py-3" aria-label={t('descuentos.expand_breakdown')} />
                                <th className="px-3 py-3">
                                    <button
                                        type="button"
                                        onClick={() => handleSort('name')}
                                        className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                    >
                                        <span>{t('descuentos.col_cashier')}</span>
                                        <SortIcon active={sortCol === 'name'} dir={sortDir} />
                                    </button>
                                </th>
                                <th className="px-4 py-3">{t('descuentos.store')}</th>
                                <th className="px-4 py-3 text-right">
                                    <button
                                        type="button"
                                        onClick={() => handleSort('totalCount')}
                                        className="inline-flex items-center justify-end gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                    >
                                        <span>{t('descuentos.col_tickets')}</span>
                                        <SortIcon active={sortCol === 'totalCount'} dir={sortDir} />
                                    </button>
                                </th>
                                <th className="px-4 py-3 text-right">
                                    <button
                                        type="button"
                                        onClick={() => handleSort('totalAmount')}
                                        className="inline-flex items-center justify-end gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                    >
                                        <span>{t('descuentos.col_total')}</span>
                                        <SortIcon active={sortCol === 'totalAmount'} dir={sortDir} />
                                    </button>
                                </th>
                                <th className="px-4 py-3">
                                    <button
                                        type="button"
                                        onClick={() => handleSort('topDiscount')}
                                        className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                    >
                                        <span>{t('descuentos.col_top_discount')}</span>
                                        <SortIcon active={sortCol === 'topDiscount'} dir={sortDir} />
                                    </button>
                                </th>
                                <th className="px-4 py-3 text-right" />
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-sm">
                            {sortedCashiers.map(c => {
                                const displayName = c.name || t('descuentos.unknown_cashier')
                                const isOpen = expanded.has(displayName)
                                const cleanStores = Array.from(
                                    new Set((c.stores || []).map(s => cleanStoreName(s)).filter(Boolean))
                                ).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
                                const storeSummary = cleanStores.join(', ')
                                const breakdowns = [...(c.breakdowns || [])].sort(
                                    (a, b) => safeFinite(b.amount) - safeFinite(a.amount)
                                )

                                return (
                                    <React.Fragment key={displayName}>
                                        <tr className="hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition-colors">
                                            <td className="px-3 py-3 text-center">
                                                <button
                                                    type="button"
                                                    onClick={() => toggleExpand(displayName)}
                                                    aria-expanded={isOpen}
                                                    aria-label={isOpen ? t('descuentos.collapse_breakdown') : t('descuentos.expand_breakdown')}
                                                    className="p-1 rounded-md text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                                                >
                                                    <ChevronDown
                                                        className={`w-4 h-4 transition-transform duration-150 ${isOpen ? 'rotate-180 text-red-600 dark:text-red-400' : ''}`}
                                                    />
                                                </button>
                                            </td>
                                            <td className="px-3 py-3 font-semibold text-slate-900 dark:text-slate-100">
                                                <button
                                                    type="button"
                                                    onClick={() => onSelectCashier(c.name)}
                                                    className="text-left hover:text-red-600 dark:hover:text-red-400 hover:underline cursor-pointer"
                                                >
                                                    {displayName}
                                                </button>
                                            </td>
                                            <td className="px-4 py-3 text-xs text-slate-600 dark:text-slate-400 max-w-[240px]">
                                                <span className="line-clamp-2" title={storeSummary}>
                                                    {storeSummary || '—'}
                                                </span>
                                            </td>
                                            <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                                                {safeFinite(c.totalCount).toLocaleString('en-US')}
                                            </td>
                                            <td className="px-4 py-3 text-right font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                                                {formatUsd(c.totalAmount)}
                                            </td>
                                            <td className="px-4 py-3">
                                                {c.topDiscount ? (
                                                    <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 max-w-[190px] truncate" title={c.topDiscount}>
                                                        {c.topDiscount}
                                                    </span>
                                                ) : (
                                                    <span className="text-slate-400">—</span>
                                                )}
                                            </td>
                                            <td className="px-4 py-3 text-right">
                                                <button
                                                    type="button"
                                                    onClick={() => onSelectCashier(c.name)}
                                                    className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-red-300 hover:text-red-700 dark:hover:border-red-800 dark:hover:text-red-400 transition-colors cursor-pointer whitespace-nowrap"
                                                >
                                                    {t('descuentos.view_details')}
                                                </button>
                                            </td>
                                        </tr>

                                        {isOpen && (
                                            <tr className="bg-slate-50/90 dark:bg-slate-800/35">
                                                <td colSpan={7} className="px-4 sm:px-8 py-3 border-b border-slate-200 dark:border-slate-800">
                                                    {breakdowns.length === 0 ? (
                                                        <div className="text-xs text-slate-500 dark:text-slate-400 py-2">
                                                            {t('descuentos.no_data')}
                                                        </div>
                                                    ) : (
                                                        <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-900 overflow-hidden">
                                                            <table className="w-full text-xs border-collapse">
                                                                <thead className="bg-slate-50 dark:bg-slate-800/70 text-[10px] uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-700/80">
                                                                    <tr>
                                                                        <th className="px-3.5 py-2 text-left">{t('descuentos.discount_type')}</th>
                                                                        <th className="px-3.5 py-2 text-right">{t('descuentos.col_count')}</th>
                                                                        <th className="px-3.5 py-2 text-right">{t('descuentos.col_avg')}</th>
                                                                        <th className="px-3.5 py-2 text-right">{t('descuentos.col_total')}</th>
                                                                    </tr>
                                                                </thead>
                                                                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                                                                    {breakdowns.map(bd => (
                                                                        <tr
                                                                            key={bd.name}
                                                                            onClick={() =>
                                                                                onSelectCashierReason
                                                                                    ? onSelectCashierReason(c.name, bd.name)
                                                                                    : onSelectCashier(c.name)
                                                                            }
                                                                            className="hover:bg-red-50/40 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
                                                                        >
                                                                            <td className="px-3.5 py-2 font-medium text-slate-800 dark:text-slate-200">
                                                                                {bd.name}
                                                                            </td>
                                                                            <td className="px-3.5 py-2 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                                                                                {safeFinite(bd.count).toLocaleString('en-US')}
                                                                            </td>
                                                                            <td className="px-3.5 py-2 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                                                                                {formatUsd(bd.avgAmount)}
                                                                            </td>
                                                                            <td className="px-3.5 py-2 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-white">
                                                                                {formatUsd(bd.amount)}
                                                                            </td>
                                                                        </tr>
                                                                    ))}
                                                                </tbody>
                                                            </table>
                                                        </div>
                                                    )}
                                                </td>
                                            </tr>
                                        )}
                                    </React.Fragment>
                                )
                            })}
                        </tbody>
                        <tfoot className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-t-2 border-slate-300 dark:border-slate-700 text-xs sm:text-sm font-bold">
                            <tr>
                                <td colSpan={3} className="px-4 sm:px-5 py-3 uppercase tracking-wide">
                                    {t('descuentos.kpi_grand_total')} ({cashiers.length})
                                </td>
                                <td className="px-4 py-3 text-right font-mono tabular-nums">
                                    {totals.count.toLocaleString('en-US')}
                                </td>
                                <td className="px-4 py-3 text-right font-mono tabular-nums text-red-700 dark:text-red-400">
                                    {formatUsd(totals.amount)}
                                </td>
                                <td colSpan={2} className="px-4 py-3" />
                            </tr>
                        </tfoot>
                    </table>
                </div>
            )}
        </div>
    )
}

export function DoubleDiscountsTable({
    tickets,
    totalCount,
    loading = false,
    error = null,
    onRetry,
    severityFilter,
    onSeverityFilterChange,
    page,
    pageSize,
    onPageChange,
    onOpenReceipt,
    onExportCsv,
    exporting = false,
}: DoubleDiscountsTableProps) {
    const { t } = useLanguage()

    const visibleTickets = useMemo(() => {
        if (severityFilter === 'ALL') return tickets
        return tickets.filter(tk => tk.severity === severityFilter)
    }, [tickets, severityFilter])

    const severityCounts = useMemo(() => {
        const counts = { ALL: tickets.length, HIGH: 0, MEDIUM: 0, LOW: 0 }
        for (const tk of tickets) {
            if (tk.severity === 'HIGH') counts.HIGH += 1
            else if (tk.severity === 'MEDIUM') counts.MEDIUM += 1
            else counts.LOW += 1
        }
        return counts
    }, [tickets])

    const visibleTotalUsd = useMemo(
        () => visibleTickets.reduce((acc, tk) => acc + safeFinite(tk.totalAmount), 0),
        [visibleTickets]
    )

    const totalPages = Math.max(1, Math.ceil(totalCount / Math.max(1, pageSize)))
    const rangeStart = totalCount === 0 ? 0 : page * pageSize + 1
    const rangeEnd = Math.min(totalCount, page * pageSize + tickets.length)

    const severityChips: { id: DoubleSeverityFilter; label: string; activeClass: string }[] = [
        {
            id: 'ALL',
            label: `${t('descuentos.sev_all')} (${severityCounts.ALL})`,
            activeClass: 'bg-red-600 text-white border-red-600',
        },
        {
            id: 'HIGH',
            label: `${t('descuentos.sev_high')} (${severityCounts.HIGH})`,
            activeClass: 'bg-red-600 text-white border-red-600',
        },
        {
            id: 'MEDIUM',
            label: `${t('descuentos.sev_medium')} (${severityCounts.MEDIUM})`,
            activeClass: 'bg-amber-600 text-white border-amber-600',
        },
        {
            id: 'LOW',
            label: `${t('descuentos.sev_low')} (${severityCounts.LOW})`,
            activeClass: 'bg-slate-600 text-white border-slate-600 dark:bg-slate-200 dark:text-slate-900 dark:border-slate-200',
        },
    ]

    return (
        <div className="relative bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 rounded-2xl shadow-2xs overflow-hidden">
            {loading && tickets.length > 0 && (
                <SurpriseLoader overlay size="sm" message={t('descuentos.loading')} />
            )}

            <div className="px-4 sm:px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                        <div className="p-2 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 shrink-0">
                            <ShieldAlert className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                                <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                                    {t('descuentos.double_discounts')}
                                </h2>
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900/60 tabular-nums">
                                    {totalCount}{' '}
                                    {totalCount === 1
                                        ? t('descuentos.double_count_singular')
                                        : t('descuentos.double_count_plural')}
                                </span>
                            </div>
                            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                                {t('descuentos.double_discounts_subtitle')}
                            </p>
                        </div>
                    </div>
                    <ExportButton
                        onClick={onExportCsv}
                        exporting={exporting}
                        disabled={totalCount === 0}
                        label={t('descuentos.export_csv')}
                        exportingLabel={t('descuentos.exporting')}
                    />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    {severityChips.map(chip => {
                        const isActive = severityFilter === chip.id
                        return (
                            <button
                                key={chip.id}
                                type="button"
                                onClick={() => onSeverityFilterChange(chip.id)}
                                className={`px-3 py-1 rounded-full text-xs font-semibold border transition-colors cursor-pointer ${
                                    isActive
                                        ? chip.activeClass
                                        : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                                }`}
                            >
                                {chip.label}
                            </button>
                        )
                    })}
                </div>
            </div>

            {error && (
                <TableErrorBanner
                    message={error}
                    retryLabel={t('descuentos.retry')}
                    onRetry={onRetry}
                />
            )}

            {loading && tickets.length === 0 ? (
                <SurpriseLoader size="sm" message={t('descuentos.loading')} />
            ) : !error && visibleTickets.length === 0 ? (
                <div className="py-14 px-4 text-center space-y-2">
                    <div className="inline-flex p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-900/50 text-emerald-600 dark:text-emerald-400">
                        <ShieldCheck className="w-6 h-6" />
                    </div>
                    <p className="text-sm font-semibold text-slate-900 dark:text-white">
                        {t('descuentos.no_double_found')}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                        {t('descuentos.no_double_hint')}
                    </p>
                </div>
            ) : (
                <>
                    <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse min-w-[960px]">
                            <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400">
                                <tr>
                                    <th className="px-4 py-3">{t('descuentos.col_check')}</th>
                                    <th className="px-4 py-3">{t('descuentos.col_store_date')}</th>
                                    <th className="px-4 py-3">{t('descuentos.col_cashier')}</th>
                                    <th className="px-4 py-3">{t('descuentos.col_discounts_applied')}</th>
                                    <th className="px-4 py-3">{t('descuentos.col_verification')}</th>
                                    <th className="px-4 py-3">{t('descuentos.col_severity')}</th>
                                    <th className="px-4 py-3 text-right">{t('descuentos.col_total_discount')}</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs sm:text-sm">
                                {visibleTickets.map(ticket => {
                                    const sevClass =
                                        ticket.severity === 'HIGH'
                                            ? 'bg-red-50 dark:bg-red-950/45 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900/60'
                                            : ticket.severity === 'MEDIUM'
                                              ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'
                                              : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'

                                    const sevLabel =
                                        ticket.severity === 'HIGH'
                                            ? t('descuentos.sev_high')
                                            : ticket.severity === 'MEDIUM'
                                              ? t('descuentos.sev_medium')
                                              : t('descuentos.sev_low')

                                    const isVerified = ticket.verificationStatus === 'VERIFIED_DB'
                                    const hasCheckRealDiff =
                                        ticket.checkRealDiscount !== null &&
                                        ticket.checkRealDiscount !== undefined &&
                                        Math.abs(safeFinite(ticket.checkRealDiscount) - safeFinite(ticket.totalAmount)) > 0.02

                                    return (
                                        <tr
                                            key={ticket.ticketKey}
                                            className="hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition-colors align-top"
                                        >
                                            <td className="px-4 py-3 whitespace-nowrap">
                                                <button
                                                    type="button"
                                                    onClick={() => onOpenReceipt(ticket)}
                                                    className="inline-flex items-center gap-1.5 font-mono font-bold text-red-700 dark:text-red-400 hover:underline cursor-pointer tabular-nums"
                                                >
                                                    <Receipt className="w-3.5 h-3.5 shrink-0" />
                                                    <span>#{ticket.checkId || ticket.orderId?.slice(0, 6) || '—'}</span>
                                                </button>
                                            </td>
                                            <td className="px-4 py-3 whitespace-nowrap">
                                                <div className="font-semibold text-slate-900 dark:text-slate-100">
                                                    {cleanStoreName(ticket.storeName)}
                                                </div>
                                                <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5">
                                                    {formatUsDate(ticket.businessDate)}
                                                    {ticket.openedDate ? ` · ${formatLaTime(ticket.openedDate)}` : ''}
                                                </div>
                                            </td>
                                            <td className="px-4 py-3 font-medium text-slate-800 dark:text-slate-200 max-w-[160px] break-words">
                                                {ticket.cashier || t('descuentos.unknown_cashier')}
                                            </td>
                                            <td className="px-4 py-3 min-w-[260px]">
                                                <div className="flex flex-wrap gap-1.5">
                                                    {ticket.discounts.map((d, i) => (
                                                        <span
                                                            key={`${ticket.ticketKey}-${d.name}-${i}`}
                                                            className="inline-flex flex-wrap items-center gap-1 px-2 py-1 rounded-lg text-[11px] bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200"
                                                        >
                                                            <span className="font-semibold">{d.name}</span>
                                                            <span className="font-mono tabular-nums font-bold text-red-700 dark:text-red-400">
                                                                {formatUsd(d.amount)}
                                                            </span>
                                                            {d.scope && (
                                                                <span className="text-[10px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                                                    · {d.scope === 'ITEM' ? t('descuentos.scope_item') : t('descuentos.scope_check')}
                                                                </span>
                                                            )}
                                                            {d.approverName &&
                                                                d.approverName.toLowerCase().trim() !==
                                                                    String(ticket.cashier || '').toLowerCase().trim() && (
                                                                    <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                                                        ({t('descuentos.receipt_approver')}: {d.approverName})
                                                                    </span>
                                                                )}
                                                        </span>
                                                    ))}
                                                </div>
                                            </td>
                                            <td className="px-4 py-3 whitespace-nowrap">
                                                <div className="flex flex-col items-start gap-1">
                                                    <span
                                                        title={isVerified ? t('descuentos.ver_db_tooltip') : t('descuentos.ver_legacy_tooltip')}
                                                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                                                            isVerified
                                                                ? 'bg-emerald-50 dark:bg-emerald-950/35 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60'
                                                                : 'bg-amber-50 dark:bg-amber-950/35 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'
                                                        }`}
                                                    >
                                                        {isVerified ? t('descuentos.ver_db') : t('descuentos.ver_legacy')}
                                                    </span>
                                                    {ticket.sameAmountWarning && (
                                                        <span
                                                            title={t('descuentos.same_amount_warn')}
                                                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/35 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60"
                                                        >
                                                            <AlertTriangle className="w-3 h-3 shrink-0" />
                                                            <span>{t('descuentos.same_amount_warn')}</span>
                                                        </span>
                                                    )}
                                                </div>
                                            </td>
                                            <td className="px-4 py-3 whitespace-nowrap">
                                                <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wide border ${sevClass}`}>
                                                    {sevLabel}
                                                </span>
                                            </td>
                                            <td className="px-4 py-3 text-right whitespace-nowrap">
                                                <div className="font-mono tabular-nums font-bold text-red-700 dark:text-red-400">
                                                    {formatUsd(ticket.totalAmount)}
                                                </div>
                                                {hasCheckRealDiff && (
                                                    <div className="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5">
                                                        POS: {formatUsd(ticket.checkRealDiscount)}
                                                    </div>
                                                )}
                                            </td>
                                        </tr>
                                    )
                                })}
                            </tbody>
                            <tfoot className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-t-2 border-slate-300 dark:border-slate-700 text-xs sm:text-sm font-bold">
                                <tr>
                                    <td colSpan={6} className="px-4 py-3 uppercase tracking-wide">
                                        {t('descuentos.double_total_label')} ({visibleTickets.length})
                                    </td>
                                    <td className="px-4 py-3 text-right font-mono tabular-nums text-red-700 dark:text-red-400">
                                        {formatUsd(visibleTotalUsd)}
                                    </td>
                                </tr>
                            </tfoot>
                        </table>
                    </div>

                    {totalPages > 1 && (
                        <div className="px-4 sm:px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/30 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
                            <span className="tabular-nums">
                                {t('descuentos.showing_range')
                                    .replace('{from}', String(rangeStart))
                                    .replace('{to}', String(rangeEnd))
                                    .replace('{total}', String(totalCount))}
                            </span>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => onPageChange(Math.max(0, page - 1))}
                                    disabled={page <= 0 || loading}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                                >
                                    <ChevronLeft className="w-3.5 h-3.5" />
                                    <span>{t('descuentos.prev_page')}</span>
                                </button>
                                <span className="font-mono tabular-nums px-1">
                                    {page + 1} / {totalPages}
                                </span>
                                <button
                                    type="button"
                                    onClick={() => onPageChange(Math.min(totalPages - 1, page + 1))}
                                    disabled={page + 1 >= totalPages || loading}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                                >
                                    <span>{t('descuentos.next_page')}</span>
                                    <ChevronRight className="w-3.5 h-3.5" />
                                </button>
                            </div>
                        </div>
                    )}
                </>
            )}
        </div>
    )
}

export function TransactionsTable({
    items,
    loading = false,
    loadingMore = false,
    error = null,
    hasMore,
    sortBy,
    sortDir,
    onSortChange,
    onLoadMore,
    onRetry,
    onOpenReceipt,
    onExportCsv,
    exporting = false,
}: TransactionsTableProps) {
    const { t } = useLanguage()

    const loadedTotalUsd = useMemo(
        () => items.reduce((acc, row) => acc + safeFinite(row.discountAmount), 0),
        [items]
    )

    return (
        <div className="relative bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xs overflow-hidden">
            {loading && items.length > 0 && (
                <SurpriseLoader overlay size="sm" message={t('descuentos.loading')} />
            )}

            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-800/40">
                <div className="flex items-center gap-2.5 min-w-0">
                    <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                        {t('descuentos.tab_transactions')}
                    </h2>
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 tabular-nums">
                        {items.length}{hasMore ? '+' : ''}
                    </span>
                </div>
                <ExportButton
                    onClick={onExportCsv}
                    exporting={exporting}
                    disabled={items.length === 0}
                    label={t('descuentos.export_csv')}
                    exportingLabel={t('descuentos.exporting')}
                />
            </div>

            {error && (
                <TableErrorBanner
                    message={error}
                    retryLabel={t('descuentos.retry')}
                    onRetry={onRetry}
                />
            )}

            {loading && items.length === 0 ? (
                <SurpriseLoader size="sm" message={t('descuentos.loading')} />
            ) : !error && items.length === 0 ? (
                <div className="py-14 px-4 text-center text-sm text-slate-500 dark:text-slate-400">
                    {t('descuentos.no_discounts')}
                </div>
            ) : (
                <>
                    <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse min-w-[860px]">
                            <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider font-semibold text-slate-500 dark:text-slate-400">
                                <tr>
                                    <th className="px-4 py-3">
                                        <button
                                            type="button"
                                            onClick={() => onSortChange('business_date')}
                                            className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                        >
                                            <span>{t('descuentos.col_time')}</span>
                                            <SortIcon active={sortBy === 'business_date'} dir={sortDir} />
                                        </button>
                                    </th>
                                    <th className="px-4 py-3">
                                        <button
                                            type="button"
                                            onClick={() => onSortChange('store_name')}
                                            className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                        >
                                            <span>{t('descuentos.store')}</span>
                                            <SortIcon active={sortBy === 'store_name'} dir={sortDir} />
                                        </button>
                                    </th>
                                    <th className="px-4 py-3">
                                        <button
                                            type="button"
                                            onClick={() => onSortChange('discount_name')}
                                            className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                        >
                                            <span>{t('descuentos.col_reason')}</span>
                                            <SortIcon active={sortBy === 'discount_name'} dir={sortDir} />
                                        </button>
                                    </th>
                                    <th className="px-4 py-3">{t('descuentos.col_cashier_approver')}</th>
                                    <th className="px-4 py-3">{t('descuentos.col_check')}</th>
                                    <th className="px-4 py-3">{t('descuentos.col_scope')}</th>
                                    <th className="px-4 py-3 text-right">
                                        <button
                                            type="button"
                                            onClick={() => onSortChange('discount_amount')}
                                            className="inline-flex items-center justify-end gap-1.5 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                                        >
                                            <span>{t('descuentos.amount')}</span>
                                            <SortIcon active={sortBy === 'discount_amount'} dir={sortDir} />
                                        </button>
                                    </th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs sm:text-sm">
                                {items.map(row => {
                                    const amt = safeFinite(row.discountAmount)
                                    const primaryCashier = row.serverName || row.approverName || t('descuentos.unknown_cashier')
                                    const showDistinctApprover =
                                        row.approverName &&
                                        row.serverName &&
                                        row.approverName.toLowerCase().trim() !== row.serverName.toLowerCase().trim()

                                    return (
                                        <tr
                                            key={row.id}
                                            className="hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition-colors"
                                        >
                                            <td className="px-4 py-2.5 whitespace-nowrap font-mono tabular-nums text-xs text-slate-600 dark:text-slate-400">
                                                {row.openedDate
                                                    ? formatLaDateTimeUs(row.openedDate)
                                                    : formatUsDate(row.businessDate)}
                                            </td>
                                            <td className="px-4 py-2.5 whitespace-nowrap font-semibold text-slate-900 dark:text-slate-100">
                                                {cleanStoreName(row.storeName)}
                                            </td>
                                            <td className="px-4 py-2.5 font-medium text-slate-800 dark:text-slate-200 max-w-[240px]">
                                                {row.discountName}
                                            </td>
                                            <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300">
                                                <div className="font-medium">{primaryCashier}</div>
                                                {showDistinctApprover && (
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
                                            <td className="px-4 py-2.5 whitespace-nowrap">
                                                {row.discountScope ? (
                                                    <span
                                                        className={`inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider border ${
                                                            row.discountScope === 'ITEM'
                                                                ? 'bg-amber-50 dark:bg-amber-950/35 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'
                                                                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                                                        }`}
                                                    >
                                                        {row.discountScope === 'ITEM'
                                                            ? t('descuentos.scope_item')
                                                            : t('descuentos.scope_check')}
                                                    </span>
                                                ) : (
                                                    <span className="text-slate-400">—</span>
                                                )}
                                            </td>
                                            <td
                                                className={`px-4 py-2.5 text-right whitespace-nowrap font-mono tabular-nums font-bold ${
                                                    amt < 0
                                                        ? 'text-emerald-700 dark:text-emerald-400'
                                                        : 'text-slate-900 dark:text-white'
                                                }`}
                                            >
                                                {formatUsd(amt)}
                                            </td>
                                        </tr>
                                    )
                                })}
                            </tbody>
                            <tfoot className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-t-2 border-slate-300 dark:border-slate-700 text-xs sm:text-sm font-bold">
                                <tr>
                                    <td colSpan={6} className="px-4 py-3 uppercase tracking-wide">
                                        {t('descuentos.modal_showing').replace('{count}', String(items.length))}
                                    </td>
                                    <td className="px-4 py-3 text-right font-mono tabular-nums text-red-700 dark:text-red-400">
                                        {formatUsd(loadedTotalUsd)}
                                    </td>
                                </tr>
                            </tfoot>
                        </table>
                    </div>

                    {hasMore && (
                        <div className="px-4 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/20 flex justify-center">
                            <button
                                type="button"
                                onClick={onLoadMore}
                                disabled={loadingMore}
                                className="inline-flex items-center gap-2 px-5 py-2 rounded-xl text-xs sm:text-sm font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 hover:border-red-300 dark:hover:border-red-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
                            >
                                {loadingMore && <Loader2 className="w-4 h-4 animate-spin text-red-600 dark:text-red-400" />}
                                <span>{t('descuentos.load_more')}</span>
                            </button>
                        </div>
                    )}
                </>
            )}
        </div>
    )
}
