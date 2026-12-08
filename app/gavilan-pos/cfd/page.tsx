/**
 * @module app/gavilan-pos/cfd/page
 * @description Pantalla Cliente Dedicada (Customer-Facing Display — CFD) de Gavilan POS en Modo Claro
 *              limpio SM TEG (`displayMode: LIGHT`). Reemplaza y supera al CFD de Toast activando:
 *              1) Early Loyalty Phone Check-In (en Toast estaba OFF -> solo 14 signups en 60 días!).
 *              2) Banda interactiva de Upsell (Horchata, Guacamole & Chips, Flan, Cheesecake — en Toast estaba OFF!).
 *              3) Propinas Pre-Impuesto Modo Dual exactas (`<$8` = `$2/$1.50/$1`, `>=$8` = `25%/20%/18%`, default `NO_TIP`).
 *              4) Firma táctil en pantalla desde `$100.00 USD` + elección de recibo (Imprimir / SMS / Email / Sin recibo).
 *
 * @businessRules
 * - Marca oficial estricta `Tacos Gavilan`, moneda `USD`, sin pasteles de cumpleaños (solo Flan y Cheesecake).
 * - Nombres públicos de sucursales LA (#5, #6, #7) SIEMPRE formateados vía `formatCustomerStoreName()`.
 * - Sincronización en tiempo real vía `BroadcastChannel('gavilan_pos_cfd_v1')` + `localStorage` + sondeo ligero
 *   con `document.visibilityState` y `AbortController` (cero carga a Supabase).
 *
 * @dataFlow
 * - Escucha `CfdSnapshot` desde `/gavilan-pos/terminal` y envía acciones (`CFD_LOYALTY_CHECKIN`,
 *   `CFD_TIP_SELECTED`, `CFD_SIGNATURE_CAPTURED`, `CFD_RECEIPT_CHOICE`, `CFD_UPSELL_ADDED`).
 */

'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
    Phone, CheckCircle2, Printer, Mail, MessageSquare, Ban, Plus,
    PenTool, Award, ShoppingBag, ShieldCheck, Globe, RotateCcw,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { formatCustomerStoreName, resolveCustomerStoreMeta } from '@/lib/customer-store-names'
import {
    CFD_CHANNEL_NAME,
    CFD_DEFAULT_UPSELLS,
    readCfdSnapshotFromStorage,
    requestCfdSync,
    sendCfdGuestMessage,
    subscribeCfdRealtime,
    type CfdReceiptChoice,
    type CfdRegisterMessage,
    type CfdSnapshot,
    type CfdUpsellItem,
} from '@/lib/gavilan-pos/cfd-sync'
import { GAVILAN_POS_TIPS_ENABLED, computeTipPresets, requiresCardSignatureOrAutoPrint } from '@/lib/gavilan-pos/pos-engine'

const usd = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`

function isCaliforniaDeadHoursCfd(): boolean {
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            hour12: false,
            hour: '2-digit',
            minute: '2-digit',
        }).formatToParts(new Date())
        const h = Number(parts.find(p => p.type === 'hour')?.value || 0)
        const m = Number(parts.find(p => p.type === 'minute')?.value || 0)
        const mins = h * 60 + m
        return mins >= 4 * 60 + 15 && mins <= 6 * 60 + 59
    } catch {
        return false
    }
}

export default function GavilanPosCfdPage() {
    const { language, setLanguage, t } = useLanguage()
    const isEs = language === 'es'
    const tc = (k: string, o?: Record<string, unknown>) => t(`gavilan_pos.cfd.${k}`, o)

    const [storeNumber, setStoreNumber] = useState<number>(14)
    const [terminalId, setTerminalId] = useState<string>('caja_1')
    const [paramsHydrated, setParamsHydrated] = useState(false)
    const [snapshot, setSnapshot] = useState<CfdSnapshot | null>(null)
    const [phoneDraft, setPhoneDraft] = useState('')
    const [checkedInPhone, setCheckedInPhone] = useState('')
    const [selectedTip, setSelectedTip] = useState<number>(0)
    const [signedOnPad, setSignedOnPad] = useState(false)
    const [receiptChoice, setReceiptChoice] = useState<CfdReceiptChoice | null>(null)
    const [receiptContact, setReceiptContact] = useState('')
    const [upsellAddedId, setUpsellAddedId] = useState<string | null>(null)
    const [realtimeConnected, setRealtimeConnected] = useState(false)

    const canvasRef = useRef<HTMLCanvasElement | null>(null)
    const drawingRef = useRef(false)

    // Hydrate URL params (`?station=` OR `?terminal=`) + initial storage snapshot
    useEffect(() => {
        const params = new URLSearchParams(window.location.search)
        const qStore = Number(params.get('store') || params.get('storeNumber') || 14)
        const rawTerm = params.get('station') || params.get('terminal') || 'caja_1'
        const qTerm = rawTerm.trim().replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase() || 'caja_1'
        const resolvedStore = Number.isInteger(qStore) && qStore >= 1 && qStore <= 30 ? qStore : 14
        setStoreNumber(resolvedStore)
        setTerminalId(qTerm)
        setParamsHydrated(true)
        const initial = readCfdSnapshotFromStorage(resolvedStore, qTerm)
        if (initial) {
            setSnapshot(initial)
            setSelectedTip(initial.tipAmount || 0)
            if (initial.loyaltyPhone) setCheckedInPhone(initial.loyaltyPhone)
        }
    }, [])

    // Shared incoming snapshot applier (BroadcastChannel, storage, or HTTP bridge)
    const applyIncomingSnapshot = (next: CfdSnapshot) => {
        setSnapshot(prev => {
            if (prev && prev.updatedAt > next.updatedAt) return prev
            return next
        })
        setSelectedTip(next.tipAmount || 0)
        if (next.loyaltyPhone) {
            setCheckedInPhone(next.loyaltyPhone)
        } else if (next.stage === 'STANDBY') {
            setCheckedInPhone('')
        }
        if (next.stage === 'STANDBY') {
            setReceiptChoice(null)
            setReceiptContact('')
            setSignedOnPad(false)
        }
    }

    // Listen to live Register BroadcastChannel updates + storage events + Supabase Realtime
    useEffect(() => {
        if (!paramsHydrated) return
        const onStorage = (e: StorageEvent) => {
            if (!e.newValue || !e.key?.toLowerCase().includes(`_${storeNumber}_${terminalId.toLowerCase()}`)) return
            try {
                const next = JSON.parse(e.newValue) as CfdSnapshot
                if (next.storeNumber !== storeNumber || next.terminalId.toLowerCase() !== terminalId.toLowerCase()) return
                applyIncomingSnapshot(next)
            } catch { /* ignore */ }
        }
        window.addEventListener('storage', onStorage)

        let bc: BroadcastChannel | null = null
        if (typeof BroadcastChannel !== 'undefined') {
            bc = new BroadcastChannel(CFD_CHANNEL_NAME)
            bc.onmessage = (ev: MessageEvent) => {
                const msg = ev.data as CfdRegisterMessage | null
                if (!msg || msg.type !== 'CFD_STATE_UPDATE' || !msg.snapshot) return
                if (msg.snapshot.storeNumber !== storeNumber || msg.snapshot.terminalId.toLowerCase() !== terminalId.toLowerCase()) return
                applyIncomingSnapshot(msg.snapshot)
            }
        }
        const unsubscribeRealtime = subscribeCfdRealtime(storeNumber, terminalId, {
            onSnapshot: applyIncomingSnapshot,
            onStatusChange: (connected) => {
                setRealtimeConnected(connected)
                if (connected) {
                    requestCfdSync(storeNumber, terminalId)
                }
            },
        })
        return () => {
            window.removeEventListener('storage', onStorage)
            bc?.close()
            unsubscribeRealtime()
        }
    }, [paramsHydrated, storeNumber, terminalId])

    // Optional lightweight cross-device polling fallback (initial hydrate + backs off to 15s when Supabase Realtime is SUBSCRIBED, 60s in dead hours 04:15-06:59 PT)
    useEffect(() => {
        if (!paramsHydrated) return
        let controller: AbortController | null = null
        let timeoutId: number | null = null
        const poll = async () => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            controller?.abort()
            if (timeoutId !== null) window.clearTimeout(timeoutId)
            controller = new AbortController()
            timeoutId = window.setTimeout(() => controller?.abort(), 15_000)
            try {
                const headers: Record<string, string> = {}
                const tok = window.localStorage.getItem('teg_token')
                if (tok && tok !== 'null' && tok !== 'undefined') headers.Authorization = `Bearer ${tok}`
                const res = await fetch(
                    `/api/gavilan-pos/cfd-state?store=${storeNumber}&station=${encodeURIComponent(terminalId)}&terminal=${encodeURIComponent(terminalId)}`,
                    { credentials: 'include', headers, signal: controller.signal }
                )
                if (!res.ok) return
                const data = await res.json().catch(() => null)
                if (data?.snapshot) {
                    applyIncomingSnapshot(data.snapshot as CfdSnapshot)
                }
            } catch {
                // ignore abort/offline
            } finally {
                if (timeoutId !== null) {
                    window.clearTimeout(timeoutId)
                    timeoutId = null
                }
            }
        }
        void poll()
        const pollMs = isCaliforniaDeadHoursCfd() ? 60_000 : realtimeConnected ? 15_000 : 3_000
        const iv = window.setInterval(() => { void poll() }, pollMs)
        return () => {
            window.clearInterval(iv)
            if (timeoutId !== null) window.clearTimeout(timeoutId)
            controller?.abort()
        }
    }, [paramsHydrated, storeNumber, terminalId, realtimeConnected])

    const customerStoreDisplay = useMemo(() => {
        const meta = resolveCustomerStoreMeta(storeNumber)
        if (meta) return formatCustomerStoreName(meta.internalName, language === 'es' ? 'es' : 'en')
        return formatCustomerStoreName(snapshot?.storeName || `Store ${storeNumber}`, language === 'es' ? 'es' : 'en')
    }, [storeNumber, snapshot?.storeName, language])

    const tipPresets = useMemo(
        () => computeTipPresets(snapshot?.subtotal || 0),
        [snapshot?.subtotal]
    )

    const needsSignature = useMemo(
        () => Boolean(snapshot && (snapshot.requiresSignature || requiresCardSignatureOrAutoPrint(snapshot.totalAmount))),
        [snapshot]
    )

    const handlePhoneDigit = (d: string) => {
        if (d === 'C') { setPhoneDraft(''); return }
        if (d === 'BS') { setPhoneDraft(p => p.slice(0, -1)); return }
        if (phoneDraft.length < 10) setPhoneDraft(p => p + d)
    }

    const handleSubmitLoyalty = () => {
        if (phoneDraft.length < 10) return
        const formatted = `${phoneDraft.slice(0, 3)}-${phoneDraft.slice(3, 6)}-${phoneDraft.slice(6)}`
        setCheckedInPhone(formatted)
        sendCfdGuestMessage({ type: 'CFD_LOYALTY_CHECKIN', storeNumber, terminalId, phone: formatted })
        setPhoneDraft('')
    }

    const handleSelectTip = (amt: number, label: string) => {
        setSelectedTip(amt)
        sendCfdGuestMessage({ type: 'CFD_TIP_SELECTED', storeNumber, terminalId, tipAmount: amt, tipLabel: label })
    }

    const handleAddUpsell = (item: CfdUpsellItem) => {
        setUpsellAddedId(item.id)
        sendCfdGuestMessage({ type: 'CFD_UPSELL_ADDED', storeNumber, terminalId, item })
        window.setTimeout(() => setUpsellAddedId(null), 1600)
    }

    const handleReceiptPick = (choice: CfdReceiptChoice) => {
        setReceiptChoice(choice)
        sendCfdGuestMessage({
            type: 'CFD_RECEIPT_CHOICE',
            storeNumber,
            terminalId,
            choice,
            contact: receiptContact.trim() || checkedInPhone || undefined,
        })
    }

    const getScaledPoint = (canvas: HTMLCanvasElement, e: React.PointerEvent<HTMLCanvasElement>) => {
        const rect = canvas.getBoundingClientRect()
        const scaleX = rect.width > 0 ? canvas.width / rect.width : 1
        const scaleY = rect.height > 0 ? canvas.height / rect.height : 1
        return {
            x: (e.clientX - rect.left) * scaleX,
            y: (e.clientY - rect.top) * scaleY,
        }
    }

    const startSig = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current
        if (!canvas) return
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        const pt = getScaledPoint(canvas, e)
        drawingRef.current = true
        ctx.strokeStyle = '#0f172a'
        ctx.lineWidth = 2.5
        ctx.lineCap = 'round'
        ctx.beginPath()
        ctx.moveTo(pt.x, pt.y)
        if (!signedOnPad) {
            setSignedOnPad(true)
            sendCfdGuestMessage({ type: 'CFD_SIGNATURE_CAPTURED', storeNumber, terminalId, signed: true })
        }
    }

    const moveSig = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!drawingRef.current || !canvasRef.current) return
        const ctx = canvasRef.current.getContext('2d')
        if (!ctx) return
        const pt = getScaledPoint(canvasRef.current, e)
        ctx.lineTo(pt.x, pt.y)
        ctx.stroke()
    }

    const clearSig = () => {
        const canvas = canvasRef.current
        if (!canvas) return
        canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
        setSignedOnPad(false)
        sendCfdGuestMessage({ type: 'CFD_SIGNATURE_CAPTURED', storeNumber, terminalId, signed: false })
    }

    const isThankYou = snapshot?.stage === 'THANK_YOU'
    const isStandby = !snapshot || (!isThankYou && (snapshot.stage === 'STANDBY' || snapshot.lines.length === 0))

    return (
        <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col select-none touch-manipulation">
            {/* Clean Light Mode Brand Header */}
            <header className="h-16 bg-white border-b border-slate-200 px-6 flex items-center justify-between gap-4 shrink-0">
                <div className="flex items-center gap-3 min-w-0">
                    <span className="h-10 w-10 rounded-xl bg-white border border-slate-200 p-1 flex items-center justify-center shrink-0 overflow-hidden">
                        <img src="/logo-icon.png" alt="Tacos Gavilan" width={32} height={32} className="h-8 w-8 object-contain" draggable={false} />
                    </span>
                    <div className="min-w-0">
                        <h1 className="text-lg font-bold text-slate-900 leading-tight truncate">
                            Tacos Gavilan
                        </h1>
                        <p className="text-xs text-slate-500 truncate">{customerStoreDisplay}</p>
                    </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                    {checkedInPhone && (
                        <span className="px-3 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-bold flex items-center gap-1.5">
                            <Award size={14} className="text-emerald-600" />
                            <span>Rewards · {checkedInPhone}</span>
                        </span>
                    )}
                    <button
                        type="button"
                        onClick={() => setLanguage(isEs ? 'en' : 'es')}
                        className="h-10 px-3.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-bold text-slate-800 flex items-center gap-1.5 cursor-pointer"
                    >
                        <Globe size={14} className="text-red-600" />
                        <span>{isEs ? 'English' : 'Español'}</span>
                    </button>
                </div>
            </header>

            {/* Main Content */}
            {!paramsHydrated ? (
                <main className="flex-1 flex items-center justify-center p-6">
                    <SurpriseLoader size="md" message={tc('loading_cfd')} />
                </main>
            ) : isThankYou && snapshot ? (
                <main className="flex-1 flex items-center justify-center p-6 max-w-2xl w-full mx-auto">
                    <section className="w-full bg-white rounded-3xl border border-emerald-300 p-8 shadow-sm text-center space-y-5">
                        <div className="h-16 w-16 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
                            <CheckCircle2 size={36} />
                        </div>
                        <div className="space-y-1">
                            <h2 className="text-3xl font-extrabold text-slate-900">
                                {tc('thank_you_title')}
                            </h2>
                            <p className="text-sm text-slate-500">{customerStoreDisplay}</p>
                        </div>
                        <div className="py-5 px-6 rounded-2xl bg-slate-50 border border-slate-200">
                            <div className="text-xs font-bold uppercase text-slate-500">{tc('your_order')}</div>
                            <div className="text-6xl font-black text-red-600 tabular-nums mt-1">#{snapshot.orderNumber}</div>
                        </div>
                        {snapshot.loyaltyPhone && (
                            <div className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-sm font-bold">
                                <Award size={16} className="text-emerald-600" />
                                <span>+{snapshot.loyaltyPoints} Gavilan Rewards pts · {snapshot.loyaltyPhone}</span>
                            </div>
                        )}
                        <p className="text-xs text-slate-400">Tacos Gavilan · tacosgavilan.com</p>
                    </section>
                </main>
            ) : isStandby ? (
                <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-6 p-6 max-w-6xl w-full mx-auto items-center">
                    {/* Left Branded Welcome Card */}
                    <section className="lg:col-span-7 bg-white rounded-3xl border border-slate-200 border-l-4 border-l-red-600 p-8 shadow-sm space-y-6">
                        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-50 border border-red-200 text-red-700 text-xs font-bold">
                            <ShoppingBag size={13} /> {tc('standby_badge')}
                        </span>
                        <div className="space-y-2">
                            <h2 className="text-3xl md:text-4xl font-extrabold text-slate-900 tracking-tight">
                                {tc('welcome_title')}
                            </h2>
                            <p className="text-base text-slate-600">{tc('welcome_subtitle')}</p>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-1">
                                <div className="text-xs font-bold text-red-600 uppercase">{tc('taco_tuesday_tag')}</div>
                                <div className="text-base font-bold text-slate-900">{tc('taco_tuesday_promo')}</div>
                                <p className="text-xs text-slate-500">{tc('taco_tuesday_desc')}</p>
                            </div>
                            <div className="p-4 rounded-2xl bg-emerald-50/70 border border-emerald-200 space-y-1">
                                <div className="text-xs font-bold text-emerald-700 uppercase">{tc('rewards_tag')}</div>
                                <div className="text-base font-bold text-slate-900">{tc('rewards_promo')}</div>
                                <p className="text-xs text-slate-600">{tc('rewards_desc')}</p>
                            </div>
                        </div>

                        <p className="text-xs text-slate-400">
                            {customerStoreDisplay} · tacosgavilan.com · USD
                        </p>
                    </section>

                    {/* Right Early Loyalty Phone Check-In Keypad (Beating Toast isEarlyLoyaltyCheckIn: false!) */}
                    <section className="lg:col-span-5 bg-white rounded-3xl border border-slate-200 p-6 shadow-sm space-y-4">
                        <div className="flex items-center gap-2.5">
                            <span className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-600">
                                <Phone size={18} />
                            </span>
                            <div>
                                <h3 className="text-base font-bold text-slate-900">{tc('early_checkin_title')}</h3>
                                <p className="text-xs text-slate-500">{tc('early_checkin_sub')}</p>
                            </div>
                        </div>

                        <div className="h-14 rounded-2xl border-2 border-slate-200 bg-slate-50 flex items-center justify-center text-2xl font-extrabold tracking-widest tabular-nums text-slate-900">
                            {phoneDraft ? `${phoneDraft.slice(0, 3)}${phoneDraft.length > 3 ? '-' : ''}${phoneDraft.slice(3, 6)}${phoneDraft.length > 6 ? '-' : ''}${phoneDraft.slice(6)}` : '( ___ ) ___-____'}
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                            {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', 'BS'].map(k => (
                                <button
                                    key={k}
                                    type="button"
                                    onClick={() => handlePhoneDigit(k)}
                                    className="h-14 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 active:scale-[0.98] text-lg font-bold text-slate-900 cursor-pointer"
                                >
                                    {k === 'BS' ? '←' : k}
                                </button>
                            ))}
                        </div>

                        <button
                            type="button"
                            disabled={phoneDraft.length < 10}
                            onClick={handleSubmitLoyalty}
                            className="w-full h-13 rounded-2xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-sm font-bold flex items-center justify-center gap-2 cursor-pointer"
                        >
                            <CheckCircle2 size={17} /> {tc('checkin_btn')}
                        </button>
                    </section>
                </main>
            ) : (
                <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-5 p-5 max-w-7xl w-full mx-auto min-h-0">
                    {/* Left: Live Itemized Cart */}
                    <section className="lg:col-span-6 bg-white rounded-3xl border border-slate-200 shadow-sm flex flex-col overflow-hidden">
                        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
                            <div>
                                <div className="text-xs font-bold uppercase text-red-600">{tc('your_order')}</div>
                                <div className="text-lg font-extrabold text-slate-900 tabular-nums">
                                    #{snapshot.orderNumber} · {snapshot.diningOption}
                                </div>
                            </div>
                            {snapshot.isEbtOrder && (
                                <span className="px-3 py-1 rounded-full bg-teal-50 border border-teal-200 text-teal-900 text-xs font-bold">
                                    EBT 0.00% Tax ({tc('saved')} {usd(snapshot.ebtTaxSaved)})
                                </span>
                            )}
                        </div>

                        <div className="flex-1 overflow-y-auto divide-y divide-slate-100 px-5">
                            {snapshot.lines.map(line => (
                                <div key={line.id} className="py-3.5 flex items-start justify-between gap-3">
                                    <div>
                                        <div className="text-base font-bold text-slate-900">
                                            {line.qty}x {line.name}
                                        </div>
                                        {line.modifiers.length > 0 && (
                                            <div className="text-xs text-slate-500 mt-0.5">{line.modifiers.join(' · ')}</div>
                                        )}
                                    </div>
                                    <div className="text-base font-bold tabular-nums text-slate-900 shrink-0">
                                        {usd(line.lineTotal)}
                                    </div>
                                </div>
                            ))}
                        </div>

                        {/* Totals Footer */}
                        <div className="px-5 py-4 bg-slate-50 border-t border-slate-200 space-y-1.5 text-sm">
                            <div className="flex justify-between text-slate-600">
                                <span>{tc('subtotal_label')}</span>
                                <span className="tabular-nums font-semibold">{usd(snapshot.subtotal)}</span>
                            </div>
                            {snapshot.totalDiscount > 0 && (
                                <div className="flex justify-between text-emerald-700 font-semibold">
                                    <span>{snapshot.discountLabel || tc('discount')}</span>
                                    <span className="tabular-nums">-{usd(snapshot.totalDiscount)}</span>
                                </div>
                            )}
                            <div className="flex justify-between text-slate-600">
                                <span>{tc('tax_label')} ({snapshot.taxRatePct.toFixed(2)}%)</span>
                                <span className="tabular-nums font-semibold">{usd(snapshot.taxAmount)}</span>
                            </div>
                            {selectedTip > 0 && (
                                <div className="flex justify-between text-slate-700 font-semibold">
                                    <span>{tc('tip_label')}</span>
                                    <span className="tabular-nums">{usd(selectedTip)}</span>
                                </div>
                            )}
                            <div className="flex justify-between items-baseline pt-2 border-t border-slate-200">
                                <span className="text-lg font-extrabold text-slate-900">{tc('total_usd_label')}</span>
                                <span className="text-3xl font-extrabold tabular-nums text-red-600">
                                    {usd(snapshot.subtotal + snapshot.taxAmount + selectedTip)}
                                </span>
                            </div>
                        </div>
                    </section>

                    {/* Right: Interactive Guest Controls (Early Loyalty + Upsell + Dual Tip + Signature + Receipt) */}
                    <section className="lg:col-span-6 space-y-4 flex flex-col">
                        {/* Mid-Order Early Loyalty Phone Check-In Strip (if guest hasn't checked in yet) */}
                        {!checkedInPhone && (
                            <div className="bg-white rounded-2xl border border-emerald-200 p-4 shadow-sm flex flex-wrap items-center justify-between gap-2.5">
                                <div className="flex items-center gap-2 min-w-0">
                                    <span className="p-2 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 shrink-0">
                                        <Award size={16} />
                                    </span>
                                    <div className="min-w-0">
                                        <div className="text-xs font-bold text-slate-900 truncate">{tc('early_checkin_title')}</div>
                                        <div className="text-[11px] text-slate-500 truncate">{tc('early_checkin_sub')}</div>
                                    </div>
                                </div>
                                <div className="flex items-center gap-1.5">
                                    <input
                                        type="tel"
                                        value={phoneDraft}
                                        onChange={e => setPhoneDraft(e.target.value.replace(/\D/g, '').slice(0, 10))}
                                        placeholder="3235550199"
                                        className="w-36 h-9 px-2.5 rounded-xl border border-emerald-300 bg-emerald-50/40 text-xs font-bold tabular-nums text-slate-900"
                                    />
                                    <button
                                        type="button"
                                        disabled={phoneDraft.length < 10}
                                        onClick={handleSubmitLoyalty}
                                        className="h-9 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-xs font-bold cursor-pointer"
                                    >
                                        {tc('checkin_btn')}
                                    </button>
                                </div>
                            </div>
                        )}

                        {/* Interactive Upsell Strip (Beats Toast Upsell: OFF!) */}
                        <div className="bg-white rounded-3xl border border-slate-200 p-5 shadow-sm space-y-3">
                            <div className="flex items-center justify-between">
                                <h3 className="text-sm font-bold text-slate-900">{tc('upsell_title')}</h3>
                                <span className="text-[11px] font-semibold text-red-600">{tc('upsell_sub')}</span>
                            </div>
                            <div className="grid grid-cols-2 gap-2.5">
                                {CFD_DEFAULT_UPSELLS.map(up => {
                                    const justAdded = upsellAddedId === up.id
                                    return (
                                        <button
                                            key={up.id}
                                            type="button"
                                            onClick={() => handleAddUpsell(up)}
                                            className={`p-3 rounded-2xl border text-left transition cursor-pointer ${
                                                justAdded
                                                    ? 'bg-emerald-50 border-emerald-400'
                                                    : 'bg-slate-50 border-slate-200 hover:bg-red-50 hover:border-red-300'
                                            }`}
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-[10.5px] font-bold uppercase text-red-600">
                                                    {isEs ? up.tagEs : up.tagEn}
                                                </span>
                                                <span className="text-xs font-extrabold tabular-nums text-slate-900">
                                                    {usd(up.price)}
                                                </span>
                                            </div>
                                            <div className="text-xs font-bold text-slate-900 mt-1 flex items-center justify-between gap-1">
                                                <span className="truncate">{isEs ? up.nameEs : up.nameEn}</span>
                                                <Plus size={14} className="text-red-600 shrink-0" />
                                            </div>
                                        </button>
                                    )
                                })}
                            </div>
                        </div>

                        {/* Dual-Mode Pre-Tax Tipping Card (<$8 vs >=$8, default NO_TIP — hidden while GAVILAN_POS_TIPS_ENABLED=false) */}
                        {GAVILAN_POS_TIPS_ENABLED && !snapshot.isEbtOrder && (
                            <div className="bg-white rounded-3xl border border-slate-200 p-5 shadow-sm space-y-3">
                                <div className="flex items-center justify-between">
                                    <h3 className="text-sm font-bold text-slate-900">{tc('tip_prompt_title')}</h3>
                                    <span className="text-[11px] text-slate-500">{tc('tip_pretax_note')}</span>
                                </div>
                                <div className="grid grid-cols-4 gap-2">
                                    {tipPresets.options.map(opt => {
                                        const active = Math.abs(selectedTip - opt.amount) < 0.005
                                        return (
                                            <button
                                                key={opt.id}
                                                type="button"
                                                onClick={() => handleSelectTip(opt.amount, opt.label)}
                                                className={`py-3.5 px-2 rounded-2xl border text-center cursor-pointer transition ${
                                                    active
                                                        ? 'bg-red-600 text-white border-red-600 shadow-xs'
                                                        : 'bg-white text-slate-900 border-slate-300 hover:bg-slate-50'
                                                }`}
                                            >
                                                <div className="text-base font-extrabold">{opt.isNoTip ? tc('no_tip') : opt.label}</div>
                                                {opt.subLabel && <div className="text-xs opacity-90 tabular-nums mt-0.5">{opt.subLabel}</div>}
                                            </button>
                                        )
                                    })}
                                </div>
                            </div>
                        )}

                        {/* Signature Pad (>=$100 Threshold) */}
                        {needsSignature && (
                            <div className="bg-white rounded-3xl border border-amber-300 p-5 shadow-sm space-y-2.5">
                                <div className="flex items-center justify-between">
                                    <span className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                                        <PenTool size={15} className="text-red-600" /> {tc('signature_title')}
                                    </span>
                                    <button
                                        type="button"
                                        onClick={clearSig}
                                        className="px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 flex items-center gap-1 cursor-pointer"
                                    >
                                        <RotateCcw size={12} /> {tc('clear')}
                                    </button>
                                </div>
                                <canvas
                                    ref={canvasRef}
                                    width={520}
                                    height={110}
                                    onPointerDown={startSig}
                                    onPointerMove={moveSig}
                                    onPointerUp={() => { drawingRef.current = false }}
                                    onPointerLeave={() => { drawingRef.current = false }}
                                    className="w-full h-28 bg-slate-50 rounded-2xl border border-dashed border-slate-300 touch-none cursor-crosshair"
                                />
                                {signedOnPad && (
                                    <div className="text-xs font-bold text-emerald-700 flex items-center gap-1">
                                        <ShieldCheck size={14} /> {tc('signature_saved')}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Receipt Choice (Print / SMS / Email / No Receipt) */}
                        <div className="bg-white rounded-3xl border border-slate-200 p-5 shadow-sm space-y-3">
                            <h3 className="text-sm font-bold text-slate-900">{tc('receipt_title')}</h3>
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                                {([
                                    { id: 'PRINT', label: tc('receipt_print'), icon: <Printer size={16} /> },
                                    { id: 'SMS', label: tc('receipt_sms'), icon: <MessageSquare size={16} /> },
                                    { id: 'EMAIL', label: tc('receipt_email'), icon: <Mail size={16} /> },
                                    { id: 'NONE', label: tc('receipt_none'), icon: <Ban size={16} /> },
                                ] as const).map(rc => (
                                    <button
                                        key={rc.id}
                                        type="button"
                                        onClick={() => handleReceiptPick(rc.id)}
                                        className={`py-3 px-2 rounded-2xl border text-xs font-bold flex flex-col items-center justify-center gap-1.5 cursor-pointer transition ${
                                            receiptChoice === rc.id
                                                ? 'bg-red-600 text-white border-red-600'
                                                : 'bg-slate-50 text-slate-800 border-slate-200 hover:bg-slate-100'
                                        }`}
                                    >
                                        {rc.icon}
                                        <span>{rc.label}</span>
                                    </button>
                                ))}
                            </div>
                            {(receiptChoice === 'SMS' || receiptChoice === 'EMAIL') && (
                                <div className="flex gap-2">
                                    <input
                                        type={receiptChoice === 'EMAIL' ? 'email' : 'tel'}
                                        value={receiptContact}
                                        onChange={e => setReceiptContact(e.target.value)}
                                        placeholder={receiptChoice === 'EMAIL' ? 'cliente@email.com' : '323-555-0199'}
                                        className="flex-1 h-10 px-3 rounded-xl border border-slate-300 bg-white text-sm text-slate-900"
                                    />
                                    <button
                                        type="button"
                                        disabled={!receiptContact.trim()}
                                        onClick={() => handleReceiptPick(receiptChoice)}
                                        className="h-10 px-4 rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-xs font-bold cursor-pointer"
                                    >
                                        {tc('send_btn')}
                                    </button>
                                </div>
                            )}
                        </div>
                    </section>
                </main>
            )}
        </div>
    )
}
