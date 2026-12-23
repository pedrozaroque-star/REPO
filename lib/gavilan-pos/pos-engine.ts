/**
 * @module lib/gavilan-pos/pos-engine
 * @description Motor isomórfico Wave 3 ("Toast Killer") de reglas de negocio, seguridad anti-fraude,
 *              propinas pre-impuesto, EBT CalFresh RMP (13 sucursales Condado LA), Gift Cards `8627...`,
 *              tope Offline SAF, cumplimiento laboral California (§512 / §226.7), RBAC estricto por puesto
 *              ponchado, consolidación de ítems, Reporte Z completo de 16 secciones, Resumen de Ventas
 *              de 11 tarjetas + 24 horas (6 AM–5 AM) y flota/contratos Toast Exit de Tacos Gavilan.
 *
 * @businessRules
 * - **Propinas ToastWeb Live (Pre-Tax, Dual Mode)**:
 *   * `preTaxSubtotal < $8.00`: botones `$2.00 / $1.50 / $1.00`, default `NO_TIP`.
 *   * `preTaxSubtotal >= $8.00`: botones `25% / 20% / 18%` sobre subtotal pre-tax, default `NO_TIP`.
 *   * Aprobación gerencial obligatoria si `tip >= $40.00` O `tipPct >= 300%`.
 * - **Blindaje Fraude & Riesgo**:
 *   * `discountGiftCards = false` estricto (prohibido descontar venta/carga de Gift Cards `8627...`, rango `$5–$250`).
 *   * Tope Offline Store-and-Forward (SAF): `$75.00` por defecto (configurable; exige PIN gerencial para excederlo).
 *   * EBT CalFresh RMP: habilitado SOLO en las 13 sucursales de LA County (`#1 Rialto` y `#9 Santa Ana` bloqueadas),
 *     bloqueado en modo offline por regulación USDA FNS, `0.00%` Sales Tax sobre porción EBT (CDTFA Reg. 1603).
 *   * Petición Especial (`PETICIÓN ESPECIAL`) con precio abierto: exige PIN gerencial si precio `> $15.00`.
 *   * Umbral de firma e impresión automática: `$100.00 USD`.
 * - **Cumplimiento California (`Labor Code §512 / §226.7`)**:
 *   * `LUNCH`: mínimo obligatorio `30 min` sin goce (candado duro impide regresar antes de 30m 00s).
 *   * `BREAK`: `10 min` pagado.
 *   * Alertas preventivas de 5.ª hora: `4h 15m` aviso, `4h 30m` urgente, `4h 45m` bloqueo preventivo.
 * - **Z-Report Completo (16/16 Secciones ON)**:
 *   * Incluye las 12 activas en Toast + activa las 4 críticas apagadas en Toast (`CASH_OVER_SHORT`,
 *     `TOTAL_REMOVAL`, `LABOR`, `EMPLOYEE_SIGNATURE`).
 * - **Día Laboral**: `06:00 AM – 05:59 AM` `America/Los_Angeles`; Turno PM inicia `05:00 PM`.
 * - **Marca y Moneda**: Estrictamente `Tacos Gavilan`, `USD` únicamente.
 *
 * @dataFlow
 * - Consumido por `CashierRegister.tsx`, `app/gavilan-pos/terminal/page.tsx`, `ZReportModal.tsx`,
 *   `CheckLookupRefundModal.tsx`, `app/gavilan-pos/cfd/page.tsx`, `app/gavilan-pos/kiosk/page.tsx`,
 *   `app/gavilan-pos/reports/page.tsx` y `lib/gavilan-pos/escpos-builder.ts`.
 */

import {
    type RegisterCartLine,
    type RegisterLineModifier,
    type AppliedDiscount,
    OFFICIAL_POS_DISCOUNTS,
    MANAGER_COMP_REASONS,
    isTacoTuesdayEligibleItem,
    lineUnitPrice,
    lineTotal,
    normalizeText,
} from '@/lib/gavilan-pos/register-layout'
import { computeShiftXReport, getStoreTaxRatePct, type ShiftXReportOrderInput, type ShiftXReportCashEventInput } from '@/lib/gavilan-pos/kds-drivethru'
import { getCaliforniaBusinessDate } from '@/lib/business-date'

const r2 = (n: number): number => Math.round((Number.isFinite(n) ? n : 0) * 100) / 100

// =============================================================================
// 1. EXACT TOASTWEB LIVE TIPPING ENGINE (PRE-TAX, DUAL MODE <$8 vs >=$8)
// =============================================================================
/** Master switch corporativo: oculta toda UI de propinas mientras Tacos Gavilan no maneje propinas (poner en `true` para reactivar). */
export const GAVILAN_POS_TIPS_ENABLED = false
export const TIP_DUAL_THRESHOLD_USD = 8.0
export const TIP_APPROVAL_DOLLAR_THRESHOLD = 40.0
export const TIP_APPROVAL_PCT_THRESHOLD = 300.0
export const CARD_SIGNATURE_RECEIPT_THRESHOLD_USD = 100.0
export const DEFAULT_OFFLINE_SAF_LIMIT_USD = 75.0
export const SPECIAL_REQUEST_PIN_THRESHOLD_USD = 15.0
export const GIFT_CARD_MIN_USD = 5.0
export const GIFT_CARD_MAX_USD = 250.0
export const GIFT_CARD_PREFIX = '8627'

export interface TipPresetOption {
    id: string
    label: string
    subLabel?: string
    amount: number
    pct?: number
    isNoTip?: boolean
}

/**
 * Computes exact ToastWeb live pre-tax dual-mode tipping presets:
 * - preTaxSubtotal < $8.00 => $2.00 / $1.50 / $1.00 (plus NO_TIP default)
 * - preTaxSubtotal >= $8.00 => 25% / 20% / 18% (plus NO_TIP default)
 */
export function computeTipPresets(preTaxSubtotal: number): {
    mode: 'DOLLARS' | 'PERCENTAGES'
    defaultOptionId: 'NO_TIP'
    options: TipPresetOption[]
} {
    const safeSub = Math.max(0, r2(preTaxSubtotal))
    if (safeSub < TIP_DUAL_THRESHOLD_USD) {
        return {
            mode: 'DOLLARS',
            defaultOptionId: 'NO_TIP',
            options: [
                { id: 'TIP_D2', label: '$2.00', amount: 2.0 },
                { id: 'TIP_D150', label: '$1.50', amount: 1.5 },
                { id: 'TIP_D1', label: '$1.00', amount: 1.0 },
                { id: 'NO_TIP', label: 'No Tip', amount: 0, isNoTip: true },
            ],
        }
    }
    const p25 = r2(safeSub * 0.25)
    const p20 = r2(safeSub * 0.2)
    const p18 = r2(safeSub * 0.18)
    return {
        mode: 'PERCENTAGES',
        defaultOptionId: 'NO_TIP',
        options: [
            { id: 'TIP_25', label: '25%', subLabel: `$${p25.toFixed(2)}`, amount: p25, pct: 25 },
            { id: 'TIP_20', label: '20%', subLabel: `$${p20.toFixed(2)}`, amount: p20, pct: 20 },
            { id: 'TIP_18', label: '18%', subLabel: `$${p18.toFixed(2)}`, amount: p18, pct: 18 },
            { id: 'NO_TIP', label: 'No Tip', amount: 0, isNoTip: true },
        ],
    }
}

export interface TipApprovalCheck {
    tipAmount: number
    tipPct: number
    requiresManagerPin: boolean
    reason: 'AMOUNT_THRESHOLD' | 'PCT_THRESHOLD' | 'OK'
}

/**
 * Enforces live ToastWeb high-tip guard: requires Manager PIN if tip >= $40.00 OR >= 300% of pre-tax subtotal.
 * Zero-division safe when preTaxSubtotal === 0.
 */
export function evaluateTipApproval(tipAmount: number, preTaxSubtotal: number): TipApprovalCheck {
    const tip = Math.max(0, r2(tipAmount))
    const sub = Math.max(0, r2(preTaxSubtotal))
    const tipPct = sub > 0 ? r2((tip / sub) * 100) : tip > 0 ? 999 : 0

    if (tip >= TIP_APPROVAL_DOLLAR_THRESHOLD) {
        return { tipAmount: tip, tipPct, requiresManagerPin: true, reason: 'AMOUNT_THRESHOLD' }
    }
    if (tip > 0 && tipPct >= TIP_APPROVAL_PCT_THRESHOLD) {
        return { tipAmount: tip, tipPct, requiresManagerPin: true, reason: 'PCT_THRESHOLD' }
    }
    return { tipAmount: tip, tipPct, requiresManagerPin: false, reason: 'OK' }
}

// =============================================================================
// 2. EBT CALFRESH RMP — 13 LA COUNTY STORES ONLY + USDA FNS OFFLINE BLOCK
// =============================================================================
/** Confirmed in accounting_sales_packets: 13 LA County stores accept EBT; #1 Rialto and #9 Santa Ana have $0.00 EBT. */
export const EBT_DISABLED_STORES = new Set<number>([1, 9])
export const EBT_ENABLED_STORES = new Set<number>([3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16])

export function isStoreEbtEnabled(storeNumber: number): boolean {
    return EBT_ENABLED_STORES.has(Number(storeNumber))
}

export interface EbtEligibilityResult {
    allowed: boolean
    reasonCode: 'OK' | 'STORE_NOT_ELIGIBLE' | 'OFFLINE_USDA_BLOCKED'
}

/**
 * Validates EBT CalFresh RMP eligibility:
 * - Only allowed on the 13 LA County stores (hidden/blocked on #1 Rialto and #9 Santa Ana).
 * - Strictly blocked during offline mode per USDA FNS regulations (no offline EBT store-and-forward!).
 */
export function validateEbtEligibility(storeNumber: number, isOnline: boolean): EbtEligibilityResult {
    if (!isStoreEbtEnabled(storeNumber)) {
        return { allowed: false, reasonCode: 'STORE_NOT_ELIGIBLE' }
    }
    if (!isOnline) {
        return { allowed: false, reasonCode: 'OFFLINE_USDA_BLOCKED' }
    }
    return { allowed: true, reasonCode: 'OK' }
}

/**
 * Exact CDTFA Reg. 1603 Split-Tender Tax Engine:
 * EBT portion is 0.00% tax; California local tax applies ONLY to the remaining non-EBT subtotal.
 */
export function computeEbtSplitTax(subtotal: number, ebtApplied: number, taxRatePct: number): {
    ebtCovered: number
    taxableRemainder: number
    taxAmount: number
    totalDue: number
    taxSavedByEbt: number
} {
    const sub = Math.max(0, r2(subtotal))
    const ebtCovered = Math.min(sub, Math.max(0, r2(ebtApplied)))
    const taxableRemainder = r2(Math.max(0, sub - ebtCovered))
    const rate = Math.max(0, Number.isFinite(taxRatePct) ? taxRatePct : 0)
    const taxAmount = r2((taxableRemainder * rate) / 100)
    const fullTax = r2((sub * rate) / 100)
    const taxSavedByEbt = r2(Math.max(0, fullTax - taxAmount))
    const totalDue = r2(sub + taxAmount)
    return { ebtCovered, taxableRemainder, taxAmount, totalDue, taxSavedByEbt }
}

// =============================================================================
// 3. GIFT CARD ENGINE (8627... 16-DIGIT, $5-$250, discountGiftCards = FALSE!)
// =============================================================================
export function sanitizeGiftCardDigits(raw: string): string {
    return String(raw || '').replace(/\D/g, '').slice(0, 16)
}

export function validateGiftCardNumber(raw: string): { valid: boolean; digits: string; masked: string; errorCode?: string } {
    const digits = sanitizeGiftCardDigits(raw)
    if (digits.length !== 16) {
        return { valid: false, digits, masked: digits, errorCode: 'LENGTH_16_REQUIRED' }
    }
    if (!digits.startsWith(GIFT_CARD_PREFIX)) {
        return { valid: false, digits, masked: digits, errorCode: 'PREFIX_8627_REQUIRED' }
    }
    return {
        valid: true,
        digits,
        masked: `${digits.slice(0, 4)} •••• •••• ${digits.slice(12)}`,
    }
}

export function validateGiftCardLoadAmount(amount: number): { valid: boolean; amount: number; errorCode?: string } {
    const clean = r2(amount)
    if (clean < GIFT_CARD_MIN_USD) {
        return { valid: false, amount: clean, errorCode: 'MIN_5_USD' }
    }
    if (clean > GIFT_CARD_MAX_USD) {
        return { valid: false, amount: clean, errorCode: 'MAX_250_USD' }
    }
    return { valid: true, amount: clean }
}

export function isGiftCardCartLine(line: Pick<RegisterCartLine, 'guid' | 'name' | 'family'> & { isGiftCard?: boolean }): boolean {
    if (line.isGiftCard === true) return true
    if (String(line.guid || '').startsWith('giftcard-')) return true
    const n = normalizeText(line.name)
    return /\b(gift\s*card|tarjeta\s+de\s+regalo|e-gift)\b/.test(n)
}

/**
 * Federal USDA FNS compliance: Gift Cards cannot be purchased with EBT Food / CalFresh
 * (either full EBT_FOOD tender or EBT leg of a split tender).
 */
export function validateEbtGiftCardCompliance(
    items: Array<{ guid?: string; name?: string; family?: any; isGiftCard?: boolean }>,
    involvesEbtFood: boolean
): { allowed: boolean; reasonCode: 'OK' | 'EBT_GIFT_CARD_BLOCKED' } {
    if (!involvesEbtFood) return { allowed: true, reasonCode: 'OK' }
    const hasGiftCard = (items || []).some(it =>
        isGiftCardCartLine({ guid: String(it?.guid || ''), name: String(it?.name || ''), family: it?.family, isGiftCard: it?.isGiftCard })
    )
    if (hasGiftCard) {
        return { allowed: false, reasonCode: 'EBT_GIFT_CARD_BLOCKED' }
    }
    return { allowed: true, reasonCode: 'OK' }
}

/**
 * Canonical Gavilan Rewards earn formula: strictly 1 point per $1 USD pre-tax subtotal
 * (50 pts = $3.00 reward => 6% effective return, never 10x / 60%).
 */
export function computeLoyaltyPointsEarned(preTaxSubtotalUsd: number): number {
    const safe = Number.isFinite(preTaxSubtotalUsd) ? Math.max(0, preTaxSubtotalUsd) : 0
    return Math.floor(safe)
}

/**
 * Determines whether the current Tacos Gavilan business day (6:00 AM - 5:59 AM America/Los_Angeles)
 * is Tuesday (Taco Tuesday). Prevents midnight-based false starts/cutoffs.
 */
export function isCaliforniaBusinessTuesday(dateInput?: Date | string): boolean {
    const bDate = getCaliforniaBusinessDate(dateInput || new Date())
    const [year, month, day] = bDate.split('-').map(Number)
    if (!year || !month || !day) return false
    return new Date(Date.UTC(year, month - 1, day, 12, 0, 0)).getUTCDay() === 2
}

/**
 * Strictly enforces `discountGiftCards = false` (closing ToastWeb's live fraud loophole!):
 * Separates discountable food/drink subtotal from non-discountable Gift Card subtotal.
 */
export function computeDiscountableCartSplit(lines: RegisterCartLine[]): {
    foodSubtotal: number
    giftCardSubtotal: number
    hasGiftCards: boolean
    rawSubtotal: number
} {
    let foodSubtotal = 0
    let giftCardSubtotal = 0
    for (const line of lines || []) {
        const lt = lineTotal(line)
        if (isGiftCardCartLine(line)) giftCardSubtotal += lt
        else foodSubtotal += lt
    }
    return {
        foodSubtotal: r2(foodSubtotal),
        giftCardSubtotal: r2(giftCardSubtotal),
        hasGiftCards: giftCardSubtotal > 0,
        rawSubtotal: r2(foodSubtotal + giftCardSubtotal),
    }
}

export interface ComputedOrderDiscountMath {
    rawSubtotal: number
    foodSubtotal: number
    giftCardSubtotal: number
    hasGiftCards: boolean
    manualDiscountAmount: number
    tacoTuesdayAmount: number
    tacoTuesdayTacoCount: number
    loyaltyDiscountAmount: number
    totalDiscount: number
    subtotal: number
    lineDiscounts: Record<string, { amount: number; label: string }>
    discountLabel: string | null
    discountReason: string | null
}

/**
 * Canonical Gavilan POS discount math engine (100% aligned with ToastWeb rules + 12m ticket audit):
 * - Enforces `discountGiftCards = false` across ALL check, item, Taco Tuesday, and Loyalty discounts.
 * - Auto-applies `Taco Tuesday` (13.1% -> $2.29 to $1.99) ONLY on California business Tuesday for the 9 regular tacos.
 * - Enforces ToastWeb non-stacking (`Allow with other discounts = false`) between Check discounts / same-line manual discounts and Taco Tuesday.
 * - Allows stackable Loyalty `Cash Reward` (`nonExclusive = true`) capped at remaining discountable food subtotal.
 */
export function computeOrderDiscountMath(
    lines: RegisterCartLine[],
    appliedDiscount: AppliedDiscount | null,
    options?: { isTuesday?: boolean; loyaltyDiscountUsd?: number; isEs?: boolean }
): ComputedOrderDiscountMath {
    const split = computeDiscountableCartSplit(lines)
    const isTuesday = Boolean(options?.isTuesday)
    const isEs = Boolean(options?.isEs)
    const lineDiscounts: Record<string, { amount: number; label: string }> = {}
    const manuallyDiscountedIds = new Set<string>()

    let manualDiscountAmount = 0
    let manualCheckSupersedesTacoTuesday = false
    let manualLabelPart: string | null = null

    if (split.foodSubtotal > 0 && appliedDiscount) {
        const def = OFFICIAL_POS_DISCOUNTS[appliedDiscount.type]
        if (def) {
            const reasonObj = appliedDiscount.reasonCode
                ? MANAGER_COMP_REASONS.find(r => r.code === appliedDiscount.reasonCode)
                : null
            const reasonText = reasonObj ? (isEs ? reasonObj.labelEs : reasonObj.labelEn) : (appliedDiscount.reasonLabel || null)
            const reasonToast = reasonObj ? reasonObj.toastName : (appliedDiscount.reasonLabel || null)

            if (def.scope === 'CHECK') {
                manualCheckSupersedesTacoTuesday = true
                manualDiscountAmount = r2(Math.min(split.foodSubtotal, (split.foodSubtotal * def.percentage) / 100))
                if (manualDiscountAmount > 0) {
                    manualLabelPart = def.type === 'MANAGER_COMP_CHECK'
                        ? (reasonToast ? `Manager Comp. (${reasonToast})` : 'Manager Comp.')
                        : def.toastName
                }
            } else {
                const targetIds = new Set(appliedDiscount.targetLineIds || [])
                const eligibleTargets = (lines || []).filter(l => targetIds.has(l.id) && !isGiftCardCartLine(l))
                if (def.valueKind === 'FIXED') {
                    // ToastWeb `Free Large Drink` ($3.59 FIXED ITEM) deducts up to $3.59 on 1 targeted item
                    const target = eligibleTargets[0]
                    if (target) {
                        const disc = r2(Math.min(def.fixedAmount, lineTotal(target)))
                        if (disc > 0) {
                            manualDiscountAmount = disc
                            lineDiscounts[target.id] = { amount: disc, label: def.toastName }
                            manuallyDiscountedIds.add(target.id)
                            manualLabelPart = def.toastName
                        }
                    }
                } else {
                    let sum = 0
                    for (const target of eligibleTargets) {
                        const disc = r2((lineTotal(target) * def.percentage) / 100)
                        if (disc > 0) {
                            sum += disc
                            const lineLbl = def.type === 'MANAGER_COMP_ITEM'
                                ? (reasonText ? `Manager Comp. (${reasonText})` : 'Manager Comp.')
                                : `${def.toastName} (${def.percentage}%)`
                            lineDiscounts[target.id] = { amount: disc, label: lineLbl }
                            manuallyDiscountedIds.add(target.id)
                        }
                    }
                    manualDiscountAmount = r2(Math.min(split.foodSubtotal, sum))
                    if (manualDiscountAmount > 0) {
                        manualLabelPart = def.type === 'MANAGER_COMP_ITEM'
                            ? (reasonToast ? `Manager Comp. — Item (${reasonToast})` : 'Manager Comp. — Item')
                            : `${def.toastName} (${def.percentage}%)`
                    }
                }
            }
        }
    }

    let tacoTuesdayAmount = 0
    let tacoTuesdayTacoCount = 0
    if (isTuesday && !manualCheckSupersedesTacoTuesday && split.foodSubtotal > 0) {
        const pct = OFFICIAL_POS_DISCOUNTS.TACO_TUESDAY.percentage
        for (const line of lines || []) {
            if (isGiftCardCartLine(line) || manuallyDiscountedIds.has(line.id)) continue
            if (!isTacoTuesdayEligibleItem(line)) continue
            const qty = Math.max(1, Number(line.qty) || 1)
            const perUnitDisc = r2(line.unitPrice * (pct / 100))
            const disc = r2(Math.min(lineTotal(line), perUnitDisc * qty))
            if (disc > 0) {
                tacoTuesdayAmount = r2(tacoTuesdayAmount + disc)
                tacoTuesdayTacoCount += qty
                lineDiscounts[line.id] = { amount: disc, label: 'Taco Tuesday' }
            }
        }
    }

    const remainingAfterStandard = r2(Math.max(0, split.foodSubtotal - manualDiscountAmount - tacoTuesdayAmount))
    const reqLoyalty = Math.max(0, Number(options?.loyaltyDiscountUsd || 0))
    const loyaltyDiscountAmount = r2(Math.min(remainingAfterStandard, Number.isFinite(reqLoyalty) ? reqLoyalty : 0))

    const totalDiscount = r2(Math.min(split.foodSubtotal, manualDiscountAmount + tacoTuesdayAmount + loyaltyDiscountAmount))
    const subtotal = r2(Math.max(0, split.rawSubtotal - totalDiscount))

    const labelParts: string[] = []
    if (manualLabelPart) labelParts.push(manualLabelPart)
    if (tacoTuesdayAmount > 0) labelParts.push('Taco Tuesday')
    if (loyaltyDiscountAmount > 0) labelParts.push('Cash Reward')

    const discountLabel = totalDiscount > 0 && labelParts.length > 0 ? labelParts.join(' + ') : null
    const auditCashier = appliedDiscount?.approverName?.trim()
    const discountReason = discountLabel
        ? (manualLabelPart && auditCashier ? `${discountLabel} (${auditCashier})` : discountLabel)
        : null

    return {
        rawSubtotal: split.rawSubtotal,
        foodSubtotal: split.foodSubtotal,
        giftCardSubtotal: split.giftCardSubtotal,
        hasGiftCards: split.hasGiftCards,
        manualDiscountAmount,
        tacoTuesdayAmount,
        tacoTuesdayTacoCount,
        loyaltyDiscountAmount,
        totalDiscount,
        subtotal,
        lineDiscounts,
        discountLabel,
        discountReason,
    }
}

// =============================================================================
// 4. OFFLINE SAF CAP, SPECIAL REQUEST PRICE GUARD & SIGNATURE THRESHOLD
// =============================================================================
export interface OfflineSafEvaluation {
    isOffline: boolean
    amountUsd: number
    limitUsd: number
    exceedsCap: boolean
    requiresManagerPin: boolean
    excessUsd: number
}

/**
 * Fixes Toast's dangerous `offlineProcessingThreshold: ""` (unlimited offline card risk!).
 * Enforces configurable SAF cap ($75.00 default); requires Manager PIN override to exceed.
 */
export function evaluateOfflineSafCap(
    amountUsd: number,
    isOnline: boolean,
    limitUsd: number = DEFAULT_OFFLINE_SAF_LIMIT_USD
): OfflineSafEvaluation {
    const amt = Math.max(0, r2(amountUsd))
    const cap = Math.max(1, r2(limitUsd || DEFAULT_OFFLINE_SAF_LIMIT_USD))
    const isOffline = !isOnline
    const exceedsCap = isOffline && amt > cap
    return {
        isOffline,
        amountUsd: amt,
        limitUsd: cap,
        exceedsCap,
        requiresManagerPin: exceedsCap,
        excessUsd: exceedsCap ? r2(amt - cap) : 0,
    }
}

export function evaluateSpecialRequestPrice(
    priceUsd: number,
    pinThresholdUsd: number = SPECIAL_REQUEST_PIN_THRESHOLD_USD,
    qty: number = 1
): { valid: boolean; priceUsd: number; qty: number; lineTotalUsd: number; requiresManagerPin: boolean } {
    const clean = r2(priceUsd)
    const safeQty = Number.isFinite(qty) ? Math.max(1, Math.min(50, Math.floor(qty))) : 1
    const lineTotalUsd = r2(clean * safeQty)
    if (!Number.isFinite(clean) || clean <= 0 || clean > 500 || lineTotalUsd > 2500) {
        return { valid: false, priceUsd: Math.max(0, clean), qty: safeQty, lineTotalUsd: Math.max(0, lineTotalUsd), requiresManagerPin: false }
    }
    return {
        valid: true,
        priceUsd: clean,
        qty: safeQty,
        lineTotalUsd,
        requiresManagerPin: lineTotalUsd > pinThresholdUsd,
    }
}

export function requiresCardSignatureOrAutoPrint(totalAmountUsd: number): boolean {
    return r2(totalAmountUsd) >= CARD_SIGNATURE_RECEIPT_THRESHOLD_USD
}

// =============================================================================
// 5. ITEM CONSOLIDATION & REMOVALS_ONLY MODIFIER DISPLAY
// =============================================================================
const modSignature = (mods: RegisterLineModifier[]): string =>
    (mods || [])
        .map(m => `${m.name}|${m.count || 1}|${m.groupKey || ''}|${m.price || 0}`)
        .sort()
        .join(';;')

/**
 * Consolidates identical cart lines within the same plate/bag (`combineItems: true`),
 * matching live ToastWeb `4x Taco Asada` behavior without merging different modifiers or plates.
 */
export function consolidateCartLines(lines: RegisterCartLine[]): RegisterCartLine[] {
    const out: RegisterCartLine[] = []
    for (const line of lines || []) {
        const sig = `${line.guid}::${line.name}::${line.unitPrice}::${line.plate || 1}::${line.separatorGroup || 1}::${modSignature(line.modifiers)}`
        const existingIdx = out.findIndex(
            o => `${o.guid}::${o.name}::${o.unitPrice}::${o.plate || 1}::${o.separatorGroup || 1}::${modSignature(o.modifiers)}` === sig
        )
        if (existingIdx >= 0) {
            out[existingIdx] = { ...out[existingIdx], qty: out[existingIdx].qty + line.qty }
        } else {
            out.push({ ...line })
        }
    }
    return out
}

export function isRemovalModifier(mod: Pick<RegisterLineModifier, 'name' | 'isAlert' | 'preModifier'>): boolean {
    if (mod.preModifier === 'NO') return true
    const n = normalizeText(mod.name)
    return /^(sin|no)\b/.test(n) || Boolean(mod.isAlert && /\b(sin|no)\b/.test(n))
}

/**
 * Mirrors ToastWeb `defaultsDisplayModeV2 = REMOVALS_ONLY` toggle:
 * When enabled, shows removal/exclusion modifiers + paid add-ons + required picks, hiding noisy default prep notes.
 */
export function filterModifiersForDisplay(
    modifiers: RegisterLineModifier[],
    removalsOnlyMode: boolean
): RegisterLineModifier[] {
    if (!removalsOnlyMode) return modifiers || []
    return (modifiers || []).filter(m => isRemovalModifier(m) || (m.price || 0) > 0 || m.kind === 'REQUIRED')
}

// =============================================================================
// 6. STRICT CLOCKED-IN JOB RBAC (FIXING TOAST `limitPermissionsToClockedInJob: false`)
// =============================================================================
export type PosJobCode = 'CASHIER' | 'COOK' | 'SHIFT_LEADER' | 'ASST_MANAGER' | 'MANAGER' | 'SUPER_USER'

export interface PosJobPermissions {
    jobCode: PosJobCode
    labelEs: string
    labelEn: string
    canDiscountWithoutPin: boolean
    canVoidWithoutPin: boolean
    canRefundWithoutPin: boolean
    canNoSaleWithoutPin: boolean
    canOpenZReport: boolean
    canOverrideSafCap: boolean
    canOverrideHighTip: boolean
    canOpenPriceAboveCap: boolean
}

export const POS_JOB_PERMISSIONS: Record<PosJobCode, PosJobPermissions> = {
    CASHIER: {
        jobCode: 'CASHIER',
        labelEs: 'Cajero (Cashier)',
        labelEn: 'Cashier',
        canDiscountWithoutPin: true,
        canVoidWithoutPin: false,
        canRefundWithoutPin: false,
        canNoSaleWithoutPin: false,
        canOpenZReport: false,
        canOverrideSafCap: false,
        canOverrideHighTip: false,
        canOpenPriceAboveCap: false,
    },
    COOK: {
        jobCode: 'COOK',
        labelEs: 'Taquero / Cocina',
        labelEn: 'Cook / Line',
        canDiscountWithoutPin: false,
        canVoidWithoutPin: false,
        canRefundWithoutPin: false,
        canNoSaleWithoutPin: false,
        canOpenZReport: false,
        canOverrideSafCap: false,
        canOverrideHighTip: false,
        canOpenPriceAboveCap: false,
    },
    SHIFT_LEADER: {
        jobCode: 'SHIFT_LEADER',
        labelEs: 'Líder de Turno',
        labelEn: 'Shift Leader',
        canDiscountWithoutPin: true,
        canVoidWithoutPin: false,
        canRefundWithoutPin: false,
        canNoSaleWithoutPin: false,
        canOpenZReport: true,
        canOverrideSafCap: false,
        canOverrideHighTip: false,
        canOpenPriceAboveCap: true,
    },
    ASST_MANAGER: {
        jobCode: 'ASST_MANAGER',
        labelEs: 'Asistente de Gerente',
        labelEn: 'Asst Manager',
        canDiscountWithoutPin: true,
        canVoidWithoutPin: true,
        canRefundWithoutPin: true,
        canNoSaleWithoutPin: true,
        canOpenZReport: true,
        canOverrideSafCap: true,
        canOverrideHighTip: true,
        canOpenPriceAboveCap: true,
    },
    MANAGER: {
        jobCode: 'MANAGER',
        labelEs: 'Gerente (Manager)',
        labelEn: 'Manager',
        canDiscountWithoutPin: true,
        canVoidWithoutPin: true,
        canRefundWithoutPin: true,
        canNoSaleWithoutPin: true,
        canOpenZReport: true,
        canOverrideSafCap: true,
        canOverrideHighTip: true,
        canOpenPriceAboveCap: true,
    },
    SUPER_USER: {
        jobCode: 'SUPER_USER',
        labelEs: 'Administrador',
        labelEn: 'Super User',
        canDiscountWithoutPin: true,
        canVoidWithoutPin: true,
        canRefundWithoutPin: true,
        canNoSaleWithoutPin: true,
        canOpenZReport: true,
        canOverrideSafCap: true,
        canOverrideHighTip: true,
        canOpenPriceAboveCap: true,
    },
}

/**
 * Strictly computes permissions based ONLY on the active clocked-in job,
 * preventing dual-role permission leakage (Toast had `limitPermissionsToClockedInJob = false`).
 */
export function getEffectiveJobPermissions(clockedInJob: PosJobCode): PosJobPermissions {
    return POS_JOB_PERMISSIONS[clockedInJob] || POS_JOB_PERMISSIONS.CASHIER
}

// =============================================================================
// 7. CALIFORNIA BREAK ENFORCEMENT SHIELD (CA LABOR CODE §512 / §226.7)
// =============================================================================
export const CA_LUNCH_MIN_MINUTES = 30
export const CA_REST_BREAK_MIN_MINUTES = 10
export const CA_MEAL_WARN_MINUTES = 255 // 4h 15m
export const CA_MEAL_URGENT_MINUTES = 270 // 4h 30m
export const CA_MEAL_LOCKOUT_MINUTES = 285 // 4h 45m (15m buffer before 5th-hour penalty!)
export const CA_MEAL_PENALTY_MINUTES = 300 // 5h 00m

export type CaliforniaBreakAlertLevel = 'OK' | 'REST_DUE' | 'MEAL_WARN' | 'MEAL_URGENT' | 'MEAL_LOCKOUT' | 'ON_LUNCH' | 'ON_BREAK'

export interface CaliforniaBreakEvaluation {
    level: CaliforniaBreakAlertLevel
    shiftMinutes: number
    minutesUntil5thHour: number
    lunchTaken: boolean
    restBreakTaken: boolean
    activeBreakRemainingSec: number
    canReturnFromBreak: boolean
    requiresAction: boolean
}

export function evaluateCaliforniaBreakStatus(params: {
    shiftMinutes: number
    lunchTaken: boolean
    restBreakTaken: boolean
    activeBreakType: 'NONE' | 'LUNCH' | 'BREAK'
    activeBreakElapsedSec: number
}): CaliforniaBreakEvaluation {
    const shiftMinutes = Math.max(0, Math.floor(Number.isFinite(params.shiftMinutes) ? params.shiftMinutes : 0))
    const minutesUntil5thHour = Math.max(0, CA_MEAL_PENALTY_MINUTES - shiftMinutes)
    const elapsedSec = Math.max(0, Math.floor(Number.isFinite(params.activeBreakElapsedSec) ? params.activeBreakElapsedSec : 0))

    if (params.activeBreakType === 'LUNCH') {
        const minSec = CA_LUNCH_MIN_MINUTES * 60
        const remaining = Math.max(0, minSec - elapsedSec)
        return {
            level: 'ON_LUNCH',
            shiftMinutes,
            minutesUntil5thHour,
            lunchTaken: params.lunchTaken,
            restBreakTaken: params.restBreakTaken,
            activeBreakRemainingSec: remaining,
            canReturnFromBreak: remaining === 0, // Hard 30m lock per CA §512!
            requiresAction: false,
        }
    }

    if (params.activeBreakType === 'BREAK') {
        const minSec = CA_REST_BREAK_MIN_MINUTES * 60
        const remaining = Math.max(0, minSec - elapsedSec)
        return {
            level: 'ON_BREAK',
            shiftMinutes,
            minutesUntil5thHour,
            lunchTaken: params.lunchTaken,
            restBreakTaken: params.restBreakTaken,
            activeBreakRemainingSec: remaining,
            canReturnFromBreak: remaining === 0,
            requiresAction: false,
        }
    }

    if (!params.lunchTaken && shiftMinutes >= CA_MEAL_LOCKOUT_MINUTES) {
        return {
            level: 'MEAL_LOCKOUT',
            shiftMinutes,
            minutesUntil5thHour,
            lunchTaken: false,
            restBreakTaken: params.restBreakTaken,
            activeBreakRemainingSec: 0,
            canReturnFromBreak: true,
            requiresAction: true,
        }
    }
    if (!params.lunchTaken && shiftMinutes >= CA_MEAL_URGENT_MINUTES) {
        return {
            level: 'MEAL_URGENT',
            shiftMinutes,
            minutesUntil5thHour,
            lunchTaken: false,
            restBreakTaken: params.restBreakTaken,
            activeBreakRemainingSec: 0,
            canReturnFromBreak: true,
            requiresAction: true,
        }
    }
    if (!params.lunchTaken && shiftMinutes >= CA_MEAL_WARN_MINUTES) {
        return {
            level: 'MEAL_WARN',
            shiftMinutes,
            minutesUntil5thHour,
            lunchTaken: false,
            restBreakTaken: params.restBreakTaken,
            activeBreakRemainingSec: 0,
            canReturnFromBreak: true,
            requiresAction: true,
        }
    }
    if (!params.restBreakTaken && shiftMinutes >= 150) {
        return {
            level: 'REST_DUE',
            shiftMinutes,
            minutesUntil5thHour,
            lunchTaken: params.lunchTaken,
            restBreakTaken: false,
            activeBreakRemainingSec: 0,
            canReturnFromBreak: true,
            requiresAction: true,
        }
    }
    return {
        level: 'OK',
        shiftMinutes,
        minutesUntil5thHour,
        lunchTaken: params.lunchTaken,
        restBreakTaken: params.restBreakTaken,
        activeBreakRemainingSec: 0,
        canReturnFromBreak: true,
        requiresAction: false,
    }
}

// =============================================================================
// 7B. CALIFORNIA 5-RULE OVERTIME & TIME CLOCK STATE MACHINE ENGINE
// (Parity with ToastWeb /labor/time/entries, /breaks/config, /#/overtime_rules
//  + strict CA Labor Code §512/§226.7 enforcement)
// =============================================================================
export const SCHEDULE_ENFORCEMENT_WINDOW_MINUTES = 15 // ToastWeb /jobs/scheduledshifts ±15 min

export type TimeclockPunchType =
    | 'CLOCK_IN'
    | 'START_REST_BREAK_10'
    | 'END_REST_BREAK_10'
    | 'START_MEAL_BREAK_30'
    | 'END_MEAL_BREAK_30'
    | 'MEAL_WAIVER_5_6H'
    | 'CLOCK_OUT'

export const CANONICAL_TIMECLOCK_PUNCH_TYPES: readonly TimeclockPunchType[] = [
    'CLOCK_IN',
    'START_REST_BREAK_10',
    'END_REST_BREAK_10',
    'START_MEAL_BREAK_30',
    'END_MEAL_BREAK_30',
    'MEAL_WAIVER_5_6H',
    'CLOCK_OUT',
] as const

export function isCanonicalTimeclockPunchType(val: unknown): val is TimeclockPunchType {
    return typeof val === 'string' && (CANONICAL_TIMECLOCK_PUNCH_TYPES as readonly string[]).includes(val)
}

export interface TimeclockEntryRecord {
    id: string
    store_number: number
    business_date: string
    employee_name: string
    employee_role: string
    passcode?: string | null
    punch_type: string
    shift_elapsed_minutes: number
    meal_penalty_warning: boolean
    california_attestation_signed: boolean
    ronos_synced?: boolean
    created_at: string
}

export interface CaliforniaOvertimeBreakdown {
    grossShiftMinutes: number
    totalShiftHours: number
    unpaidMealMinutes: number
    paidRestMinutes: number
    payableMinutes: number
    payableHours: number
    regularHours: number
    overtime15Hours: number
    doubleTime20Hours: number
    isSeventhConsecutiveDay: boolean
    rulesApplied: string[]
}

/**
 * Evaluates all 5 live California Overtime rules audited in ToastWeb (/#/overtime_rules):
 * 1) Weekly > 40h = 1.5x
 * 2) Daily > 8h = 1.5x
 * 3) Daily > 12h = 2.0x
 * 4) 7th Consecutive Day <= 8h = 1.5x
 * 5) 7th Consecutive Day > 8h = 2.0x
 */
export function computeCaliforniaOvertimeBreakdown(params: {
    grossShiftMinutes: number
    unpaidMealMinutes: number
    paidRestMinutes: number
    isSeventhConsecutiveDay?: boolean
    weeklyPriorRegularHours?: number
}): CaliforniaOvertimeBreakdown {
    const grossShiftMinutes = Math.max(0, Number.isFinite(params.grossShiftMinutes) ? params.grossShiftMinutes : 0)
    const unpaidMealMinutes = Math.max(0, Math.min(grossShiftMinutes, Number.isFinite(params.unpaidMealMinutes) ? params.unpaidMealMinutes : 0))
    const paidRestMinutes = Math.max(0, Number.isFinite(params.paidRestMinutes) ? params.paidRestMinutes : 0)
    const payableMinutes = Math.max(0, grossShiftMinutes - unpaidMealMinutes)
    const totalShiftHours = r2(grossShiftMinutes / 60)
    const payableHours = r2(payableMinutes / 60)
    const isSeventh = Boolean(params.isSeventhConsecutiveDay)
    const priorWeeklyReg = Math.max(0, Number.isFinite(params.weeklyPriorRegularHours) ? (params.weeklyPriorRegularHours as number) : 0)
    const rulesApplied: string[] = []

    let regularHours = 0
    let overtime15Hours = 0
    let doubleTime20Hours = 0

    if (payableHours > 0) {
        if (isSeventh) {
            overtime15Hours = r2(Math.min(payableHours, 8))
            doubleTime20Hours = r2(Math.max(0, payableHours - 8))
            if (overtime15Hours > 0) rulesApplied.push('7TH_DAY_LTE_8H_1_5X')
            if (doubleTime20Hours > 0) rulesApplied.push('7TH_DAY_GT_8H_2_0X')
        } else {
            const dt = Math.max(0, payableHours - 12)
            const dailyOt = Math.max(0, Math.min(payableHours, 12) - 8)
            const dailyReg = Math.min(payableHours, 8)
            const weeklyRemaining = Math.max(0, 40 - priorWeeklyReg)
            const reg = Math.min(dailyReg, weeklyRemaining)
            const weeklyOt = Math.max(0, dailyReg - reg)

            regularHours = r2(reg)
            overtime15Hours = r2(dailyOt + weeklyOt)
            doubleTime20Hours = r2(dt)

            if (dailyOt > 0) rulesApplied.push('DAILY_GT_8H_1_5X')
            if (weeklyOt > 0) rulesApplied.push('WEEKLY_GT_40H_1_5X')
            if (dt > 0) rulesApplied.push('DAILY_GT_12H_2_0X')
        }
    }

    return {
        grossShiftMinutes: Math.round(grossShiftMinutes),
        totalShiftHours,
        unpaidMealMinutes: Math.round(unpaidMealMinutes),
        paidRestMinutes: Math.round(paidRestMinutes),
        payableMinutes: Math.round(payableMinutes),
        payableHours,
        regularHours,
        overtime15Hours,
        doubleTime20Hours,
        isSeventhConsecutiveDay: isSeventh,
        rulesApplied,
    }
}

export type EmployeeShiftStatus = 'NOT_CLOCKED_IN' | 'CLOCKED_IN' | 'ON_BREAK_10' | 'ON_LUNCH_30' | 'CLOCKED_OUT'

export type TimeclockAnomalyCode =
    | 'APPROACHING_5TH_HR'
    | 'MEAL_PENALTY_5TH_HR'
    | 'SECOND_MEAL_DUE_10H'
    | 'SHORT_LUNCH_UNDER_30M'
    | 'REST_BREAK_DUE'
    | 'ON_BREAK_LOCKED'

export interface EmployeeShiftSummary {
    employeeName: string
    employeeRole: string
    status: EmployeeShiftStatus
    clockInAt: string | null
    clockOutAt: string | null
    lastPunchAt: string | null
    lastPunchType: TimeclockPunchType | null
    activeBreakStartedAt: string | null
    activeBreakElapsedSec: number
    grossShiftMinutes: number
    unpaidMealMinutes: number
    paidRestMinutes: number
    restBreaksCount: number
    mealBreaksCount: number
    mealWaiverSigned: boolean
    mealPenaltyWarning: boolean
    californiaAttestationSigned: boolean
    ronosSynced: boolean
    anomalies: TimeclockAnomalyCode[]
    breakEval: CaliforniaBreakEvaluation
    overtime: CaliforniaOvertimeBreakdown
    entries: TimeclockEntryRecord[]
}

export function normalizeEmployeeNameKey(name: string | null | undefined): string {
    return String(name || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase()
}

export function deriveEmployeeShiftSummary(
    rawEntries: TimeclockEntryRecord[],
    nowMs = Date.now(),
    options?: { isSeventhConsecutiveDay?: boolean; weeklyPriorRegularHours?: number }
): EmployeeShiftSummary {
    const entries = [...rawEntries].sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    )
    const latest = entries[entries.length - 1] || null
    const employeeName = latest?.employee_name || ''
    const employeeRole = latest?.employee_role || 'Cashier'

    let status: EmployeeShiftStatus = 'NOT_CLOCKED_IN'
    let clockInAt: string | null = null
    let clockOutAt: string | null = null
    let activeBreakStartedAt: string | null = null
    let activeBreakKind: 'NONE' | 'BREAK' | 'LUNCH' = 'NONE'

    let restBreaksCount = 0
    let mealBreaksCount = 0
    let paidRestMinutes = 0
    let unpaidMealMinutes = 0
    let shortLunchDetected = false
    let mealWaiverSigned = false
    let mealPenaltyWarning = false
    let clockOutAttestation: boolean | null = null
    let latestAttestation: boolean | null = null
    let firstMealStartedAtShiftMins: number | null = null
    let ronosSynced = true

    let openShiftStartMs: number | null = null
    let accumulatedGrossMs = 0
    let openRestStartMs: number | null = null
    let openMealStartMs: number | null = null
    let maxReportedShiftMins = 0

    for (const e of entries) {
        const ts = new Date(e.created_at).getTime()
        const validTs = Number.isFinite(ts) ? ts : nowMs
        const pType = String(e.punch_type || '').toUpperCase()
        maxReportedShiftMins = Math.max(maxReportedShiftMins, Number(e.shift_elapsed_minutes || 0))
        if (e.meal_penalty_warning) mealPenaltyWarning = true
        if (typeof e.california_attestation_signed === 'boolean') {
            latestAttestation = e.california_attestation_signed
        }
        if (e.ronos_synced === false) ronosSynced = false

        if (pType === 'CLOCK_IN') {
            if (!clockInAt) clockInAt = e.created_at
            clockOutAt = null
            clockOutAttestation = null
            openShiftStartMs = validTs
            openRestStartMs = null
            openMealStartMs = null
            activeBreakKind = 'NONE'
            activeBreakStartedAt = null
            status = 'CLOCKED_IN'
        } else if (pType === 'START_REST_BREAK_10') {
            if (openShiftStartMs === null) {
                clockInAt = clockInAt || e.created_at
                openShiftStartMs = validTs - Math.max(0, Number(e.shift_elapsed_minutes || 0)) * 60000
            }
            openRestStartMs = validTs
            openMealStartMs = null
            activeBreakKind = 'BREAK'
            activeBreakStartedAt = e.created_at
            status = 'ON_BREAK_10'
        } else if (pType === 'END_REST_BREAK_10') {
            if (openRestStartMs !== null) {
                paidRestMinutes += Math.max(1, Math.round((validTs - openRestStartMs) / 60000))
                openRestStartMs = null
            } else {
                paidRestMinutes += CA_REST_BREAK_MIN_MINUTES
            }
            restBreaksCount += 1
            activeBreakKind = 'NONE'
            activeBreakStartedAt = null
            status = 'CLOCKED_IN'
        } else if (pType === 'START_MEAL_BREAK_30') {
            if (openShiftStartMs === null) {
                clockInAt = clockInAt || e.created_at
                openShiftStartMs = validTs - Math.max(0, Number(e.shift_elapsed_minutes || 0)) * 60000
            }
            if (firstMealStartedAtShiftMins === null) {
                const elapsedAtStartMs = accumulatedGrossMs + (openShiftStartMs !== null ? Math.max(0, validTs - openShiftStartMs) : 0)
                firstMealStartedAtShiftMins = Math.round(elapsedAtStartMs / 60000)
            }
            openMealStartMs = validTs
            openRestStartMs = null
            activeBreakKind = 'LUNCH'
            activeBreakStartedAt = e.created_at
            status = 'ON_LUNCH_30'
        } else if (pType === 'END_MEAL_BREAK_30') {
            if (openMealStartMs !== null) {
                const durMins = Math.max(0, (validTs - openMealStartMs) / 60000)
                unpaidMealMinutes += Math.round(durMins)
                if (durMins < CA_LUNCH_MIN_MINUTES) shortLunchDetected = true
                openMealStartMs = null
            } else {
                unpaidMealMinutes += CA_LUNCH_MIN_MINUTES
            }
            mealBreaksCount += 1
            activeBreakKind = 'NONE'
            activeBreakStartedAt = null
            status = 'CLOCKED_IN'
        } else if (pType === 'MEAL_WAIVER_5_6H') {
            mealWaiverSigned = true
        } else if (pType === 'CLOCK_OUT') {
            clockOutAt = e.created_at
            clockOutAttestation = Boolean(e.california_attestation_signed)
            if (clockOutAttestation === false) {
                mealPenaltyWarning = true
            }
            if (openShiftStartMs !== null) {
                accumulatedGrossMs += Math.max(0, validTs - openShiftStartMs)
                openShiftStartMs = null
            }
            openRestStartMs = null
            openMealStartMs = null
            activeBreakKind = 'NONE'
            activeBreakStartedAt = null
            status = 'CLOCKED_OUT'
        }
    }

    const californiaAttestationSigned =
        clockOutAttestation !== null ? clockOutAttestation : (latestAttestation ?? false)

    if (openShiftStartMs !== null && status !== 'CLOCKED_OUT') {
        accumulatedGrossMs += Math.max(0, nowMs - openShiftStartMs)
    }
    const activeBreakElapsedSec =
        activeBreakKind === 'BREAK' && openRestStartMs !== null
            ? Math.max(0, Math.floor((nowMs - openRestStartMs) / 1000))
            : activeBreakKind === 'LUNCH' && openMealStartMs !== null
                ? Math.max(0, Math.floor((nowMs - openMealStartMs) / 1000))
                : 0

    if (activeBreakKind === 'BREAK') {
        paidRestMinutes += Math.round(activeBreakElapsedSec / 60)
    } else if (activeBreakKind === 'LUNCH') {
        unpaidMealMinutes += Math.round(activeBreakElapsedSec / 60)
    }

    const grossShiftMinutes = Math.max(Math.round(accumulatedGrossMs / 60000), maxReportedShiftMins)
    const workedMinutes = Math.max(0, grossShiftMinutes - unpaidMealMinutes)
    const currentlyOnTimelyFirstLunch =
        status === 'ON_LUNCH_30' &&
        (firstMealStartedAtShiftMins === null || firstMealStartedAtShiftMins < CA_MEAL_PENALTY_MINUTES)
    const mealSatisfied =
        mealBreaksCount > 0 ||
        currentlyOnTimelyFirstLunch ||
        (mealWaiverSigned && workedMinutes <= 360)

    const breakEval = evaluateCaliforniaBreakStatus({
        shiftMinutes: workedMinutes,
        lunchTaken: mealSatisfied,
        restBreakTaken: restBreaksCount > 0,
        activeBreakType: activeBreakKind,
        activeBreakElapsedSec,
    })

    const anomalies: TimeclockAnomalyCode[] = []
    if (activeBreakKind !== 'NONE' && !breakEval.canReturnFromBreak) {
        anomalies.push('ON_BREAK_LOCKED')
    }
    if (shortLunchDetected) {
        anomalies.push('SHORT_LUNCH_UNDER_30M')
    }
    if (status !== 'NOT_CLOCKED_IN' && !mealSatisfied) {
        if (workedMinutes >= CA_MEAL_PENALTY_MINUTES) {
            anomalies.push('MEAL_PENALTY_5TH_HR')
            mealPenaltyWarning = true
        } else if (workedMinutes >= CA_MEAL_URGENT_MINUTES) {
            anomalies.push('APPROACHING_5TH_HR')
        }
    }
    const currentlyOnSecondLunch = status === 'ON_LUNCH_30' && mealBreaksCount >= 1
    if (status !== 'NOT_CLOCKED_IN' && workedMinutes >= 600 && mealBreaksCount < 2 && !currentlyOnSecondLunch) {
        anomalies.push('SECOND_MEAL_DUE_10H')
    }
    if (status === 'CLOCKED_IN' && workedMinutes >= 210 && restBreaksCount === 0) {
        anomalies.push('REST_BREAK_DUE')
    }

    const overtime = computeCaliforniaOvertimeBreakdown({
        grossShiftMinutes,
        unpaidMealMinutes,
        paidRestMinutes,
        isSeventhConsecutiveDay: options?.isSeventhConsecutiveDay,
        weeklyPriorRegularHours: options?.weeklyPriorRegularHours,
    })

    return {
        employeeName,
        employeeRole,
        status,
        clockInAt,
        clockOutAt,
        lastPunchAt: latest?.created_at || null,
        lastPunchType: latest && isCanonicalTimeclockPunchType(latest.punch_type) ? latest.punch_type : null,
        activeBreakStartedAt,
        activeBreakElapsedSec,
        grossShiftMinutes,
        unpaidMealMinutes,
        paidRestMinutes,
        restBreaksCount,
        mealBreaksCount,
        mealWaiverSigned,
        mealPenaltyWarning,
        californiaAttestationSigned,
        ronosSynced,
        anomalies,
        breakEval,
        overtime,
        entries,
    }
}

export function groupTimeclockEntriesByEmployee(
    entries: TimeclockEntryRecord[],
    nowMs = Date.now()
): EmployeeShiftSummary[] {
    const byEmp = new Map<string, TimeclockEntryRecord[]>()
    for (const entry of entries || []) {
        const key = normalizeEmployeeNameKey(entry.employee_name)
        if (!key) continue
        const bucket = byEmp.get(key)
        if (bucket) bucket.push(entry)
        else byEmp.set(key, [entry])
    }
    const statusOrder: Record<EmployeeShiftStatus, number> = {
        ON_LUNCH_30: 0,
        ON_BREAK_10: 1,
        CLOCKED_IN: 2,
        CLOCKED_OUT: 3,
        NOT_CLOCKED_IN: 4,
    }
    return Array.from(byEmp.values())
        .map(list => deriveEmployeeShiftSummary(list, nowMs))
        .sort((a, b) => {
            const diff = statusOrder[a.status] - statusOrder[b.status]
            if (diff !== 0) return diff
            return b.grossShiftMinutes - a.grossShiftMinutes
        })
}

// =============================================================================
// 8. COMPLETE 16-SECTION MANAGER Z-REPORT ENGINE (ALL 16 SECTIONS ON!)
// =============================================================================
export const Z_REPORT_16_SECTIONS = [
    'SALES_TAX',
    'SALES_CATEGORIES',
    'REVENUE_CENTER',
    'PAYMENT_DETAILS',
    'SERVER_TIP_OUTS',
    'TOTAL_VOID',
    'TOTAL_DISCOUNTS',
    'CREDIT_CARD_BREAKDOWN',
    'PAYMENTS_BREAKDOWN',
    'PAYOUT_BREAKDOWN',
    'DEPOSIT_SUMMARY',
    'DELIVERY',
    // 4 critical sections Toast had OFF — strictly ON in Gavilan POS!
    'TOTAL_REMOVAL',
    'LABOR',
    'CASH_OVER_SHORT',
    'EMPLOYEE_SIGNATURE',
] as const

export type ZReportSectionCode = (typeof Z_REPORT_16_SECTIONS)[number]

export interface ZReportOrderInput extends ShiftXReportOrderInput {
    id?: string
    order_number?: number
    items?: Array<{ name?: string; qty?: number; unitPrice?: number; station?: string }> | null
    discount_reason?: string | null
    void_reason?: string | null
    is_waste?: boolean | null
    tip_amount?: number | null
    created_offline?: boolean | null
    created_at?: string | null
    loyalty_phone?: string | null
    customer_name?: string | null
}

export interface ZReportLaborInput {
    store_number?: number | null
    business_date?: string | null
    employee_name?: string | null
    employee_role?: string | null
    shift_elapsed_minutes?: number | null
    meal_penalty_warning?: boolean | null
}

export interface Full16SectionZReport {
    storeNumber: number
    storeName: string
    businessDate: string
    generatedAtIso: string
    closedBy: string
    shiftLabel: 'AM' | 'PM' | 'FULL_DAY'
    enabledSections: readonly ZReportSectionCode[]
    // 1. SALES_TAX
    salesTax: {
        taxRatePct: number
        taxableSales: number
        nonTaxableEbtSales: number
        taxCollected: number
        netSales: number
        grossSales: number
    }
    // 2. SALES_CATEGORIES
    salesCategories: Array<{ category: string; qty: number; amount: number }>
    // 3. REVENUE_CENTER
    revenueCenter: { name: string; orderCount: number; netSales: number }
    // 4. PAYMENT_DETAILS
    paymentDetails: {
        orderCount: number
        paidOrderCount: number
        pendingWindowCount: number
        pendingWindowTotal: number
        avgTicket: number
        totalCollected: number
        offlineSafCount: number
        offlineSafTotal: number
    }
    // 5. SERVER_TIP_OUTS
    serverTipOuts: {
        cardTips: number
        declaredCashTips: number
        totalTips: number
    }
    // 6. TOTAL_VOID
    totalVoid: {
        voidCount: number
        wasteCount: number
        refundCount: number
        estimatedVoidAmount: number
    }
    // 7. TOTAL_DISCOUNTS
    totalDiscounts: {
        discountedOrdersCount: number
        totalDiscountAmount: number
        byReason: Array<{ reason: string; count: number; amount: number }>
    }
    // 8. CREDIT_CARD_BREAKDOWN
    creditCardBreakdown: {
        cardSales: number
        cardTips: number
        cardTotalWithTips: number
        giftCardSales: number
    }
    // 9. PAYMENTS_BREAKDOWN
    paymentsBreakdown: {
        cash: number
        card: number
        ebtFood: number
        ebtCash: number
        giftCard: number
        delivery3pd: number
        total: number
    }
    // 10. PAYOUT_BREAKDOWN
    payoutBreakdown: {
        paidIns: number
        safeDrops: number
        paidOuts: number
        cashRefunds: number
        noSaleCount: number
    }
    // 11. DEPOSIT_SUMMARY
    depositSummary: {
        startingBank: number
        expectedCloseoutCash: number
        expectedDeposit: number
    }
    // 12. DELIVERY
    delivery: {
        forHere: number
        toGo: number
        driveThru: number
        delivery3pd: number
    }
    // 13. TOTAL_REMOVAL (ON in Gavilan POS; OFF in Toast!)
    totalRemoval: {
        removedItemsCount: number
        removedItemsEstimatedUsd: number
    }
    // 14. LABOR (ON in Gavilan POS; OFF in Toast!)
    labor: {
        activeStaffCount: number
        totalLaborHours: number
        estimatedLaborCostUsd: number
        laborPctOfNetSales: number
        mealPenaltyWarnings: number
    }
    // 15. CASH_OVER_SHORT (ON in Gavilan POS; OFF in Toast!)
    cashOverShort: {
        expectedCash: number
        countedCash: number
        variance: number
        status: 'EXACT' | 'OVER' | 'SHORT'
    }
    // 16. EMPLOYEE_SIGNATURE (ON in Gavilan POS; OFF in Toast!)
    employeeSignature: {
        managerName: string
        signed: boolean
        signedAtIso: string | null
    }
}

export function classifyItemSalesCategory(itemName: string): string {
    const n = normalizeText(itemName)
    if (/\btaco\b/.test(n)) return 'Tacos'
    if (/\bburrito\b/.test(n)) return 'Burritos'
    if (/\btorta\b/.test(n)) return 'Tortas'
    if (/\bquesadilla\b/.test(n)) return 'Quesadillas'
    if (/\bmulita\b/.test(n)) return 'Mulitas'
    if (/\bsope\b|\bhuarache\b/.test(n)) return 'Sopes'
    if (/\bplato\b|\bcombo\b/.test(n)) return 'Platos'
    if (/\bnacho\b/.test(n)) return 'Nachos'
    if (/\bdesayuno\b|\bbreakfast\b|\bhuevo\b|\bchilaquil\b/.test(n)) return 'Desayunos'
    if (/\bparty\s*tray\b|\bfiesta\b|\bcatering\b|\b\d+\s*-\s*\d+\s*people\b|\bfull\s*tray\b|\bhalf\s*tray\b|\b\d+\s*lb\s*meat\b|\bgallon\s*agua\b/.test(n)) return 'Catering'
    if (/\bhorchata\b|\bjamaica\b|\bpina\b|\bcoke\b|\bsprite\b|\bfanta\b|\blimonada\b|\bwater\b|\bagua\b|\btea\b/.test(n)) return 'Cold Drinks'
    if (/\bchampurrado\b|\bcafe\b|\bcoffee\b/.test(n)) return 'Hot Drinks'
    if (/\bflan\b|\bcheesecake\b|\bchurro\b/.test(n)) return 'Desserts'
    if (/\bolla\b/.test(n)) return 'Catering'
    if (/\bgift\s*card\b/.test(n)) return 'Gift Cards'
    if (/\bside\b|\brice\b|\bbeans\b|\barroz\b|\bfrijol\b|\bchips\b|\bguacamole\b|\bsalsa\b|\btortilla\b/.test(n)) return 'Sides'
    return 'Food'
}

export function computeFull16SectionZReport(params: {
    orders: ZReportOrderInput[]
    cashEvents: ShiftXReportCashEventInput[]
    timeclockEntries?: ZReportLaborInput[]
    storeNumber: number
    storeName: string
    businessDate: string
    countedCash: number
    declaredCashTips?: number
    removedItemsCount?: number
    removedItemsEstimatedUsd?: number
    closedBy?: string
    shiftLabel?: 'AM' | 'PM' | 'FULL_DAY'
    managerSigned?: boolean
}): Full16SectionZReport {
    const shift = params.shiftLabel || 'FULL_DAY'
    const storeOrders = (params.orders || []).filter(o => {
        if (Number(o.store_number || 0) !== params.storeNumber) return false
        if (params.businessDate && o.business_date && String(o.business_date) !== params.businessDate) return false
        if (shift !== 'FULL_DAY' && o.created_at) {
            const h24 = extractLaHour24(o.created_at)
            const isAm = h24 >= 6 && h24 < 17
            if (shift === 'AM' && !isAm) return false
            if (shift === 'PM' && isAm) return false
        }
        return true
    })
    const x = computeShiftXReport(storeOrders, params.cashEvents, params.storeNumber, params.businessDate)

    const catMap = new Map<string, { qty: number; amount: number }>()
    const discMap = new Map<string, { count: number; amount: number }>()

    let cardTips = 0
    let cardTipsAlreadyInTotal = 0
    let cashOrderTips = 0
    let giftCardSales = 0
    let offlineSafCount = 0
    let offlineSafTotal = 0
    let wasteCount = 0
    let refundCount = 0
    let estimatedVoidAmount = 0
    let discountedOrdersCount = 0
    let voidedLegacyCashSaleTotal = 0
    let voidedLegacyCashRefundTotal = 0

    const parseRefundReason = (raw: string | null | undefined): { isRefund: boolean; isCashRefund: boolean; amount: number } => {
        const text = String(raw || '').trim()
        const upper = text.toUpperCase()
        if (!upper.includes('REFUND')) return { isRefund: false, isCashRefund: false, amount: 0 }
        const amtMatch = text.match(/\$\s*(\d+(?:\.\d{1,2})?)/)
        const parsedAmt = amtMatch ? r2(Number(amtMatch[1])) : 0
        const isCashRefund = /REFUND\s*\(\s*CASH\b/i.test(text)
        return { isRefund: true, isCashRefund, amount: parsedAmt }
    }

    for (const o of storeOrders) {
        const refundMeta = parseRefundReason(o.void_reason)
        if (o.is_voided) {
            if (o.is_waste) wasteCount += 1
            if (refundMeta.isRefund) refundCount += 1
            estimatedVoidAmount += refundMeta.isRefund && refundMeta.amount > 0
                ? refundMeta.amount
                : Math.max(0, Number(o.subtotal || 0))
            // Defensive double-cash-subtraction guard: if a legacy cash order was marked is_voided=true
            // AND also logged a CASH_REFUND ledger event, computeShiftXReport both omitted its entire
            // origCashTotal and subtracted CASH_REFUND. Track origCashTotal so we add it back once when
            // CASH_REFUND ledger events exist ($100 legacy voided sale + $20 CASH_REFUND -> -$20 + $100 = $80).
            const origMethod = String(o.payment_method || '').trim().toUpperCase()
            if (refundMeta.isCashRefund && origMethod === 'CASH') {
                const origCashTotal = Math.max(0, Number(o.total_amount || 0))
                const refundedPart = refundMeta.amount > 0 ? Math.min(origCashTotal, refundMeta.amount) : origCashTotal
                voidedLegacyCashSaleTotal = r2(voidedLegacyCashSaleTotal + origCashTotal)
                voidedLegacyCashRefundTotal = r2(voidedLegacyCashRefundTotal + refundedPart)
            }
            continue
        }
        if (refundMeta.isRefund) {
            refundCount += 1
            estimatedVoidAmount = r2(estimatedVoidAmount + (refundMeta.amount > 0 ? refundMeta.amount : Math.max(0, Number(o.total_amount || 0))))
        }
        const method = String(o.payment_method || '').trim().toUpperCase()
        const capture = String(o.payment_capture_mode || '').trim().toUpperCase()
        const isPendingWindow = method === 'PENDING_WINDOW' || capture === 'PENDING_WINDOW'

        const sub = Math.max(0, Number(o.subtotal || 0))
        const tax = Math.max(0, Number(o.tax_amount || 0))
        const total = Math.max(0, Number(o.total_amount || 0))
        const derivedTip = r2(Math.max(0, total - sub - tax))
        const hasExplicitTip = typeof o.tip_amount === 'number' && Number.isFinite(o.tip_amount)
        const tip = isPendingWindow
            ? 0
            : hasExplicitTip
                ? Math.max(0, r2(o.tip_amount as number))
                : derivedTip >= 0.01
                    ? derivedTip
                    : 0
        const tipIncludedInTotal = tip > 0 && derivedTip >= tip - 0.02

        if (!isPendingWindow && tip > 0) {
            if (method === 'CASH') {
                cashOrderTips = r2(cashOrderTips + tip)
            } else if (method !== 'EBT_FOOD' && method !== 'EBT_CALFRESH') {
                cardTips = r2(cardTips + tip)
                if (tipIncludedInTotal) {
                    cardTipsAlreadyInTotal = r2(cardTipsAlreadyInTotal + tip)
                }
            }
        }
        if (!isPendingWindow && o.created_offline) {
            offlineSafCount += 1
            offlineSafTotal = r2(offlineSafTotal + total)
        }
        if (!isPendingWindow) {
            if (method === 'GIFT_CARD') {
                giftCardSales = r2(giftCardSales + total)
            } else if (method === 'SPLIT_EBT_MIXED') {
                const sec = String(o.split_secondary_method || '').toUpperCase()
                if (sec.includes('GIFT_CARD:')) {
                    for (const token of sec.split('+')) {
                        const [mKey, amtStr] = token.split(':')
                        if (mKey === 'GIFT_CARD') {
                            giftCardSales = r2(giftCardSales + Math.max(0, Number(amtStr || 0)))
                        }
                    }
                }
            }
        }
        const disc = Math.max(0, Number(o.discount_amount || 0))
        if (disc > 0) {
            discountedOrdersCount += 1
            const reason = String(o.discount_reason || 'Manager Discount').trim()
            const prev = discMap.get(reason) || { count: 0, amount: 0 }
            prev.count += 1
            prev.amount = r2(prev.amount + disc)
            discMap.set(reason, prev)
        }
        if (Array.isArray(o.items)) {
            for (const it of o.items) {
                const cat = classifyItemSalesCategory(String(it?.name || ''))
                const qty = Math.max(1, Number(it?.qty || 1))
                const amt = r2(Math.max(0, Number(it?.unitPrice || 0)) * qty)
                const prev = catMap.get(cat) || { qty: 0, amount: 0 }
                prev.qty += qty
                prev.amount = r2(prev.amount + amt)
                catMap.set(cat, prev)
            }
        }
    }

    const salesCategories = [...catMap.entries()]
        .map(([category, v]) => ({ category, qty: v.qty, amount: v.amount }))
        .sort((a, b) => b.amount - a.amount)

    const byReason = [...discMap.entries()]
        .map(([reason, v]) => ({ reason, count: v.count, amount: v.amount }))
        .sort((a, b) => b.amount - a.amount)

    const laborRows = (params.timeclockEntries || []).filter(l => {
        if (l.store_number !== undefined && l.store_number !== null && Number(l.store_number) !== params.storeNumber) {
            return false
        }
        if (params.businessDate && l.business_date && String(l.business_date) !== params.businessDate) {
            return false
        }
        return true
    })
    const uniqueStaff = new Set(laborRows.map(l => String(l.employee_name || '').trim()).filter(Boolean))
    const totalLaborMins = laborRows.reduce((s, l) => s + Math.max(0, Number(l.shift_elapsed_minutes || 0)), 0)
    const totalLaborHours = r2(totalLaborMins / 60)
    // California AB 1228 Fast Food minimum wage $20/hr baseline
    const estimatedLaborCostUsd = r2(totalLaborHours * 20.0)
    const laborPctOfNetSales = x.netSales > 0 ? r2((estimatedLaborCostUsd / x.netSales) * 100) : 0
    const mealPenaltyWarnings = laborRows.filter(l => Boolean(l.meal_penalty_warning)).length

    const legacyCashAddBack =
        voidedLegacyCashSaleTotal > 0 && x.cashRefunds > 0
            ? voidedLegacyCashRefundTotal > 0 && x.cashRefunds < voidedLegacyCashRefundTotal
                ? r2((voidedLegacyCashSaleTotal * x.cashRefunds) / voidedLegacyCashRefundTotal)
                : voidedLegacyCashSaleTotal
            : 0
    const adjustedExpectedDrawerCash = r2(x.expectedDrawerCash + legacyCashAddBack)
    const counted = r2(Math.max(0, params.countedCash))
    const variance = r2(counted - adjustedExpectedDrawerCash)
    const varianceStatus: 'EXACT' | 'OVER' | 'SHORT' = Math.abs(variance) < 0.01 ? 'EXACT' : variance > 0 ? 'OVER' : 'SHORT'
    const declaredTips = r2(Math.max(0, params.declaredCashTips || 0) + cashOrderTips)
    const expectedDeposit = r2(Math.max(0, adjustedExpectedDrawerCash - x.startingBank))
    // computeShiftXReport already separates giftCardSales from cardSales — never subtract giftCardSales a second time!
    const resolvedGiftCardSales = r2(Math.max(x.giftCardSales || 0, giftCardSales))
    const cardTenderCollected = r2(Math.max(0, x.cardSales))
    const cardSalesExTip = r2(Math.max(0, cardTenderCollected - cardTipsAlreadyInTotal))
    const cardTotalWithTips = r2(cardSalesExTip + cardTips)

    return {
        storeNumber: params.storeNumber,
        storeName: params.storeName,
        businessDate: params.businessDate,
        generatedAtIso: new Date().toISOString(),
        closedBy: params.closedBy || 'Manager en Turno',
        shiftLabel: shift,
        enabledSections: Z_REPORT_16_SECTIONS,
        salesTax: {
            taxRatePct: getStoreTaxRatePct(params.storeNumber),
            taxableSales: r2(Math.max(0, x.netSales - x.ebtFoodSales)),
            nonTaxableEbtSales: x.ebtFoodSales,
            taxCollected: x.totalTax,
            netSales: x.netSales,
            grossSales: x.grossSales,
        },
        salesCategories,
        revenueCenter: {
            name: 'Counter / QSR (All)',
            orderCount: x.orderCount,
            netSales: x.netSales,
        },
        paymentDetails: {
            orderCount: x.orderCount,
            paidOrderCount: x.paidOrderCount,
            pendingWindowCount: x.pendingWindowCount,
            pendingWindowTotal: x.pendingWindowTotal,
            avgTicket: x.avgTicket,
            totalCollected: x.totalCollected,
            offlineSafCount,
            offlineSafTotal: r2(offlineSafTotal),
        },
        serverTipOuts: {
            cardTips: r2(cardTips),
            declaredCashTips: declaredTips,
            totalTips: r2(cardTips + declaredTips),
        },
        totalVoid: {
            voidCount: x.voidCount,
            wasteCount,
            refundCount,
            estimatedVoidAmount: r2(estimatedVoidAmount),
        },
        totalDiscounts: {
            discountedOrdersCount,
            totalDiscountAmount: x.totalDiscounts,
            byReason,
        },
        creditCardBreakdown: {
            cardSales: cardSalesExTip,
            cardTips: r2(cardTips),
            cardTotalWithTips,
            giftCardSales: resolvedGiftCardSales,
        },
        paymentsBreakdown: {
            cash: x.cashSales,
            card: cardTenderCollected,
            ebtFood: x.ebtFoodSales,
            ebtCash: x.ebtCashSales,
            giftCard: resolvedGiftCardSales,
            delivery3pd: x.deliverySales,
            total: x.totalCollected,
        },
        payoutBreakdown: {
            paidIns: x.paidIns,
            safeDrops: x.safeDrops,
            paidOuts: x.paidOuts,
            cashRefunds: x.cashRefunds,
            noSaleCount: x.noSaleCount,
        },
        depositSummary: {
            startingBank: x.startingBank,
            expectedCloseoutCash: adjustedExpectedDrawerCash,
            expectedDeposit,
        },
        delivery: {
            forHere: x.channels.forHere,
            toGo: x.channels.toGo,
            driveThru: x.channels.driveThru,
            delivery3pd: x.channels.delivery,
        },
        totalRemoval: {
            removedItemsCount: Math.max(0, Math.floor(params.removedItemsCount || 0)),
            removedItemsEstimatedUsd: r2(Math.max(0, params.removedItemsEstimatedUsd || 0)),
        },
        labor: {
            activeStaffCount: uniqueStaff.size,
            totalLaborHours,
            estimatedLaborCostUsd,
            laborPctOfNetSales,
            mealPenaltyWarnings,
        },
        cashOverShort: {
            expectedCash: adjustedExpectedDrawerCash,
            countedCash: counted,
            variance,
            status: varianceStatus,
        },
        employeeSignature: {
            managerName: params.closedBy || 'Manager en Turno',
            signed: Boolean(params.managerSigned),
            signedAtIso: params.managerSigned ? new Date().toISOString() : null,
        },
    }
}

// =============================================================================
// 9. TOASTWEB 11-CARD SALES SUMMARY + 24-HOUR (6 AM -> 5 AM) ENGINE
// =============================================================================
export interface HourlySalesBucket {
    /** Business-day ordered slot 0..23 where 0 = 6 AM, 11 = 5 PM (PM Shift start), 23 = 5 AM */
    slotIndex: number
    hour24: number
    label: string
    orders: number
    netSales: number
    totalCollected: number
}

export interface ToastParitySalesSummary {
    zReport: Full16SectionZReport
    hourly24: HourlySalesBucket[]
    dayparts: {
        amShift: { orders: number; netSales: number }
        pmShift: { orders: number; netSales: number }
        lateNight: { orders: number; netSales: number }
    }
    loyaltyCapture: {
        ordersWithPhone: number
        captureRatePct: number
    }
}

const HOUR_LABELS_6AM_TO_5AM: { hour24: number; label: string }[] = [
    { hour24: 6, label: '6 AM' }, { hour24: 7, label: '7 AM' }, { hour24: 8, label: '8 AM' },
    { hour24: 9, label: '9 AM' }, { hour24: 10, label: '10 AM' }, { hour24: 11, label: '11 AM' },
    { hour24: 12, label: '12 PM' }, { hour24: 13, label: '1 PM' }, { hour24: 14, label: '2 PM' },
    { hour24: 15, label: '3 PM' }, { hour24: 16, label: '4 PM' }, { hour24: 17, label: '5 PM' },
    { hour24: 18, label: '6 PM' }, { hour24: 19, label: '7 PM' }, { hour24: 20, label: '8 PM' },
    { hour24: 21, label: '9 PM' }, { hour24: 22, label: '10 PM' }, { hour24: 23, label: '11 PM' },
    { hour24: 0, label: '12 AM' }, { hour24: 1, label: '1 AM' }, { hour24: 2, label: '2 AM' },
    { hour24: 3, label: '3 AM' }, { hour24: 4, label: '4 AM' }, { hour24: 5, label: '5 AM' },
]

function extractLaHour24(iso?: string | null): number {
    if (!iso) return 12
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return 12
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hour: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(d)
    const h = parseInt(parts.find(p => p.type === 'hour')?.value || '12', 10)
    return Number.isFinite(h) ? h % 24 : 12
}

export function computeToastParitySalesSummary(params: {
    orders: ZReportOrderInput[]
    cashEvents: ShiftXReportCashEventInput[]
    timeclockEntries?: ZReportLaborInput[]
    storeNumber: number
    storeName: string
    businessDate: string
}): ToastParitySalesSummary {
    const zReport = computeFull16SectionZReport({
        ...params,
        countedCash: 0,
    })
    const hourly24: HourlySalesBucket[] = HOUR_LABELS_6AM_TO_5AM.map((h, idx) => ({
        slotIndex: idx,
        hour24: h.hour24,
        label: h.label,
        orders: 0,
        netSales: 0,
        totalCollected: 0,
    }))

    const dayparts = {
        amShift: { orders: 0, netSales: 0 }, // 6:00 AM - 4:59 PM
        pmShift: { orders: 0, netSales: 0 }, // 5:00 PM - 11:59 PM
        lateNight: { orders: 0, netSales: 0 }, // 12:00 AM - 5:59 AM
    }

    let ordersWithPhone = 0
    let activeOrders = 0

    for (const o of params.orders || []) {
        if (Number(o.store_number || 0) !== params.storeNumber) continue
        if (params.businessDate && o.business_date && String(o.business_date) !== params.businessDate) continue
        if (o.is_voided) continue
        activeOrders += 1
        if (o.loyalty_phone && String(o.loyalty_phone).trim().length >= 7) {
            ordersWithPhone += 1
        }
        const h24 = extractLaHour24(o.created_at)
        const slotIdx = (h24 + 18) % 24 // 6 AM -> 0, 5 PM -> 11, 5 AM -> 23
        const sub = Math.max(0, Number(o.subtotal || 0))
        const tot = Math.max(0, Number(o.total_amount || 0))
        if (hourly24[slotIdx]) {
            hourly24[slotIdx].orders += 1
            hourly24[slotIdx].netSales = r2(hourly24[slotIdx].netSales + sub)
            hourly24[slotIdx].totalCollected = r2(hourly24[slotIdx].totalCollected + tot)
        }
        if (h24 >= 6 && h24 < 17) {
            dayparts.amShift.orders += 1
            dayparts.amShift.netSales = r2(dayparts.amShift.netSales + sub)
        } else if (h24 >= 17) {
            dayparts.pmShift.orders += 1
            dayparts.pmShift.netSales = r2(dayparts.pmShift.netSales + sub)
        } else {
            dayparts.lateNight.orders += 1
            dayparts.lateNight.netSales = r2(dayparts.lateNight.netSales + sub)
        }
    }

    return {
        zReport,
        hourly24,
        dayparts,
        loyaltyCapture: {
            ordersWithPhone,
            captureRatePct: activeOrders > 0 ? r2((ordersWithPhone / activeOrders) * 100) : 0,
        },
    }
}

// =============================================================================
// 10. VERIFIED TOAST EXIT & SAVINGS FLEET DATA (15/15 STORES — NOV 2026 LIVE AUDIT)
// =============================================================================
export interface ToastFleetStoreRow {
    storeNumber: number
    name: string
    hasDriveThru: boolean
    ebtEnabled: boolean
    monthlyInvoiceUsd: number
    contractRenewalIso: string
    urgency: 'CRITICAL' | 'UPCOMING' | 'STANDARD'
    posCount: number
    kdsCount: number
    kioskCount: number
    handheldCount: number
    totalDevices: number
    monthlyLeakUsd: number
    notesEs: string
    notesEn: string
}

export const TOAST_FLEET_15_STORES: ToastFleetStoreRow[] = [
    {
        storeNumber: 4, name: 'Azusa', hasDriveThru: false, ebtEnabled: true,
        monthlyInvoiceUsd: 533.50, contractRenewalIso: '2026-12-06', urgency: 'CRITICAL',
        posCount: 3, kdsCount: 1, kioskCount: 0, handheldCount: 0, totalDevices: 4, monthlyLeakUsd: 40,
        notesEs: 'Renueva 6 Dic 2026 · Fuga Toast Retail $25/mes sin uso + 3PD $90 vs $75',
        notesEn: 'Renews Dec 6, 2026 · Unused Toast Retail $25/mo + 3PD $90 vs $75',
    },
    {
        storeNumber: 10, name: 'La Puente', hasDriveThru: true, ebtEnabled: true,
        monthlyInvoiceUsd: 684.00, contractRenewalIso: '2027-01-03', urgency: 'CRITICAL',
        posCount: 7, kdsCount: 2, kioskCount: 0, handheldCount: 0, totalDevices: 9, monthlyLeakUsd: 15,
        notesEs: 'Renueva 3 Ene 2027 · Drive-Thru 2 KDS (KDS 2 + Expediter), sin financiamiento',
        notesEn: 'Renews Jan 3, 2027 · Drive-Thru 2 KDS (KDS 2 + Expediter), unfinanced',
    },
    {
        storeNumber: 1, name: 'Rialto', hasDriveThru: false, ebtEnabled: false,
        monthlyInvoiceUsd: 533.50, contractRenewalIso: '2027-04-18', urgency: 'UPCOMING',
        posCount: 3, kdsCount: 1, kioskCount: 0, handheldCount: 0, totalDevices: 4, monthlyLeakUsd: 65,
        notesEs: 'Email Marketing $50/mes sin uso + sin descuento Gift/Online/Loyalty · Sin EBT',
        notesEn: 'Unused Email Marketing $50/mo + missing Gift/Online/Loyalty discounts · No EBT',
    },
    {
        storeNumber: 16, name: 'Downey', hasDriveThru: false, ebtEnabled: true,
        monthlyInvoiceUsd: 558.50, contractRenewalIso: '2027-09-29', urgency: 'UPCOMING',
        posCount: 3, kdsCount: 1, kioskCount: 0, handheldCount: 0, totalDevices: 4, monthlyLeakUsd: 65,
        notesEs: 'Email Marketing $50/mes sin uso (0 campañas reales)',
        notesEn: 'Unused Email Marketing $50/mo (0 live campaigns)',
    },
    {
        storeNumber: 3, name: 'West Covina', hasDriveThru: true, ebtEnabled: true,
        monthlyInvoiceUsd: 684.00, contractRenewalIso: '2027-11-15', urgency: 'STANDARD',
        posCount: 7, kdsCount: 2, kioskCount: 0, handheldCount: 0, totalDevices: 9, monthlyLeakUsd: 15,
        notesEs: 'Drive-Thru (2 KDS)',
        notesEn: 'Drive-Thru (2 KDS)',
    },
    {
        storeNumber: 6, name: 'LA Central', hasDriveThru: true, ebtEnabled: true,
        monthlyInvoiceUsd: 1004.00, contractRenewalIso: '2027-11-15', urgency: 'STANDARD',
        posCount: 7, kdsCount: 2, kioskCount: 3, handheldCount: 1, totalDevices: 13, monthlyLeakUsd: 285,
        notesEs: '3 Kiosks ($270/mes) eliminables con /gavilan-pos/kiosk + Handheld $50/mes',
        notesEn: '3 Kiosks ($270/mo) replaced by /gavilan-pos/kiosk + Handheld $50/mo',
    },
    {
        storeNumber: 12, name: 'Norwalk', hasDriveThru: true, ebtEnabled: true,
        monthlyInvoiceUsd: 693.50, contractRenewalIso: '2027-11-15', urgency: 'STANDARD',
        posCount: 6, kdsCount: 2, kioskCount: 0, handheldCount: 1, totalDevices: 9, monthlyLeakUsd: 15,
        notesEs: 'Drive-Thru (2 KDS) + Handheld $50/mes',
        notesEn: 'Drive-Thru (2 KDS) + Handheld $50/mo',
    },
    {
        storeNumber: 14, name: 'Lynwood', hasDriveThru: true, ebtEnabled: true,
        monthlyInvoiceUsd: 738.00, contractRenewalIso: '2027-11-15', urgency: 'STANDARD',
        posCount: 7, kdsCount: 2, kioskCount: 0, handheldCount: 1, totalDevices: 10, monthlyLeakUsd: 15,
        notesEs: 'Tienda Piloto Gavilan POS · Drive-Thru (2 KDS) + Handheld $40/mes',
        notesEn: 'Gavilan POS Pilot Store · Drive-Thru (2 KDS) + Handheld $40/mo',
    },
    {
        storeNumber: 15, name: 'South Gate', hasDriveThru: true, ebtEnabled: true,
        monthlyInvoiceUsd: 724.00, contractRenewalIso: '2027-11-15', urgency: 'STANDARD',
        posCount: 7, kdsCount: 2, kioskCount: 0, handheldCount: 1, totalDevices: 10, monthlyLeakUsd: 15,
        notesEs: 'Drive-Thru (2 KDS) + Handheld $40/mes',
        notesEn: 'Drive-Thru (2 KDS) + Handheld $40/mo',
    },
    {
        storeNumber: 5, name: 'LA Broadway', hasDriveThru: false, ebtEnabled: true,
        monthlyInvoiceUsd: 543.50, contractRenewalIso: '2027-11-29', urgency: 'STANDARD',
        posCount: 3, kdsCount: 2, kioskCount: 0, handheldCount: 0, totalDevices: 5, monthlyLeakUsd: 27.5,
        notesEs: 'KDS 1 sin descuento ($35/mes vs $22.50) · Solo 14 signups Loyalty en 60d',
        notesEn: 'Undiscounted KDS 1 ($35/mo vs $22.50) · Only 14 Loyalty signups in 60d',
    },
    {
        storeNumber: 7, name: 'Slauson', hasDriveThru: false, ebtEnabled: true,
        monthlyInvoiceUsd: 508.50, contractRenewalIso: '2027-11-29', urgency: 'STANDARD',
        posCount: 3, kdsCount: 1, kioskCount: 0, handheldCount: 0, totalDevices: 4, monthlyLeakUsd: 15,
        notesEs: 'Configuración estándar',
        notesEn: 'Standard setup',
    },
    {
        storeNumber: 8, name: 'Hollywood', hasDriveThru: false, ebtEnabled: true,
        monthlyInvoiceUsd: 808.50, contractRenewalIso: '2027-11-29', urgency: 'STANDARD',
        posCount: 3, kdsCount: 1, kioskCount: 3, handheldCount: 0, totalDevices: 7, monthlyLeakUsd: 315,
        notesEs: '3 Kiosks a $100/mes ($300/mes) eliminables con /gavilan-pos/kiosk',
        notesEn: '3 Kiosks at $100/mo ($300/mo) replaced by /gavilan-pos/kiosk',
    },
    {
        storeNumber: 9, name: 'Santa Ana', hasDriveThru: false, ebtEnabled: false,
        monthlyInvoiceUsd: 556.00, contractRenewalIso: '2027-11-29', urgency: 'STANDARD',
        posCount: 3, kdsCount: 1, kioskCount: 0, handheldCount: 0, totalDevices: 4, monthlyLeakUsd: 62.5,
        notesEs: 'Sobreprecio +$47.50/mes (Online $75 + Loyalty $45) · Sin EBT',
        notesEn: 'Overpriced +$47.50/mo (Online $75 + Loyalty $45) · No EBT',
    },
    {
        storeNumber: 11, name: 'Huntington Park', hasDriveThru: false, ebtEnabled: true,
        monthlyInvoiceUsd: 493.50, contractRenewalIso: '2027-11-29', urgency: 'STANDARD',
        posCount: 3, kdsCount: 1, kioskCount: 0, handheldCount: 0, totalDevices: 4, monthlyLeakUsd: 0,
        notesEs: 'Única tienda con 3PD a $75/mes (referencia para nivelar otras 14 tiendas)',
        notesEn: 'Only store at $75/mo 3PD (benchmark to level other 14 stores)',
    },
    {
        storeNumber: 13, name: 'Bell', hasDriveThru: false, ebtEnabled: true,
        monthlyInvoiceUsd: 508.50, contractRenewalIso: '2027-11-29', urgency: 'STANDARD',
        posCount: 3, kdsCount: 1, kioskCount: 0, handheldCount: 0, totalDevices: 4, monthlyLeakUsd: 15,
        notesEs: 'Configuración estándar',
        notesEn: 'Standard setup',
    },
]

export const TOAST_EXIT_SUMMARY = {
    totalStores: 15,
    monthlySaaSUsd: 9571.50,
    annualSaaSUsd: 114858.00,
    kioskMonthlySaaSUsd: 570.00, // #6 Central ($270) + #8 Hollywood ($300)
    kioskAnnualSaaSUsd: 6840.00,
    totalDevices: 100, // 68 POS + 22 KDS + 6 Kiosk + 4 Handheld
    posDevices: 68,
    kdsDevices: 22,
    kioskDevices: 6,
    handheldDevices: 4,
    verifiedCardEffectiveRatePct: 1.8212,
    toastCapitalLoanUsd: 0.0,
    thirdPartyAnnualCommissionsUsd: 2630000,
    immediateReclaimableMonthlyUsd: 395.0,
} as const

// ============================================================================
// 11. POLITICA CORPORATIVA DE PREPARACION PARA OLLAS (96 OZ) Y CATERING
//     Incidente Santa Ana (2026-12-03): 2x Champurrado To-Go Box (96oz)
//     salieron con 5 min en delivery y la cajera sirvio 2 vasos chicos.
//     Regla oficial Tacos Gavilan (calibrada a 40 min por direccion):
//     - >= 2 Ollas / Cajas 96 oz (Champurrado o Cafe de Olla) => 40 MIN
//       estimado minimo + retencion de despacho de repartidor (driver hold 30m).
//     - Fiesta Platters / Party Trays => 60 MIN (1 HR) minimo.
//     - >= 1 Caja 96 oz / Olla => Alarma visual obligatoria en KDS y ticket
//       termico ("CAJA GRANDE 96 OZ / OLLA — NO VASO CHICO").
//     - Proteccion critica: "Cafe de olla" (vaso 16 oz $3.79) NO es olla 96 oz;
//       unicamente "Olla Cafe de olla", "Olla Champurrado", "96oz / 96 oz",
//       "To-Go Box", "Tote" o "Caja ... Champurrado/Cafe" disparan la regla.
// ============================================================================

export const BULK_OLLAS_96OZ_THRESHOLD_QTY = 2
export const BULK_OLLAS_96OZ_PREP_MINUTES = 40
export const CATERING_PARTY_TRAY_PREP_MINUTES = 60
export const CATERING_LARGE_ORDER_PREP_MINUTES = 90
export const ONLINE_LARGE_ORDER_60M_THRESHOLD_USD = 140
export const ONLINE_XL_ORDER_90M_THRESHOLD_USD = 500
export const KDS_EARLY_BUMP_GUARD_CATERING_SEC = 1800 // 30 min guard for 60/90 min Fiesta Platters
export const KDS_EARLY_BUMP_GUARD_OLLAS_SEC = 900     // 15 min guard for 40 min >=2 Ollas 96 oz
export const BULK_DRIVER_DISPATCH_BUFFER_MINUTES = 10
export const STANDARD_DELIVERY_PREP_MINUTES = 15
export const STANDARD_PICKUP_PREP_MINUTES = 10

function normalizeBulkText(raw: string | null | undefined): string {
    return String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
}

/**
 * Detecta con precision si un platillo es una Caja/Olla Grande de bebida caliente
 * (96 oz: Champurrado To-Go Box 96oz, Olla Champurrado, Olla Cafe de olla),
 * excluyendo estrictamente el vaso individual "Champurrado" o "Cafe de olla" (16 oz).
 */
export function isBulkHotBeverage96Oz(itemName: string | null | undefined): boolean {
    const n = normalizeBulkText(itemName)
    if (!n) return false

    // Cualquier presentacion explicita de 96 oz / 192 oz / 288 oz / To-Go Box / Tote / Caja de bebida caliente
    if (/\b(96|192|288)\s*oz\b/.test(n)) return true
    if (/(champurrado|cafe|coffee|atole)/.test(n) && /(to[\s-]*go\s*box|\bbox\b|\btote\b|\bcaja\b|\bcontenedor\b|2[\s-]*pack|3[\s-]*pack)/.test(n)) {
        return true
    }
    // "Olla Champurrado", "2x Ollas Champurrado", "Olla Cafe de olla", "Olla de Champurrado" (pero NO "Cafe de olla" 16oz!)
    if (/^(2x?\s+|3x?\s+)?ollas?\b/.test(n) || /\bollas?\s+(de\s+)?(champurrado|cafe|atole)\b/.test(n) || /\b(champurrado|atole)\s+ollas?\b/.test(n)) {
        return true
    }
    return false
}

/**
 * Devuelve cuantas cajas/ollas de 96 oz representa 1 unidad del platillo
 * (ej. "Champurrado To-Go Box 2-Pack (192oz)" o "2x Ollas Champurrado" => 2).
 */
export function getBulkHotBeverageOllaMultiplier(itemName: string | null | undefined): number {
    if (!isBulkHotBeverage96Oz(itemName)) return 0
    const n = normalizeBulkText(itemName)
    if (/\b288\s*oz\b|\b3[\s-]*pack\b|\b3x\s*ollas?\b|\b3\s+ollas?\b/.test(n)) return 3
    if (/\b192\s*oz\b|\b2[\s-]*pack\b|\b2x\s*ollas?\b|\b2\s+ollas?\b/.test(n)) return 2
    return 1
}

/**
 * Detecta cualquier variante real de Fiesta Platter / Party Tray de Tacos Gavilan,
 * incluyendo los 4 tamaños reales del menú Toast/DoorDash ("15 - 20 People",
 * "20 - 25 People", "25 - 30 People", "30 - 40 People") y el ítem genérico
 * "Fiesta Platters" (3rd Party Menu > Catering).
 */
export function isCateringPartyTrayItem(itemName: string | null | undefined): boolean {
    const n = normalizeBulkText(itemName)
    if (!n) return false
    if (/\b(party\s*trays?|fiesta\s*platters?|fiesta\s*trays?|charolas?\s*fiesta)\b/.test(n)) return true
    if (/\b(15\s*-\s*20|20\s*-\s*25|25\s*-\s*30|30\s*-\s*40)\s*people\b/.test(n)) return true
    if (/^\d+\s*-\s*\d+\s*people\b/.test(n)) return true
    return false
}

export interface BulkPrepPolicyItemInput {
    name?: string | null
    qty?: number | null
    quantity?: number | null
}

export interface BulkPrepPolicyOptions {
    subtotalUsd?: number | null
}

export interface BulkPrepTimePolicyResult {
    estimatedPrepMinutes: number
    driverDispatchHoldMinutes: number
    requiresExtendedPrep: boolean
    requiresBulkSizeAlarm: boolean
    bulkOllasQty: number
    bulkOllasTotalOz: number
    partyTrayQty: number
    reasonCode:
        | 'STANDARD'
        | 'SINGLE_OLLA_96OZ'
        | 'BULK_OLLAS_96OZ_40MIN'
        | 'CATERING_PARTY_TRAY_60MIN'
        | 'CATERING_LARGE_ORDER_90MIN'
    warningEs: string | null
    warningEn: string | null
    bulkItemNames: string[]
}

export function evaluateBulkPrepTimePolicy(
    items: BulkPrepPolicyItemInput[],
    channel: 'DELIVERY' | 'PICKUP' | 'IN_STORE' | 'DRIVE_THRU' | 'KIOSK' = 'DELIVERY',
    options?: BulkPrepPolicyOptions
): BulkPrepTimePolicyResult {
    let bulkOllasQty = 0
    let partyTrayQty = 0
    const bulkItemNames: string[] = []

    for (const item of items || []) {
        const qty = Math.max(0, Math.floor(Number(item.qty ?? item.quantity ?? 1) || 0))
        if (qty <= 0) continue
        const name = String(item.name || '').trim()
        const ollaMultiplier = getBulkHotBeverageOllaMultiplier(name)
        if (ollaMultiplier > 0) {
            bulkOllasQty += qty * ollaMultiplier
            bulkItemNames.push(`${qty}x ${name}`)
        }
        if (isCateringPartyTrayItem(name)) {
            partyTrayQty += qty
        }
    }

    const subtotalUsd = Math.max(0, Number(options?.subtotalUsd ?? 0) || 0)
    const isRemoteChannel = channel === 'DELIVERY' || channel === 'PICKUP'
    const bulkOllasTotalOz = bulkOllasQty * 96
    const baseMinutes = channel === 'DELIVERY' ? STANDARD_DELIVERY_PREP_MINUTES : STANDARD_PICKUP_PREP_MINUTES

    // Paridad Toast 15/15 tiendas: >= $500 o >= 2 Fiesta Platters => 90 min (1.5 hr)
    if (partyTrayQty >= 2 || (isRemoteChannel && subtotalUsd >= ONLINE_XL_ORDER_90M_THRESHOLD_USD)) {
        const mins = CATERING_LARGE_ORDER_PREP_MINUTES
        return {
            estimatedPrepMinutes: mins,
            driverDispatchHoldMinutes: Math.max(0, mins - BULK_DRIVER_DISPATCH_BUFFER_MINUTES),
            requiresExtendedPrep: true,
            requiresBulkSizeAlarm: bulkOllasQty > 0,
            bulkOllasQty,
            bulkOllasTotalOz,
            partyTrayQty,
            reasonCode: 'CATERING_LARGE_ORDER_90MIN',
            warningEs: bulkOllasQty > 0
                ? `Orden grande (${partyTrayQty > 0 ? `${partyTrayQty} Fiesta Platters` : `$${subtotalUsd.toFixed(0)} USD`}) + ${bulkOllasQty} Olla(s) 96 oz: requiere mínimo ${mins} min (1.5 h). NO dar bump prematuro ni servir vaso chico.`
                : `Orden grande (${partyTrayQty > 0 ? `${partyTrayQty} Fiesta Platters` : `$${subtotalUsd.toFixed(0)} USD`}): requiere mínimo ${mins} min (1.5 horas) de preparación.`,
            warningEn: bulkOllasQty > 0
                ? `Large order (${partyTrayQty > 0 ? `${partyTrayQty} Fiesta Platters` : `$${subtotalUsd.toFixed(0)} USD`}) + ${bulkOllasQty} × 96 oz Box/Pot: requires ${mins}-min (1.5 hr) prep. DO NOT bump early or pour small cups.`
                : `Large order (${partyTrayQty > 0 ? `${partyTrayQty} Fiesta Platters` : `$${subtotalUsd.toFixed(0)} USD`}): requires a minimum ${mins}-minute (1.5 hours) prep time.`,
            bulkItemNames,
        }
    }

    // Paridad Toast 15/15 tiendas: Fiesta Platter o orden online/delivery >= $140 => 60 min (1 hora)
    if (partyTrayQty >= 1 || (isRemoteChannel && subtotalUsd >= ONLINE_LARGE_ORDER_60M_THRESHOLD_USD)) {
        const mins = CATERING_PARTY_TRAY_PREP_MINUTES
        return {
            estimatedPrepMinutes: mins,
            driverDispatchHoldMinutes: Math.max(0, mins - BULK_DRIVER_DISPATCH_BUFFER_MINUTES),
            requiresExtendedPrep: true,
            requiresBulkSizeAlarm: bulkOllasQty > 0,
            bulkOllasQty,
            bulkOllasTotalOz,
            partyTrayQty,
            reasonCode: 'CATERING_PARTY_TRAY_60MIN',
            warningEs: bulkOllasQty > 0
                ? `Pedido con Fiesta Platter (${partyTrayQty}) + ${bulkOllasQty} Olla(s) de 96 oz (${bulkOllasTotalOz} oz): requiere mínimo ${mins} min. NO servir vaso chico.`
                : partyTrayQty >= 1
                    ? `Pedido incluye Fiesta Platter / Party Tray (${partyTrayQty}): requiere mínimo ${mins} min (1 hora) de preparación.`
                    : `Pedido grande ($${subtotalUsd.toFixed(2)} USD >= $${ONLINE_LARGE_ORDER_60M_THRESHOLD_USD}): requiere mínimo ${mins} min (1 hora) de preparación.`,
            warningEn: bulkOllasQty > 0
                ? `Order includes Fiesta Platter (${partyTrayQty}) + ${bulkOllasQty} × 96 oz Box/Pot (${bulkOllasTotalOz} oz): requires ${mins}-minute prep. DO NOT pour small cups.`
                : partyTrayQty >= 1
                    ? `Order includes Fiesta Platter / Party Tray (${partyTrayQty}): requires a minimum ${mins}-minute (1 hour) prep time.`
                    : `Large order ($${subtotalUsd.toFixed(2)} USD >= $${ONLINE_LARGE_ORDER_60M_THRESHOLD_USD}): requires a minimum ${mins}-minute (1 hour) prep time.`,
            bulkItemNames,
        }
    }

    if (bulkOllasQty >= BULK_OLLAS_96OZ_THRESHOLD_QTY) {
        return {
            estimatedPrepMinutes: BULK_OLLAS_96OZ_PREP_MINUTES,
            driverDispatchHoldMinutes: Math.max(0, BULK_OLLAS_96OZ_PREP_MINUTES - BULK_DRIVER_DISPATCH_BUFFER_MINUTES),
            requiresExtendedPrep: true,
            requiresBulkSizeAlarm: true,
            bulkOllasQty,
            bulkOllasTotalOz,
            partyTrayQty,
            reasonCode: 'BULK_OLLAS_96OZ_40MIN',
            warningEs: `Pedido con ${bulkOllasQty} Ollas/Cajas de 96 oz (${bulkOllasTotalOz} oz totales): requiere mínimo ${BULK_OLLAS_96OZ_PREP_MINUTES} min de preparación. NO servir en vaso chico.`,
            warningEn: `Order includes ${bulkOllasQty} × 96 oz Boxes/Pots (${bulkOllasTotalOz} oz total): requires a minimum ${BULK_OLLAS_96OZ_PREP_MINUTES}-minute prep time. DO NOT pour small cups.`,
            bulkItemNames,
        }
    }

    if (bulkOllasQty === 1) {
        return {
            estimatedPrepMinutes: baseMinutes,
            driverDispatchHoldMinutes: 0,
            requiresExtendedPrep: false,
            requiresBulkSizeAlarm: true,
            bulkOllasQty,
            bulkOllasTotalOz,
            partyTrayQty,
            reasonCode: 'SINGLE_OLLA_96OZ',
            warningEs: 'ATENCIÓN: 1× Caja Grande 96 oz / Olla (NO servir vaso chico).',
            warningEn: 'ALERT: 1× Large 96 oz Box / Pot (DO NOT pour small cup).',
            bulkItemNames,
        }
    }

    return {
        estimatedPrepMinutes: baseMinutes,
        driverDispatchHoldMinutes: 0,
        requiresExtendedPrep: false,
        requiresBulkSizeAlarm: false,
        bulkOllasQty: 0,
        bulkOllasTotalOz: 0,
        partyTrayQty: 0,
        reasonCode: 'STANDARD',
        warningEs: null,
        warningEn: null,
        bulkItemNames: [],
    }
}

export interface KdsEarlyBumpGuardResult {
    shouldConfirmEarlyBump: boolean
    elapsedSeconds: number
    elapsedMinutes: number
    minGuardSeconds: number
    minGuardMinutes: number
    requiredPrepMinutes: number
    policy: BulkPrepTimePolicyResult
}

/**
 * Protección anti-bump prematuro para Gavilan POS KDS (lección real Lynwood Dec 18-19, 2026):
 * Evita que el personal de KDS dé bump en 5-9 min a Fiesta Platters (60-90 min) u Ollas 96 oz
 * (40 min), lo cual disparaba prematuramente SMS "Tu orden ya está lista" y despachaba repartidores.
 */
export function evaluateKdsEarlyBumpGuard(
    items: BulkPrepPolicyItemInput[],
    channel: 'DELIVERY' | 'PICKUP' | 'IN_STORE' | 'DRIVE_THRU' | 'KIOSK',
    elapsedSeconds: number,
    options?: BulkPrepPolicyOptions
): KdsEarlyBumpGuardResult {
    const safeElapsed = Math.max(0, Math.floor(Number(elapsedSeconds) || 0))
    const policy = evaluateBulkPrepTimePolicy(items, channel, options)
    if (!policy.requiresExtendedPrep) {
        return {
            shouldConfirmEarlyBump: false,
            elapsedSeconds: safeElapsed,
            elapsedMinutes: Math.floor(safeElapsed / 60),
            minGuardSeconds: 0,
            minGuardMinutes: 0,
            requiredPrepMinutes: policy.estimatedPrepMinutes,
            policy,
        }
    }
    const minGuardSeconds =
        policy.partyTrayQty >= 1 || policy.estimatedPrepMinutes >= CATERING_PARTY_TRAY_PREP_MINUTES
            ? KDS_EARLY_BUMP_GUARD_CATERING_SEC
            : KDS_EARLY_BUMP_GUARD_OLLAS_SEC
    return {
        shouldConfirmEarlyBump: safeElapsed < minGuardSeconds,
        elapsedSeconds: safeElapsed,
        elapsedMinutes: Math.floor(safeElapsed / 60),
        minGuardSeconds,
        minGuardMinutes: Math.round(minGuardSeconds / 60),
        requiredPrepMinutes: policy.estimatedPrepMinutes,
        policy,
    }
}
