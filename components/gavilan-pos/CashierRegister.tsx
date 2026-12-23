/**
 * @module components/gavilan-pos/CashierRegister
 * @description Pantalla de Caja (order entry) de Gavilan POS diseñada con los datos reales de lo que las cajeras
 *              de Tacos Gavilan presionan en Toast (13.48M unidades, 349 días × 15 tiendas) y con ergonomía de clase
 *              mundial de POS QSR (Oracle MICROS Simphony Conversational Ordering, McDonald's NP6, Taco Bell POS,
 *              Toast Quick Order / Open View y Square for Restaurants, WCAG 2.5.5).
 *
 * @businessRules
 * - **Layout QSR sin espacios muertos (pantalla 14" / 1080p horizontal)**:
 *   1) Ticket a la IZQUIERDA (~30%, igual que Toast para preservar la memoria espacial de las cajeras), con encabezados
 *      de Plato/Bolsa interactivos (tocar PLATO 1 permite seguir agregando platillos a ese plato) y borrado de
 *      modificadores en 1 toque directo desde el ticket.
 *   2) Riel de Categorías en DOBLE COLUMNA SIN SCROLL (~13%, 224px) para que las 19 familias + Matriz Rápida estén
 *      100% visibles al mismo tiempo sin barra de desplazamiento.
 *   3) Lienzo de Platillos + Banda de Complementos/Bebidas de 1 Toque + Panel de Modificadores Conversacionales (~57%).
 * - **Taxonomía de color por Proteína y Tamaño (Protein Color Coding)**: Cada proteína tiene su color e insignia fija
 *   en todas las familias (Asada=Rojo, Pastor=Naranja, Pollo=Ámbar, Cabeza=Rose, Lengua=Morado, Carnitas=Cobre,
 *   Buche=Teal, Chorizo=Guinda, Vegetariano/Queso=Esmeralda, Bebidas Large 32oz=Azul Rey, Medium 22oz=Celeste).
 * - **Modificadores Conversacionales agrupados por color**:
 *   Sin / Quitar (Exclusiones en rojo coral) · Extras con Cargo (+$ en verde esmeralda) ·
 *   Preparación, Tortilla y Salsa (en slate/azul) · Mitad y Mitad · Notas Frecuentes.
 * - **Cobro Rápido en 1 Toque (Fast Cash & Smart Denominations)**: Botones directos de Efectivo Exacto, 3 denominaciones
 *   inteligentes superiores al total (calculando y mostrando el CAMBIO A ENTREGAR al instante), Tarjeta 1-Toque y
 *   EBT 0% Tax 1-Toque, además del modal completo de Pago Dividido.
 *
 * @dataFlow
 * - `GET /api/gavilan-pos/register-catalog` (con caché offline en localStorage) → items + modificadores.
 * - Ticket controlado por el padre (`app/gavilan-pos/page.tsx`) vía `cart`/`setCart`; el cobro usa `onCharge` o `onQuickTender`.
 * - Autorizaciones de gerente → `POST /api/gavilan-pos/manager-approval`.
 *
 * @notes
 * - Tamaños táctiles: platillos ≥ 88px de alto, chips ≥ 46px, COBRAR ≥ 60px (guías Apple 44pt / Android 48dp / POS 12–15mm).
 */
'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    Zap, Plus, Minus, Trash2, Copy, Scissors, ShoppingBag, UtensilsCrossed, Car, StickyNote, BadgePercent,
    KeyRound, Maximize2, Minimize2, CheckCircle2, AlertTriangle, X, RefreshCw, Lock, Ban, Delete, Search,
    Banknote, CreditCard, Landmark, Hash, Flame, PauseCircle, Send, Gift, Phone, Filter, Layers, DollarSign,
    SlidersHorizontal, Check, MoreHorizontal,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { playPosItemTap, playPosKeyTap } from '@/lib/gavilan-pos/pos-audio'
import SurpriseLoader from '@/components/SurpriseLoader'
import DiscountPickerModal from '@/components/gavilan-pos/DiscountPickerModal'
import {
    isStoreEbtEnabled,
    validateEbtEligibility,
    computeDiscountableCartSplit,
    isCaliforniaBusinessTuesday,
    consolidateCartLines,
    filterModifiersForDisplay,
    evaluateSpecialRequestPrice,
    SPECIAL_REQUEST_PIN_THRESHOLD_USD,
    evaluateBulkPrepTimePolicy,
} from '@/lib/gavilan-pos/pos-engine'
import {
    REGISTER_FAMILIES, MATRIX_COLUMNS, PROTEIN_ORDER, DISCOUNT_PRESETS, PRE_MODIFIER_OPTIONS, applyPreModifierToLabel,
    formatAppliedDiscountLabel,
    requiredRulesFor, requiredStatusForLine, cartHasUnmetRequired, groupLinesByPlate, groupLinesBySeparator, plateWord,
    lineUnitPrice, lineTotal, nextPlateNumber, nextSeparatorGroupForPlate, normalizeText, itemVisualStyle, formatRegisterCardLabels, classifyModifierBucket,
    smartCashDenominations, classifyBeverageItem, groupBeveragesByFlavor, findCounterpartBeverageSize,
    isMeatOnlyBurrito, findCounterpartBurritoMeatOnly, filterModifiersForItem,
    type RegisterCartLine, type RegisterCatalogItem, type RegisterModifierOption, type RegisterFamilyKey,
    type DiningMode, type DiscountType, type AppliedDiscount, type RegisterLineModifier, type BeverageViewFilter, type BeverageFlavorPair, type PreModifierCode,
} from '@/lib/gavilan-pos/register-layout'

export type { AppliedDiscount }

const CATALOG_CACHE_KEY = 'gavilan_pos_register_catalog_v2'
const QTY_PRESETS = [2, 3, 4, 5, 6, 8, 10, 12]
const VEHICLE_COLORS = ['white', 'black', 'gray', 'silver', 'red', 'blue'] as const
const VEHICLE_TYPES = ['sedan', 'suv', 'truck', 'van'] as const

const FAMILY_TOAST_STRIPE: Record<RegisterFamilyKey, { leftBorder: string; topBar: string; activeTint: string }> = {
    tacos: { leftBorder: 'border-l-red-600', topBar: 'bg-red-600', activeTint: 'bg-red-50 border-red-400 text-red-950' },
    bebidas: { leftBorder: 'border-l-sky-600', topBar: 'bg-sky-600', activeTint: 'bg-sky-50 border-sky-400 text-sky-950' },
    burritos: { leftBorder: 'border-l-emerald-600', topBar: 'bg-emerald-600', activeTint: 'bg-emerald-50 border-emerald-400 text-emerald-950' },
    tortas: { leftBorder: 'border-l-amber-600', topBar: 'bg-amber-600', activeTint: 'bg-amber-50 border-amber-400 text-amber-950' },
    super_burritos: { leftBorder: 'border-l-green-700', topBar: 'bg-green-700', activeTint: 'bg-green-50 border-green-500 text-green-950' },
    sopes: { leftBorder: 'border-l-orange-600', topBar: 'bg-orange-600', activeTint: 'bg-orange-50 border-orange-400 text-orange-950' },
    mulitas: { leftBorder: 'border-l-yellow-600', topBar: 'bg-yellow-600', activeTint: 'bg-yellow-50 border-yellow-400 text-yellow-950' },
    quesadillas: { leftBorder: 'border-l-lime-700', topBar: 'bg-lime-700', activeTint: 'bg-lime-50 border-lime-500 text-lime-950' },
    sides: { leftBorder: 'border-l-stone-600', topBar: 'bg-stone-600', activeTint: 'bg-stone-100 border-stone-400 text-stone-950' },
    super_mulitas: { leftBorder: 'border-l-yellow-700', topBar: 'bg-yellow-700', activeTint: 'bg-yellow-50 border-yellow-500 text-yellow-950' },
    super_quesadillas: { leftBorder: 'border-l-lime-800', topBar: 'bg-lime-800', activeTint: 'bg-lime-50 border-lime-600 text-lime-950' },
    platos: { leftBorder: 'border-l-teal-600', topBar: 'bg-teal-600', activeTint: 'bg-teal-50 border-teal-400 text-teal-950' },
    super_nachos: { leftBorder: 'border-l-rose-600', topBar: 'bg-rose-600', activeTint: 'bg-rose-50 border-rose-400 text-rose-950' },
    postres: { leftBorder: 'border-l-pink-600', topBar: 'bg-pink-600', activeTint: 'bg-pink-50 border-pink-400 text-pink-950' },
    desayunos: { leftBorder: 'border-l-indigo-600', topBar: 'bg-indigo-600', activeTint: 'bg-indigo-50 border-indigo-400 text-indigo-950' },
    catering: { leftBorder: 'border-l-purple-600', topBar: 'bg-purple-600', activeTint: 'bg-purple-50 border-purple-400 text-purple-950' },
    dt_condiments: { leftBorder: 'border-l-slate-600', topBar: 'bg-slate-600', activeTint: 'bg-slate-100 border-slate-400 text-slate-950' },
}

function classifyTicketModTone(m: RegisterLineModifier): 'NO' | 'EXTRA' | 'SIDE' | 'NOTE' | 'DEFAULT' {
    const n = normalizeText(m.name)
    if (m.preModifier === 'SEPARADO' || /^(separado|aparte|on side)\b/.test(n) || /\bon\s+side\b|\baparte\b|\bseparado\b/.test(n)) {
        return 'SIDE'
    }
    if (m.preModifier === 'EXTRA' || m.price > 0 || /^extra\b/.test(n)) {
        return 'EXTRA'
    }
    if (m.preModifier === 'NO' || m.isAlert || /^(no|sin|only|solo|poco|light)\b/.test(n)) {
        return 'NO'
    }
    if (m.kind === 'NOTE') return 'NOTE'
    return 'DEFAULT'
}

/** High-frequency cross-sell drinks & sides (by normalized name) surfaced below food grids so cashiers don't switch tabs */
const QUICK_COMPLEMENT_NAMES = [
    'large horchata',
    'medium horchata',
    'large jamaica',
    'large pina',
    'large coke',
    'chips',
    'side order nacho cheese',
    'side order guacamole',
    'guacamole',
    'side order rice',
    'rice',
    'side order beans',
    'beans',
]

export interface CashierRegisterTotals {
    rawSubtotal: number
    totalDiscount: number
    subtotal: number
    tax: number
    total: number
}

export type QuickTenderMethod = 'CASH' | 'CARD' | 'EBT_FOOD'

export interface CashierRegisterProps {
    cart: RegisterCartLine[]
    setCart: React.Dispatch<React.SetStateAction<RegisterCartLine[]>>
    diningOption: DiningMode
    setDiningOption: (m: DiningMode) => void
    customerName: string
    setCustomerName: (v: string) => void
    vehicleColor: string
    setVehicleColor: (v: string) => void
    vehicleType: string
    setVehicleType: (v: string) => void
    orderNumber: number
    storeNumber: number
    taxRatePct: number
    totals: CashierRegisterTotals
    appliedDiscount: AppliedDiscount | null
    onApplyDiscount: (d: AppliedDiscount) => void
    onClearDiscount: () => void
    onCharge: () => void
    onOpenSplitPayment?: () => void
    onQuickTender?: (method: QuickTenderMethod, cashReceived?: number) => void
    chargeBusy?: boolean
    onVoidLastOrder?: (approverName: string, isWaste: boolean) => Promise<void> | void
    canVoidLastOrder?: boolean
    embeddedInTerminal?: boolean
    isRush?: boolean
    onToggleRush?: () => void
    onSendDriveThruToWindow?: () => void
    onSendToKitchen?: () => void
    onHoldOrder?: () => void
    heldOrdersCount?: number
    onOpenHeldOrders?: () => void
    onOpenStock86?: () => void
    stockOverrides?: Record<string, boolean>
    onCatalogLoaded?: (items: RegisterCatalogItem[]) => void
    isOnline?: boolean
    loyaltyPhone?: string
    onLoyaltyPhoneChange?: (phone: string) => void
    onItemRemoved?: (line: RegisterCartLine) => void
    canOpenPriceWithoutPin?: boolean
    onOpenGiftCardModal?: () => void
    activeCashierName?: string
    lineDiscounts?: Record<string, { amount: number; label: string }>
    tacoTuesdayActive?: boolean
    tacoTuesdayAmount?: number
    tacoTuesdayTacoCount?: number
}

type ApprovalMode = { kind: 'DISCOUNT'; type: DiscountType; pct: number } | { kind: 'VOID'; isWaste: boolean }

const money = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`
const newId = () => `ln-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const sameMods = (a: RegisterLineModifier[], b: RegisterLineModifier[]) =>
    a.length === b.length && a.every((m, i) => m.name === b[i].name && (m.count || 1) === (b[i].count || 1) && m.groupKey === b[i].groupKey)

export default function CashierRegister(props: CashierRegisterProps) {
    const {
        cart, setCart, diningOption, setDiningOption, customerName, setCustomerName,
        vehicleColor, setVehicleColor, vehicleType, setVehicleType,
        orderNumber, storeNumber, taxRatePct, totals, appliedDiscount, onApplyDiscount, onClearDiscount,
        onCharge, onOpenSplitPayment, onQuickTender, chargeBusy, onVoidLastOrder, canVoidLastOrder,
        embeddedInTerminal = false,
        isRush = false, onToggleRush, onSendDriveThruToWindow, onSendToKitchen, onHoldOrder,
        heldOrdersCount = 0, onOpenHeldOrders, onOpenStock86, stockOverrides, onCatalogLoaded,
        isOnline = true, loyaltyPhone = '', onLoyaltyPhoneChange, onItemRemoved,
        canOpenPriceWithoutPin = false, onOpenGiftCardModal,
        activeCashierName = '', lineDiscounts, tacoTuesdayActive, tacoTuesdayAmount = 0, tacoTuesdayTacoCount = 0,
    } = props
    const isTacoTuesdayToday = tacoTuesdayActive !== undefined ? tacoTuesdayActive : isCaliforniaBusinessTuesday()
    const { t, language } = useLanguage()
    const isEs = language === 'es'
    const tr = useCallback((k: string, o?: Record<string, unknown>) => t(`gavilan_pos.register.${k}`, o), [t])

    // ------------------------------------------------------------------ catalog
    const [items, setItems] = useState<RegisterCatalogItem[]>([])
    const [modifiers, setModifiers] = useState<RegisterModifierOption[]>([])
    const [catalogState, setCatalogState] = useState<'loading' | 'live' | 'cache' | 'error'>('loading')
    const [catalogError, setCatalogError] = useState('')

    const loadCatalog = useCallback(async () => {
        // Hydrate from local cache immediately if browser reports offline (0ms spinner)
        let cachedFallback: { items: RegisterCatalogItem[]; modifiers: RegisterModifierOption[] } | null = null
        try {
            const rawCached = JSON.parse(window.localStorage.getItem(CATALOG_CACHE_KEY) || 'null')
            if (rawCached?.items?.length) {
                cachedFallback = { items: rawCached.items, modifiers: rawCached.modifiers || [] }
            }
        } catch { /* corrupted cache */ }

        if (cachedFallback && typeof navigator !== 'undefined' && !navigator.onLine) {
            setItems(cachedFallback.items)
            onCatalogLoaded?.(cachedFallback.items)
            setModifiers(cachedFallback.modifiers)
            setCatalogState('cache')
            return
        }

        if (!cachedFallback) {
            setCatalogState('loading')
        }
        try {
            const headers: Record<string, string> = {}
            try {
                const tok = window.localStorage.getItem('teg_token')
                if (tok && tok !== 'null' && tok !== 'undefined') {
                    headers['Authorization'] = `Bearer ${tok}`
                }
            } catch { /* ignore */ }
            const res = await fetch('/api/gavilan-pos/register-catalog', {
                cache: 'no-store',
                credentials: 'include',
                headers,
                signal: AbortSignal.timeout(6_000),
            })
            const data = await res.json()
            if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`)
            const loadedItems: RegisterCatalogItem[] = data.items || []
            setItems(loadedItems)
            onCatalogLoaded?.(loadedItems)
            setModifiers(data.modifiers || [])
            setCatalogState('live')
            try { window.localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify({ items: loadedItems, modifiers: data.modifiers, savedAt: data.generatedAt })) } catch { /* storage full */ }
        } catch (err: any) {
            if (cachedFallback) {
                setItems(cachedFallback.items)
                onCatalogLoaded?.(cachedFallback.items)
                setModifiers(cachedFallback.modifiers)
                setCatalogState('cache')
                return
            }
            setCatalogError(err?.message || 'error')
            setCatalogState('error')
        }
    }, [onCatalogLoaded])

    useEffect(() => { loadCatalog() }, [loadCatalog])

    // ------------------------------------------------------------------ ui state
    const [activeTab, setActiveTab] = useState<'quick' | RegisterFamilyKey>('tacos')
    const [beverageViewFilter, setBeverageViewFilter] = useState<BeverageViewFilter>('PAIRED')
    const [burritoMeatFilter, setBurritoMeatFilter] = useState<'REGULAR' | 'MEAT_ONLY'>('REGULAR')
    const [lastFoodTab, setLastFoodTab] = useState<RegisterFamilyKey>('tacos')
    const [orderOptionsOpen, setOrderOptionsOpen] = useState(false)
    const menuGridScrollRef = useRef<HTMLDivElement | null>(null)
    const [pendingQty, setPendingQty] = useState<number | null>(null)
    const [customQtyOpen, setCustomQtyOpen] = useState(false)
    const [customQtyDraft, setCustomQtyDraft] = useState('')
    const [searchQuery, setSearchQuery] = useState('')
    const [currentPlate, setCurrentPlate] = useState(1)
    const [currentSeparatorGroup, setCurrentSeparatorGroup] = useState(1)
    const [selectedLineId, setSelectedLineId] = useState<string | null>(null)
    const [modifierSheetOpen, setModifierSheetOpen] = useState(false)
    const [activePreMod, setActivePreMod] = useState<PreModifierCode | null>(null)
    const [showMore, setShowMore] = useState(false)
    const [fullscreen, setFullscreen] = useState(false)
    const [noteOpen, setNoteOpen] = useState(false)
    const [noteText, setNoteText] = useState('')
    const [approval, setApproval] = useState<ApprovalMode | null>(null)
    const [discountPickerOpen, setDiscountPickerOpen] = useState(false)
    const [pinSetupOpen, setPinSetupOpen] = useState(false)
    const [flash, setFlash] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
    const [lastCashChangeBanner, setLastCashChangeBanner] = useState<{ tendered: number; change: number } | null>(null)

    useEffect(() => {
        if (!flash) return
        const id = setTimeout(() => setFlash(null), 3500)
        return () => clearTimeout(id)
    }, [flash])

    useEffect(() => {
        if (!lastCashChangeBanner) return
        const id = setTimeout(() => setLastCashChangeBanner(null), 7000)
        return () => clearTimeout(id)
    }, [lastCashChangeBanner])

    // Reset plate & separator counters when the ticket is emptied (e.g. after payment)
    useEffect(() => {
        if (cart.length === 0) { setCurrentPlate(1); setCurrentSeparatorGroup(1); setSelectedLineId(null); setModifierSheetOpen(false) }
    }, [cart.length])

    // Prevent armed pre-modifier from leaking across ticket lines
    useEffect(() => {
        setActivePreMod(null)
    }, [selectedLineId])

    // Always scroll the dish grid back to top when switching categories or sub-filters
    useEffect(() => {
        menuGridScrollRef.current?.scrollTo({ top: 0 })
    }, [activeTab, burritoMeatFilter, beverageViewFilter])

    // If the cashier leaves Drive-Thru while on the DT Condiments tab, go back to Tacos
    useEffect(() => {
        if (diningOption !== 'DRIVE-THRU' && activeTab === 'dt_condiments') setActiveTab('tacos')
    }, [diningOption, activeTab])

    // Rail shows ONLY In-Store Food categories (Bebidas, Desayunos, Fiesta Trays live in the 4 top menu switches — zero duplicates, zero scroll)
    const TOP_MENU_FAMILIES = useMemo(() => new Set<RegisterFamilyKey>(['bebidas', 'desayunos', 'catering']), [])
    const visibleFamilies = useMemo(
        () => REGISTER_FAMILIES.filter(f => !TOP_MENU_FAMILIES.has(f.key) && (!f.driveThruOnly || diningOption === 'DRIVE-THRU')),
        [diningOption, TOP_MENU_FAMILIES]
    )
    const effectiveItems = useMemo(() => {
        if (!stockOverrides || Object.keys(stockOverrides).length === 0) return items
        return items.map(it =>
            stockOverrides[it.guid] !== undefined ? { ...it, inStock: stockOverrides[it.guid] } : it
        )
    }, [items, stockOverrides])

    const itemsByFamily = useMemo(() => {
        const m = new Map<RegisterFamilyKey, RegisterCatalogItem[]>()
        for (const it of effectiveItems) {
            if (!m.has(it.family)) m.set(it.family, [])
            m.get(it.family)!.push(it)
        }
        return m
    }, [effectiveItems])
    const modsByFamily = useMemo(() => {
        const m = new Map<RegisterFamilyKey, RegisterModifierOption[]>()
        for (const md of modifiers) {
            if (!m.has(md.family)) m.set(md.family, [])
            m.get(md.family)!.push(md)
        }
        return m
    }, [modifiers])

    // 1-Tap cross-sell drinks & sides to fill lower canvas space productively
    const quickComplementItems = useMemo(() => {
        const byNorm = new Map<string, RegisterCatalogItem>()
        for (const it of effectiveItems) {
            byNorm.set(normalizeText(it.name), it)
        }
        const out: RegisterCatalogItem[] = []
        for (const target of QUICK_COMPLEMENT_NAMES) {
            const match = byNorm.get(target)
            if (match) out.push(match)
        }
        return out
    }, [effectiveItems])

    // Live instant search across all families
    const searchResults = useMemo(() => {
        const q = normalizeText(searchQuery)
        if (!q) return []
        return effectiveItems.filter(it => normalizeText(it.name).includes(q)).slice(0, 20)
    }, [effectiveItems, searchQuery])

    const selectedLine = cart.find(l => l.id === selectedLineId) || null
    const plateGroups = useMemo(() => groupLinesByPlate(cart), [cart])
    const plateCount = plateGroups.length
    const totalItemUnits = useMemo(() => cart.reduce((s, l) => s + l.qty, 0), [cart])
    const unmetRequired = cartHasUnmetRequired(cart)
    const cashDenominations = useMemo(() => smartCashDenominations(totals.total), [totals.total])
    const bebidasItems = useMemo(() => itemsByFamily.get('bebidas') || [], [itemsByFamily])
    const burritoItems = useMemo(
        () => [...(itemsByFamily.get('burritos') || []), ...(itemsByFamily.get('super_burritos') || [])],
        [itemsByFamily]
    )
    const groupedBeverages = useMemo(() => groupBeveragesByFlavor(bebidasItems), [bebidasItems])

    // ------------------------------------------------------------------ cart operations
    const defaultRequiredMods = useCallback((item: RegisterCatalogItem): RegisterLineModifier[] => {
        const rules = requiredRulesFor(item.family, item.name)
        const famMods = modsByFamily.get(item.family) || []
        const out: RegisterLineModifier[] = []
        for (const rule of rules) {
            if (rule.min !== 1 || rule.max !== 1) continue
            const def = famMods.find(m => m.kind === 'REQUIRED' && m.groupKey === rule.optionGroup && m.isDefault)
            if (def) {
                out.push({ name: def.label, price: def.price, guid: def.toastGuid, kind: 'REQUIRED', groupKey: rule.groupKey, isAlert: def.isAlert, count: 1 })
            }
        }
        return out
    }, [modsByFamily])

    const addItem = useCallback((item: RegisterCatalogItem) => {
        if (!item.inStock) return
        playPosItemTap()
        const qty = pendingQty || 1
        const defaults = defaultRequiredMods(item)
        const matchingInTargetPlate = [...cart].reverse().find(
            l =>
                l.guid === item.guid &&
                (l.plate || 1) === currentPlate &&
                (l.separatorGroup || 1) === currentSeparatorGroup &&
                sameMods(l.modifiers, defaults)
        )
        if (matchingInTargetPlate) {
            setCart(prev => prev.map(l => (l.id === matchingInTargetPlate.id ? { ...l, qty: l.qty + qty } : l)))
            setSelectedLineId(matchingInTargetPlate.id)
        } else {
            const id = newId()
            const newLine: RegisterCartLine = {
                id, guid: item.guid, name: item.name, unitPrice: item.price, qty,
                prepStation: item.prepStation, modifiers: defaults, family: item.family,
                plate: currentPlate, separatorGroup: currentSeparatorGroup,
            }
            setCart(prev => [...prev, newLine])
            setSelectedLineId(id)
            if (requiredStatusForLine(newLine).some(s => !s.satisfied)) {
                setModifierSheetOpen(true)
            }
        }
        setPendingQty(null)
    }, [cart, pendingQty, currentPlate, currentSeparatorGroup, defaultRequiredMods, setCart])

    const updateLine = useCallback((id: string, fn: (l: RegisterCartLine) => RegisterCartLine | null) => {
        setCart(prev => prev.flatMap(l => {
            if (l.id !== id) return [l]
            const next = fn(l)
            return next ? [next] : []
        }))
    }, [setCart])

    const [removalsOnlyMode, setRemovalsOnlyMode] = useState(false)
    const [specialReqOpen, setSpecialReqOpen] = useState(false)
    const [specialReqName, setSpecialReqName] = useState('')
    const [specialReqPrice, setSpecialReqPrice] = useState('')
    const [specialReqQty, setSpecialReqQty] = useState('1')
    const [specialReqPin, setSpecialReqPin] = useState('')
    const [specialReqBusy, setSpecialReqBusy] = useState(false)
    const [specialReqError, setSpecialReqError] = useState('')

    const ebtStoreEnabled = useMemo(() => isStoreEbtEnabled(storeNumber), [storeNumber])
    const ebtEligibility = useMemo(() => validateEbtEligibility(storeNumber, isOnline), [storeNumber, isOnline])
    const giftCardSplit = useMemo(() => computeDiscountableCartSplit(cart), [cart])
    const cartOnlyGiftCards = giftCardSplit.hasGiftCards && giftCardSplit.foodSubtotal <= 0
    const bulkPrepPolicy = useMemo(
        () =>
            evaluateBulkPrepTimePolicy(
                cart.map(l => ({ name: l.name, qty: l.qty })),
                diningOption === 'DRIVE-THRU' ? 'DRIVE_THRU' : diningOption === 'TO GO' ? 'PICKUP' : 'IN_STORE',
                { subtotalUsd: totals.rawSubtotal }
            ),
        [cart, diningOption, totals.rawSubtotal]
    )

    const handleConsolidateCart = () => {
        if (cart.length < 2) return
        setCart(prev => consolidateCartLines(prev))
        setFlash({ tone: 'ok', text: tr('items_consolidated_msg') })
    }

    const handleSubmitSpecialRequest = async () => {
        const cleanDesc = specialReqName.trim().slice(0, 60)
        const parsedPrice = Number(specialReqPrice)
        const parsedQty = Math.max(1, Math.min(50, Math.floor(Number(specialReqQty) || 1)))
        if (!cleanDesc) {
            setSpecialReqError(tr('special_req_name_err'))
            return
        }
        const evalRes = evaluateSpecialRequestPrice(parsedPrice, SPECIAL_REQUEST_PIN_THRESHOLD_USD, parsedQty)
        if (!evalRes.valid) {
            setSpecialReqError(tr('special_req_price_err'))
            return
        }
        let pinApproved = false
        if (evalRes.requiresManagerPin && !canOpenPriceWithoutPin) {
            const cleanPin = specialReqPin.trim()
            if (!/^\d{4,8}$/.test(cleanPin)) {
                setSpecialReqError(tr('special_req_pin_needed', { cap: `$${SPECIAL_REQUEST_PIN_THRESHOLD_USD.toFixed(2)}` }))
                return
            }
            setSpecialReqBusy(true)
            setSpecialReqError('')
            try {
                const token = typeof window !== 'undefined' ? window.localStorage.getItem('teg_token') : null
                const headers: Record<string, string> = { 'Content-Type': 'application/json' }
                if (token && token !== 'null' && token !== 'undefined') headers.Authorization = `Bearer ${token}`
                const res = await fetch('/api/gavilan-pos/manager-approval', {
                    method: 'POST',
                    credentials: 'include',
                    headers,
                    signal: AbortSignal.timeout(12_000),
                    body: JSON.stringify({
                        action: 'VERIFY',
                        pin: cleanPin,
                        approvalType: 'OPEN_PRICE',
                        storeNumber,
                        note: `Special Request: ${evalRes.qty}x ${cleanDesc} ($${evalRes.lineTotalUsd.toFixed(2)})`,
                    }),
                })
                const data = await res.json().catch(() => ({}))
                if (!res.ok || !data?.ok) {
                    setSpecialReqError(data?.error || tr('pin_invalid'))
                    return
                }
                pinApproved = true
            } catch (err: any) {
                setSpecialReqError(err?.message || tr('pin_invalid'))
                return
            } finally {
                setSpecialReqBusy(false)
            }
        }
        const newLine: RegisterCartLine = {
            id: newId(),
            guid: `special-req-${Date.now()}`,
            name: `PETICIÓN ESPECIAL: ${cleanDesc}`,
            unitPrice: evalRes.priceUsd,
            qty: evalRes.qty,
            prepStation: 'PARRILLA',
            modifiers: [
                { name: pinApproved ? `OPEN PRICE (PIN OK x${evalRes.qty})` : 'OPEN PRICE', price: 0, kind: 'NOTE', groupKey: 'special', isAlert: true },
            ],
            plate: currentPlate,
            separatorGroup: currentSeparatorGroup,
        }
        setCart(prev => [...prev, newLine])
        setSelectedLineId(newLine.id)
        setSpecialReqName('')
        setSpecialReqPrice('')
        setSpecialReqQty('1')
        setSpecialReqPin('')
        setSpecialReqError('')
        setSpecialReqOpen(false)
    }

    const changeQty = (id: string, delta: number) => {
        const target = cart.find(l => l.id === id)
        if (target && delta > 0 && target.guid.startsWith('special-req-') && !canOpenPriceWithoutPin) {
            const nextQty = target.qty + delta
            const evalNext = evaluateSpecialRequestPrice(target.unitPrice, SPECIAL_REQUEST_PIN_THRESHOLD_USD, nextQty)
            const approvedMatch = target.modifiers
                .map(m => m.name.match(/PIN OK x(\d+)/))
                .find(Boolean)
            const approvedMaxQty = approvedMatch ? Math.max(1, parseInt(approvedMatch[1], 10)) : 0
            if (evalNext.requiresManagerPin && nextQty > approvedMaxQty) {
                setFlash({
                    tone: 'error',
                    text: tr('special_req_pin_needed', { cap: `$${SPECIAL_REQUEST_PIN_THRESHOLD_USD.toFixed(2)}` }),
                })
                return
            }
        }
        if (target && delta < 0 && target.qty + delta <= 0) {
            onItemRemoved?.(target)
        }
        updateLine(id, l => (l.qty + delta <= 0 ? null : { ...l, qty: l.qty + delta }))
    }

    const removeModifierAtIndex = (lineId: string, modIdx: number) => {
        updateLine(lineId, l => ({
            ...l,
            modifiers: l.modifiers.filter((_, idx) => idx !== modIdx),
        }))
    }

    const removeSelected = () => {
        if (!selectedLine) return
        onItemRemoved?.(selectedLine)
        updateLine(selectedLine.id, () => null)
        setSelectedLineId(null)
    }

    const repeatSelected = () => {
        if (!selectedLine) return
        changeQty(selectedLine.id, 1)
    }

    /** 1-Tap Size Swap (Medium 22oz ⇄ Large 32oz) preserving qty, plate, and ice modifiers */
    const swapBeverageLineSize = useCallback((lineId: string) => {
        const line = cart.find(l => l.id === lineId)
        if (!line) return
        const counterpart = findCounterpartBeverageSize(line.name, bebidasItems)
        if (!counterpart || !counterpart.inStock) return
        updateLine(lineId, l => ({
            ...l,
            guid: counterpart.guid,
            name: counterpart.name,
            unitPrice: counterpart.price,
            family: 'bebidas',
        }))
    }, [cart, bebidasItems, updateLine])

    /** 1-Tap Regular ⇄ Pura Carne (Meat Only) swap preserving exact Toast GUID, price ($9.19⇄$11.19 / $11.69⇄$12.89), qty, plate & valid modifiers */
    const swapBurritoLineMeatOnly = useCallback((lineId: string) => {
        const line = cart.find(l => l.id === lineId)
        if (!line) return
        const counterpart = findCounterpartBurritoMeatOnly(line.name, burritoItems)
        if (!counterpart || !counterpart.inStock) return
        const becomingMeatOnly = isMeatOnlyBurrito(counterpart.name)
        updateLine(lineId, l => ({
            ...l,
            guid: counterpart.guid,
            name: counterpart.name,
            unitPrice: counterpart.price,
            family: counterpart.family,
            modifiers: becomingMeatOnly
                ? l.modifiers.filter(m => !/^(no|poco)s+(arroz|frijol|rice|beans)/i.test(normalizeText(m.name)))
                : l.modifiers,
        }))
    }, [cart, burritoItems, updateLine])

    const toggleChip = (opt: RegisterModifierOption) => {
        if (!selectedLine) return
        const isIce = (label: string) => /\b(ice|hielo)\b/i.test(label)
        const pre = activePreMod
        const resolvedLabel = pre ? applyPreModifierToLabel(pre, opt.label, isEs) : opt.label
        const resolvedAlert = pre ? pre !== 'CON' : opt.isAlert
        const resolvedPrice = pre === 'NO' ? 0 : opt.price

        updateLine(selectedLine.id, l => {
            const exists = l.modifiers.some(m => m.kind === opt.kind && m.groupKey === opt.groupKey && m.name === resolvedLabel)
            let mods = exists
                ? l.modifiers.filter(m => !(m.kind === opt.kind && m.groupKey === opt.groupKey && m.name === resolvedLabel))
                : [
                    ...l.modifiers,
                    {
                        name: resolvedLabel,
                        price: resolvedPrice,
                        guid: opt.toastGuid,
                        kind: opt.kind,
                        groupKey: opt.groupKey,
                        isAlert: resolvedAlert,
                        ...(pre ? { preModifier: pre } : {}),
                    },
                ]
            // "Half" is a single choice per line; ice level is a single choice per drink
            if (!exists && opt.groupKey === 'half') {
                mods = mods.filter(m => !(m.groupKey === 'half' && m.name !== resolvedLabel))
            }
            if (!exists && opt.family === 'bebidas' && isIce(resolvedLabel)) {
                mods = mods.filter(m => !(m.kind === 'CHIP' && isIce(m.name) && m.name !== resolvedLabel))
            }
            return { ...l, modifiers: mods }
        })
        if (pre) setActivePreMod(null)
    }

    const isRepeatablePaidChip = (opt: RegisterModifierOption) =>
        opt.family === 'catering' && Number(opt.price || 0) > 0 && /^extra\s+(2\s*lb|gallon)\b/i.test(opt.label)

    const stepRepeatableChip = (opt: RegisterModifierOption, delta: 1 | -1) => {
        if (!selectedLine) return
        updateLine(selectedLine.id, l => {
            const current = l.modifiers.find(m => m.kind === opt.kind && m.groupKey === opt.groupKey && m.name === opt.label)
            const others = l.modifiers.filter(m => !(m.kind === opt.kind && m.groupKey === opt.groupKey && m.name === opt.label))
            if (delta === 1) {
                const nextCount = Math.min(10, (current?.count || 0) + 1)
                if (current && (current.count || 1) >= 10) {
                    setFlash({ tone: 'error', text: tr('max_reached', { max: 10 }) })
                    return l
                }
                const nextMod: RegisterLineModifier = {
                    name: opt.label,
                    price: opt.price,
                    guid: opt.toastGuid,
                    kind: opt.kind,
                    groupKey: opt.groupKey,
                    isAlert: false,
                    count: nextCount,
                }
                return { ...l, modifiers: [...others, nextMod] }
            }
            if (!current) return l
            if ((current.count || 1) <= 1) return { ...l, modifiers: others }
            return { ...l, modifiers: [...others, { ...current, count: (current.count || 1) - 1 }] }
        })
        if (activePreMod) setActivePreMod(null)
    }

    const pickRequired = (ruleGroupKey: string, max: number, allowRepeat: boolean, opt: RegisterModifierOption, delta: 1 | -1) => {
        if (!selectedLine) return
        updateLine(selectedLine.id, l => {
            const inGroup = l.modifiers.filter(m => m.kind === 'REQUIRED' && m.groupKey === ruleGroupKey)
            const others = l.modifiers.filter(m => !(m.kind === 'REQUIRED' && m.groupKey === ruleGroupKey))
            const total = inGroup.reduce((s, m) => s + (m.count || 1), 0)
            const current = inGroup.find(m => m.name === opt.label)
            const fresh: RegisterLineModifier = { name: opt.label, price: opt.price, guid: opt.toastGuid, kind: 'REQUIRED', groupKey: ruleGroupKey, isAlert: opt.isAlert, count: 1 }
            let nextGroup = inGroup
            if (delta === 1) {
                if (max === 1 && !allowRepeat) {
                    nextGroup = [fresh]
                } else if (total >= max) {
                    setFlash({ tone: 'error', text: tr('max_reached', { max }) })
                    return l
                } else if (current) {
                    if (!allowRepeat) return l
                    nextGroup = inGroup.map(m => (m.name === opt.label ? { ...m, count: (m.count || 1) + 1 } : m))
                } else {
                    nextGroup = [...inGroup, fresh]
                }
            } else if (current) {
                nextGroup = (current.count || 1) > 1
                    ? inGroup.map(m => (m.name === opt.label ? { ...m, count: (m.count || 1) - 1 } : m))
                    : inGroup.filter(m => m.name !== opt.label)
            }
            return { ...l, modifiers: [...others, ...nextGroup] }
        })
    }

    const toggleToGoFlag = () => {
        if (!selectedLine || diningOption === 'DRIVE-THRU') return
        const label = diningOption === 'FOR HERE' ? tr('flag_to_go') : tr('flag_for_here')
        updateLine(selectedLine.id, l => {
            const has = l.modifiers.some(m => m.kind === 'ACTION' && m.groupKey === 'dining_flag')
            return {
                ...l,
                modifiers: has
                    ? l.modifiers.filter(m => !(m.kind === 'ACTION' && m.groupKey === 'dining_flag'))
                    : [...l.modifiers, { name: label, price: 0, kind: 'ACTION', groupKey: 'dining_flag', isAlert: true }],
            }
        })
    }

    const addFreeNote = () => {
        const text = noteText.trim().slice(0, 60)
        if (!selectedLine || !text) return
        updateLine(selectedLine.id, l => ({ ...l, modifiers: [...l.modifiers, { name: text, price: 0, kind: 'NOTE', groupKey: 'free' }] }))
        setNoteText('')
        setNoteOpen(false)
    }

    const separatePlate = () => {
        if (cart.length === 0) return
        const hasLinesInCurrent = cart.some(l => (l.plate || 1) === currentPlate)
        if (!hasLinesInCurrent) {
            setFlash({ tone: 'error', text: tr('plate_empty', { word: plateWord(diningOption, isEs), n: currentPlate }) })
            return
        }
        playPosKeyTap()
        setCurrentPlate(nextPlateNumber(cart))
        setCurrentSeparatorGroup(1)
        setSelectedLineId(null)
    }

    const separateSubGroup = () => {
        if (cart.length === 0) return
        const hasLinesInCurrentGroup = cart.some(
            l => (l.plate || 1) === currentPlate && (l.separatorGroup || 1) === currentSeparatorGroup
        )
        if (!hasLinesInCurrentGroup) {
            setFlash({ tone: 'error', text: tr('separator_empty') })
            return
        }
        playPosKeyTap()
        setCurrentSeparatorGroup(nextSeparatorGroupForPlate(cart, currentPlate))
        setSelectedLineId(null)
    }

    const clearTicket = () => {
        if (cart.length === 0) return
        if (typeof window !== 'undefined' && !window.confirm(tr('confirm_clear'))) return
        setCart([])
        onClearDiscount()
    }

    const triggerQuickTender = (method: QuickTenderMethod, cashReceived?: number) => {
        if (cart.length === 0 || chargeBusy) return
        if (method === 'EBT_FOOD' && giftCardSplit.hasGiftCards) {
            setFlash({ tone: 'error', text: tr('ebt_giftcard_blocked') })
            return
        }
        if (unmetRequired) {
            setFlash({ tone: 'error', text: tr('cannot_charge_required') })
            return
        }
        if (method === 'CASH') {
            const tendered = typeof cashReceived === 'number' && cashReceived >= totals.total ? cashReceived : totals.total
            const change = Math.max(0, Number((tendered - totals.total).toFixed(2)))
            setLastCashChangeBanner({ tendered, change })
        } else {
            setLastCashChangeBanner(null)
        }
        if (onQuickTender) {
            onQuickTender(method, cashReceived)
        } else {
            onCharge()
        }
    }

    // ------------------------------------------------------------------ rendering helpers
    const renderItemButton = (item: RegisterCatalogItem, compactLabel?: string, compactHeight?: boolean, hideSubtitle?: boolean) => {
        const cardLabels = formatRegisterCardLabels(item, isEs)
        const normName = normalizeText(item.name)
        const isOlla96 = item.family === 'bebidas' && /^olla\s+/.test(normName)
        const isHot16Cup = item.family === 'bebidas' && !isOlla96 && /^(champurrado|cafe de olla|coffee)$/.test(normName)
        const isMeatOnly = isMeatOnlyBurrito(item.name)
        return (
            <button
                key={item.guid}
                type="button"
                disabled={!item.inStock}
                onClick={() => addItem(item)}
                aria-label={`${item.name} ${money(item.price)}`}
                className={`relative overflow-hidden touch-manipulation ${compactHeight ? 'min-h-[60px] px-2.5 py-1.5' : 'min-h-[92px] px-3.5 py-3'} rounded-xl border-2 text-left flex flex-col justify-between ${compactHeight ? 'gap-0.5' : 'gap-2'} transition active:scale-[0.98] select-none ${
                    item.inStock
                        ? isOlla96
                            ? 'bg-purple-50/70 border-purple-400 hover:border-purple-600 shadow-xs cursor-pointer'
                            : 'bg-white border-slate-300 shadow-xs hover:border-slate-500 active:bg-slate-100 cursor-pointer'
                        : 'bg-slate-100 border-slate-300 opacity-60 cursor-not-allowed'
                }`}
            >
                {!item.inStock && (
                    <span
                        aria-hidden
                        className="pointer-events-none absolute inset-x-[-20%] top-1/2 -translate-y-1/2 -rotate-12 bg-red-600/95 text-white text-[10px] font-bold tracking-widest uppercase text-center py-0.5 z-10"
                    >
                        {tr('sold_out_badge')}
                    </span>
                )}

                <div className="flex items-start justify-between gap-1.5 w-full">
                    <span className={`${compactHeight ? 'text-[13px]' : 'text-[16px]'} font-bold tracking-tight leading-tight text-slate-900 line-clamp-2`}>
                        {compactLabel || cardLabels.primaryTitle}
                    </span>
                    {pendingQty && item.inStock && (
                        <span className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[11px] font-bold leading-none shrink-0">
                            ×{pendingQty}
                        </span>
                    )}
                </div>

                <div className="flex items-center justify-between gap-2 w-full">
                    {isOlla96 ? (
                        <span className="px-1.5 py-0.5 rounded bg-purple-700 text-white text-[10px] font-bold tracking-wide uppercase shrink-0">
                            {tr('olla_box_badge')}
                        </span>
                    ) : isHot16Cup ? (
                        <span className="text-[11px] font-semibold text-slate-500 uppercase shrink-0">
                            {tr('cup_16oz_badge')}
                        </span>
                    ) : hideSubtitle ? (
                        <span />
                    ) : isMeatOnly ? (
                        <span className="px-1.5 py-0.5 rounded bg-slate-900 text-white text-[10.5px] font-bold shrink-0">
                            {cardLabels.subtitle}
                        </span>
                    ) : (
                        <span className="text-[12px] font-medium text-slate-400 truncate">
                            {cardLabels.subtitle}
                        </span>
                    )}
                    <span className={`text-[14.5px] font-bold tabular-nums shrink-0 ${isOlla96 ? 'text-purple-900' : 'text-slate-700'}`}>
                        {money(item.price)}
                    </span>
                </div>
            </button>
        )
    }

    const proteinLabel = (p: string) => tr(`proteins.${p}`)

    const renderQuickMatrix = () => {
        const isPc = burritoMeatFilter === 'MEAT_ONLY'
        const compactColPrefix: Partial<Record<RegisterFamilyKey, string>> = {
            tacos: 'Taco',
            burritos: isPc ? 'Burrito PC' : 'Burrito',
            super_burritos: isPc ? 'Super PC' : 'Super',
            tortas: 'Torta',
            sopes: 'Sope',
            mulitas: 'Mulita',
            quesadillas: 'Quesa.',
        }
        return (
            <div className="space-y-2 overflow-auto">
                {/* High-contrast 1-tap Regular vs Pura Carne switcher for Burrito & Super columns inside Rápido */}
                <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-xl bg-white border-2 border-slate-300 shadow-2xs">
                    <span className="text-[12px] font-extrabold uppercase tracking-wide text-slate-700 pl-1">
                        {tr('families.burritos')} / {tr('families.super_burritos')}:
                    </span>
                    <div className="grid grid-cols-2 gap-1.5 min-w-[280px]">
                        <button
                            type="button"
                            aria-pressed={!isPc}
                            onClick={() => setBurritoMeatFilter('REGULAR')}
                            className={`min-h-[36px] px-3 rounded-lg border-2 text-[12.5px] font-extrabold transition cursor-pointer ${
                                !isPc
                                    ? 'bg-slate-900 border-slate-900 text-white shadow-2xs'
                                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                            }`}
                        >
                            {tr('burrito_filter_regular')}
                        </button>
                        <button
                            type="button"
                            aria-pressed={isPc}
                            onClick={() => setBurritoMeatFilter('MEAT_ONLY')}
                            className={`min-h-[36px] px-3 rounded-lg border-2 text-[12.5px] font-extrabold transition cursor-pointer ${
                                isPc
                                    ? 'bg-red-600 border-red-700 text-white shadow-2xs'
                                    : 'bg-red-50/70 border-red-400 text-red-700 hover:bg-red-100'
                            }`}
                        >
                            {tr('burrito_filter_meat_only')}
                        </button>
                    </div>
                </div>
                <table className="w-full border-separate" style={{ borderSpacing: 4 }}>
                    <thead>
                        <tr>
                            <th className="w-20" />
                            {MATRIX_COLUMNS.map(col => {
                                const isBurritoCol = col === 'burritos' || col === 'super_burritos'
                                const colPcActive = isBurritoCol && isPc
                                return (
                                    <th
                                        key={col}
                                        className={`text-[11px] font-bold uppercase tracking-wide rounded-lg py-1.5 px-1.5 ${
                                            colPcActive
                                                ? 'bg-red-600 text-white'
                                                : 'text-slate-600 bg-slate-100'
                                        }`}
                                    >
                                        {tr(`families.${col}`)}{colPcActive ? ` · ${tr('burrito_filter_meat_only')}` : ''}
                                    </th>
                                )
                            })}
                        </tr>
                    </thead>
                    <tbody>
                        {PROTEIN_ORDER.map(p => (
                            <tr key={p}>
                                <th className="text-left text-[11.5px] font-bold uppercase tracking-wide text-slate-700 pr-1">{proteinLabel(p)}</th>
                                {MATRIX_COLUMNS.map(col => {
                                    const isBurritoCol = col === 'burritos' || col === 'super_burritos'
                                    const wantMeatOnly = isBurritoCol && isPc
                                    const it = (itemsByFamily.get(col) || []).find(i => i.protein === p && !i.secondary && isMeatOnlyBurrito(i.name) === wantMeatOnly)
                                    const shortTitle = `${compactColPrefix[col] || tr(`families_singular.${col}`)} ${proteinLabel(p)}`
                                    return (
                                        <td key={col} className="align-top">
                                            {it ? renderItemButton(it, shortTitle, true, true) : <div className="min-h-[60px] rounded-xl border border-dashed border-slate-200" />}
                                        </td>
                                    )
                                })}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        )
    }

    const renderPairedFlavorCard = (pair: BeverageFlavorPair) => {
        if (pair.singleItem && !pair.mediumItem && !pair.largeItem) {
            return renderItemButton(pair.singleItem, isEs ? pair.displayEs : pair.displayEn)
        }
        return (
            <div
                key={pair.flavorKey}
                className="rounded-xl border-2 border-slate-300 bg-white shadow-xs p-3 flex flex-col justify-between gap-2.5"
            >
                <span className="text-[15px] font-bold text-slate-900 leading-tight truncate">
                    {isEs ? pair.displayEs : pair.displayEn}
                </span>

                <div className="grid grid-cols-2 gap-1.5">
                    {pair.mediumItem ? (
                        <button
                            type="button"
                            disabled={!pair.mediumItem.inStock}
                            onClick={() => addItem(pair.mediumItem!)}
                            title={`${pair.mediumItem.name} (${money(pair.mediumItem.price)})`}
                            className="min-h-[42px] rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 active:scale-[0.98] px-2 flex items-center justify-center transition cursor-pointer disabled:opacity-40"
                        >
                            <span className="text-[15px] font-bold text-slate-800 leading-none">M</span>
                        </button>
                    ) : (
                        <div className="min-h-[42px] rounded-lg border border-dashed border-slate-200" />
                    )}

                    {pair.largeItem ? (
                        <button
                            type="button"
                            disabled={!pair.largeItem.inStock}
                            onClick={() => addItem(pair.largeItem!)}
                            title={`${pair.largeItem.name} (${money(pair.largeItem.price)})`}
                            className="min-h-[42px] rounded-lg border border-slate-900 bg-slate-900 hover:bg-slate-800 active:scale-[0.98] px-2 flex items-center justify-center text-white transition cursor-pointer disabled:opacity-40"
                        >
                            <span className="text-[15px] font-bold text-white leading-none">L</span>
                        </button>
                    ) : (
                        <div className="min-h-[42px] rounded-lg border border-dashed border-slate-200" />
                    )}
                </div>
            </div>
        )
    }

    const renderBeveragesStation = () => {
        const { aguasFrescas, sodasFountain, hotAndBottled } = groupedBeverages
        const filterOpts: { key: BeverageViewFilter; label: string; activeCls: string }[] = [
            { key: 'PAIRED', label: tr('bev_filter_paired'), activeCls: 'bg-slate-900 border-slate-900 text-white font-bold' },
            { key: 'LARGE_ONLY', label: tr('bev_filter_large'), activeCls: 'bg-slate-900 border-slate-900 text-white font-bold' },
            { key: 'MEDIUM_ONLY', label: tr('bev_filter_medium'), activeCls: 'bg-slate-900 border-slate-900 text-white font-bold' },
            { key: 'HOT_ONLY', label: tr('bev_filter_hot'), activeCls: 'bg-slate-900 border-slate-900 text-white font-bold' },
        ]

        const pickSingleSize = (pairs: BeverageFlavorPair[], size: 'LARGE' | 'MEDIUM') =>
            pairs
                .map(p => ({ pair: p, item: size === 'LARGE' ? p.largeItem : p.mediumItem }))
                .filter((x): x is { pair: BeverageFlavorPair; item: RegisterCatalogItem } => Boolean(x.item))

        return (
            <div className="space-y-3.5">
                {/* Drive-Thru Instant Size & Subcategory Filter Bar */}
                <div className="flex flex-wrap items-center gap-1.5 bg-white p-1.5 rounded-xl border border-slate-200 shadow-2xs">
                    {filterOpts.map(f => {
                        const active = beverageViewFilter === f.key
                        return (
                            <button
                                key={f.key}
                                type="button"
                                aria-pressed={active}
                                onClick={() => setBeverageViewFilter(f.key)}
                                className={`flex-1 min-w-[140px] min-h-[40px] px-3 rounded-lg border text-[12.5px] transition cursor-pointer ${
                                    active ? `${f.activeCls} shadow-2xs` : 'bg-slate-50 border-slate-200 text-slate-600 font-medium hover:bg-slate-100'
                                }`}
                            >
                                {f.label}
                            </button>
                        )
                    })}
                </div>

                {/* SECTION 1: AGUAS FRESCAS CASERAS (Horchata -> Jamaica -> Piña -> Tamarindo) */}
                {beverageViewFilter !== 'HOT_ONLY' && aguasFrescas.length > 0 && (
                    <div className="space-y-2">
                        <div className="flex items-center justify-between px-1">
                            <span className="text-[12px] font-semibold uppercase tracking-wide text-slate-600 flex items-center gap-1.5">
                                <span className="h-2 w-2 rounded-full bg-rose-500" />
                                {tr('bev_sec_aguas')}
                            </span>
                            <span className="text-[11.5px] font-normal text-slate-500 tabular-nums">
                                {beverageViewFilter === 'PAIRED'
                                    ? (() => {
                                        const sampleM = aguasFrescas.find(p => p.mediumItem)?.mediumItem?.price ?? sodasFountain.find(p => p.mediumItem)?.mediumItem?.price
                                        const sampleL = aguasFrescas.find(p => p.largeItem)?.largeItem?.price ?? sodasFountain.find(p => p.largeItem)?.largeItem?.price
                                        return sampleM && sampleL ? `M ${money(sampleM)}  ·  L ${money(sampleL)}` : ''
                                    })()
                                    : ''}
                            </span>
                        </div>
                        {beverageViewFilter === 'PAIRED' ? (
                            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                                {aguasFrescas.map(pair => renderPairedFlavorCard(pair))}
                            </div>
                        ) : (
                            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                                {pickSingleSize(aguasFrescas, beverageViewFilter === 'LARGE_ONLY' ? 'LARGE' : 'MEDIUM').map(({ pair, item }) =>
                                    renderItemButton(
                                        item,
                                        isEs ? pair.displayEs : pair.displayEn
                                    )
                                )}
                            </div>
                        )}
                    </div>
                )}

                {/* SECTION 2: SODAS Y DISPENSADOR COCA-COLA (Coke -> Sprite -> Fanta Naranja -> Fanta Fresa -> Limonada -> Iced Tea -> Diet -> Zero) */}
                {beverageViewFilter !== 'HOT_ONLY' && sodasFountain.length > 0 && (
                    <div className="space-y-2 pt-1.5 border-t border-slate-200/80">
                        <div className="flex items-center justify-between px-1">
                            <span className="text-[12px] font-semibold uppercase tracking-wide text-slate-600 flex items-center gap-1.5">
                                <span className="h-2 w-2 rounded-full bg-red-500" />
                                {tr('bev_sec_sodas')}
                            </span>
                        </div>
                        {beverageViewFilter === 'PAIRED' ? (
                            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                                {sodasFountain.map(pair => renderPairedFlavorCard(pair))}
                            </div>
                        ) : (
                            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                                {pickSingleSize(sodasFountain, beverageViewFilter === 'LARGE_ONLY' ? 'LARGE' : 'MEDIUM').map(({ pair, item }) =>
                                    renderItemButton(
                                        item,
                                        isEs ? pair.displayEs : pair.displayEn
                                    )
                                )}
                            </div>
                        )}
                    </div>
                )}

                {/* SECTION 3: CALIENTES, AGUA EMBOTELLADA Y OLLAS */}
                {(beverageViewFilter === 'PAIRED' || beverageViewFilter === 'HOT_ONLY') && hotAndBottled.length > 0 && (
                    <div className="space-y-2 pt-1.5 border-t border-slate-200/80">
                        <div className="flex items-center justify-between px-1">
                            <span className="text-[12px] font-semibold uppercase tracking-wide text-slate-600 flex items-center gap-1.5">
                                <span className="h-2 w-2 rounded-full bg-amber-600" />
                                {tr('bev_sec_hot')}
                            </span>
                        </div>
                        <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
                            {hotAndBottled.map(pair =>
                                pair.singleItem ? renderItemButton(pair.singleItem, isEs ? pair.displayEs : pair.displayEn, false) : null
                            )}
                        </div>
                    </div>
                )}
            </div>
        )
    }

    const renderFamilyGrid = (family: RegisterFamilyKey) => {
        if (family === 'bebidas') {
            return renderBeveragesStation()
        }
        const list = itemsByFamily.get(family) || []
        const primary = list.filter(i => !i.secondary)
        const secondary = list.filter(i => i.secondary)

        const isBurritoFamily = family === 'burritos' || family === 'super_burritos'
        const regularBurritos = isBurritoFamily ? primary.filter(i => !isMeatOnlyBurrito(i.name)) : []
        const meatOnlyBurritos = isBurritoFamily ? primary.filter(i => isMeatOnlyBurrito(i.name)) : []
        const regSamplePrice = regularBurritos.find(i => i.protein)?.price
        const meatOnlySamplePrice = meatOnlyBurritos.find(i => i.protein)?.price
        const meatOnlyDelta =
            regSamplePrice !== undefined && meatOnlySamplePrice !== undefined && meatOnlySamplePrice > regSamplePrice
                ? `+${money(meatOnlySamplePrice - regSamplePrice)}`
                : ''

        const isDesayunos = family === 'desayunos'
        const desHuevos = isDesayunos ? primary.filter(i => /^huevos\b/i.test(normalizeText(i.name))) : []
        const desBurritos = isDesayunos ? primary.filter(i => /^burrito\b/i.test(normalizeText(i.name))) : []
        const desTortas = isDesayunos ? primary.filter(i => /^torta\b/i.test(normalizeText(i.name))) : []
        const desOther = isDesayunos
            ? primary.filter(i => !/^(huevos|burrito|torta)\b/i.test(normalizeText(i.name)))
            : []

        return (
            <div className="space-y-4">
                {isBurritoFamily && meatOnlyBurritos.length > 0 ? (
                    <div className="space-y-3">
                        {/* High-Contrast Full-Width 2-Button Switcher inside Burritos & Super Burritos (impossible to miss on POS tablet) */}
                        <div className="grid grid-cols-2 gap-2.5">
                            <button
                                type="button"
                                aria-pressed={burritoMeatFilter === 'REGULAR'}
                                onClick={() => setBurritoMeatFilter('REGULAR')}
                                className={`min-h-[54px] px-4 py-2 rounded-xl border-2 text-[15px] font-extrabold transition cursor-pointer flex items-center justify-between gap-2 shadow-2xs ${
                                    burritoMeatFilter === 'REGULAR'
                                        ? 'bg-slate-900 border-slate-900 text-white shadow-sm'
                                        : 'bg-white border-slate-300 text-slate-800 hover:border-slate-500 hover:bg-slate-50'
                                }`}
                            >
                                <span className="uppercase tracking-wide">{tr('burrito_filter_regular')}</span>
                                {regSamplePrice !== undefined && (
                                    <span className={`px-2.5 py-0.5 rounded-lg text-[13px] font-extrabold tabular-nums ${
                                        burritoMeatFilter === 'REGULAR'
                                            ? 'bg-white/15 text-white'
                                            : 'bg-slate-100 text-slate-800'
                                    }`}>
                                        {money(regSamplePrice)}
                                    </span>
                                )}
                            </button>
                            <button
                                type="button"
                                aria-pressed={burritoMeatFilter === 'MEAT_ONLY'}
                                onClick={() => setBurritoMeatFilter('MEAT_ONLY')}
                                className={`min-h-[54px] px-4 py-2 rounded-xl border-2 text-[15px] font-extrabold transition cursor-pointer flex items-center justify-between gap-2 shadow-2xs ${
                                    burritoMeatFilter === 'MEAT_ONLY'
                                        ? 'bg-red-600 border-red-700 text-white shadow-sm'
                                        : 'bg-red-50 border-red-500 text-red-800 hover:bg-red-100'
                                }`}
                            >
                                <span className="uppercase tracking-wide">{tr('burrito_filter_meat_only')}</span>
                                {meatOnlySamplePrice !== undefined && (
                                    <span className={`px-2.5 py-0.5 rounded-lg text-[13px] font-extrabold tabular-nums ${
                                        burritoMeatFilter === 'MEAT_ONLY'
                                            ? 'bg-white/20 text-white'
                                            : 'bg-red-600 text-white'
                                    }`}>
                                        {money(meatOnlySamplePrice)}{meatOnlyDelta ? ` (${meatOnlyDelta})` : ''}
                                    </span>
                                )}
                            </button>
                        </div>

                        <div className="grid grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-3">
                            {(burritoMeatFilter === 'MEAT_ONLY' ? meatOnlyBurritos : regularBurritos).map(it => renderItemButton(it))}
                        </div>
                    </div>
                ) : isDesayunos ? (
                    <div className="space-y-3.5">
                        {[
                            { key: 'huevos', label: tr('desayuno_sec_huevos'), items: desHuevos },
                            { key: 'burritos', label: tr('desayuno_sec_burritos'), items: desBurritos },
                            { key: 'tortas', label: tr('desayuno_sec_tortas'), items: desTortas },
                            ...(desOther.length > 0 ? [{ key: 'other', label: tr('families.desayunos'), items: desOther }] : []),
                        ].filter(sec => sec.items.length > 0).map((sec, idx) => (
                            <div key={sec.key} className={`space-y-2 ${idx > 0 ? 'pt-2 border-t border-slate-300' : ''}`}>
                                <span className="px-1 text-[11.5px] font-bold uppercase tracking-wide text-slate-600 block">
                                    {sec.label}
                                </span>
                                <div className="grid grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-3">
                                    {sec.items.map(it => renderItemButton(it))}
                                </div>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="grid grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-3">
                        {primary.map(it => renderItemButton(it))}
                    </div>
                )}
                {secondary.length > 0 && (
                    <div>
                        <button type="button" onClick={() => setShowMore(s => !s)} className="min-h-[40px] px-3.5 rounded-xl border-2 border-slate-300 bg-white shadow-2xs text-[12.5px] font-semibold text-slate-700 hover:border-slate-500 hover:bg-slate-50 cursor-pointer">
                            {showMore ? tr('less') : tr('more', { count: secondary.length })}
                        </button>
                        {showMore && <div className="mt-3 grid grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-3">{secondary.map(it => renderItemButton(it))}</div>}
                    </div>
                )}
                {list.length === 0 && catalogState !== 'loading' && <p className="text-sm text-slate-500">{tr('empty_family')}</p>}
            </div>
        )
    }

    const renderModifierPanel = () => {
        if (!selectedLine) {
            return <p className="text-[13.5px] font-normal text-slate-500 py-1.5">{tr('select_line_hint')}</p>
        }
        const fam = selectedLine.family
        const rawFamMods = fam ? (modsByFamily.get(fam) || []) : []
        const famMods = filterModifiersForItem(rawFamMods, selectedLine.name, fam)
        const statuses = requiredStatusForLine(selectedLine)
        const chips = famMods.filter(m => m.kind === 'CHIP' && m.groupKey === 'chips')
        const noChips = chips.filter(m => classifyModifierBucket(m) === 'NO')
        const extraChips = chips.filter(m => classifyModifierBucket(m) === 'EXTRA')
        const prepChips = chips.filter(m => classifyModifierBucket(m) === 'PREP')
        const half = famMods.filter(m => m.kind === 'CHIP' && m.groupKey === 'half')
        const notes = famMods.filter(m => m.kind === 'NOTE')
        const hasOptionalMods = chips.length > 0 || half.length > 0 || notes.length > 0
        const isOn = (m: RegisterModifierOption) => selectedLine.modifiers.some(x =>
            x.kind === m.kind && x.groupKey === m.groupKey && (
                x.name === m.label ||
                (m.toastGuid && x.guid === m.toastGuid)
            )
        )

        const bucketChipCls = (bucket: 'NO' | 'EXTRA' | 'PREP' | 'HALF' | 'NOTE', on: boolean) => {
            const base = `min-h-[42px] px-3.5 rounded-xl border text-[13px] ${on ? 'font-bold' : 'font-medium'} transition active:scale-[0.98] select-none cursor-pointer`
            if (bucket === 'NO') {
                return `${base} ${on ? 'bg-red-600 border-red-700 text-white' : 'bg-white border-red-200 text-red-800 hover:bg-red-50'}`
            }
            return `${base} ${on ? 'bg-slate-900 border-slate-900 text-white' : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-50'}`
        }

        const beverageCounterpart = findCounterpartBeverageSize(selectedLine.name, bebidasItems)
        const selectedBevMeta = classifyBeverageItem(selectedLine.name)
        const burritoCounterpart = findCounterpartBurritoMeatOnly(selectedLine.name, burritoItems)
        const selectedIsMeatOnly = isMeatOnlyBurrito(selectedLine.name)

        const preModIdleCls = (code: PreModifierCode) => {
            if (code === 'NO') return 'bg-red-50 border-red-300 text-red-800 hover:bg-red-100'
            if (code === 'EXTRA') return 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100'
            if (code === 'SEPARADO') return 'bg-blue-50 border-blue-300 text-blue-800 hover:bg-blue-100'
            return 'bg-white border-slate-300 text-slate-800 hover:bg-slate-100'
        }

        return (
            <div className="space-y-3">
                <div className="flex items-center justify-between gap-2 border-b border-slate-200 pb-2">
                    <div className="flex items-center gap-2 min-w-0">
                        <span className="px-2.5 py-0.5 rounded-md bg-red-600 text-white text-[13px] font-bold tabular-nums">
                            {selectedLine.qty}×
                        </span>
                        <div className="min-w-0">
                            <p className="text-[16px] font-bold text-slate-900 truncate">{selectedLine.name}</p>
                            <p className="text-[11.5px] font-medium text-slate-500 tabular-nums">{money(lineUnitPrice(selectedLine))} {tr('each_short')} · {tr('mod_sheet_title')}</p>
                        </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        {burritoCounterpart && burritoCounterpart.inStock && (
                            <button
                                type="button"
                                onClick={() => swapBurritoLineMeatOnly(selectedLine.id)}
                                className="min-h-[40px] px-3.5 rounded-xl border border-slate-900 bg-slate-900 hover:bg-slate-800 text-white text-[12.5px] font-bold transition active:scale-[0.98] cursor-pointer"
                            >
                                {!selectedIsMeatOnly
                                    ? tr('swap_to_meat_only', { price: money(burritoCounterpart.price) })
                                    : tr('swap_to_regular_burrito', { price: money(burritoCounterpart.price) })}
                            </button>
                        )}
                        {beverageCounterpart && beverageCounterpart.inStock && (
                            <button
                                type="button"
                                onClick={() => swapBeverageLineSize(selectedLine.id)}
                                className="min-h-[40px] px-3.5 rounded-xl border border-slate-300 bg-slate-100 hover:bg-slate-200 text-slate-900 text-[12.5px] font-bold transition active:scale-[0.98] cursor-pointer"
                            >
                                {selectedBevMeta.size === 'MEDIUM'
                                    ? tr('bev_swap_to_large', { price: money(beverageCounterpart.price) })
                                    : tr('bev_swap_to_medium', { price: money(beverageCounterpart.price) })}
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => setModifierSheetOpen(false)}
                            aria-label={tr('mod_sheet_done')}
                            className="h-10 w-10 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center cursor-pointer"
                        >
                            <X size={18} />
                        </button>
                    </div>
                </div>

                {/* Toast-Parity Pre-Modifiers Ribbon — only shown when optional CHIP/NOTE modifiers exist */}
                {hasOptionalMods && (
                <div className="flex flex-wrap items-center gap-1.5 p-2 rounded-xl bg-slate-50 border border-slate-200">
                    <span className="px-1.5 text-[11px] font-bold uppercase tracking-wide text-slate-600">
                        {tr('pre_mod_label')}
                    </span>
                    {PRE_MODIFIER_OPTIONS.map(pm => {
                        const selected = activePreMod === pm.code
                        return (
                            <button
                                key={pm.code}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => setActivePreMod(selected ? null : pm.code)}
                                className={`min-h-[38px] px-3 rounded-lg border text-[12px] font-bold transition cursor-pointer ${
                                    selected
                                        ? 'bg-red-600 border-red-700 text-white shadow-xs'
                                        : preModIdleCls(pm.code)
                                }`}
                            >
                                {isEs ? pm.labelEs : pm.labelEn}
                            </button>
                        )
                    })}
                    {activePreMod && (
                        <span className="ml-auto text-[11.5px] font-bold text-red-700">
                            {tr('pre_mod_active_hint', {
                                prefix: (() => {
                                    const found = PRE_MODIFIER_OPTIONS.find(p => p.code === activePreMod)
                                    return found ? (isEs ? found.prefixEs : found.prefixEn) : activePreMod
                                })(),
                            })}
                        </span>
                    )}
                </div>
                )}

                {/* Required modifier groups */}
                {statuses.map(st => {
                    const opts = famMods.filter(m => m.kind === 'REQUIRED' && m.groupKey === st.rule.optionGroup)
                    return (
                        <div key={st.rule.groupKey} className={`rounded-xl border p-2.5 ${st.satisfied ? 'border-emerald-300 bg-emerald-50/50' : 'border-amber-400 bg-amber-50'}`}>
                            <div className="flex items-center gap-1.5 mb-1.5">
                                {st.satisfied ? <CheckCircle2 size={15} className="text-emerald-600" /> : <AlertTriangle size={15} className="text-amber-600" />}
                                <span className="text-[12px] font-semibold uppercase tracking-wide text-slate-800">
                                    {tr(`required.${st.rule.labelKey}`)} · {tr('required_count', { picked: st.picked, min: st.rule.min, max: st.rule.max })}
                                </span>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                                {opts.map(o => {
                                    const picked = selectedLine.modifiers.find(m => m.kind === 'REQUIRED' && m.groupKey === st.rule.groupKey && m.name === o.label)
                                    return (
                                        <span key={o.id} className="inline-flex items-stretch">
                                            <button type="button" aria-pressed={Boolean(picked)} onClick={() => pickRequired(st.rule.groupKey, st.rule.max, st.rule.allowRepeat, o, 1)}
                                                className={bucketChipCls(o.isAlert ? 'NO' : 'PREP', Boolean(picked))}>
                                                {o.label}{picked && (picked.count || 1) > 1 ? ` ×${picked.count}` : ''}{o.price > 0 ? ` +${money(o.price)}` : ''}
                                            </button>
                                            {picked && st.rule.allowRepeat && (
                                                <button type="button" aria-label={tr('remove_one')} onClick={() => pickRequired(st.rule.groupKey, st.rule.max, st.rule.allowRepeat, o, -1)} className="ml-1 min-h-[44px] w-10 rounded-xl border border-slate-300 bg-white flex items-center justify-center">
                                                    <Minus size={15} />
                                                </button>
                                            )}
                                        </span>
                                    )
                                })}
                            </div>
                        </div>
                    )
                })}

                {/* Semantic Row 1: SIN / QUITAR (Red Coral) */}
                {noChips.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-2 py-1 rounded-lg bg-red-100 text-red-900 text-[11px] font-semibold uppercase tracking-wider">
                            {tr('mod_group_no')}
                        </span>
                        {noChips.map(m => (
                            <button key={m.id} type="button" aria-pressed={isOn(m)} onClick={() => toggleChip(m)} className={bucketChipCls('NO', isOn(m))}>
                                {m.label}
                            </button>
                        ))}
                    </div>
                )}

                {/* Semantic Row 2: EXTRAS CON CARGO (Emerald Green) */}
                {extraChips.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-2 py-1 rounded-lg bg-emerald-100 text-emerald-950 text-[11px] font-semibold uppercase tracking-wider">
                            {tr('mod_group_extra')}
                        </span>
                        {extraChips.map(m => {
                            const repeatable = isRepeatablePaidChip(m)
                            const pickedExtra = repeatable
                                ? selectedLine.modifiers.find(x => x.kind === m.kind && x.groupKey === m.groupKey && x.name === m.label)
                                : undefined
                            if (repeatable) {
                                const cnt = pickedExtra?.count || 0
                                return (
                                    <span key={m.id} className="inline-flex items-stretch">
                                        <button
                                            type="button"
                                            aria-pressed={Boolean(pickedExtra)}
                                            onClick={() => stepRepeatableChip(m, 1)}
                                            className={bucketChipCls('EXTRA', Boolean(pickedExtra))}
                                        >
                                            {m.label}{cnt > 1 ? ` ×${cnt}` : ''} <span className="underline decoration-dotted">+{money(m.price * Math.max(1, cnt))}</span>
                                        </button>
                                        {pickedExtra && (
                                            <button
                                                type="button"
                                                aria-label={tr('remove_one')}
                                                onClick={() => stepRepeatableChip(m, -1)}
                                                className="ml-1 min-h-[42px] w-10 rounded-xl border border-slate-300 bg-white flex items-center justify-center cursor-pointer"
                                            >
                                                <Minus size={15} />
                                            </button>
                                        )}
                                    </span>
                                )
                            }
                            return (
                                <button key={m.id} type="button" aria-pressed={isOn(m)} onClick={() => toggleChip(m)} className={bucketChipCls('EXTRA', isOn(m))}>
                                    {m.label} <span className="underline decoration-dotted">+{money(m.price)}</span>
                                </button>
                            )
                        })}
                    </div>
                )}

                {/* Semantic Row 3: PREPARACIÓN, TORTILLA Y SALSA (Slate/Blue) */}
                {prepChips.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-2 py-1 rounded-lg bg-slate-200 text-slate-800 text-[11px] font-semibold uppercase tracking-wider">
                            {tr('mod_group_prep')}
                        </span>
                        {prepChips.map(m => (
                            <button key={m.id} type="button" aria-pressed={isOn(m)} onClick={() => toggleChip(m)} className={bucketChipCls('PREP', isOn(m))}>
                                {m.label}
                            </button>
                        ))}
                    </div>
                )}

                {/* Semantic Row 4: MITAD Y MITAD (Purple) */}
                {half.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-2 py-1 rounded-lg bg-purple-100 text-purple-950 text-[11px] font-semibold uppercase tracking-wider">
                            {tr('half_label')}
                        </span>
                        {half.map(m => (
                            <button key={m.id} type="button" aria-pressed={isOn(m)} onClick={() => toggleChip(m)} className={bucketChipCls('HALF', isOn(m))}>
                                ½ {m.label.replace(/^half\s+/i, '')}
                            </button>
                        ))}
                    </div>
                )}

                {/* Semantic Row 5: NOTAS FRECUENTES (Indigo Dashed) */}
                {notes.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-2 py-1 rounded-lg bg-indigo-100 text-indigo-950 text-[11px] font-semibold uppercase tracking-wider">
                            {tr('notes_label')}
                        </span>
                        {notes.map(m => (
                            <button key={m.id} type="button" aria-pressed={isOn(m)} onClick={() => toggleChip(m)} className={bucketChipCls('NOTE', isOn(m))}>
                                {m.label}
                            </button>
                        ))}
                    </div>
                )}
            </div>
        )
    }

    // ------------------------------------------------------------------ layout
    const wrapperCls = fullscreen
        ? 'fixed inset-0 z-[60] bg-slate-100 flex flex-col overflow-hidden'
        : embeddedInTerminal
            ? 'bg-slate-100 flex-1 min-h-0 flex flex-col overflow-hidden'
            : 'bg-slate-100 rounded-2xl border border-slate-200 flex flex-col h-[calc(100vh-116px)] max-h-[calc(100vh-116px)] overflow-hidden'
    const flagLabel = diningOption === 'FOR HERE' ? tr('flag_to_go') : tr('flag_for_here')
    const pWord = plateWord(diningOption, isEs)

    return (
        <div className={wrapperCls}>
            {flash && (
                <div className={`mx-3 mt-1.5 px-3 py-1.5 rounded-xl text-[13px] font-medium ${flash.tone === 'ok' ? 'bg-emerald-50 text-emerald-900 border border-emerald-200' : 'bg-rose-50 text-rose-900 border border-rose-200'}`} role="status">
                    {flash.text}
                </div>
            )}

            {lastCashChangeBanner && (
                <div className="mx-3 mt-1.5 px-4 py-2 rounded-xl bg-emerald-600 text-white text-[14.5px] font-semibold flex items-center justify-between shadow-sm" role="status">
                    <span>{tr('change_due_banner', { tendered: money(lastCashChangeBanner.tendered), change: money(lastCashChangeBanner.change) })}</span>
                    <button type="button" onClick={() => setLastCashChangeBanner(null)} className="h-7 w-7 rounded-lg bg-emerald-700 flex items-center justify-center cursor-pointer">
                        <X size={15} />
                    </button>
                </div>
            )}

            {/* ===== BODY (Toast Quick Order ON STEROIDS: 30% Check Ticket | 17% Color-Coded Category Rail | 53% Flat Item Tiles + Slide-Over Modifier Sheet) ===== */}
            <div className="flex-1 min-h-0 grid grid-cols-[minmax(328px,30%)_minmax(188px,17%)_1fr] gap-0">
                {/* ---- COLUMN 1 (~30%): TOAST CHECK TICKET PANEL ---- */}
                <section className="min-h-0 flex flex-col bg-white border-r-2 border-slate-300" aria-label={tr('ticket')}>
                    {/* Clean Toast Receipt Header (#Order, Dining Option Pills, Guest/Car Input) */}
                    <div className="px-2.5 py-2 bg-white border-b border-slate-200 space-y-1.5 shrink-0">
                        <div className="flex items-center justify-between gap-1.5">
                            <div className="flex items-center gap-1.5 min-w-0">
                                <span className="px-2.5 py-1 rounded-lg bg-red-600 text-white text-[13px] font-extrabold tabular-nums shrink-0">
                                    #{orderNumber}
                                </span>
                                {isRush && (
                                    <span className="px-1.5 py-0.5 rounded bg-red-100 border border-red-300 text-red-800 text-[10px] font-bold inline-flex items-center gap-0.5 shrink-0">
                                        <Flame size={10} /> {tr('rush_active_badge')}
                                    </span>
                                )}
                                {cart.length > 0 && (
                                    <span className="text-[11px] font-semibold text-slate-600 truncate">
                                        {tr('items_count_summary', { items: totalItemUnits, plates: Math.max(1, plateCount), plateWord: pWord })}
                                    </span>
                                )}
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                                {cart.length > 0 && (
                                    <>
                                        <button
                                            type="button"
                                            onClick={() => setRemovalsOnlyMode(v => !v)}
                                            title={tr('removals_only_tooltip')}
                                            className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold inline-flex items-center gap-0.5 cursor-pointer ${
                                                removalsOnlyMode
                                                    ? 'bg-red-600 text-white border-red-600'
                                                    : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                                            }`}
                                        >
                                            <Filter size={10} /> {tr('removals_only_short')}
                                        </button>
                                        {cart.length > 1 && (
                                            <button
                                                type="button"
                                                onClick={handleConsolidateCart}
                                                title={tr('consolidate_items_tooltip')}
                                                className="px-1.5 py-0.5 rounded border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-[10px] font-semibold inline-flex items-center gap-0.5 cursor-pointer"
                                            >
                                                <Layers size={10} />
                                            </button>
                                        )}
                                    </>
                                )}
                                <span className="px-2 py-0.5 rounded bg-slate-100 border border-slate-300 text-slate-800 text-[10.5px] font-bold">
                                    {pWord} #{currentPlate}
                                </span>
                            </div>
                        </div>

                        {/* Dining Option Segmented Pills (To Go / For Here / Drive-Thru) */}
                        <div className="grid grid-cols-3 gap-1">
                            {(['TO GO', 'FOR HERE', 'DRIVE-THRU'] as DiningMode[]).map(mode => (
                                <button
                                    key={mode}
                                    type="button"
                                    aria-pressed={diningOption === mode}
                                    onClick={() => setDiningOption(mode)}
                                    className={`min-h-[34px] px-1.5 rounded-lg border text-[11.5px] flex items-center justify-center gap-1 cursor-pointer transition ${
                                        diningOption === mode
                                            ? 'bg-red-600 border-red-700 text-white font-bold shadow-2xs'
                                            : 'bg-slate-50 border-slate-200 text-slate-700 font-semibold hover:bg-slate-100'
                                    }`}
                                >
                                    {mode === 'FOR HERE' ? <UtensilsCrossed size={13} /> : mode === 'TO GO' ? <ShoppingBag size={13} /> : <Car size={13} />}
                                    <span className="truncate">{tr(`mode_${mode === 'FOR HERE' ? 'for_here' : mode === 'TO GO' ? 'to_go' : 'drive_thru'}`)}</span>
                                </button>
                            ))}
                        </div>

                        {/* Guest / Car Input + Optional Drive-Thru Vehicle Tags */}
                        <div className="flex items-center gap-1.5">
                            <input
                                value={customerName}
                                onChange={e => setCustomerName(e.target.value.slice(0, 40))}
                                placeholder={diningOption === 'DRIVE-THRU' ? tr('car_or_name_placeholder') : tr('name_placeholder')}
                                className="flex-1 min-h-[36px] px-2.5 rounded-lg border border-slate-300 text-[12.5px] font-medium text-slate-900 placeholder:text-slate-400 bg-white focus:border-red-500 outline-none"
                                aria-label={tr('name_placeholder')}
                            />
                            {cart.length > 0 && (
                                <button
                                    type="button"
                                    onClick={clearTicket}
                                    className="min-h-[36px] px-2.5 rounded-lg border border-slate-300 bg-white hover:bg-rose-50 hover:text-rose-700 hover:border-rose-300 text-[11.5px] font-semibold text-slate-600 cursor-pointer shrink-0"
                                >
                                    {tr('clear')}
                                </button>
                            )}
                        </div>

                        {diningOption === 'DRIVE-THRU' && (
                            <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                {VEHICLE_COLORS.map(c => (
                                    <button key={c} type="button" aria-pressed={vehicleColor === c} onClick={() => setVehicleColor(vehicleColor === c ? '' : c)}
                                        className={`min-h-[26px] px-2 rounded-md border text-[10.5px] font-semibold cursor-pointer ${vehicleColor === c ? 'bg-red-600 text-white border-red-600' : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'}`}>
                                        {tr(`vehicle_colors.${c}`)}
                                    </button>
                                ))}
                                {VEHICLE_TYPES.map(v => (
                                    <button key={v} type="button" aria-pressed={vehicleType === v} onClick={() => setVehicleType(vehicleType === v ? '' : v)}
                                        className={`min-h-[26px] px-2 rounded-md border text-[10.5px] font-semibold cursor-pointer ${vehicleType === v ? 'bg-red-600 text-white border-red-600' : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'}`}>
                                        {tr(`vehicle_types.${v}`)}
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>

                    <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
                        {cart.length === 0 && <p className="py-10 text-center text-[14px] font-normal text-slate-400">{tr('empty_ticket')}</p>}
                        {plateGroups.map(group => {
                            const isTargetPlate = group.plate === currentPlate
                            const sepGroups = groupLinesBySeparator(group.lines)
                            const groupUnits = group.lines.reduce((s, l) => s + l.qty, 0)
                            return (
                                <div
                                    key={group.plate}
                                    className={`space-y-1.5 ${
                                        (plateCount > 1 || currentPlate > 1)
                                            ? `p-2 rounded-xl border-2 ${isTargetPlate ? 'bg-slate-100 border-slate-900 shadow-xs' : 'bg-slate-100/75 border-slate-300'}`
                                            : ''
                                    }`}
                                >
                                    {(plateCount > 1 || currentPlate > 1) && (
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setCurrentPlate(group.plate)
                                                setCurrentSeparatorGroup(sepGroups[sepGroups.length - 1]?.separatorGroup || 1)
                                            }}
                                            className={`w-full px-2.5 py-2 rounded-lg text-[13px] font-extrabold uppercase tracking-wide flex items-center justify-between cursor-pointer transition ${
                                                isTargetPlate
                                                    ? 'border border-slate-900 bg-slate-900 text-white'
                                                    : 'border border-slate-400 border-l-[6px] border-l-slate-950 bg-slate-200 hover:bg-slate-300/80 text-slate-950'
                                            }`}
                                        >
                                            <span className="inline-flex items-center gap-1.5">
                                                {diningOption === 'FOR HERE' ? <UtensilsCrossed size={13} /> : <ShoppingBag size={13} />}
                                                <span>{pWord} {group.plate}</span>
                                                <span
                                                    className={`px-2 py-0.5 rounded text-[11px] font-black tabular-nums ${
                                                        isTargetPlate
                                                            ? 'bg-white text-slate-950'
                                                            : 'bg-white border border-slate-400 text-slate-950'
                                                    }`}
                                                >
                                                    {groupUnits}
                                                </span>
                                            </span>
                                            {isTargetPlate && (
                                                <span className="px-2 py-0.5 rounded bg-white/15 text-white text-[10.5px] font-bold">
                                                    {tr('active_plate_badge')}
                                                </span>
                                            )}
                                        </button>
                                    )}
                                    {sepGroups.map((sg, sgIdx) => {
                                        const isTargetSep = isTargetPlate && sg.separatorGroup === currentSeparatorGroup
                                        return (
                                            <div key={`${group.plate}-sep-${sg.separatorGroup}`} className="space-y-1">
                                                {sgIdx > 0 && (
                                                    <button
                                                        type="button"
                                                        onClick={() => { setCurrentPlate(group.plate); setCurrentSeparatorGroup(sg.separatorGroup) }}
                                                        aria-label={tr('separate_group')}
                                                        className={`w-full my-1.5 px-2 py-1.5 rounded-lg border flex items-center gap-2 cursor-pointer transition ${
                                                            isTargetSep
                                                                ? 'bg-slate-200 border-slate-900 shadow-2xs'
                                                                : 'bg-slate-200/80 border-slate-400 hover:border-slate-700'
                                                        }`}
                                                    >
                                                        <span aria-hidden="true" className="flex-1 border-t-[3px] border-dashed border-slate-950" />
                                                        <span className="px-2.5 py-0.5 rounded border-2 border-slate-950 bg-white text-slate-950 text-[11px] font-black uppercase tracking-[0.12em] leading-none shrink-0 inline-flex items-center gap-1">
                                                            <Scissors size={11} />
                                                            <span>{tr('separator_divider')}</span>
                                                        </span>
                                                        <span aria-hidden="true" className="flex-1 border-t-[3px] border-dashed border-slate-950" />
                                                        {isTargetSep && (
                                                            <span className="px-1.5 py-0.5 rounded bg-slate-900 text-white text-[10px] font-bold shrink-0">
                                                                {tr('active_plate_badge')}
                                                            </span>
                                                        )}
                                                    </button>
                                                )}
                                                {sg.lines.map(line => {
                                                    const sel = line.id === selectedLineId
                                                    const unmet = requiredStatusForLine(line).some(s => !s.satisfied)
                                                    const lineBevCounterpart = findCounterpartBeverageSize(line.name, bebidasItems)
                                                    const lineBevMeta = lineBevCounterpart ? classifyBeverageItem(line.name) : null
                                                    const lineBurritoCounterpart = findCounterpartBurritoMeatOnly(line.name, burritoItems)
                                                    const lineIsMeatOnly = isMeatOnlyBurrito(line.name)
                                                    return (
                                                        <div key={line.id} onClick={() => { setSelectedLineId(line.id); setCurrentPlate(line.plate || 1); setCurrentSeparatorGroup(line.separatorGroup || 1); setModifierSheetOpen(true) }}
                                                            className={`rounded-xl border p-2 cursor-pointer transition bg-white ${sel ? 'border-red-500 bg-red-50/40 shadow-2xs ring-1 ring-red-500/20' : unmet ? 'border-amber-400 bg-amber-50' : 'border-slate-200/90 hover:bg-slate-50'}`}>
                                                <div className="flex items-center gap-1.5">
                                                    <div className="flex items-center rounded-lg border border-slate-300 bg-white shrink-0">
                                                        <button type="button" aria-label={tr('qty_minus')} onClick={e => { e.stopPropagation(); changeQty(line.id, -1) }} className="h-8 w-8 flex items-center justify-center hover:bg-slate-100 text-slate-700 cursor-pointer"><Minus size={14} /></button>
                                                        <span className="w-6 text-center text-[14px] font-bold tabular-nums text-slate-900">{line.qty}</span>
                                                        <button type="button" aria-label={tr('qty_plus')} onClick={e => { e.stopPropagation(); changeQty(line.id, 1) }} className="h-8 w-8 flex items-center justify-center hover:bg-slate-100 text-slate-700 cursor-pointer"><Plus size={14} /></button>
                                                    </div>
                                                    <span className="flex-1 text-[14px] font-semibold text-slate-900 leading-tight">{line.name}</span>
                                                    {sel && lineBurritoCounterpart && lineBurritoCounterpart.inStock && (
                                                        <button
                                                            type="button"
                                                            onClick={e => { e.stopPropagation(); swapBurritoLineMeatOnly(line.id) }}
                                                            title={!lineIsMeatOnly
                                                                ? tr('swap_to_meat_only', { price: money(lineBurritoCounterpart.price) })
                                                                : tr('swap_to_regular_burrito', { price: money(lineBurritoCounterpart.price) })}
                                                            className={`min-h-[30px] px-2.5 py-0.5 rounded-md border text-[11.5px] font-extrabold shrink-0 cursor-pointer transition ${
                                                                !lineIsMeatOnly
                                                                    ? 'border-red-400 bg-red-50 hover:bg-red-100 text-red-800'
                                                                    : 'border-slate-400 bg-slate-100 hover:bg-slate-200 text-slate-800'
                                                            }`}
                                                        >
                                                            {!lineIsMeatOnly ? tr('swap_meat_only_pill') : tr('swap_regular_pill')}
                                                        </button>
                                                    )}
                                                    {sel && lineBevCounterpart && lineBevCounterpart.inStock && lineBevMeta && (
                                                        <button
                                                            type="button"
                                                            onClick={e => { e.stopPropagation(); swapBeverageLineSize(line.id) }}
                                                            title={lineBevMeta.size === 'MEDIUM'
                                                                ? tr('bev_swap_to_large', { price: money(lineBevCounterpart.price) })
                                                                : tr('bev_swap_to_medium', { price: money(lineBevCounterpart.price) })}
                                                            className="min-h-[30px] px-2.5 py-0.5 rounded-md border border-slate-300 bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11.5px] font-bold shrink-0 cursor-pointer transition"
                                                        >
                                                            {lineBevMeta.size === 'MEDIUM' ? tr('bev_swap_short_l') : tr('bev_swap_short_m')}
                                                        </button>
                                                    )}
                                                    <span className="text-[14px] font-bold tabular-nums text-slate-900 shrink-0">{money(lineTotal(line))}</span>
                                                </div>
                                                {line.modifiers.length > 0 && (
                                                    <div className="mt-1.5 pl-4 border-l-2 border-slate-200 ml-2 flex flex-wrap gap-1">
                                                        {line.modifiers
                                                            .map((m, origIdx) => ({ m, origIdx }))
                                                            .filter(({ m }) => filterModifiersForDisplay([m], removalsOnlyMode).length > 0)
                                                            .map(({ m, origIdx }) => {
                                                                const modTone = classifyTicketModTone(m)
                                                                const toneCls =
                                                                    modTone === 'NO'
                                                                        ? 'bg-red-50 border-red-200 text-red-700 font-semibold'
                                                                        : 'bg-slate-50 border-slate-200 text-slate-700 font-medium'
                                                                return (
                                                                    <span
                                                                        key={`${m.name}-${origIdx}`}
                                                                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11.5px] border ${toneCls}`}
                                                                    >
                                                                        <span>{(m.count || 1) > 1 ? `${m.count}× ` : ''}{m.name}{m.price > 0 ? ` +${money(m.price * (m.count || 1))}` : ''}</span>
                                                                        <button
                                                                            type="button"
                                                                            aria-label={tr('remove_modifier')}
                                                                            onClick={e => { e.stopPropagation(); removeModifierAtIndex(line.id, origIdx) }}
                                                                            className="ml-0.5 -mr-1 p-1 rounded opacity-70 hover:opacity-100 hover:bg-rose-100 hover:text-rose-700 cursor-pointer"
                                                                        >
                                                                            <X size={13} />
                                                                        </button>
                                                                    </span>
                                                                )
                                                            })}
                                                    </div>
                                                )}
                                                    {unmet && <p className="mt-1 pl-2 text-[12px] font-semibold text-amber-700">{tr('needs_required')}</p>}
                                                    {lineDiscounts?.[line.id] && lineDiscounts[line.id].amount > 0 && (
                                                        <div className="mt-1 pl-2 flex items-center justify-between text-[11.5px] font-bold text-emerald-700">
                                                            <span className="truncate">{lineDiscounts[line.id].label}</span>
                                                            <span className="tabular-nums shrink-0">−{money(lineDiscounts[line.id].amount)}</span>
                                                        </div>
                                                    )}
                                                </div>
                                                    )
                                                })}
                                            </div>
                                        )
                                    })}
                                    {isTargetPlate && currentSeparatorGroup > (sepGroups[sepGroups.length - 1]?.separatorGroup || 1) && (
                                        <div className="space-y-1.5">
                                            <div className="w-full my-1.5 px-2 py-1.5 rounded-lg border bg-slate-200 border-slate-900 shadow-2xs flex items-center gap-2">
                                                <span aria-hidden="true" className="flex-1 border-t-[3px] border-dashed border-slate-950" />
                                                <span className="px-2.5 py-0.5 rounded border-2 border-slate-950 bg-white text-slate-950 text-[11px] font-black uppercase tracking-[0.12em] leading-none shrink-0 inline-flex items-center gap-1">
                                                    <Scissors size={11} />
                                                    <span>{tr('separator_divider')}</span>
                                                </span>
                                                <span aria-hidden="true" className="flex-1 border-t-[3px] border-dashed border-slate-950" />
                                                <span className="px-1.5 py-0.5 rounded bg-slate-900 text-white text-[10px] font-bold shrink-0">
                                                    {tr('active_plate_badge')}
                                                </span>
                                            </div>
                                            <div className="rounded-lg border-2 border-dashed border-slate-400 bg-white py-1.5 px-2 text-center text-[11px] font-semibold text-slate-600">
                                                {tr('sep_empty_hint')}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )
                        })}
                        {cart.length > 0 && currentPlate > (plateGroups[plateGroups.length - 1]?.plate || 1) && (
                            <div className="p-2 rounded-xl bg-slate-100 border-2 border-slate-900 shadow-xs space-y-1.5">
                                <div className="w-full px-2.5 py-2 rounded-lg border border-slate-900 bg-slate-900 text-white text-[13px] font-extrabold uppercase tracking-wide flex items-center justify-between">
                                    <span className="inline-flex items-center gap-1.5">
                                        {diningOption === 'FOR HERE' ? <UtensilsCrossed size={13} /> : <ShoppingBag size={13} />}
                                        <span>{pWord} {currentPlate}</span>
                                    </span>
                                    <span className="px-2 py-0.5 rounded bg-white/15 text-white text-[10.5px] font-bold">
                                        {tr('active_plate_badge')}
                                    </span>
                                </div>
                                <div className="rounded-lg border-2 border-dashed border-slate-400 bg-white py-2 px-2 text-center text-[11.5px] font-semibold text-slate-600">
                                    {tr('bag_empty_hint', { word: pWord, n: currentPlate })}
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Active Order Badges (only shown when actually active: RUSH / Discount / Taco Tuesday / Rewards) */}
                    {(isRush || appliedDiscount || tacoTuesdayAmount > 0 || loyaltyPhone.replace(/\D/g, '').length >= 10 || giftCardSplit.hasGiftCards) && (
                        <div className="px-2.5 py-1.5 border-t border-slate-100 bg-slate-50/70 flex flex-wrap items-center gap-1.5">
                            {isRush && (
                                <span className="px-2 py-0.5 rounded-md bg-red-600 text-white text-[11px] font-bold inline-flex items-center gap-1">
                                    <Flame size={11} /> {tr('rush_toggle_btn')}
                                </span>
                            )}
                            {appliedDiscount && (
                                <span className="px-2 py-0.5 rounded-md bg-red-50 border border-red-200 text-red-900 text-[11px] font-semibold inline-flex items-center gap-1">
                                    <button type="button" onClick={() => setDiscountPickerOpen(true)} className="inline-flex items-center gap-1 hover:underline cursor-pointer">
                                        <BadgePercent size={12} className="text-red-600" />
                                        <span>{formatAppliedDiscountLabel(appliedDiscount, isEs)}</span>
                                    </button>
                                    <button type="button" onClick={onClearDiscount} aria-label={tr('remove_discount')} className="ml-0.5 hover:text-red-600 cursor-pointer"><X size={12} /></button>
                                </span>
                            )}
                            {tacoTuesdayAmount > 0 && (
                                <span className="px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-semibold inline-flex items-center gap-1">
                                    <BadgePercent size={12} className="text-emerald-600" />
                                    {tr('discount_taco_tuesday_pill', { count: tacoTuesdayTacoCount })} −{money(tacoTuesdayAmount)}
                                </span>
                            )}
                            {loyaltyPhone.replace(/\D/g, '').length >= 10 && (
                                <span className="px-2 py-0.5 rounded-md bg-slate-200 text-slate-800 text-[11px] font-semibold inline-flex items-center gap-1">
                                    <Phone size={11} /> {loyaltyPhone}
                                </span>
                            )}
                            {giftCardSplit.hasGiftCards && (
                                <span className="px-2 py-0.5 rounded-md bg-slate-100 border border-slate-300 text-slate-700 text-[10.5px] font-medium">
                                    {tr('gift_card_no_discount_notice')}
                                </span>
                            )}
                        </div>
                    )}

                    {/* SINGLE CALM 4-BUTTON LINE / ORDER ACTION BAR (replaces 6 noisy stacked rows — doubles receipt visibility!) */}
                    <div className="relative grid grid-cols-4 gap-1.5 px-2.5 py-2 border-t border-slate-200 bg-white">
                        <button type="button" disabled={!selectedLine} onClick={repeatSelected} className="min-h-[40px] rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[12px] font-semibold text-slate-700 disabled:opacity-35 inline-flex items-center justify-center gap-1 cursor-pointer">
                            <Copy size={13} /><span>{tr('repeat')}</span>
                        </button>
                        <button type="button" disabled={!selectedLine} onClick={() => setNoteOpen(true)} className="min-h-[40px] rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[12px] font-semibold text-slate-700 disabled:opacity-35 inline-flex items-center justify-center gap-1 cursor-pointer">
                            <StickyNote size={13} /><span>{tr('note')}</span>
                        </button>
                        <button type="button" disabled={!selectedLine} onClick={removeSelected} className="min-h-[40px] rounded-lg border border-slate-200 bg-white hover:bg-red-50 text-[12px] font-semibold text-red-700 disabled:opacity-35 inline-flex items-center justify-center gap-1 cursor-pointer">
                            <Trash2 size={13} /><span>{tr('remove')}</span>
                        </button>
                        <button
                            type="button"
                            aria-expanded={orderOptionsOpen}
                            onClick={() => setOrderOptionsOpen(o => !o)}
                            className={`min-h-[40px] rounded-lg border text-[12px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer transition ${
                                orderOptionsOpen
                                    ? 'bg-slate-900 border-slate-900 text-white'
                                    : 'border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-800'
                            }`}
                        >
                            <MoreHorizontal size={14} /><span>{tr('order_options_btn')}</span>
                        </button>

                        {/* Clean Order Extras Popover (Special Request, Gift Card, Discounts, Rewards, RUSH, Hold, Separate Bag, Void/PIN) */}
                        {orderOptionsOpen && (
                            <div
                                className="absolute bottom-full left-2.5 right-2.5 mb-2 z-[65] bg-white rounded-2xl border border-slate-200 shadow-2xl p-3 space-y-2.5"
                                role="dialog"
                                aria-label={tr('order_options_title')}
                            >
                                <div className="flex items-center justify-between border-b border-slate-100 pb-1.5">
                                    <span className="text-[11.5px] font-bold uppercase tracking-wide text-slate-500">{tr('order_options_title')}</span>
                                    <button type="button" onClick={() => setOrderOptionsOpen(false)} className="h-7 w-7 rounded-lg hover:bg-slate-100 text-slate-500 flex items-center justify-center cursor-pointer"><X size={15} /></button>
                                </div>

                                {onLoyaltyPhoneChange && (
                                    <div className="flex items-center gap-2 px-2.5 h-10 rounded-xl border border-slate-200 bg-slate-50">
                                        <Phone size={13} className="text-slate-500 shrink-0" />
                                        <input
                                            type="tel"
                                            inputMode="tel"
                                            value={loyaltyPhone}
                                            onChange={e => onLoyaltyPhoneChange(e.target.value.replace(/[^\d-]/g, '').slice(0, 14))}
                                            placeholder={tr('loyalty_early_placeholder')}
                                            className="flex-1 min-w-0 bg-transparent text-[12px] font-medium text-slate-900 placeholder:text-slate-400 outline-none"
                                        />
                                    </div>
                                )}

                                <div className="grid grid-cols-2 gap-1.5">
                                    <button
                                        type="button"
                                        onClick={() => { setOrderOptionsOpen(false); setSpecialReqError(''); setSpecialReqOpen(true) }}
                                        className="min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                    >
                                        <DollarSign size={13} className="text-slate-500 shrink-0" />
                                        <span className="truncate">{tr('special_req_btn')}</span>
                                    </button>

                                    {onOpenGiftCardModal && (
                                        <button
                                            type="button"
                                            onClick={() => { setOrderOptionsOpen(false); onOpenGiftCardModal() }}
                                            className="min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                        >
                                            <Gift size={13} className="text-slate-500 shrink-0" />
                                            <span className="truncate">{tr('gift_card_btn')}</span>
                                        </button>
                                    )}

                                    <button
                                        type="button"
                                        disabled={cart.length === 0 || cartOnlyGiftCards}
                                        onClick={() => { setOrderOptionsOpen(false); setDiscountPickerOpen(true) }}
                                        className={`col-span-2 min-h-[42px] px-3 rounded-xl border text-[12.5px] font-bold inline-flex items-center justify-between gap-2 disabled:opacity-40 cursor-pointer transition ${
                                            appliedDiscount
                                                ? 'border-red-300 bg-red-50 text-red-800 hover:bg-red-100'
                                                : 'border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-900'
                                        }`}
                                    >
                                        <span className="inline-flex items-center gap-1.5 truncate">
                                            <BadgePercent size={14} className="text-red-600 shrink-0" />
                                            <span className="truncate">{tr('discounts_btn')}</span>
                                        </span>
                                        <span className="text-[11px] font-semibold text-slate-500 truncate">
                                            {appliedDiscount
                                                ? formatAppliedDiscountLabel(appliedDiscount, isEs)
                                                : (isTacoTuesdayToday ? 'Taco Tuesday · 7' : '7')}
                                        </span>
                                    </button>

                                    {onToggleRush && (
                                        <button
                                            type="button"
                                            onClick={() => { onToggleRush(); setOrderOptionsOpen(false) }}
                                            className={`min-h-[40px] px-2.5 rounded-xl border text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer ${isRush ? 'bg-red-600 border-red-600 text-white' : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-800'}`}
                                        >
                                            <Flame size={13} className="shrink-0" />
                                            <span className="truncate">{tr('rush_toggle_btn')}</span>
                                        </button>
                                    )}

                                    {onHoldOrder && (
                                        <button
                                            type="button"
                                            disabled={cart.length === 0 || chargeBusy}
                                            onClick={() => {
                                                setOrderOptionsOpen(false)
                                                if (unmetRequired) { setFlash({ tone: 'error', text: tr('cannot_charge_required') }); return }
                                                onHoldOrder()
                                            }}
                                            className="min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                                        >
                                            <PauseCircle size={13} className="text-slate-500 shrink-0" />
                                            <span className="truncate">{tr('hold_order_btn')}</span>
                                        </button>
                                    )}

                                    {onOpenSplitPayment && (
                                        <button
                                            type="button"
                                            disabled={cart.length === 0 || chargeBusy}
                                            onClick={() => {
                                                setOrderOptionsOpen(false)
                                                if (unmetRequired) { setFlash({ tone: 'error', text: tr('cannot_charge_required') }); return }
                                                onOpenSplitPayment()
                                            }}
                                            className="min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                                        >
                                            <Layers size={13} className="text-slate-500 shrink-0" />
                                            <span className="truncate">{tr('fast_split')}</span>
                                        </button>
                                    )}

                                    {ebtStoreEnabled && (
                                        <button
                                            type="button"
                                            disabled={cart.length === 0 || chargeBusy || !ebtEligibility.allowed || giftCardSplit.hasGiftCards}
                                            onClick={() => { setOrderOptionsOpen(false); triggerQuickTender('EBT_FOOD') }}
                                            className="min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                                        >
                                            <Landmark size={13} className="text-slate-500 shrink-0" />
                                            <span className="truncate">{tr('fast_ebt')}</span>
                                        </button>
                                    )}

                                    {selectedLine && diningOption !== 'DRIVE-THRU' && (
                                        <button
                                            type="button"
                                            onClick={() => { toggleToGoFlag(); setOrderOptionsOpen(false) }}
                                            className="min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                        >
                                            <ShoppingBag size={13} className="text-slate-500 shrink-0" />
                                            <span className="truncate">{flagLabel}</span>
                                        </button>
                                    )}

                                    {canVoidLastOrder && onVoidLastOrder && (
                                        <button
                                            type="button"
                                            onClick={() => { setOrderOptionsOpen(false); setApproval({ kind: 'VOID', isWaste: true }) }}
                                            className="min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-white hover:bg-red-50 text-red-700 text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                        >
                                            <Ban size={13} className="shrink-0" />
                                            <span className="truncate">{tr('void_last_order')}</span>
                                        </button>
                                    )}

                                    <button
                                        type="button"
                                        onClick={() => { setOrderOptionsOpen(false); setPinSetupOpen(true) }}
                                        className="min-h-[40px] px-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                    >
                                        <KeyRound size={13} className="text-slate-500 shrink-0" />
                                        <span className="truncate">{tr('my_pin')}</span>
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* CLEAN TOTAL + CALM 3-BUTTON PAYMENT DOCK (Enviar | Efectivo | Cobrar Red — ZERO RAINBOW!) */}
                    <div className="px-3 py-2.5 border-t border-slate-200 bg-slate-50 space-y-2">
                        {(bulkPrepPolicy.requiresBulkSizeAlarm || bulkPrepPolicy.requiresExtendedPrep) && (
                            <div className="px-2.5 py-1.5 rounded-lg border border-purple-300 bg-purple-50 text-purple-950 text-[11.5px] font-bold leading-snug flex items-start gap-1.5">
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-purple-700" />
                                <span>{language === 'es' ? bulkPrepPolicy.warningEs : bulkPrepPolicy.warningEn}</span>
                            </div>
                        )}
                        <div className="flex justify-between text-[12px] font-medium text-slate-500 tabular-nums">
                            <span>{tr('subtotal')} {money(totals.rawSubtotal)} · {tr('tax', { rate: taxRatePct })} {money(totals.tax)}</span>
                            {totals.totalDiscount > 0 && <span className="text-slate-900 font-bold">−{money(totals.totalDiscount)}</span>}
                        </div>
                        <div className="flex justify-between items-baseline">
                            <span className="text-[18px] font-bold text-slate-900 leading-none">{tr('total')}</span>
                            <span className="text-[28px] font-extrabold tabular-nums text-slate-950 leading-none">{money(totals.total)}</span>
                        </div>

                        <div className="grid grid-cols-[0.85fr_1fr_1.55fr] gap-2 pt-0.5">
                            <button
                                type="button"
                                disabled={cart.length === 0 || chargeBusy}
                                onClick={() => {
                                    if (unmetRequired) { setFlash({ tone: 'error', text: tr('cannot_charge_required') }); return }
                                    if (diningOption === 'DRIVE-THRU' && onSendDriveThruToWindow) {
                                        onSendDriveThruToWindow()
                                    } else if (onSendToKitchen) {
                                        onSendToKitchen()
                                    } else if (onHoldOrder) {
                                        onHoldOrder()
                                    } else {
                                        onCharge()
                                    }
                                }}
                                className="min-h-[54px] px-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-[13px] font-bold flex items-center justify-center gap-1.5 disabled:opacity-40 cursor-pointer transition"
                            >
                                <Send size={14} className="text-slate-600" />
                                <span>{tr('dock_send')}</span>
                            </button>

                            <button
                                type="button"
                                disabled={cart.length === 0 || chargeBusy}
                                onClick={() => triggerQuickTender('CASH', totals.total)}
                                className="min-h-[54px] px-2 rounded-xl border border-slate-900 bg-slate-900 hover:bg-slate-800 text-white text-[13px] font-bold flex flex-col items-center justify-center leading-tight disabled:bg-slate-300 disabled:border-slate-300 cursor-pointer transition"
                            >
                                <span>{tr('cash_exact_short')}</span>
                                <span className="tabular-nums text-[12px] font-semibold opacity-90">{money(totals.total)}</span>
                            </button>

                            <button
                                type="button"
                                onClick={() => {
                                    if (unmetRequired) { setFlash({ tone: 'error', text: tr('cannot_charge_required') }); return }
                                    onCharge()
                                }}
                                disabled={cart.length === 0 || chargeBusy}
                                className={`min-h-[54px] px-3 rounded-xl text-[15px] font-extrabold text-white shadow-xs disabled:bg-slate-300 cursor-pointer transition flex items-center justify-center leading-tight ${unmetRequired ? 'bg-amber-600 hover:bg-amber-700' : 'bg-[#DC2626] hover:bg-red-700'}`}
                            >
                                {unmetRequired ? tr('complete_required') : tr('dock_pay', { total: money(totals.total) })}
                            </button>
                        </div>
                    </div>
                </section>

                {/* ---- COLUMN 2 (~17%): TOAST COLOR-CODED CATEGORY RAIL ---- */}
                <nav className="min-h-0 overflow-y-auto bg-slate-200/80 border-r-2 border-slate-300 p-1.5 flex flex-col gap-1.5" aria-label={tr('categories')}>
                    {/* Menu Group Quick Tabs (In Store / Drinks / Breakfast / Fiesta Trays) */}
                    <div className="grid grid-cols-2 gap-1 bg-white p-1 rounded-xl border border-slate-300 shadow-2xs shrink-0">
                        {[
                            { key: 'instore', label: tr('menu_tab_instore'), target: lastFoodTab, active: activeTab !== 'bebidas' && activeTab !== 'desayunos' && activeTab !== 'catering' && activeTab !== 'quick' },
                            { key: 'drinks', label: tr('menu_tab_drinks'), target: 'bebidas' as const, active: activeTab === 'bebidas' },
                            { key: 'breakfast', label: tr('menu_tab_breakfast'), target: 'desayunos' as const, active: activeTab === 'desayunos' },
                            { key: 'fiesta', label: tr('menu_tab_fiesta'), target: 'catering' as const, active: activeTab === 'catering' },
                        ].map(tab => (
                            <button
                                key={tab.key}
                                type="button"
                                onClick={() => { setActiveTab(tab.target); setShowMore(false); setSearchQuery(''); setModifierSheetOpen(false) }}
                                className={`min-h-[34px] px-1.5 rounded-lg text-[11.5px] font-bold transition cursor-pointer truncate ${
                                    tab.active && !searchQuery
                                        ? 'bg-red-600 text-white shadow-2xs'
                                        : 'bg-slate-50 text-slate-700 hover:bg-slate-100'
                                }`}
                            >
                                {tab.label}
                            </button>
                        ))}
                    </div>

                    <button
                        type="button"
                        aria-pressed={activeTab === 'quick'}
                        onClick={() => { setActiveTab('quick'); setSearchQuery(''); setModifierSheetOpen(false) }}
                        className={`w-full min-h-[38px] shrink-0 rounded-lg px-2.5 text-left text-[12px] flex items-center justify-center gap-1.5 transition cursor-pointer ${
                            activeTab === 'quick' && !searchQuery
                                ? 'bg-slate-900 border-[1.5px] border-slate-900 text-white font-bold shadow-xs'
                                : 'bg-white border-[1.5px] border-slate-300 shadow-2xs text-slate-800 font-semibold hover:border-slate-500 hover:bg-slate-50'
                        }`}
                    >
                        <Zap size={13} className="shrink-0" />
                        <span className="truncate">{tr('tab_quick')} ({PROTEIN_ORDER.length}×{MATRIX_COLUMNS.length})</span>
                    </button>

                    {/* Calm Monochrome Zero-Scroll In-Store Food Categories (active = Tacos Gavilan Red, zero rainbow stripes) */}
                    <div className="flex flex-col gap-1 flex-1 content-start">
                        {visibleFamilies.map(f => {
                            const isActive = activeTab === f.key && !searchQuery
                            return (
                                <button
                                    key={f.key}
                                    type="button"
                                    aria-pressed={isActive}
                                    onClick={() => { setActiveTab(f.key); setLastFoodTab(f.key); setBurritoMeatFilter('REGULAR'); setShowMore(false); setSearchQuery(''); setModifierSheetOpen(false) }}
                                    className={`w-full min-h-[38px] rounded-lg px-3 py-1 text-left text-[13px] flex items-center justify-between gap-1.5 transition cursor-pointer ${
                                        isActive
                                            ? 'bg-red-600 border-[1.5px] border-red-700 text-white font-bold shadow-xs'
                                            : 'bg-white border-[1.5px] border-slate-300 shadow-2xs text-slate-900 font-semibold hover:border-slate-500 hover:bg-slate-50'
                                    }`}
                                >
                                    <span className="leading-snug truncate">{tr(`families.${f.labelKey}`)}</span>
                                </button>
                            )
                        })}
                    </div>
                </nav>

                {/* ---- COLUMN 3 (~53%): TOAST FLAT COLOR-CODED ITEM TILES + BOTTOM SEPARATOR/BAG DOCK + SLIDE-OVER MODIFIER SHEET ---- */}
                <section className="relative min-h-0 flex flex-col bg-slate-200/75 overflow-hidden">
                    {/* Single-Row Calm Search + Qty Bar (never wraps onto 2 rows) */}
                    <div className="flex items-center gap-1.5 px-3 py-2 bg-white border-b-2 border-slate-300 shrink-0">
                        <div className="relative flex-1 max-w-[260px]">
                            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                            <input
                                value={searchQuery}
                                onChange={e => setSearchQuery(e.target.value)}
                                placeholder={tr('search_placeholder')}
                                className="w-full h-9 pl-8 pr-7 rounded-lg border border-slate-300 text-[12.5px] font-medium text-slate-900 placeholder:text-slate-400 bg-slate-50 focus:bg-white focus:border-slate-500 outline-none"
                                aria-label={tr('search_placeholder')}
                            />
                            {searchQuery && (
                                <button
                                    type="button"
                                    onClick={() => setSearchQuery('')}
                                    aria-label={tr('clear_search')}
                                    className="absolute right-1.5 top-1/2 -translate-y-1/2 h-6 w-6 rounded-md bg-slate-200 text-slate-700 flex items-center justify-center cursor-pointer"
                                >
                                    <X size={13} />
                                </button>
                            )}
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                            {[2, 3, 4, 5].map(q => (
                                <button key={q} type="button" aria-pressed={pendingQty === q} onClick={() => setPendingQty(pendingQty === q ? null : q)}
                                    className={`h-9 min-w-[36px] px-2 rounded-lg border text-[12.5px] tabular-nums cursor-pointer transition ${pendingQty === q ? 'bg-slate-900 border-slate-900 text-white font-bold' : 'bg-white border-slate-300 text-slate-800 font-semibold hover:bg-slate-50'}`}>
                                    ×{q}
                                </button>
                            ))}
                            {pendingQty && ![2, 3, 4, 5].includes(pendingQty) && (
                                <button
                                    type="button"
                                    onClick={() => setPendingQty(null)}
                                    className="h-9 px-2.5 rounded-lg bg-slate-900 text-white text-[12.5px] font-bold inline-flex items-center gap-1 cursor-pointer"
                                >
                                    <span>×{pendingQty}</span>
                                    <X size={12} />
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => { setCustomQtyDraft(pendingQty ? String(pendingQty) : ''); setCustomQtyOpen(true) }}
                                className="h-9 px-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                            >
                                <Hash size={12} /><span>{tr('custom_qty')}</span>
                            </button>
                        </div>

                        {catalogState === 'cache' && (
                            <div className="ml-auto flex items-center shrink-0">
                                <span className="px-2 py-1 rounded-lg bg-amber-100 text-amber-900 text-[11px] font-bold">{tr('catalog_offline')}</span>
                            </div>
                        )}
                    </div>

                    {/* Main Flat Color-Coded Item Grid / Search Results / Quick Matrix */}
                    <div ref={menuGridScrollRef} className="flex-1 min-h-0 overflow-y-auto p-3">
                        {catalogState === 'loading' && (
                            <SurpriseLoader size="md" message={tr('loading_catalog')} />
                        )}
                        {catalogState === 'error' && (
                            <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-rose-900">
                                <p className="font-semibold">{tr('catalog_error')}</p>
                                <p className="text-sm mt-1">{catalogError}</p>
                                <button type="button" onClick={loadCatalog} className="mt-3 min-h-[44px] px-4 rounded-xl bg-rose-600 text-white font-semibold cursor-pointer">{tr('retry')}</button>
                            </div>
                        )}
                        {(catalogState === 'live' || catalogState === 'cache') && (
                            searchQuery.trim() ? (
                                <div className="space-y-2.5">
                                    <div className="flex items-center justify-between">
                                        <span className="text-[12.5px] font-semibold uppercase tracking-wide text-slate-600">
                                            {tr('search_results_title', { count: searchResults.length })}
                                        </span>
                                    </div>
                                    <div className="grid grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-3">
                                        {searchResults.map(it => renderItemButton(it))}
                                    </div>
                                </div>
                            ) : activeTab === 'quick' ? (
                                renderQuickMatrix()
                            ) : (
                                renderFamilyGrid(activeTab)
                            )
                        )}
                    </div>

                    {/* Dedicated High-Contrast Bottom Dock for Separator & New BAG / Split PLATE (la botonera) */}
                    <div className="shrink-0 px-3 py-2.5 bg-white border-t-2 border-slate-300 flex items-center gap-3">
                        <button
                            type="button"
                            onClick={separateSubGroup}
                            disabled={cart.length === 0}
                            className={`min-h-[54px] flex-1 px-4 rounded-xl border-2 text-[15px] font-black tracking-wide flex items-center justify-center gap-2 transition select-none touch-manipulation ${
                                cart.length > 0
                                    ? 'bg-slate-900 hover:bg-slate-800 border-slate-950 text-white shadow-sm cursor-pointer active:scale-[0.99]'
                                    : 'bg-slate-100 border-dashed border-slate-400 text-slate-600 cursor-not-allowed'
                            }`}
                        >
                            <Scissors size={18} />
                            <span>{tr('separate_group')}</span>
                        </button>
                        <button
                            type="button"
                            onClick={separatePlate}
                            disabled={cart.length === 0}
                            className={`min-h-[54px] flex-1 px-4 rounded-xl border-2 text-[15px] font-black tracking-wide flex items-center justify-center gap-2 transition select-none touch-manipulation ${
                                cart.length > 0
                                    ? 'bg-white hover:bg-slate-100 border-slate-900 text-slate-950 shadow-sm cursor-pointer active:scale-[0.99]'
                                    : 'bg-slate-100 border-dashed border-slate-400 text-slate-600 cursor-not-allowed'
                            }`}
                        >
                            {diningOption === 'FOR HERE' ? <UtensilsCrossed size={18} /> : <ShoppingBag size={18} />}
                            <span>{diningOption === 'FOR HERE' ? tr('separate_plate', { word: pWord }) : tr('new_bag', { word: pWord })}</span>
                            <span
                                className={`px-2 py-0.5 rounded-md text-[12px] font-black tabular-nums ${
                                    cart.length > 0 ? 'bg-slate-900 text-white' : 'bg-slate-300 text-slate-700'
                                }`}
                            >
                                {currentPlate}
                            </span>
                        </button>
                    </div>

                    {/* ===== TOAST INSTANT SLIDE-OVER MODIFIER SHEET (with Top Pre-Modifier Ribbon & Green DONE Button) ===== */}
                    {modifierSheetOpen && selectedLine && (
                        <div
                            className="absolute inset-0 z-30 bg-white flex flex-col shadow-2xl border-l border-slate-200"
                            role="region"
                            aria-label={tr('modifiers')}
                        >
                            <div className="flex-1 min-h-0 overflow-y-auto p-4">
                                {renderModifierPanel()}
                            </div>
                            <div className="shrink-0 px-4 py-2.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
                                <span className="text-[12px] font-semibold text-slate-600 truncate">
                                    {selectedLine.qty}× {selectedLine.name} · {money(lineTotal(selectedLine))}
                                </span>
                                <button
                                    type="button"
                                    onClick={() => setModifierSheetOpen(false)}
                                    className="min-h-[44px] px-6 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[14px] font-extrabold inline-flex items-center gap-2 shadow-sm cursor-pointer"
                                >
                                    <Check size={17} />
                                    <span>{tr('mod_sheet_done')}</span>
                                </button>
                            </div>
                        </div>
                    )}
                </section>
            </div>

            {/* ===== CUSTOM QUANTITY KEYPAD MODAL ===== */}
            {customQtyOpen && (
                <div className="fixed inset-0 z-[80] bg-slate-900/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                    <div className="w-full max-w-xs bg-white rounded-2xl p-5 space-y-3 shadow-xl">
                        <p className="text-[16px] font-black text-slate-900">{tr('custom_qty_title')}</p>
                        <div className="h-14 rounded-xl border-2 border-slate-300 bg-slate-50 flex items-center justify-center text-[28px] font-black tabular-nums text-slate-900">
                            {customQtyDraft ? `×${customQtyDraft}` : '×1'}
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(d => (
                                <button key={d} type="button" onClick={() => { if (customQtyDraft.length < 3) setCustomQtyDraft(customQtyDraft + d) }}
                                    className="min-h-[54px] rounded-xl border-2 border-slate-200 bg-white text-[20px] font-black active:bg-slate-100">
                                    {d}
                                </button>
                            ))}
                            <button type="button" onClick={() => setCustomQtyDraft('')} className="min-h-[54px] rounded-xl border-2 border-slate-200 bg-white text-[13px] font-black">{tr('clear')}</button>
                            <button type="button" onClick={() => { if (customQtyDraft.length > 0 && customQtyDraft.length < 3) setCustomQtyDraft(customQtyDraft + '0') }} className="min-h-[54px] rounded-xl border-2 border-slate-200 bg-white text-[20px] font-black">0</button>
                            <button type="button" onClick={() => setCustomQtyDraft(customQtyDraft.slice(0, -1))} className="min-h-[54px] rounded-xl border-2 border-slate-200 bg-white flex items-center justify-center"><Delete size={18} /></button>
                        </div>
                        <div className="flex gap-2 pt-1">
                            <button type="button" onClick={() => setCustomQtyOpen(false)} className="flex-1 min-h-[48px] rounded-xl border-2 border-slate-200 font-black">{tr('cancel')}</button>
                            <button
                                type="button"
                                onClick={() => {
                                    const n = Math.max(1, Math.min(200, Number(customQtyDraft) || 1))
                                    if (selectedLine) {
                                        if (
                                            selectedLine.guid.startsWith('special-req-') &&
                                            !canOpenPriceWithoutPin &&
                                            selectedLine.unitPrice * n > SPECIAL_REQUEST_PIN_THRESHOLD_USD
                                        ) {
                                            setFlash({
                                                tone: 'error',
                                                text: tr('special_req_qty_pin_err', { cap: `$${SPECIAL_REQUEST_PIN_THRESHOLD_USD.toFixed(2)}` }),
                                            })
                                            setCustomQtyOpen(false)
                                            return
                                        }
                                        updateLine(selectedLine.id, l => ({ ...l, qty: n }))
                                    } else {
                                        setPendingQty(n)
                                    }
                                    setCustomQtyOpen(false)
                                }}
                                className="flex-1 min-h-[48px] rounded-xl bg-blue-600 text-white font-black"
                            >
                                {tr('apply_qty')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ===== SPECIAL REQUEST (OPEN PRICE ENTRY) MODAL ===== */}
            {specialReqOpen && (
                <div className="fixed inset-0 z-[82] bg-slate-900/45 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                    <div className="w-full max-w-md bg-white rounded-2xl border border-slate-200 p-5 space-y-3.5 shadow-2xl">
                        <div className="flex items-center justify-between border-b border-slate-200 pb-2.5">
                            <div className="flex items-center gap-2">
                                <span className="p-1.5 rounded-lg bg-red-50 border border-red-200 text-red-600"><DollarSign size={16} /></span>
                                <div>
                                    <p className="text-sm font-bold text-slate-900">{tr('special_req_modal_title')}</p>
                                    <p className="text-[11px] text-slate-500">{tr('special_req_modal_sub', { cap: `$${SPECIAL_REQUEST_PIN_THRESHOLD_USD.toFixed(2)}` })}</p>
                                </div>
                            </div>
                            <button type="button" onClick={() => setSpecialReqOpen(false)} className="h-8 w-8 rounded-lg border border-slate-200 flex items-center justify-center text-slate-600 hover:bg-slate-50 cursor-pointer"><X size={15} /></button>
                        </div>

                        <div className="space-y-2.5">
                            <div>
                                <label className="block text-xs font-semibold text-slate-700 mb-1">{tr('special_req_desc_label')}</label>
                                <input
                                    type="text"
                                    value={specialReqName}
                                    onChange={e => setSpecialReqName(e.target.value)}
                                    placeholder={tr('special_req_desc_placeholder')}
                                    className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-sm text-slate-900"
                                />
                            </div>
                            <div className="grid grid-cols-3 gap-2">
                                <div className="col-span-2">
                                    <label className="block text-xs font-semibold text-slate-700 mb-1">{tr('special_req_price_label')}</label>
                                    <input
                                        type="number"
                                        step="0.01"
                                        min="0.01"
                                        max="500"
                                        value={specialReqPrice}
                                        onChange={e => setSpecialReqPrice(e.target.value)}
                                        placeholder="0.00"
                                        className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-sm font-bold tabular-nums text-slate-900"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-semibold text-slate-700 mb-1">{isEs ? 'Cantidad' : 'Qty'}</label>
                                    <input
                                        type="number"
                                        step="1"
                                        min="1"
                                        max="50"
                                        value={specialReqQty}
                                        onChange={e => setSpecialReqQty(e.target.value.replace(/\D/g, '').slice(0, 2) || '1')}
                                        className="w-full h-10 px-3 rounded-xl border border-slate-300 bg-white text-sm font-bold tabular-nums text-slate-900"
                                    />
                                </div>
                            </div>
                            {Number(specialReqPrice) > 0 && (
                                <div className="flex items-center justify-between text-xs px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-200 text-slate-700">
                                    <span>{isEs ? 'Total línea:' : 'Line total:'}</span>
                                    <span className="font-bold tabular-nums">
                                        {money(Number(specialReqPrice) * Math.max(1, Math.floor(Number(specialReqQty) || 1)))}
                                    </span>
                                </div>
                            )}
                            {Number(specialReqPrice) * Math.max(1, Math.floor(Number(specialReqQty) || 1)) > SPECIAL_REQUEST_PIN_THRESHOLD_USD && !canOpenPriceWithoutPin && (
                                <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-1.5">
                                    <label className="block text-xs font-bold text-amber-950 flex items-center gap-1">
                                        <KeyRound size={13} className="text-red-600" />
                                        {tr('special_req_pin_needed', { cap: `$${SPECIAL_REQUEST_PIN_THRESHOLD_USD.toFixed(2)}` })}
                                    </label>
                                    <input
                                        type="password"
                                        inputMode="numeric"
                                        value={specialReqPin}
                                        onChange={e => setSpecialReqPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                                        placeholder="••••"
                                        className="w-full h-9 px-3 rounded-lg border border-amber-300 bg-white text-sm tracking-widest text-slate-900"
                                    />
                                </div>
                            )}
                            {specialReqError && (
                                <p className="text-xs font-semibold text-rose-700">{specialReqError}</p>
                            )}
                        </div>

                        <div className="flex gap-2 pt-1">
                            <button type="button" onClick={() => setSpecialReqOpen(false)} className="flex-1 h-10 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer">
                                {tr('cancel')}
                            </button>
                            <button
                                type="button"
                                disabled={specialReqBusy}
                                onClick={() => void handleSubmitSpecialRequest()}
                                className="flex-1 h-10 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                            >
                                {specialReqBusy ? tr('verifying') : tr('special_req_add_btn')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ===== FREE NOTE MODAL ===== */}
            {noteOpen && (
                <div className="fixed inset-0 z-[80] bg-slate-900/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                    <div className="w-full max-w-lg bg-white rounded-2xl p-5 space-y-3">
                        <p className="text-[18px] font-black text-slate-900">{tr('note_title')}</p>
                        <input autoFocus value={noteText} maxLength={60} onChange={e => setNoteText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') addFreeNote() }}
                            className="w-full min-h-[56px] px-3 rounded-xl border-2 border-slate-300 text-[17px] font-bold" placeholder={tr('note_placeholder')} />
                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => { setNoteOpen(false); setNoteText('') }} className="min-h-[52px] px-5 rounded-xl border-2 border-slate-200 font-black">{tr('cancel')}</button>
                            <button type="button" onClick={addFreeNote} disabled={!noteText.trim()} className="min-h-[52px] px-5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-black disabled:opacity-40 cursor-pointer">{tr('add')}</button>
                        </div>
                    </div>
                </div>
            )}

            {discountPickerOpen && (
                <DiscountPickerModal
                    cart={cart}
                    selectedLineId={selectedLineId}
                    appliedDiscount={appliedDiscount}
                    activeCashierName={activeCashierName}
                    tacoTuesdayActive={isTacoTuesdayToday}
                    storeNumber={storeNumber}
                    orderNumber={orderNumber}
                    isEs={isEs}
                    tr={tr}
                    onApply={(d) => {
                        onApplyDiscount(d)
                        setFlash({
                            tone: 'ok',
                            text: tr('discount_applied_cashier', {
                                label: formatAppliedDiscountLabel(d, isEs),
                                name: d.approverName,
                            }),
                        })
                    }}
                    onClear={onClearDiscount}
                    onClose={() => setDiscountPickerOpen(false)}
                />
            )}

            {approval && (
                <ManagerPinModal
                    mode={approval}
                    tr={tr}
                    storeNumber={storeNumber}
                    clientOrderRef={`ORDER-${storeNumber}-${orderNumber}`}
                    onCancel={() => setApproval(null)}
                    onChangeMode={setApproval}
                    onApproved={async (approverName) => {
                        const current = approval
                        setApproval(null)
                        if (current.kind === 'DISCOUNT') {
                            const preset = DISCOUNT_PRESETS[current.type]
                            onApplyDiscount({ type: current.type, pct: current.pct, fixedAmount: preset?.fixedAmount || 0, scope: preset?.scope || 'CHECK', approverName })
                            setFlash({ tone: 'ok', text: tr('discount_applied', { name: approverName }) })
                        } else if (onVoidLastOrder) {
                            await onVoidLastOrder(approverName, current.isWaste)
                            setFlash({ tone: 'ok', text: tr('void_done', { name: approverName }) })
                        }
                    }}
                />
            )}

            {pinSetupOpen && <PinSetupModal tr={tr} onClose={() => setPinSetupOpen(false)} onSaved={(name) => { setPinSetupOpen(false); setFlash({ tone: 'ok', text: tr('pin_saved', { name }) }) }} />}
        </div>
    )
}

// =============================================================================
// Numeric PIN pad (on-screen, no OS keyboard needed on the POS tablet)
// =============================================================================
function PinPad({ value, onChange, tr }: { value: string; onChange: (v: string) => void; tr: (k: string) => string }) {
    const press = (d: string) => { if (value.length < 8) onChange(value + d) }
    return (
        <div className="space-y-3">
            <div className="h-14 rounded-xl border-2 border-slate-300 bg-slate-50 flex items-center justify-center text-[28px] font-black tracking-[0.4em] text-slate-900" aria-live="polite">
                {value ? '•'.repeat(value.length) : <span className="text-[15px] tracking-normal font-bold text-slate-400">{tr('pin_placeholder')}</span>}
            </div>
            <div className="grid grid-cols-3 gap-2">
                {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(d => (
                    <button key={d} type="button" onClick={() => press(d)} className="min-h-[60px] rounded-xl border-2 border-slate-200 bg-white text-[22px] font-black active:bg-slate-100">{d}</button>
                ))}
                <button type="button" onClick={() => onChange('')} className="min-h-[60px] rounded-xl border-2 border-slate-200 bg-white text-[14px] font-black">{tr('clear')}</button>
                <button type="button" onClick={() => press('0')} className="min-h-[60px] rounded-xl border-2 border-slate-200 bg-white text-[22px] font-black">0</button>
                <button type="button" onClick={() => onChange(value.slice(0, -1))} className="min-h-[60px] rounded-xl border-2 border-slate-200 bg-white flex items-center justify-center" aria-label={tr('backspace')}><Delete size={20} /></button>
            </div>
        </div>
    )
}

function ManagerPinModal(props: {
    mode: ApprovalMode
    tr: (k: string, o?: Record<string, unknown>) => string
    storeNumber: number
    clientOrderRef: string
    onCancel: () => void
    onChangeMode: (m: ApprovalMode) => void
    onApproved: (approverName: string) => void | Promise<void>
}) {
    const { mode, tr, storeNumber, clientOrderRef, onCancel, onChangeMode, onApproved } = props
    const [pin, setPin] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')

    const submit = async () => {
        if (pin.length < 4 || busy) return
        setBusy(true)
        setError('')
        try {
            if (typeof navigator !== 'undefined' && !navigator.onLine) throw new Error(tr('pin_requires_network'))
            const token = typeof window !== 'undefined' ? window.localStorage.getItem('teg_token') : null
            const authHeaders: Record<string, string> = { 'Content-Type': 'application/json' }
            if (token && token !== 'null' && token !== 'undefined') authHeaders.Authorization = `Bearer ${token}`
            const res = await fetch('/api/gavilan-pos/manager-approval', {
                method: 'POST',
                credentials: 'include',
                headers: authHeaders,
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify({
                    action: 'VERIFY',
                    pin,
                    approvalType: mode.kind === 'DISCOUNT' ? mode.type : 'VOID_ORDER',
                    discountPct: mode.kind === 'DISCOUNT' ? mode.pct : 0,
                    storeNumber,
                    clientOrderId: clientOrderRef,
                    note: mode.kind === 'VOID' ? (mode.isWaste ? 'WASTE' : 'RETURN_TO_STOCK') : null,
                }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`)
            await onApproved(String(data.approverName || ''))
        } catch (e: any) {
            setError(e?.message || 'Error')
            setPin('')
        } finally {
            setBusy(false)
        }
    }

    return (
        <div className="fixed inset-0 z-[80] bg-slate-900/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
            <div className="w-full max-w-sm bg-white rounded-2xl p-5 space-y-4">
                <div className="flex items-center gap-2">
                    <Lock size={18} className="text-slate-700" />
                    <p className="text-[18px] font-black text-slate-900">{mode.kind === 'DISCOUNT' ? tr('manager_approval_discount') : tr('manager_approval_void')}</p>
                </div>
                {mode.kind === 'DISCOUNT' && (
                    <div className="flex flex-wrap gap-2">
                        {(Object.keys(DISCOUNT_PRESETS) as DiscountType[]).flatMap(type => DISCOUNT_PRESETS[type].allowedPcts.map(pct => (
                            <button key={`${type}-${pct}`} type="button" aria-pressed={mode.type === type && mode.pct === pct}
                                onClick={() => onChangeMode({ kind: 'DISCOUNT', type, pct })}
                                className={`min-h-[48px] px-3 rounded-xl border-2 text-[14px] font-black ${mode.type === type && mode.pct === pct ? 'bg-indigo-600 border-indigo-700 text-white' : 'bg-white border-slate-200 text-slate-800'}`}>
                                {tr(`discount_${type.toLowerCase()}`)} {pct}%
                            </button>
                        )))}
                    </div>
                )}
                {mode.kind === 'VOID' && (
                    <div className="flex gap-2">
                        {[true, false].map(w => (
                            <button key={String(w)} type="button" aria-pressed={mode.isWaste === w} onClick={() => onChangeMode({ kind: 'VOID', isWaste: w })}
                                className={`flex-1 min-h-[48px] rounded-xl border-2 text-[14px] font-black ${mode.isWaste === w ? 'bg-rose-600 border-rose-700 text-white' : 'bg-white border-slate-200 text-slate-800'}`}>
                                {w ? tr('void_waste') : tr('void_restock')}
                            </button>
                        ))}
                    </div>
                )}
                <PinPad value={pin} onChange={setPin} tr={tr} />
                {error && <p className="text-[14px] font-bold text-rose-700" role="alert">{error}</p>}
                <div className="flex gap-2">
                    <button type="button" onClick={onCancel} className="flex-1 min-h-[56px] rounded-xl border-2 border-slate-200 font-black">{tr('cancel')}</button>
                    <button type="button" onClick={submit} disabled={pin.length < 4 || busy} className="flex-1 min-h-[56px] rounded-xl bg-red-600 hover:bg-red-700 text-white font-black disabled:opacity-40 cursor-pointer">
                        {busy ? tr('verifying') : tr('authorize')}
                    </button>
                </div>
            </div>
        </div>
    )
}

function PinSetupModal({ tr, onClose, onSaved }: { tr: (k: string, o?: Record<string, unknown>) => string; onClose: () => void; onSaved: (name: string) => void }) {
    const [step, setStep] = useState<1 | 2>(1)
    const [first, setFirst] = useState('')
    const [second, setSecond] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')

    const save = async () => {
        if (first !== second) { setError(tr('pin_mismatch')); setSecond(''); return }
        setBusy(true)
        setError('')
        try {
            const token = typeof window !== 'undefined' ? window.localStorage.getItem('teg_token') : null
            const authHeaders: Record<string, string> = { 'Content-Type': 'application/json' }
            if (token && token !== 'null' && token !== 'undefined') authHeaders.Authorization = `Bearer ${token}`
            const res = await fetch('/api/gavilan-pos/manager-approval', {
                method: 'POST',
                credentials: 'include',
                headers: authHeaders,
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify({ action: 'SET_PIN', pin: first }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`)
            onSaved(String(data.approverName || ''))
        } catch (e: any) {
            setError(e?.message || 'Error')
            setStep(1); setFirst(''); setSecond('')
        } finally {
            setBusy(false)
        }
    }

    return (
        <div className="fixed inset-0 z-[80] bg-slate-900/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
            <div className="w-full max-w-sm bg-white rounded-2xl p-5 space-y-4">
                <p className="text-[18px] font-black text-slate-900">{tr('pin_setup_title')}</p>
                <p className="text-[14px] text-slate-600">{step === 1 ? tr('pin_setup_step1') : tr('pin_setup_step2')}</p>
                {step === 1 ? <PinPad value={first} onChange={setFirst} tr={tr} /> : <PinPad value={second} onChange={setSecond} tr={tr} />}
                {error && <p className="text-[14px] font-bold text-rose-700" role="alert">{error}</p>}
                <div className="flex gap-2">
                    <button type="button" onClick={onClose} className="flex-1 min-h-[56px] rounded-xl border-2 border-slate-200 font-black">{tr('cancel')}</button>
                    {step === 1 ? (
                        <button type="button" onClick={() => setStep(2)} disabled={first.length < 4} className="flex-1 min-h-[56px] rounded-xl bg-red-600 hover:bg-red-700 text-white font-black disabled:opacity-40 cursor-pointer">{tr('next')}</button>
                    ) : (
                        <button type="button" onClick={save} disabled={second.length < 4 || busy} className="flex-1 min-h-[56px] rounded-xl bg-red-600 hover:bg-red-700 text-white font-black disabled:opacity-40 cursor-pointer">{busy ? tr('verifying') : tr('save_pin')}</button>
                    )}
                </div>
            </div>
        </div>
    )
}
