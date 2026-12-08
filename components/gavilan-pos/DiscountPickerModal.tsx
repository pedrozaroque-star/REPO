/**
 * @module components/gavilan-pos/DiscountPickerModal
 * @description Selector táctil de Descuentos Oficiales para la caja de Gavilan POS (sin PIN de gerente,
 *              100% auditado bajo la cuenta de la cajera activa).
 *
 * @businessRules
 * - Basado en auditoría de 12 meses (`584,291` tickets en `sales_discounts_log`) + reglas exactas de ToastWeb:
 *   * Por Cuenta (`CHECK`): `Employee Discount` (50%), `First Responder` (50%), `25% Off - Catering` (25%), `Manager Comp.` (100%, motivo obligatorio).
 *   * Por Platillo (`ITEM`): `Senior Discount` (15%), `Free Large Drink` ($3.59 máx. 1 bebida), `Manager Comp.` (100%, motivo obligatorio).
 *   * Automático Martes: `Taco Tuesday` (13.1% -> $1.99 en los 9 tacos regulares exactos de ToastWeb; banner informativo).
 * - Excluidos definitivamente: `Buy One Get One`, `Buy Two Get One`, `Free Flan/Cheesecake Slice`, `Open %`/`Open $` de Rialto y descuentos sin uso.
 * - `discountGiftCards = false`: las líneas de Tarjeta de Regalo (`8627...`) jamás aparecen como elegibles.
 * - Motivos obligatorios de `Manager Comp.` (exactos de ToastWeb): `Guest Satisfaction`, `Employee Reward`, `Dislike`, `Other`.
 * - Sin PIN de gerente: se aplica directo y dispara registro de auditoría en `POST /api/gavilan-pos/manager-approval` (`LOG_CASHIER_DISCOUNT`).
 *
 * @dataFlow
 * - `CashierRegister` → abre `DiscountPickerModal` → `onApply(AppliedDiscount)` → `computeOrderDiscountMath` + bitácora `gavilan_pos_discount_approvals`.
 *
 * @notes
 * - Diseño nativo SM TEG claro (cero cabeceras oscuras tipo IA, cero botones arcoíris).
 * - Si hay solo 1 platillo elegible en el carrito, `Senior Discount` y `Free Large Drink` se aplican en 1 solo toque.
 */
'use client'

import React, { useMemo, useState } from 'react'
import { ArrowLeft, BadgePercent, Check, Tag, Trash2, UserCheck, X } from 'lucide-react'
import {
    MANUAL_POS_DISCOUNTS,
    MANAGER_COMP_REASONS,
    lineTotal,
    type AppliedDiscount,
    type ManagerCompReasonCode,
    type PosDiscountDefinition,
    type RegisterCartLine,
} from '@/lib/gavilan-pos/register-layout'
import { computeOrderDiscountMath, isGiftCardCartLine } from '@/lib/gavilan-pos/pos-engine'

const money = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`

function isLikelyLargeDrink(line: RegisterCartLine): boolean {
    const n = line.name.toLowerCase()
    return (line.family === 'bebidas' || /\b(drink|soda|agua|horchata|jamaica|tamarindo|pina|piña|coke|sprite|fanta|lemonade|tea)\b/i.test(n)) && /\b(large|lrg|grande|32\s*oz)\b/i.test(n)
}

export interface DiscountPickerModalProps {
    cart: RegisterCartLine[]
    selectedLineId: string | null
    appliedDiscount: AppliedDiscount | null
    activeCashierName: string
    tacoTuesdayActive: boolean
    storeNumber: number
    orderNumber: number
    isEs: boolean
    tr: (k: string, o?: Record<string, unknown>) => string
    onApply: (d: AppliedDiscount) => void
    onClear: () => void
    onClose: () => void
}

export default function DiscountPickerModal(props: DiscountPickerModalProps) {
    const {
        cart,
        selectedLineId,
        appliedDiscount,
        activeCashierName,
        tacoTuesdayActive,
        storeNumber,
        orderNumber,
        isEs,
        tr,
        onApply,
        onClear,
        onClose,
    } = props

    const eligibleLines = useMemo(() => cart.filter(l => !isGiftCardCartLine(l)), [cart])
    const checkDiscounts = useMemo(() => MANUAL_POS_DISCOUNTS.filter(d => d.scope === 'CHECK'), [])
    const itemDiscounts = useMemo(() => MANUAL_POS_DISCOUNTS.filter(d => d.scope === 'ITEM'), [])

    const [stepDef, setStepDef] = useState<PosDiscountDefinition | null>(null)
    const [pickedIds, setPickedIds] = useState<string[]>([])
    const [pickedReason, setPickedReason] = useState<ManagerCompReasonCode | null>(null)

    const operatorDisplay = activeCashierName.trim() || (isEs ? 'Cajera Activa' : 'Active Cashier')

    const fireAuditLog = (discount: AppliedDiscount, targetNames: string[]) => {
        if (typeof navigator !== 'undefined' && !navigator.onLine) return
        try {
            const token = typeof window !== 'undefined' ? window.localStorage.getItem('teg_token') : null
            const headers: Record<string, string> = { 'Content-Type': 'application/json' }
            if (token && token !== 'null' && token !== 'undefined') headers.Authorization = `Bearer ${token}`
            void fetch('/api/gavilan-pos/manager-approval', {
                method: 'POST',
                credentials: 'include',
                headers,
                signal: AbortSignal.timeout(10_000),
                body: JSON.stringify({
                    action: 'LOG_CASHIER_DISCOUNT',
                    approvalType: discount.type,
                    discountPct: discount.pct,
                    fixedAmount: discount.fixedAmount || 0,
                    cashierName: discount.approverName,
                    reasonCode: discount.reasonCode || null,
                    reasonLabel: discount.reasonLabel || null,
                    targetItems: targetNames.slice(0, 6).join(', '),
                    storeNumber,
                    clientOrderId: `ORDER-${storeNumber}-${orderNumber}`,
                }),
            }).catch(() => {
                // Non-blocking audit telemetry; order payload also persists discount_amount, discount_reason & operator name
            })
        } catch {
            // Offline/network safe
        }
    }

    const commitDiscount = (
        def: PosDiscountDefinition,
        targetLineIds: string[],
        reasonCode: ManagerCompReasonCode | null
    ) => {
        const reasonObj = reasonCode ? MANAGER_COMP_REASONS.find(r => r.code === reasonCode) : null
        const discount: AppliedDiscount = {
            type: def.type,
            pct: def.valueKind === 'PERCENT' ? def.percentage : 0,
            fixedAmount: def.valueKind === 'FIXED' ? def.fixedAmount : 0,
            scope: def.scope,
            targetLineIds: def.scope === 'ITEM' ? targetLineIds : undefined,
            approverName: operatorDisplay,
            reasonCode: reasonObj?.code || null,
            reasonLabel: reasonObj ? (isEs ? reasonObj.labelEs : reasonObj.labelEn) : null,
        }
        const targetNames = def.scope === 'ITEM'
            ? eligibleLines.filter(l => targetLineIds.includes(l.id)).map(l => `${l.qty}x ${l.name}`)
            : []
        onApply(discount)
        fireAuditLog(discount, targetNames)
        onClose()
    }

    const handleSelectDiscount = (def: PosDiscountDefinition) => {
        if (eligibleLines.length === 0) return

        // Direct 1-tap CHECK discounts (Employee 50%, First Responder 50%, 25% Off - Catering)
        if (def.scope === 'CHECK' && !def.requiresReason) {
            commitDiscount(def, [], null)
            return
        }

        // Direct 1-tap ITEM discounts when cart has only 1 eligible item and no reason required
        if (def.scope === 'ITEM' && !def.requiresReason && eligibleLines.length === 1) {
            commitDiscount(def, [eligibleLines[0].id], null)
            return
        }

        // Otherwise open step 2 (item selector and/or Manager Comp. required reason)
        let defaultIds: string[] = []
        if (def.scope === 'ITEM') {
            if (def.type === 'FREE_LARGE_DRINK') {
                const largeDrink = eligibleLines.find(isLikelyLargeDrink)
                const selectedEligible = eligibleLines.find(l => l.id === selectedLineId)
                defaultIds = [largeDrink?.id || selectedEligible?.id || eligibleLines[0].id]
            } else {
                const selectedEligible = eligibleLines.find(l => l.id === selectedLineId)
                defaultIds = selectedEligible ? [selectedEligible.id] : [eligibleLines[0].id]
            }
        }
        setPickedIds(defaultIds)
        setPickedReason(appliedDiscount?.type === def.type ? (appliedDiscount.reasonCode || null) : null)
        setStepDef(def)
    }

    const previewMath = useMemo(() => {
        if (!stepDef) return null
        const draft: AppliedDiscount = {
            type: stepDef.type,
            pct: stepDef.valueKind === 'PERCENT' ? stepDef.percentage : 0,
            fixedAmount: stepDef.valueKind === 'FIXED' ? stepDef.fixedAmount : 0,
            scope: stepDef.scope,
            targetLineIds: stepDef.scope === 'ITEM' ? pickedIds : undefined,
            approverName: operatorDisplay,
            reasonCode: pickedReason,
        }
        return computeOrderDiscountMath(cart, draft, { isTuesday: tacoTuesdayActive, isEs })
    }, [stepDef, pickedIds, pickedReason, operatorDisplay, cart, tacoTuesdayActive, isEs])

    const toggleItemId = (id: string) => {
        if (!stepDef) return
        if (stepDef.type === 'FREE_LARGE_DRINK') {
            setPickedIds([id])
            return
        }
        setPickedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))
    }

    const canCommitStep2 = Boolean(
        stepDef &&
        (stepDef.scope === 'CHECK' || pickedIds.length > 0) &&
        (!stepDef.requiresReason || Boolean(pickedReason))
    )

    const renderDiscountCard = (def: PosDiscountDefinition) => {
        const isCurrent = appliedDiscount?.type === def.type
        return (
            <button
                key={def.type}
                type="button"
                disabled={eligibleLines.length === 0}
                onClick={() => handleSelectDiscount(def)}
                className={`min-h-[64px] px-3 py-2.5 rounded-xl border text-left transition flex items-center justify-between gap-2 cursor-pointer disabled:opacity-40 ${
                    isCurrent
                        ? 'border-red-500 bg-red-50/70 text-slate-950 ring-1 ring-red-500'
                        : 'border-slate-200 bg-white hover:bg-slate-50 hover:border-slate-300 text-slate-900'
                }`}
            >
                <div className="min-w-0">
                    <div className="text-[13.5px] font-bold leading-tight truncate">{tr(def.labelKey)}</div>
                    <div className="text-[11px] text-slate-500 mt-0.5 truncate">
                        {def.scope === 'CHECK' ? tr('discount_scope_check') : tr('discount_scope_item')}
                        {def.requiresReason ? ` · ${isEs ? 'Pide motivo' : 'Reason req.'}` : ''}
                    </div>
                </div>
                <span className={`px-2 py-1 rounded-lg text-[12px] font-extrabold tabular-nums shrink-0 ${
                    isCurrent ? 'bg-red-600 text-white' : 'bg-slate-100 text-slate-800'
                }`}>
                    {def.valueBadge}
                </span>
            </button>
        )
    }

    return (
        <div className="fixed inset-0 z-[85] bg-slate-900/45 flex items-center justify-center p-3 sm:p-4" role="dialog" aria-modal="true" aria-label={tr('discounts_modal_title')}>
            <div className="w-full max-w-lg bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden flex flex-col max-h-[90dvh]">
                {/* Header (Clean SM TEG Light Standard) */}
                <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2 bg-white">
                    <div className="flex items-center gap-2.5 min-w-0">
                        {stepDef ? (
                            <button
                                type="button"
                                onClick={() => setStepDef(null)}
                                className="h-9 w-9 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 flex items-center justify-center shrink-0 cursor-pointer"
                                aria-label={tr('discount_back_btn')}
                            >
                                <ArrowLeft size={16} />
                            </button>
                        ) : (
                            <div className="h-9 w-9 rounded-xl bg-red-50 border border-red-200 text-red-600 flex items-center justify-center shrink-0">
                                <BadgePercent size={18} />
                            </div>
                        )}
                        <div className="min-w-0">
                            <h3 className="text-[16px] font-extrabold text-slate-900 leading-tight truncate">
                                {stepDef ? `${tr(stepDef.labelKey)} (${stepDef.valueBadge})` : tr('discounts_modal_title')}
                            </h3>
                            <p className="text-[11.5px] text-slate-500 truncate">
                                {tr('discounts_modal_subtitle')}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="h-9 w-9 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-600 flex items-center justify-center shrink-0 cursor-pointer"
                        aria-label={tr('cancel')}
                    >
                        <X size={17} />
                    </button>
                </div>

                {/* Body */}
                <div className="p-4 overflow-y-auto space-y-4">
                    {eligibleLines.length === 0 ? (
                        <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-[13px] font-semibold text-amber-900">
                            {tr('discount_no_eligible_items')}
                        </div>
                    ) : !stepDef ? (
                        <>
                            {/* Taco Tuesday Auto-Apply Status */}
                            <div className={`rounded-xl border px-3 py-2 text-[12px] font-semibold flex items-center gap-2 ${
                                tacoTuesdayActive
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                                    : 'bg-slate-50 border-slate-200 text-slate-600'
                            }`}>
                                <Tag size={14} className={tacoTuesdayActive ? 'text-emerald-600 shrink-0' : 'text-slate-400 shrink-0'} />
                                <span>{tacoTuesdayActive ? tr('discount_taco_tuesday_active_banner') : tr('discount_taco_tuesday_inactive_hint')}</span>
                            </div>

                            {/* Section 1: Check-level discounts */}
                            <div className="space-y-2">
                                <div className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500">
                                    {tr('discounts_section_check')}
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                    {checkDiscounts.map(renderDiscountCard)}
                                </div>
                            </div>

                            {/* Section 2: Item-level discounts */}
                            <div className="space-y-2">
                                <div className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500">
                                    {tr('discounts_section_item')}
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                    {itemDiscounts.map(renderDiscountCard)}
                                </div>
                            </div>
                        </>
                    ) : (
                        <div className="space-y-4">
                            {/* Item picker for ITEM-scope discounts */}
                            {stepDef.scope === 'ITEM' && (
                                <div className="space-y-2">
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="text-[12px] font-bold text-slate-700">
                                            {stepDef.type === 'FREE_LARGE_DRINK'
                                                ? tr('discount_select_single_drink_title')
                                                : tr('discount_select_items_title')}
                                        </span>
                                        {stepDef.type !== 'FREE_LARGE_DRINK' && (
                                            <div className="flex items-center gap-1.5">
                                                <button
                                                    type="button"
                                                    onClick={() => setPickedIds(eligibleLines.map(l => l.id))}
                                                    className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-bold text-slate-700 cursor-pointer"
                                                >
                                                    {tr('discount_select_all_items')}
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => setPickedIds([])}
                                                    className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-bold text-slate-600 cursor-pointer"
                                                >
                                                    {tr('discount_select_none_items')}
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                    <div className="space-y-1.5 max-h-52 overflow-y-auto pr-0.5">
                                        {eligibleLines.map(line => {
                                            const checked = pickedIds.includes(line.id)
                                            const lt = lineTotal(line)
                                            const estOff = stepDef.valueKind === 'FIXED'
                                                ? Math.min(stepDef.fixedAmount, lt)
                                                : Math.round(((lt * stepDef.percentage) / 100) * 100) / 100
                                            return (
                                                <button
                                                    key={line.id}
                                                    type="button"
                                                    onClick={() => toggleItemId(line.id)}
                                                    className={`w-full min-h-[48px] px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-left cursor-pointer transition ${
                                                        checked
                                                            ? 'border-red-500 bg-red-50/70 text-slate-950'
                                                            : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-800'
                                                    }`}
                                                >
                                                    <div className="flex items-center gap-2.5 min-w-0">
                                                        <span className={`h-5 w-5 rounded-md border flex items-center justify-center shrink-0 ${
                                                            checked ? 'bg-red-600 border-red-600 text-white' : 'border-slate-300 bg-white'
                                                        }`}>
                                                            {checked && <Check size={13} strokeWidth={3} />}
                                                        </span>
                                                        <div className="min-w-0">
                                                            <div className="text-[13px] font-bold truncate">
                                                                {line.qty > 1 ? `${line.qty}× ` : ''}{line.name}
                                                            </div>
                                                            <div className="text-[11px] text-slate-500 tabular-nums">
                                                                {money(lt)}
                                                            </div>
                                                        </div>
                                                    </div>
                                                    <span className={`text-[12.5px] font-extrabold tabular-nums shrink-0 ${checked ? 'text-red-700' : 'text-slate-400'}`}>
                                                        −{money(estOff)}
                                                    </span>
                                                </button>
                                            )
                                        })}
                                    </div>
                                </div>
                            )}

                            {/* Required ToastWeb Discount Reason for Manager Comp. */}
                            {stepDef.requiresReason && (
                                <div className="space-y-2">
                                    <div className="text-[12px] font-bold text-slate-700">
                                        {tr('discount_select_reason_title')}
                                    </div>
                                    <div className="grid grid-cols-2 gap-2">
                                        {MANAGER_COMP_REASONS.map(r => {
                                            const active = pickedReason === r.code
                                            return (
                                                <button
                                                    key={r.code}
                                                    type="button"
                                                    onClick={() => setPickedReason(r.code)}
                                                    className={`min-h-[48px] px-3 py-2 rounded-xl border text-[13px] font-bold text-left transition cursor-pointer flex items-center justify-between gap-2 ${
                                                        active
                                                            ? 'border-red-600 bg-red-600 text-white'
                                                            : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-800'
                                                    }`}
                                                >
                                                    <span className="leading-snug">{isEs ? r.labelEs : r.labelEn}</span>
                                                    {active && <Check size={15} className="shrink-0" />}
                                                </button>
                                            )
                                        })}
                                    </div>
                                    {!pickedReason && (
                                        <p className="text-[11.5px] font-semibold text-amber-700">
                                            {tr('discount_reason_required_hint')}
                                        </p>
                                    )}
                                </div>
                            )}
                        </div>
                    )}
                </div>

                {/* Footer */}
                <div className="px-4 py-3 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-slate-600">
                        <UserCheck size={14} className="text-slate-500 shrink-0" />
                        <span>{tr('discount_logged_as', { name: operatorDisplay })}</span>
                    </div>
                    <div className="flex items-center gap-2">
                        {appliedDiscount && !stepDef && (
                            <button
                                type="button"
                                onClick={() => { onClear(); onClose() }}
                                className="min-h-[42px] px-3 rounded-xl border border-slate-300 bg-white hover:bg-rose-50 hover:border-rose-300 text-rose-700 text-[12.5px] font-bold inline-flex items-center gap-1.5 cursor-pointer"
                            >
                                <Trash2 size={14} />
                                <span>{tr('discount_clear_btn')}</span>
                            </button>
                        )}
                        {stepDef && (
                            <button
                                type="button"
                                disabled={!canCommitStep2}
                                onClick={() => commitDiscount(stepDef, pickedIds, pickedReason)}
                                className="min-h-[44px] px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-[13.5px] font-extrabold disabled:opacity-40 cursor-pointer transition"
                            >
                                {previewMath && previewMath.manualDiscountAmount > 0
                                    ? tr('discount_apply_savings', { amount: money(previewMath.manualDiscountAmount) })
                                    : tr('discount_apply_btn')}
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    )
}
