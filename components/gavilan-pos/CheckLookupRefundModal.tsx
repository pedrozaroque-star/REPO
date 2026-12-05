/**
 * @module components/gavilan-pos/CheckLookupRefundModal
 * @description Modal operativo de Consulta de Cheques, Reimpresión 80mm, Anulación (Void) con 6 motivos
 *              canónicos y Reembolso mismo día (Same-Day Refund) con verificación de PIN gerencial scrypt
 *              para el Terminal Gavilan POS.
 *
 * @businessRules
 * - Diseño 100% Clean Light Mode SM TEG sin emojis; moneda estricta `USD` y marca `Tacos Gavilan`.
 * - Anular (`VOID_OR_COMP_ORDER`) y Reembolsar (`REFUND_ORDER`) exigen motivo obligatorio (6 motivos
 *   canónicos de ToastWeb) y verificación de PIN gerencial (`POST /api/gavilan-pos/manager-approval`).
 * - Si el reembolso es en efectivo (`CASH`), el backend registra automáticamente `CASH_REFUND` en
 *   `gavilan_pos_cash_events` para que el Arqueo Ciego / Reporte Z cuadre al centavo.
 * - Reimpresión en 1 toque reconstruye `EscPosReceiptPayload` y despacha a `dispatchHardwarePrint()`.
 *
 * @dataFlow
 * - Recibe `orders` de `app/gavilan-pos/terminal/page.tsx`.
 * - Llama `onVoidOrder`, `onRefundOrder` y `onReprintOrder` hacia el padre / API `/api/gavilan-pos/overview`.
 */

'use client'

import React, { useMemo, useState } from 'react'
import {
    Search, X, Printer, Ban, RotateCcw, KeyRound, CheckCircle2, AlertTriangle,
    Receipt, Banknote, CreditCard, Landmark, Clock, ShieldAlert,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { VOID_REASON_KEYS } from '@/lib/gavilan-pos/kds-drivethru'

export interface LookupOrderRecord {
    id?: string
    client_order_id?: string
    order_number: number
    store_number?: number
    business_date?: string
    dining_option?: string
    customer_name?: string
    items?: Array<{
        id?: string
        guid?: string
        name?: string
        qty?: number
        unitPrice?: number
        station?: string
        plate?: number
        modifiers?: any[]
    }>
    subtotal?: number
    tax_rate?: number
    tax_amount?: number
    total_amount?: number
    discount_amount?: number
    discount_reason?: string | null
    payment_method?: string
    payment_capture_mode?: string
    kds_status?: string
    is_voided?: boolean
    void_reason?: string | null
    is_waste?: boolean
    loyalty_phone?: string | null
    created_at?: string
}

interface CheckLookupRefundModalProps {
    open: boolean
    onClose: () => void
    orders: LookupOrderRecord[]
    storeNumber: number
    requirePinForActions: boolean
    authHeaders: Record<string, string>
    onReprintOrder: (order: LookupOrderRecord) => Promise<void>
    onVoidOrder: (order: LookupOrderRecord, params: { reason: string; isWaste: boolean; approverName: string; managerPin?: string }) => Promise<boolean>
    onRefundOrder: (order: LookupOrderRecord, params: { reason: string; refundMethod: 'CASH' | 'CARD'; amount: number; approverName: string; managerPin?: string }) => Promise<boolean>
}

const usd = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`
const isOrderRefunded = (o: LookupOrderRecord | null | undefined) =>
    Boolean(o && String(o.void_reason || '').toUpperCase().startsWith('REFUND'))
const isOrderVoidedOrRefunded = (o: LookupOrderRecord | null | undefined) =>
    Boolean(o && (o.is_voided || isOrderRefunded(o)))

export default function CheckLookupRefundModal({
    open,
    onClose,
    orders,
    storeNumber,
    requirePinForActions,
    authHeaders,
    onReprintOrder,
    onVoidOrder,
    onRefundOrder,
}: CheckLookupRefundModalProps) {
    const { t, language } = useLanguage()
    const isEs = language === 'es'
    const tl = (k: string, o?: Record<string, unknown>) => t(`gavilan_pos.lookup.${k}`, o)

    const [searchText, setSearchText] = useState('')
    const [statusFilter, setStatusFilter] = useState<'ALL' | 'PAID' | 'HELD' | 'VOIDED'>('ALL')
    const [selectedOrderKey, setSelectedOrderKey] = useState<string | null>(null)

    const [actionMode, setActionMode] = useState<'NONE' | 'VOID' | 'REFUND'>('NONE')
    const [reasonKey, setReasonKey] = useState<string>(VOID_REASON_KEYS[0])
    const [isWaste, setIsWaste] = useState(false)
    const [refundMethod, setRefundMethod] = useState<'CASH' | 'CARD'>('CARD')
    const [refundAmountText, setRefundAmountText] = useState('')
    const [managerPin, setManagerPin] = useState('')
    const [busy, setBusy] = useState(false)
    const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)

    const filteredOrders = useMemo(() => {
        const q = searchText.trim().toLowerCase()
        return (orders || [])
            .filter(o => {
                if (Number(o.store_number || storeNumber) !== storeNumber) return false
                if (statusFilter === 'VOIDED' && !isOrderVoidedOrRefunded(o)) return false
                if (statusFilter === 'HELD' && o.kds_status !== 'HELD') return false
                if (statusFilter === 'PAID' && (isOrderVoidedOrRefunded(o) || o.kds_status === 'HELD')) return false
                if (!q) return true
                return (
                    String(o.order_number || '').includes(q) ||
                    String(o.customer_name || '').toLowerCase().includes(q) ||
                    String(o.loyalty_phone || '').toLowerCase().includes(q) ||
                    String(o.payment_method || '').toLowerCase().includes(q)
                )
            })
            .slice(0, 80)
    }, [orders, storeNumber, statusFilter, searchText])

    const selectedOrder = useMemo(() => {
        if (selectedOrderKey) {
            const match = filteredOrders.find(o => (o.client_order_id || o.id || String(o.order_number)) === selectedOrderKey)
            if (match) return match
        }
        return filteredOrders[0] || null
    }, [filteredOrders, selectedOrderKey])

    if (!open) return null

    const verifyPinIfRequired = async (approvalType: 'VOID_ORDER' | 'REFUND_ORDER'): Promise<{ ok: boolean; approverName: string; error?: string }> => {
        if (!requirePinForActions) {
            return { ok: true, approverName: 'Manager en Turno' }
        }
        const cleanPin = managerPin.trim()
        if (!/^\d{4,8}$/.test(cleanPin)) {
            return { ok: false, approverName: '', error: tl('pin_format_err') }
        }
        try {
            const res = await fetch('/api/gavilan-pos/manager-approval', {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json', ...authHeaders },
                signal: AbortSignal.timeout(12_000),
                body: JSON.stringify({
                    action: 'VERIFY',
                    pin: cleanPin,
                    approvalType,
                    storeNumber,
                    clientOrderId: selectedOrder?.client_order_id || selectedOrder?.id,
                    note: `${approvalType}: ${reasonKey}`,
                }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) {
                return { ok: false, approverName: '', error: data?.error || tl('pin_invalid_err') }
            }
            return { ok: true, approverName: String(data.approverName || 'Manager') }
        } catch (err: any) {
            return { ok: false, approverName: '', error: err?.message || tl('pin_invalid_err') }
        }
    }

    const handleExecuteAction = async () => {
        if (!selectedOrder || busy) return
        setFeedback(null)
        setBusy(true)
        try {
            const reasonLabel = t(`gavilan_pos.reasons.void_${reasonKey}`)
            if (actionMode === 'VOID') {
                const pinRes = await verifyPinIfRequired('VOID_ORDER')
                if (!pinRes.ok) {
                    setFeedback({ tone: 'err', text: pinRes.error || tl('pin_invalid_err') })
                    return
                }
                const ok = await onVoidOrder(selectedOrder, {
                    reason: reasonLabel,
                    isWaste,
                    approverName: pinRes.approverName,
                    managerPin: requirePinForActions ? managerPin.trim() : undefined,
                })
                if (ok) {
                    setFeedback({ tone: 'ok', text: tl('void_success', { num: selectedOrder.order_number }) })
                    setActionMode('NONE')
                    setManagerPin('')
                } else {
                    setFeedback({ tone: 'err', text: tl('action_failed') })
                }
            } else if (actionMode === 'REFUND') {
                const maxAmt = Number(selectedOrder.total_amount || 0)
                const parsedAmt = refundAmountText.trim() ? Number(refundAmountText) : maxAmt
                if (!Number.isFinite(parsedAmt) || parsedAmt <= 0 || parsedAmt > maxAmt + 0.01) {
                    setFeedback({ tone: 'err', text: tl('refund_amount_err', { max: usd(maxAmt) }) })
                    return
                }
                const pinRes = await verifyPinIfRequired('REFUND_ORDER')
                if (!pinRes.ok) {
                    setFeedback({ tone: 'err', text: pinRes.error || tl('pin_invalid_err') })
                    return
                }
                const ok = await onRefundOrder(selectedOrder, {
                    reason: reasonLabel,
                    refundMethod,
                    amount: Number(parsedAmt.toFixed(2)),
                    approverName: pinRes.approverName,
                    managerPin: requirePinForActions ? managerPin.trim() : undefined,
                })
                if (ok) {
                    setFeedback({ tone: 'ok', text: tl('refund_success', { num: selectedOrder.order_number, amount: usd(parsedAmt) }) })
                    setActionMode('NONE')
                    setManagerPin('')
                } else {
                    setFeedback({ tone: 'err', text: tl('action_failed') })
                }
            }
        } finally {
            setBusy(false)
        }
    }

    const handleReprint = async () => {
        if (!selectedOrder || busy) return
        setBusy(true)
        setFeedback(null)
        try {
            await onReprintOrder(selectedOrder)
            setFeedback({ tone: 'ok', text: tl('reprint_sent', { num: selectedOrder.order_number }) })
        } finally {
            setBusy(false)
        }
    }

    return (
        <div className="fixed inset-0 z-[85] bg-slate-900/45 flex items-center justify-center p-4" role="dialog" aria-modal="true">
            <div className="w-full max-w-5xl max-h-[90vh] bg-white rounded-2xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
                {/* Header */}
                <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3 bg-white">
                    <div className="flex items-center gap-2.5">
                        <span className="p-2 rounded-xl bg-red-50 border border-red-200 text-red-600">
                            <Receipt size={18} />
                        </span>
                        <div>
                            <h2 className="text-base font-bold text-slate-900">{tl('title')}</h2>
                            <p className="text-xs text-slate-500">{tl('subtitle')}</p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="h-9 px-3 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 flex items-center gap-1 cursor-pointer"
                    >
                        <X size={15} /> {tl('close')}
                    </button>
                </div>

                {/* Body: 2-Column Split */}
                <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-12 overflow-hidden">
                    {/* Left: Search & Order List */}
                    <div className="md:col-span-5 border-r border-slate-200 flex flex-col min-h-0 bg-slate-50/70">
                        <div className="p-3 border-b border-slate-200 bg-white space-y-2">
                            <div className="relative">
                                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                                <input
                                    type="text"
                                    value={searchText}
                                    onChange={e => setSearchText(e.target.value)}
                                    placeholder={tl('search_placeholder')}
                                    className="w-full h-9 pl-8 pr-3 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-red-500/30"
                                />
                            </div>
                            <div className="grid grid-cols-4 gap-1">
                                {(['ALL', 'PAID', 'HELD', 'VOIDED'] as const).map(f => (
                                    <button
                                        key={f}
                                        type="button"
                                        onClick={() => setStatusFilter(f)}
                                        className={`py-1.5 rounded-lg text-[11px] font-semibold border cursor-pointer ${
                                            statusFilter === f
                                                ? 'bg-red-600 text-white border-red-600'
                                                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                                        }`}
                                    >
                                        {tl(`filter_${f.toLowerCase()}`)}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
                            {filteredOrders.length === 0 ? (
                                <div className="p-6 text-center text-xs text-slate-500">
                                    {tl('empty_list')}
                                </div>
                            ) : (
                                filteredOrders.map(ord => {
                                    const key = ord.client_order_id || ord.id || String(ord.order_number)
                                    const active = selectedOrder && (selectedOrder.client_order_id || selectedOrder.id || String(selectedOrder.order_number)) === key
                                    return (
                                        <button
                                            key={key}
                                            type="button"
                                            onClick={() => {
                                                setSelectedOrderKey(key)
                                                setActionMode('NONE')
                                                setFeedback(null)
                                            }}
                                            className={`w-full text-left p-3 rounded-xl border transition cursor-pointer ${
                                                active
                                                    ? 'bg-red-50 border-red-400 shadow-2xs'
                                                    : 'bg-white border-slate-200 hover:bg-slate-50'
                                            }`}
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-sm font-bold text-slate-900 tabular-nums">
                                                    #{ord.order_number}
                                                </span>
                                                <span className={`text-sm font-bold tabular-nums ${isOrderVoidedOrRefunded(ord) ? 'line-through text-rose-600' : 'text-slate-900'}`}>
                                                    {usd(Number(ord.total_amount || 0))}
                                                </span>
                                            </div>
                                            <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate-600">
                                                <span className="truncate">{ord.customer_name || 'Walk-In'}</span>
                                                <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold text-[10px]">
                                                    {isOrderRefunded(ord) ? 'REFUNDED' : ord.is_voided ? 'VOID' : (ord.payment_method || 'CASH')}
                                                </span>
                                            </div>
                                        </button>
                                    )
                                })
                            )}
                        </div>
                    </div>

                    {/* Right: Check Inspector & Actions */}
                    <div className="md:col-span-7 flex flex-col min-h-0 overflow-y-auto p-5 space-y-4 bg-white">
                        {feedback && (
                            <div className={`p-3 rounded-xl border text-xs font-semibold flex items-center gap-2 ${
                                feedback.tone === 'ok'
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                                    : 'bg-rose-50 border-rose-200 text-rose-900'
                            }`}>
                                {feedback.tone === 'ok' ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                                <span>{feedback.text}</span>
                            </div>
                        )}

                        {!selectedOrder ? (
                            <div className="flex-1 flex items-center justify-center text-sm text-slate-400">
                                {tl('select_prompt')}
                            </div>
                        ) : (
                            <>
                                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-3">
                                    <div>
                                        <div className="flex items-center gap-2">
                                            <h3 className="text-lg font-bold text-slate-900 tabular-nums">
                                                {tl('order_label')} #{selectedOrder.order_number}
                                            </h3>
                                            <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${
                                                isOrderVoidedOrRefunded(selectedOrder)
                                                    ? 'bg-rose-50 border-rose-200 text-rose-700'
                                                    : selectedOrder.kds_status === 'HELD'
                                                        ? 'bg-blue-50 border-blue-200 text-blue-700'
                                                        : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                                            }`}>
                                                {isOrderRefunded(selectedOrder) ? 'REFUNDED' : selectedOrder.is_voided ? tl('status_voided') : selectedOrder.kds_status || 'PAID'}
                                            </span>
                                        </div>
                                        <p className="text-xs text-slate-500 mt-0.5 flex items-center gap-2">
                                            <span>{selectedOrder.dining_option || 'TO_GO'}</span>
                                            <span>·</span>
                                            <span>{selectedOrder.customer_name || 'Walk-In'}</span>
                                            {selectedOrder.loyalty_phone && (
                                                <>
                                                    <span>·</span>
                                                    <span className="font-semibold text-emerald-700">Rewards {selectedOrder.loyalty_phone}</span>
                                                </>
                                            )}
                                        </p>
                                    </div>
                                    <div className="text-right">
                                        <div className="text-xs text-slate-500 flex items-center justify-end gap-1">
                                            <Clock size={12} />
                                            <span>
                                                {selectedOrder.created_at
                                                    ? new Date(selectedOrder.created_at).toLocaleTimeString(isEs ? 'es-MX' : 'en-US', { hour: '2-digit', minute: '2-digit' })
                                                    : (isEs ? 'Hoy' : 'Today')}
                                            </span>
                                        </div>
                                        <div className="text-xs font-semibold text-slate-700 mt-0.5">
                                            {selectedOrder.payment_method || 'CASH'}
                                        </div>
                                    </div>
                                </div>

                                {/* Items Table */}
                                <div className="rounded-xl border border-slate-200 overflow-hidden">
                                    <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase tracking-wide flex justify-between">
                                        <span>{tl('items_col')}</span>
                                        <span>{tl('amount_col')}</span>
                                    </div>
                                    <div className="divide-y divide-slate-100 max-h-48 overflow-y-auto">
                                        {(selectedOrder.items || []).map((it, idx) => (
                                            <div key={idx} className="px-3 py-2 flex items-start justify-between gap-2 text-xs">
                                                <div>
                                                    <div className="font-semibold text-slate-900">
                                                        {it.qty || 1}x {it.name}
                                                    </div>
                                                    {Array.isArray(it.modifiers) && it.modifiers.length > 0 && (
                                                        <div className="text-[11px] text-slate-500 mt-0.5">
                                                            {it.modifiers.map((m: any) => (typeof m === 'string' ? m : m?.name || '')).filter(Boolean).join(', ')}
                                                        </div>
                                                    )}
                                                </div>
                                                <div className="font-semibold text-slate-800 tabular-nums shrink-0">
                                                    {usd((Number(it.unitPrice || 0)) * Math.max(1, Number(it.qty || 1)))}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                    <div className="px-3 py-2.5 bg-slate-50 border-t border-slate-200 space-y-1 text-xs">
                                        <div className="flex justify-between text-slate-600">
                                            <span>Subtotal</span>
                                            <span className="tabular-nums">{usd(Number(selectedOrder.subtotal || 0))}</span>
                                        </div>
                                        {Number(selectedOrder.discount_amount || 0) > 0 && (
                                            <div className="flex justify-between text-emerald-700 font-medium">
                                                <span>{selectedOrder.discount_reason || tl('discount_label')}</span>
                                                <span className="tabular-nums">-{usd(Number(selectedOrder.discount_amount || 0))}</span>
                                            </div>
                                        )}
                                        <div className="flex justify-between text-slate-600">
                                            <span>Tax ({Number(selectedOrder.tax_rate || 0).toFixed(2)}%)</span>
                                            <span className="tabular-nums">{usd(Number(selectedOrder.tax_amount || 0))}</span>
                                        </div>
                                        <div className="flex justify-between text-sm font-bold text-slate-900 pt-1 border-t border-slate-200">
                                            <span>TOTAL USD</span>
                                            <span className="tabular-nums">{usd(Number(selectedOrder.total_amount || 0))}</span>
                                        </div>
                                    </div>
                                </div>

                                {selectedOrder.void_reason && (
                                    <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-900">
                                        <span className="font-bold">{tl('void_reason_recorded')}:</span> {selectedOrder.void_reason}
                                    </div>
                                )}

                                {/* Primary Action Buttons */}
                                <div className="grid grid-cols-3 gap-2">
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void handleReprint()}
                                        className="h-11 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                                    >
                                        <Printer size={15} /> {tl('reprint_btn')}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={busy || isOrderVoidedOrRefunded(selectedOrder)}
                                        onClick={() => {
                                            setActionMode('VOID')
                                            setFeedback(null)
                                        }}
                                        className="h-11 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-950 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
                                    >
                                        <Ban size={15} /> {tl('void_btn')}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={busy || isOrderVoidedOrRefunded(selectedOrder)}
                                        onClick={() => {
                                            setActionMode('REFUND')
                                            setRefundAmountText(Number(selectedOrder.total_amount || 0).toFixed(2))
                                            setRefundMethod(String(selectedOrder.payment_method || '').toUpperCase() === 'CASH' ? 'CASH' : 'CARD')
                                            setFeedback(null)
                                        }}
                                        className="h-11 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
                                    >
                                        <RotateCcw size={15} /> {tl('refund_btn')}
                                    </button>
                                </div>

                                {/* Void / Refund Form */}
                                {actionMode !== 'NONE' && (
                                    <div className="p-4 rounded-xl border border-red-200 bg-red-50/40 space-y-3">
                                        <div className="flex items-center justify-between">
                                            <div className="flex items-center gap-1.5 text-xs font-bold text-red-900">
                                                <ShieldAlert size={15} />
                                                <span>{actionMode === 'VOID' ? tl('void_form_title') : tl('refund_form_title')}</span>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => setActionMode('NONE')}
                                                className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
                                            >
                                                {tl('cancel')}
                                            </button>
                                        </div>

                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                            <div>
                                                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                                                    {tl('reason_label')}
                                                </label>
                                                <select
                                                    value={reasonKey}
                                                    onChange={e => setReasonKey(e.target.value)}
                                                    className="w-full h-9 px-2.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                                                >
                                                    {VOID_REASON_KEYS.map(rk => (
                                                        <option key={rk} value={rk}>
                                                            {t(`gavilan_pos.reasons.void_${rk}`)}
                                                        </option>
                                                    ))}
                                                </select>
                                            </div>

                                            {actionMode === 'VOID' ? (
                                                <label className="flex items-center gap-2 pt-5 text-xs font-semibold text-slate-800 cursor-pointer">
                                                    <input
                                                        type="checkbox"
                                                        checked={isWaste}
                                                        onChange={e => setIsWaste(e.target.checked)}
                                                        className="rounded border-slate-300 text-red-600"
                                                    />
                                                    <span>{tl('mark_waste_label')}</span>
                                                </label>
                                            ) : (
                                                <div className="grid grid-cols-2 gap-2">
                                                    <div>
                                                        <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                                                            {tl('refund_method_label')}
                                                        </label>
                                                        <div className="grid grid-cols-2 gap-1">
                                                            <button
                                                                type="button"
                                                                onClick={() => setRefundMethod('CARD')}
                                                                className={`h-9 rounded-lg border text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer ${
                                                                    refundMethod === 'CARD' ? 'bg-red-600 text-white border-red-600' : 'bg-white text-slate-700 border-slate-300'
                                                                }`}
                                                            >
                                                                <CreditCard size={12} /> Card
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => setRefundMethod('CASH')}
                                                                className={`h-9 rounded-lg border text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer ${
                                                                    refundMethod === 'CASH' ? 'bg-red-600 text-white border-red-600' : 'bg-white text-slate-700 border-slate-300'
                                                                }`}
                                                            >
                                                                <Banknote size={12} /> Cash
                                                            </button>
                                                        </div>
                                                    </div>
                                                    <div>
                                                        <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                                                            {tl('refund_amount_label')}
                                                        </label>
                                                        <input
                                                            type="number"
                                                            step="0.01"
                                                            min="0.01"
                                                            max={Number(selectedOrder.total_amount || 0)}
                                                            value={refundAmountText}
                                                            onChange={e => setRefundAmountText(e.target.value)}
                                                            className="w-full h-9 px-2.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 tabular-nums"
                                                        />
                                                    </div>
                                                </div>
                                            )}
                                        </div>

                                        {requirePinForActions && (
                                            <div>
                                                <label className="block text-[11px] font-semibold text-slate-700 mb-1 flex items-center gap-1">
                                                    <KeyRound size={12} className="text-red-600" />
                                                    {tl('manager_pin_label')}
                                                </label>
                                                <input
                                                    type="password"
                                                    inputMode="numeric"
                                                    value={managerPin}
                                                    onChange={e => setManagerPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                                                    placeholder="••••"
                                                    className="w-full sm:w-56 h-9 px-3 rounded-lg border border-slate-300 bg-white text-sm tracking-widest text-slate-900"
                                                />
                                            </div>
                                        )}

                                        <div className="flex justify-end gap-2">
                                            <button
                                                type="button"
                                                disabled={busy}
                                                onClick={() => void handleExecuteAction()}
                                                className="h-10 px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                                            >
                                                {actionMode === 'VOID' ? <Ban size={14} /> : <Landmark size={14} />}
                                                <span>{busy ? tl('processing') : actionMode === 'VOID' ? tl('confirm_void') : tl('confirm_refund')}</span>
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    )
}
