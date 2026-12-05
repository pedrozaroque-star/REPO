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
    CheckCircle2, Award, Phone, Settings, X, Clock, Tag, ArrowRight, RefreshCw,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import { formatCustomerStoreName, resolveCustomerStoreMeta } from '@/lib/customer-store-names'
import { getStoreTaxRatePct } from '@/lib/gavilan-pos/kds-drivethru'
import {
    REGISTER_FAMILIES,
    itemVisualStyle,
    formatRegisterCardLabels,
    type RegisterCatalogItem,
    type RegisterFamilyKey,
} from '@/lib/gavilan-pos/register-layout'
import { CFD_DEFAULT_UPSELLS, type CfdUpsellItem } from '@/lib/gavilan-pos/cfd-sync'
import {
    GAVILAN_POS_TIPS_ENABLED,
    computeTipPresets,
    computeLoyaltyPointsEarned,
    isCaliforniaBusinessTuesday,
} from '@/lib/gavilan-pos/pos-engine'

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

const KIOSK_PROTEIN_CHOICES: Array<{ id: string; es: string; en: string; price: number }> = [
    { id: 'asada', es: 'Asada', en: 'Asada (Steak)', price: 0 },
    { id: 'pastor', es: 'Pastor', en: 'Al Pastor', price: 0 },
    { id: 'pollo', es: 'Pollo', en: 'Chicken', price: 0 },
    { id: 'carnitas', es: 'Carnitas', en: 'Carnitas', price: 0 },
    { id: 'cabeza', es: 'Cabeza', en: 'Cabeza', price: 0 },
    { id: 'lengua', es: 'Lengua', en: 'Lengua', price: 0 },
    { id: 'chorizo', es: 'Chorizo', en: 'Chorizo', price: 0 },
    { id: 'buche', es: 'Buche', en: 'Buche', price: 0 },
]

const KIOSK_TORTILLA_CHOICES: Array<{ id: string; es: string; en: string; label: string }> = [
    { id: 'maiz', es: 'Maíz (Hecha a Mano)', en: 'Handmade Corn', label: 'TORTILLA MAIZ' },
    { id: 'harina', es: 'Harina', en: 'Flour Tortilla', label: 'TORTILLA HARINA' },
]

const KIOSK_SALSA_CHOICES: Array<{ id: string; es: string; en: string; label: string }> = [
    { id: 'roja', es: 'Salsa Roja', en: 'Red Salsa', label: 'SALSA ROJA' },
    { id: 'verde', es: 'Salsa Verde', en: 'Green Salsa', label: 'SALSA VERDE' },
    { id: 'aparte', es: 'Salsa Aparte', en: 'Salsa on Side', label: 'SALSA APARTE' },
    { id: 'sin', es: 'Sin Salsa', en: 'No Salsa', label: 'SIN SALSA' },
]

const KIOSK_EXCLUSION_CHOICES: Array<{ id: string; es: string; en: string; label: string }> = [
    { id: 'sin_cebolla', es: 'Sin Cebolla', en: 'No Onion', label: 'SIN CEBOLLA' },
    { id: 'sin_cilantro', es: 'Sin Cilantro', en: 'No Cilantro', label: 'SIN CILANTRO' },
    { id: 'sin_frijol', es: 'Sin Frijol', en: 'No Beans', label: 'SIN FRIJOL' },
    { id: 'sin_arroz', es: 'Sin Arroz', en: 'No Rice', label: 'SIN ARROZ' },
    { id: 'sin_queso', es: 'Sin Queso', en: 'No Cheese', label: 'SIN QUESO' },
    { id: 'sin_crema', es: 'Sin Crema', en: 'No Sour Cream', label: 'SIN CREMA' },
]

const KIOSK_EXTRA_CHOICES: Array<{ id: string; es: string; en: string; label: string; price: number }> = [
    { id: 'extra_queso', es: 'Extra Queso (3 oz)', en: 'Extra Jack Cheese (3 oz)', label: 'Extra Jack Cheese 3 oz', price: 1.99 },
    { id: 'extra_aguacate', es: 'Aguacate', en: 'Avocado', label: 'Avocado', price: 1.99 },
    { id: 'extra_guacamole', es: 'Extra Aguacate (3 oz)', en: 'Extra Avocado (3 oz)', label: 'Extra Aguacate 3 oz', price: 2.39 },
    { id: 'extra_carne', es: 'Doble Carne', en: 'Double Meat', label: 'Double Meat', price: 5.59 },
]

const KIOSK_ICE_CHOICES: Array<{ id: string; es: string; en: string; label: string }> = [
    { id: 'normal_ice', es: 'Hielo Normal', en: 'Regular Ice', label: '' },
    { id: 'light_ice', es: 'Poco Hielo', en: 'Light Ice', label: 'POCO HIELO' },
    { id: 'no_ice', es: 'Sin Hielo', en: 'No Ice', label: 'SIN HIELO' },
]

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

    // Light Mode Modifier Picker Modal state
    const [customizingItem, setCustomizingItem] = useState<RegisterCatalogItem | null>(null)
    const [modalQty, setModalQty] = useState<number>(1)
    const [modalProteinId, setModalProteinId] = useState<string>('')
    const [modalTortillaId, setModalTortillaId] = useState<string>('maiz')
    const [modalSalsaId, setModalSalsaId] = useState<string>('roja')
    const [modalIceId, setModalIceId] = useState<string>('normal_ice')
    const [modalExclusions, setModalExclusions] = useState<string[]>([])
    const [modalExtras, setModalExtras] = useState<string[]>([])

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

    // Load register catalog with localStorage offline fallback
    const loadCatalog = useCallback(async () => {
        setCatalogLoading(true)
        try {
            const headers: Record<string, string> = {}
            const tok = typeof window !== 'undefined' ? window.localStorage.getItem('teg_token') : null
            if (tok && tok !== 'null' && tok !== 'undefined') headers.Authorization = `Bearer ${tok}`
            const res = await fetch('/api/gavilan-pos/register-catalog', {
                credentials: 'include',
                headers,
                signal: AbortSignal.timeout(15_000),
            })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const data = await res.json()
            if (Array.isArray(data?.items) && data.items.length > 0) {
                setCatalog(data.items)
                try { window.localStorage.setItem(KIOSK_CATALOG_CACHE_KEY, JSON.stringify(data)) } catch { /* ignore */ }
                return
            }
        } catch {
            try {
                const cached = window.localStorage.getItem(KIOSK_CATALOG_CACHE_KEY)
                if (cached) {
                    const parsed = JSON.parse(cached)
                    if (Array.isArray(parsed?.items)) setCatalog(parsed.items)
                }
            } catch { /* ignore */ }
        } finally {
            setCatalogLoading(false)
        }
    }, [])

    useEffect(() => { void loadCatalog() }, [loadCatalog])

    // Flush any offline-queued Kiosk loyalty earn events on mount and when connectivity returns
    useEffect(() => {
        const flushKioskLoyaltyOutbox = async () => {
            if (typeof window === 'undefined' || (typeof navigator !== 'undefined' && !navigator.onLine)) return
            let queued: Array<{ id: string; action: string; payload: Record<string, any> }> = []
            try {
                const raw = window.localStorage.getItem(KIOSK_LOYALTY_OUTBOX_KEY)
                if (!raw) return
                const parsed = JSON.parse(raw)
                if (!Array.isArray(parsed) || parsed.length === 0) return
                queued = parsed
            } catch {
                return
            }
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
                if (!res.ok) return
                const data = await res.json().catch(() => ({}))
                const failedIds = new Set(
                    (Array.isArray(data?.results) ? data.results : [])
                        .filter((r: any) => !r.ok)
                        .map((r: any) => String(r.id))
                )
                const remaining = queued.filter(ev => failedIds.has(ev.id))
                window.localStorage.setItem(KIOSK_LOYALTY_OUTBOX_KEY, JSON.stringify(remaining))
            } catch {
                // remain queued until next reconnect
            }
        }
        void flushKioskLoyaltyOutbox()
        const onOnline = () => { void flushKioskLoyaltyOutbox() }
        window.addEventListener('online', onOnline)
        return () => window.removeEventListener('online', onOnline)
    }, [])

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
        const isSingleRegularTaco =
            item.family === 'tacos' &&
            item.price > 1.99 &&
            item.price <= 4.5 &&
            !/lengua|cabeza|fish|camaron|plate|plato|combo|order|orden|3\s*tacos|4\s*tacos|party|tray|charola/i.test(item.name)
        if (isTacoTuesday && isSingleRegularTaco) {
            return { price: 1.99, isDeal: true }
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

    const needsKioskProteinPicker = (item: RegisterCatalogItem): boolean => {
        const n = item.name.toLowerCase().trim()
        return n === 'side order carne' || n === 'taco plate'
    }

    const isHotOrBottledDrink = (item: RegisterCatalogItem): boolean =>
        item.family === 'bebidas' && /\b(champurrado|caf[eé]|coffee|olla|bottled water)\b/i.test(item.name)

    const needsKioskTortillaPicker = (item: RegisterCatalogItem): boolean => {
        const n = item.name.toLowerCase().trim()
        if (item.family === 'platos') return /^plato\b/.test(n)
        if (item.family === 'desayunos') return /^huevos\b/.test(n)
        return item.family === 'tacos' || item.family === 'mulitas'
    }

    const openItemCustomizer = (item: RegisterCatalogItem) => {
        bumpActivity()
        setCustomizingItem(item)
        setModalQty(1)
        setModalProteinId(needsKioskProteinPicker(item) ? 'asada' : '')
        setModalTortillaId('maiz')
        setModalSalsaId('roja')
        setModalIceId('normal_ice')
        setModalExclusions([])
        setModalExtras([])
    }

    const toggleModalList = (setter: React.Dispatch<React.SetStateAction<string[]>>, id: string) => {
        bumpActivity()
        setter(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))
    }

    const computeModalModifiers = (item: RegisterCatalogItem): KioskModifierSelection[] => {
        const selected: KioskModifierSelection[] = []
        if (item.family === 'bebidas') {
            if (!isHotOrBottledDrink(item)) {
                const ice = KIOSK_ICE_CHOICES.find(x => x.id === modalIceId)
                if (ice && ice.label) selected.push({ label: ice.label, price: 0 })
            }
            return selected
        }
        if (needsKioskProteinPicker(item) && modalProteinId) {
            const p = KIOSK_PROTEIN_CHOICES.find(x => x.id === modalProteinId)
            if (p) selected.push({ label: p.es.toUpperCase(), price: p.price })
        }
        if (item.family === 'postres' || item.family === 'sides' || item.family === 'dt_condiments') {
            return selected
        }
        if (needsKioskTortillaPicker(item)) {
            const tort = KIOSK_TORTILLA_CHOICES.find(x => x.id === modalTortillaId)
            if (tort) selected.push({ label: tort.label, price: 0 })
        }
        const salsa = KIOSK_SALSA_CHOICES.find(x => x.id === modalSalsaId)
        if (salsa) selected.push({ label: salsa.label, price: 0 })
        for (const exId of modalExclusions) {
            const ex = KIOSK_EXCLUSION_CHOICES.find(x => x.id === exId)
            if (ex) selected.push({ label: ex.label, price: 0 })
        }
        for (const extId of modalExtras) {
            const ext = KIOSK_EXTRA_CHOICES.find(x => x.id === extId)
            if (ext) selected.push({ label: ext.label, price: ext.price })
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
                            ...c.modifiers.map(m => (m.price > 0 ? `${m.label} (+$${m.price.toFixed(2)})` : m.label)),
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

            setConfirmedOrderNum(orderNum)
            setConfirmedPointsEarned(pointsEarned)
            setStage('CONFIRMED')
        } catch (err: any) {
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
                                                        {c.modifiers.map(m => (m.price > 0 ? `${m.label} (+$${m.price.toFixed(2)})` : m.label)).join(' · ')}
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

            {/* Clean Light Mode Modifier Picker Modal (Protein, Tortilla, Salsa, Exclusions, Paid Extras / Ice) */}
            {customizingItem && (() => {
                const { price: basePrice, isDeal } = effectivePriceFor(customizingItem)
                const previewMods = computeModalModifiers(customizingItem)
                const extrasSum = previewMods.reduce((s, m) => s + m.price, 0)
                const modalLineTotal = Number(((basePrice + extrasSum) * modalQty).toFixed(2))
                const isDrink = customizingItem.family === 'bebidas'
                const showIcePicker = isDrink && !isHotOrBottledDrink(customizingItem)
                const isSimpleSide = customizingItem.family === 'postres' || customizingItem.family === 'sides' || customizingItem.family === 'dt_condiments'
                const showProteinPicker = needsKioskProteinPicker(customizingItem)
                const showTortillaPicker = needsKioskTortillaPicker(customizingItem)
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
                                {showIcePicker && (
                                    <div className="space-y-2">
                                        <div className="text-xs font-extrabold uppercase tracking-wide text-slate-700">
                                            {isEs ? 'Preferencia de Hielo' : 'Ice Preference'}
                                        </div>
                                        <div className="grid grid-cols-3 gap-2">
                                            {KIOSK_ICE_CHOICES.map(ch => {
                                                const active = modalIceId === ch.id
                                                return (
                                                    <button
                                                        key={ch.id}
                                                        type="button"
                                                        onClick={() => { bumpActivity(); setModalIceId(ch.id) }}
                                                        className={`h-12 px-3 rounded-xl border text-xs font-bold cursor-pointer transition ${
                                                            active
                                                                ? 'bg-red-600 text-white border-red-600'
                                                                : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-50'
                                                        }`}
                                                    >
                                                        {isEs ? ch.es : ch.en}
                                                    </button>
                                                )
                                            })}
                                        </div>
                                    </div>
                                )}

                                {showProteinPicker && (
                                    <div className="space-y-2">
                                        <div className="text-xs font-extrabold uppercase tracking-wide text-slate-700">
                                            {isEs ? 'Elige tu Carne / Proteína' : 'Choose Your Protein'}
                                        </div>
                                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                                            {KIOSK_PROTEIN_CHOICES.map(p => {
                                                const active = modalProteinId === p.id
                                                return (
                                                    <button
                                                        key={p.id}
                                                        type="button"
                                                        onClick={() => { bumpActivity(); setModalProteinId(p.id) }}
                                                        className={`min-h-[48px] px-3 py-2 rounded-xl border text-xs font-bold cursor-pointer transition flex flex-col items-center justify-center ${
                                                            active
                                                                ? 'bg-red-600 text-white border-red-600'
                                                                : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-50'
                                                        }`}
                                                    >
                                                        <span>{isEs ? p.es : p.en}</span>
                                                        {p.price > 0 && <span className="text-[10px] opacity-90">+${p.price.toFixed(2)}</span>}
                                                    </button>
                                                )
                                            })}
                                        </div>
                                    </div>
                                )}

                                {showTortillaPicker && (
                                    <div className="space-y-2">
                                        <div className="text-xs font-extrabold uppercase tracking-wide text-slate-700">
                                            {isEs ? 'Tortilla' : 'Tortilla'}
                                        </div>
                                        <div className="grid grid-cols-2 gap-2">
                                            {KIOSK_TORTILLA_CHOICES.map(tort => {
                                                const active = modalTortillaId === tort.id
                                                return (
                                                    <button
                                                        key={tort.id}
                                                        type="button"
                                                        onClick={() => { bumpActivity(); setModalTortillaId(tort.id) }}
                                                        className={`h-12 px-3 rounded-xl border text-xs font-bold cursor-pointer transition ${
                                                            active
                                                                ? 'bg-red-600 text-white border-red-600'
                                                                : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-50'
                                                        }`}
                                                    >
                                                        {isEs ? tort.es : tort.en}
                                                    </button>
                                                )
                                            })}
                                        </div>
                                    </div>
                                )}

                                {!isDrink && !isSimpleSide && (
                                    <>
                                        <div className="space-y-2">
                                            <div className="text-xs font-extrabold uppercase tracking-wide text-slate-700">
                                                {isEs ? 'Salsa' : 'Salsa'}
                                            </div>
                                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                                                {KIOSK_SALSA_CHOICES.map(s => {
                                                    const active = modalSalsaId === s.id
                                                    return (
                                                        <button
                                                            key={s.id}
                                                            type="button"
                                                            onClick={() => { bumpActivity(); setModalSalsaId(s.id) }}
                                                            className={`h-11 px-3 rounded-xl border text-xs font-bold cursor-pointer transition ${
                                                                active
                                                                    ? 'bg-red-600 text-white border-red-600'
                                                                    : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-50'
                                                            }`}
                                                        >
                                                            {isEs ? s.es : s.en}
                                                        </button>
                                                    )
                                                })}
                                            </div>
                                        </div>

                                        <div className="space-y-2">
                                            <div className="text-xs font-extrabold uppercase tracking-wide text-rose-700">
                                                {isEs ? 'Quitar Ingredientes (SIN)' : 'Remove Ingredients (NO)'}
                                            </div>
                                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                                                {KIOSK_EXCLUSION_CHOICES.map(ex => {
                                                    const active = modalExclusions.includes(ex.id)
                                                    return (
                                                        <button
                                                            key={ex.id}
                                                            type="button"
                                                            onClick={() => toggleModalList(setModalExclusions, ex.id)}
                                                            className={`h-11 px-3 rounded-xl border text-xs font-bold cursor-pointer transition ${
                                                                active
                                                                    ? 'bg-rose-600 text-white border-rose-600'
                                                                    : 'bg-rose-50/40 text-rose-900 border-rose-200 hover:bg-rose-50'
                                                            }`}
                                                        >
                                                            {isEs ? ex.es : ex.en}
                                                        </button>
                                                    )
                                                })}
                                            </div>
                                        </div>

                                        <div className="space-y-2">
                                            <div className="text-xs font-extrabold uppercase tracking-wide text-emerald-800">
                                                {isEs ? 'Agregar Extras (+USD)' : 'Add Paid Extras (+USD)'}
                                            </div>
                                            <div className="grid grid-cols-2 gap-2">
                                                {KIOSK_EXTRA_CHOICES.map(ext => {
                                                    const active = modalExtras.includes(ext.id)
                                                    return (
                                                        <button
                                                            key={ext.id}
                                                            type="button"
                                                            onClick={() => toggleModalList(setModalExtras, ext.id)}
                                                            className={`h-12 px-3 rounded-xl border text-xs font-bold cursor-pointer transition flex items-center justify-between ${
                                                                active
                                                                    ? 'bg-emerald-600 text-white border-emerald-600'
                                                                    : 'bg-emerald-50/40 text-emerald-950 border-emerald-200 hover:bg-emerald-50'
                                                            }`}
                                                        >
                                                            <span>{isEs ? ext.es : ext.en}</span>
                                                            <span className="tabular-nums">+${ext.price.toFixed(2)}</span>
                                                        </button>
                                                    )
                                                })}
                                            </div>
                                        </div>
                                    </>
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
                                    onClick={confirmAddCustomizedItem}
                                    className="flex-1 min-w-[200px] h-12 px-5 rounded-2xl bg-red-600 hover:bg-red-700 text-white text-sm font-extrabold flex items-center justify-center gap-2 cursor-pointer"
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
