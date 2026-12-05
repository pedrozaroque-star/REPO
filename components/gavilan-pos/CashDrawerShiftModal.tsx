/**
 * @module components/gavilan-pos/CashDrawerShiftModal
 * @description Modal de Gestión de Turno, Cajón de Efectivo (Starting Bank, Safe Drop, Paid Out, No Sale
 *              auditado con PIN de gerente + disparo físico RJ12) y Corte X en vivo para Gavilan POS.
 *
 * @businessRules
 * - **Diseño 100% Light Mode SM TEG (Cero emojis, cero cabeceras oscuras)**: Tabs claros sobre fondo blanco.
 * - **Seguridad PIN Gerencial**: Toda acción de caja (`STARTING_BANK`, `CASH_DROP`, `PAY_OUT`, `NO_SALE`)
 *   verifica primero el PIN scrypt del gerente en `/api/gavilan-pos/manager-approval` y graba el nombre real
 *   del aprobador en `gavilan_pos_cash_events` (jamás PINs fijos).
 * - **Disparo Físico RJ12 en No-Sale**: Al aprobar `NO_SALE`, dispara el pulso de gaveta RJ12 (Pin 2 + Pin 5)
 *   vía `onTriggerDrawerKick()`.
 * - **Matemática Corte X (Cero División por Cero)**: Delega todos los cálculos a `computeShiftXReport()`.
 *
 * @dataFlow
 * - `terminal/page.tsx` -> `CashDrawerShiftModal` -> `POST /api/gavilan-pos/manager-approval` ->
 *   `POST /api/gavilan-pos/overview` (`RECORD_CASH_EVENT`) -> actualización inmediata en vivo.
 */

'use client'

import React, { useMemo, useState } from 'react'
import {
    X,
    Banknote,
    Lock,
    CheckCircle2,
    AlertTriangle,
    Inbox,
    ArrowDownRight,
    ArrowUpRight,
    Receipt,
    Clock,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import {
    computeShiftXReport,
    NO_SALE_REASON_KEYS,
    PAID_OUT_REASON_KEYS,
    SAFE_DROP_REASON_KEYS,
    type ShiftXReportCashEventInput,
    type ShiftXReportOrderInput,
} from '@/lib/gavilan-pos/kds-drivethru'

export interface CashLedgerEvent extends ShiftXReportCashEventInput {
    id?: string
    terminal_id?: string
    reason?: string
    performed_by?: string
    created_at?: string
}

interface CashDrawerShiftModalProps {
    open: boolean
    onClose: () => void
    storeNumber: number
    storeName: string
    terminalLabel: string
    businessDate?: string | null
    orders: ShiftXReportOrderInput[]
    cashEvents: CashLedgerEvent[]
    authHeaders: (withJson?: boolean) => Record<string, string>
    onEventRecorded: (ev: CashLedgerEvent) => void
    onTriggerDrawerKick: () => Promise<void> | void
}

type CashActionKind = 'STARTING_BANK' | 'CASH_DROP' | 'PAY_OUT' | 'NO_SALE'

const money = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`

function formatEventTime(iso?: string): string {
    if (!iso) return '--:--'
    try {
        return new Date(iso).toLocaleTimeString('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
        })
    } catch {
        return '--:--'
    }
}

export default function CashDrawerShiftModal({
    open,
    onClose,
    storeNumber,
    storeName,
    terminalLabel,
    businessDate,
    orders,
    cashEvents,
    authHeaders,
    onEventRecorded,
    onTriggerDrawerKick,
}: CashDrawerShiftModalProps) {
    const { t } = useLanguage()
    const tt = (k: string, o?: Record<string, unknown>) => t(`gavilan_pos.terminal.${k}`, o)

    const [activeTab, setActiveTab] = useState<'xreport' | 'actions' | 'ledger'>('xreport')
    const [actionKind, setActionKind] = useState<CashActionKind>('NO_SALE')
    const [amountInput, setAmountInput] = useState<string>('300')
    const [reasonKey, setReasonKey] = useState<string>('make_change')
    const [customNote, setCustomNote] = useState<string>('')
    const [managerPin, setManagerPin] = useState<string>('')
    const [busy, setBusy] = useState(false)
    const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null)

    const report = useMemo(
        () => computeShiftXReport(orders, cashEvents, storeNumber, businessDate),
        [orders, cashEvents, storeNumber, businessDate]
    )

    const storeLedger = useMemo(
        () =>
            (cashEvents || []).filter(
                ev =>
                    Number(ev.store_number || 0) === storeNumber &&
                    (!businessDate || !ev.business_date || String(ev.business_date) === businessDate)
            ),
        [cashEvents, storeNumber, businessDate]
    )

    if (!open) return null

    const selectActionKind = (next: CashActionKind) => {
        setActionKind(next)
        setFeedback(null)
        if (next === 'NO_SALE') {
            setAmountInput('0')
            setReasonKey(NO_SALE_REASON_KEYS[0])
        } else if (next === 'PAY_OUT') {
            setAmountInput('25')
            setReasonKey(PAID_OUT_REASON_KEYS[0])
        } else if (next === 'CASH_DROP') {
            setAmountInput('200')
            setReasonKey(SAFE_DROP_REASON_KEYS[0])
        } else {
            setAmountInput('300')
            setReasonKey('scheduled_drop')
        }
    }

    const activeReasonKeys: readonly string[] =
        actionKind === 'NO_SALE'
            ? NO_SALE_REASON_KEYS
            : actionKind === 'PAY_OUT'
                ? PAID_OUT_REASON_KEYS
                : SAFE_DROP_REASON_KEYS

    const handleSubmitEvent = async () => {
        if (busy) return
        const cleanPin = managerPin.trim()
        if (cleanPin.length < 4) {
            setFeedback({ ok: false, text: tt('shift_pin_placeholder') })
            return
        }
        const parsedAmount = actionKind === 'NO_SALE' ? 0 : Math.max(0, Number(amountInput || 0))
        if (actionKind !== 'NO_SALE' && (!Number.isFinite(parsedAmount) || parsedAmount <= 0)) {
            setFeedback({ ok: false, text: tt('shift_amount_label') })
            return
        }

        setBusy(true)
        setFeedback(null)
        try {
            // 1. Verify Manager PIN via scrypt backend
            const pinRes = await fetch('/api/gavilan-pos/manager-approval', {
                method: 'POST',
                credentials: 'include',
                headers: authHeaders(true),
                signal: AbortSignal.timeout(12_000),
                body: JSON.stringify({
                    action: 'VERIFY',
                    pin: cleanPin,
                    approvalType: actionKind === 'NO_SALE' ? 'NO_SALE' : 'CASH_DRAWER',
                    storeNumber,
                }),
            })
            const pinData = await pinRes.json().catch(() => ({}))
            if (!pinRes.ok || !pinData?.ok || !pinData?.approverName) {
                setFeedback({ ok: false, text: pinData?.error || 'PIN incorrecto.' })
                setManagerPin('')
                return
            }

            const approverName = String(pinData.approverName)
            const reasonBase = actionKind === 'STARTING_BANK'
                ? tt('shift_action_starting')
                : tt(`reason_${reasonKey}`)
            const fullReason = customNote.trim() ? `${reasonBase} — ${customNote.trim()}` : reasonBase

            // 2. Persist Cash Drawer Event to Supabase (passes managerPin for server-side verification on employee sessions)
            const evRes = await fetch('/api/gavilan-pos/overview', {
                method: 'POST',
                credentials: 'include',
                headers: authHeaders(true),
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify({
                    action: 'RECORD_CASH_EVENT',
                    storeNumber,
                    terminalId: terminalLabel,
                    eventType: actionKind,
                    amount: parsedAmount,
                    reason: fullReason,
                    performedBy: approverName,
                    managerPinUsed: approverName,
                    managerPin: cleanPin,
                }),
            })
            const evData = await evRes.json().catch(() => ({}))
            if (!evRes.ok || !evData?.ok) {
                setFeedback({ ok: false, text: evData?.error || 'Error registrando movimiento de caja.' })
                return
            }

            const saved: CashLedgerEvent = evData.cashEvent || {
                id: `local-${Date.now()}`,
                store_number: storeNumber,
                business_date: businessDate || undefined,
                terminal_id: terminalLabel,
                event_type: actionKind,
                amount: parsedAmount,
                reason: fullReason,
                performed_by: approverName,
                created_at: new Date().toISOString(),
            }
            onEventRecorded(saved)

            // 3. Kick physical RJ12 cash drawer on NO_SALE
            if (actionKind === 'NO_SALE') {
                await onTriggerDrawerKick()
            }

            setManagerPin('')
            setCustomNote('')
            setFeedback({
                ok: true,
                text: actionKind === 'NO_SALE'
                    ? tt('shift_nosale_ok', { approver: approverName })
                    : tt('shift_saved_ok', { approver: approverName }),
            })
        } catch {
            setFeedback({ ok: false, text: 'Error de red procesando movimiento de caja.' })
        } finally {
            setBusy(false)
        }
    }

    return (
        <div
            className="fixed inset-0 z-[85] bg-slate-900/45 flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
        >
            <div className="w-full max-w-3xl max-h-[90vh] bg-white rounded-2xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
                {/* Clean Light Header */}
                <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                        <div className="h-10 w-10 rounded-xl bg-red-50 border border-red-200 text-red-600 flex items-center justify-center shrink-0">
                            <Banknote size={20} />
                        </div>
                        <div className="min-w-0">
                            <h2 className="text-base font-bold text-slate-900 truncate">{tt('shift_modal_title')}</h2>
                            <p className="text-xs text-slate-500 truncate">
                                {storeName} · {terminalLabel} · {tt('shift_modal_subtitle')}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="h-9 w-9 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center cursor-pointer"
                    >
                        <X size={16} />
                    </button>
                </div>

                {/* Light Segmented Tabs */}
                <div className="px-5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center gap-2">
                    <button
                        type="button"
                        onClick={() => setActiveTab('xreport')}
                        className={`px-3.5 py-2 rounded-xl text-xs font-semibold border cursor-pointer ${
                            activeTab === 'xreport'
                                ? 'bg-red-600 border-red-600 text-white'
                                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100'
                        }`}
                    >
                        {tt('shift_tab_xreport')}
                    </button>
                    <button
                        type="button"
                        onClick={() => setActiveTab('actions')}
                        className={`px-3.5 py-2 rounded-xl text-xs font-semibold border cursor-pointer ${
                            activeTab === 'actions'
                                ? 'bg-red-600 border-red-600 text-white'
                                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100'
                        }`}
                    >
                        {tt('shift_tab_actions')}
                    </button>
                    <button
                        type="button"
                        onClick={() => setActiveTab('ledger')}
                        className={`px-3.5 py-2 rounded-xl text-xs font-semibold border cursor-pointer ${
                            activeTab === 'ledger'
                                ? 'bg-red-600 border-red-600 text-white'
                                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100'
                        }`}
                    >
                        {tt('shift_tab_ledger', { count: storeLedger.length })}
                    </button>
                </div>

                {/* Body */}
                <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
                    {activeTab === 'xreport' && (
                        <>
                            {/* Expected Cash in Drawer Highlight */}
                            <div className="p-4 rounded-2xl bg-white border border-slate-200 border-l-4 border-l-red-600 flex flex-wrap items-center justify-between gap-4">
                                <div>
                                    <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
                                        {tt('shift_expected_cash')}
                                    </p>
                                    <p className="text-3xl font-extrabold text-slate-900 tabular-nums mt-0.5">
                                        {money(report.expectedDrawerCash)}
                                    </p>
                                    <p className="text-[11.5px] text-slate-500 mt-1 tabular-nums">
                                        {tt('shift_starting_bank')} {money(report.startingBank)} + {tt('shift_cash_sales')}{' '}
                                        {money(report.cashSales)} − {tt('shift_safe_drops')} {money(report.safeDrops)} −{' '}
                                        {tt('shift_paid_outs')} {money(report.paidOuts)}
                                    </p>
                                </div>
                                <div className="flex gap-2">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            selectActionKind('CASH_DROP')
                                            setActiveTab('actions')
                                        }}
                                        className="px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold cursor-pointer"
                                    >
                                        {tt('shift_action_drop')}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            selectActionKind('NO_SALE')
                                            setActiveTab('actions')
                                        }}
                                        className="px-3 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white font-semibold cursor-pointer"
                                    >
                                        {tt('shift_action_nosale')}
                                    </button>
                                </div>
                            </div>

                            {/* KPI Grid */}
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                                    <p className="text-[11px] text-slate-500 font-medium">{tt('shift_orders_count')}</p>
                                    <p className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">{report.paidOrderCount}</p>
                                </div>
                                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                                    <p className="text-[11px] text-slate-500 font-medium">{tt('shift_avg_ticket')}</p>
                                    <p className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">{money(report.avgTicket)}</p>
                                </div>
                                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                                    <p className="text-[11px] text-slate-500 font-medium">{tt('shift_discounts')}</p>
                                    <p className="text-lg font-bold text-amber-800 tabular-nums mt-0.5">{money(report.totalDiscounts)}</p>
                                </div>
                                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                                    <p className="text-[11px] text-slate-500 font-medium">{tt('shift_voids')} / {tt('shift_no_sales')}</p>
                                    <p className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">
                                        {report.voidCount} / {report.noSaleCount}
                                    </p>
                                </div>
                            </div>

                            {/* Tenders & Channels side-by-side */}
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                <div className="p-3.5 rounded-xl bg-white border border-slate-200 space-y-2">
                                    <p className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                                        <Receipt size={14} className="text-red-600" />
                                        <span>{tt('shift_tab_xreport')}</span>
                                    </p>
                                    <div className="space-y-1.5 text-[12px] tabular-nums">
                                        <div className="flex justify-between"><span className="text-slate-600">{tt('shift_cash_sales')}</span><span className="font-bold text-slate-900">{money(report.cashSales)}</span></div>
                                        <div className="flex justify-between"><span className="text-slate-600">{tt('shift_card_sales')}</span><span className="font-bold text-slate-900">{money(report.cardSales)}</span></div>
                                        <div className="flex justify-between"><span className="text-slate-600">{tt('shift_ebt_food')}</span><span className="font-bold text-teal-800">{money(report.ebtFoodSales)}</span></div>
                                        <div className="flex justify-between"><span className="text-slate-600">{tt('shift_ebt_cash')}</span><span className="font-bold text-slate-900">{money(report.ebtCashSales)}</span></div>
                                        <div className="flex justify-between"><span className="text-slate-600">{tt('shift_delivery_sales')}</span><span className="font-bold text-slate-900">{money(report.deliverySales)}</span></div>
                                        {report.pendingWindowTotal > 0 && (
                                            <div className="flex justify-between pt-1 border-t border-slate-100"><span className="text-amber-800 font-semibold">{tt('shift_pending_window')}</span><span className="font-bold text-amber-800">{money(report.pendingWindowTotal)}</span></div>
                                        )}
                                    </div>
                                </div>

                                <div className="p-3.5 rounded-xl bg-white border border-slate-200 space-y-2">
                                    <p className="text-xs font-bold text-slate-900">{tt('shift_channels_title')}</p>
                                    <div className="space-y-1.5 text-[12px] tabular-nums">
                                        <div className="flex justify-between"><span className="text-slate-600">{tt('shift_ch_for_here')}</span><span className="font-bold text-slate-900">{money(report.channels.forHere)}</span></div>
                                        <div className="flex justify-between"><span className="text-slate-600">{tt('shift_ch_to_go')}</span><span className="font-bold text-slate-900">{money(report.channels.toGo)}</span></div>
                                        <div className="flex justify-between"><span className="text-slate-600">{tt('shift_ch_drive_thru')}</span><span className="font-bold text-slate-900">{money(report.channels.driveThru)}</span></div>
                                        <div className="flex justify-between"><span className="text-slate-600">{tt('shift_ch_delivery')}</span><span className="font-bold text-slate-900">{money(report.channels.delivery)}</span></div>
                                    </div>
                                </div>
                            </div>
                        </>
                    )}

                    {activeTab === 'actions' && (
                        <div className="space-y-4">
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                                {([
                                    { id: 'STARTING_BANK', label: tt('shift_action_starting'), icon: ArrowDownRight },
                                    { id: 'CASH_DROP', label: tt('shift_action_drop'), icon: ArrowUpRight },
                                    { id: 'PAY_OUT', label: tt('shift_action_payout'), icon: Banknote },
                                    { id: 'NO_SALE', label: tt('shift_action_nosale'), icon: Inbox },
                                ] as const).map(item => {
                                    const Icon = item.icon
                                    const active = actionKind === item.id
                                    return (
                                        <button
                                            key={item.id}
                                            type="button"
                                            onClick={() => selectActionKind(item.id)}
                                            className={`p-3 rounded-xl border text-left font-semibold flex flex-col gap-1.5 cursor-pointer ${
                                                active
                                                    ? 'bg-red-50 border-red-400 text-red-900'
                                                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                                            }`}
                                        >
                                            <Icon size={16} className={active ? 'text-red-600' : 'text-slate-500'} />
                                            <span>{item.label}</span>
                                        </button>
                                    )
                                })}
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                {actionKind !== 'NO_SALE' && (
                                    <div>
                                        <label className="text-[11px] font-semibold text-slate-600">{tt('shift_amount_label')}</label>
                                        <input
                                            type="number"
                                            step="0.01"
                                            min="0"
                                            value={amountInput}
                                            onChange={e => setAmountInput(e.target.value)}
                                            className="w-full mt-1 px-3 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 text-sm font-bold tabular-nums"
                                        />
                                    </div>
                                )}

                                {actionKind !== 'STARTING_BANK' && (
                                    <div>
                                        <label className="text-[11px] font-semibold text-slate-600">{tt('shift_reason_label')}</label>
                                        <select
                                            value={reasonKey}
                                            onChange={e => setReasonKey(e.target.value)}
                                            className="w-full mt-1 px-3 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 font-medium"
                                        >
                                            {activeReasonKeys.map(rk => (
                                                <option key={rk} value={rk}>
                                                    {tt(`reason_${rk}`)}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                )}

                                <div>
                                    <label className="text-[11px] font-semibold text-slate-600">{tt('shift_note_label')}</label>
                                    <input
                                        type="text"
                                        value={customNote}
                                        onChange={e => setCustomNote(e.target.value.slice(0, 120))}
                                        className="w-full mt-1 px-3 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900"
                                    />
                                </div>

                                <div>
                                    <label className="text-[11px] font-semibold text-slate-600 flex items-center gap-1">
                                        <Lock size={11} className="text-red-600" />
                                        <span>{tt('shift_pin_label')}</span>
                                    </label>
                                    <input
                                        type="password"
                                        inputMode="numeric"
                                        value={managerPin}
                                        onChange={e => setManagerPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                                        placeholder={tt('shift_pin_placeholder')}
                                        className="w-full mt-1 px-3 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-900 font-mono tracking-widest"
                                    />
                                </div>
                            </div>

                            {feedback && (
                                <div
                                    className={`p-3 rounded-xl border flex items-center gap-2 text-xs font-semibold ${
                                        feedback.ok
                                            ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                                            : 'bg-red-50 border-red-200 text-red-900'
                                    }`}
                                >
                                    {feedback.ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                                    <span>{feedback.text}</span>
                                </div>
                            )}

                            <button
                                type="button"
                                disabled={busy || managerPin.trim().length < 4}
                                onClick={() => void handleSubmitEvent()}
                                className="w-full py-3 rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-sm font-bold cursor-pointer"
                            >
                                {busy
                                    ? '...'
                                    : actionKind === 'NO_SALE'
                                        ? tt('shift_submit_nosale')
                                        : tt('shift_submit_event')}
                            </button>
                        </div>
                    )}

                    {activeTab === 'ledger' && (
                        <div className="space-y-2">
                            {storeLedger.length === 0 ? (
                                <p className="py-10 text-center text-slate-500">{tt('shift_empty_ledger')}</p>
                            ) : (
                                storeLedger.map((ev, idx) => (
                                    <div
                                        key={ev.id || idx}
                                        className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-3"
                                    >
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-2">
                                                <span className="px-2 py-0.5 rounded bg-white border border-slate-300 text-[10.5px] font-bold text-slate-800">
                                                    {ev.event_type || 'EVENT'}
                                                </span>
                                                <span className="text-xs font-semibold text-slate-900 truncate">
                                                    {ev.reason || '-'}
                                                </span>
                                            </div>
                                            <p className="text-[11px] text-slate-500 mt-0.5 inline-flex items-center gap-1.5">
                                                <span>{ev.performed_by || '-'}</span>
                                                <span>·</span>
                                                <Clock size={11} />
                                                <span>{formatEventTime(ev.created_at)}</span>
                                            </p>
                                        </div>
                                        <span className="text-sm font-extrabold text-slate-900 tabular-nums shrink-0">
                                            {money(Number(ev.amount || 0))}
                                        </span>
                                    </div>
                                ))
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    )
}
