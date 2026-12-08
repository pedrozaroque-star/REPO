/**
 * @module app/gavilan-pos/reports/page
 * @description Centro Ejecutivo de Reportes y Salida de Toast ("Toast Killer Reports Hub") para Gavilan POS.
 *              Ofrece paridad total y superioridad frente a ToastWeb Reports:
 *              1) Resumen de Ventas en Vivo: las 11 tarjetas exactas de ToastWeb + histograma horario 24h (`6 AM – 5 AM` PT).
 *              2) Auditoría de Efectivo y Pérdidas: `No Sale` con PIN, `Voids`, `Removed Items`, `Discounts`, `Offline SAF ($75)` y Reporte Z 16/16.
 *              3) Panel Ejecutivo de Salida de Toast (`15/15` sucursales, `$9,571.50/mes`, `100` dispositivos, `#4 Azusa 6 Dic`, `#10 La Puente 3 Ene`).
 *
 * @businessRules
 * - Diseño 100% Clean Light Mode SM TEG (`ui-design-native-teg.md`), cero emojis, `lucide-react`, 100% bilingüe ES/EN.
 * - Día laboral `06:00 AM – 05:59 AM` (`America/Los_Angeles`); turno PM inicia `05:00 PM`.
 * - Marca estricta `Tacos Gavilan`, moneda `USD`.
 * - Protección de servidores: sin polling agresivo, `AbortController` en fetch, cero `SELECT *`.
 *
 * @dataFlow
 * - `GET /api/gavilan-pos/overview` -> órdenes, eventos de efectivo y ponchadas en vivo -> `computeToastParitySalesSummary()`.
 * - Abre `ZReportModal` para cierre ciego 4 pasos e impresión térmica ESC/POS 16 secciones.
 */

'use client'

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
    BarChart3, ShieldAlert, TrendingDown, Monitor, Tv, Smartphone, Terminal,
    ClipboardCheck, RefreshCw, AlertTriangle, CheckCircle2, Clock, CreditCard,
    Banknote, Landmark, Award, ArrowUpRight, Layers, Lock,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import { formatStoreDisplayName } from '@/lib/store-display'
import ZReportModal from '@/components/gavilan-pos/ZReportModal'
import SurpriseLoader from '@/components/SurpriseLoader'
import {
    GAVILAN_POS_TIPS_ENABLED,
    computeToastParitySalesSummary,
    TOAST_FLEET_15_STORES,
    TOAST_EXIT_SUMMARY,
    DEFAULT_OFFLINE_SAF_LIMIT_USD,
} from '@/lib/gavilan-pos/pos-engine'
import { DEFAULT_TERMINAL_CONFIG } from '@/lib/gavilan-pos/escpos-builder'

const usd = (n: number) => `$${(Number.isFinite(n) ? n : 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

function getAuthHeaders(withJson = false): Record<string, string> {
    const headers: Record<string, string> = {}
    if (withJson) headers['Content-Type'] = 'application/json'
    if (typeof window !== 'undefined') {
        try {
            const tok = window.localStorage.getItem('teg_token')
            if (tok && tok !== 'null' && tok !== 'undefined') headers.Authorization = `Bearer ${tok}`
        } catch { /* ignore */ }
    }
    return headers
}

export default function GavilanPosReportsPage() {
    const { language, t } = useLanguage()
    const isEs = language === 'es'
    const tr = (k: string, o?: Record<string, unknown>) => t(`gavilan_pos.reports.${k}`, o)

    const [activeTab, setActiveTab] = useState<'SALES' | 'AUDIT' | 'EXIT'>('SALES')
    const [selectedStore, setSelectedStore] = useState<number>(14)
    const [loading, setLoading] = useState(true)
    const [errorMsg, setErrorMsg] = useState('')
    const [businessDate, setBusinessDate] = useState<string>(() => getCaliforniaBusinessDate())
    const [orders, setOrders] = useState<any[]>([])
    const [cashEvents, setCashEvents] = useState<any[]>([])
    const [timeclockEntries, setTimeclockEntries] = useState<any[]>([])
    const [zReportOpen, setZReportOpen] = useState(false)

    const fetchLiveOverview = useCallback(async (signal?: AbortSignal) => {
        setLoading(true)
        setErrorMsg('')
        try {
            const qs = new URLSearchParams({
                store: String(selectedStore),
                businessDate,
            })
            const res = await fetch(`/api/gavilan-pos/overview?${qs.toString()}`, {
                credentials: 'include',
                headers: getAuthHeaders(false),
                signal: signal || AbortSignal.timeout(15_000),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) {
                throw new Error(data?.error || `HTTP ${res.status}`)
            }
            setOrders(Array.isArray(data.orders) ? data.orders : [])
            setCashEvents(Array.isArray(data.cashEvents) ? data.cashEvents : [])
            setTimeclockEntries(Array.isArray(data.timeclockEntries) ? data.timeclockEntries : [])
        } catch (err: any) {
            if (err?.name !== 'AbortError') {
                setErrorMsg(err?.message || t('gavilan_pos.reports.load_error'))
            }
        } finally {
            setLoading(false)
        }
    }, [selectedStore, businessDate, t])

    useEffect(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        const ctrl = new AbortController()
        const timeoutId = typeof window !== 'undefined' ? window.setTimeout(() => ctrl.abort(), 15_000) : null
        void fetchLiveOverview(ctrl.signal).finally(() => {
            if (timeoutId !== null && typeof window !== 'undefined') window.clearTimeout(timeoutId)
        })
        return () => {
            if (timeoutId !== null && typeof window !== 'undefined') window.clearTimeout(timeoutId)
            ctrl.abort()
        }
    }, [fetchLiveOverview])

    const activeStoreMeta = useMemo(
        () => TOAST_FLEET_15_STORES.find(s => s.storeNumber === selectedStore) || TOAST_FLEET_15_STORES[0],
        [selectedStore]
    )

    const summary = useMemo(() => {
        return computeToastParitySalesSummary({
            orders,
            cashEvents,
            timeclockEntries,
            storeNumber: selectedStore,
            storeName: activeStoreMeta.name,
            businessDate,
        })
    }, [orders, cashEvents, timeclockEntries, selectedStore, activeStoreMeta.name, businessDate])

    const maxHourlySales = useMemo(
        () => Math.max(1, ...summary.hourly24.map(h => h.netSales)),
        [summary.hourly24]
    )

    const z = summary.zReport

    const handleSaveCloseout = async (params: { expectedCash: number; countedCash: number; closedBy: string }) => {
        try {
            const res = await fetch('/api/gavilan-pos/overview', {
                method: 'POST',
                credentials: 'include',
                headers: getAuthHeaders(true),
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify({
                    action: 'CREATE_CLOSEOUT',
                    storeNumber: selectedStore,
                    businessDate,
                    expectedCash: params.expectedCash,
                    countedCash: params.countedCash,
                    closedBy: params.closedBy,
                    createdOffline: false,
                }),
            })
            const data = await res.json().catch(() => ({}))
            return { ok: Boolean(res.ok && data?.ok), error: data?.error }
        } catch (err: any) {
            return { ok: false, error: err?.message }
        }
    }

    return (
        <div className="min-h-screen bg-slate-50 text-slate-900 pb-12">
            <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-5">
                {/* Clean Light Mode SM TEG Header */}
                <header className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200">
                    <div className="flex items-center gap-3">
                        <div className="bg-red-50 text-red-600 border border-red-200 rounded-xl p-2.5">
                            <BarChart3 size={22} />
                        </div>
                        <div>
                            <h1 className="text-xl md:text-2xl font-bold text-slate-900">
                                {tr('page_title')}
                            </h1>
                            <p className="text-sm text-slate-500">
                                {tr('page_subtitle')} · {businessDate} (6:00 AM – 5:59 AM PT)
                            </p>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            onClick={() => void fetchLiveOverview()}
                            disabled={loading}
                            className="h-10 px-3.5 rounded-xl bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                        >
                            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
                            <span>{tr('refresh_btn')}</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setZReportOpen(true)}
                            className="h-10 px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                        >
                            <ClipboardCheck size={15} />
                            <span>{tr('open_zreport_btn')}</span>
                        </button>
                    </div>
                </header>

                {/* Direct Launch Strip to All Gavilan POS Surfaces */}
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                    {[
                        { href: `/gavilan-pos/terminal?store=${selectedStore}`, label: tr('launch_terminal'), sub: isEs ? 'Caja POS Pro' : 'Cashier POS Pro', icon: <Terminal size={16} className="text-red-600" /> },
                        { href: `/gavilan-pos/kds?store=${selectedStore}`, label: tr('launch_kds'), sub: isEs ? 'Cocina & DT 2-KDS' : 'Kitchen & DT 2-KDS', icon: <Tv size={16} className="text-red-600" /> },
                        { href: `/gavilan-pos/cfd?store=${selectedStore}`, label: tr('launch_cfd'), sub: isEs ? 'Pantalla Cliente' : 'Customer Display', icon: <Monitor size={16} className="text-red-600" /> },
                        { href: `/gavilan-pos/kiosk?store=${selectedStore}`, label: tr('launch_kiosk'), sub: isEs ? 'Auto-Servicio ($0 SaaS)' : 'Self-Ordering ($0 SaaS)', icon: <Smartphone size={16} className="text-red-600" /> },
                        { href: '/gavilan-pos', label: tr('launch_hub'), sub: isEs ? 'Menú & Config POS' : 'Menu & POS Hub', icon: <Layers size={16} className="text-red-600" /> },
                    ].map(link => (
                        <Link
                            key={link.href}
                            href={link.href}
                            className="p-3 rounded-2xl bg-white border border-slate-200 hover:border-red-300 hover:bg-red-50/30 transition flex items-center justify-between gap-2 shadow-2xs"
                        >
                            <div className="flex items-center gap-2.5 min-w-0">
                                <span className="p-2 rounded-xl bg-slate-50 border border-slate-200 shrink-0">{link.icon}</span>
                                <div className="min-w-0">
                                    <div className="text-xs font-bold text-slate-900 truncate">{link.label}</div>
                                    <div className="text-[11px] text-slate-500 truncate">{link.sub}</div>
                                </div>
                            </div>
                            <ArrowUpRight size={14} className="text-slate-400 shrink-0" />
                        </Link>
                    ))}
                </div>

                {/* White Filter & Tab Bar (SM TEG Native) */}
                <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                        {([
                            { id: 'SALES', label: tr('tab_sales'), icon: <BarChart3 size={14} /> },
                            { id: 'AUDIT', label: tr('tab_audit'), icon: <ShieldAlert size={14} /> },
                            { id: 'EXIT', label: tr('tab_exit'), icon: <TrendingDown size={14} /> },
                        ] as const).map(tb => (
                            <button
                                key={tb.id}
                                type="button"
                                onClick={() => setActiveTab(tb.id)}
                                className={`h-10 px-4 rounded-xl border text-xs font-bold flex items-center gap-1.5 cursor-pointer transition ${
                                    activeTab === tb.id
                                        ? 'bg-red-600 text-white border-red-600'
                                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                                }`}
                            >
                                {tb.icon}
                                <span>{tb.label}</span>
                            </button>
                        ))}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        <label className="text-xs font-semibold text-slate-600">{isEs ? 'Fecha:' : 'Date:'}</label>
                        <input
                            type="date"
                            value={businessDate}
                            onChange={e => {
                                if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) {
                                    setBusinessDate(e.target.value)
                                }
                            }}
                            className="h-10 px-3 rounded-xl bg-white border border-slate-300 text-xs font-semibold text-slate-900"
                        />
                        <label className="text-xs font-semibold text-slate-600">{tr('store_filter_label')}:</label>
                        <select
                            value={selectedStore}
                            onChange={e => setSelectedStore(Number(e.target.value))}
                            className="h-10 px-3 rounded-xl bg-white border border-slate-300 text-xs font-semibold text-slate-900"
                        >
                            {TOAST_FLEET_15_STORES.slice().sort((a, b) => a.storeNumber - b.storeNumber).map(st => (
                                <option key={st.storeNumber} value={st.storeNumber}>
                                    #{st.storeNumber} {formatStoreDisplayName(st.name)}
                                </option>
                            ))}
                        </select>
                    </div>
                </div>

                {errorMsg && (
                    <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-900 flex items-center gap-2">
                        <AlertTriangle size={15} /> {errorMsg}
                    </div>
                )}

                {/* =================================================================
                    TAB 1: REAL-TIME SALES SUMMARY (11 TOASTWEB CARDS + 24H 6AM-5AM)
                   ================================================================= */}
                <div className="relative min-h-[320px] rounded-2xl">
                    {loading && activeTab !== 'EXIT' && (
                        <SurpriseLoader
                            overlay
                            size="md"
                            message={isEs ? 'Cargando reportes en vivo...' : 'Loading live reports...'}
                        />
                    )}
                {activeTab === 'SALES' && (
                    <div className="space-y-5">
                        {/* 24-Hour Business Day Breakdown Chart (6 AM -> 5 AM PT) */}
                        <section className="bg-white rounded-2xl border border-slate-200 border-l-4 border-l-red-600 p-5 shadow-2xs space-y-4">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                    <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                                        <Clock size={16} className="text-red-600" />
                                        {tr('hourly_chart_title')}
                                    </h2>
                                    <p className="text-xs text-slate-500">{tr('hourly_chart_sub')}</p>
                                </div>
                                <div className="flex items-center gap-3 text-[11px] font-semibold">
                                    <span className="flex items-center gap-1 text-slate-700"><span className="h-2.5 w-2.5 rounded-sm bg-red-600" /> AM (6AM–4PM)</span>
                                    <span className="flex items-center gap-1 text-slate-700"><span className="h-2.5 w-2.5 rounded-sm bg-amber-500" /> PM (5PM–11PM)</span>
                                    <span className="flex items-center gap-1 text-slate-700"><span className="h-2.5 w-2.5 rounded-sm bg-slate-500" /> {isEs ? 'Madrugada' : 'Late Night'} (12AM–5AM)</span>
                                </div>
                            </div>

                            <div className="grid grid-cols-12 sm:grid-cols-[repeat(24,minmax(0,1fr))] gap-1 items-end h-40 pt-4 border-b border-slate-200 pb-2">
                                {summary.hourly24.map(slot => {
                                    const pct = Math.max(4, Math.round((slot.netSales / maxHourlySales) * 100))
                                    const barCls = slot.slotIndex < 11 ? 'bg-red-600' : slot.slotIndex < 18 ? 'bg-amber-500' : 'bg-slate-500'
                                    return (
                                        <div key={slot.label} className="flex flex-col items-center justify-end h-full group" title={`${slot.label}: ${usd(slot.netSales)} (${slot.orders} ord)`}>
                                            <div className="w-full flex items-end justify-center h-28">
                                                <div
                                                    style={{ height: `${slot.netSales > 0 ? pct : 3}%` }}
                                                    className={`w-full max-w-[18px] rounded-t-md transition-all ${slot.netSales > 0 ? barCls : 'bg-slate-200'}`}
                                                />
                                            </div>
                                            <span className="text-[9px] font-semibold text-slate-500 mt-1 whitespace-nowrap">
                                                {slot.label.replace(' ', '')}
                                            </span>
                                        </div>
                                    )
                                })}
                            </div>
                        </section>

                        {/* All 11 Live ToastWeb Summary Cards */}
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
                            {/* 1. Revenue Summary */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2 shadow-2xs">
                                <div className="font-bold text-slate-900">1. {tr('card_revenue')}</div>
                                <div className="flex justify-between"><span>Net Sales</span><span className="font-semibold tabular-nums">{usd(z.salesTax.netSales)}</span></div>
                                <div className="flex justify-between"><span>Sales Tax ({z.salesTax.taxRatePct.toFixed(2)}%)</span><span className="font-semibold tabular-nums">{usd(z.salesTax.taxCollected)}</span></div>
                                <div className="flex justify-between"><span>Tips</span><span className="font-semibold tabular-nums">{usd(z.serverTipOuts.totalTips)}</span></div>
                                <div className="flex justify-between pt-1.5 border-t border-slate-200 text-sm font-extrabold text-red-600"><span>Total Amount</span><span className="tabular-nums">{usd(z.paymentDetails.totalCollected)}</span></div>
                            </div>

                            {/* 2. Net Sales Summary */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2 shadow-2xs">
                                <div className="font-bold text-slate-900">2. {tr('card_net_sales')}</div>
                                <div className="flex justify-between"><span>Gross Sales</span><span className="font-semibold tabular-nums">{usd(z.salesTax.grossSales)}</span></div>
                                <div className="flex justify-between text-emerald-700"><span>Sales Discounts</span><span className="font-semibold tabular-nums">-{usd(z.totalDiscounts.totalDiscountAmount)}</span></div>
                                <div className="flex justify-between text-rose-700"><span>Voids / Refunds</span><span className="font-semibold tabular-nums">{z.totalVoid.voidCount}V / {z.totalVoid.refundCount}R ({usd(z.totalVoid.estimatedVoidAmount)})</span></div>
                                <div className="flex justify-between pt-1.5 border-t border-slate-200 text-sm font-extrabold text-slate-900"><span>Net Sales</span><span className="tabular-nums">{usd(z.salesTax.netSales)}</span></div>
                            </div>

                            {/* 3. Tip Summary (hidden while GAVILAN_POS_TIPS_ENABLED=false) */}
                            {GAVILAN_POS_TIPS_ENABLED && (
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2 shadow-2xs">
                                <div className="font-bold text-slate-900">3. {tr('card_tips')}</div>
                                <div className="flex justify-between"><span>Card Tips Collected</span><span className="font-semibold tabular-nums">{usd(z.serverTipOuts.cardTips)}</span></div>
                                <div className="flex justify-between"><span>Declared Cash Tips</span><span className="font-semibold tabular-nums">{usd(z.serverTipOuts.declaredCashTips)}</span></div>
                                <div className="flex justify-between pt-1.5 border-t border-slate-200 text-sm font-extrabold text-slate-900"><span>Total Tips</span><span className="tabular-nums">{usd(z.serverTipOuts.totalTips)}</span></div>
                            </div>
                            )}

                            {/* 4. Unpaid Orders Summary */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2 shadow-2xs">
                                <div className="font-bold text-slate-900">4. {tr('card_unpaid')}</div>
                                <div className="flex justify-between"><span>Pending Window / Open Checks</span><span className="font-semibold tabular-nums">{z.paymentDetails.pendingWindowCount}</span></div>
                                <div className="flex justify-between"><span>Unpaid Amount</span><span className="font-bold tabular-nums text-amber-700">{usd(z.paymentDetails.pendingWindowTotal)}</span></div>
                                <div className="flex justify-between text-slate-500"><span>Average Ticket</span><span className="tabular-nums font-semibold">{usd(z.paymentDetails.avgTicket)}</span></div>
                            </div>

                            {/* 5. Sales Category Summary */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-1.5 shadow-2xs">
                                <div className="font-bold text-slate-900">5. {tr('card_categories')}</div>
                                {z.salesCategories.length === 0 ? (
                                    <p className="text-slate-400 py-2">{tr('no_data_yet')}</p>
                                ) : (
                                    z.salesCategories.slice(0, 6).map(cat => (
                                        <div key={cat.category} className="flex justify-between">
                                            <span>{cat.category} ({cat.qty})</span>
                                            <span className="font-semibold tabular-nums">{usd(cat.amount)}</span>
                                        </div>
                                    ))
                                )}
                            </div>

                            {/* 6. Revenue Center & Loyalty Capture */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2 shadow-2xs">
                                <div className="font-bold text-slate-900">6. {tr('card_rev_center')}</div>
                                <div className="flex justify-between"><span>{z.revenueCenter.name}</span><span className="font-semibold tabular-nums">{z.revenueCenter.orderCount} ord</span></div>
                                <div className="flex justify-between text-emerald-700 font-semibold pt-1.5 border-t border-slate-200">
                                    <span className="flex items-center gap-1"><Award size={13} /> Gavilan Rewards Capture</span>
                                    <span className="tabular-nums">{summary.loyaltyCapture.ordersWithPhone} ({summary.loyaltyCapture.captureRatePct.toFixed(1)}%)</span>
                                </div>
                            </div>

                            {/* 7. Dining Option Summary */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-1.5 shadow-2xs">
                                <div className="font-bold text-slate-900">7. {tr('card_dining')}</div>
                                <div className="flex justify-between"><span>For Here</span><span className="font-semibold tabular-nums">{usd(z.delivery.forHere)}</span></div>
                                <div className="flex justify-between"><span>To Go</span><span className="font-semibold tabular-nums">{usd(z.delivery.toGo)}</span></div>
                                <div className="flex justify-between"><span>Drive-Thru</span><span className="font-semibold tabular-nums">{usd(z.delivery.driveThru)}</span></div>
                                <div className="flex justify-between"><span>Delivery 3PD</span><span className="font-semibold tabular-nums">{usd(z.delivery.delivery3pd)}</span></div>
                            </div>

                            {/* 8. Service / Daypart Summary */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-1.5 shadow-2xs">
                                <div className="font-bold text-slate-900">8. {tr('card_dayparts')}</div>
                                <div className="flex justify-between"><span>AM Shift (6 AM – 4:59 PM)</span><span className="font-semibold tabular-nums">{summary.dayparts.amShift.orders} · {usd(summary.dayparts.amShift.netSales)}</span></div>
                                <div className="flex justify-between"><span>PM Shift (5 PM – 11:59 PM)</span><span className="font-semibold tabular-nums">{summary.dayparts.pmShift.orders} · {usd(summary.dayparts.pmShift.netSales)}</span></div>
                                <div className="flex justify-between"><span>Late Night (12 AM – 5:59 AM)</span><span className="font-semibold tabular-nums">{summary.dayparts.lateNight.orders} · {usd(summary.dayparts.lateNight.netSales)}</span></div>
                            </div>

                            {/* 9. Tax Summary */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-1.5 shadow-2xs">
                                <div className="font-bold text-slate-900">9. {tr('card_tax')}</div>
                                <div className="flex justify-between"><span>CDTFA Rate (#{selectedStore})</span><span className="font-bold tabular-nums">{z.salesTax.taxRatePct.toFixed(2)}%</span></div>
                                <div className="flex justify-between"><span>Taxable Sales</span><span className="tabular-nums">{usd(z.salesTax.taxableSales)}</span></div>
                                <div className="flex justify-between text-teal-700 font-semibold"><span>Non-Taxable (EBT CalFresh)</span><span className="tabular-nums">{usd(z.salesTax.nonTaxableEbtSales)}</span></div>
                                <div className="flex justify-between pt-1 border-t border-slate-200 font-bold"><span>Tax Collected</span><span className="tabular-nums">{usd(z.salesTax.taxCollected)}</span></div>
                            </div>

                            {/* 10. Cash Summary & Activity */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-1.5 shadow-2xs">
                                <div className="font-bold text-slate-900 flex items-center gap-1.5"><Banknote size={14} className="text-emerald-600" /> 10. {tr('card_cash')}</div>
                                <div className="flex justify-between"><span>Starting Bank / Paid In</span><span className="tabular-nums">{usd(z.depositSummary.startingBank)} / {usd(z.payoutBreakdown.paidIns)}</span></div>
                                <div className="flex justify-between"><span>Safe Drops / Paid Outs</span><span className="tabular-nums">-{usd(z.payoutBreakdown.safeDrops)} / -{usd(z.payoutBreakdown.paidOuts)}</span></div>
                                <div className="flex justify-between"><span>Expected Closeout Cash</span><span className="font-bold tabular-nums">{usd(z.depositSummary.expectedCloseoutCash)}</span></div>
                                <div className="flex justify-between pt-1 border-t border-slate-200 font-bold text-emerald-700"><span>Expected Deposit</span><span className="tabular-nums">{usd(z.depositSummary.expectedDeposit)}</span></div>
                            </div>

                            {/* 11. Payments Summary */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-1.5 shadow-2xs md:col-span-2">
                                <div className="font-bold text-slate-900 flex items-center gap-1.5"><CreditCard size={14} className="text-red-600" /> 11. {tr('card_payments')}</div>
                                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1">
                                    <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200"><div className="text-[10.5px] text-slate-500">Credit / Debit</div><div className="text-sm font-bold tabular-nums">{usd(z.paymentsBreakdown.card)}</div></div>
                                    <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200"><div className="text-[10.5px] text-slate-500">Cash</div><div className="text-sm font-bold tabular-nums">{usd(z.paymentsBreakdown.cash)}</div></div>
                                    <div className="p-2.5 rounded-xl bg-teal-50/60 border border-teal-200"><div className="text-[10.5px] text-teal-700">EBT CalFresh (0% Tax)</div><div className="text-sm font-bold tabular-nums">{usd(z.paymentsBreakdown.ebtFood)}</div></div>
                                    <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200"><div className="text-[10.5px] text-slate-500">Gift Card (8627)</div><div className="text-sm font-bold tabular-nums">{usd(z.paymentsBreakdown.giftCard)}</div></div>
                                    <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200"><div className="text-[10.5px] text-slate-500">Delivery 3PD</div><div className="text-sm font-bold tabular-nums">{usd(z.paymentsBreakdown.delivery3pd)}</div></div>
                                    <div className="p-2.5 rounded-xl bg-red-50 border border-red-200"><div className="text-[10.5px] text-red-700 font-bold">TOTAL USD</div><div className="text-sm font-extrabold tabular-nums text-red-700">{usd(z.paymentsBreakdown.total)}</div></div>
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {/* =================================================================
                    TAB 2: CASH & LOSS AUDIT (FIXING ALL TOAST LIVE FRAUD LOOPHOLES)
                   ================================================================= */}
                {activeTab === 'AUDIT' && (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                        <div className="bg-white rounded-2xl border border-slate-200 border-l-4 border-l-red-600 p-5 space-y-2 shadow-2xs">
                            <div className="flex items-center justify-between">
                                <span className="text-xs font-bold text-slate-900">NO SALE (PIN Audit)</span>
                                <Lock size={15} className="text-red-600" />
                            </div>
                            <div className="text-2xl font-extrabold text-slate-900 tabular-nums">{z.payoutBreakdown.noSaleCount}</div>
                            <p className="text-xs text-slate-500">{tr('audit_nosale_desc')}</p>
                        </div>

                        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-2 shadow-2xs">
                            <div className="text-xs font-bold text-slate-900">VOIDS & REFUNDS (6 Motivos)</div>
                            <div className="text-2xl font-extrabold text-slate-900 tabular-nums">
                                {z.totalVoid.voidCount} <span className="text-sm font-semibold text-rose-600">({usd(z.totalVoid.estimatedVoidAmount)})</span>
                            </div>
                            <p className="text-xs text-slate-500">Waste: {z.totalVoid.wasteCount} · Refunds: {z.totalVoid.refundCount}</p>
                        </div>

                        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-2 shadow-2xs">
                            <div className="text-xs font-bold text-slate-900">REMOVED ITEMS (Z-Sec 13 ON)</div>
                            <div className="text-2xl font-extrabold text-slate-900 tabular-nums">
                                {z.totalRemoval.removedItemsCount} <span className="text-sm font-semibold text-amber-700">({usd(z.totalRemoval.removedItemsEstimatedUsd)})</span>
                            </div>
                            <p className="text-xs text-slate-500">{tr('audit_removed_desc')}</p>
                        </div>

                        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-2 shadow-2xs">
                            <div className="text-xs font-bold text-slate-900">DISCOUNTS (Gift Card Guard ON)</div>
                            <div className="text-2xl font-extrabold text-slate-900 tabular-nums">{usd(z.totalDiscounts.totalDiscountAmount)}</div>
                            <p className="text-xs text-emerald-700 font-semibold flex items-center gap-1">
                                <CheckCircle2 size={13} /> discountGiftCards = FALSE (Blindado)
                            </p>
                        </div>

                        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-2 shadow-2xs">
                            <div className="text-xs font-bold text-slate-900">OFFLINE SAF CAP (${DEFAULT_OFFLINE_SAF_LIMIT_USD}.00)</div>
                            <div className="text-2xl font-extrabold text-slate-900 tabular-nums">
                                {z.paymentDetails.offlineSafCount} <span className="text-sm font-semibold text-slate-600">({usd(z.paymentDetails.offlineSafTotal)})</span>
                            </div>
                            <p className="text-xs text-slate-500">{tr('audit_saf_desc')}</p>
                        </div>

                        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3 shadow-2xs">
                            <div className="text-xs font-bold text-slate-900">16-SECTION Z-REPORT</div>
                            <p className="text-xs text-slate-500">{tr('audit_zreport_desc')}</p>
                            <button
                                type="button"
                                onClick={() => setZReportOpen(true)}
                                className="w-full h-10 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                            >
                                <ClipboardCheck size={14} /> {tr('open_zreport_btn')}
                            </button>
                        </div>
                    </div>
                )}

                {/* =================================================================
                    TAB 3: TOAST EXIT & SAVINGS COMMAND PANEL (15/15 STORES VERIFIED)
                   ================================================================= */}
                {activeTab === 'EXIT' && (
                    <div className="space-y-5">
                        {/* Urgent Contract Countdown Banner */}
                        <div className="p-4 rounded-2xl bg-amber-50 border border-amber-300 flex flex-wrap items-center justify-between gap-3">
                            <div className="flex items-start gap-2.5">
                                <AlertTriangle size={20} className="text-red-600 shrink-0 mt-0.5" />
                                <div>
                                    <div className="text-sm font-bold text-slate-900">{tr('exit_urgent_title')}</div>
                                    <p className="text-xs text-amber-950 mt-0.5">{tr('exit_urgent_desc')}</p>
                                </div>
                            </div>
                            <span className="px-3 py-1 rounded-full bg-red-600 text-white text-xs font-bold shrink-0">
                                Toast Capital Loan: $0.00
                            </span>
                        </div>

                        {/* Executive Financial KPIs */}
                        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                            <div className="bg-white rounded-2xl border border-slate-200 border-l-4 border-l-red-600 p-4 shadow-2xs">
                                <div className="text-xs font-semibold text-slate-500">{tr('exit_kpi_saas')}</div>
                                <div className="text-2xl font-extrabold text-red-600 tabular-nums mt-1">{usd(TOAST_EXIT_SUMMARY.monthlySaaSUsd)}/mo</div>
                                <div className="text-xs text-slate-600 tabular-nums">{usd(TOAST_EXIT_SUMMARY.annualSaaSUsd)}/yr (15/15)</div>
                            </div>
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
                                <div className="text-xs font-semibold text-slate-500">{tr('exit_kpi_fleet')}</div>
                                <div className="text-2xl font-extrabold text-slate-900 tabular-nums mt-1">{TOAST_EXIT_SUMMARY.totalDevices}</div>
                                <div className="text-xs text-slate-600">68 POS · 22 KDS · 6 Kiosk · 4 HH</div>
                            </div>
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
                                <div className="text-xs font-semibold text-slate-500">{tr('exit_kpi_kiosk')}</div>
                                <div className="text-2xl font-extrabold text-emerald-700 tabular-nums mt-1">{usd(TOAST_EXIT_SUMMARY.kioskMonthlySaaSUsd)}/mo</div>
                                <div className="text-xs text-slate-600">{usd(TOAST_EXIT_SUMMARY.kioskAnnualSaaSUsd)}/yr (#6 + #8)</div>
                            </div>
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
                                <div className="text-xs font-semibold text-slate-500">{tr('exit_kpi_card_rate')}</div>
                                <div className="text-2xl font-extrabold text-slate-900 tabular-nums mt-1">{TOAST_EXIT_SUMMARY.verifiedCardEffectiveRatePct}%</div>
                                <div className="text-xs text-slate-600 flex items-center gap-1"><Landmark size={11} /> 3PD Leaks: $2.63M/yr</div>
                            </div>
                        </div>

                        {/* 15/15 Store Fleet & Contract Table (Clean Light Mode SM TEG tfoot!) */}
                        <div className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden">
                            <div className="overflow-x-auto">
                                <table className="w-full text-left border-collapse text-xs">
                                    <thead>
                                        <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase text-slate-600">
                                            <th className="px-3.5 py-3"># / {tr('col_store')}</th>
                                            <th className="px-3 py-3 text-right">{tr('col_invoice')}</th>
                                            <th className="px-3 py-3">{tr('col_renewal')}</th>
                                            <th className="px-3 py-3 text-center">POS / KDS / Kiosk / HH</th>
                                            <th className="px-3 py-3 text-center">EBT</th>
                                            <th className="px-3.5 py-3">{tr('col_notes')}</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {TOAST_FLEET_15_STORES.map(row => (
                                            <tr key={row.storeNumber} className="hover:bg-slate-50/70">
                                                <td className="px-3.5 py-2.5 font-bold text-slate-900 whitespace-nowrap">
                                                    #{row.storeNumber} {row.name}
                                                    {row.hasDriveThru && <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-900 text-[10px]">DT</span>}
                                                </td>
                                                <td className="px-3 py-2.5 text-right font-bold tabular-nums text-slate-900">{usd(row.monthlyInvoiceUsd)}</td>
                                                <td className="px-3 py-2.5 whitespace-nowrap">
                                                    <span className={`px-2 py-0.5 rounded-full text-[10.5px] font-bold border ${
                                                        row.urgency === 'CRITICAL'
                                                            ? 'bg-red-50 border-red-300 text-red-700'
                                                            : row.urgency === 'UPCOMING'
                                                                ? 'bg-amber-50 border-amber-300 text-amber-900'
                                                                : 'bg-slate-100 border-slate-200 text-slate-700'
                                                    }`}>
                                                        {row.contractRenewalIso}
                                                    </span>
                                                </td>
                                                <td className="px-3 py-2.5 text-center tabular-nums text-slate-700">
                                                    {row.posCount} / {row.kdsCount} / {row.kioskCount} / {row.handheldCount}
                                                </td>
                                                <td className="px-3 py-2.5 text-center">
                                                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${row.ebtEnabled ? 'bg-teal-50 text-teal-800 border border-teal-200' : 'bg-slate-100 text-slate-500'}`}>
                                                        {row.ebtEnabled ? 'LA RMP' : 'OFF'}
                                                    </span>
                                                </td>
                                                <td className="px-3.5 py-2.5 text-slate-600">{isEs ? row.notesEs : row.notesEn}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                    <tfoot>
                                        <tr className="bg-slate-100 text-slate-900 border-t-2 border-slate-300 font-bold">
                                            <td className="px-3.5 py-3">{isEs ? 'TOTAL (15/15 Tiendas)' : 'TOTAL (15/15 Stores)'}</td>
                                            <td className="px-3 py-3 text-right tabular-nums text-red-700">{usd(TOAST_EXIT_SUMMARY.monthlySaaSUsd)}/mo</td>
                                            <td className="px-3 py-3">{usd(TOAST_EXIT_SUMMARY.annualSaaSUsd)}/yr</td>
                                            <td className="px-3 py-3 text-center tabular-nums">68 / 22 / 6 / 4 = 100</td>
                                            <td className="px-3 py-3 text-center">13/15</td>
                                            <td className="px-3.5 py-3 text-emerald-800">{tr('reclaim_now_footer')}</td>
                                        </tr>
                                    </tfoot>
                                </table>
                            </div>
                        </div>
                    </div>
                )}
                </div>
            </div>

            {/* 16-Section Z-Report Modal */}
            <ZReportModal
                open={zReportOpen}
                onClose={() => setZReportOpen(false)}
                storeNumber={selectedStore}
                storeName={formatStoreDisplayName(activeStoreMeta.name)}
                businessDate={businessDate}
                orders={orders}
                cashEvents={cashEvents}
                timeclockEntries={timeclockEntries}
                terminalConfig={{ ...DEFAULT_TERMINAL_CONFIG, storeNumber: selectedStore }}
                authHeaders={getAuthHeaders(false)}
                onSaveCloseout={handleSaveCloseout}
            />
        </div>
    )
}
