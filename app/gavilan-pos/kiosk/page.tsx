/**
 * @module app/gavilan-pos/kiosk/page
 * @description Kiosco de Auto-Servicio (Self-Ordering Kiosk) nativo de Gavilan POS en Modo Claro SM TEG.
 *              Elimina los $570/mes ($6,840/año) que Tacos Gavilan paga a Toast por 6 kioscos
 *              (#6 LA Central: 3×$90 = $270/mes + #8 Hollywood: 3×$100 = $300/mes).
 *
 * @businessRules
 * - **Show Order Number: ON**: Confirmación gigante con número de orden para tablero Order Ready TV.
 * - **Taco Tuesday Auto-Pricing**: Detecta martes en `America/Los_Angeles` y aplica insignia/precio especial `$1.99` en tacos regulares.
 * - **Captura de Loyalty (`59–63%`)**: Prompt fluido de teléfono para Gavilan Rewards al inicio o antes de pagar.
 * - **Bandeja de Upsell**: Ofrece Horchata, Guacamole & Chips, Flan y Cheesecake antes del pago (cero pasteles de cumpleaños).
 * - **Card-Only / Cash-Off Toggle**: Configurable en ajustes de kiosco (predeterminado Solo Tarjeta / NFC).
 * - **Temporizador de Inactividad (Idle Auto-Reset)**: Aviso tras 45s sin toque y reinicio limpio a los 60s.
 * - **FIFO `sentDate`**: Envía `POST /api/gavilan-pos/overview` (`CREATE_ORDER`) con timestamp exacto de envío.
 * - **Marca y Sucursales LA**: Estrictamente `Tacos Gavilan`, `USD`, nombres públicos `#5/#6/#7` vía `formatCustomerStoreName()`.
 *
 * @dataFlow
 * - `GET /api/gavilan-pos/register-catalog` (caché localStorage) -> catálogo de platillos.
 * - `POST /api/gavilan-pos/overview` (`CREATE_ORDER` + `UPDATE_LOYALTY_OR_GIFTCARD`) -> KDS & Supabase.
 */

'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    Globe, ShoppingBag, UtensilsCrossed, Plus, Minus, Trash2, CreditCard, Banknote,
    CheckCircle2, Award, Phone, Settings, X, Clock, Tag, ArrowRight, RefreshCw, AlertTriangle,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import { formatCustomerStoreName, resolveCustomerStoreMeta } from '@/lib/customer-store-names'
import { getStoreTaxRatePct } from '@/lib/gavilan-pos/kds-drivethru'
import {
    REGISTER_FAMILIES,
    OFFICIAL_POS_DISCOUNTS,
    isTacoTuesdayEligibleItem,
    itemVisualStyle,
    formatRegisterCardLabels,
    requiredRulesFor,
    type RegisterCatalogItem,
    type RegisterModifierOption,
    type RegisterFamilyKey,
    type RequiredGroupRule,
} from '@/lib/gavilan-pos/register-layout'
import { CFD_DEFAULT_UPSELLS, type CfdUpsellItem } from '@/lib/gavilan-pos/cfd-sync'
import {
    GAVILAN_POS_TIPS_ENABLED,
    computeTipPresets,
    computeLoyaltyPointsEarned,
    isCaliforniaBusinessTuesday,
    evaluateBulkPrepTimePolicy,
} from '@/lib/gavilan-pos/pos-engine'
import { OfflineModeBanner } from '@/components/gavilan-pos/OfflineModeBanner'

interface KioskModifierSelection {
    label: string
    price: number
}

interface KioskCartItem {
    id: string
    guid: string
    name: string
    unitPrice: number
    regularPrice: number
    qty: number
    prepStation: string
    modifiers: KioskModifierSelection[]
    isTacoTuesdayDeal?: boolean
}

const KIOSK_CATALOG_CACHE_KEY = 'gavilan_pos_register_catalog_v1'
const KIOSK_SEQ_KEY_PREFIX = 'gavilan_pos_kiosk_seq_v1_'
const KIOSK_LOYALTY_OUTBOX_KEY = 'gavilan_pos_kiosk_loyalty_outbox_v1'
const IDLE_WARN_SECONDS = 45
const IDLE_RESET_SECONDS = 60
const usd = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`

/** Real Tacos Gavilan menu modifiers are loaded 100% live from `/api/gavilan-pos/register-catalog` (`gavilan_pos_register_modifiers`). Zero mock arrays. */
function kioskRequiredGroupTitle(rule: RequiredGroupRule, isEs: boolean): string {
    switch (rule.labelKey) {
        case 'tortilla': return isEs ? 'Tortilla (Obligatorio)' : 'Tortilla (Required)'
        case 'taco_pick': return isEs ? `Elige ${rule.min} Tacos` : `Choose ${rule.min} Tacos`
        case 'egg_style': return isEs ? 'Estilo de Huevo (Obligatorio)' : 'Egg Style (Required)'
        case 'queso_nachos': return isEs ? 'Queso en Nachos (Obligatorio)' : 'Nacho Cheese (Required)'
        case 'meat_pick': return isEs ? (rule.min > 1 ? `Elige ${rule.min} Carnes` : 'Elige tu Carne') : (rule.min > 1 ? `Choose ${rule.min} Meats` : 'Choose Your Meat')
        case 'meat_lbs': return isEs ? `Elige ${rule.min} Libras de Carne` : `Choose ${rule.min} lbs of Meat`
        case 'meat_tray_15_20': return isEs ? 'Carnes (Elige 6 × 1 lb = 6 lbs)' : 'Meats (Pick 6 × 1 lb = 6 lbs)'
        case 'meat_tray_20_25': return isEs ? 'Carnes (Elige 6 × 1.25 lb = 7.5 lbs)' : 'Meats (Pick 6 × 1.25 lb = 7.5 lbs)'
        case 'meat_tray_25_30': return isEs ? 'Carnes (Elige 10 × 1 lb = 10 lbs)' : 'Meats (Pick 10 × 1 lb = 10 lbs)'
        case 'meat_tray_30_40': return isEs ? 'Carnes (Elige 6 × 2 lb = 12 lbs)' : 'Meats (Pick 6 × 2 lb = 12 lbs)'
        case 'agua_pick': return isEs ? (rule.min > 1 ? `Elige ${rule.min} Aguas Frescas` : 'Elige tu Agua Fresca') : (rule.min > 1 ? `Choose ${rule.min} Aguas Frescas` : 'Choose Your Agua Fresca')
        default: return isEs ? 'Opción Obligatoria' : 'Required Choice'
    }
}

function nextKioskOrderNumber(storeNumber: number, stationId: string): number {
    const businessDate = getCaliforniaBusinessDate()
    const suffixMatch = stationId.match(/(\d+)/)
    const stationIdx = suffixMatch ? Math.max(1, Math.min(9, parseInt(suffixMatch[1], 10))) : 1
    const baseNum = 7000 + (stationIdx - 1) * 200
    const key = `${KIOSK_SEQ_KEY_PREFIX}${storeNumber}_${stationId}_${businessDate}`
    try {
        const raw = window.localStorage.getItem(key)
        const prev = raw ? parseInt(raw, 10) : baseNum
        const next = Number.isFinite(prev) && prev >= baseNum ? prev + 1 : baseNum + 1
        window.localStorage.setItem(key, String(next))
        return next
    } catch {
        return baseNum + 1
    }
}

function kioskModsSignature(mods: KioskModifierSelection[]): string {
    return (mods || [])
        .map(m => `${m.label}:${m.price.toFixed(2)}`)
        .sort()
        .join('|')
}

function consolidateKioskModifiers(
    mods: KioskModifierSelection[]
): Array<{ label: string; unitPrice: number; totalPrice: number; count: number }> {
    const out: Array<{ label: string; unitPrice: number; totalPrice: number; count: number }> = []
    const idxByKey = new Map<string, number>()
    for (const m of mods || []) {
        const key = `${m.label}::${m.price.toFixed(2)}`
        const existingIdx = idxByKey.get(key)
        if (existingIdx !== undefined) {
            const entry = out[existingIdx]
            entry.count += 1
            entry.totalPrice = Number((entry.unitPrice * entry.count).toFixed(2))
        } else {
            idxByKey.set(key, out.length)
            out.push({ label: m.label, unitPrice: m.price, totalPrice: m.price, count: 1 })
        }
    }
    return out
}

export default function GavilanPosKioskPage() {
    const { language, setLanguage, t } = useLanguage()
    const isEs = language === 'es'
    const tk = (k: string, o?: Record<string, unknown>) => t(`gavilan_pos.kiosk.${k}`, o)

    const [storeNumber, setStoreNumber] = useState<number>(6) // #6 LA Central default (3 kiosks)
    const [stationId, setStationId] = useState<string>('kiosk_1')
    const [stage, setStage] = useState<'WELCOME' | 'MENU' | 'UPSELL' | 'CHECKOUT' | 'CONFIRMED'>('WELCOME')
    const [diningOption, setDiningOption] = useState<'FOR_HERE' | 'TO_GO'>('FOR_HERE')
    const [activeFamily, setActiveFamily] = useState<RegisterFamilyKey>('tacos')
    const [catalog, setCatalog] = useState<RegisterCatalogItem[]>([])
    const [catalogModifiers, setCatalogModifiers] = useState<RegisterModifierOption[]>([])
    const [catalogLoading, setCatalogLoading] = useState(true)
    const [cart, setCart] = useState<KioskCartItem[]>([])
    const [guestName, setGuestName] = useState('')
    const [loyaltyPhone, setLoyaltyPhone] = useState('')
    const [tipAmount, setTipAmount] = useState<number>(0)
    const [cardOnlyMode, setCardOnlyMode] = useState<boolean>(true)
    const [paymentMethod, setPaymentMethod] = useState<'CARD_NFC' | 'CASH'>('CARD_NFC')
    const [tacoTuesdayOverride, setTacoTuesdayOverride] = useState<boolean | null>(null)
    const [settingsOpen, setSettingsOpen] = useState(false)
    const [settingsUnlocked, setSettingsUnlocked] = useState(false)
    const [settingsPin, setSettingsPin] = useState('')
    const [settingsPinErr, setSettingsPinErr] = useState('')
    const [settingsPinBusy, setSettingsPinBusy] = useState(false)
    const [submitting, setSubmitting] = useState(false)
    const [submitError, setSubmitError] = useState('')
    const [confirmedOrderNum, setConfirmedOrderNum] = useState<number>(7001)
    const [confirmedPointsEarned, setConfirmedPointsEarned] = useState<number>(0)
    const [isOnline, setIsOnline] = useState<boolean>(true)
    const [pendingOutboxCount, setPendingOutboxCount] = useState<number>(0)
    const [syncingOutbox, setSyncingOutbox] = useState<boolean>(false)
    const [retryingOnline, setRetryingOnline] = useState<boolean>(false)

    // Real DB-driven Modifier Picker Modal state (gavilan_pos_register_modifiers + requiredRulesFor)
    const [customizingItem, setCustomizingItem] = useState<RegisterCatalogItem | null>(null)
    const [modalQty, setModalQty] = useState<number>(1)
    const [modalRequiredPicks, setModalRequiredPicks] = useState<Record<string, RegisterModifierOption[]>>({})
    const [modalSelectedChipIds, setModalSelectedChipIds] = useState<string[]>([])

    // Idle auto-reset timer (visibility-safe)
    const lastInteractionRef = useRef<number>(Date.now())
    const [idleSeconds, setIdleSeconds] = useState<number>(0)

    // Uses 6:00 AM - 5:59 AM PT business day (not midnight!)
    const isTacoTuesday = tacoTuesdayOverride !== null ? tacoTuesdayOverride : isCaliforniaBusinessTuesday()
    const taxRatePct = useMemo(() => getStoreTaxRatePct(storeNumber), [storeNumber])

    const customerStoreDisplay = useMemo(() => {
        const meta = resolveCustomerStoreMeta(storeNumber)
        return formatCustomerStoreName(meta?.internalName || `Store ${storeNumber}`, isEs ? 'es' : 'en')
    }, [storeNumber, isEs])

    useEffect(() => {
        const params = new URLSearchParams(window.location.search)
        const rawParamStore = params.get('store') || params.get('storeNumber')
        let savedStore = 0
        try { savedStore = Number(window.localStorage.getItem('gavilan_pos_kiosk_store_v1') || 0) } catch { /* ignore */ }
        const qStore = Number(rawParamStore || (savedStore >= 1 && savedStore <= 30 ? savedStore : 6))
        if (Number.isInteger(qStore) && qStore >= 1 && qStore <= 30) {
            setStoreNumber(qStore)
            try { window.localStorage.setItem('gavilan_pos_kiosk_store_v1', String(qStore)) } catch { /* ignore */ }
        }
        const rawStation = params.get('station') || params.get('terminal') || 'kiosk_1'
        const cleanStation = rawStation.trim().replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase() || 'kiosk_1'
        setStationId(cleanStation)
    }, [])

    const resetSession = useCallback(() => {
        setStage('WELCOME')
        setCart([])
        setGuestName('')
        setLoyaltyPhone('')
        setTipAmount(0)
        setSubmitError('')
        setIdleSeconds(0)
        setCustomizingItem(null)
        lastInteractionRef.current = Date.now()
    }, [])

    const bumpActivity = useCallback(() => {
        lastInteractionRef.current = Date.now()
        setIdleSeconds(0)
    }, [])

    useEffect(() => {
        const iv = window.setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            if (stage === 'WELCOME') return
            const elapsed = Math.floor((Date.now() - lastInteractionRef.current) / 1000)
            setIdleSeconds(elapsed)
            if (elapsed >= IDLE_RESET_SECONDS) {
                resetSession()
            }
        }, 1000)
        return () => window.clearInterval(iv)
    }, [stage, resetSession])

    // Load register catalog with localStorage offline fallback & AbortController protection
    const loadCatalog = useCallback(async (externalSignal?: AbortSignal) => {
        setCatalogLoading(true)
        const ctrl = new AbortController()
        const onExternalAbort = () => ctrl.abort()
        if (externalSignal) {
            if (externalSignal.aborted) {
                setCatalogLoading(false)
                return
            }
            externalSignal.addEventListener('abort', onExternalAbort, { once: true })
        }
        const timeoutId = typeof window !== 'undefined' ? window.setTimeout(() => ctrl.abort(), 15_000) : null
        try {
            const headers: Record<string, string> = {}
            const tok = typeof window !== 'undefined' ? window.localStorage.getItem('teg_token') : null
            if (tok && tok !== 'null' && tok !== 'undefined') headers.Authorization = `Bearer ${tok}`
            const res = await fetch('/api/gavilan-pos/register-catalog', {
                credentials: 'include',
                headers,
                signal: ctrl.signal,
            })
            if (!res.ok) {
                if (res.status === 521 || res.status === 522 || res.status === 524) setIsOnline(false)
                throw new Error(`HTTP ${res.status}`)
            }
            setIsOnline(true)
            const data = await res.json()
            if (Array.isArray(data?.items) && data.items.length > 0) {
                setCatalog(data.items)
                if (Array.isArray(data?.modifiers)) setCatalogModifiers(data.modifiers)
                try { window.localStorage.setItem(KIOSK_CATALOG_CACHE_KEY, JSON.stringify(data)) } catch { /* ignore */ }
                return
            }
        } catch (err: any) {
            if (err?.name === 'AbortError' && externalSignal?.aborted) return
            setIsOnline(false)
            try {
                const cached = window.localStorage.getItem(KIOSK_CATALOG_CACHE_KEY)
                if (cached) {
                    const parsed = JSON.parse(cached)
                    if (Array.isArray(parsed?.items)) setCatalog(parsed.items)
                    if (Array.isArray(parsed?.modifiers)) setCatalogModifiers(parsed.modifiers)
                }
            } catch { /* ignore */ }
        } finally {
            if (timeoutId !== null && typeof window !== 'undefined') window.clearTimeout(timeoutId)
            if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
            setCatalogLoading(false)
        }
    }, [])

    useEffect(() => {
        const ctrl = new AbortController()
        void loadCatalog(ctrl.signal)
        return () => ctrl.abort()
    }, [loadCatalog])

    // Track browser online/offline state + flush offline-queued Kiosk loyalty events + 15s reconnect probe while offline
    const flushKioskLoyaltyOutbox = useCallback(async () => {
        if (typeof window === 'undefined') return
        let queued: Array<{ id: string; action: string; payload: Record<string, any> }> = []
        try {
            const raw = window.localStorage.getItem(KIOSK_LOYALTY_OUTBOX_KEY)
            const parsed = raw ? JSON.parse(raw) : []
            queued = Array.isArray(parsed) ? parsed : []
        } catch {
            queued = []
        }
        setPendingOutboxCount(queued.length)
        if (queued.length === 0) return
        if (typeof navigator !== 'undefined' && !navigator.onLine) return
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
        setSyncingOutbox(true)
        try {
            const headers: Record<string, string> = { 'Content-Type': 'application/json' }
            const tok = window.localStorage.getItem('teg_token')
            if (tok && tok !== 'null' && tok !== 'undefined') headers.Authorization = `Bearer ${tok}`
            const res = await fetch('/api/gavilan-pos/overview', {
                method: 'POST',
                credentials: 'include',
                headers,
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify({ action: 'SYNC_OFFLINE_OUTBOX', events: queued }),
            })
            if (!res.ok) {
                if (res.status === 521 || res.status === 522 || res.status === 524) setIsOnline(false)
                return
            }
            setIsOnline(true)
            const data = await res.json().catch(() => ({}))
            const failedIds = new Set(
                (Array.isArray(data?.results) ? data.results : [])
                    .filter((r: any) => !r.ok)
                    .map((r: any) => String(r.id))
            )
            const remaining = queued.filter(ev => failedIds.has(ev.id))
            window.localStorage.setItem(KIOSK_LOYALTY_OUTBOX_KEY, JSON.stringify(remaining))
            setPendingOutboxCount(remaining.length)
        } catch {
            setIsOnline(false)
        } finally {
            setSyncingOutbox(false)
        }
    }, [])

    useEffect(() => {
        setIsOnline(typeof navigator !== 'undefined' ? navigator.onLine : true)
        void flushKioskLoyaltyOutbox()
        const onOnline = () => {
            setIsOnline(true)
            void flushKioskLoyaltyOutbox()
            void loadCatalog()
        }
        const onOffline = () => setIsOnline(false)
        window.addEventListener('online', onOnline)
        window.addEventListener('offline', onOffline)
        return () => {
            window.removeEventListener('online', onOnline)
            window.removeEventListener('offline', onOffline)
        }
    }, [flushKioskLoyaltyOutbox, loadCatalog])

    useEffect(() => {
        if (isOnline) return
        const iv = window.setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            void loadCatalog()
        }, 15_000)
        return () => window.clearInterval(iv)
    }, [isOnline, loadCatalog])

    const kioskFamilies = useMemo(() => {
        const counts = new Map<RegisterFamilyKey, number>()
        for (const it of catalog) {
            if (!it.inStock) continue
            counts.set(it.family, (counts.get(it.family) || 0) + 1)
        }
        // Self-order guests should NOT see $0.00 Drive-Thru condiments or $373+ catering party trays
        return REGISTER_FAMILIES.filter(
            f => !f.driveThruOnly && f.key !== 'catering' && (counts.get(f.key) || 0) > 0
        )
    }, [catalog])

    const visibleItems = useMemo(() => {
        return catalog.filter(it => it.family === activeFamily && it.inStock && !it.secondary)
    }, [catalog, activeFamily])

    const effectivePriceFor = (item: RegisterCatalogItem): { price: number; isDeal: boolean } => {
        if (isTacoTuesday && isTacoTuesdayEligibleItem(item)) {
            const disc = Math.round(item.price * (OFFICIAL_POS_DISCOUNTS.TACO_TUESDAY.percentage / 100) * 100) / 100
            const dealPrice = Math.max(0, Math.round((item.price - disc) * 100) / 100)
            return { price: dealPrice, isDeal: true }
        }
        return { price: item.price, isDeal: false }
    }

    const handleUnlockKioskSettings = async () => {
        const cleanPin = settingsPin.trim()
        if (!/^\d{4,8}$/.test(cleanPin)) {
            setSettingsPinErr(isEs ? 'Ingresa un PIN de gerente válido (4–8 dígitos).' : 'Enter a valid manager PIN (4–8 digits).')
            return
        }
        setSettingsPinBusy(true)
        setSettingsPinErr('')
        try {
            const headers: Record<string, string> = { 'Content-Type': 'application/json' }
            const tok = typeof window !== 'undefined' ? window.localStorage.getItem('teg_token') : null
            if (tok && tok !== 'null' && tok !== 'undefined') headers.Authorization = `Bearer ${tok}`
            const res = await fetch('/api/gavilan-pos/manager-approval', {
                method: 'POST',
                credentials: 'include',
                headers,
                signal: AbortSignal.timeout(10_000),
                body: JSON.stringify({ action: 'VERIFY', pin: cleanPin, approvalType: 'TERMINAL_UNLOCK', storeNumber }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) {
                setSettingsPinErr(data?.error || (isEs ? 'PIN incorrecto.' : 'Invalid PIN.'))
                return
            }
            setSettingsUnlocked(true)
            setSettingsPin('')
        } catch (err: any) {
            setSettingsPinErr(err?.message || (isEs ? 'Error verificando PIN.' : 'Error verifying PIN.'))
        } finally {
            setSettingsPinBusy(false)
        }
    }

    const isHotOrBottledDrink = (item: RegisterCatalogItem): boolean =>
        item.family === 'bebidas' && /\b(champurrado|caf[eé]|coffee|olla|bottled water)\b/i.test(item.name)

    const getFamilyModifiers = useCallback(
        (item: RegisterCatalogItem) => {
            const reqRules = requiredRulesFor(item.family, item.name)
            const famMods = catalogModifiers.filter(m => m.family === item.family)
            const reqOptionsByGroup = new Map<string, RegisterModifierOption[]>()
            for (const rule of reqRules) {
                reqOptionsByGroup.set(
                    rule.groupKey,
                    famMods.filter(m => m.kind === 'REQUIRED' && m.groupKey === rule.optionGroup)
                )
            }
            const rawChips = famMods.filter(m => m.kind === 'CHIP' && m.groupKey === 'chips')
            const isFiestaPlatter = item.family === 'catering' && /^\d+\s*-\s*\d+\s*people$/i.test(item.name.trim())
            // For hot/bottled drinks hide ice chips; for cold fountain drinks hide coffee creamers/sweeteners;
            // for catering hide Extra 2 lb Meat / Extra Gallon chips outside Fiesta Platters.
            const filteredChips = item.family === 'bebidas'
                ? rawChips.filter(m => {
                    const isIce = /\bice\b/i.test(m.label)
                    const isCoffeeMod = /creamer|splenda|sugar|coffee mate/i.test(m.label)
                    if (isHotOrBottledDrink(item)) return /coffee|caf[eé]/i.test(item.name) ? isCoffeeMod : false
                    return isIce
                })
                : item.family === 'catering' && !isFiestaPlatter
                    ? rawChips.filter(m => !/^extra\s+(2\s*lb|gallon)\b/i.test(m.label))
                    : rawChips
            const freeChips = filteredChips.filter(m => Number(m.price || 0) <= 0)
            const paidChips = filteredChips.filter(m => Number(m.price || 0) > 0)
            return { reqRules, reqOptionsByGroup, freeChips, paidChips }
        },
        [catalogModifiers]
    )

    const openItemCustomizer = (item: RegisterCatalogItem) => {
        bumpActivity()
        setCustomizingItem(item)
        setModalQty(1)
        const { reqRules, reqOptionsByGroup } = getFamilyModifiers(item)
        const initialReq: Record<string, RegisterModifierOption[]> = {}
        for (const rule of reqRules) {
            const opts = reqOptionsByGroup.get(rule.groupKey) || []
            const def = opts.find(o => o.isDefault)
            if (def && rule.max === 1) {
                initialReq[rule.groupKey] = [def]
            } else {
                initialReq[rule.groupKey] = []
            }
        }
        setModalRequiredPicks(initialReq)
        setModalSelectedChipIds([])
    }

    const isRepeatableKioskPaidChip = (opt: RegisterModifierOption) =>
        opt.family === 'catering' && Number(opt.price || 0) > 0 && /^extra\s+(2\s*lb|gallon)\b/i.test(opt.label)

    const toggleModalChip = (id: string) => {
        bumpActivity()
        setModalSelectedChipIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))
    }

    const stepModalPaidChip = (id: string, delta: 1 | -1) => {
        bumpActivity()
        setModalSelectedChipIds(prev => {
            if (delta === 1) {
                const count = prev.filter(x => x === id).length
                if (count >= 10) return prev
                return [...prev, id]
            }
            const idx = prev.lastIndexOf(id)
            if (idx < 0) return prev
            return [...prev.slice(0, idx), ...prev.slice(idx + 1)]
        })
    }

    const removeOneRequiredOptionById = (groupKey: string, optId: string) => {
        bumpActivity()
        setModalRequiredPicks(prev => {
            const curr = prev[groupKey] || []
            const idx = curr.map(p => p.id).lastIndexOf(optId)
            if (idx < 0) return prev
            return { ...prev, [groupKey]: [...curr.slice(0, idx), ...curr.slice(idx + 1)] }
        })
    }

    const pickRequiredOption = (rule: RequiredGroupRule, opt: RegisterModifierOption) => {
        bumpActivity()
        setModalRequiredPicks(prev => {
            const curr = prev[rule.groupKey] || []
            if (rule.max === 1) {
                return { ...prev, [rule.groupKey]: [opt] }
            }
            if (curr.length >= rule.max) return prev
            return { ...prev, [rule.groupKey]: [...curr, opt] }
        })
    }

    const computeModalModifiers = (item: RegisterCatalogItem): KioskModifierSelection[] => {
        const selected: KioskModifierSelection[] = []
        const { reqRules, freeChips, paidChips } = getFamilyModifiers(item)
        for (const rule of reqRules) {
            for (const opt of modalRequiredPicks[rule.groupKey] || []) {
                selected.push({ label: opt.label, price: Number(opt.price || 0) })
            }
        }
        const chipById = new Map([...freeChips, ...paidChips].map(c => [c.id, c]))
        for (const id of modalSelectedChipIds) {
            const opt = chipById.get(id)
            if (opt) selected.push({ label: opt.label, price: Number(opt.price || 0) })
        }
        return selected
    }

    const confirmAddCustomizedItem = () => {
        if (!customizingItem) return
        bumpActivity()
        const item = customizingItem
        const { price, isDeal } = effectivePriceFor(item)
        const chosenMods = computeModalModifiers(item)
        const modsExtra = Number(chosenMods.reduce((s, m) => s + m.price, 0).toFixed(2))
        const finalUnitPrice = Number((price + modsExtra).toFixed(2))
        const finalRegularPrice = Number((item.price + modsExtra).toFixed(2))
        const sig = kioskModsSignature(chosenMods)
        setCart(prev => {
            const idx = prev.findIndex(c => c.guid === item.guid && kioskModsSignature(c.modifiers) === sig)
            if (idx >= 0) {
                return prev.map((c, i) => (i === idx ? { ...c, qty: c.qty + modalQty } : c))
            }
            return [
                ...prev,
                {
                    id: `k-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    guid: item.guid,
                    name: item.name,
                    unitPrice: finalUnitPrice,
                    regularPrice: finalRegularPrice,
                    qty: modalQty,
                    prepStation: item.prepStation || 'PARRILLA',
                    modifiers: chosenMods,
                    isTacoTuesdayDeal: isDeal,
                },
            ]
        })
        setCustomizingItem(null)
    }

    const addUpsellItem = (up: CfdUpsellItem) => {
        bumpActivity()
        // Resolve live Toast catalog GUID and exact live price when available
        const liveMatch = catalog.find(it => {
            const n = it.name.toLowerCase()
            const target = up.nameEn.toLowerCase()
            if (target.includes('horchata')) return n === 'large horchata' && it.inStock
            if (target.includes('jamaica')) return n === 'large jamaica' && it.inStock
            if (target.includes('flan')) return n === 'flan' && it.inStock
            if (target.includes('cheesecake')) return n === 'cheesecake' && it.inStock
            if (target.includes('chips')) return n === 'chips' && it.inStock
            return false
        })
        const resolvedGuid = liveMatch?.guid || up.guid
        const resolvedPrice = liveMatch ? liveMatch.price : up.price
        const resolvedName = liveMatch ? liveMatch.name : (isEs ? up.nameEs : up.nameEn)
        setCart(prev => {
            const idx = prev.findIndex(c => c.guid === resolvedGuid && c.modifiers.length === 0)
            if (idx >= 0) return prev.map((c, i) => (i === idx ? { ...c, qty: c.qty + 1 } : c))
            return [
                ...prev,
                {
                    id: `ku-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    guid: resolvedGuid,
                    name: resolvedName,
                    unitPrice: resolvedPrice,
                    regularPrice: resolvedPrice,
                    qty: 1,
                    prepStation: liveMatch?.prepStation || up.prepStation,
                    modifiers: [],
                },
            ]
        })
    }

    const updateQty = (id: string, delta: number) => {
        bumpActivity()
        setCart(prev => prev.flatMap(c => {
            if (c.id !== id) return [c]
            const nextQty = c.qty + delta
            return nextQty <= 0 ? [] : [{ ...c, qty: nextQty }]
        }))
    }

    const subtotal = useMemo(() => Number(cart.reduce((s, c) => s + c.unitPrice * c.qty, 0).toFixed(2)), [cart])
    const tacoTuesdaySavings = useMemo(
        () => Number(cart.reduce((s, c) => s + Math.max(0, c.regularPrice - c.unitPrice) * c.qty, 0).toFixed(2)),
        [cart]
    )
    const taxAmount = useMemo(() => Number(((subtotal * taxRatePct) / 100).toFixed(2)), [subtotal, taxRatePct])
    const grandTotal = useMemo(() => Number((subtotal + taxAmount + tipAmount).toFixed(2)), [subtotal, taxAmount, tipAmount])
    const tipPresets = useMemo(() => computeTipPresets(subtotal), [subtotal])
    const totalUnits = useMemo(() => cart.reduce((s, c) => s + c.qty, 0), [cart])
    const kioskBulkPolicy = useMemo(
        () =>
            evaluateBulkPrepTimePolicy(
                cart.map(c => ({ name: c.name, qty: c.qty })),
                diningOption === 'TO_GO' ? 'PICKUP' : 'IN_STORE',
                { subtotalUsd: subtotal }
            ),
        [cart, diningOption, subtotal]
    )

    const handleSubmitKioskOrder = async () => {
        if (cart.length === 0 || submitting) return
        bumpActivity()
        setSubmitting(true)
        setSubmitError('')
        try {
            const orderNum = nextKioskOrderNumber(storeNumber, stationId)
            const sentIso = new Date().toISOString()
            const clientOrderId = `KIOSK-${stationId.toUpperCase()}-S${storeNumber}-${orderNum}-${Date.now()}`
            const cleanPhone = loyaltyPhone.replace(/\D/g, '').length >= 10 ? loyaltyPhone.trim() : null
            const pointsEarned = cleanPhone ? computeLoyaltyPointsEarned(subtotal) : 0
            const headers: Record<string, string> = { 'Content-Type': 'application/json' }
            const tok = typeof window !== 'undefined' ? window.localStorage.getItem('teg_token') : null
            if (tok && tok !== 'null' && tok !== 'undefined') headers.Authorization = `Bearer ${tok}`

            const res = await fetch('/api/gavilan-pos/overview', {
                method: 'POST',
                credentials: 'include',
                headers,
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify({
                    action: 'CREATE_ORDER',
                    clientOrderId,
                    orderNumber: orderNum,
                    storeNumber,
                    diningOption,
                    customerName: guestName.trim() || `KIOSK #${orderNum}`,
                    items: cart.map(c => ({
                        id: c.id,
                        guid: c.guid,
                        name: c.name,
                        qty: c.qty,
                        unitPrice: c.unitPrice,
                        station: c.prepStation,
                        plate: 1,
                        modifiers: [
                            ...(c.isTacoTuesdayDeal ? ['TACO TUESDAY $1.99'] : []),
                            ...consolidateKioskModifiers(c.modifiers).map(m => {
                                const base = m.count > 1 ? `${m.count}× ${m.label}` : m.label
                                return m.totalPrice > 0 ? `${base} (+$${m.totalPrice.toFixed(2)})` : base
                            }),
                        ],
                        done: false,
                        sentDate: sentIso,
                    })),
                    subtotal,
                    taxRate: taxRatePct,
                    taxAmount,
                    tipAmount,
                    totalAmount: grandTotal,
                    paymentMethod: cardOnlyMode ? 'CARD_NFC' : paymentMethod,
                    paymentCaptureMode: 'ONLINE_AUTH',
                    stationCode: cart[0]?.prepStation || 'PARRILLA',
                    discountAmount: tacoTuesdaySavings,
                    discountReason: tacoTuesdaySavings > 0 ? 'Taco Tuesday Kiosk' : null,
                    loyaltyPhone: cleanPhone,
                }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) {
                throw new Error(data?.error || tk('submit_error'))
            }

            if (cleanPhone && pointsEarned > 0) {
                const loyaltyPayload = {
                    phone: cleanPhone,
                    customerName: guestName.trim() || 'Cliente Kiosco Gavilan',
                    pointsDelta: pointsEarned,
                    giftcardDeltaUsd: 0,
                    orderTotalUsd: grandTotal,
                }
                const queueKioskLoyalty = () => {
                    try {
                        const raw = window.localStorage.getItem(KIOSK_LOYALTY_OUTBOX_KEY)
                        const prev = raw ? JSON.parse(raw) : []
                        const next = [
                            ...(Array.isArray(prev) ? prev : []),
                            {
                                id: `KIOSK-LOY-${stationId.toUpperCase()}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                                action: 'UPDATE_LOYALTY_OR_GIFTCARD',
                                payload: loyaltyPayload,
                                queuedAt: new Date().toISOString(),
                            },
                        ].slice(-100)
                        window.localStorage.setItem(KIOSK_LOYALTY_OUTBOX_KEY, JSON.stringify(next))
                        setPendingOutboxCount(next.length)
                    } catch { /* ignore */ }
                }
                if (typeof navigator !== 'undefined' && !navigator.onLine) {
                    queueKioskLoyalty()
                } else {
                    void fetch('/api/gavilan-pos/overview', {
                        method: 'POST',
                        credentials: 'include',
                        headers,
                        signal: AbortSignal.timeout(10_000),
                        body: JSON.stringify({
                            action: 'UPDATE_LOYALTY_OR_GIFTCARD',
                            ...loyaltyPayload,
                        }),
                    })
                        .then(r => { if (!r.ok) queueKioskLoyalty() })
                        .catch(() => { queueKioskLoyalty() })
                }
            }

            try {
                if (typeof BroadcastChannel !== 'undefined') {
                    const bc = new BroadcastChannel('gavilan_pos_lan_v1')
                    bc.postMessage({ type: 'NEW_POS_ORDER', orderNumber: orderNum })
                    bc.close()
                }
            } catch { /* ignore */ }

            setIsOnline(true)
            setConfirmedOrderNum(orderNum)
            setConfirmedPointsEarned(pointsEarned)
            setStage('CONFIRMED')
        } catch (err: any) {
            if (
                (typeof navigator !== 'undefined' && !navigator.onLine) ||
                err?.name === 'AbortError' ||
                err?.name === 'TimeoutError' ||
                err instanceof TypeError
            ) {
                setIsOnline(false)
            }
            setSubmitError(err?.message || tk('submit_error'))
        } finally {
            setSubmitting(false)
        }
    }

    return (
        <div
            onPointerDown={bumpActivity}
            className="h-screen overflow-hidden bg-slate-50 text-slate-900 flex flex-col select-none touch-manipulation"
        >
            {/* Clean Light Mode Kiosk Header */}
            <header className="h-16 bg-white border-b border-slate-200 px-5 flex items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-3 min-w-0">
                    <span className="h-10 w-10 rounded-xl bg-white border border-slate-200 p-1 flex items-center justify-center shrink-0 overflow-hidden">
                        <img src="/logo-icon.png" alt="Tacos Gavilan" width={32} height={32} className="h-8 w-8 object-contain" draggable={false} />
                    </span>
                    <div className="min-w-0">
                        <div className="flex items-center gap-2">
                            <h1 className="text-lg font-extrabold text-slate-900 truncate">Tacos Gavilan</h1>
                            {isTacoTuesday && (
                                <span className="px-2.5 py-0.5 rounded-full bg-red-50 border border-red-200 text-red-700 text-[11px] font-bold inline-flex items-center gap-1 shrink-0">
                                    <Tag size={11} /> Taco Tuesday $1.99
                                </span>
                            )}
                        </div>
                        <p className="text-xs text-slate-500 truncate">{customerStoreDisplay}</p>
                    </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                    {stage !== 'WELCOME' && (
                        <button
                            type="button"
                            onClick={resetSession}
                            className="h-10 px-3 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
                        >
                            {tk('start_over')}
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={() => setLanguage(isEs ? 'en' : 'es')}
                        className="h-10 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-extrabold text-slate-900 flex items-center gap-1.5 cursor-pointer"
                    >
                        <Globe size={15} className="text-red-600" />
                        <span>{isEs ? 'English' : 'Español'}</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => setSettingsOpen(true)}
                        aria-label="Kiosk Settings"
                        className="h-10 w-10 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-600 flex items-center justify-center cursor-pointer"
                    >
                        <Settings size={16} />
                    </button>
                </div>
            </header>

            {/* Persistent Toast-Style Yellow Offline / Pending Sync Alert Banner */}
            <OfflineModeBanner
                surface="kiosk"
                isOnline={isOnline}
                localPendingCount={pendingOutboxCount}
                isSyncing={syncingOutbox}
                isRetrying={retryingOnline}
                onRetryConnection={() => {
                    if (retryingOnline) return
                    setRetryingOnline(true)
                    void Promise.all([loadCatalog(), flushKioskLoyaltyOutbox()]).finally(() => setRetryingOnline(false))
                }}
                onSyncNow={() => void flushKioskLoyaltyOutbox()}
            />

            {/* Idle Warning Banner */}
            {stage !== 'WELCOME' && idleSeconds >= IDLE_WARN_SECONDS && (
                <div className="px-5 py-2.5 bg-amber-50 border-b border-amber-300 text-amber-950 text-sm font-bold flex items-center justify-between">
                    <span className="flex items-center gap-2">
                        <Clock size={16} className="text-red-600" />
                        {tk('idle_warning', { sec: Math.max(0, IDLE_RESET_SECONDS - idleSeconds) })}
                    </span>
                    <button
                        type="button"
                        onClick={bumpActivity}
                        className="px-4 py-1.5 rounded-xl bg-red-600 text-white text-xs font-bold cursor-pointer"
                    >
                        {tk('still_here_btn')}
                    </button>
                </div>
            )}

            {/* STAGE 1: WELCOME SCREEN */}
            {stage === 'WELCOME' && (
                <main className="flex-1 flex flex-col items-center justify-center p-6 max-w-4xl w-full mx-auto space-y-6">
                    <div className="w-full bg-white rounded-3xl border border-slate-200 border-l-4 border-l-red-600 p-8 shadow-sm text-center space-y-4">
                        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-50 border border-red-200 text-red-700 text-xs font-bold">
                            {cardOnlyMode ? <CreditCard size={13} /> : <Banknote size={13} />}
                            {cardOnlyMode ? tk('card_only_badge') : tk('card_and_cash_badge')}
                        </span>
                        <h2 className="text-4xl font-extrabold text-slate-900 tracking-tight">
                            {tk('welcome_headline')}
                        </h2>
                        <p className="text-base text-slate-600 max-w-xl mx-auto">
                            {tk('welcome_sub')}
                        </p>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3">
                            <button
                                type="button"
                                onClick={() => { setDiningOption('FOR_HERE'); setStage('MENU') }}
                                className="h-32 rounded-2xl bg-red-600 hover:bg-red-700 text-white p-6 flex flex-col items-center justify-center gap-2 shadow-sm transition active:scale-[0.98] cursor-pointer"
                            >
                                <UtensilsCrossed size={32} />
                                <span className="text-2xl font-extrabold">{tk('eat_here')}</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => { setDiningOption('TO_GO'); setStage('MENU') }}
                                className="h-32 rounded-2xl bg-white hover:bg-slate-50 border-2 border-slate-300 text-slate-900 p-6 flex flex-col items-center justify-center gap-2 shadow-sm transition active:scale-[0.98] cursor-pointer"
                            >
                                <ShoppingBag size={32} className="text-red-600" />
                                <span className="text-2xl font-extrabold">{tk('to_go')}</span>
                            </button>
                        </div>
                    </div>

                    {/* Early Rewards Check-In Strip */}
                    <div className="w-full bg-white rounded-2xl border border-emerald-200 p-5 flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                            <span className="p-2 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700">
                                <Award size={20} />
                            </span>
                            <div>
                                <div className="text-sm font-bold text-slate-900">{tk('rewards_cta_title')}</div>
                                <div className="text-xs text-slate-500">{tk('rewards_cta_sub')}</div>
                            </div>
                        </div>
                        <div className="flex items-center gap-2">
                            <Phone size={15} className="text-emerald-700" />
                            <input
                                type="tel"
                                value={loyaltyPhone}
                                onChange={e => setLoyaltyPhone(e.target.value.replace(/[^\d-]/g, '').slice(0, 14))}
                                placeholder="323-555-0199"
                                className="w-44 h-10 px-3 rounded-xl border border-slate-300 bg-white text-sm font-bold text-slate-900"
                            />
                        </div>
                    </div>
                </main>
            )}

            {/* STAGE 2: TOUCH MENU BROWSER */}
            {stage === 'MENU' && (
                <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 min-h-0">
                    {/* Left Category Rail */}
                    <aside className="lg:col-span-2 bg-white border-r border-slate-200 p-3 flex lg:flex-col gap-1.5 overflow-x-auto lg:overflow-y-auto">
                        {kioskFamilies.map(fam => (
                            <button
                                key={fam.key}
                                type="button"
                                onClick={() => setActiveFamily(fam.key)}
                                className={`shrink-0 px-3.5 py-3 rounded-xl border text-left text-xs font-bold transition cursor-pointer ${
                                    activeFamily === fam.key
                                        ? 'bg-red-600 text-white border-red-600 shadow-2xs'
                                        : 'bg-slate-50 text-slate-800 border-slate-200 hover:bg-slate-100'
                                }`}
                            >
                                {t(`gavilan_pos.register.families.${fam.key}`)}
                            </button>
                        ))}
                    </aside>

                    {/* Center Photo-Ready Big Touch Menu Cards */}
                    <section className="lg:col-span-7 p-4 overflow-y-auto">
                        {catalogLoading ? (
                            <SurpriseLoader size="md" message={tk('loading_menu')} />
                        ) : (
                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                                {visibleItems.map(item => {
                                    const vStyle = itemVisualStyle(item)
                                    const labels = formatRegisterCardLabels(item, isEs)
                                    const { price, isDeal } = effectivePriceFor(item)
                                    const inCartQty = cart.filter(c => c.guid === item.guid).reduce((s, c) => s + c.qty, 0)
                                    return (
                                        <button
                                            key={item.guid}
                                            type="button"
                                            onClick={() => openItemCustomizer(item)}
                                            className={`relative min-h-[126px] p-4 rounded-2xl border text-left flex flex-col justify-between transition active:scale-[0.98] shadow-2xs cursor-pointer ${vStyle.cardCls}`}
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-[11px] font-bold uppercase text-slate-500 truncate">
                                                    {labels.subtitle}
                                                </span>
                                                {isDeal ? (
                                                    <span className="px-2 py-0.5 rounded-full bg-red-600 text-white text-[10px] font-extrabold">
                                                        $1.99
                                                    </span>
                                                ) : (
                                                    <span className="text-sm font-extrabold tabular-nums text-slate-900">
                                                        {usd(price)}
                                                    </span>
                                                )}
                                            </div>
                                            <div className="text-base font-extrabold text-slate-900 leading-tight mt-2">
                                                {labels.primaryTitle}
                                            </div>
                                            <div className="flex items-center justify-between pt-2">
                                                {isDeal ? (
                                                    <span className="text-[11px] text-slate-400 line-through tabular-nums">{usd(item.price)}</span>
                                                ) : (
                                                    <span className="text-[11px] font-semibold text-red-600">{tk('tap_to_add')}</span>
                                                )}
                                                <span className={`h-7 min-w-7 px-2 rounded-lg text-xs font-extrabold flex items-center justify-center ${
                                                    inCartQty > 0 ? 'bg-red-600 text-white' : 'bg-white border border-slate-300 text-slate-700'
                                                }`}>
                                                    {inCartQty > 0 ? `${inCartQty}` : <Plus size={14} />}
                                                </span>
                                            </div>
                                        </button>
                                    )
                                })}
                            </div>
                        )}
                    </section>

                    {/* Right Live Cart Drawer */}
                    <aside className="lg:col-span-3 bg-white border-l border-slate-200 flex flex-col">
                        <div className="p-4 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
                            <span className="text-sm font-extrabold text-slate-900">
                                {tk('my_bag')} ({totalUnits})
                            </span>
                            <span className="px-2.5 py-0.5 rounded-full bg-white border border-slate-300 text-[11px] font-bold text-slate-700">
                                {diningOption === 'FOR_HERE' ? tk('eat_here') : tk('to_go')}
                            </span>
                        </div>
                        <div className="flex-1 overflow-y-auto p-3 space-y-2">
                            {cart.length === 0 ? (
                                <p className="py-16 text-center text-xs text-slate-400">{tk('empty_bag')}</p>
                            ) : (
                                cart.map(c => (
                                    <div key={c.id} className="p-3 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2">
                                        <div className="flex items-start justify-between gap-2">
                                            <div className="min-w-0">
                                                <span className="text-xs font-bold text-slate-900 leading-snug block">{c.name}</span>
                                                {c.modifiers.length > 0 && (
                                                    <div className="text-[10.5px] text-slate-500 mt-0.5 leading-snug">
                                                        {consolidateKioskModifiers(c.modifiers)
                                                            .map(m => {
                                                                const base = m.count > 1 ? `${m.count}× ${m.label}` : m.label
                                                                return m.totalPrice > 0 ? `${base} (+$${m.totalPrice.toFixed(2)})` : base
                                                            })
                                                            .join(' · ')}
                                                    </div>
                                                )}
                                            </div>
                                            <span className="text-xs font-extrabold tabular-nums text-slate-900 shrink-0">
                                                {usd(c.unitPrice * c.qty)}
                                            </span>
                                        </div>
                                        <div className="flex items-center justify-between">
                                            <div className="flex items-center gap-1.5">
                                                <button type="button" onClick={() => updateQty(c.id, -1)} className="h-8 w-8 rounded-lg border border-slate-300 bg-white flex items-center justify-center cursor-pointer"><Minus size={13} /></button>
                                                <span className="w-6 text-center text-xs font-extrabold tabular-nums">{c.qty}</span>
                                                <button type="button" onClick={() => updateQty(c.id, 1)} className="h-8 w-8 rounded-lg border border-slate-300 bg-white flex items-center justify-center cursor-pointer"><Plus size={13} /></button>
                                            </div>
                                            <button type="button" onClick={() => updateQty(c.id, -c.qty)} className="text-slate-400 hover:text-rose-600 cursor-pointer"><Trash2 size={14} /></button>
                                        </div>
                                    </div>
                                ))
                            )}
                        </div>
                        <div className="p-4 border-t border-slate-200 bg-slate-50 space-y-2 text-xs">
                            <div className="flex justify-between text-slate-600">
                                <span>Subtotal</span>
                                <span className="tabular-nums font-semibold">{usd(subtotal)}</span>
                            </div>
                            <div className="flex justify-between text-slate-600">
                                <span>Tax ({taxRatePct.toFixed(2)}%)</span>
                                <span className="tabular-nums font-semibold">{usd(taxAmount)}</span>
                            </div>
                            <div className="flex justify-between text-lg font-extrabold text-slate-900 pt-1 border-t border-slate-200">
                                <span>Total USD</span>
                                <span className="tabular-nums text-red-600">{usd(subtotal + taxAmount)}</span>
                            </div>
                            <button
                                type="button"
                                disabled={cart.length === 0}
                                onClick={() => setStage('UPSELL')}
                                className="w-full h-13 rounded-2xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-sm font-extrabold flex items-center justify-center gap-2 cursor-pointer"
                            >
                                <span>{tk('continue_checkout')}</span>
                                <ArrowRight size={16} />
                            </button>
                        </div>
                    </aside>
                </main>
            )}

            {/* STAGE 3: UPSELL DRAWER */}
            {stage === 'UPSELL' && (
                <main className="flex-1 flex flex-col items-center justify-center p-6 max-w-3xl w-full mx-auto space-y-5">
                    <div className="w-full bg-white rounded-3xl border border-slate-200 p-7 shadow-sm space-y-5">
                        <div className="text-center space-y-1">
                            <h2 className="text-2xl font-extrabold text-slate-900">{tk('upsell_title')}</h2>
                            <p className="text-sm text-slate-500">{tk('upsell_sub')}</p>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            {CFD_DEFAULT_UPSELLS.map(up => {
                                const added = cart.find(c => c.guid === up.guid)?.qty || 0
                                return (
                                    <button
                                        key={up.id}
                                        type="button"
                                        onClick={() => addUpsellItem(up)}
                                        className="p-4 rounded-2xl border border-slate-200 bg-slate-50 hover:bg-red-50 hover:border-red-300 text-left flex items-center justify-between gap-3 cursor-pointer"
                                    >
                                        <div>
                                            <span className="text-[10.5px] font-bold uppercase text-red-600">{isEs ? up.tagEs : up.tagEn}</span>
                                            <div className="text-base font-bold text-slate-900">{isEs ? up.nameEs : up.nameEn}</div>
                                            <div className="text-sm font-extrabold text-slate-700 tabular-nums mt-0.5">{usd(up.price)}</div>
                                        </div>
                                        <span className={`h-10 min-w-10 px-3 rounded-xl font-extrabold text-sm flex items-center justify-center ${
                                            added > 0 ? 'bg-emerald-600 text-white' : 'bg-red-600 text-white'
                                        }`}>
                                            {added > 0 ? `+${added}` : <Plus size={18} />}
                                        </span>
                                    </button>
                                )
                            })}
                        </div>
                        <div className="flex gap-3 pt-2">
                            <button
                                type="button"
                                onClick={() => setStage('MENU')}
                                className="flex-1 h-12 rounded-2xl border border-slate-300 bg-white hover:bg-slate-50 text-sm font-bold text-slate-700 cursor-pointer"
                            >
                                {tk('back_menu')}
                            </button>
                            <button
                                type="button"
                                onClick={() => setStage('CHECKOUT')}
                                className="flex-1 h-12 rounded-2xl bg-red-600 hover:bg-red-700 text-white text-sm font-extrabold flex items-center justify-center gap-2 cursor-pointer"
                            >
                                <span>{tk('go_to_pay')} ({usd(subtotal + taxAmount)})</span>
                                <ArrowRight size={16} />
                            </button>
                        </div>
                    </div>
                </main>
            )}

            {/* STAGE 4: CHECKOUT (LOYALTY + TIP + PAYMENT) */}
            {stage === 'CHECKOUT' && (
                <main className="flex-1 flex flex-col items-center justify-center p-6 max-w-2xl w-full mx-auto">
                    <div className="w-full bg-white rounded-3xl border border-slate-200 p-7 shadow-sm space-y-5">
                        <h2 className="text-2xl font-extrabold text-slate-900">{tk('checkout_title')}</h2>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                                <label className="block text-xs font-bold text-slate-700 mb-1">{tk('guest_name_label')}</label>
                                <input
                                    type="text"
                                    value={guestName}
                                    onChange={e => setGuestName(e.target.value)}
                                    placeholder={tk('guest_name_placeholder')}
                                    className="w-full h-11 px-3 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-900"
                                />
                            </div>
                            <div>
                                <label className="block text-xs font-bold text-emerald-800 mb-1">{tk('loyalty_phone_label')}</label>
                                <input
                                    type="tel"
                                    value={loyaltyPhone}
                                    onChange={e => setLoyaltyPhone(e.target.value.replace(/[^\d-]/g, '').slice(0, 14))}
                                    placeholder="323-555-0199"
                                    className="w-full h-11 px-3 rounded-xl border border-emerald-300 bg-emerald-50/40 text-sm font-bold text-slate-900"
                                />
                            </div>
                        </div>

                        {/* Pre-Tax Dual Mode Tip (hidden while GAVILAN_POS_TIPS_ENABLED=false) */}
                        {GAVILAN_POS_TIPS_ENABLED && (
                        <div className="space-y-2">
                            <div className="text-xs font-bold text-slate-700">{tk('add_tip_label')}</div>
                            <div className="grid grid-cols-4 gap-2">
                                {tipPresets.options.map(opt => {
                                    const active = Math.abs(tipAmount - opt.amount) < 0.005
                                    return (
                                        <button
                                            key={opt.id}
                                            type="button"
                                            onClick={() => setTipAmount(opt.amount)}
                                            className={`py-3 rounded-xl border text-center cursor-pointer ${
                                                active ? 'bg-red-600 text-white border-red-600 font-extrabold' : 'bg-white text-slate-900 border-slate-300 font-bold'
                                            }`}
                                        >
                                            <div className="text-sm">{opt.isNoTip ? tk('no_tip') : opt.label}</div>
                                            {opt.subLabel && <div className="text-[11px] opacity-85 tabular-nums">{opt.subLabel}</div>}
                                        </button>
                                    )
                                })}
                            </div>
                        </div>
                        )}

                        {/* Payment Method (Card-Only enforced when toggle ON) */}
                        <div className="grid grid-cols-2 gap-3">
                            <button
                                type="button"
                                onClick={() => setPaymentMethod('CARD_NFC')}
                                className={`p-4 rounded-2xl border text-left flex items-center gap-2.5 cursor-pointer ${
                                    paymentMethod === 'CARD_NFC' || cardOnlyMode
                                        ? 'bg-red-50 border-red-500 text-slate-900 font-bold'
                                        : 'bg-white border-slate-200 text-slate-700'
                                }`}
                            >
                                <CreditCard size={20} className="text-red-600" />
                                <div>
                                    <div className="text-sm font-bold">{tk('pay_card')}</div>
                                    <div className="text-[11px] text-slate-500">Apple Pay / Tap / Chip</div>
                                </div>
                            </button>
                            {!cardOnlyMode && (
                                <button
                                    type="button"
                                    onClick={() => setPaymentMethod('CASH')}
                                    className={`p-4 rounded-2xl border text-left flex items-center gap-2.5 cursor-pointer ${
                                        paymentMethod === 'CASH'
                                            ? 'bg-red-50 border-red-500 text-slate-900 font-bold'
                                            : 'bg-white border-slate-200 text-slate-700'
                                    }`}
                                >
                                    <Banknote size={20} className="text-emerald-600" />
                                    <div>
                                        <div className="text-sm font-bold">{tk('pay_counter_cash')}</div>
                                        <div className="text-[11px] text-slate-500">{tk('pay_counter_sub')}</div>
                                    </div>
                                </button>
                            )}
                        </div>

                        {(kioskBulkPolicy.requiresExtendedPrep || kioskBulkPolicy.requiresBulkSizeAlarm) && (
                            <div className="p-3.5 rounded-2xl border border-amber-300 bg-amber-50 text-amber-950 text-xs font-bold flex items-start gap-2.5">
                                <AlertTriangle size={18} className="text-amber-700 shrink-0 mt-0.5" />
                                <div className="space-y-0.5">
                                    {kioskBulkPolicy.requiresExtendedPrep && (
                                        <div className="text-sm font-extrabold">
                                            {tk('bulk_prep_notice_title', { mins: kioskBulkPolicy.estimatedPrepMinutes })}
                                        </div>
                                    )}
                                    <div>{isEs ? kioskBulkPolicy.warningEs : kioskBulkPolicy.warningEn}</div>
                                </div>
                            </div>
                        )}

                        <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-1 text-sm">
                            <div className="flex justify-between text-slate-600"><span>Subtotal</span><span className="tabular-nums">{usd(subtotal)}</span></div>
                            <div className="flex justify-between text-slate-600"><span>Tax ({taxRatePct.toFixed(2)}%)</span><span className="tabular-nums">{usd(taxAmount)}</span></div>
                            {GAVILAN_POS_TIPS_ENABLED && tipAmount > 0 && <div className="flex justify-between text-slate-700"><span>Tip</span><span className="tabular-nums">{usd(tipAmount)}</span></div>}
                            <div className="flex justify-between text-xl font-extrabold text-slate-900 pt-2 border-t border-slate-200">
                                <span>TOTAL USD</span>
                                <span className="tabular-nums text-red-600">{usd(grandTotal)}</span>
                            </div>
                        </div>

                        {submitError && <p className="text-xs font-bold text-rose-700">{submitError}</p>}

                        <div className="flex gap-3">
                            <button
                                type="button"
                                onClick={() => setStage('MENU')}
                                className="flex-1 h-13 rounded-2xl border border-slate-300 bg-white text-sm font-bold text-slate-700 cursor-pointer"
                            >
                                {tk('back_menu')}
                            </button>
                            <button
                                type="button"
                                disabled={submitting}
                                onClick={() => void handleSubmitKioskOrder()}
                                className="flex-[2] h-13 rounded-2xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-base font-extrabold cursor-pointer"
                            >
                                {submitting ? tk('sending_order') : `${tk('place_order')} · ${usd(grandTotal)}`}
                            </button>
                        </div>
                    </div>
                </main>
            )}

            {/* STAGE 5: ORDER NUMBER CONFIRMATION (SHOW ORDER NUMBER: ON!) */}
            {stage === 'CONFIRMED' && (
                <main className="flex-1 flex flex-col items-center justify-center p-6 max-w-xl w-full mx-auto">
                    <div className="w-full bg-white rounded-3xl border border-emerald-300 p-8 shadow-sm text-center space-y-4">
                        <div className="h-16 w-16 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
                            <CheckCircle2 size={36} />
                        </div>
                        <h2 className="text-2xl font-extrabold text-slate-900">{tk('order_confirmed_title')}</h2>
                        <div className="py-5 px-6 rounded-2xl bg-slate-50 border border-slate-200">
                            <div className="text-xs font-bold uppercase text-slate-500">{tk('your_order_number')}</div>
                            <div className="text-6xl font-black text-red-600 tabular-nums mt-1">#{confirmedOrderNum}</div>
                        </div>
                        <p className="text-sm text-slate-600">{tk('watch_tv_message')}</p>
                        {loyaltyPhone.replace(/\D/g, '').length >= 10 && confirmedPointsEarned > 0 && (
                            <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-bold">
                                <Award size={14} /> +{confirmedPointsEarned} Gavilan Rewards pts ({loyaltyPhone})
                            </div>
                        )}
                        <button
                            type="button"
                            onClick={resetSession}
                            className="w-full h-13 rounded-2xl bg-red-600 hover:bg-red-700 text-white text-base font-extrabold cursor-pointer"
                        >
                            {tk('new_order_btn')}
                        </button>
                    </div>
                </main>
            )}

            {/* Clean Light Mode Modifier Picker Modal — 100% Real Tacos Gavilan DB Modifiers (gavilan_pos_register_modifiers) */}
            {customizingItem && (() => {
                const { price: basePrice, isDeal } = effectivePriceFor(customizingItem)
                const { reqRules, reqOptionsByGroup, freeChips, paidChips } = getFamilyModifiers(customizingItem)
                const previewMods = computeModalModifiers(customizingItem)
                const extrasSum = previewMods.reduce((s, m) => s + m.price, 0)
                const modalLineTotal = Number(((basePrice + extrasSum) * modalQty).toFixed(2))
                const missingRequired = reqRules.some(r => {
                    const opts = reqOptionsByGroup.get(r.groupKey) || []
                    if (opts.length === 0) return false
                    return (modalRequiredPicks[r.groupKey] || []).length < r.min
                })
                return (
                    <div className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                        <div className="w-full max-w-2xl max-h-[90vh] bg-white rounded-3xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
                            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-3 bg-white">
                                <div>
                                    <div className="flex items-center gap-2">
                                        <h3 className="text-lg font-extrabold text-slate-900">{customizingItem.name}</h3>
                                        {isDeal && (
                                            <span className="px-2 py-0.5 rounded-full bg-red-600 text-white text-[10px] font-bold">
                                                Taco Tuesday $1.99
                                            </span>
                                        )}
                                    </div>
                                    <p className="text-xs text-slate-500">
                                        {isEs ? 'Personaliza tu platillo antes de agregarlo' : 'Customize your item before adding'} · {usd(basePrice)}
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setCustomizingItem(null)}
                                    className="h-10 w-10 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 flex items-center justify-center cursor-pointer"
                                    aria-label={isEs ? 'Cerrar' : 'Close'}
                                >
                                    <X size={18} />
                                </button>
                            </div>

                            <div className="flex-1 overflow-y-auto p-6 space-y-5">
                                {reqRules.map(rule => {
                                    const opts = reqOptionsByGroup.get(rule.groupKey) || []
                                    if (opts.length === 0) return null
                                    const picked = modalRequiredPicks[rule.groupKey] || []
                                    return (
                                        <div key={rule.groupKey} className="space-y-2">
                                            <div className="flex items-center justify-between">
                                                <span className="text-xs font-extrabold uppercase tracking-wide text-slate-700">
                                                    {kioskRequiredGroupTitle(rule, isEs)}
                                                </span>
                                                <span className={`text-[11px] font-bold tabular-nums ${picked.length >= rule.min ? 'text-emerald-700' : 'text-red-600'}`}>
                                                    {picked.length}/{rule.min}
                                                </span>
                                            </div>
                                            {rule.max > 1 && picked.length > 0 && (
                                                <div className="flex flex-wrap gap-1.5">
                                                    {(() => {
                                                        const grouped: Array<{ opt: RegisterModifierOption; count: number }> = []
                                                        for (const p of picked) {
                                                            const found = grouped.find(g => g.opt.id === p.id)
                                                            if (found) found.count += 1
                                                            else grouped.push({ opt: p, count: 1 })
                                                        }
                                                        return grouped.map(g => (
                                                            <button
                                                                key={g.opt.id}
                                                                type="button"
                                                                onClick={() => removeOneRequiredOptionById(rule.groupKey, g.opt.id)}
                                                                className="px-2.5 py-1 rounded-full bg-red-50 border border-red-300 text-red-900 text-xs font-bold inline-flex items-center gap-1 cursor-pointer"
                                                            >
                                                                <span>{g.count > 1 ? `${g.count}× ${g.opt.label}` : g.opt.label}</span>
                                                                <X size={12} />
                                                            </button>
                                                        ))
                                                    })()}
                                                </div>
                                            )}
                                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                                                {opts.map(opt => {
                                                    const isSelected = rule.max === 1 && picked[0]?.id === opt.id
                                                    const pickedCount = rule.max > 1 ? picked.filter(p => p.id === opt.id).length : 0
                                                    const disabled = rule.max > 1 && picked.length >= rule.max
                                                    return (
                                                        <button
                                                            key={opt.id}
                                                            type="button"
                                                            disabled={disabled}
                                                            onClick={() => pickRequiredOption(rule, opt)}
                                                            className={`h-12 px-3 rounded-xl border text-xs font-bold cursor-pointer transition disabled:opacity-40 flex items-center justify-center gap-1.5 ${
                                                                isSelected || pickedCount > 0
                                                                    ? 'bg-red-600 text-white border-red-600'
                                                                    : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-50'
                                                            }`}
                                                        >
                                                            <span>{opt.label}</span>
                                                            {pickedCount > 0 && (
                                                                <span className="px-1.5 py-0.5 rounded-full bg-white/20 text-[11px] font-extrabold tabular-nums">
                                                                    ×{pickedCount}
                                                                </span>
                                                            )}
                                                        </button>
                                                    )
                                                })}
                                            </div>
                                        </div>
                                    )
                                })}

                                {freeChips.length > 0 && (
                                    <div className="space-y-2">
                                        <div className="text-xs font-extrabold uppercase tracking-wide text-slate-700">
                                            {isEs ? 'Opciones de Preparación' : 'Preparation Options'}
                                        </div>
                                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                                            {freeChips.map(opt => {
                                                const active = modalSelectedChipIds.includes(opt.id)
                                                return (
                                                    <button
                                                        key={opt.id}
                                                        type="button"
                                                        onClick={() => toggleModalChip(opt.id)}
                                                        className={`h-11 px-3 rounded-xl border text-xs font-bold cursor-pointer transition ${
                                                            active
                                                                ? 'bg-slate-900 text-white border-slate-900'
                                                                : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-50'
                                                        }`}
                                                    >
                                                        {opt.label}
                                                    </button>
                                                )
                                            })}
                                        </div>
                                    </div>
                                )}

                                {paidChips.length > 0 && (
                                    <div className="space-y-2">
                                        <div className="text-xs font-extrabold uppercase tracking-wide text-emerald-800">
                                            {isEs ? 'Agregar Extras (+USD)' : 'Add Paid Extras (+USD)'}
                                        </div>
                                        <div className="grid grid-cols-2 gap-2">
                                            {paidChips.map(opt => {
                                                const repeatable = isRepeatableKioskPaidChip(opt)
                                                const count = modalSelectedChipIds.filter(x => x === opt.id).length
                                                const active = count > 0
                                                if (repeatable) {
                                                    return (
                                                        <div key={opt.id} className="flex items-stretch gap-1">
                                                            <button
                                                                type="button"
                                                                onClick={() => stepModalPaidChip(opt.id, 1)}
                                                                className={`flex-1 min-w-0 h-12 px-3 rounded-xl border text-xs font-bold cursor-pointer transition flex items-center justify-between gap-2 ${
                                                                    active
                                                                        ? 'bg-emerald-600 text-white border-emerald-600'
                                                                        : 'bg-emerald-50/40 text-emerald-950 border-emerald-200 hover:bg-emerald-50'
                                                                }`}
                                                            >
                                                                <span className="truncate">{opt.label}{count > 1 ? ` ×${count}` : ''}</span>
                                                                <span className="tabular-nums shrink-0">+${(opt.price * Math.max(1, count)).toFixed(2)}</span>
                                                            </button>
                                                            {active && (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => stepModalPaidChip(opt.id, -1)}
                                                                    aria-label={isEs ? 'Quitar uno' : 'Remove one'}
                                                                    className="h-12 w-10 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 flex items-center justify-center shrink-0 cursor-pointer"
                                                                >
                                                                    <Minus size={15} />
                                                                </button>
                                                            )}
                                                        </div>
                                                    )
                                                }
                                                return (
                                                    <button
                                                        key={opt.id}
                                                        type="button"
                                                        onClick={() => toggleModalChip(opt.id)}
                                                        className={`h-12 px-3 rounded-xl border text-xs font-bold cursor-pointer transition flex items-center justify-between gap-2 ${
                                                            active
                                                                ? 'bg-emerald-600 text-white border-emerald-600'
                                                                : 'bg-emerald-50/40 text-emerald-950 border-emerald-200 hover:bg-emerald-50'
                                                        }`}
                                                    >
                                                        <span className="truncate">{opt.label}</span>
                                                        <span className="tabular-nums shrink-0">+${opt.price.toFixed(2)}</span>
                                                    </button>
                                                )
                                            })}
                                        </div>
                                    </div>
                                )}
                            </div>

                            <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
                                <div className="flex items-center gap-2">
                                    <button
                                        type="button"
                                        onClick={() => { bumpActivity(); setModalQty(q => Math.max(1, q - 1)) }}
                                        className="h-11 w-11 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 flex items-center justify-center cursor-pointer"
                                    >
                                        <Minus size={16} />
                                    </button>
                                    <span className="w-8 text-center text-base font-extrabold tabular-nums text-slate-900">{modalQty}</span>
                                    <button
                                        type="button"
                                        onClick={() => { bumpActivity(); setModalQty(q => Math.min(20, q + 1)) }}
                                        className="h-11 w-11 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 flex items-center justify-center cursor-pointer"
                                    >
                                        <Plus size={16} />
                                    </button>
                                </div>
                                <button
                                    type="button"
                                    disabled={missingRequired}
                                    onClick={confirmAddCustomizedItem}
                                    className="flex-1 min-w-[200px] h-12 px-5 rounded-2xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-sm font-extrabold flex items-center justify-center gap-2 cursor-pointer"
                                >
                                    <span>{isEs ? 'Agregar al Pedido' : 'Add to Order'}</span>
                                    <span className="tabular-nums">· {usd(modalLineTotal)}</span>
                                </button>
                            </div>
                        </div>
                    </div>
                )
            })()}

            {/* Kiosk Settings Modal (Manager PIN Protected against Customer Tampering) */}
            {settingsOpen && (
                <div className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                    <div className="w-full max-w-md bg-white rounded-2xl border border-slate-200 p-5 shadow-2xl space-y-4">
                        <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                            <h3 className="text-sm font-bold text-slate-900">{tk('settings_title')}</h3>
                            <button
                                type="button"
                                onClick={() => { setSettingsOpen(false); setSettingsUnlocked(false); setSettingsPin(''); setSettingsPinErr('') }}
                                className="h-8 w-8 rounded-lg border border-slate-200 flex items-center justify-center cursor-pointer"
                            >
                                <X size={15} />
                            </button>
                        </div>

                        {!settingsUnlocked ? (
                            <div className="space-y-3 text-xs">
                                <p className="text-slate-600">
                                    {isEs
                                        ? 'Acceso restringido a personal: ingresa PIN de Gerente para modificar ajustes del Kiosco.'
                                        : 'Staff only: enter Manager PIN to unlock Kiosk settings.'}
                                </p>
                                <input
                                    type="password"
                                    inputMode="numeric"
                                    value={settingsPin}
                                    onChange={e => setSettingsPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                                    placeholder="••••"
                                    className="w-full h-11 px-3 rounded-xl border border-slate-300 bg-white text-center text-lg font-bold tracking-widest text-slate-900"
                                />
                                {settingsPinErr && <p className="text-xs font-semibold text-rose-700">{settingsPinErr}</p>}
                                <button
                                    type="button"
                                    disabled={settingsPinBusy}
                                    onClick={() => void handleUnlockKioskSettings()}
                                    className="w-full h-10 rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-xs font-bold cursor-pointer"
                                >
                                    {settingsPinBusy ? (isEs ? 'Verificando...' : 'Verifying...') : (isEs ? 'Desbloquear Ajustes' : 'Unlock Settings')}
                                </button>
                            </div>
                        ) : (
                            <>
                                <div className="space-y-3 text-xs">
                                    <label className="flex items-center justify-between p-3 rounded-xl border border-slate-200 bg-slate-50 cursor-pointer">
                                        <span className="font-semibold text-slate-800">{tk('card_only_toggle')}</span>
                                        <input
                                            type="checkbox"
                                            checked={cardOnlyMode}
                                            onChange={e => {
                                                const next = e.target.checked
                                                setCardOnlyMode(next)
                                                if (next) setPaymentMethod('CARD_NFC')
                                            }}
                                            className="rounded text-red-600"
                                        />
                                    </label>
                                    <label className="flex items-center justify-between p-3 rounded-xl border border-slate-200 bg-slate-50 cursor-pointer">
                                        <span className="font-semibold text-slate-800">{tk('taco_tuesday_preview')}</span>
                                        <input type="checkbox" checked={isTacoTuesday} onChange={e => setTacoTuesdayOverride(e.target.checked)} className="rounded text-red-600" />
                                    </label>
                                    <div>
                                        <label className="block font-semibold text-slate-700 mb-1">{tk('store_select_label')}</label>
                                        <select
                                            value={storeNumber}
                                            onChange={e => {
                                                const nextStore = Number(e.target.value)
                                                setStoreNumber(nextStore)
                                                try { window.localStorage.setItem('gavilan_pos_kiosk_store_v1', String(nextStore)) } catch { /* ignore */ }
                                            }}
                                            className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-900"
                                        >
                                            {[1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map(n => (
                                                <option key={n} value={n}>
                                                    #{n} — {formatCustomerStoreName(resolveCustomerStoreMeta(n)?.internalName || `Store ${n}`, isEs ? 'es' : 'en')}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => { setSettingsOpen(false); setSettingsUnlocked(false) }}
                                    className="w-full h-10 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer"
                                >
                                    {tk('save_close')}
                                </button>
                            </>
                        )}
                    </div>
                </div>
            )}
        </div>
    )
}
