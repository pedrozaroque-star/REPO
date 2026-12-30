/**
 * @module components/descuentos/ReceiptDetailModal
 * @description Modal oficial de recibo térmico imprimible de **Tacos Gavilan** para auditoría forense de tickets de Toast POS.
 *
 * @businessRules
 * - Recorre TODOS los cheques (`discountAudit.checks`) en órdenes divididas (multi-check safe), corrigiendo el fallo
 *   histórico que mostraba únicamente `checks[0]`.
 * - Muestra explícitamente entradas suprimidas / fantasmas de Toast POS (`GHOST_DUPLICATE`, `SUPERSEDED`, `VOIDED`,
 *   `OVER_BUDGET`) en una sección colapsable para transparencia total en casos #141, #1160, #696 y #402.
 * - Marca comercial oficial estrictamente **Tacos Gavilan** con `/logo.png` oficial.
 * - Moneda estrictamente `USD` (`tabular-nums`), fecha y hora exacta en `America/Los_Angeles` (`MM/DD/YYYY hh:mm AM/PM PT`).
 * - Aislamiento de impresión vía `.tg-discount-receipt-print` (`app/globals.css`), sin `<style jsx global>`.
 * - Cero `alert()`: copiar referencia CCTV muestra confirmación visual temporal inline.
 *
 * @dataFlow
 * - `ReceiptDetailModal` <- `data: ToastOrderDetailResponse | null` desde `GET /api/toast-order-detail?guid=...&storeId=...`.
 * - Usa `data.discountAudit` como fuente canónica; mantiene respaldo seguro sobre `data.order.checks` si el campo aditivo aún no existe.
 *
 * @notes
 * - `<SurpriseLoader size="sm" message={t('descuentos.loading_receipt')} />` (nunca `syncing`).
 * - `z-[110]` para superponerse limpiamente sobre `DrillDownModal` (`z-[100]`).
 */

'use client'

import React, { useEffect, useMemo, useState } from 'react'
import {
    AlertTriangle,
    Check,
    ChevronDown,
    Copy,
    Printer,
    X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { SurpriseLoader } from '@/components/SurpriseLoader'
import type { DiscountAuditPayload, ToastOrderDetailResponse } from './types'
import {
    buildCctvRefText,
    cleanStoreName,
    formatLaDateTimeUs,
    formatSignedUsd,
    formatUsd,
} from './utils'

export interface ReceiptDetailModalProps {
    open: boolean
    loading: boolean
    error: string | null
    checkId: string | null
    orderId: string | null
    storeId: string | null
    storeName: string | null
    fallbackCashier?: string | null
    data: ToastOrderDetailResponse | null
    onClose: () => void
    onRetry?: () => void
}

type RawOrderRecord = Record<string, unknown>

interface NormalizedItemLine {
    qty: number
    name: string
    grossLine: number
    voided: boolean
    itemDiscounts: { name: string; amount: number }[]
}

function num(v: unknown): number {
    const n = Number(v)
    return Number.isFinite(n) ? n : 0
}

function getRawChecks(order: unknown): RawOrderRecord[] {
    if (!order || typeof order !== 'object') return []
    const checks = (order as RawOrderRecord).checks
    return Array.isArray(checks) ? (checks as RawOrderRecord[]) : []
}

function extractSelectionLines(rawCheck: RawOrderRecord | undefined): NormalizedItemLine[] {
    if (!rawCheck) return []
    const sels = Array.isArray(rawCheck.selections) ? (rawCheck.selections as RawOrderRecord[]) : []
    const lines: NormalizedItemLine[] = []
    for (const sel of sels) {
        if (sel.deleted === true) continue
        const voided = sel.voided === true
        const qty = Math.max(0, num(sel.quantity) || 1)
        const preUnit = sel.preDiscountPrice != null ? num(sel.preDiscountPrice) : NaN
        const receiptUnit = sel.receiptLinePrice != null ? num(sel.receiptLinePrice) : NaN
        const finalPrice = num(sel.price)
        let grossLine = finalPrice
        if (Number.isFinite(preUnit) && preUnit > 0) {
            // Toast preDiscountPrice can be line total when qty > 1 or unit; handle conservatively
            grossLine = preUnit >= finalPrice - 0.01 ? preUnit : preUnit * qty
        } else if (Number.isFinite(receiptUnit) && receiptUnit > 0) {
            grossLine = receiptUnit * qty
        }
        const itemObj = sel.item as RawOrderRecord | undefined
        const name = String(sel.displayName || itemObj?.name || 'Item')
        const rawApplied = Array.isArray(sel.appliedDiscounts)
            ? (sel.appliedDiscounts as RawOrderRecord[])
            : []
        const itemDiscounts = rawApplied
            .filter(
                d =>
                    d.deleted !== true &&
                    d.voided !== true &&
                    d.processingState !== 'VOID' &&
                    d.state !== 'VOIDED' &&
                    d.state !== 'REMOVED' &&
                    d.applied !== false
            )
            .map(d => ({
                name: String(d.name || 'Discount'),
                amount: num(d.discountAmount ?? d.nonTaxDiscountAmount ?? d.amount),
            }))
            .filter(d => d.amount > 0.005)
        lines.push({ qty, name, grossLine, voided, itemDiscounts })
    }
    return lines
}

function buildFallbackAudit(
    order: RawOrderRecord | null,
    storeId: string | null,
    storeName: string | null,
    fallbackCashier: string | null | undefined
): DiscountAuditPayload {
    const rawChecks = getRawChecks(order)
    const checks: DiscountAuditPayload['checks'] = rawChecks.map((ck, idx) => {
        const sels = Array.isArray(ck.selections) ? (ck.selections as RawOrderRecord[]) : []
        let grossSubtotal = 0
        for (const s of sels) {
            if (s.deleted === true || s.voided === true) continue
            const qty = num(s.quantity) || 1
            const pre = s.preDiscountPrice != null ? num(s.preDiscountPrice) : 0
            const rlp = s.receiptLinePrice != null ? num(s.receiptLinePrice) : 0
            const price = num(s.price)
            if (pre > 0) grossSubtotal += pre >= price - 0.01 ? pre : pre * qty
            else if (rlp > 0) grossSubtotal += rlp * qty
            else grossSubtotal += price
        }
        const netSubtotal = num(ck.amount)
        const realDiscountTotal = Math.max(0, grossSubtotal - netSubtotal)
        const taxAmount = num(ck.taxAmount)
        const paymentsRaw = Array.isArray(ck.payments) ? (ck.payments as RawOrderRecord[]) : []
        const tipAmount = paymentsRaw.reduce((s, p) => s + num(p.tipAmount), 0)
        const refundTotal = paymentsRaw.reduce((s, p) => {
            const rf = p.refund as RawOrderRecord | undefined
            return s + num(rf?.refundAmount)
        }, 0)
        const totalAmount = num(ck.totalAmount) || netSubtotal + taxAmount + tipAmount
        const ckDiscsRaw = Array.isArray(ck.appliedDiscounts)
            ? (ck.appliedDiscounts as RawOrderRecord[])
            : []
        const appliedDiscounts = ckDiscsRaw
            .filter(
                d =>
                    d.deleted !== true &&
                    d.voided !== true &&
                    d.processingState !== 'VOID' &&
                    d.state !== 'VOIDED' &&
                    d.state !== 'REMOVED' &&
                    d.applied !== false
            )
            .map(d => ({
                guid: d.guid ? String(d.guid) : null,
                name: String(d.name || 'Discount'),
                amount: num(d.discountAmount ?? d.nonTaxDiscountAmount ?? d.amount),
                scope: 'CHECK' as const,
                itemName: null,
                approverName: null,
            }))
            .filter(d => d.amount > 0.005)

        return {
            checkGuid: ck.guid ? String(ck.guid) : null,
            checkNumber: ck.displayNumber ? String(ck.displayNumber) : String(idx + 1),
            grossSubtotal,
            realDiscountTotal,
            netSubtotal,
            taxAmount,
            tipAmount,
            totalAmount,
            refundTotal,
            isDoubleDiscount: false,
            severity: null,
            distinctTypes: Array.from(new Set(appliedDiscounts.map(d => d.name))),
            appliedDiscounts,
            suppressedDiscounts: [],
            payments: paymentsRaw.map(p => {
                const rf = p.refund as RawOrderRecord | undefined
                return {
                    type: String(p.type || 'PAYMENT'),
                    amount: num(p.amount),
                    tipAmount: num(p.tipAmount),
                    refundStatus: String(p.refundStatus || 'NONE'),
                    refundAmount: num(rf?.refundAmount),
                }
            }),
        }
    })

    const totals = checks.reduce(
        (acc, c) => ({
            grossSubtotal: acc.grossSubtotal + c.grossSubtotal,
            realDiscountTotal: acc.realDiscountTotal + c.realDiscountTotal,
            netSubtotal: acc.netSubtotal + c.netSubtotal,
            taxAmount: acc.taxAmount + c.taxAmount,
            tipAmount: acc.tipAmount + c.tipAmount,
            totalAmount: acc.totalAmount + c.totalAmount,
            refundTotal: acc.refundTotal + c.refundTotal,
        }),
        {
            grossSubtotal: 0,
            realDiscountTotal: 0,
            netSubtotal: 0,
            taxAmount: 0,
            tipAmount: 0,
            totalAmount: 0,
            refundTotal: 0,
        }
    )

    const serverObj = order?.server as RawOrderRecord | undefined
    return {
        storeId: storeId || '',
        storeName: storeName || '',
        businessDate: order?.businessDate ? String(order.businessDate) : null,
        serverName: (serverObj?.name ? String(serverObj.name) : null) || fallbackCashier || null,
        checks,
        totals,
        isDoubleDiscount: false,
    }
}

export function ReceiptDetailModal(props: ReceiptDetailModalProps) {
    if (!props.open) return null
    return (
        <ReceiptDetailModalContent
            key={`${props.orderId ?? ''}:${props.checkId ?? ''}`}
            {...props}
        />
    )
}

function ReceiptDetailModalContent({
    loading,
    error,
    checkId,
    orderId,
    storeId,
    storeName,
    fallbackCashier,
    data,
    onClose,
    onRetry,
}: ReceiptDetailModalProps) {
    const { t } = useLanguage()
    const [copied, setCopied] = useState(false)
    const [copyFailed, setCopyFailed] = useState(false)
    const [expandedSuppressed, setExpandedSuppressed] = useState<Set<number>>(new Set())

    useEffect(() => {
        const prevOverflow = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKeyDown)
        const handleAfterPrint = () => {
            document.body.classList.remove('tg-printing-receipt')
        }
        window.addEventListener('afterprint', handleAfterPrint)
        return () => {
            document.body.style.overflow = prevOverflow
            document.body.classList.remove('tg-printing-receipt')
            window.removeEventListener('keydown', onKeyDown)
            window.removeEventListener('afterprint', handleAfterPrint)
        }
    }, [onClose])

    const rawOrder = (data?.order ?? null) as RawOrderRecord | null
    const rawChecks = useMemo(() => getRawChecks(rawOrder), [rawOrder])

    const audit = useMemo<DiscountAuditPayload | null>(() => {
        if (!data) return null
        if (data.discountAudit && Array.isArray(data.discountAudit.checks)) {
            return data.discountAudit
        }
        return buildFallbackAudit(rawOrder, storeId, storeName, fallbackCashier)
    }, [data, rawOrder, storeId, storeName, fallbackCashier])

    const displayStoreName = cleanStoreName(
        storeName || audit?.storeName || ((rawOrder?.restaurantService as RawOrderRecord | undefined)?.name as string | undefined) || ''
    )
    const diningOptionName = String(
        ((rawOrder?.diningOption as RawOrderRecord | undefined)?.name as string | undefined) || ''
    ).trim()
    const openedDateIso = rawOrder?.openedDate ? String(rawOrder.openedDate) : null
    const orderDisplayNum = String(
        checkId || rawOrder?.displayNumber || audit?.checks?.[0]?.checkNumber || ''
    ).trim()
    const cashierDisplay =
        audit?.serverName ||
        (((rawOrder?.server as RawOrderRecord | undefined)?.name as string | undefined) || '') ||
        fallbackCashier ||
        t('descuentos.unknown_cashier')

    const suppressedReasonLabel = (reason: string) => {
        switch (reason) {
            case 'GHOST_DUPLICATE':
                return t('descuentos.receipt_reason_ghost')
            case 'SUPERSEDED':
                return t('descuentos.receipt_reason_superseded')
            case 'VOIDED':
                return t('descuentos.receipt_reason_voided')
            case 'OVER_BUDGET':
                return t('descuentos.receipt_reason_over_budget')
            default:
                return reason
        }
    }

    const handleCopyCctv = async () => {
        const text = buildCctvRefText({
            checkId: orderDisplayNum || null,
            orderId,
            storeName: displayStoreName || 'Tacos Gavilan',
            openedDate: openedDateIso,
            businessDate: audit?.businessDate || null,
            cashier: cashierDisplay,
            totalAmount: audit?.totals?.realDiscountTotal ?? 0,
        })
        try {
            await navigator.clipboard.writeText(text)
            setCopyFailed(false)
            setCopied(true)
            window.setTimeout(() => setCopied(false), 2200)
        } catch {
            setCopyFailed(true)
            window.setTimeout(() => setCopyFailed(false), 3000)
        }
    }

    const handlePrint = () => {
        document.body.classList.add('tg-printing-receipt')
        window.print()
    }

    const toggleSuppressed = (idx: number) => {
        setExpandedSuppressed(prev => {
            const next = new Set(prev)
            if (next.has(idx)) next.delete(idx)
            else next.add(idx)
            return next
        })
    }

    return (
        <div
            className="fixed inset-0 z-[110] flex items-center justify-center p-2 sm:p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="receipt-modal-title"
        >
            <div
                className="absolute inset-0 bg-slate-900/50 dark:bg-slate-950/80 backdrop-blur-[2px] print:hidden"
                onClick={onClose}
                aria-hidden="true"
            />

            <div className="tg-discount-receipt-print relative z-10 w-full max-w-[400px] max-h-[92vh] print:max-h-none print:max-w-[360px] flex flex-col bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 print:!bg-white print:!text-black border-t-4 border-t-red-600 rounded-2xl print:rounded-none shadow-2xl print:shadow-none overflow-hidden">
                {/* Action bar (hidden on print) */}
                <div className="px-3 py-2.5 bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 print:hidden shrink-0">
                    <div className="flex items-center gap-1.5">
                        <button
                            type="button"
                            onClick={handlePrint}
                            disabled={loading || !audit}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                        >
                            <Printer className="w-3.5 h-3.5" />
                            <span>{t('descuentos.receipt_print')}</span>
                        </button>
                        <button
                            type="button"
                            onClick={handleCopyCctv}
                            disabled={loading || !audit}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                        >
                            {copied ? (
                                <>
                                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                    <span className="text-emerald-700 dark:text-emerald-400">
                                        {t('descuentos.receipt_copied_cctv')}
                                    </span>
                                </>
                            ) : (
                                <>
                                    <Copy className="w-3.5 h-3.5" />
                                    <span>{t('descuentos.receipt_copy_cctv')}</span>
                                </>
                            )}
                        </button>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('descuentos.close_receipt')}
                        className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                        <X className="w-4 h-4" />
                    </button>
                </div>

                {copyFailed && (
                    <div className="px-3 py-1.5 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 text-[11px] border-b border-amber-200 dark:border-amber-800/60 print:hidden">
                        {t('descuentos.receipt_copy_failed')}
                    </div>
                )}

                {/* Paper Body */}
                <div className="flex-1 overflow-y-auto print:overflow-visible p-5 font-mono text-xs">
                    {loading && (
                        <SurpriseLoader size="sm" message={t('descuentos.loading_receipt')} />
                    )}

                    {!loading && error && (
                        <div className="space-y-3 py-6 text-center font-sans">
                            <div className="inline-flex p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60">
                                <AlertTriangle className="w-5 h-5" />
                            </div>
                            <p className="text-xs sm:text-sm text-red-700 dark:text-red-300 break-words">
                                {error || t('descuentos.receipt_error')}
                            </p>
                            {onRetry && (
                                <button
                                    type="button"
                                    onClick={onRetry}
                                    className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-50 cursor-pointer"
                                >
                                    {t('descuentos.retry')}
                                </button>
                            )}
                        </div>
                    )}

                    {!loading && !error && !orderId && (
                        <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400 font-sans">
                            {t('descuentos.receipt_no_order_id')}
                        </div>
                    )}

                    {!loading && !error && audit && (
                        <div className="space-y-4">
                            {/* Official Tacos Gavilan Header */}
                            <div className="text-center border-b-2 border-dashed border-slate-300 dark:border-slate-700 print:!border-slate-400 pb-3.5 space-y-1">
                                <img
                                    src="/logo.png"
                                    alt="Tacos Gavilan"
                                    width={48}
                                    height={48}
                                    className="w-12 h-12 mx-auto object-contain mb-1"
                                />
                                <h2
                                    id="receipt-modal-title"
                                    className="text-sm font-black uppercase tracking-widest text-slate-900 dark:text-white print:!text-black"
                                >
                                    {t('descuentos.receipt_brand')}
                                </h2>
                                {displayStoreName && (
                                    <div className="text-xs font-bold uppercase text-slate-700 dark:text-slate-300 print:!text-black">
                                        {displayStoreName}
                                    </div>
                                )}
                                {diningOptionName && (
                                    <div className="text-[11px] text-slate-600 dark:text-slate-400 print:!text-black">
                                        {t('descuentos.receipt_channel')}: {diningOptionName}
                                    </div>
                                )}
                                <div className="text-[11px] font-bold tabular-nums text-slate-800 dark:text-slate-200 print:!text-black">
                                    {t('descuentos.receipt_order_num')} #{orderDisplayNum || '—'}
                                </div>
                                {openedDateIso && (
                                    <div className="text-[11px] tabular-nums text-slate-600 dark:text-slate-400 print:!text-black">
                                        {formatLaDateTimeUs(openedDateIso)}
                                    </div>
                                )}
                                <div className="text-[11px] text-slate-700 dark:text-slate-300 print:!text-black pt-0.5">
                                    {t('descuentos.receipt_cashier')}:{' '}
                                    <span className="font-bold">{cashierDisplay}</span>
                                </div>
                            </div>

                            {audit.checks.length > 1 && (
                                <div className="text-[10px] text-center uppercase tracking-wider font-bold text-red-700 dark:text-red-400 print:!text-black">
                                    {t('descuentos.receipt_multiple_checks').replace('{count}', String(audit.checks.length))}
                                </div>
                            )}

                            {/* Checks Loop (Multi-Check Safe) */}
                            <div className="space-y-4 border-b-2 border-dashed border-slate-300 dark:border-slate-700 print:!border-slate-400 pb-3.5">
                                {audit.checks.map((ck, idx) => {
                                    const matchingRawCheck =
                                        (ck.checkGuid
                                            ? rawChecks.find(rc => String(rc.guid || '') === ck.checkGuid)
                                            : undefined) || rawChecks[idx]
                                    const itemLines = extractSelectionLines(matchingRawCheck)
                                    const checkDiscounts = ck.appliedDiscounts.filter(d => d.scope === 'CHECK')
                                    const itemDiscountsFromAudit = ck.appliedDiscounts.filter(d => d.scope === 'ITEM')
                                    const suppressedOpen = expandedSuppressed.has(idx)

                                    return (
                                        <div key={ck.checkGuid || `ck-${idx}`} className="space-y-2">
                                            {audit.checks.length > 1 && (
                                                <div className="flex items-center justify-between text-[11px] font-bold uppercase bg-slate-100 dark:bg-slate-800 print:!bg-slate-100 px-2 py-1 rounded">
                                                    <span>
                                                        {t('descuentos.receipt_check_label')} #{ck.checkNumber || idx + 1}
                                                    </span>
                                                    <span className="tabular-nums">{formatUsd(ck.totalAmount)}</span>
                                                </div>
                                            )}

                                            <div className="flex justify-between text-[10px] font-bold uppercase tracking-widest text-slate-500 dark:text-slate-400 print:!text-black border-b border-slate-200 dark:border-slate-800 pb-1">
                                                <span>{t('descuentos.receipt_item_col')}</span>
                                                <span>{t('descuentos.receipt_total_col')}</span>
                                            </div>

                                            {itemLines.length === 0 ? (
                                                <div className="text-[11px] text-slate-400 py-1">
                                                    {t('descuentos.receipt_no_items')}
                                                </div>
                                            ) : (
                                                <div className="space-y-1.5">
                                                    {itemLines.map((line, li) => (
                                                        <div
                                                            key={`li-${idx}-${li}`}
                                                            className={line.voided ? 'opacity-55 line-through' : ''}
                                                        >
                                                            <div className="flex justify-between items-start gap-2">
                                                                <span className="flex-1 break-words">
                                                                    {line.qty}x {line.name}
                                                                </span>
                                                                <span className="tabular-nums font-semibold shrink-0">
                                                                    {formatUsd(line.grossLine)}
                                                                </span>
                                                            </div>
                                                            {line.itemDiscounts.map((idisc, di) => (
                                                                <div
                                                                    key={`id-${idx}-${li}-${di}`}
                                                                    className="flex justify-between items-start gap-2 pl-3 mt-0.5 text-[11px] text-red-700 dark:text-red-400 print:!text-black border-l-2 border-red-300 dark:border-red-800"
                                                                >
                                                                    <span>
                                                                        ↳ {idisc.name}
                                                                    </span>
                                                                    <span className="tabular-nums font-semibold shrink-0">
                                                                        {formatSignedUsd(idisc.amount)}
                                                                    </span>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    ))}
                                                </div>
                                            )}

                                            {/* Normalized Audit Item-Level Discounts fallback (when not visible under selections) */}
                                            {itemDiscountsFromAudit.length > 0 && itemLines.every(l => l.itemDiscounts.length === 0) && (
                                                <div className="space-y-1 pt-1">
                                                    {itemDiscountsFromAudit.map((d, di) => (
                                                        <div
                                                            key={`ait-${idx}-${di}`}
                                                            className="flex justify-between items-start gap-2 px-2 py-1 rounded bg-amber-50/80 dark:bg-amber-950/30 print:!bg-slate-50 text-[11px] text-amber-900 dark:text-amber-300 print:!text-black"
                                                        >
                                                            <span className="break-words">
                                                                <span className="font-bold">{t('descuentos.receipt_item_disc')}:</span>{' '}
                                                                {d.name}
                                                                {d.itemName ? ` (${d.itemName})` : ''}
                                                                {d.approverName ? ` · ${t('descuentos.receipt_approver')}: ${d.approverName}` : ''}
                                                            </span>
                                                            <span className="tabular-nums font-bold shrink-0">
                                                                {formatSignedUsd(d.amount)}
                                                            </span>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}

                                            {/* Check-Level Discounts */}
                                            {checkDiscounts.length > 0 && (
                                                <div className="space-y-1 pt-1">
                                                    {checkDiscounts.map((d, di) => (
                                                        <div
                                                            key={`chk-${idx}-${di}`}
                                                            className="flex justify-between items-start gap-2 px-2 py-1 rounded bg-red-50/80 dark:bg-red-950/35 print:!bg-slate-50 text-[11px] text-red-800 dark:text-red-300 print:!text-black border border-red-200/70 dark:border-red-900/50 print:!border-slate-300"
                                                        >
                                                            <div className="min-w-0">
                                                                <div className="font-bold break-words">
                                                                    {t('descuentos.receipt_check_disc')}: {d.name}
                                                                </div>
                                                                {d.approverName && (
                                                                    <div className="text-[10px] opacity-85">
                                                                        {t('descuentos.receipt_approver')}: {d.approverName}
                                                                    </div>
                                                                )}
                                                            </div>
                                                            <span className="tabular-nums font-bold shrink-0">
                                                                {formatSignedUsd(d.amount)}
                                                            </span>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}

                                            {/* Suppressed / Ghost POS Entries Audit Disclosure */}
                                            {ck.suppressedDiscounts.length > 0 && (
                                                <div className="pt-1 print:hidden">
                                                    <button
                                                        type="button"
                                                        aria-expanded={suppressedOpen}
                                                        onClick={() => toggleSuppressed(idx)}
                                                        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-[10px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700/70 transition-colors cursor-pointer"
                                                    >
                                                        <span>
                                                            {t('descuentos.receipt_suppressed_title')} ({ck.suppressedDiscounts.length})
                                                        </span>
                                                        <ChevronDown
                                                            className={`w-3.5 h-3.5 transition-transform ${suppressedOpen ? 'rotate-180' : ''}`}
                                                        />
                                                    </button>
                                                    {suppressedOpen && (
                                                        <div className="mt-1.5 p-2.5 rounded-lg border border-amber-200 dark:border-amber-800/60 bg-amber-50/60 dark:bg-amber-950/25 space-y-1.5">
                                                            <p className="text-[10px] text-amber-900 dark:text-amber-300 font-sans leading-snug">
                                                                {t('descuentos.receipt_suppressed_hint')}
                                                            </p>
                                                            {ck.suppressedDiscounts.map((sd, si) => (
                                                                <div
                                                                    key={`sup-${idx}-${si}`}
                                                                    className="flex items-start justify-between gap-2 text-[10px] text-slate-700 dark:text-slate-300 border-t border-amber-200/60 dark:border-amber-800/40 pt-1"
                                                                >
                                                                    <div className="min-w-0">
                                                                        <div className="font-semibold line-through break-words">
                                                                            {sd.name}
                                                                        </div>
                                                                        <span className="inline-block mt-0.5 px-1.5 py-0.2 rounded bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 text-[9px] font-bold uppercase text-amber-800 dark:text-amber-300">
                                                                            {suppressedReasonLabel(sd.reason)}
                                                                        </span>
                                                                    </div>
                                                                    <span className="tabular-nums shrink-0 line-through">
                                                                        {formatUsd(sd.amount)}
                                                                    </span>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    )
                                })}
                            </div>

                            {/* Order Totals Block (All Checks Summed) */}
                            <div className="space-y-1 text-xs tabular-nums">
                                <div className="flex justify-between text-slate-600 dark:text-slate-400 print:!text-black">
                                    <span>{t('descuentos.subtotal_gross')}</span>
                                    <span>{formatUsd(audit.totals.grossSubtotal)}</span>
                                </div>
                                {audit.totals.realDiscountTotal > 0.005 && (
                                    <div className="flex justify-between font-bold text-red-700 dark:text-red-400 print:!text-black">
                                        <span>{t('descuentos.discounts_applied')}</span>
                                        <span>{formatSignedUsd(audit.totals.realDiscountTotal)}</span>
                                    </div>
                                )}
                                <div className="flex justify-between font-semibold text-slate-800 dark:text-slate-200 print:!text-black">
                                    <span>{t('descuentos.subtotal_net')}</span>
                                    <span>{formatUsd(audit.totals.netSubtotal)}</span>
                                </div>
                                <div className="flex justify-between text-slate-600 dark:text-slate-400 print:!text-black">
                                    <span>{t('descuentos.tax')}</span>
                                    <span>{formatUsd(audit.totals.taxAmount)}</span>
                                </div>
                                {audit.totals.tipAmount > 0.005 && (
                                    <div className="flex justify-between text-slate-600 dark:text-slate-400 print:!text-black">
                                        <span>{t('descuentos.receipt_tip')}</span>
                                        <span>{formatUsd(audit.totals.tipAmount)}</span>
                                    </div>
                                )}
                                {audit.totals.refundTotal > 0.005 && (
                                    <div className="flex justify-between font-semibold text-amber-700 dark:text-amber-400 print:!text-black">
                                        <span>{t('descuentos.receipt_refunds')}</span>
                                        <span>{formatSignedUsd(audit.totals.refundTotal)}</span>
                                    </div>
                                )}
                                <div className="flex justify-between text-base font-black text-slate-900 dark:text-white print:!text-black border-t-2 border-dashed border-slate-300 dark:border-slate-700 print:!border-slate-400 pt-2 mt-1.5">
                                    <span>{t('descuentos.total')}</span>
                                    <span>{formatUsd(audit.totals.totalAmount)}</span>
                                </div>
                            </div>

                            {/* Payments across ALL checks */}
                            {audit.checks.some(c => c.payments.length > 0) && (
                                <div className="pt-3 border-t-2 border-dashed border-slate-300 dark:border-slate-700 print:!border-slate-400 space-y-1 text-[11px]">
                                    <div className="font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 print:!text-black mb-1">
                                        {t('descuentos.receipt_payments')}
                                    </div>
                                    {audit.checks.flatMap((ck, ci) =>
                                        ck.payments.map((p, pi) => (
                                            <div
                                                key={`pay-${ci}-${pi}`}
                                                className="flex justify-between items-start gap-2 text-slate-700 dark:text-slate-300 print:!text-black"
                                            >
                                                <span>
                                                    {p.type}
                                                    {audit.checks.length > 1 ? ` (#${ck.checkNumber || ci + 1})` : ''}
                                                    {p.refundStatus && p.refundStatus !== 'NONE' && (
                                                        <span className="ml-1 font-bold text-amber-700 dark:text-amber-400 print:!text-black">
                                                            {t('descuentos.receipt_refunded_tag')}
                                                        </span>
                                                    )}
                                                </span>
                                                <span className="tabular-nums font-semibold shrink-0">
                                                    {formatUsd(p.amount)}
                                                </span>
                                            </div>
                                        ))
                                    )}
                                </div>
                            )}

                            {/* Internal audit footer */}
                            <div className="pt-3 border-t-2 border-dashed border-slate-300 dark:border-slate-700 print:!border-slate-400 text-center text-[10px] text-slate-500 dark:text-slate-400 print:!text-black leading-snug">
                                {t('descuentos.receipt_internal_copy')}
                            </div>
                        </div>
                    )}
                </div>

                {/* Bottom Close button (hidden on print) */}
                <div className="p-3 bg-slate-50 dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 print:hidden shrink-0">
                    <button
                        type="button"
                        onClick={onClose}
                        className="w-full py-2 rounded-xl text-xs sm:text-sm font-semibold bg-red-600 hover:bg-red-700 text-white transition-colors cursor-pointer"
                    >
                        {t('descuentos.close_receipt')}
                    </button>
                </div>
            </div>
        </div>
    )
}
