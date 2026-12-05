/**
 * @module components/gavilan-pos/ZReportModal
 * @description Modal completo de Revisión de Turno Ciega de 4 Pasos (4-Step Blind Shift Review) y
 *              Reporte Z Gerencial de 16 Secciones (16/16 ON) con firma digital de gerente, guardado
 *              en Supabase (`CREATE_CLOSEOUT`) e impresión térmica ESC/POS 80mm real.
 *
 * @businessRules
 * - Supera a ToastWeb activando permanentemente las 4 secciones críticas que Toast dejó apagadas:
 *   13) `TOTAL_REMOVAL`, 14) `LABOR`, 15) `CASH_OVER_SHORT` (Arqueo Ciego), 16) `EMPLOYEE_SIGNATURE`.
 * - Paso 1: Revisión de cheques abiertos/pendientes en ventanilla.
 * - Paso 2: Declaración de propinas en efectivo + auditoría de ítems removidos/voids.
 * - Paso 3: Arqueo Ciego de Efectivo por denominación ($100/$50/$20/$10/$5/$1/monedas) — oculta el
 *   esperado hasta confirmar el conteo para evitar manipulación.
 * - Paso 4: Vista previa de las 16 secciones + firma táctil en canvas + Guardar Cierre + Imprimir ESC/POS.
 * - Diseño 100% Clean Light Mode SM TEG, cero emojis, moneda `USD` estricta, marca `Tacos Gavilan`.
 *
 * @dataFlow
 * - Consume `computeFull16SectionZReport()` de `lib/gavilan-pos/pos-engine.ts`.
 * - Despacha impresión térmica vía `dispatchZReportHardwarePrint()` (`lib/gavilan-pos/escpos-builder.ts`).
 * - Persiste cierre vía `onSaveCloseout()` -> `POST /api/gavilan-pos/overview` (`CREATE_CLOSEOUT`).
 */

'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
    X, Printer, CheckCircle2, AlertTriangle, ClipboardCheck, Banknote,
    ShieldCheck, PenTool, ArrowRight, ArrowLeft, Lock, FileText,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import {
    GAVILAN_POS_TIPS_ENABLED,
    computeFull16SectionZReport,
    type Full16SectionZReport,
    type ZReportOrderInput,
    type ZReportLaborInput,
} from '@/lib/gavilan-pos/pos-engine'
import type { ShiftXReportCashEventInput } from '@/lib/gavilan-pos/kds-drivethru'
import { dispatchZReportHardwarePrint, type TerminalConfig } from '@/lib/gavilan-pos/escpos-builder'

interface ZReportModalProps {
    open: boolean
    onClose: () => void
    storeNumber: number
    storeName: string
    businessDate: string
    orders: ZReportOrderInput[]
    cashEvents: ShiftXReportCashEventInput[]
    timeclockEntries?: ZReportLaborInput[]
    removedItemsCount?: number
    removedItemsEstimatedUsd?: number
    terminalConfig: TerminalConfig
    authHeaders: Record<string, string>
    onSaveCloseout: (params: {
        expectedCash: number
        countedCash: number
        closedBy: string
        report: Full16SectionZReport
    }) => Promise<{ ok: boolean; error?: string }>
}

const DENOMS = [
    { key: 'b100', label: '$100', value: 100 },
    { key: 'b50', label: '$50', value: 50 },
    { key: 'b20', label: '$20', value: 20 },
    { key: 'b10', label: '$10', value: 10 },
    { key: 'b5', label: '$5', value: 5 },
    { key: 'b1', label: '$1', value: 1 },
] as const

const usd = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`

export default function ZReportModal({
    open,
    onClose,
    storeNumber,
    storeName,
    businessDate,
    orders,
    cashEvents,
    timeclockEntries = [],
    removedItemsCount = 0,
    removedItemsEstimatedUsd = 0,
    terminalConfig,
    authHeaders,
    onSaveCloseout,
}: ZReportModalProps) {
    const { t } = useLanguage()
    const tz = (k: string, o?: Record<string, unknown>) => t(`gavilan_pos.zreport.${k}`, o)

    const [step, setStep] = useState<1 | 2 | 3 | 4>(1)
    const [shiftLabel, setShiftLabel] = useState<'AM' | 'PM' | 'FULL_DAY'>('FULL_DAY')
    const [declaredCashTips, setDeclaredCashTips] = useState('0.00')
    const [denomCounts, setDenomCounts] = useState<Record<string, number>>({
        b100: 0, b50: 0, b20: 0, b10: 0, b5: 0, b1: 0,
    })
    const [coinsUsd, setCoinsUsd] = useState('0.00')
    const [blindCountLocked, setBlindCountLocked] = useState(false)
    const [managerName, setManagerName] = useState('Manager en Turno')
    const [hasSigned, setHasSigned] = useState(false)
    const [saving, setSaving] = useState(false)
    const [printing, setPrinting] = useState(false)
    const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)

    const canvasRef = useRef<HTMLCanvasElement | null>(null)
    const drawingRef = useRef(false)

    useEffect(() => {
        if (open) {
            setStep(1)
            setBlindCountLocked(false)
            setHasSigned(false)
            setNotice(null)
            setDenomCounts({ b100: 0, b50: 0, b20: 0, b10: 0, b5: 0, b1: 0 })
            setCoinsUsd('0.00')
            setDeclaredCashTips('0.00')
        }
    }, [open])

    const countedCash = useMemo(() => {
        const billsTotal = DENOMS.reduce((s, d) => s + Math.max(0, Number(denomCounts[d.key] || 0)) * d.value, 0)
        const coins = Math.max(0, Number(coinsUsd || 0))
        return Number((billsTotal + (Number.isFinite(coins) ? coins : 0)).toFixed(2))
    }, [denomCounts, coinsUsd])

    const report = useMemo<Full16SectionZReport>(() => {
        return computeFull16SectionZReport({
            orders,
            cashEvents,
            timeclockEntries,
            storeNumber,
            storeName,
            businessDate,
            countedCash,
            declaredCashTips: Math.max(0, Number(declaredCashTips || 0)),
            removedItemsCount,
            removedItemsEstimatedUsd,
            closedBy: managerName.trim() || 'Manager en Turno',
            shiftLabel,
            managerSigned: hasSigned,
        })
    }, [
        orders, cashEvents, timeclockEntries, storeNumber, storeName, businessDate,
        countedCash, declaredCashTips, removedItemsCount, removedItemsEstimatedUsd,
        managerName, shiftLabel, hasSigned,
    ])

    if (!open) return null

    const getScaledCanvasPoint = (canvas: HTMLCanvasElement, e: React.PointerEvent<HTMLCanvasElement>) => {
        const rect = canvas.getBoundingClientRect()
        const scaleX = rect.width > 0 ? canvas.width / rect.width : 1
        const scaleY = rect.height > 0 ? canvas.height / rect.height : 1
        return {
            x: (e.clientX - rect.left) * scaleX,
            y: (e.clientY - rect.top) * scaleY,
        }
    }

    const startDraw = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current
        if (!canvas) return
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        const pt = getScaledCanvasPoint(canvas, e)
        drawingRef.current = true
        ctx.strokeStyle = '#0f172a'
        ctx.lineWidth = 2.2
        ctx.lineCap = 'round'
        ctx.beginPath()
        ctx.moveTo(pt.x, pt.y)
        setHasSigned(true)
    }

    const moveDraw = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!drawingRef.current || !canvasRef.current) return
        const ctx = canvasRef.current.getContext('2d')
        if (!ctx) return
        const pt = getScaledCanvasPoint(canvasRef.current, e)
        ctx.lineTo(pt.x, pt.y)
        ctx.stroke()
    }

    const endDraw = () => {
        drawingRef.current = false
    }

    const clearSignature = () => {
        const canvas = canvasRef.current
        if (!canvas) return
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        setHasSigned(false)
    }

    const handlePrintZReport = async () => {
        setPrinting(true)
        setNotice(null)
        try {
            const res = await dispatchZReportHardwarePrint({
                config: terminalConfig,
                report,
                authHeaders,
            })
            setNotice({ tone: res.ok ? 'ok' : 'err', text: res.message })
        } finally {
            setPrinting(false)
        }
    }

    const handleSaveCloseout = async () => {
        if (!hasSigned) {
            setNotice({ tone: 'err', text: tz('sign_required_err') })
            return
        }
        setSaving(true)
        setNotice(null)
        try {
            const res = await onSaveCloseout({
                expectedCash: report.cashOverShort.expectedCash,
                countedCash: report.cashOverShort.countedCash,
                closedBy: managerName.trim() || 'Manager en Turno',
                report,
            })
            if (res.ok) {
                setNotice({ tone: 'ok', text: tz('save_success') })
            } else {
                setNotice({ tone: 'err', text: res.error || tz('save_error') })
            }
        } finally {
            setSaving(false)
        }
    }

    return (
        <div className="fixed inset-0 z-[88] bg-slate-900/45 flex items-center justify-center p-4" role="dialog" aria-modal="true">
            <div className="w-full max-w-4xl max-h-[92vh] bg-white rounded-2xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
                {/* Header */}
                <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3 bg-white">
                    <div className="flex items-center gap-2.5">
                        <span className="p-2 rounded-xl bg-red-50 border border-red-200 text-red-600">
                            <ClipboardCheck size={18} />
                        </span>
                        <div>
                            <h2 className="text-base font-bold text-slate-900">{tz('title')}</h2>
                            <p className="text-xs text-slate-500">
                                #{storeNumber} {storeName} · {businessDate} · 16/16 {tz('sections_active')}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="h-9 px-3 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 flex items-center gap-1 cursor-pointer"
                    >
                        <X size={15} /> {tz('close')}
                    </button>
                </div>

                {/* 4-Step Progress Bar */}
                <div className="px-5 py-2.5 bg-slate-50 border-b border-slate-200 grid grid-cols-4 gap-2">
                    {([1, 2, 3, 4] as const).map(s => (
                        <button
                            key={s}
                            type="button"
                            onClick={() => {
                                if (s <= step || (s === 4 && blindCountLocked)) setStep(s)
                            }}
                            className={`px-2.5 py-1.5 rounded-xl border text-left text-[11px] font-semibold transition cursor-pointer ${
                                step === s
                                    ? 'bg-red-600 text-white border-red-600'
                                    : s < step
                                        ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                                        : 'bg-white text-slate-500 border-slate-200'
                            }`}
                        >
                            {s}. {tz(`step_${s}`)}
                        </button>
                    ))}
                </div>

                {/* Content */}
                <div className="flex-1 overflow-y-auto p-5 space-y-4">
                    {notice && (
                        <div className={`p-3 rounded-xl border text-xs font-semibold flex items-center gap-2 ${
                            notice.tone === 'ok'
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                                : 'bg-rose-50 border-rose-200 text-rose-900'
                        }`}>
                            {notice.tone === 'ok' ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                            <span>{notice.text}</span>
                        </div>
                    )}

                    {/* STEP 1: Open Checks & Shift Selector */}
                    {step === 1 && (
                        <div className="space-y-4">
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                {(['AM', 'PM', 'FULL_DAY'] as const).map(sh => (
                                    <button
                                        key={sh}
                                        type="button"
                                        onClick={() => setShiftLabel(sh)}
                                        className={`p-3 rounded-xl border text-left cursor-pointer ${
                                            shiftLabel === sh
                                                ? 'bg-red-50 border-red-500 text-slate-900'
                                                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                                        }`}
                                    >
                                        <div className="text-xs font-bold">{tz(`shift_${sh.toLowerCase()}`)}</div>
                                        <div className="text-[11px] text-slate-500 mt-0.5">{tz(`shift_${sh.toLowerCase()}_desc`)}</div>
                                    </button>
                                ))}
                            </div>

                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                                    <div className="text-[11px] text-slate-500 font-semibold">{tz('paid_orders')}</div>
                                    <div className="text-xl font-bold text-slate-900 tabular-nums mt-1">{report.paymentDetails.paidOrderCount}</div>
                                </div>
                                <div className={`p-3.5 rounded-xl border ${report.paymentDetails.pendingWindowCount > 0 ? 'bg-amber-50 border-amber-300' : 'bg-emerald-50 border-emerald-200'}`}>
                                    <div className="text-[11px] text-slate-600 font-semibold">{tz('pending_checks')}</div>
                                    <div className="text-xl font-bold text-slate-900 tabular-nums mt-1">{report.paymentDetails.pendingWindowCount}</div>
                                    <div className="text-[11px] text-slate-600 tabular-nums">{usd(report.paymentDetails.pendingWindowTotal)}</div>
                                </div>
                                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                                    <div className="text-[11px] text-slate-500 font-semibold">{tz('offline_saf_txns')}</div>
                                    <div className="text-xl font-bold text-slate-900 tabular-nums mt-1">{report.paymentDetails.offlineSafCount}</div>
                                    <div className="text-[11px] text-slate-600 tabular-nums">{usd(report.paymentDetails.offlineSafTotal)}</div>
                                </div>
                                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                                    <div className="text-[11px] text-slate-500 font-semibold">{tz('no_sale_count')}</div>
                                    <div className="text-xl font-bold text-slate-900 tabular-nums mt-1">{report.payoutBreakdown.noSaleCount}</div>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* STEP 2: Cash Tips (hidden while GAVILAN_POS_TIPS_ENABLED=false) & Removal / Void Audit */}
                    {step === 2 && (
                        <div className="space-y-4">
                            {GAVILAN_POS_TIPS_ENABLED && (
                            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                                <label className="block text-xs font-bold text-slate-800">{tz('declare_cash_tips')}</label>
                                <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={declaredCashTips}
                                    onChange={e => setDeclaredCashTips(e.target.value)}
                                    className="w-full sm:w-56 h-10 px-3 rounded-xl border border-slate-300 bg-white text-sm font-bold tabular-nums text-slate-900"
                                />
                                <p className="text-[11px] text-slate-500">
                                    {tz('card_tips_note', { amount: usd(report.serverTipOuts.cardTips) })}
                                </p>
                            </div>
                            )}

                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                <div className="p-3.5 rounded-xl border border-amber-200 bg-amber-50/70">
                                    <div className="text-[11px] font-bold text-amber-900">13. TOTAL_REMOVAL (ON)</div>
                                    <div className="text-lg font-bold text-slate-900 mt-1 tabular-nums">
                                        {report.totalRemoval.removedItemsCount} {tz('items_word')}
                                    </div>
                                    <div className="text-xs text-slate-600 tabular-nums">{usd(report.totalRemoval.removedItemsEstimatedUsd)}</div>
                                </div>
                                <div className="p-3.5 rounded-xl border border-slate-200 bg-white">
                                    <div className="text-[11px] font-bold text-slate-700">6. TOTAL_VOID</div>
                                    <div className="text-lg font-bold text-slate-900 mt-1 tabular-nums">
                                        {report.totalVoid.voidCount} ({report.totalVoid.wasteCount} Waste)
                                    </div>
                                    <div className="text-xs text-slate-600 tabular-nums">{usd(report.totalVoid.estimatedVoidAmount)}</div>
                                </div>
                                <div className="p-3.5 rounded-xl border border-slate-200 bg-white">
                                    <div className="text-[11px] font-bold text-slate-700">14. LABOR CA §512 (ON)</div>
                                    <div className="text-lg font-bold text-slate-900 mt-1 tabular-nums">
                                        {report.labor.totalLaborHours.toFixed(1)}h ({report.labor.laborPctOfNetSales.toFixed(1)}%)
                                    </div>
                                    <div className="text-xs text-slate-600">{report.labor.mealPenaltyWarnings} {tz('ca_alerts')}</div>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* STEP 3: Blind Cash Drawer Count */}
                    {step === 3 && (
                        <div className="space-y-4">
                            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 flex items-center gap-2">
                                <Lock size={15} className="shrink-0" />
                                <span>{tz('blind_count_banner')}</span>
                            </div>

                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                                {DENOMS.map(d => (
                                    <div key={d.key} className="p-3 rounded-xl border border-slate-200 bg-white flex items-center justify-between gap-2">
                                        <span className="text-sm font-bold text-slate-900">{d.label}</span>
                                        <input
                                            type="number"
                                            min="0"
                                            step="1"
                                            disabled={blindCountLocked}
                                            value={denomCounts[d.key] || 0}
                                            onChange={e => setDenomCounts(prev => ({ ...prev, [d.key]: Math.max(0, parseInt(e.target.value || '0', 10) || 0) }))}
                                            className="w-20 h-9 px-2 rounded-lg border border-slate-300 bg-white text-right text-sm font-bold tabular-nums text-slate-900"
                                        />
                                    </div>
                                ))}
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-xl bg-slate-50 border border-slate-200">
                                <div className="flex items-center gap-2">
                                    <Banknote size={16} className="text-red-600" />
                                    <label className="text-xs font-bold text-slate-800">{tz('coins_usd_label')}</label>
                                    <input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        disabled={blindCountLocked}
                                        value={coinsUsd}
                                        onChange={e => setCoinsUsd(e.target.value)}
                                        className="w-28 h-9 px-2.5 rounded-lg border border-slate-300 bg-white text-right text-sm font-bold tabular-nums text-slate-900"
                                    />
                                </div>
                                <div className="text-right">
                                    <div className="text-[11px] font-semibold text-slate-500">{tz('total_counted_cash')}</div>
                                    <div className="text-2xl font-bold text-slate-900 tabular-nums">{usd(countedCash)}</div>
                                </div>
                            </div>

                            {!blindCountLocked ? (
                                <button
                                    type="button"
                                    onClick={() => setBlindCountLocked(true)}
                                    className="w-full h-11 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer"
                                >
                                    {tz('lock_blind_count')}
                                </button>
                            ) : (
                                <div className={`p-4 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${
                                    report.cashOverShort.status === 'EXACT'
                                        ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
                                        : report.cashOverShort.status === 'OVER'
                                            ? 'bg-blue-50 border-blue-300 text-blue-950'
                                            : 'bg-rose-50 border-rose-300 text-rose-950'
                                }`}>
                                    <div>
                                        <div className="text-xs font-bold">15. CASH_OVER_SHORT (REVEALED)</div>
                                        <div className="text-xs mt-0.5 tabular-nums">
                                            {tz('expected')}: {usd(report.cashOverShort.expectedCash)} · {tz('counted')}: {usd(report.cashOverShort.countedCash)}
                                        </div>
                                    </div>
                                    <div className="text-xl font-bold tabular-nums">
                                        {report.cashOverShort.variance > 0 ? '+' : ''}{usd(report.cashOverShort.variance)} ({report.cashOverShort.status})
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {/* STEP 4: Full 16-Section Preview + Digital Signature + Print/Save */}
                    {step === 4 && (
                        <div className="space-y-4">
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                                <div className="p-3 rounded-xl border border-slate-200 bg-white space-y-1">
                                    <div className="font-bold text-slate-900 flex items-center gap-1.5"><FileText size={13} className="text-red-600" /> 1. SALES_TAX</div>
                                    <div className="flex justify-between"><span>Gross / Net Sales</span><span className="tabular-nums font-semibold">{usd(report.salesTax.grossSales)} / {usd(report.salesTax.netSales)}</span></div>
                                    <div className="flex justify-between"><span>Tax ({report.salesTax.taxRatePct.toFixed(2)}%)</span><span className="tabular-nums font-semibold">{usd(report.salesTax.taxCollected)}</span></div>
                                    <div className="flex justify-between text-emerald-700"><span>EBT Non-Taxable</span><span className="tabular-nums font-semibold">{usd(report.salesTax.nonTaxableEbtSales)}</span></div>
                                </div>

                                <div className="p-3 rounded-xl border border-slate-200 bg-white space-y-1">
                                    <div className="font-bold text-slate-900">2–4. CATEGORIES · REV CENTER · ORDERS</div>
                                    <div className="flex justify-between">
                                        <span>Top Cat</span>
                                        <span className="tabular-nums font-semibold">
                                            {report.salesCategories[0]
                                                ? `${report.salesCategories[0].category} (${report.salesCategories[0].qty}) ${usd(report.salesCategories[0].amount)}`
                                                : '—'}
                                        </span>
                                    </div>
                                    <div className="flex justify-between"><span>{report.revenueCenter.name}</span><span className="tabular-nums font-semibold">{report.paymentDetails.paidOrderCount}/{report.paymentDetails.orderCount} · Avg {usd(report.paymentDetails.avgTicket)}</span></div>
                                    <div className="flex justify-between"><span>Offline SAF / Pending</span><span className="tabular-nums">{report.paymentDetails.offlineSafCount} ({usd(report.paymentDetails.offlineSafTotal)}) · {report.paymentDetails.pendingWindowCount} open</span></div>
                                </div>

                                <div className="p-3 rounded-xl border border-slate-200 bg-white space-y-1">
                                    <div className="font-bold text-slate-900">{GAVILAN_POS_TIPS_ENABLED ? '5–8. TIPS · VOIDS · DISCOUNTS · CARDS' : '6–8. VOIDS · DISCOUNTS · CARDS'}</div>
                                    {GAVILAN_POS_TIPS_ENABLED && (
                                        <div className="flex justify-between"><span>5. Tips (Card / Cash)</span><span className="tabular-nums font-semibold">{usd(report.serverTipOuts.cardTips)} / {usd(report.serverTipOuts.declaredCashTips)}</span></div>
                                    )}
                                    <div className="flex justify-between"><span>6–7. Voids / Discounts</span><span className="tabular-nums">{report.totalVoid.voidCount} ({usd(report.totalVoid.estimatedVoidAmount)}) / -{usd(report.totalDiscounts.totalDiscountAmount)}</span></div>
                                    <div className="flex justify-between"><span>{GAVILAN_POS_TIPS_ENABLED ? '8. Card Sales + Tips / GC' : '8. Card Sales / GC'}</span><span className="tabular-nums font-semibold">{usd(GAVILAN_POS_TIPS_ENABLED ? report.creditCardBreakdown.cardTotalWithTips : report.paymentsBreakdown.card)} / {usd(report.creditCardBreakdown.giftCardSales)}</span></div>
                                </div>

                                <div className="p-3 rounded-xl border border-slate-200 bg-white space-y-1">
                                    <div className="font-bold text-slate-900">9. PAYMENTS_BREAKDOWN</div>
                                    <div className="flex justify-between"><span>Cash / Card</span><span className="tabular-nums font-semibold">{usd(report.paymentsBreakdown.cash)} / {usd(report.paymentsBreakdown.card)}</span></div>
                                    <div className="flex justify-between"><span>EBT Food / Gift Card</span><span className="tabular-nums font-semibold">{usd(report.paymentsBreakdown.ebtFood)} / {usd(report.paymentsBreakdown.giftCard)}</span></div>
                                    <div className="flex justify-between font-bold text-slate-900 border-t border-slate-100 pt-1"><span>TOTAL COLLECTED</span><span className="tabular-nums">{usd(report.paymentsBreakdown.total)}</span></div>
                                </div>

                                <div className="p-3 rounded-xl border border-slate-200 bg-white space-y-1">
                                    <div className="font-bold text-slate-900">10–12. PAYOUTS · DEPOSIT · CHANNELS</div>
                                    <div className="flex justify-between"><span>Safe Drops / Paid Outs</span><span className="tabular-nums">-{usd(report.payoutBreakdown.safeDrops)} / -{usd(report.payoutBreakdown.paidOuts)}</span></div>
                                    <div className="flex justify-between"><span>Expected Deposit</span><span className="tabular-nums font-bold">{usd(report.depositSummary.expectedDeposit)}</span></div>
                                    <div className="flex justify-between"><span>For Here / To Go / DT</span><span className="tabular-nums">{usd(report.delivery.forHere)} / {usd(report.delivery.toGo)} / {usd(report.delivery.driveThru)}</span></div>
                                </div>

                                <div className="p-3 rounded-xl border border-emerald-200 bg-emerald-50/50 space-y-1">
                                    <div className="font-bold text-emerald-900 flex items-center gap-1.5"><ShieldCheck size={13} /> 13–16. TOAST-OFF SECTIONS (ALL ON)</div>
                                    <div className="flex justify-between"><span>13. TOTAL_REMOVAL</span><span className="tabular-nums font-semibold">{report.totalRemoval.removedItemsCount} ({usd(report.totalRemoval.removedItemsEstimatedUsd)})</span></div>
                                    <div className="flex justify-between"><span>14. LABOR</span><span className="tabular-nums font-semibold">{report.labor.totalLaborHours.toFixed(1)}h ({report.labor.laborPctOfNetSales.toFixed(1)}%)</span></div>
                                    <div className="flex justify-between"><span>15. CASH_OVER_SHORT</span><span className="tabular-nums font-bold">{report.cashOverShort.variance > 0 ? '+' : ''}{usd(report.cashOverShort.variance)} ({report.cashOverShort.status})</span></div>
                                    <div className="flex justify-between"><span>16. EMPLOYEE_SIGNATURE</span><span className="font-bold">{hasSigned ? 'SIGNED' : 'PENDING'}</span></div>
                                </div>
                            </div>

                            {/* All 16 Section Badges */}
                            <div className="flex flex-wrap gap-1.5">
                                {report.enabledSections.map((sec, idx) => (
                                    <span key={sec} className="px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200 text-[10px] font-semibold text-slate-700">
                                        {idx + 1}. {sec}
                                    </span>
                                ))}
                            </div>

                            {/* Manager Signature Pad */}
                            <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-2.5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center gap-2">
                                        <PenTool size={15} className="text-red-600" />
                                        <span className="text-xs font-bold text-slate-900">16. {tz('manager_signature_title')}</span>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <input
                                            type="text"
                                            value={managerName}
                                            onChange={e => setManagerName(e.target.value)}
                                            placeholder={tz('manager_name_placeholder')}
                                            className="h-8 px-2.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                                        />
                                        <button
                                            type="button"
                                            onClick={clearSignature}
                                            className="h-8 px-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-700 cursor-pointer"
                                        >
                                            {tz('clear_signature')}
                                        </button>
                                    </div>
                                </div>
                                <canvas
                                    ref={canvasRef}
                                    width={680}
                                    height={110}
                                    onPointerDown={startDraw}
                                    onPointerMove={moveDraw}
                                    onPointerUp={endDraw}
                                    onPointerLeave={endDraw}
                                    className="w-full h-28 bg-white rounded-xl border border-dashed border-slate-300 touch-none cursor-crosshair"
                                />
                            </div>
                        </div>
                    )}
                </div>

                {/* Footer Controls */}
                <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
                    <button
                        type="button"
                        disabled={step === 1}
                        onClick={() => setStep(prev => (prev > 1 ? ((prev - 1) as 1 | 2 | 3 | 4) : 1))}
                        className="h-10 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                    >
                        <ArrowLeft size={14} /> {tz('prev_step')}
                    </button>

                    <div className="flex items-center gap-2">
                        {step < 4 ? (
                            <button
                                type="button"
                                disabled={step === 3 && !blindCountLocked}
                                onClick={() => setStep(prev => (prev < 4 ? ((prev + 1) as 1 | 2 | 3 | 4) : 4))}
                                className="h-10 px-5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                            >
                                {tz('next_step')} <ArrowRight size={14} />
                            </button>
                        ) : (
                            <>
                                <button
                                    type="button"
                                    disabled={printing}
                                    onClick={() => void handlePrintZReport()}
                                    className="h-10 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                                >
                                    <Printer size={14} /> {printing ? tz('printing') : tz('print_escpos_btn')}
                                </button>
                                <button
                                    type="button"
                                    disabled={saving || !hasSigned}
                                    onClick={() => void handleSaveCloseout()}
                                    className="h-10 px-5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                                >
                                    <CheckCircle2 size={14} /> {saving ? tz('saving') : tz('save_closeout_btn')}
                                </button>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    )
}
