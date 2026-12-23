/**
 * @module components/drive-thru/KoreLiveTicket
 * @description Ticket en vivo (live order confirmation board) de "Kore Drive-Thru" en diseño claro
 *   nativo SM TEG con soporte completo de Dark Mode (`dark:*`). Muestra en tiempo real los platillos,
 *   cantidades, modificadores coloreados por tipo, alertas operativas de notas (`Coffee > 7`
 *   condimentos vs tope de Toast POS, `Empaque separado` y `Salsa pendiente`), recolección de
 *   repartidores hacia Ventana 2 (`Blindaje Delivery`), subtotal, impuesto y total en USD.
 *
 * @businessRules
 * - Moneda exclusiva: dólares estadounidenses (`USD`) con 2 decimales (`Intl.NumberFormat('en-US')`).
 * - Los totales SIEMPRE vienen de `computeKoreTotals` (centavos enteros, sin flotantes); este
 *   componente solo formatea, nunca recalcula impuestos.
 * - Si la tasa de impuesto es estimada (`taxIsEstimate`), la etiqueta lo indica explícitamente.
 * - Estados de la orden: `building` (en proceso), `confirmed` (confirmada) y `cancelled` (cancelada,
 *   mostrando `order.cancelReason` cuando existe, ej. redirección EBT al comedor).
 * - Claridad visual en notas de línea (`analyzeLiveTicketLineNotes`):
 *   * `Coffee > 7` condimentos (`10x Sugar in the Raw, 10x Liquid Creamer` en `line.notes` cuando
 *     rebasa el tope `maxSelections = 7` de Toast POS): resalta alerta ámbar
 *     `drive_thru.kore_cashier_fs_exact_qty_note_alert`.
 *   * `Empaque separado` (`separad`, `bolsa`, `split`, `plato aparte`, `charola aparte`, `orden #`):
 *     muestra badge `drive_thru.kore_cashier_fs_separate_pack_badge`, excluyendo falsos positivos de
 *     condimentos al lado (`crema aparte`, `salsa aparte`, `azúcar separada`, `crema por separado`).
 * - Recolección de repartidores (`order.sessionKind === 'driver_pickup'`): muestra tarjeta dedicada
 *   con badge de plataforma (`DoorDash`, `Uber Eats`, `Grubhub`, etc.), destacado de **`VENTANA 2` /
 *   `WINDOW 2`**, lista numerada `1..N` de órdenes cruzadas con Blindaje Delivery (`LISTA / EMPACADA`,
 *   `EN COCINA`, `YA ENTREGADA`, `VERIFICAR EN VENTANA`), `#ticket`, piezas, sello y total `$0.00` USD.
 *
 * @dataFlow
 * - Props `order` (`KoreOrderState` de `lib/drive-thru-kore-order.ts`, enriquecido por
 *   `/api/drive-thru/kore/driver-lookup`) + `totals` (`KoreOrderTotals`) → diff reactivo (`useRef`)
 *   para animar altas (esmeralda), cambios (ámbar) y bajas fantasma tachadas (`1.6 s`).
 *
 * @notes
 * - Cumple `.agents/rules/ui-design-native-teg.md` (cabecera clara limpia, tarjeta blanca con `dark:*`,
 *   pie de totales `bg-slate-100 dark:bg-slate-800/90 border-t-2`, cero bloques negros fijos ni brillitos decorativos).
 * - Cumple `.agents/rules/mandatory-surprise-loader.md` (`<SurpriseLoader size="sm" />` en `loading`,
 *   cero spinners genéricos fuera de botones de acción).
 * - TEG-KoreNative v1.5.9 (2026-12-23): muestra renglón de descuento automático (`totals.discountCents` / `promoApplied`,
 *   ej. `Taco Tuesday −$0.60`) y subtotal bruto antes del descuento cuando `discountCents > 0`, para que el desglose
 *   visual cuadre aritméticamente sin recalcular impuestos.
 * - TEG-KoreNative v1.6.0 (2026-12-23): incluye `subOrder` en `lineSignature`, suprime falso badge `Empaque separado`
 *   para notas puras `"Orden N"` cuando existe `subOrder`, y muestra encabezados compactos `ORDEN 1` / `ORDEN 2` con
 *   subtotal/tax/total independiente por sub-orden.
 */
'use client'

import { useEffect, useRef, useState } from 'react'
import {
    AlertTriangle,
    CheckCircle2,
    Hash,
    MapPin,
    Package,
    ShieldCheck,
    ShoppingBag,
    Truck,
    XCircle,
} from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import {
    analyzeCashierLineNotes,
    classifyCashierModifierTone,
    groupOrderLinesBySubOrder,
    PURE_SUBORDER_NOTE_RE,
    SEPARATE_PACKAGING_NOTE_RE,
    type CashierLineNoteAlerts,
} from '@/lib/kore-live-broadcast'
import type {
    KoreDriverOrderLookupStatus,
    KoreDriverPickupOrder,
    KoreOrderLine,
    KoreOrderState,
    KoreOrderTotals,
} from '@/lib/drive-thru-kore-order'

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

/** Formatea centavos enteros a USD ($1,234.56). Valores no finitos → $0.00. */
export function formatUsdCents(cents: number | null | undefined): string {
    const safe = typeof cents === 'number' && Number.isFinite(cents) ? Math.round(cents) : 0
    return USD.format(safe / 100)
}

const COFFEE_CONDIMENT_MULTIPLY_SIGN_RE =
    /\b(\d+)\s*[x×]\s+(?:Sugar(?:\s+in\s+the\s+Raw)?|Liquid\s+Creamer|Coffee\s*Mate|Splenda|Stevia|Equal|Sweet'?N\s*Low|Half\s*(?:&|and)\s*Half)\b/i

const CONDIMENT_SIDE_SEPARATE_FALSE_POSITIVE_RE =
    /\b(?:sugar(?:\s+in\s+the\s+raw)?|liquid\s+creamer|coffee\s*mate|splenda|stevia|azucar(?:es)?|crema|creamer|leche|milk|salsas?|cebollas?|cilantro|verduras?|guacamole|aguacate|queso|limon(?:es)?|chiles?|jalapenos?)\s+(?:por\s+separado|separad[oa]s?|aparte)\b/gi

/**
 * Analiza `line.notes` para resaltar en el ticket en vivo:
 * 1) `hasCondimentExactQtyOverride`: cantidades exactas de azúcar/crema en `Coffee` cuando superan el
 *    tope `maxSelections = 7` de Toast POS (`10x Sugar in the Raw, 10x Liquid Creamer`).
 * 2) `hasSeparatePackaging`: instrucciones reales de empaque separado (`Separados 3 y 5`, `En otra bolsa`,
 *    `Split`, `Plato aparte`), sin falsos positivos con `"crema aparte"`, `"salsa aparte"` o `"azúcar separada"`.
 */
export function analyzeLiveTicketLineNotes(
    notes: string | null | undefined,
    subOrder?: number | null
): CashierLineNoteAlerts {
    const raw = String(notes ?? '').trim()
    if (!raw) {
        return { hasCondimentExactQtyOverride: false, hasSeparatePackaging: false }
    }
    const base = analyzeCashierLineNotes(raw, subOrder)
    const hasCondimentExactQtyOverride =
        base.hasCondimentExactQtyOverride || COFFEE_CONDIMENT_MULTIPLY_SIGN_RE.test(raw)

    const accentFree = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    const hasSubOrder = typeof subOrder === 'number' && Number.isInteger(subOrder) && subOrder >= 1
    const isPureSubOrderLabel = hasSubOrder && PURE_SUBORDER_NOTE_RE.test(accentFree.trim())
    const withoutCondimentSidePhrases = accentFree
        .replace(CONDIMENT_SIDE_SEPARATE_FALSE_POSITIVE_RE, ' ')
        .trim()
    const hasSeparatePackaging = isPureSubOrderLabel
        ? false
        : withoutCondimentSidePhrases.length > 0 && SEPARATE_PACKAGING_NOTE_RE.test(withoutCondimentSidePhrases)

    return {
        hasCondimentExactQtyOverride,
        hasSeparatePackaging,
    }
}

type FlashKind = 'added' | 'updated'

interface GhostLine {
    line: KoreOrderLine
    expiresAt: number
}

export interface KoreLiveTicketProps {
    order: KoreOrderState
    totals: KoreOrderTotals
    taxRatePct: number | null
    taxIsEstimate: boolean
    customerStoreName: string | null
    active: boolean
    /** Cambia en cada nueva sesión para reiniciar la detección de cambios sin animaciones. */
    resetKey: number
    /** Muestra `<SurpriseLoader size="sm" />` cuando el contenedor padre está cargando menú o sesión. */
    loading?: boolean
}

/** Firma de una línea para detectar cambios (cantidad, modificadores, notas, total, sub-orden). */
function lineSignature(line: KoreOrderLine): string {
    const mods = (line.modifiers || []).map(m => `${m.quantity ?? 1}x${m.guid || m.name}`).join('|')
    const rawSub = (line as { subOrder?: unknown }).subOrder
    const subOrder = typeof rawSub === 'number' && Number.isFinite(rawSub) && rawSub >= 1 ? Math.floor(rawSub) : 1
    return `${line.quantity}#${line.lineTotalCents}#${mods}#${line.notes || ''}#${subOrder}`
}

function platformBadgeClasses(platform: string): string {
    const norm = platform.trim().toLowerCase()
    if (norm.includes('doordash')) return 'bg-rose-600 text-white'
    if (norm.includes('uber')) return 'bg-emerald-600 text-white'
    if (norm.includes('grubhub')) return 'bg-orange-600 text-white'
    if (norm.includes('postmates') || norm.includes('caviar')) return 'bg-indigo-600 text-white'
    if (norm.includes('gavilan')) return 'bg-amber-400 text-slate-950'
    return 'bg-sky-600 text-white'
}

function driverLookupBadgeSpec(
    lookupStatus: KoreDriverOrderLookupStatus | string | null | undefined
): { i18nKey: string; classes: string } | null {
    switch (lookupStatus) {
        case 'ready':
            return {
                i18nKey: 'drive_thru.kore_driver_status_ready',
                classes:
                    'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-700',
            }
        case 'preparing':
            return {
                i18nKey: 'drive_thru.kore_driver_status_preparing',
                classes:
                    'bg-amber-100 dark:bg-amber-950/60 text-amber-950 dark:text-amber-200 border-amber-300 dark:border-amber-700',
            }
        case 'already_handed':
            return {
                i18nKey: 'drive_thru.kore_driver_status_handed',
                classes:
                    'bg-orange-100 dark:bg-orange-950/60 text-orange-950 dark:text-orange-200 border-orange-300 dark:border-orange-700',
            }
        case 'ambiguous':
        case 'not_found':
            return {
                i18nKey: 'drive_thru.kore_driver_status_verify',
                classes:
                    'bg-rose-100 dark:bg-rose-950/60 text-rose-900 dark:text-rose-200 border-rose-300 dark:border-rose-700',
            }
        default:
            return null
    }
}

export default function KoreLiveTicket({
    order,
    totals,
    taxRatePct,
    taxIsEstimate,
    customerStoreName,
    active,
    resetKey,
    loading = false,
}: KoreLiveTicketProps) {
    const { t } = useLanguage()
    const prevRef = useRef<Map<string, { sig: string; line: KoreOrderLine }>>(new Map())
    const lastResetRef = useRef<number>(resetKey)
    const timersRef = useRef<number[]>([])
    const [flashes, setFlashes] = useState<Record<string, FlashKind>>({})
    const [ghosts, setGhosts] = useState<GhostLine[]>([])

    // Limpia temporizadores pendientes al desmontar
    useEffect(() => {
        return () => {
            timersRef.current.forEach(id => window.clearTimeout(id))
            timersRef.current = []
        }
    }, [])

    // Detecta altas, cambios y bajas contra el render anterior (o reinicia sin animación cuando cambia resetKey)
    useEffect(() => {
        if (lastResetRef.current !== resetKey) {
            lastResetRef.current = resetKey
            timersRef.current.forEach(id => window.clearTimeout(id))
            timersRef.current = []
            prevRef.current = new Map(order.lines.map(line => [line.lineId, { sig: lineSignature(line), line }]))
            setFlashes({})
            setGhosts([])
            return
        }
        const prev = prevRef.current
        const next = new Map<string, { sig: string; line: KoreOrderLine }>()
        const newFlashes: Record<string, FlashKind> = {}
        for (const line of order.lines) {
            const sig = lineSignature(line)
            next.set(line.lineId, { sig, line })
            const before = prev.get(line.lineId)
            if (!before) newFlashes[line.lineId] = 'added'
            else if (before.sig !== sig) newFlashes[line.lineId] = 'updated'
        }
        const removed: GhostLine[] = []
        const now = Date.now()
        for (const [id, entry] of prev) {
            if (!next.has(id)) removed.push({ line: entry.line, expiresAt: now + 1600 })
        }
        prevRef.current = next
        if (Object.keys(newFlashes).length > 0) {
            setFlashes(f => ({ ...f, ...newFlashes }))
            const ids = Object.keys(newFlashes)
            const tid = window.setTimeout(() => {
                setFlashes(f => {
                    const copy = { ...f }
                    for (const id of ids) delete copy[id]
                    return copy
                })
            }, 1400)
            timersRef.current.push(tid)
        }
        if (removed.length > 0) {
            setGhosts(g => [...g.filter(x => x.expiresAt > now), ...removed])
            const tid = window.setTimeout(() => {
                setGhosts(g => g.filter(x => x.expiresAt > Date.now()))
            }, 1700)
            timersRef.current.push(tid)
        }
    }, [order, resetKey])

    const status = order.status
    const isDriverPickup = order.sessionKind === 'driver_pickup'
    const pickup = isDriverPickup ? order.driverPickup ?? null : null
    const pickupOrders = Array.isArray(pickup?.orders) ? pickup.orders : []
    const rawPlatform = typeof pickup?.platform === 'string' && pickup.platform.trim() ? pickup.platform.trim() : 'Other'
    const platformLabel = rawPlatform.toLowerCase() === 'other' ? t('drive_thru.kore_driver_platform_other') : rawPlatform
    const itemCount = isDriverPickup ? pickupOrders.length : (Number.isFinite(totals.itemCount) ? totals.itemCount : 0)
    const ratePct = typeof taxRatePct === 'number' && Number.isFinite(taxRatePct) ? taxRatePct : null
    const cancelReasonText = typeof order.cancelReason === 'string' && order.cancelReason.trim() ? order.cancelReason.trim() : null
    const discountCents =
        typeof totals.discountCents === 'number' && Number.isFinite(totals.discountCents) && totals.discountCents > 0
            ? Math.round(totals.discountCents)
            : 0
    const rawPromoApplied = (order as { promoApplied?: unknown }).promoApplied
    const promoLabel =
        typeof rawPromoApplied === 'string' && rawPromoApplied.trim()
            ? rawPromoApplied.trim()
            : t('drive_thru.kore_taco_tuesday_badge')
    const grossSubtotalCents =
        (Number.isFinite(totals.subtotalCents) ? Math.round(totals.subtotalCents) : 0) + discountCents
    const subOrderGroups = groupOrderLinesBySubOrder(order, ratePct ?? 0, { applyTacoTuesday: true })
    const hasMultiSubOrders = subOrderGroups.length >= 2

    const subOrderBadgeClass = (subOrder: number): string => {
        switch (subOrder) {
            case 2:
                return 'bg-sky-600 text-white'
            case 3:
                return 'bg-violet-600 text-white'
            case 4:
                return 'bg-orange-600 text-white'
            default:
                return 'bg-red-600 text-white'
        }
    }

    const renderTicketLine = (line: KoreOrderLine) => {
        const flash = flashes[line.lineId]
        const noteText = typeof line.notes === 'string' ? line.notes.trim() : ''
        const lineSubOrder = (line as { subOrder?: unknown }).subOrder
        const noteAlerts = analyzeLiveTicketLineNotes(
            noteText,
            typeof lineSubOrder === 'number' ? lineSubOrder : undefined
        )
        return (
                                <div
                                    key={line.lineId}
                                    className={`rounded-2xl border px-3.5 py-3 transition-colors duration-700 ${
                                        flash === 'added'
                                            ? 'bg-emerald-50 dark:bg-emerald-950/35 border-emerald-400 dark:border-emerald-600 ring-2 ring-emerald-400/50 animate-in slide-in-from-left-4 fade-in duration-300'
                                            : flash === 'updated'
                                                ? 'bg-amber-50 dark:bg-amber-950/35 border-amber-400 dark:border-amber-600 ring-2 ring-amber-400/50'
                                                : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700/80'
                                    }`}
                                >
                                    <div className="flex items-start gap-3">
                                        <span className="shrink-0 min-w-[2.5rem] h-10 px-2 rounded-xl bg-red-600 text-white text-xl font-black flex items-center justify-center tabular-nums">
                                            {line.quantity}
                                        </span>
                                        <div className="flex-1 min-w-0">
                                            <p className="text-lg sm:text-xl font-black text-slate-900 dark:text-white leading-snug break-words">
                                                {line.name}
                                            </p>
                                            {line.modifiers && line.modifiers.length > 0 && (
                                                <ul className="mt-1 space-y-0.5">
                                                    {line.modifiers.map((m, idx) => {
                                                        const modQty = Number.isInteger(m.quantity) && m.quantity > 1 ? m.quantity : 1
                                                        const modCents = (Number.isFinite(m.priceCents) ? m.priceCents : 0) * modQty
                                                        const tone = classifyCashierModifierTone(m.name)
                                                        const toneTextClass =
                                                            tone === 'exclusion'
                                                                ? 'text-rose-700 dark:text-rose-300 font-bold'
                                                                : tone === 'prep'
                                                                    ? 'text-amber-800 dark:text-amber-300 font-semibold'
                                                                    : 'text-slate-600 dark:text-slate-300 font-medium'
                                                        return (
                                                            <li key={`${m.guid || m.name}-${idx}`} className="text-sm flex justify-between gap-2">
                                                                <span className={`truncate ${toneTextClass}`}>
                                                                    • {modQty > 1 ? `${modQty}× ` : ''}{m.name}
                                                                </span>
                                                                {modCents !== 0 && (
                                                                    <span className="shrink-0 tabular-nums font-semibold text-slate-500 dark:text-slate-400">
                                                                        {modCents > 0 ? '+' : '−'}{formatUsdCents(Math.abs(modCents))}
                                                                    </span>
                                                                )}
                                                            </li>
                                                        )
                                                    })}
                                                </ul>
                                            )}

                                            {(line.needsSalsaChoice || noteAlerts.hasSeparatePackaging || noteAlerts.hasCondimentExactQtyOverride || noteText) && (
                                                <div className="mt-2 flex flex-col items-start gap-1.5">
                                                    {(line.needsSalsaChoice || noteAlerts.hasSeparatePackaging || noteAlerts.hasCondimentExactQtyOverride) && (
                                                        <div className="flex flex-wrap items-center gap-1.5">
                                                            {line.needsSalsaChoice && (
                                                                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg bg-amber-100 dark:bg-amber-950/70 border border-amber-400 dark:border-amber-600 text-amber-950 dark:text-amber-200 text-xs font-black">
                                                                    <AlertTriangle size={13} className="shrink-0 text-amber-600 dark:text-amber-400" />
                                                                    <span>{t('drive_thru.kore_cashier_fs_needs_salsa_badge')}</span>
                                                                </span>
                                                            )}
                                                            {noteAlerts.hasSeparatePackaging && (
                                                                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg bg-amber-100 dark:bg-amber-950/70 border-2 border-amber-400 dark:border-amber-600 text-amber-950 dark:text-amber-100 text-xs font-black">
                                                                    <span>{t('drive_thru.kore_cashier_fs_separate_pack_badge')}</span>
                                                                </span>
                                                            )}
                                                            {noteAlerts.hasCondimentExactQtyOverride && (
                                                                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg bg-amber-400 dark:bg-amber-500 text-slate-950 border border-amber-600 text-xs font-black shadow-2xs">
                                                                    <span>{t('drive_thru.kore_cashier_fs_exact_qty_note_alert')}</span>
                                                                </span>
                                                            )}
                                                        </div>
                                                    )}

                                                    {noteText && (
                                                        <div
                                                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl border text-xs sm:text-sm font-extrabold ${
                                                                noteAlerts.hasCondimentExactQtyOverride
                                                                    ? 'bg-amber-50 dark:bg-amber-950/60 border-2 border-amber-400 dark:border-amber-600 text-amber-950 dark:text-amber-100'
                                                                    : 'bg-sky-50 dark:bg-sky-950/50 border-sky-300 dark:border-sky-700 text-sky-900 dark:text-sky-200'
                                                            }`}
                                                        >
                                                            <span>{t('drive_thru.kore_note')}:</span>
                                                            <span className="break-words">{noteText}</span>
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                        <span className="shrink-0 text-lg sm:text-xl font-black tabular-nums text-slate-900 dark:text-white">
                                            {formatUsdCents(line.lineTotalCents)}
                                        </span>
                                    </div>
                                </div>
                            )
    }

    return (
        <div className="relative overflow-hidden rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-2xs flex flex-col min-h-[460px]">
            {/* Cabecera limpia sobre fondo claro (estándar nativo SM TEG) */}
            <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
                <div className="flex items-center gap-3 min-w-0">
                    <div
                        className={`rounded-xl p-2.5 border shrink-0 ${
                            isDriverPickup
                                ? 'bg-sky-50 dark:bg-sky-950/40 text-sky-600 dark:text-sky-400 border-sky-200 dark:border-sky-900/60'
                                : 'bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border-red-200 dark:border-red-900/60'
                        }`}
                    >
                        {isDriverPickup ? <Truck size={20} /> : <ShoppingBag size={20} />}
                    </div>
                    <div className="min-w-0">
                        <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-red-600 dark:text-red-400">
                            {t('drive_thru.kore_brand')}
                        </p>
                        <h3 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white leading-tight truncate">
                            {isDriverPickup ? t('drive_thru.kore_driver_title') : t('drive_thru.kore_ticket_title')}
                        </h3>
                        {customerStoreName && (
                            <p className="text-xs font-medium text-slate-500 dark:text-slate-400 truncate">
                                {customerStoreName}
                            </p>
                        )}
                    </div>
                </div>
                <div className="shrink-0">
                    {status === 'confirmed' && (
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600 text-white px-3 py-1.5 text-xs sm:text-sm font-black shadow-2xs animate-in zoom-in-50 duration-300">
                            <CheckCircle2 size={15} /> {t('drive_thru.kore_order_confirmed')}
                        </span>
                    )}
                    {status === 'cancelled' && (
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-600 text-white px-3 py-1.5 text-xs sm:text-sm font-black shadow-2xs animate-in zoom-in-50 duration-300">
                            <XCircle size={15} /> {t('drive_thru.kore_order_cancelled')}
                        </span>
                    )}
                    {status === 'building' && (
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 px-3 py-1.5 text-xs font-bold">
                            {active ? (
                                <span className="h-2 w-2 rounded-full bg-red-600 animate-pulse" aria-hidden="true" />
                            ) : isDriverPickup ? (
                                <Truck size={14} />
                            ) : (
                                <ShoppingBag size={14} />
                            )}
                            <span>{t('drive_thru.kore_order_building')}</span>
                        </span>
                    )}
                </div>
            </div>

            {/* Banner de motivo de cancelación (ej. redirección EBT al comedor) */}
            {status === 'cancelled' && cancelReasonText && (
                <div className="px-4 sm:px-5 py-2 bg-rose-50 dark:bg-rose-950/40 border-b border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-800 dark:text-rose-200">
                    {t('drive_thru.kore_cashier_fs_cancel_reason_label', { reason: cancelReasonText })}
                </div>
            )}

            {/* Contenido principal: Loader / Recolección de repartidor / Líneas de orden */}
            <div className={`relative flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-2.5 ${status === 'cancelled' ? 'opacity-65' : ''}`}>
                {loading ? (
                    <SurpriseLoader size="sm" message={t('drive_thru.kore_order_building')} />
                ) : isDriverPickup ? (
                    <div className="space-y-3">
                        <div className="rounded-2xl border border-sky-200 dark:border-sky-800 bg-sky-50/70 dark:bg-sky-950/35 p-3.5 flex items-center justify-between gap-3 flex-wrap">
                            <div className="flex items-center gap-2.5 flex-wrap">
                                <span className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-sm font-black shadow-2xs ${platformBadgeClasses(rawPlatform)}`}>
                                    <Truck size={16} />
                                    <span>{platformLabel}</span>
                                </span>
                                <span className="inline-flex items-center gap-1 rounded-xl bg-amber-400 px-3 py-1.5 text-sm font-black text-slate-950 border border-amber-500 shadow-2xs">
                                    <MapPin size={15} />
                                    <span>{t('drive_thru.kore_driver_window2_badge')}</span>
                                </span>
                                <span className="text-sm font-bold text-sky-800 dark:text-sky-200">
                                    {t('drive_thru.kore_driver_orders_count', { count: pickupOrders.length })}
                                </span>
                            </div>
                            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                                {t('drive_thru.kore_driver_subtitle')}
                            </p>
                        </div>

                        {status !== 'cancelled' && (
                            <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2 text-xs font-bold text-amber-900 dark:text-amber-200 flex items-center gap-2">
                                <ShieldCheck size={15} className="text-amber-600 dark:text-amber-400 shrink-0" />
                                <span>{t('drive_thru.kore_driver_window2_banner')}</span>
                            </div>
                        )}

                        {pickupOrders.length === 0 ? (
                            <div className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                                {t('drive_thru.kore_driver_empty')}
                            </div>
                        ) : (
                            <ol className="space-y-2.5">
                                {pickupOrders.map((po: KoreDriverPickupOrder, idx: number) => {
                                    const code = typeof po.orderCode === 'string' ? po.orderCode.trim() : ''
                                    const badgeSpec = driverLookupBadgeSpec(po.lookupStatus)
                                    const rawTicket = typeof po.matchedDisplayNumber === 'string' ? po.matchedDisplayNumber.replace(/^#+/, '').trim() : ''
                                    const piecesCount = typeof po.itemsCount === 'number' && Number.isFinite(po.itemsCount) && po.itemsCount > 0 ? Math.round(po.itemsCount) : null
                                    const matchedPlat =
                                        typeof po.matchedPlatform === 'string' && po.matchedPlatform.trim() && po.matchedPlatform.trim().toLowerCase() !== rawPlatform.toLowerCase()
                                            ? po.matchedPlatform.trim()
                                            : null
                                    return (
                                        <li
                                            key={`${po.customerName}-${code}-${idx}`}
                                            className="rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 px-3.5 py-3 flex items-start gap-3 animate-in slide-in-from-left-3 fade-in duration-200"
                                        >
                                            <span className="shrink-0 w-10 h-10 rounded-xl bg-sky-600 text-white text-xl font-black flex items-center justify-center tabular-nums mt-0.5">
                                                {idx + 1}
                                            </span>
                                            <div className="flex-1 min-w-0">
                                                <div className="flex items-center justify-between gap-2 flex-wrap">
                                                    <p className="text-lg sm:text-xl font-black text-slate-900 dark:text-white leading-snug break-words">
                                                        {po.customerName}
                                                    </p>
                                                    {badgeSpec && (
                                                        <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-black tracking-wide ${badgeSpec.classes}`}>
                                                            {t(badgeSpec.i18nKey)}
                                                        </span>
                                                    )}
                                                </div>
                                                <div className="mt-1.5 flex items-center gap-2 flex-wrap text-xs font-semibold text-slate-600 dark:text-slate-300">
                                                    <span className="inline-flex items-center gap-1">
                                                        <Hash size={12} className="text-sky-600 dark:text-sky-400 shrink-0" />
                                                        <span>
                                                            {code
                                                                ? t('drive_thru.kore_driver_code', { code })
                                                                : t('drive_thru.kore_driver_no_code')}
                                                        </span>
                                                    </span>
                                                    {rawTicket && (
                                                        <span className="inline-flex items-center rounded-lg bg-sky-100 dark:bg-sky-950/60 border border-sky-300 dark:border-sky-700 px-2 py-0.5 text-sky-900 dark:text-sky-200 font-bold tabular-nums">
                                                            {t('drive_thru.kore_driver_ticket_num', { num: rawTicket })}
                                                        </span>
                                                    )}
                                                    {piecesCount !== null && (
                                                        <span className="inline-flex items-center gap-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 px-2 py-0.5 text-slate-700 dark:text-slate-200 font-bold tabular-nums">
                                                            <Package size={12} className="text-slate-500 dark:text-slate-400 shrink-0" />
                                                            <span>{t('drive_thru.kore_driver_pieces', { count: piecesCount })}</span>
                                                        </span>
                                                    )}
                                                    {po.packedAndSealed === true && (
                                                        <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-100 dark:bg-emerald-950/60 border border-emerald-300 dark:border-emerald-700 px-2 py-0.5 text-emerald-900 dark:text-emerald-200 font-bold">
                                                            <ShieldCheck size={12} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                                                            <span>{t('drive_thru.kore_driver_sealed')}</span>
                                                        </span>
                                                    )}
                                                    {matchedPlat && (
                                                        <span className="inline-flex items-center rounded-lg bg-slate-200 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 px-2 py-0.5 text-slate-800 dark:text-slate-200 font-bold">
                                                            {matchedPlat}
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                        </li>
                                    )
                                })}
                            </ol>
                        )}

                        {pickup?.notes && (
                            <div className="inline-flex items-center gap-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 px-3 py-1.5 text-xs sm:text-sm font-bold text-amber-950 dark:text-amber-200">
                                <span>{t('drive_thru.kore_note')}:</span>
                                <span className="break-words">{pickup.notes}</span>
                            </div>
                        )}

                        {status === 'confirmed' && pickupOrders.length > 0 && (
                            <div className="rounded-2xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-300 dark:border-emerald-700 px-4 py-2.5 text-sm font-bold text-emerald-900 dark:text-emerald-200 flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-2">
                                    <CheckCircle2 size={18} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                                    <span>{t('drive_thru.kore_driver_pull_forward')}</span>
                                </div>
                                <span className="inline-flex items-center gap-1 rounded-lg bg-amber-400 px-2.5 py-1 text-xs font-black text-slate-950 border border-amber-500">
                                    <MapPin size={13} />
                                    <span>{t('drive_thru.kore_driver_window2_badge')}</span>
                                </span>
                            </div>
                        )}
                    </div>
                ) : (
                    <>
                        {order.lines.length === 0 && ghosts.length === 0 && (
                            <div className="h-full min-h-[220px] flex flex-col items-center justify-center text-center text-slate-500 dark:text-slate-400 gap-3">
                                <ShoppingBag size={44} className="text-slate-300 dark:text-slate-700" />
                                <p className="text-base font-semibold max-w-xs">{t('drive_thru.kore_ticket_empty')}</p>
                            </div>
                        )}

                        {hasMultiSubOrders
                            ? subOrderGroups.map(group => {
                                  const grpDisc =
                                      typeof group.totals.discountCents === 'number' &&
                                      Number.isFinite(group.totals.discountCents) &&
                                      group.totals.discountCents > 0
                                          ? Math.round(group.totals.discountCents)
                                          : 0
                                  return (
                                      <div
                                          key={`ticket-sub-${group.subOrder}`}
                                          className="space-y-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/30 p-2.5"
                                      >
                                          <div className="flex items-center justify-between gap-2 flex-wrap px-1">
                                              <div className="flex items-center gap-1.5">
                                                  <span className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-black tracking-wide ${subOrderBadgeClass(group.subOrder)}`}>
                                                      {t('drive_thru.kore_cashier_fs_suborder_header', { num: group.subOrder })}
                                                  </span>
                                                  {group.isActive && (
                                                      <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
                                                          · {t('drive_thru.kore_cashier_fs_suborder_active_badge')}
                                                      </span>
                                                  )}
                                              </div>
                                              <div className="flex items-center gap-2 text-[11px] font-bold text-slate-600 dark:text-slate-300 tabular-nums">
                                                  <span>{t('drive_thru.kore_subtotal')}: {formatUsdCents(group.totals.subtotalCents + grpDisc)}</span>
                                                  {grpDisc > 0 && <span className="text-emerald-700 dark:text-emerald-400">−{formatUsdCents(grpDisc)}</span>}
                                                  <span>{t('drive_thru.kore_tax')}: {formatUsdCents(group.totals.taxCents)}</span>
                                                  <span className="text-slate-900 dark:text-white font-black">{formatUsdCents(group.totals.totalCents)}</span>
                                              </div>
                                          </div>
                                          {group.lines.length === 0 ? (
                                              <p className="text-xs font-medium text-slate-500 dark:text-slate-400 px-1 py-2">
                                                  {t('drive_thru.kore_cashier_fs_suborder_waiting')}
                                              </p>
                                          ) : (
                                              <div className="space-y-2">{group.lines.map(renderTicketLine)}</div>
                                          )}
                                      </div>
                                  )
                              })
                            : order.lines.map(renderTicketLine)}

                        {ghosts.map(g => (
                            <div
                                key={`ghost-${g.line.lineId}-${g.expiresAt}`}
                                className="rounded-2xl px-3.5 py-2.5 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 animate-out fade-out duration-1000 fill-mode-forwards"
                            >
                                <div className="flex items-center gap-3 line-through decoration-rose-500 decoration-2 text-rose-700 dark:text-rose-300">
                                    <span className="shrink-0 min-w-[2.5rem] h-10 px-2 rounded-xl bg-rose-200 dark:bg-rose-900/60 text-xl font-black flex items-center justify-center tabular-nums">
                                        {g.line.quantity}
                                    </span>
                                    <p className="flex-1 min-w-0 text-lg font-black truncate">{g.line.name}</p>
                                    <span className="shrink-0 text-lg font-black tabular-nums">
                                        {formatUsdCents(g.line.lineTotalCents)}
                                    </span>
                                </div>
                            </div>
                        ))}
                    </>
                )}
            </div>

            {/* Pie de totales (estándar nativo SM TEG: bg-slate-100 dark:bg-slate-800/90 border-t-2) */}
            <div className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-t-2 border-slate-300 dark:border-slate-700 px-5 py-4 space-y-1.5">
                <div className="flex justify-between text-sm sm:text-base text-slate-600 dark:text-slate-300">
                    <span>
                        {t('drive_thru.kore_subtotal')} · {t('drive_thru.kore_items_count', { count: itemCount })}
                    </span>
                    <span className="tabular-nums font-bold text-slate-900 dark:text-white">
                        {formatUsdCents(grossSubtotalCents)}
                    </span>
                </div>
                {discountCents > 0 && (
                    <div className="flex justify-between items-center text-sm sm:text-base text-emerald-700 dark:text-emerald-400">
                        <span className="inline-flex items-center gap-2 font-semibold">
                            <span className="rounded-md bg-amber-100 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700 px-1.5 py-0.5 text-[11px] font-black uppercase tracking-wide text-amber-900 dark:text-amber-200">
                                {promoLabel}
                            </span>
                            <span>{t('drive_thru.kore_promo_discount')}</span>
                        </span>
                        <span className="tabular-nums font-black">
                            −{formatUsdCents(discountCents)}
                        </span>
                    </div>
                )}
                <div className="flex justify-between text-sm sm:text-base text-slate-600 dark:text-slate-300">
                    <span>
                        {t('drive_thru.kore_tax')}
                        {ratePct !== null && ` (${ratePct.toFixed(2)}%)`}
                        {taxIsEstimate && (
                            <span className="ml-2 rounded-md bg-amber-100 dark:bg-amber-950/70 border border-amber-300 dark:border-amber-700 px-1.5 py-0.5 text-[11px] font-bold uppercase tracking-wide text-amber-900 dark:text-amber-200">
                                {t('drive_thru.kore_tax_estimated')}
                            </span>
                        )}
                    </span>
                    <span className="tabular-nums font-bold text-slate-900 dark:text-white">
                        {formatUsdCents(totals.taxCents)}
                    </span>
                </div>
                <div className="flex justify-between items-end pt-1">
                    <span className="text-xl font-black uppercase tracking-wide text-slate-900 dark:text-white">
                        {t('drive_thru.kore_total')}
                    </span>
                    <span className="text-3xl sm:text-4xl font-black tabular-nums text-emerald-700 dark:text-emerald-400">
                        {formatUsdCents(totals.totalCents)}
                    </span>
                </div>
            </div>
        </div>
    )
}
