/**
 * @module inventory/orders/page
 * @description Página principal del módulo de Pedidos Automáticos a Bodega.
 *              Diseño de 2 pestañas:
 *              - PEDIDO DEL DÍA: Vista unificada que combina sobrantes + orden calculada
 *                en una sola tabla. El manager ingresa el sobrante inline y ve el pedido
 *                auto-calculado al instante.
 *              - CONFIG SEMANAL: Configuración de BASE (PAR) semanal con tabla de 7 días
 *                editables + PAR Ideal de referencia.
 *
 * @businessRules
 * - FÓRMULA CORE: ORDER = PAR_mañana − Sobrante_hoy
 * - Viernes no lleva BASE; Sábado cubre Sáb+Dom juntos
 * - Redondeos: Papelitos → CEILING(x, 30), Quesadillas → CEILING(x, 4)
 * - Lunes usa Sobrante_Domingo de la semana anterior
 * - Rollover solo si TODOS los items tienen sobrante de Domingo
 * - El día laboral empieza a las 6:00 AM
 * - Items con qb_item_id === 'TRACK_ONLY' aparecen en sección de solo rastreo
 * - Permite forzar el PAR de otro día de la semana (por ejemplo, usar PAR de viernes en otro día) en caso de cierres tempranos, días festivos o eventos de venta especial.
 *
 * @dataFlow
 * - inventory_items (con excel_reference) → items del pedido
 * - inventory_weekly_bases → PAR semanal por tienda/item/semana
 * - inventory_counts → Sobrantes diarios por tienda/item/fecha
 * - inventory_orders + inventory_order_lines → Órdenes guardadas
 * - inventory_par_ideal → PAR de referencia
 * - quickbooks_mappings → QB item IDs para Estimates
 *
 * @notes
 * - [2026-06-24] Reescritura total. Eliminados todos los datos hardcodeados.
 *   Ahora todo viene de la BD. Integración con QuickBooks para Estimates.
 * - [2026-07-01] Rediseño a 2 pestañas (daily_order + weekly_config).
 *   Sobrante inline editable en la tabla del pedido diario.
 * - [2026-07-02] Añadida edición de estimados anteriores en modal responsivo e independiente.
 *   Añadido selector inline de copia de PAR de un día a otro en la configuración semanal.
 * - [2026-09-25] Requiere captura completa de sobrantes antes de generar o enviar Orden Diaria.
 * - [2026-09-25] Piloto Lynwood: oculta la estimación automática hasta cerrar el conteo físico completo.
 * - [2026-09-26] Slauson participa con el mismo conteo ciego y validación shadow.
 * - [2026-09-28] El pedido oficial requiere sobrante físico; la comparación teórica
 *   nunca sustituye el conteo ni añade un colchón fuera del PAR.
 * - [2026-09-28] La sugerencia shadow de tickets se etiqueta como preliminar;
 *   si falla la cobertura de Toast/snapshots, aparece vacía sin afectar el pedido físico.
 * - [2026-10-01] El conteo aparece como capturado solo tras confirmación de DB;
 *   fallos de guardado se muestran al manager sin recalcular el pedido local.
 * - [2026-10-09] Optimización de captura de sobrantes: desacoplamiento de escritura visual
 *   (0ms lag) y persistencia en segundo plano (onBlur + debounce 600ms con flush atómico
 *   antes de enviar/generar). Elimina el congelamiento reportado por los managers al desplazarse hacia abajo.
 * - [2026-11-04] Blindaje de sincronización de sobrantes: auto-reintento silencioso en background (800ms)
 *   ante micro-cortes de red, auto-desvanecimiento de alerta tras 8s, buffer persistente ante fallos
 *   y soporte de respuestas estructuradas sin excepciones que disparen la censura de Next.js en producción.
 * - [2026-11-09] Blindaje integral de Orden de Uniformes → QuickBooks:
 *   * Soporte directo de `?type=uniforms|liquids|daily` al navegar desde `/inventory/uniforms`.
 *   * Unificación de fecha comercial en `America/Los_Angeles` (corte 6:00 AM) vía `getBusinessDate`.
 *   * Persistencia de cancelaciones manuales explícitas (`Adjust = 0`) y ajustes manuales (`Adjust > 0`)
 *     vía `buildPersistableOrderLines`, evitando que `Generar Orden` o recargas borren ajustes manuales.
 *   * Eliminación de falsos positivos de anomalías (`high_leftover`, `zero_critical`) en Uniformes,
 *     bloqueo de signos negativos en `Adjust` (cantidad final exacta >= 0) y catálogo completo en el modal de edición.
 * - [2026-11-10] Upgrades Integrales 1–4 de Orden Diaria:
 *   * `TRACK_ONLY` (Flan, Cheesecake) muestra sobrante teórico sugerido y varianza sin generar pedidos a Bodega.
 *   * Conciliación visible de `Invoice` despachado por La Bodega (`qb_invoice_number`).
 *   * Botón explícito para recalcular `PAR Ideal` dinámico sin alterar `PAR Actual`.
 *   * Modo Operativo de 2 Niveles (`assisted_2tier` vs `shadow_blind`) con pre-llenado de 34 SKU estables,
 *     auditoría rápida de 17 críticos diarios y Ancla Física Dominical obligatoria.
 * - [2026-11-10] Modo Definitivo `'auto_order_visible'` habilitado en las 15 sucursales:
 *   * Muestra desde el primer instante el sobrante del sistema y la Orden Calculada a QuickBooks en los 51 SKU sin candados `'🔒'`.
 *   * Sin validación bloqueante: si el asistente o manager captura su sobrante físico, ese conteo físico manda al 100% de inmediato; los ítems no editados quedan respaldados automáticamente por el cálculo del sistema (`AUTO_CYCLE_V2`).
 * - [2026-11-11] Blindaje integral de `handleCopyDayPar` y alertas visuales de captura:
 *   * Elimina el destino destructivo por defecto (`'all'` / `'Domingo'`) en `orderType === 'daily'`, exige selección explícita (`copyTgtDay = ''`), ofrece `'weekdays'` (`Lun–Mié`), advierte al sobrescribir `Viernes`/`Sábado (Sáb+Dom)`, respeta días bloqueados (`isLocked`) y sincroniza `nextWeekBases` (100% bilingüe i18n).
 *   * Sincroniza la exclusión de `isTrackOnlyOrderItem` (`Flan`, `Cheesecake`) en los chips inline de anomalías (`isHighLeftover`, `isHighAdjust`, `isHighFinal`).
 *   * Corrige el sufijo de `Costo (QB)` a `/ empaque` (evitando mostrar `/ pza` o `/ lb` de receta) y muestra recordatorio visual `📦 Contar PAQUETES` en empaques multipieza (ej. `Queso Tortas/platos/Desayuno`).
 *   * Renombra la columna `🤖 Sugerido` a `🤖 Sobrante Teórico` (`Theoretical Leftover`) en encabezados, botones de columnas y guía `(i)` para distinguirla claramente de la cantidad a pedir.
 * - [2026-12-01] Blindaje Integral Post-Auditoría (4 arreglos):
 *   * Modal de Edición ahora persiste sobrantes editados directamente en `inventory_counts` (`manualLeftoverUpdates`) como conteo manual antes de guardar/enviar a QB y jamás los pisa con `AUTO_CYCLE_V2`.
 *   * Eliminada race condition en `commitLeftoverSave` / `flushPendingLeftoverSaves`: promesas en vuelo rastreadas y secuenciadas por `itemId` (`inFlightLeftoverSaves`, `leftoverSaveVersionRef`) + flush al desmontar.
 *   * UI transparente para filas `AUTO_CYCLE_V2`: excluidas de `capturedToday`/`capturedSunday`, diferenciadas en azul celeste con badge `AUTO` y botón `✓` para verificación física en 1 clic.
 *   * Guardrail anti-"Ceros Masivos" (`>= 3` proteínas críticas o `>= 10` insumos en 0) con checkbox de confirmación explícita en el modal de anomalías y confirmación en Modal de Edición.
 * - [2026-11-23] Corrección `60x` de costo unitario en `Papelito Para Torta` (pedido por piezas frente a caja de 60) y Banner de Balance de Control de Porciones para Carne Asada y las 8 proteínas críticas.
 */
'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import {
    Package, ClipboardList, ShoppingCart, BarChart3,
    ArrowLeft, ArrowRight, ArrowRightLeft, Copy, Save, Send, RefreshCcw,
    Check, X, Link, AlertTriangle, ChevronDown, Download, Info, Trash2, Printer, Eye, EyeOff
} from 'lucide-react'
import {
    fetchOrderableItems, fetchAllInventoryItems, fetchWeeklyData,
    calculateDailyOrder, updateWeeklyBase, updateDailyLeftover,
    clonePreviousWeekBases, copyFromParIdeal, recalculateParIdeal, linkExcelItem,
    saveOrderDraft, executeWeekRollover, fetchAnalysisData,
    saveWeeklyBases, saveSingleItemWeeklyBase, fetchMappedItems, fetchHistoryData,
    fetchInventoryPilotSession, finalizeInventoryPilotCount,
    setStoreInventoryAutomationMode, applyAssistedCycleCountPrefill,
    type InventoryPilotSession,
    type OrderType
} from './actions'
import {
    getMonday, getBusinessDate, getBusinessMonday, addDays,
    isTrackOnlyOrderItem,
    resolveEffectiveOrderLineQty, buildPersistableOrderLines, evaluateOrderAnomalies,
    type OrderableItem, type WeeklyBaseRecord, type ParIdealRecord,
    type CalculatedOrderLine, type OrderAnomaly
} from './utils'
import type { InventoryAutomationMode } from '@/lib/inventory/automation-pilot'
import { ACTIVE_PROTEIN_IDS, MEAT_DEFAULT_BAG_LBS, type ActiveProteinKey } from '@/lib/inventory/meat-allocation'
import { useAuth } from '@/components/ProtectedRoute'
import { createClient } from '@/lib/supabase-client'
import PilotComparisonModal from '@/components/PilotComparisonModal'
import StoreTransferModal from '@/components/inventory/StoreTransferModal'
import { useLanguage } from '@/lib/i18n'

// ============================================================================
// HELPERS
// ============================================================================
function getLocalBusinessDate(d: Date = new Date()): string {
    return getBusinessDate(d)
}

const ORDER_PROTEIN_ID_TO_KEY = new Map<string, ActiveProteinKey>(
    (Object.entries(ACTIVE_PROTEIN_IDS) as Array<[ActiveProteinKey, string]>).map(([k, id]) => [id, k])
)

/**
 * `Papelito Para Torta` (`fb83420e-...`, QB ID `540`, SKU `271W`) se factura en catálogo como Caja de 60 (`$28.80`/`$34.80`),
 * pero en Orden Diaria se cuenta y pide en piezas individuales (`ceiling_30`).
 */
function isPapelitoPieceOrderLine(line: {
    inventory_item_id?: string | null
    qb_item_id?: string | null
    item_name?: string | null
}): boolean {
    if (line.inventory_item_id === 'fb83420e-8c32-4e85-a29d-e74de2055807') return true
    if (String(line.qb_item_id || '').trim() === '540') return true
    return /papelito\s*para\s*torta/i.test(String(line.item_name || ''))
}

function resolveEffectiveOrderUnitCost(line: {
    inventory_item_id?: string | null
    qb_item_id?: string | null
    item_name?: string | null
    purchase_unit_cost?: number | null
}): number {
    const rawCost = Number(line.purchase_unit_cost ?? 0)
    if (!Number.isFinite(rawCost) || rawCost <= 0) return 0
    if (isPapelitoPieceOrderLine(line) && rawCost > 5) {
        return rawCost / 60
    }
    return rawCost
}

// ============================================================================
// TYPES
// ============================================================================
type TabId = 'daily_order' | 'weekly_config' | 'history' | 'leftovers' | 'analysis'
export type { OrderAnomaly }

const WEEK_DAYS = [
    { key: 'mon', baseField: 'mon_par', offset: 0 },
    { key: 'tue', baseField: 'tue_par', offset: 1 },
    { key: 'wed', baseField: 'wed_par', offset: 2 },
    { key: 'thu', baseField: 'thu_par', offset: 3 },
    { key: 'fri', baseField: 'fri_par', offset: 4 },
    { key: 'sat', baseField: 'sat_par', offset: 5 },
    { key: 'sun', baseField: 'sun_par', offset: 6 },
]

function getTrafficLight(pct: number, isSaturday: boolean) {
    if (isSaturday) {
        // Sábado: ≥40% = rojo, 15-40% = verde, <15% = amarillo
        if (pct >= 40) return { bg: 'bg-red-50', text: 'text-red-600', border: 'border-red-200', label: '⬇️' }
        if (pct >= 15) return { bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200', label: '✅' }
        return { bg: 'bg-amber-50', text: 'text-amber-600', border: 'border-amber-200', label: '⬆️' }
    }
    // L-V: ≥60% = rojo, 20-60% = verde, <20% = amarillo
    if (pct >= 60) return { bg: 'bg-red-50', text: 'text-red-600', border: 'border-red-200', label: '⬇️' }
    if (pct >= 20) return { bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200', label: '✅' }
    return { bg: 'bg-amber-50', text: 'text-amber-600', border: 'border-amber-200', label: '⬆️' }
}

// ============================================================================
// COMPONENT
// ============================================================================
const supabase = createClient()

export default function InventoryOrdersPage() {
    const { user } = useAuth()
    const { t, language } = useLanguage()

    // --- State ---
    const [activeMonday, setActiveMonday] = useState<string>(getBusinessMonday(new Date()))
    const [stores, setStores] = useState<any[]>([])
    const [storeId, setStoreId] = useState('')
    const [activeTab, setActiveTab] = useState<TabId>('daily_order')
    const [orderType, setOrderType] = useState<OrderType>('daily')
    const [loading, setLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [hasBaseChanges, setHasBaseChanges] = useState(false)
    const [savingPar, setSavingPar] = useState(false)
    const [weeklyRightView, setWeeklyRightView] = useState<'leftovers' | 'par_ideal'>('leftovers')
    const lastSyncedKeyRef = useRef('')
    const loadedContextKeyRef = useRef('')

    // Hidratar `?type=uniforms|liquids|daily` al abrir desde módulos hermanos (ej. /inventory/uniforms)
    useEffect(() => {
        if (typeof window === 'undefined') return
        const requestedType = new URLSearchParams(window.location.search).get('type')
        if (requestedType === 'uniforms' || requestedType === 'liquids' || requestedType === 'daily') {
            setOrderType(requestedType)
        }
    }, [])

    // Order entry safeguards state
    const [anomalyModal, setAnomalyModal] = useState<{
        open: boolean
        anomalies: OrderAnomaly[]
        pendingAction: 'generate' | 'qb' | null
    }>({ open: false, anomalies: [], pendingAction: null })
    const [massZeroConfirmed, setMassZeroConfirmed] = useState(false)
    const [qbAuthRequired, setQbAuthRequired] = useState(false)

    // Data
    const [items, setItems] = useState<OrderableItem[]>([])
    const [allItems, setAllItems] = useState<any[]>([])
    const [bases, setBases] = useState<Record<string, WeeklyBaseRecord>>({})
    const [nextWeekBases, setNextWeekBases] = useState<Record<string, WeeklyBaseRecord>>({})
    const [originalBases, setOriginalBases] = useState<Record<string, WeeklyBaseRecord>>({})
    const [parIdeal, setParIdeal] = useState<Record<string, ParIdealRecord>>({})
    const [counts, setCounts] = useState<Record<string, Record<string, number>>>({})
    const [countSources, setCountSources] = useState<Record<string, Record<string, 'manual' | 'auto_cycle_v2'>>>({})
    const [orderLines, setOrderLines] = useState<CalculatedOrderLine[]>([])
    const [adjustments, setAdjustments] = useState<Record<string, number | string>>({})
    const [orders, setOrders] = useState<any[]>([])
    const [analysisData, setAnalysisData] = useState<any>(null)
    const [pilotSession, setPilotSession] = useState<InventoryPilotSession>({
        enabled: false, schemaReady: true, status: 'counting', lines: []
    })
    const [closingPilotCount, setClosingPilotCount] = useState(false)
    const [showPilotComparisonModal, setShowPilotComparisonModal] = useState(false)
    const [recalculatingParIdeal, setRecalculatingParIdeal] = useState(false)
    const [switchingAutomationMode, setSwitchingAutomationMode] = useState(false)
    const [prefillingCycle, setPrefillingCycle] = useState(false)
    const [refreshingToast, setRefreshingToast] = useState(false)
    const skipNextCalcEffectRef = useRef(false)

    // Timers, promesas en vuelo y buffer ordenado para guardado optimista no bloqueante de sobrantes
    const leftoverDebounceTimers = useRef<Record<string, NodeJS.Timeout>>({})
    const pendingLeftoverSaves = useRef<Record<string, { dateStr: string; value: number | null }>>({})
    const inFlightLeftoverSaves = useRef<Record<string, Promise<boolean>>>({})
    const leftoverSaveVersionRef = useRef<Record<string, number>>({})
    const activeSaveCountRef = useRef(0)
    const storeIdRef = useRef(storeId)
    storeIdRef.current = storeId
    const [leftoverSyncError, setLeftoverSyncError] = useState<string | null>(null)

    // Emergency / extraordinary items states
    const [mappedItems, setMappedItems] = useState<any[]>([])
    const [extraordinarySearch, setExtraordinarySearch] = useState('')
    const [showExtraordinaryDropdown, setShowExtraordinaryDropdown] = useState(false)

    // Linking modal
    const [linkModal, setLinkModal] = useState<{ open: boolean; excelName: string }>({ open: false, excelName: '' })
    const [selectedItemId, setSelectedItemId] = useState('')
    const [searchTerm, setSearchTerm] = useState('')
    const [showIdealInfo, setShowIdealInfo] = useState(false)
    const [showInfoModal, setShowInfoModal] = useState(false)
    const [showTransferModal, setShowTransferModal] = useState(false)
    const [deletingOrderId, setDeletingOrderId] = useState<string | null>(null)

    // QB sending state
    const [sendingToQb, setSendingToQb] = useState(false)
    const [syncingQb, setSyncingQb] = useState(false)
    const [orderNotes, setOrderNotes] = useState('')
    const [overrideDayField, setOverrideDayField] = useState<string>('auto')
    const [selectedOrderDate, setSelectedOrderDate] = useState<string>(() => getLocalBusinessDate(new Date()))
    const [copySrcDay, setCopySrcDay] = useState<string>('mon_par')
    const [copyTgtDay, setCopyTgtDay] = useState<string>('')
    const [parBoostPercent, setParBoostPercent] = useState<number>(0)

    const [champurradoForecast, setChampurradoForecast] = useState<any>(null)

    useEffect(() => {
        if (!storeId) return
        let isMounted = true
        fetch(`/api/inventory/champurrado-forecast?storeId=${storeId}`)
            .then(res => res.json())
            .then(data => {
                if (isMounted && !data.error) {
                    setChampurradoForecast(data)
                }
            })
            .catch(console.error)
        return () => { isMounted = false }
    }, [storeId])

    const renderItemName = (name: string, className: string = "font-semibold") => {
        if (!name) return name;
        const isChampurrado = name.toLowerCase().includes('champurrado')
        
        if (!isChampurrado || !champurradoForecast) return <span className={className}>{name}</span>;

        const gallons = champurradoForecast.suggested_daily_gallons ?? 0
        const years = champurradoForecast.historical_years_count ?? 0
        const confidence = champurradoForecast.confidence ?? 'NONE'

        // No mostrar sugerencia si no hay datos útiles
        if (confidence === 'NONE' || gallons <= 0) return <span className={className}>{name}</span>;

        const confColor = confidence === 'HIGH' ? 'text-emerald-600' : confidence === 'MEDIUM' ? 'text-amber-600' : 'text-red-600'

        return (
            <div className="flex flex-col">
                <span className={className}>{name}</span>
                <span className={`text-[10px] ${confColor} font-semibold leading-tight mt-0.5`}>
                    ☕ ~{gallons} gal/día ({years} {language === 'es' ? (years === 1 ? 'año' : 'años') : (years === 1 ? 'yr' : 'yrs')})
                </span>
            </div>
        )
    }

    // Computed
    const todayStr = getLocalBusinessDate(new Date())
    const isCurrentWeek = activeMonday === getMonday(new Date(todayStr + 'T12:00:00'))

    // Edit modal states for past estimates
    const [editModal, setEditModal] = useState<{ open: boolean; order: any | null }>({ open: false, order: null })
    const [modalLines, setModalLines] = useState<any[]>([])
    const [modalNotes, setModalNotes] = useState('')
    const [savingModal, setSavingModal] = useState(false)
    const [modalReadOnly, setModalReadOnly] = useState(false)
    const [modalExtraSearch, setModalExtraSearch] = useState('')
    const [showModalExtraDropdown, setShowModalExtraDropdown] = useState(false)
    const [isLiveSaving, setIsLiveSaving] = useState(false)

    // Column visibility toggles (with localStorage persistence)
    const [showParIdealCol, setShowParIdealCol] = useState<boolean>(() => {
        if (typeof window !== 'undefined') {
            const saved = localStorage.getItem('teg_show_par_ideal_col')
            return saved !== null ? JSON.parse(saved) : true
        }
        return true
    })

    const [showSuggestedCol, setShowSuggestedCol] = useState<boolean>(() => {
        if (typeof window !== 'undefined') {
            const saved = localStorage.getItem('teg_show_suggested_col')
            return saved !== null ? JSON.parse(saved) : true
        }
        return true
    })

    const toggleParIdealCol = () => {
        setShowParIdealCol(prev => {
            const next = !prev
            if (typeof window !== 'undefined') {
                localStorage.setItem('teg_show_par_ideal_col', JSON.stringify(next))
            }
            return next
        })
    }

    const toggleSuggestedCol = () => {
        setShowSuggestedCol(prev => {
            const next = !prev
            if (typeof window !== 'undefined') {
                localStorage.setItem('teg_show_suggested_col', JSON.stringify(next))
            }
            return next
        })
    }

    // History tab state
    const [historyMonday, setHistoryMonday] = useState<string>(getBusinessMonday(new Date()))
    const [historyOrders, setHistoryOrders] = useState<any[]>([])
    const [historyCounts, setHistoryCounts] = useState<Record<string, Record<string, number>>>({})
    const [historyBases, setHistoryBases] = useState<Record<string, any>>({})
    const [historyLoading, setHistoryLoading] = useState(false)
    const [sendingModal, setSendingModal] = useState(false)

    const weekDays = WEEK_DAYS.map(d => ({
        ...d,
        dateStr: addDays(activeMonday, d.offset),
        label: t(`bodegaOrders.${d.key}`),
    }))

    // --- Load stores ---
    const isSuper = ['admin', 'supervisor'].includes(user?.role?.toLowerCase() || '')
    useEffect(() => {
        const fetchStores = async () => {
            const { data } = await supabase.from('stores').select('id, name').eq('is_active', true).order('name')
            if (data) {
                // Admins/Supervisors ven todas las tiendas; managers/assistants solo ven su(s) tienda(s) asignada(s)
                let filteredStores = data
                if (!isSuper && user) {
                    const userStoreIds: string[] = []
                    if (user.store_id) userStoreIds.push(String(user.store_id))
                    if (user.store_ids?.length) user.store_ids.forEach(sid => { if (!userStoreIds.includes(String(sid))) userStoreIds.push(String(sid)) })
                    if (userStoreIds.length > 0) {
                        filteredStores = data.filter(s => userStoreIds.includes(String(s.id)))
                    }
                }
                const sortedFiltered = sortStoresAlphabetically(
                    filteredStores.map((s: any) => ({ ...s, name: formatStoreDisplayName(s.name) })),
                    (s: any) => s.name
                )
                setStores(sortedFiltered)
                if (!isSuper && user?.store_id) {
                    setStoreId(user.store_id)
                } else {
                    const saved = localStorage.getItem('teg_preparador_store')
                    if (saved && filteredStores.find(s => s.id == saved)) setStoreId(saved)
                    else if (filteredStores.length > 0) setStoreId(filteredStores[0].id)
                }
            }
        }
        if (user !== undefined) fetchStores()
    }, [user])

    const overrideDayFieldRef = useRef(overrideDayField)
    overrideDayFieldRef.current = overrideDayField
    const parBoostPercentRef = useRef(parBoostPercent)
    parBoostPercentRef.current = parBoostPercent

    // --- Load all data ---
    const loadData = useCallback(async () => {
        if (!storeId) return
        setLoading(true)
        try {
            // 1. Cargar inmediatamente los datos locales desde la base de datos (Supabase)
            const [orderableItems, allInvItems, mappedInvItems, weekData, currentPilotSession] = await Promise.all([
                fetchOrderableItems(storeId, orderType),
                fetchAllInventoryItems(),
                fetchMappedItems(),
                fetchWeeklyData(storeId, activeMonday, orderType),
                fetchInventoryPilotSession(storeId, selectedOrderDate, orderType),
            ])
            setItems(orderableItems)
            setAllItems(allInvItems)
            setMappedItems(mappedInvItems)
            setBases(weekData.bases)
            setNextWeekBases((weekData as any).nextWeekBases || {})
            setOriginalBases(JSON.parse(JSON.stringify(weekData.bases || {})))
            setParIdeal(weekData.parIdeal)
            setCounts(weekData.counts)
            setCountSources((weekData as any).countSources || {})
            setOrders(weekData.orders)
            setPilotSession(currentPilotSession)
            setHasBaseChanges(false)

            // Pre-cargar notas y ajustes de la orden de hoy
            const todayOrder = weekData.orders?.find((o: any) => o.order_date === selectedOrderDate)
            const contextKey = `${storeId}_${orderType}_${selectedOrderDate}`
            const isNewContext = loadedContextKeyRef.current !== contextKey
            loadedContextKeyRef.current = contextKey

            // Extract extraordinary lines saved in database
            const extraordinarySavedLines: CalculatedOrderLine[] = []
            if (todayOrder && todayOrder.inventory_order_lines) {
                const templateItemIds = new Set(orderableItems.map(i => i.id))
                todayOrder.inventory_order_lines.forEach((l: any) => {
                    if (!templateItemIds.has(l.inventory_item_id)) {
                        const itemMeta = mappedInvItems.find(mi => mi.id === l.inventory_item_id)
                        extraordinarySavedLines.push({
                            inventory_item_id: l.inventory_item_id,
                            item_name: itemMeta?.name || `Product #${l.inventory_item_id}`,
                            unit_description: itemMeta?.order_unit_description || itemMeta?.unit_type || 'Unit',
                            par_value: l.par_value || 0,
                            par_ideal_value: 0,
                            leftover_value: l.leftover_value,
                            calculated_qty: l.calculated_qty || 0,
                            adjusted_qty: l.adjusted_qty ?? undefined,
                            rounding_rule: 'none',
                            qb_item_id: itemMeta?.qb_item_id || l.qb_item_id || 'UNKNOWN',
                            is_extraordinary: true
                        })
                    }
                })
            }

            const savedAdjustments: Record<string, number> = {}
            todayOrder?.inventory_order_lines?.forEach((l: any) => {
                if (l.adjusted_qty !== null && l.adjusted_qty !== undefined) {
                    savedAdjustments[l.inventory_item_id] = Number(l.adjusted_qty)
                }
            })

            if (isNewContext) {
                setOrderNotes(todayOrder?.notes || '')
                setAdjustments(savedAdjustments)
            } else {
                // Preservar ajustes manuales y notas aún no guardados durante refrescos del mismo contexto
                setOrderNotes(prev => prev || todayOrder?.notes || '')
                setAdjustments(prev => ({ ...savedAdjustments, ...prev }))
            }

            // Calcular siempre la orden para la fecha seleccionada
            const lines = await calculateDailyOrder(
                storeId, selectedOrderDate, orderableItems,
                weekData.bases, weekData.counts, activeMonday,
                weekData.parIdeal, overrideDayFieldRef.current, parBoostPercentRef.current,
                orderType, (weekData as any).nextWeekBases, (weekData as any).countSources
            )
            // Si hay una sesión de piloto revelada para esta fecha, combinar sus líneas guardadas
            // para que el usuario siempre vea los valores teóricos y varianzas fijadas al cerrar el conteo
            if (currentPilotSession?.status === 'revealed' && currentPilotSession.lines?.length && currentPilotSession.automationMode !== 'auto_order_visible') {
                const pilotMap = new Map(currentPilotSession.lines.map((pl: any) => [pl.inventory_item_id, pl]))
                lines.forEach(line => {
                    const pl = pilotMap.get(line.inventory_item_id)
                    if (pl) {
                        if (pl.automatic_leftover !== null && pl.automatic_leftover !== undefined) {
                            line.suggested_leftover = pl.automatic_leftover
                        }
                        if (pl.variance !== null && pl.variance !== undefined) {
                            line.variance = pl.variance
                        }
                        if (pl.automatic_order_qty !== null && pl.automatic_order_qty !== undefined) {
                            line.suggested_order_qty = pl.automatic_order_qty
                        }
                        (line as any).tolerance_value = pl.tolerance_value
                        (line as any).within_tolerance = pl.within_tolerance
                    }
                })
                setShowSuggestedCol(true)
            } else if (currentPilotSession?.automationMode === 'auto_order_visible') {
                setShowSuggestedCol(true)
            }

            if (isNewContext) {
                setOrderLines([...lines, ...extraordinarySavedLines])
            } else {
                setOrderLines(prev => {
                    const savedExtraIds = new Set(extraordinarySavedLines.map(e => e.inventory_item_id))
                    const unsavedExtra = prev.filter(l => l.is_extraordinary && !savedExtraIds.has(l.inventory_item_id))
                    return [...lines, ...extraordinarySavedLines, ...unsavedExtra]
                })
            }

            // 2. Apagar el spinner de carga de inmediato (marcando skipNextCalcEffectRef para evitar doble llamada al hidratar)
            skipNextCalcEffectRef.current = true
            setLoading(false)

            // 3. Lanzar la sincronización en segundo plano con QuickBooks Online sin bloquear al usuario
            const syncKey = `${storeId}_${orderType}_${activeMonday}`
            if (syncKey !== lastSyncedKeyRef.current) {
                fetch('/api/inventory/sync-quickbooks', { method: 'POST' })
                    .then(async (res) => {
                        const data = await res.json()
                        if (res.status === 401 || data.reauth_url) {
                            setQbAuthRequired(true)
                        } else {
                            setQbAuthRequired(false)
                            lastSyncedKeyRef.current = syncKey
                            
                            // Si el sync actualizó templates, empaques o concilió Invoices de Bodega, recargar silenciosamente
                            if (data.templates_updated > 0 || data.items_updated > 0) {
                                console.log('[QB-Sync] Cambios en QB detectados en segundo plano. Recargando items...');
                                const [freshItems, freshAllItems, freshMapped] = await Promise.all([
                                    fetchOrderableItems(storeId, orderType),
                                    fetchAllInventoryItems(),
                                    fetchMappedItems()
                                ])
                                setItems(freshItems)
                                setAllItems(freshAllItems)
                                setMappedItems(freshMapped)
                            }
                            if (data.invoiceReconciliation?.reconciled > 0) {
                                const freshWeek = await fetchWeeklyData(storeId, activeMonday, orderType)
                                setOrders(freshWeek.orders)
                            }
                        }
                    })
                    .catch((e) => {
                        console.error('[QB-Sync] Error en la sincronización en segundo plano:', e)
                    })
            }
        } catch (error) {
            console.error('Error loading data:', error)
            setLoading(false)
        }
    }, [storeId, activeMonday, selectedOrderDate, orderType])

    useEffect(() => { loadData() }, [loadData])

    // Recalcular orden únicamente cuando cambia overrideDayField o parBoostPercent (evita duplicar el cálculo inicial de loadData).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => {
        if (loading) return
        if (skipNextCalcEffectRef.current) {
            skipNextCalcEffectRef.current = false
            return
        }
        if (storeId && items.length > 0 && bases && Object.keys(bases).length > 0) {
            calculateDailyOrder(
                storeId, selectedOrderDate, items,
                bases, counts, activeMonday,
                parIdeal, overrideDayField, parBoostPercent,
                orderType, nextWeekBases, countSources
            ).then(newLines => {
                setOrderLines(prev => {
                    const prevExtraordinary = prev.filter(l => l.is_extraordinary)
                    return [...newLines, ...prevExtraordinary]
                })
            })
        }
    }, [loading, overrideDayField, parBoostPercent])

    // Load analysis data when tab switches
    useEffect(() => {
        if (activeTab === 'analysis' && storeId && !analysisData) {
            fetchAnalysisData(storeId).then(setAnalysisData)
        }
    }, [activeTab, storeId, analysisData])

    // Load history/leftovers data function
    const loadHistoryData = useCallback(async () => {
        if (!storeId) return
        setHistoryLoading(true)
        try {
            const result = await fetchHistoryData(storeId, historyMonday)
            setHistoryOrders(result.orders)
            setHistoryCounts(result.counts)
            setHistoryBases(result.bases)
        } catch (e) {
            console.error('Error loading history data:', e)
        } finally {
            setHistoryLoading(false)
        }
    }, [storeId, historyMonday])

    useEffect(() => {
        if (!storeId || (activeTab !== 'history' && activeTab !== 'leftovers')) return
        loadHistoryData()
    }, [activeTab, storeId, historyMonday, loadHistoryData])

    // Limpieza de temporizadores de autoguardado al desmontar componente (despachando pendientes para no perder el último tecleo)
    useEffect(() => {
        return () => {
            Object.values(leftoverDebounceTimers.current).forEach(clearTimeout)
            leftoverDebounceTimers.current = {}
            const activeStore = storeIdRef.current
            const remaining = { ...pendingLeftoverSaves.current }
            pendingLeftoverSaves.current = {}
            if (activeStore) {
                for (const [itemId, pending] of Object.entries(remaining)) {
                    void updateDailyLeftover(activeStore, itemId, pending.dateStr, pending.value).catch(() => {})
                }
            }
        }
    }, [])

    // Auto-desvanecimiento de la alerta de sincronización tras 8s para no alarmar innecesariamente al manager
    useEffect(() => {
        if (!leftoverSyncError) return
        const timer = setTimeout(() => {
            setLeftoverSyncError(null)
        }, 8000)
        return () => clearTimeout(timer)
    }, [leftoverSyncError])

    // --- Edit Modal Handlers ---
    async function handleOpenEditModal(order: any) {
        // Determinar si el pedido es de hoy (editable) o de otro día (solo consulta)
        const isEditable = order.order_date === todayStr
        const modalOrderType: OrderType = order.order_type || 'daily'
        setModalReadOnly(!isEditable)
        setEditModal({ open: true, order })
        setModalNotes(order.notes || '')
        setModalExtraSearch('')
        setShowModalExtraDropdown(false)

        const rawSavedLines = Array.isArray(order.inventory_order_lines) ? order.inventory_order_lines : []
        const mapSavedLine = (line: any, isExtra = false) => {
            const item = allItems.find(i => i.id === line.inventory_item_id) || mappedItems.find(mi => mi.id === line.inventory_item_id)
            return {
                ...line,
                item_name: item?.name || 'Insumo Desconocido',
                unit_description: item?.order_unit_description || item?.unit_type || '',
                qb_item_id: item?.qb_item_id || null,
                purchase_unit_cost: item?.purchase_unit_cost,
                unit_measure: item?.unit_measure,
                order_rounding_rule: (item as any)?.order_rounding_rule || 'none',
                is_extraordinary: isExtra
            }
        }

        if (!isEditable) {
            const positiveSaved = rawSavedLines.filter((l: any) => Number(l.final_qty ?? l.adjusted_qty ?? l.calculated_qty ?? 0) > 0)
            const displaySaved = positiveSaved.length > 0 ? positiveSaved : rawSavedLines
            setModalLines(displaySaved.map((l: any) => mapSavedLine(l, false)))
            return
        }

        // Mostrar primero las líneas guardadas al instante y enriquecer con el catálogo completo del tipo de orden
        setModalLines(rawSavedLines.map((l: any) => mapSavedLine(l, false)))

        if (!storeId) return
        try {
            const modalWeekMonday = order.week_start_date || getMonday(order.order_date)
            const [tplItems, tplWeekData] = await Promise.all([
                fetchOrderableItems(storeId, modalOrderType),
                fetchWeeklyData(storeId, modalWeekMonday, modalOrderType)
            ])
            const calcLines = await calculateDailyOrder(
                storeId,
                order.order_date,
                tplItems,
                tplWeekData.bases,
                tplWeekData.counts,
                modalWeekMonday,
                tplWeekData.parIdeal,
                'auto',
                0,
                modalOrderType,
                (tplWeekData as any).nextWeekBases,
                (tplWeekData as any).countSources
            )
            const orderableTplLines = calcLines.filter(cl => cl.qb_item_id && cl.qb_item_id !== 'TRACK_ONLY')
            const savedLineMap = new Map<string, any>(rawSavedLines.map((l: any) => [l.inventory_item_id, l]))
            const templateIds = new Set(orderableTplLines.map(cl => cl.inventory_item_id))

            const mergedModalLines: any[] = orderableTplLines.map(cl => {
                const saved = savedLineMap.get(cl.inventory_item_id)
                const tplMeta = tplItems.find(ti => ti.id === cl.inventory_item_id)
                return {
                    id: saved?.id || `tpl-${cl.inventory_item_id}`,
                    order_id: order.id,
                    inventory_item_id: cl.inventory_item_id,
                    item_name: cl.item_name,
                    unit_description: cl.unit_description || '',
                    qb_item_id: cl.qb_item_id || null,
                    purchase_unit_cost: cl.purchase_unit_cost,
                    unit_measure: cl.unit_measure,
                    order_rounding_rule: tplMeta?.order_rounding_rule || cl.rounding_rule || 'none',
                    par_value: saved?.par_value ?? cl.par_value,
                    leftover_value: modalOrderType === 'uniforms'
                        ? (cl.leftover_value ?? saved?.leftover_value ?? 0)
                        : (saved?.leftover_value ?? cl.leftover_value),
                    effective_leftover: saved?.leftover_value ?? cl.effective_leftover ?? cl.leftover_value ?? null,
                    count_source: cl.count_source ?? null,
                    effective_source: cl.count_source === 'auto_cycle_v2'
                        ? 'auto_cycle_v2'
                        : saved?.leftover_value !== null && saved?.leftover_value !== undefined
                            ? 'manual'
                            : (cl.effective_source || 'none'),
                    modalLeftoverDirty: false,
                    suggested_leftover: cl.suggested_leftover ?? null,
                    calculated_qty: saved?.calculated_qty ?? cl.calculated_qty,
                    adjusted_qty: saved && saved.adjusted_qty !== null && saved.adjusted_qty !== undefined
                        ? Number(saved.adjusted_qty)
                        : null,
                    is_extraordinary: false
                }
            })

            rawSavedLines.forEach((saved: any) => {
                if (!templateIds.has(saved.inventory_item_id)) {
                    mergedModalLines.push(mapSavedLine(saved, true))
                }
            })

            setModalLines(mergedModalLines)
        } catch (err) {
            console.error('Error hydrating full template in Edit Modal:', err)
        }
    }

    function handleModalLeftoverChange(itemId: string, value: string) {
        if (value !== '' && !/^\d*\.?\d*$/.test(value)) return
        const numVal = value === '' ? null : (parseFloat(value) || 0)
        setModalLines(prev => prev.map(line => {
            if (line.inventory_item_id !== itemId) return line
            const fallbackAuto = numVal === null && line.suggested_leftover !== null && line.suggested_leftover !== undefined
                ? Number(line.suggested_leftover)
                : null
            const effectiveVal = numVal !== null ? numVal : fallbackAuto
            const orderBase = effectiveVal === null ? 0 : Math.max(0, line.par_value - effectiveVal)
            const roundingRule = line.order_rounding_rule || items.find(item => item.id === itemId)?.order_rounding_rule
            const calculatedQty = effectiveVal === null
                ? 0
                : roundingRule === 'ceiling_60' ? Math.ceil(orderBase / 60) * 60
                : roundingRule === 'ceiling_30' ? Math.ceil(orderBase / 30) * 30
                : roundingRule === 'ceiling_4' ? Math.ceil(orderBase / 4) * 4
                : Math.round(orderBase)
            return {
                ...line,
                leftover_value: numVal,
                effective_leftover: effectiveVal,
                count_source: numVal !== null ? 'manual' : null,
                effective_source: numVal !== null ? 'manual' : (effectiveVal !== null ? 'system_auto' : 'none'),
                modalLeftoverDirty: true,
                calculated_qty: calculatedQty
            }
        }))
    }

    function handleModalAdjustmentChange(itemId: string, value: string) {
        if (value !== '' && !/^\d*\.?\d*$/.test(value)) return
        setModalLines(prev => prev.map(line => {
            if (line.inventory_item_id !== itemId) return line
            return { ...line, adjusted_qty: value === '' ? null : value }
        }))
    }

    function buildModalSubmissionPayload(modalOrderType: OrderType, modalOrderDate: string) {
        const modalAdjustmentsMap: Record<string, number | string> = {}
        const modalCountsMap: Record<string, Record<string, number>> = {}
        const modalSourcesMap: Record<string, Record<string, 'manual' | 'auto_cycle_v2'>> = {}
        const manualLeftoverUpdates: Array<{ inventory_item_id: string; quantity_on_hand: number | null }> = []

        modalLines.forEach((l: any) => {
            if (l.adjusted_qty !== null && l.adjusted_qty !== undefined && l.adjusted_qty !== '') {
                modalAdjustmentsMap[l.inventory_item_id] = l.adjusted_qty
            }
            if (l.leftover_value !== null && l.leftover_value !== undefined && Number.isFinite(Number(l.leftover_value))) {
                modalCountsMap[l.inventory_item_id] = { [modalOrderDate]: Number(l.leftover_value) }
                modalSourcesMap[l.inventory_item_id] = {
                    [modalOrderDate]: l.count_source === 'auto_cycle_v2' ? 'auto_cycle_v2' : 'manual',
                }
            }
            if (modalOrderType !== 'uniforms' && l.modalLeftoverDirty && !l.is_extraordinary) {
                manualLeftoverUpdates.push({
                    inventory_item_id: l.inventory_item_id,
                    quantity_on_hand: l.leftover_value === null || l.leftover_value === undefined
                        ? null
                        : Number(l.leftover_value),
                })
            }
        })

        const hardCapErr = validateHardCaps(modalLines as CalculatedOrderLine[], modalAdjustmentsMap)
        if (hardCapErr) {
            return {
                error: hardCapErr,
                persistableLines: [],
                positiveCount: 0,
                manualLeftoverUpdates: [],
                massZeroAnomaly: null as OrderAnomaly | null,
            }
        }
        const { persistableLines, positiveCount } = buildPersistableOrderLines(
            modalLines as CalculatedOrderLine[],
            modalAdjustmentsMap,
            modalOrderType
        )
        const modalAnomalies = evaluateOrderAnomalies(
            modalLines as CalculatedOrderLine[],
            modalAdjustmentsMap,
            modalCountsMap,
            modalOrderDate,
            language,
            modalOrderType,
            modalSourcesMap
        )
        const massZeroAnomaly = modalAnomalies.find(a => a.type === 'mass_zero_leftovers') || null
        return { error: null, persistableLines, positiveCount, manualLeftoverUpdates, massZeroAnomaly }
    }

    async function handleSaveModalChanges() {
        if (!editModal.order || !storeId) return
        const modalOrderType: OrderType = editModal.order.order_type || 'daily'
        const { error: validationErr, persistableLines, manualLeftoverUpdates, massZeroAnomaly } =
            buildModalSubmissionPayload(modalOrderType, editModal.order.order_date)
        if (validationErr) {
            alert(validationErr)
            return
        }
        if (massZeroAnomaly) {
            if (!confirm(t('bodegaOrders.modalMassZeroConfirm', { reason: massZeroAnomaly.message }))) {
                return
            }
        }

        setSavingModal(true)
        try {
            const res = await saveOrderDraft(
                storeId,
                editModal.order.order_date,
                editModal.order.week_start_date || getMonday(editModal.order.order_date),
                persistableLines,
                user?.name,
                modalNotes || undefined,
                modalOrderType,
                undefined,
                manualLeftoverUpdates.length > 0 ? manualLeftoverUpdates : undefined
            )
            if (res.error) {
                alert(res.error)
            } else {
                if (res.alreadySentToQb) {
                    alert(t('bodegaOrders.savedLocalPendingQbSync', { number: res.qbEstimateNumber || '' }))
                } else {
                    alert(t('bodegaOrders.savedLocal'))
                }
                setEditModal({ open: false, order: null })
                loadedContextKeyRef.current = ''
                await Promise.all([loadData(), loadHistoryData()])
            }
        } catch (e: any) {
            alert(t('bodegaOrders.errorSave') + e.message)
        } finally {
            setSavingModal(false)
        }
    }

    async function handleSendModalToQb() {
        if (!editModal.order || !storeId) return
        const modalOrderType: OrderType = editModal.order.order_type || 'daily'
        const { error: validationErr, persistableLines, positiveCount, manualLeftoverUpdates, massZeroAnomaly } =
            buildModalSubmissionPayload(modalOrderType, editModal.order.order_date)
        if (validationErr) {
            alert(validationErr)
            return
        }
        if (positiveCount === 0) {
            alert(t('bodegaOrders.noItemsToOrderError'))
            return
        }
        if (massZeroAnomaly) {
            if (!confirm(t('bodegaOrders.modalMassZeroConfirm', { reason: massZeroAnomaly.message }))) {
                return
            }
        }

        setSendingModal(true)
        try {
            const saveRes = await saveOrderDraft(
                storeId,
                editModal.order.order_date,
                editModal.order.week_start_date || getMonday(editModal.order.order_date),
                persistableLines,
                user?.name,
                modalNotes || undefined,
                modalOrderType,
                undefined,
                manualLeftoverUpdates.length > 0 ? manualLeftoverUpdates : undefined
            )
            if (saveRes.error) {
                alert(saveRes.error)
                setSendingModal(false)
                return
            }

            const res = await fetch('/api/inventory/orders/send-to-qb', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ orderId: saveRes.orderId, userEmail: user?.email })
            })
            const data = await res.json()

            if (res.status === 401 || data.error === 'token_expired' || data.reauth_url) {
                alert(t('bodegaOrders.qbReauthModalAlert'))
                setSendingModal(false)
                return
            }

            if (data.error) {
                alert(`Error: ${data.error}`)
            } else {
                alert(t('bodegaOrders.orderSentDesc', { number: data.estimateNumber }))
                setEditModal({ open: false, order: null })
                loadedContextKeyRef.current = ''
                await Promise.all([loadData(), loadHistoryData()])
            }
        } catch (e: any) {
            alert(t('bodegaOrders.errorSendQb') + e.message)
        } finally {
            setSendingModal(false)
        }
    }

    async function handleCopyDayPar(src: string, tgt: string) {
        if (!tgt) return
        if (src === tgt) {
            alert(t('bodegaOrders.sameDayError'))
            return
        }
        const labelSrc = t(`bodegaOrders.dayLabels.${src}`)
        const labelTgt = t(`bodegaOrders.dayLabels.${tgt}`)
        const isWeekendOverwrite =
            orderType === 'daily' &&
            (tgt === 'fri_par' || tgt === 'sat_par') &&
            ['mon_par', 'tue_par', 'wed_par', 'thu_par'].includes(src)
        const msgTemplate = isWeekendOverwrite
            ? t('bodegaOrders.confirmCopyWeekendWarning')
            : t('bodegaOrders.confirmCopyDayPar')
        const msg = msgTemplate
            .replace('{src}', labelSrc)
            .replace('{tgt}', labelTgt)

        if (!confirm(msg)) return

        const targetFields: string[] =
            tgt === 'weekdays'
                ? ['mon_par', 'tue_par', 'wed_par']
                : tgt === 'all'
                ? (orderType === 'daily'
                    ? ['mon_par', 'tue_par', 'wed_par', 'thu_par', 'fri_par', 'sat_par']
                    : ['mon_par', 'tue_par', 'wed_par', 'thu_par', 'fri_par', 'sat_par', 'sun_par'])
                : (orderType === 'daily' && tgt === 'sun_par' ? [] : [tgt])

        if (targetFields.length === 0) return

        const nextBasesState = { ...bases }
        const nextOriginalBasesState = { ...originalBases }
        const nextFutureBasesState = { ...nextWeekBases }
        const updatedCurrentList: any[] = []
        const updatedNextList: any[] = []
        const activeItemIds = new Set(items.map(i => i.id))

        Object.keys(nextBasesState).forEach(itemId => {
            if (activeItemIds.size > 0 && !activeItemIds.has(itemId)) return
            const itemBase = { ...nextBasesState[itemId] } as any
            if (!itemBase.inventory_item_id) itemBase.inventory_item_id = itemId
            const nextItemBase = { ...(nextFutureBasesState[itemId] || itemBase) } as any
            if (!nextItemBase.inventory_item_id) nextItemBase.inventory_item_id = itemId

            const sourceVal = itemBase[src] || 0
            let currentChanged = false

            for (const f of targetFields) {
                if (f === src) continue
                const dayOffset = fieldIndexMap[f] ?? 0
                const fieldDateStr = addDays(activeMonday, dayOffset)
                const hasLeftover = counts[itemId]?.[fieldDateStr] !== undefined && counts[itemId]?.[fieldDateStr] !== null
                const isPastDay = fieldDateStr < todayStr
                const isLocked = hasLeftover || isPastDay

                if (!isLocked) {
                    itemBase[f] = sourceVal
                    currentChanged = true
                }
                nextItemBase[f] = sourceVal
            }

            if (currentChanged) {
                nextBasesState[itemId] = itemBase
                nextOriginalBasesState[itemId] = { ...(nextOriginalBasesState[itemId] || itemBase), ...itemBase }
                updatedCurrentList.push({
                    inventory_item_id: itemBase.inventory_item_id,
                    mon_par: itemBase.mon_par || 0,
                    tue_par: itemBase.tue_par || 0,
                    wed_par: itemBase.wed_par || 0,
                    thu_par: itemBase.thu_par || 0,
                    fri_par: itemBase.fri_par || 0,
                    sat_par: itemBase.sat_par || 0,
                    sun_par: itemBase.sun_par || 0
                })
            }

            nextFutureBasesState[itemId] = nextItemBase
            updatedNextList.push({
                inventory_item_id: nextItemBase.inventory_item_id,
                mon_par: nextItemBase.mon_par || 0,
                tue_par: nextItemBase.tue_par || 0,
                wed_par: nextItemBase.wed_par || 0,
                thu_par: nextItemBase.thu_par || 0,
                fri_par: nextItemBase.fri_par || 0,
                sat_par: nextItemBase.sat_par || 0,
                sun_par: nextItemBase.sun_par || 0
            })
        })

        setBases(nextBasesState)
        setOriginalBases(nextOriginalBasesState)
        setNextWeekBases(nextFutureBasesState)
        setCopyTgtDay('')

        // Live Auto-Save to Supabase (semana actual desbloqueada + próxima semana)
        if (storeId && (updatedCurrentList.length > 0 || updatedNextList.length > 0)) {
            const nextWeekMonday = addDays(activeMonday, 7)
            setIsLiveSaving(true)
            try {
                await Promise.all([
                    updatedCurrentList.length > 0 ? saveWeeklyBases(storeId, activeMonday, updatedCurrentList) : Promise.resolve(),
                    updatedNextList.length > 0 ? saveWeeklyBases(storeId, nextWeekMonday, updatedNextList) : Promise.resolve()
                ])
            } catch (err) {
                console.error('Error auto-saving copied day PAR:', err)
            } finally {
                setIsLiveSaving(false)
            }
        }
    }

    function handleOrderDateChange(dateStr: string) {
        setSelectedOrderDate(dateStr)
        const targetMonday = getMonday(new Date(dateStr + 'T12:00:00'))
        if (targetMonday !== activeMonday) {
            setActiveMonday(targetMonday)
        }
    }

    function handleUndoBases() {
        if (!confirm(t('bodegaOrders.confirmUndoBases'))) return
        setBases(JSON.parse(JSON.stringify(originalBases)))
        setHasBaseChanges(false)
    }

    // Mapping de días a desplazamientos
    const fieldIndexMap: Record<string, number> = {
        mon_par: 0, tue_par: 1, wed_par: 2, thu_par: 3, fri_par: 4, sat_par: 5, sun_par: 6
    }

    /** onChange: Solo actualiza el estado local de React. NO guarda en la BD.
     *  Esto evita race conditions por múltiples teclas rápidas. */
    function handleBaseChange(itemId: string, field: string, value: string) {
        if (!storeId) return
        let numVal = value === '' ? 0 : (parseFloat(value) || 0)
        const item = items.find(i => i.id === itemId)
        if (item && numVal > 0) {
            if (item.order_rounding_rule === 'ceiling_60') numVal = Math.ceil(numVal / 60) * 60
            else if (item.order_rounding_rule === 'ceiling_30') numVal = Math.ceil(numVal / 30) * 30
            else if (item.order_rounding_rule === 'ceiling_4') numVal = Math.ceil(numVal / 4) * 4
        }

        // Usar functional updater para evitar stale state al editar rápido con Tab
        setBases(prev => {
            const b = prev[itemId] || { inventory_item_id: itemId, mon_par: 0, tue_par: 0, wed_par: 0, thu_par: 0, fri_par: 0, sat_par: 0, sun_par: 0 }
            return { ...prev, [itemId]: { ...b, inventory_item_id: itemId, [field]: numVal } as any }
        })
        setHasBaseChanges(true)

        // También actualizar nextWeekBases con functional updater
        setNextWeekBases(prev => {
            const b = prev[itemId] || bases[itemId] || { inventory_item_id: itemId, mon_par: 0, tue_par: 0, wed_par: 0, thu_par: 0, fri_par: 0, sat_par: 0, sun_par: 0 }
            return { ...prev, [itemId]: { ...b, inventory_item_id: itemId, [field]: numVal } as any }
        })
    }

    /** onBlur: Guarda en Supabase cuando el usuario sale de la celda.
     *  Envía el objeto base COMPLETO para evitar read-modify-write. */
    async function handleBaseBlur(itemId: string, field: string) {
        if (!storeId) return

        const dayOffset = fieldIndexMap[field] ?? 0
        const fieldDateStr = addDays(activeMonday, dayOffset)

        // Verificar si el día ya pasó o ya tiene sobrante capturado
        const hasLeftover = counts[itemId]?.[fieldDateStr] !== undefined && counts[itemId]?.[fieldDateStr] !== null
        const isPastDay = fieldDateStr < todayStr
        const isLockedForCurrentWeek = hasLeftover || isPastDay

        const nextWeekMonday = addDays(activeMonday, 7)
        // Leer del estado local actual (ya tiene el valor final editado por el usuario)
        const currentBase = bases[itemId] || { inventory_item_id: itemId, mon_par: 0, tue_par: 0, wed_par: 0, thu_par: 0, fri_par: 0, sat_par: 0, sun_par: 0 }
        const nextBase = nextWeekBases[itemId] || currentBase

        setIsLiveSaving(true)

        try {
            if (isLockedForCurrentWeek) {
                // Día bloqueado: guardar solo para la PRÓXIMA semana
                await saveSingleItemWeeklyBase(storeId, nextWeekMonday, nextBase as any)
                // Restaurar bases de la semana actual con el valor original para no alterar cálculos/porcentajes de esta semana
                const orig = originalBases[itemId]
                if (orig) {
                    setBases(prev => ({
                        ...prev,
                        [itemId]: { ...prev[itemId], [field]: (orig as any)[field] }
                    }))
                }
            } else {
                // Día abierto: guardar en semana actual Y próxima
                await Promise.all([
                    saveSingleItemWeeklyBase(storeId, activeMonday, currentBase as any),
                    saveSingleItemWeeklyBase(storeId, nextWeekMonday, currentBase as any)
                ])
                setOriginalBases(prev => ({
                    ...prev,
                    [itemId]: { ...(prev[itemId] || currentBase), [field]: (currentBase as any)[field] }
                }))
            }
        } catch (err) {
            console.error('Error auto-saving PAR base on blur:', err)
        } finally {
            setIsLiveSaving(false)
        }
    }

    /** onChange para líquidos: Solo actualiza estado local. NO guarda en BD. */
    function handleLiquidsParChange(itemId: string, value: string) {
        if (!storeId) return
        let numVal = value === '' ? 0 : (parseFloat(value) || 0)
        const item = items.find(i => i.id === itemId)
        if (item && numVal > 0) {
            if (item.order_rounding_rule === 'ceiling_60') numVal = Math.ceil(numVal / 60) * 60
            else if (item.order_rounding_rule === 'ceiling_30') numVal = Math.ceil(numVal / 30) * 30
            else if (item.order_rounding_rule === 'ceiling_4') numVal = Math.ceil(numVal / 4) * 4
        }

        // Usar functional updater para evitar stale state
        const allDaysPar = { mon_par: numVal, tue_par: numVal, wed_par: numVal, thu_par: numVal, fri_par: numVal, sat_par: numVal, sun_par: numVal }
        setBases(prev => {
            const b = prev[itemId] || { inventory_item_id: itemId, mon_par: 0, tue_par: 0, wed_par: 0, thu_par: 0, fri_par: 0, sat_par: 0, sun_par: 0 }
            return { ...prev, [itemId]: { ...b, inventory_item_id: itemId, ...allDaysPar } as any }
        })
        setNextWeekBases(prev => {
            const b = prev[itemId] || bases[itemId] || { inventory_item_id: itemId, mon_par: 0, tue_par: 0, wed_par: 0, thu_par: 0, fri_par: 0, sat_par: 0, sun_par: 0 }
            return { ...prev, [itemId]: { ...b, inventory_item_id: itemId, ...allDaysPar } as any }
        })
        setHasBaseChanges(true)
    }

    /** onBlur para líquidos/uniformes: Guarda en Supabase + recalcula orden preservando extraordinarios. */
    async function handleLiquidsParBlur(itemId: string) {
        if (!storeId) return
        const nextWeekMonday = addDays(activeMonday, 7)
        const currentBase = bases[itemId]
        if (!currentBase) return

        setIsLiveSaving(true)
        try {
            await Promise.all([
                saveSingleItemWeeklyBase(storeId, activeMonday, currentBase as any),
                saveSingleItemWeeklyBase(storeId, nextWeekMonday, currentBase as any)
            ])

            const lines = await calculateDailyOrder(
                storeId, selectedOrderDate, items,
                bases, counts, activeMonday,
                parIdeal, overrideDayField, parBoostPercent,
                orderType, nextWeekBases, countSources
            )
            setOrderLines(prev => {
                const prevExtraordinary = prev.filter(l => l.is_extraordinary)
                return [...lines, ...prevExtraordinary]
            })
        } catch (err) {
            console.error('Error auto-saving liquids PAR base:', err)
        } finally {
            setIsLiveSaving(false)
        }
    }

    async function handleSavePar() {
        if (!storeId) return
        setSavingPar(true)
        try {
            const nextWeekMonday = addDays(activeMonday, 7)
            const currentWeekBasesList: any[] = []
            const nextWeekBasesList: any[] = []

            Object.entries(bases).forEach(([itemId, b]: [string, any]) => {
                const itemCounts = counts[itemId] || {}
                const currentBaseObj = originalBases[itemId] || b
                const nextBaseObj = nextWeekBases[itemId] || b
                
                const currentBasePayload: any = { inventory_item_id: itemId }
                const nextBasePayload: any = { inventory_item_id: itemId }

                const fields = ['mon_par', 'tue_par', 'wed_par', 'thu_par', 'fri_par', 'sat_par', 'sun_par']
                fields.forEach((f, idx) => {
                    const fieldDateStr = addDays(activeMonday, idx)
                    const hasLeftover = itemCounts[fieldDateStr] !== undefined && itemCounts[fieldDateStr] !== null
                    const isPastDay = fieldDateStr < todayStr
                    const isLocked = (orderType === 'daily') ? (hasLeftover || isPastDay) : false

                    nextBasePayload[f] = (nextBaseObj as any)[f] !== undefined ? (nextBaseObj as any)[f] : ((b as any)[f] || 0)

                    if (isLocked) {
                        currentBasePayload[f] = (currentBaseObj as any)[f] || 0
                    } else {
                        currentBasePayload[f] = (b as any)[f] || 0
                    }
                })

                currentWeekBasesList.push(currentBasePayload)
                nextWeekBasesList.push(nextBasePayload)
            })

            await saveWeeklyBases(storeId, activeMonday, currentWeekBasesList)
            await saveWeeklyBases(storeId, nextWeekMonday, nextWeekBasesList)

            const successMsg = language === 'es'
                ? `⚡ PAR Guardado exitosamente. Se actualizaron las bases de la semana actual (${activeMonday}) y la próxima semana (${nextWeekMonday}).`
                : `⚡ PAR saved successfully. Bases updated for current week (${activeMonday}) and next week (${nextWeekMonday}).`
            alert(successMsg)
            setOriginalBases(JSON.parse(JSON.stringify(bases)))
            setHasBaseChanges(false)
            
            // Recalcular orden del día preservando insumos extraordinarios
            const lines = await calculateDailyOrder(
                storeId, selectedOrderDate, items,
                bases, counts, activeMonday,
                parIdeal, overrideDayField, parBoostPercent,
                orderType, nextWeekBases, countSources
            )
            setOrderLines(prev => {
                const prevExtraordinary = prev.filter(l => l.is_extraordinary)
                return [...lines, ...prevExtraordinary]
            })
        } catch (e: any) {
            alert(t('bodegaOrders.errorSave') + e.message)
        } finally {
            setSavingPar(false)
        }
    }

    /** Persiste un sobrante a Supabase en segundo plano, secuenciado por itemId y rastreado en inFlightLeftoverSaves para eliminar race conditions */
    function commitLeftoverSave(itemId: string, dateStr: string, numVal: number | null): Promise<boolean> {
        const activeStoreId = storeIdRef.current || storeId
        if (!activeStoreId) return Promise.resolve(false)
        if (leftoverDebounceTimers.current[itemId]) {
            clearTimeout(leftoverDebounceTimers.current[itemId])
            delete leftoverDebounceTimers.current[itemId]
        }
        delete pendingLeftoverSaves.current[itemId]

        const version = (leftoverSaveVersionRef.current[itemId] || 0) + 1
        leftoverSaveVersionRef.current[itemId] = version

        const previousPromise = inFlightLeftoverSaves.current[itemId]

        const savePromise = (async (): Promise<boolean> => {
            if (previousPromise) {
                try {
                    await previousPromise
                } catch {
                    // Continuar con el valor más reciente del usuario
                }
            }
            // Si el usuario ya capturó un valor más reciente para este ítem, omitir escritura obsoleta
            if (leftoverSaveVersionRef.current[itemId] !== version) {
                return true
            }

            activeSaveCountRef.current += 1
            setIsLiveSaving(true)
            try {
                for (let attempt = 0; attempt <= 1; attempt++) {
                    if (leftoverSaveVersionRef.current[itemId] !== version) {
                        return true
                    }
                    try {
                        const res = await updateDailyLeftover(activeStoreId, itemId, dateStr, numVal)
                        if (res.success) {
                            if (leftoverSaveVersionRef.current[itemId] === version) {
                                setLeftoverSyncError(null)
                            }
                            return true
                        }
                        if (attempt < 1) {
                            await new Promise(resolve => setTimeout(resolve, 800))
                            continue
                        }
                        const msg = res.error || (language === 'es' ? 'Error al guardar en el servidor' : 'Server save error')
                        console.error(`[commitLeftoverSave] Error guardando sobrante de ${itemId}:`, msg)
                        if (leftoverSaveVersionRef.current[itemId] === version) {
                            setLeftoverSyncError(language === 'es' ? `Error al sincronizar sobrante: ${msg}` : `Leftover sync error: ${msg}`)
                            pendingLeftoverSaves.current[itemId] = { dateStr, value: numVal }
                        }
                        return false
                    } catch (error) {
                        if (attempt < 1) {
                            await new Promise(resolve => setTimeout(resolve, 800))
                            continue
                        }
                        const msg = error instanceof Error ? error.message : 'error de red o conexión'
                        console.error(`[commitLeftoverSave] Excepción guardando sobrante de ${itemId}:`, msg)
                        if (leftoverSaveVersionRef.current[itemId] === version) {
                            setLeftoverSyncError(language === 'es' ? `Error de conexión al sincronizar sobrante: ${msg}` : `Connection error syncing leftover: ${msg}`)
                            pendingLeftoverSaves.current[itemId] = { dateStr, value: numVal }
                        }
                        return false
                    }
                }
                return false
            } finally {
                activeSaveCountRef.current = Math.max(0, activeSaveCountRef.current - 1)
                setIsLiveSaving(activeSaveCountRef.current > 0)
            }
        })()

        inFlightLeftoverSaves.current[itemId] = savePromise
        void savePromise.finally(() => {
            if (inFlightLeftoverSaves.current[itemId] === savePromise) {
                delete inFlightLeftoverSaves.current[itemId]
            }
        })
        return savePromise
    }

    /** Vacía y espera TODOS los sobrantes pendientes Y en vuelo (incluidos reintentos de 800ms) antes de generar o enviar la orden */
    async function flushPendingLeftoverSaves() {
        const CONCURRENCY = 4
        for (let pass = 0; pass < 4; pass++) {
            const pendingItemIds = Object.keys(pendingLeftoverSaves.current)
            if (pendingItemIds.length > 0) {
                const batchResults: boolean[] = []
                for (let i = 0; i < pendingItemIds.length; i += CONCURRENCY) {
                    const chunk = pendingItemIds.slice(i, i + CONCURRENCY)
                    const chunkPromises = chunk.map(itemId => {
                        const pending = pendingLeftoverSaves.current[itemId]
                        if (!pending) return inFlightLeftoverSaves.current[itemId] ?? Promise.resolve(true)
                        return commitLeftoverSave(itemId, pending.dateStr, pending.value)
                    })
                    const chunkOk = await Promise.all(chunkPromises)
                    batchResults.push(...chunkOk)
                }
                if (batchResults.some(ok => !ok)) {
                    throw new Error(language === 'es'
                        ? 'No se pudieron sincronizar todos los sobrantes con el servidor. Revisa tu conexión Wi-Fi e intenta de nuevo.'
                        : 'Failed to synchronize all leftovers with the server. Please check your Wi-Fi connection and try again.')
                }
            }

            const inFlightList = Object.values(inFlightLeftoverSaves.current)
            if (inFlightList.length > 0) {
                const inFlightResults = await Promise.all(inFlightList)
                if (inFlightResults.some(ok => !ok)) {
                    throw new Error(language === 'es'
                        ? 'No se pudieron sincronizar todos los sobrantes en curso con el servidor. Revisa tu conexión Wi-Fi e intenta de nuevo.'
                        : 'Failed to synchronize in-flight leftovers with the server. Please check your Wi-Fi connection and try again.')
                }
            }

            if (
                Object.keys(pendingLeftoverSaves.current).length === 0 &&
                Object.keys(inFlightLeftoverSaves.current).length === 0
            ) {
                return
            }
        }
    }

    /** Función de respaldo para compatibilidad que persiste el conteo */
    async function handleLeftoverChange(itemId: string, dateStr: string, value: string) {
        const numVal = value === '' ? null : Number(value)
        if (numVal !== null && (!Number.isFinite(numVal) || numVal < 0)) return false
        setCounts(prev => {
            const itemCounts = { ...(prev[itemId] || {}) }
            if (numVal === null) delete itemCounts[dateStr]
            else itemCounts[dateStr] = numVal
            return { ...prev, [itemId]: itemCounts }
        })
        return commitLeftoverSave(itemId, dateStr, numVal)
    }

    /** Handler para edición inline de sobrantes en la tabla del pedido diario.
     *  Actualiza en memoria instantáneamente (0ms de retraso, 60 FPS) y agenda guardado en background.
     *  Regla A3 ("Físico Manda"): si el asistente escribe un sobrante físico, manda al 100% de inmediato;
     *  si borra la celda en modo 'auto_order_visible', la línea regresa sin fricción al cálculo del sistema. */
    function handleInlineLeftoverChange(itemId: string, value: string) {
        if (value !== '' && Number(value) < 0) return
        const numVal = value === '' ? null : Math.max(0, parseFloat(value) || 0)
        const autoVisibleActive = orderType === 'daily' && pilotSession.automationMode === 'auto_order_visible'

        // 1. Actualizar estado de conteos y origen manual inmediatamente en memoria
        setCounts(prev => {
            const itemCounts = { ...(prev[itemId] || {}) }
            if (numVal === null) delete itemCounts[selectedOrderDate]
            else itemCounts[selectedOrderDate] = numVal
            return { ...prev, [itemId]: itemCounts }
        })
        setCountSources(prev => {
            const itemSources = { ...(prev[itemId] || {}) }
            if (numVal === null) delete itemSources[selectedOrderDate]
            else itemSources[selectedOrderDate] = 'manual'
            return { ...prev, [itemId]: itemSources }
        })

        // 2. Recalcular la orden y varianza en vivo sin esperar llamadas de red
        setOrderLines(prev => prev.map(line => {
            if (line.inventory_item_id !== itemId) return line
            const trackOnly = orderType === 'daily' && isTrackOnlyOrderItem(line)

            const fallbackAutoLeftover =
                autoVisibleActive && line.suggested_leftover !== null && line.suggested_leftover !== undefined
                    ? line.suggested_leftover
                    : null
            const resolvedEffectiveLeftover = numVal !== null ? numVal : fallbackAutoLeftover
            const resolvedEffectiveSource: 'manual' | 'system_auto' | null =
                numVal !== null ? 'manual' : fallbackAutoLeftover !== null ? 'system_auto' : null

            const orderBase = trackOnly || resolvedEffectiveLeftover === null
                ? 0
                : Math.max(0, line.par_value - resolvedEffectiveLeftover)
            let calculatedQty = orderBase
            
            // Aplicar reglas de empaque si es positivo
            if (calculatedQty > 0) {
                const rule = line.rounding_rule || 'none'
                if (rule === 'ceiling_60') {
                    calculatedQty = Math.ceil(calculatedQty / 60) * 60
                } else if (rule === 'ceiling_30') {
                    calculatedQty = Math.ceil(calculatedQty / 30) * 30
                } else if (rule === 'ceiling_4') {
                    calculatedQty = Math.ceil(calculatedQty / 4) * 4
                } else {
                    calculatedQty = Math.round(calculatedQty)
                }
            } else {
                calculatedQty = 0
            }

            const nextVariance =
                numVal === null || line.suggested_leftover === null || line.suggested_leftover === undefined
                    ? null
                    : Number((numVal - line.suggested_leftover).toFixed(2))
            const nextTol = line.tolerance_value ?? (/papelito/i.test(line.item_name) ? 30 : 1)

            return {
                ...line,
                leftover_value: numVal,
                effective_leftover: resolvedEffectiveLeftover,
                effective_source: resolvedEffectiveSource,
                count_source: numVal === null ? null : 'manual',
                calculated_qty: calculatedQty,
                variance: nextVariance,
                within_tolerance: nextVariance === null ? null : Math.abs(nextVariance) <= nextTol,
            }
        }))

        // 3. Programar guardado debounced de respaldo (600ms)
        pendingLeftoverSaves.current[itemId] = { dateStr: selectedOrderDate, value: numVal }
        if (leftoverDebounceTimers.current[itemId]) {
            clearTimeout(leftoverDebounceTimers.current[itemId])
        }
        leftoverDebounceTimers.current[itemId] = setTimeout(() => {
            commitLeftoverSave(itemId, selectedOrderDate, numVal)
        }, 600)
    }

    /** Confirma en 1 clic el sobrante calculado por el sistema como conteo físico verificado del asistente */
    function handleAcceptSingleSuggested(itemId: string, suggestedVal: number) {
        handleInlineLeftoverChange(itemId, String(suggestedVal))
        if (leftoverDebounceTimers.current[itemId]) {
            clearTimeout(leftoverDebounceTimers.current[itemId])
            delete leftoverDebounceTimers.current[itemId]
        }
        commitLeftoverSave(itemId, selectedOrderDate, suggestedVal)
    }

    /** Refresca en vivo los tickets más recientes de Toast POS y QBO Invoices sin perder conteos ni ajustes */
    async function handleRefreshToastSales() {
        if (!storeId || refreshingToast) return
        try {
            await flushPendingLeftoverSaves()
        } catch (flushErr: any) {
            alert(flushErr.message)
            return
        }
        setRefreshingToast(true)
        try {
            const [freshWeek, freshOrderable] = await Promise.all([
                fetchWeeklyData(storeId, activeMonday, orderType),
                fetchOrderableItems(storeId, orderType),
            ])
            setCounts(freshWeek.counts)
            setCountSources((freshWeek as any).countSources || {})
            setOrders(freshWeek.orders)
            const freshLines = await calculateDailyOrder(
                storeId,
                selectedOrderDate,
                freshOrderable,
                freshWeek.bases,
                freshWeek.counts,
                activeMonday,
                freshWeek.parIdeal,
                overrideDayField,
                parBoostPercent,
                orderType,
                (freshWeek as any).nextWeekBases,
                (freshWeek as any).countSources,
                { forceRefresh: true }
            )
            setOrderLines(prev => {
                const prevExtra = prev.filter(l => l.is_extraordinary)
                return [...freshLines, ...prevExtra]
            })
        } catch (err: any) {
            alert(err?.message || 'Error al actualizar ventas de Toast')
        } finally {
            setRefreshingToast(false)
        }
    }

    /** Handler onBlur: Al salir de la celda (Tab, Enter, Flecha o click fuera),
     *  guarda de inmediato en segundo plano si había cambios pendientes. */
    function handleInlineLeftoverBlur(itemId: string) {
        if (itemId in pendingLeftoverSaves.current) {
            const pending = pendingLeftoverSaves.current[itemId]
            commitLeftoverSave(itemId, pending.dateStr, pending.value)
        }
    }

    async function handleDeleteOrder(orderId: string, qbEstimateNum: string | null) {
        const warningMsg = qbEstimateNum 
            ? `⚠️ ¡ATENCIÓN! Esta orden está vinculada al Estimate #${qbEstimateNum} en QuickBooks.\n\nAl eliminar esta orden, también se ELIMINARÁ permanentemente de QuickBooks.\n\n¿Estás seguro de que deseas continuar?`
            : `¿Estás seguro de que deseas eliminar esta orden de forma permanente?`;

        if (!confirm(warningMsg)) return

        setDeletingOrderId(orderId)
        try {
            const response = await fetch('/api/inventory/orders/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ orderId }),
            })
            const result = await response.json()
            if (!response.ok) {
                throw new Error(result.error || 'Error al eliminar la orden')
            }
            alert(t('bodegaOrders.orderDeleted'))
            await loadData()
        } catch (err: any) {
            alert('Error al eliminar: ' + err.message)
        } finally {
            setDeletingOrderId(null)
        }
    }

    async function handleCopyPreviousWeek() {
        if (!storeId || !confirm(t('bodegaOrders.confirmCopyPrev'))) return
        setLoading(true)
        const res = await clonePreviousWeekBases(storeId, activeMonday)
        if (res.error) alert(res.error)
        else { alert(t('bodegaOrders.copied')); await loadData() }
        setLoading(false)
    }

    async function handleCopyParIdeal() {
        if (!storeId || !confirm(t('bodegaOrders.confirmCopyPar'))) return
        setLoading(true)
        const res = await copyFromParIdeal(storeId, activeMonday)
        if (res.error) alert(res.error)
        else { alert(t('bodegaOrders.copied')); await loadData() }
        setLoading(false)
    }

    async function handleRecalcParIdeal() {
        if (!storeId) return
        setRecalculatingParIdeal(true)
        try {
            const res = await recalculateParIdeal(storeId, 4)
            if (!res.success) {
                alert(res.error || 'Error al recalcular PAR Ideal')
            } else {
                alert(t('bodegaOrders.recalcParIdealSuccess'))
                await loadData()
            }
        } catch (err: any) {
            alert(err?.message || 'Error al recalcular PAR Ideal')
        } finally {
            setRecalculatingParIdeal(false)
        }
    }

    async function handleSwitchAutomationMode(nextMode: InventoryAutomationMode) {
        if (!storeId || nextMode === pilotSession.automationMode) return
        setSwitchingAutomationMode(true)
        try {
            const res = await setStoreInventoryAutomationMode(storeId, nextMode)
            if (!res.success) {
                alert(res.error || 'Error al cambiar el modo')
                return
            }
            const modeLabel = nextMode === 'auto_order_visible'
                ? t('bodegaOrders.automationModeAutoVisible')
                : nextMode === 'assisted_2tier'
                ? t('bodegaOrders.automationModeAssisted2Tier')
                : nextMode === 'shadow_blind'
                ? t('bodegaOrders.automationModeShadowBlind')
                : t('bodegaOrders.automationModeOff')
            alert(t('bodegaOrders.automationModeUpdated', { mode: modeLabel }))
            await loadData()
        } catch (err: any) {
            alert(err?.message || 'Error al cambiar el modo')
        } finally {
            setSwitchingAutomationMode(false)
        }
    }

    async function handlePrefillCycleCounts() {
        if (!storeId) return
        try {
            await flushPendingLeftoverSaves()
        } catch (flushErr: any) {
            alert(flushErr.message)
            return
        }
        setPrefillingCycle(true)
        try {
            const res = await applyAssistedCycleCountPrefill(storeId, selectedOrderDate)
            if (!res.success) {
                alert(res.error || 'No se pudo ejecutar el pre-llenado')
                return
            }
            alert(t('bodegaOrders.prefillStableDone', {
                filled: res.prefilledCount ?? 0,
                critical: res.criticalRemainingCount ?? 0,
            }))
            await loadData()
        } catch (err: any) {
            alert(err?.message || 'No se pudo ejecutar el pre-llenado')
        } finally {
            setPrefillingCycle(false)
        }
    }

    async function handleSaveLink() {
        if (!selectedItemId) return
        setLoading(true)
        const res = await linkExcelItem(selectedItemId, linkModal.excelName)
        if (res.error) alert(res.error)
        else { setLinkModal({ open: false, excelName: '' }); await loadData() }
        setLoading(false)
    }

    function validateCompleteCounts(lines: CalculatedOrderLine[]): boolean {
        if (orderType !== 'daily') return true
        const allowSystemEffective = pilotSession.automationMode === 'auto_order_visible'
        const requireHumanManual = pilotSession.automationMode === 'shadow_blind' || pilotSession.automationMode === 'off'
        const missing = lines.filter(l => {
            if (l.is_extraordinary) return false
            const source = countSources[l.inventory_item_id]?.[selectedOrderDate] ?? l.count_source ?? null
            const hasManual =
                l.leftover_value !== null &&
                l.leftover_value !== undefined &&
                (!requireHumanManual || source !== 'auto_cycle_v2')
            const hasAutoEffective = allowSystemEffective && l.effective_leftover !== null && l.effective_leftover !== undefined
            return !hasManual && !hasAutoEffective
        }).map(l => l.item_name)

        if (missing.length > 0) {
            alert(`⚠️ FALTAN ${missing.length} SOBRANTES:\nCaptura el conteo físico de: ${missing.join(', ')}. No se puede generar ni enviar la orden incompleta.`)
            return false
        }

        return true
    }

    /** Construye el respaldo de sobrantes calculados por el sistema (incluyendo Flan/Cheesecake) para los ítems sin captura manual */
    function buildAutoCountsFallback(lines: CalculatedOrderLine[]): Array<{ inventory_item_id: string; quantity_on_hand: number }> | undefined {
        if (orderType !== 'daily' || pilotSession.automationMode !== 'auto_order_visible') return undefined
        const list: Array<{ inventory_item_id: string; quantity_on_hand: number }> = []
        for (const l of lines) {
            if (l.is_extraordinary) continue
            const hasManual = l.leftover_value !== null && l.leftover_value !== undefined && l.count_source === 'manual'
            if (hasManual) continue
            const candidate = l.effective_leftover ?? l.suggested_leftover
            if (candidate !== null && candidate !== undefined && Number.isFinite(Number(candidate)) && Number(candidate) >= 0) {
                list.push({
                    inventory_item_id: l.inventory_item_id,
                    quantity_on_hand: Number(Number(candidate).toFixed(1)),
                })
            }
        }
        return list
    }

    /** Validación de topes máximos y cantidades imposibles (Capa 3 Anti-Catástrofe) */
    function validateHardCaps(lines: CalculatedOrderLine[], adjustmentsMap: Record<string, number | string>): string | null {
        for (const l of lines) {
            const rawAdj = adjustmentsMap[l.inventory_item_id]
            const adjNum = rawAdj !== undefined && rawAdj !== '' ? Number(rawAdj) : undefined
            const finalQty = adjNum !== undefined && !isNaN(adjNum) ? adjNum : l.calculated_qty

            if (finalQty < 0) {
                return `❌ Cantidad inválida: "${l.item_name}" tiene una cantidad final negativa (${finalQty}). La cantidad mínima a pedir es 0.`
            }

            const maxAllowed = 999
            if (finalQty > maxAllowed) {
                return t('bodegaOrders.hardCapError')
                    .replace('{item}', l.item_name)
                    .replace('{qty}', String(finalQty))
                    .replace('{max}', String(maxAllowed))
            }
        }
        return null
    }

    /** Escaneo inteligente de anomalías y errores de dedo (Capa 2 Pre-Flight) */
    function detectOrderAnomalies(
        lines: CalculatedOrderLine[],
        adjustmentsMap: Record<string, number | string>,
        countsMap: Record<string, Record<string, number>>,
        orderDate: string,
        lang: string
    ): OrderAnomaly[] {
        return evaluateOrderAnomalies(lines, adjustmentsMap, countsMap, orderDate, lang, orderType, countSources)
    }

    async function handleGenerateOrder(skipAnomalyCheck = false) {
        if (!storeId) return
        try {
            await flushPendingLeftoverSaves()
        } catch (flushErr: any) {
            alert(flushErr.message)
            return
        }
        if (!validateCompleteCounts(orderLines)) return

        const hardCapErr = validateHardCaps(orderLines, adjustments)
        if (hardCapErr) {
            alert(hardCapErr)
            return
        }

        if (!skipAnomalyCheck) {
            const anomalies = detectOrderAnomalies(orderLines, adjustments, counts, selectedOrderDate, language)
            if (anomalies.length > 0) {
                setMassZeroConfirmed(false)
                setAnomalyModal({ open: true, anomalies, pendingAction: 'generate' })
                return
            }
        }

        setSaving(true)
        const { persistableLines: lines } = buildPersistableOrderLines(orderLines, adjustments, orderType)
        const autoFallback = buildAutoCountsFallback(orderLines)

        const res = await saveOrderDraft(
            storeId,
            selectedOrderDate,
            activeMonday,
            lines,
            user?.name,
            orderNotes || undefined,
            orderType,
            autoFallback
        )
        if (res.error) {
            alert(res.error)
        } else {
            if (res.alreadySentToQb) {
                alert(t('bodegaOrders.savedLocalPendingQbSync', { number: res.qbEstimateNumber || '' }))
            } else {
                alert(t('bodegaOrders.saved'))
            }
            loadedContextKeyRef.current = ''
            await loadData()
        }
        setSaving(false)
    }

    async function handleClosePilotCount() {
        if (!storeId || !pilotSession.enabled) return
        try {
            await flushPendingLeftoverSaves()
        } catch (flushErr: any) {
            alert(flushErr.message)
            return
        }
        if (!pilotSession.schemaReady) {
            alert('Primero aplica la migración 202609250001_inventory_automation_pilot.sql en Supabase.')
            return
        }
        if (!validateCompleteCounts(orderLines)) return
        if (!confirm('Cerrar el conteo físico y revelar la comparación automática? Después podrás revisar cada diferencia antes de generar el pedido oficial.')) return

        setClosingPilotCount(true)
        try {
            const comparisonLines = orderLines
                .filter(line => !line.is_extraordinary)
                .map(line => ({
                    inventory_item_id: line.inventory_item_id,
                    item_name: line.item_name,
                    physical_leftover: Number(line.leftover_value ?? line.effective_leftover ?? 0),
                    automatic_leftover: line.suggested_leftover ?? null,
                    par_value: Number(line.par_value) || 0,
                    rounding_rule: line.rounding_rule,
                }))

            const result = await finalizeInventoryPilotCount(storeId, selectedOrderDate, comparisonLines)
            if (result.error) {
                alert(result.error)
                return
            }
            const refreshed = await fetchInventoryPilotSession(storeId, selectedOrderDate, orderType)
            setPilotSession(refreshed)
            if (refreshed?.lines?.length) {
                const pilotMap = new Map(refreshed.lines.map((pl: any) => [pl.inventory_item_id, pl]))
                setOrderLines(prev => prev.map(line => {
                    const pl = pilotMap.get(line.inventory_item_id)
                    if (!pl) return line
                    return {
                        ...line,
                        suggested_leftover: pl.automatic_leftover ?? line.suggested_leftover,
                        variance: pl.variance ?? line.variance,
                        suggested_order_qty: pl.automatic_order_qty ?? line.suggested_order_qty,
                        tolerance_value: pl.tolerance_value,
                        within_tolerance: pl.within_tolerance,
                    }
                }))
            }
            setShowSuggestedCol(true)
            setShowPilotComparisonModal(true)
        } catch (error: any) {
            alert(`No se pudo cerrar el conteo: ${error.message}`)
        } finally {
            setClosingPilotCount(false)
        }
    }

    async function handleSendToQb(skipAnomalyCheck = false) {
        try {
            await flushPendingLeftoverSaves()
        } catch (flushErr: any) {
            alert(flushErr.message)
            return
        }
        if (!validateCompleteCounts(orderLines)) return

        const hardCapErr = validateHardCaps(orderLines, adjustments)
        if (hardCapErr) {
            alert(hardCapErr)
            return
        }

        if (!skipAnomalyCheck) {
            const anomalies = detectOrderAnomalies(orderLines, adjustments, counts, selectedOrderDate, language)
            if (anomalies.length > 0) {
                setMassZeroConfirmed(false)
                setAnomalyModal({ open: true, anomalies, pendingAction: 'qb' })
                return
            }
        }

        if (!confirm(t('bodegaOrders.confirmSend'))) return

        // SIEMPRE re-guardar las líneas antes de enviar a QB,
        // incluso si la orden ya existe (preservando ajustes manuales > 0 y cancelaciones en 0)
        setSaving(true)
        const { persistableLines: lines, positiveCount } = buildPersistableOrderLines(orderLines, adjustments, orderType)

        if (positiveCount === 0) {
            alert(t('bodegaOrders.noItemsToOrderError'))
            setSaving(false)
            return
        }

        const autoFallback = buildAutoCountsFallback(orderLines)
        const saveRes = await saveOrderDraft(
            storeId,
            selectedOrderDate,
            activeMonday,
            lines,
            user?.name,
            orderNotes || undefined,
            orderType,
            autoFallback
        )
        if (saveRes.error) { alert(saveRes.error); setSaving(false); return }
        const orderId = saveRes.orderId
        setSaving(false)

        setSendingToQb(true)
        try {
            const res = await fetch('/api/inventory/orders/send-to-qb', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ orderId, userEmail: user?.email })
            })
            const data = await res.json()

            // Si la sesión de QuickBooks ha expirado
            if (res.status === 401 || data.error === 'token_expired' || data.reauth_url) {
                const width = 600, height = 700;
                const left = (window.screen.width - width) / 2;
                const top = (window.screen.height - height) / 2;
                
                alert(t('bodegaOrders.qbSessionExpiredPrompt'));
                
                const popup = window.open(
                    '/api/integrations/quickbooks/auth',
                    'qb_auth_popup',
                    `width=${width},height=${height},left=${left},top=${top}`
                );

                if (popup) {
                    const handleMessage = async (e: MessageEvent) => {
                        if (e.data === 'qb_authorized') {
                            window.removeEventListener('message', handleMessage);
                            if (timer) clearInterval(timer);
                            // Reintentar de forma automática
                            alert(t('bodegaOrders.qbSessionStarted'));
                            setSendingToQb(true);
                            try {
                                const retryRes = await fetch('/api/inventory/orders/send-to-qb', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ orderId, userEmail: user?.email })
                                });
                                const retryData = await retryRes.json();
                                if (retryData.error) {
                                    alert(`Error: ${retryData.error}`);
                                } else {
                                    alert(t('bodegaOrders.orderSentDesc', { number: retryData.estimateNumber }));
                                    loadedContextKeyRef.current = '';
                                    await loadData();
                                }
                            } catch (retryErr: any) {
                                alert(`Error al reintentar: ${retryErr.message}`);
                            } finally {
                                setSendingToQb(false);
                            }
                        }
                    };
                    window.addEventListener('message', handleMessage);

                    // Limpiar listener si el popup se cierra
                    const timer = setInterval(() => {
                        if (popup.closed) {
                            clearInterval(timer);
                            window.removeEventListener('message', handleMessage);
                        }
                    }, 1000);
                } else {
                    alert(t('bodegaOrders.popupBlocked'));
                }
                setSendingToQb(false);
                return;
            }

            if (data.error) {
                alert(`Error: ${data.error}`)
            } else {
                alert(t('bodegaOrders.orderSentDesc', { number: data.estimateNumber }))
                loadedContextKeyRef.current = ''
                await loadData()
            }
        } catch (err: any) {
            alert(`Error: ${err.message}`)
        }
        setSendingToQb(false)
    }

    async function handleForceQbSync() {
        setSyncingQb(true)
        try {
            const res = await fetch('/api/inventory/sync-quickbooks', { method: 'POST' })
            const data = await res.json()

            // Si la sesión de QuickBooks ha expirado
            if (res.status === 401 || data.reauth_url) {
                const width = 600, height = 700;
                const left = (window.screen.width - width) / 2;
                const top = (window.screen.height - height) / 2;
                
                alert(t('bodegaOrders.qbSyncPrompt'));
                
                const popup = window.open(
                    '/api/integrations/quickbooks/auth',
                    'qb_auth_popup',
                    `width=${width},height=${height},left=${left},top=${top}`
                );

                if (popup) {
                    const handleMessage = async (e: MessageEvent) => {
                        if (e.data === 'qb_authorized') {
                            window.removeEventListener('message', handleMessage);
                            if (timer) clearInterval(timer);
                            alert(t('bodegaOrders.qbSyncRetrySessionStarted'));
                            setSyncingQb(true);
                            try {
                                const retryRes = await fetch('/api/inventory/sync-quickbooks', { method: 'POST' });
                                const retryData = await retryRes.json();
                                if (retryData.error) {
                                    alert(`Error: ${retryData.error}`);
                                } else {
                                    alert(t('bodegaOrders.qbSyncSuccess'));
                                    await loadData();
                                }
                            } catch (retryErr: any) {
                                alert(`Error al reintentar: ${retryErr.message}`);
                            } finally {
                                setSyncingQb(false);
                            }
                        }
                    };
                    window.addEventListener('message', handleMessage);

                    // Limpiar listener si el popup se cierra
                    const timer = setInterval(() => {
                        if (popup.closed) {
                            clearInterval(timer);
                            window.removeEventListener('message', handleMessage);
                        }
                    }, 1000);
                } else {
                    alert(t('bodegaOrders.popupBlocked'));
                }
                setSyncingQb(false);
                return;
            }

            if (data.error) {
                alert(`Error: ${data.error}`)
            } else {
                alert(t('bodegaOrders.qbSyncSuccess'))
                await loadData()
            }
        } catch (err: any) {
            alert(`Error: ${err.message}`)
        } finally {
            setSyncingQb(false)
        }
    }

    async function handleCloseWeek() {
        if (!storeId || !confirm(t('bodegaOrders.closeWeekConfirm'))) return
        setLoading(true)
        const res = await executeWeekRollover(storeId, activeMonday)
        if (res.error) {
            alert(res.error)
        } else {
            alert(t('bodegaOrders.weekClosed'))
            setActiveMonday(res.nextMonday!)
        }
        setLoading(false)
    }

    // Grid keyboard navigation
    function handleGridKeyDown(e: React.KeyboardEvent<HTMLInputElement>, r: number, c: number) {
        if (e.key === 'ArrowDown' || e.key === 'Enter') {
            e.preventDefault()
            document.getElementById(`input_${r + 1}_${c}`)?.focus()
        } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            document.getElementById(`input_${r - 1}_${c}`)?.focus()
        } else if (e.key === 'ArrowRight') {
            document.getElementById(`input_${r}_${c + 1}`)?.focus()
        } else if (e.key === 'ArrowLeft') {
            document.getElementById(`input_${r}_${c - 1}`)?.focus()
        }
    }

    // Count manually captured leftovers for today (AUTO_CYCLE_V2 rows are NOT counted as verified human counts)
    const capturedToday = items.filter(i =>
        counts[i.id]?.[selectedOrderDate] !== undefined &&
        (orderType !== 'daily' || countSources[i.id]?.[selectedOrderDate] !== 'auto_cycle_v2')
    ).length
    const sundayDate = addDays(activeMonday, 6)
    const capturedSunday = items.filter(i =>
        counts[i.id]?.[sundayDate] !== undefined &&
        (orderType !== 'daily' || countSources[i.id]?.[sundayDate] !== 'auto_cycle_v2')
    ).length

    // Summary cards for Order tab
    const itemsToOrder = orderLines.filter(l => {
        const { isReady, finalQty } = resolveEffectiveOrderLineQty(l, adjustments, orderType)
        return isReady && finalQty > 0
    }).length
    const excessItems = orderLines.filter(l => {
        const effLeft = l.leftover_value ?? l.effective_leftover ?? null
        return effLeft !== null && effLeft !== undefined && l.par_value > 0 && effLeft > l.par_value
    }).length
    const estimatedOrderCost = orderLines.reduce((sum, l) => {
        const { isReady, finalQty } = resolveEffectiveOrderLineQty(l, adjustments, orderType)
        if (!isReady || finalQty <= 0) return sum
        const unitCost = resolveEffectiveOrderUnitCost(l)
        return sum + (Number.isFinite(unitCost) ? finalQty * unitCost : 0)
    }, 0)

    // Balance de Control de Porciones para Carne Asada (#1 prioridad) y las 8 proteínas críticas
    const meatPortionBalances = orderType === 'daily'
        ? orderLines
              .map((l) => {
                  const meatKey = ORDER_PROTEIN_ID_TO_KEY.get(l.inventory_item_id)
                  if (!meatKey) return null
                  const bagLbs = MEAT_DEFAULT_BAG_LBS[meatKey]
                  const bagCost = resolveEffectiveOrderUnitCost(l)
                  const arrivedBags = Number(l.yesterday_order_qty ?? 0)
                  const posUsageBags =
                      l.theoretical_consumption !== null && l.theoretical_consumption !== undefined
                          ? Number(l.theoretical_consumption)
                          : null
                  const rawExpected =
                      l.raw_suggested_leftover !== null && l.raw_suggested_leftover !== undefined
                          ? Number(l.raw_suggested_leftover)
                          : l.suggested_leftover !== null && l.suggested_leftover !== undefined
                          ? Number(l.suggested_leftover)
                          : null
                  const expectedLeftoverBags =
                      l.suggested_leftover !== null && l.suggested_leftover !== undefined
                          ? Number(l.suggested_leftover)
                          : null
                  const openingBags =
                      rawExpected !== null && posUsageBags !== null
                          ? Number(Math.max(0, rawExpected + posUsageBags - arrivedBags).toFixed(1))
                          : null
                  const capturedVal = counts[l.inventory_item_id]?.[selectedOrderDate]
                  const physicalLeftoverBags =
                      capturedVal !== undefined
                          ? Number(capturedVal)
                          : l.count_source === 'manual' && l.leftover_value !== null
                          ? Number(l.leftover_value)
                          : null
                  const excessConsumedBags =
                      physicalLeftoverBags !== null && expectedLeftoverBags !== null
                          ? Number(((rawExpected ?? expectedLeftoverBags) - physicalLeftoverBags).toFixed(2))
                          : null
                  const excessConsumedLbs =
                      excessConsumedBags !== null ? Number((excessConsumedBags * bagLbs).toFixed(1)) : null
                  const dollarImpact =
                      excessConsumedBags !== null ? Number((excessConsumedBags * bagCost).toFixed(2)) : null
                  return {
                      itemId: l.inventory_item_id,
                      meatKey,
                      itemName: l.item_name,
                      bagLbs,
                      bagCost,
                      openingBags,
                      arrivedBags: Number(arrivedBags.toFixed(1)),
                      posUsageBags: posUsageBags !== null ? Number(posUsageBags.toFixed(2)) : null,
                      expectedLeftoverBags,
                      physicalLeftoverBags,
                      excessConsumedBags,
                      excessConsumedLbs,
                      dollarImpact,
                  }
              })
              .filter((row): row is NonNullable<typeof row> => Boolean(row))
              .sort((a, b) => {
                  if (a.meatKey === 'asada') return -1
                  if (b.meatKey === 'asada') return 1
                  return (b.dollarImpact || 0) - (a.dollarImpact || 0)
              })
        : []
    const meatPortionByItemId = new Map(meatPortionBalances.map((m) => [m.itemId, m]))

    const hasUnsavedAdjustments = (() => {
        const todayOrder = orders.find((o: any) => o.order_date === selectedOrderDate)
        const savedAdjMap: Record<string, number> = {}
        todayOrder?.inventory_order_lines?.forEach((l: any) => {
            if (l.adjusted_qty !== null && l.adjusted_qty !== undefined) {
                savedAdjMap[l.inventory_item_id] = Number(l.adjusted_qty)
            }
        })
        const activeEntries = Object.entries(adjustments).filter(([, v]) => v !== undefined && v !== '')
        if (activeEntries.length !== Object.keys(savedAdjMap).length) {
            // Ignorar ajustes 0 redundantes sobre ítems cuyo calculated_qty ya es 0 solo si no hay diferencias reales
            const hasDiff = orderLines.some(l => {
                const raw = adjustments[l.inventory_item_id]
                const cur = raw !== undefined && raw !== '' ? Number(raw) : undefined
                const sav = savedAdjMap[l.inventory_item_id]
                const curFinal = cur !== undefined && !isNaN(cur) ? cur : l.calculated_qty
                const savFinal = sav !== undefined ? sav : l.calculated_qty
                return curFinal !== savFinal || (cur !== undefined && sav === undefined && cur > 0)
            })
            if (hasDiff) return true
        }
        return activeEntries.some(([itemId, val]) => Number(val) !== savedAdjMap[itemId])
    })()

    // Compute the next day name + date for daily order header
    const tomorrow = new Date(selectedOrderDate + 'T12:00:00')
    tomorrow.setDate(tomorrow.getDate() + 1)
    const dayNames: Record<string, { es: string; en: string }> = {
        '0': { es: 'Domingo', en: 'Sunday' },
        '1': { es: 'Lunes', en: 'Monday' },
        '2': { es: 'Martes', en: 'Tuesday' },
        '3': { es: 'Miércoles', en: 'Wednesday' },
        '4': { es: 'Jueves', en: 'Thursday' },
        '5': { es: 'Viernes', en: 'Friday' },
        '6': { es: 'Sábado', en: 'Saturday' },
    }
    const tomorrowDayName = dayNames[String(tomorrow.getDay())]
    const tomorrowFormatted = `${String(tomorrow.getMonth() + 1).padStart(2, '0')}/${String(tomorrow.getDate()).padStart(2, '0')}/${tomorrow.getFullYear()}`

    // Separate orderable vs tracking-only lines vs extraordinary items
    const orderableLines = orderLines.filter(l => l.qb_item_id && l.qb_item_id !== 'TRACK_ONLY' && !l.is_extraordinary)
    const trackingLines = orderLines.filter(l => (!l.qb_item_id || l.qb_item_id === 'TRACK_ONLY') && !l.is_extraordinary)
    const extraordinaryLines = orderLines.filter(l => l.is_extraordinary)
    const selectedUtcDow = new Date(`${selectedOrderDate}T12:00:00Z`).getUTCDay()
    const isAutoOrderVisible = Boolean(
        orderType === 'daily' &&
        pilotSession.automationMode === 'auto_order_visible'
    )
    const isAssisted2Tier = Boolean(
        pilotSession.enabled &&
        pilotSession.schemaReady &&
        pilotSession.automationMode === 'assisted_2tier' &&
        !pilotSession.isSundayAnchor &&
        selectedUtcDow !== 6
    )
    const isPilotBlind = Boolean(
        pilotSession.enabled &&
        pilotSession.schemaReady &&
        pilotSession.automationMode === 'shadow_blind' &&
        pilotSession.status !== 'revealed'
    )
    const manualCapturedToday = orderLines.filter(l =>
        !l.is_extraordinary &&
        l.count_source === 'manual' &&
        l.leftover_value !== null &&
        l.leftover_value !== undefined
    ).length
    const autoBackedToday = orderLines.filter(l =>
        !l.is_extraordinary &&
        (l.effective_source === 'system_auto' || l.effective_source === 'auto_cycle_v2') &&
        l.effective_leftover !== null &&
        l.effective_leftover !== undefined
    ).length
    const readyTodayCount = orderLines.filter(l =>
        !l.is_extraordinary &&
        (
            (l.leftover_value !== null && l.leftover_value !== undefined) ||
            (l.effective_leftover !== null && l.effective_leftover !== undefined)
        )
    ).length
    const prefillableCycleCount = orderLines.filter(l =>
        !l.is_extraordinary &&
        l.sku_tier === 'cycle_stable' &&
        !isTrackOnlyOrderItem(l) &&
        !(l.leftover_value !== null && l.count_source === 'manual') &&
        l.suggested_leftover !== null &&
        l.suggested_leftover !== undefined &&
        l.suggested_leftover >= -1
    ).length
    const criticalRemainingToday = orderLines.filter(l =>
        !l.is_extraordinary &&
        l.sku_tier === 'critical_daily' &&
        (l.leftover_value === null || l.leftover_value === undefined)
    ).length
    const pilotCanClose = pilotSession.enabled && pilotSession.schemaReady
        && capturedToday === items.length && items.length > 0

    // ============================================================================
    // RENDER
    // ============================================================================
    return (
        <div className="p-4 md:p-6 max-w-[100vw] min-h-screen bg-slate-50 text-slate-800">
            {/* ============ LINK MODAL ============ */}
            {linkModal.open && (
                <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
                    <div className="bg-white rounded-2xl shadow-2xl p-6 w-full max-w-lg border border-blue-100">
                        <div className="flex justify-between items-center mb-4">
                            <h2 className="text-xl font-bold text-blue-900">{t('bodegaOrders.linkProduct')}</h2>
                            <button onClick={() => setLinkModal({ open: false, excelName: '' })} className="text-slate-400 hover:text-slate-700 transition-colors">
                                <X size={20} />
                            </button>
                        </div>
                        <p className="mb-4 text-slate-600">
                            {t('bodegaOrders.linkProductDesc')}: <strong className="text-blue-600">&quot;{linkModal.excelName}&quot;</strong>
                        </p>
                        <input
                            type="text"
                            placeholder={`🔍 ${t('bodegaOrders.searchItem')}`}
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            className="w-full border-2 border-slate-300 p-3 rounded-t-xl font-medium text-slate-700 outline-none focus:border-blue-500"
                        />
                        <div className="w-full border-2 border-t-0 border-slate-300 rounded-b-xl mb-5 max-h-48 overflow-y-auto bg-white">
                            {allItems.filter(i => (!i.excel_reference || i.excel_reference === linkModal.excelName) && i.name.toLowerCase().includes(searchTerm.toLowerCase())).map(i => (
                                <div
                                    key={i.id}
                                    onClick={() => setSelectedItemId(i.id)}
                                    className={`p-3 border-b border-slate-100 cursor-pointer transition-colors ${selectedItemId === i.id ? 'bg-blue-600 text-white' : 'hover:bg-blue-50'}`}
                                >
                                    {i.name} ({i.unit_type})
                                </div>
                            ))}
                            {allItems.filter(i => (!i.excel_reference || i.excel_reference === linkModal.excelName) && i.name.toLowerCase().includes(searchTerm.toLowerCase())).length === 0 && (
                                <div className="p-4 text-center text-slate-400">{t('bodegaOrders.noResults')}</div>
                            )}
                        </div>
                        <button
                            disabled={!selectedItemId}
                            onClick={handleSaveLink}
                            className="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold p-3 rounded-xl disabled:bg-slate-300 disabled:cursor-not-allowed transition-colors"
                        >
                            {t('bodegaOrders.saveLink')}
                        </button>
                    </div>
                </div>
            )}

            {/* ============ IDEAL PAR INFO MODAL ============ */}
            {showIdealInfo && (
                <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
                    <div className="bg-white rounded-2xl shadow-2xl p-6 w-full max-w-xl border border-violet-100 relative">
                        <button 
                            onClick={() => setShowIdealInfo(false)} 
                            className="absolute top-4 right-4 text-slate-400 hover:text-slate-600 transition-colors"
                        >
                            <X size={20} />
                        </button>
                        
                        <div className="flex items-center gap-3 mb-4 border-b border-slate-100 pb-3">
                            <div className="p-2 bg-violet-100 text-violet-700 rounded-lg">
                                <Info className="w-6 h-6" />
                            </div>
                            <div>
                                <h2 className="text-lg font-black text-slate-800">
                                    {language === 'es' ? '¿Cómo se calcula el PAR Ideal?' : 'How is Ideal PAR Calculated?'}
                                </h2>
                                <p className="text-xs text-slate-400">
                                    {language === 'es' ? 'Fórmulas automáticas del historial (Últimas 4 semanas)' : 'Automatic history formulas (Last 4 weeks)'}
                                </p>
                            </div>
                        </div>

                        <div className="space-y-4 text-sm text-slate-600 max-h-[60vh] overflow-y-auto pr-1">
                            {language === 'es' ? (
                                <>
                                    <p className="leading-relaxed">
                                        El <strong>PAR Ideal</strong> es una sugerencia matemática calculada automáticamente 
                                        por el sistema promediando las bases reales de las últimas <strong>4 semanas</strong> y aplicando ajustes inteligentes basados en los sobrantes diarios.
                                    </p>

                                    <div className="bg-slate-50 p-4 rounded-xl space-y-2 border border-slate-150">
                                        <h3 className="font-bold text-slate-800 text-xs uppercase tracking-wider text-emerald-700">📅 Lunes a Viernes:</h3>
                                        <p className="text-xs leading-relaxed">
                                            Se calcula el porcentaje de sobrante al final del día respecto a la base del día: <code>(Sobrante / PAR) × 100</code>.
                                        </p>
                                        <ul className="list-disc list-inside text-xs space-y-1.5 pl-1 text-slate-500">
                                            <li><strong className="text-amber-600">Exceso (&gt; 60% sobrante):</strong> Sobró demasiado producto. El PAR se reduce entre un <strong>10% y 15%</strong>.</li>
                                            <li><strong className="text-red-500">Escasez (&lt; 20% sobrante):</strong> Quedó muy poco o se agotó. El PAR se incrementa entre un <strong>10% y 20%</strong>.</li>
                                            <li><strong className="text-emerald-600">Rango Ideal (20% a 60%):</strong> El PAR se mantiene intacto.</li>
                                        </ul>
                                    </div>

                                    <div className="bg-slate-50 p-4 rounded-xl space-y-2 border border-slate-150">
                                        <h3 className="font-bold text-slate-800 text-xs uppercase tracking-wider text-indigo-700">📅 Sábado (Pedido de Fin de Semana):</h3>
                                        <p className="text-xs leading-relaxed">
                                            Dado que el pedido del sábado cubre tanto sábado como domingo, el sobrante se valida con el conteo físico del **Domingo por la noche**:
                                        </p>
                                        <ul className="list-disc list-inside text-xs space-y-1.5 pl-1 text-slate-500">
                                            <li><strong className="text-amber-600">Exceso (&gt; 40% sobrante el Domingo):</strong> El PAR del sábado se reduce un <strong>10% o 15%</strong>.</li>
                                            <li><strong className="text-red-500">Escasez (&lt; 15% sobrante el Domingo):</strong> El PAR del sábado se incrementa un <strong>10% o 20%</strong>.</li>
                                            <li><strong className="text-emerald-600">Rango Ideal (15% a 40%):</strong> El PAR del sábado se mantiene intacto.</li>
                                        </ul>
                                    </div>

                                    <p className="text-[11px] text-slate-400 italic">
                                        * Nota: Domingo siempre calcula PAR 0 ya que no hay entregas de bodega los domingos.
                                    </p>
                                </>
                            ) : (
                                <>
                                    <p className="leading-relaxed">
                                        The <strong>Ideal PAR</strong> is a mathematical suggestion automatically calculated 
                                        by the system by averaging the real bases of the last <strong>4 weeks</strong> and applying smart adjustments based on daily leftovers.
                                    </p>

                                    <div className="bg-slate-50 p-4 rounded-xl space-y-2 border border-slate-150">
                                        <h3 className="font-bold text-slate-800 text-xs uppercase tracking-wider text-emerald-700">📅 Monday to Friday:</h3>
                                        <p className="text-xs leading-relaxed">
                                            The leftover percentage at the end of the day relative to the daily base is calculated: <code>(Leftover / PAR) × 100</code>.
                                        </p>
                                        <ul className="list-disc list-inside text-xs space-y-1.5 pl-1 text-slate-500">
                                            <li><strong className="text-amber-600">Excess (&gt; 60% leftover):</strong> Too much leftover product. The PAR is reduced by <strong>10% to 15%</strong>.</li>
                                            <li><strong className="text-red-500">Shortage (&lt; 20% leftover):</strong> Too little or ran out. The PAR is increased by <strong>10% to 20%</strong>.</li>
                                            <li><strong className="text-emerald-600">Ideal Range (20% to 60%):</strong> The PAR remains unchanged.</li>
                                        </ul>
                                    </div>

                                    <div className="bg-slate-50 p-4 rounded-xl space-y-2 border border-slate-150">
                                        <h3 className="font-bold text-slate-800 text-xs uppercase tracking-wider text-indigo-700">📅 Saturday (Weekend Order):</h3>
                                        <p className="text-xs leading-relaxed">
                                            Since Saturday's order covers both Saturday and Sunday, leftovers are verified with **Sunday night's** physical count:
                                        </p>
                                        <ul className="list-disc list-inside text-xs space-y-1.5 pl-1 text-slate-500">
                                            <li><strong className="text-amber-600">Excess (&gt; 40% leftover on Sunday):</strong> Saturday's PAR is reduced by <strong>10% or 15%</strong>.</li>
                                            <li><strong className="text-red-500">Shortage (&lt; 15% leftover on Sunday):</strong> Saturday's PAR is increased by <strong>10% or 20%</strong>.</li>
                                            <li><strong className="text-emerald-600">Ideal Range (15% to 40%):</strong> Saturday's PAR remains unchanged.</li>
                                        </ul>
                                    </div>

                                    <p className="text-[11px] text-slate-400 italic">
                                        * Note: Sunday always calculates PAR 0 since there are no warehouse deliveries on Sundays.
                                    </p>
                                </>
                            )}
                        </div>
                        
                        <div className="mt-5 border-t border-slate-100 pt-4 flex justify-end">
                            <button
                                onClick={() => setShowIdealInfo(false)}
                                className="bg-violet-600 hover:bg-violet-700 text-white font-bold px-6 py-2.5 rounded-xl text-sm transition-colors shadow-sm"
                            >
                                Entendido
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ============ EDIT ESTIMATE MODAL ============ */}
            {editModal.open && editModal.order && (
                <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
                    <div className="bg-white rounded-3xl shadow-2xl max-w-3xl w-full max-h-[95vh] sm:max-h-[90vh] flex flex-col overflow-hidden transform transition-all border border-slate-100">
                        {/* Header */}
                        <div className="px-5 py-4 bg-slate-50 border-b border-slate-200/60 flex items-center justify-between">
                            <div>
                                <h2 className="text-base sm:text-lg font-black text-slate-800 flex items-center gap-1.5">
                                    {modalReadOnly ? '📋 Consultar Pedido' : '✏️ Editar Pedido'}
                                    {modalReadOnly && (
                                        <span className="text-[10px] font-bold bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full ml-1">
                                            {language === 'es' ? 'Solo lectura' : 'Read-only'}
                                        </span>
                                    )}
                                </h2>
                                <p className="text-xs text-slate-500 mt-0.5">
                                    Pedido del {editModal.order.order_date} ({formatStoreDisplayName(stores.find(s => String(s.id) === String(storeId))?.name || storeId)}) {editModal.order.qb_estimate_number && `| Estimate QB #${editModal.order.qb_estimate_number}`}
                                </p>
                            </div>
                            <button 
                                onClick={() => setEditModal({ open: false, order: null })} 
                                className="text-slate-400 hover:text-slate-700 bg-slate-100 hover:bg-slate-200 p-2 rounded-xl transition-all"
                            >
                                <X size={18} />
                            </button>
                        </div>

                        {/* Body (scrollable) */}
                        <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-4">
                            {/* Observations */}
                            <div className="flex flex-col gap-1">
                                <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">
                                    Observaciones / Notas
                                </label>
                                <textarea
                                    value={modalNotes}
                                    onChange={e => setModalNotes(e.target.value)}
                                    placeholder="Notas opcionales para este pedido..."
                                    rows={2}
                                    disabled={modalReadOnly}
                                    className={`w-full px-4 py-2 border border-slate-300 rounded-xl text-sm focus:ring-2 focus:ring-blue-400 focus:border-blue-400 resize-none placeholder:text-slate-400 ${modalReadOnly ? 'bg-slate-50 text-slate-500 cursor-not-allowed' : 'bg-white'}`}
                                />
                            </div>

                            {/* Table of items */}
                            <div className="border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
                                <div className="max-h-[50vh] overflow-y-auto">
                                    <table className="w-full text-xs sm:text-sm text-left border-collapse">
                                        <thead>
                                            <tr className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200 text-[11px] sm:text-xs">
                                                <th className="p-2 sm:p-3">{t('bodegaOrders.item')}</th>
                                                <th className="p-2 sm:p-3 text-center">{t('bodegaOrders.packagingCol')}</th>
                                                <th className="p-2 sm:p-3 text-center">{t('bodegaOrders.costCol')}</th>
                                                <th className="p-2 sm:p-3 text-center w-14 sm:w-16">PAR</th>
                                                <th className="p-2 sm:p-3 text-center w-20 sm:w-24">
                                                    {editModal.order?.order_type === 'uniforms' ? `🎽 ${t('bodegaOrders.inStock')}` : t('bodegaOrders.leftover')}
                                                </th>
                                                <th className="p-2 sm:p-3 text-center w-16 sm:w-20">{t('bodegaOrders.orderCol')}</th>
                                                <th className="p-2 sm:p-3 text-center w-20 sm:w-24" title={t('bodegaOrders.adjustColTooltip')}>{t('bodegaOrders.adjustCol')}</th>
                                                <th className="p-2 sm:p-3 text-center w-16 sm:w-20">{t('bodegaOrders.finalQty')}</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {modalLines.map((line: any, index: number) => {
                                                const modalOrderType: OrderType = editModal.order?.order_type || 'daily';
                                                const leftoverVal = line.leftover_value;
                                                const effectiveLeftVal = leftoverVal !== null && leftoverVal !== undefined
                                                    ? leftoverVal
                                                    : (line.effective_leftover ?? null);
                                                const hasEffectiveLeftover = effectiveLeftVal !== null && effectiveLeftVal !== undefined;
                                                const parVal = line.par_value || 0;
                                                const calculatedQty = line.calculated_qty;
                                                const adj = line.adjusted_qty;
                                                const hasAdj = adj !== null && adj !== undefined && adj !== '';
                                                const adjNum = hasAdj ? Number(adj) : undefined;
                                                const finalQty = adjNum !== undefined && !isNaN(adjNum) ? adjNum : calculatedQty;
                                                const isNegative = calculatedQty < 0;
                                                const hideCalculated = !line.is_extraordinary && !hasEffectiveLeftover && modalOrderType === 'daily';
                                                const hideFinal = !line.is_extraordinary && !hasEffectiveLeftover && !hasAdj && modalOrderType === 'daily';

                                                return (
                                                    <tr key={line.id || index} className="border-b border-slate-100 hover:bg-slate-50/50 transition-colors">
                                                        {/* Producto */}
                                                        <td className="p-2 sm:p-3">
                                                            {renderItemName(line.item_name, "font-semibold text-slate-800 leading-tight text-[11px] sm:text-[13px]")}
                                                        </td>
                                                        {/* Empaque (QB) */}
                                                        <td className="p-2 text-center text-slate-600 font-medium text-xs">
                                                            {line.unit_description || '-'}
                                                        </td>
                                                        {/* Costo (QB) */}
                                                        <td className="p-2 text-center text-slate-700 font-bold text-xs">
                                                            {line.purchase_unit_cost !== undefined && line.purchase_unit_cost !== null ? (
                                                                `$${resolveEffectiveOrderUnitCost(line).toFixed(2)}`
                                                            ) : (
                                                                '-'
                                                            )}
                                                            {(isPapelitoPieceOrderLine(line) || line.unit_measure) && (
                                                                <span className="text-[9px] text-slate-400 font-normal block">
                                                                    / {isPapelitoPieceOrderLine(line) ? 'pza' : line.unit_measure}
                                                                </span>
                                                            )}
                                                        </td>
                                                        {/* PAR */}
                                                        <td className="p-2 sm:p-3 text-center font-medium bg-emerald-50/30 text-emerald-800">
                                                            {parVal}
                                                        </td>
                                                        {/* Sobrante / En Existencia */}
                                                        <td className={`p-1 sm:p-1.5 text-center ${modalOrderType === 'uniforms' ? 'bg-emerald-50/40' : 'bg-orange-50/20'}`}>
                                                            {modalOrderType === 'uniforms' ? (
                                                                <span className="font-bold text-emerald-800 text-[11px] sm:text-xs">🎽 {leftoverVal !== null && leftoverVal !== undefined ? leftoverVal : 0}</span>
                                                            ) : modalReadOnly ? (
                                                                <span className="font-bold text-orange-800 text-[11px] sm:text-xs">{effectiveLeftVal !== null && effectiveLeftVal !== undefined ? effectiveLeftVal : '-'}</span>
                                                            ) : (
                                                                <input
                                                                    type="text"
                                                                    inputMode="decimal"
                                                                    value={leftoverVal !== null && leftoverVal !== undefined ? leftoverVal : ''}
                                                                    onChange={e => handleModalLeftoverChange(line.inventory_item_id, e.target.value)}
                                                                    onFocus={e => e.target.select()}
                                                                    placeholder={effectiveLeftVal !== null && effectiveLeftVal !== undefined ? t('bodegaOrders.autoPlaceholder', { val: effectiveLeftVal }) : t('bodegaOrders.leftover')}
                                                                    className="w-full p-1.5 text-center bg-white border border-orange-200 rounded-lg outline-none focus:ring-2 focus:ring-orange-400 font-bold text-orange-800 placeholder:text-cyan-700 placeholder:font-semibold text-[11px] sm:text-xs"
                                                                />
                                                            )}
                                                        </td>
                                                        {/* Pedir */}
                                                        <td className={`p-2 sm:p-3 text-center font-bold ${isNegative ? 'text-red-500 bg-red-50/20' : 'text-blue-700 bg-blue-50/10'}`}>
                                                            {hideCalculated ? '-' : calculatedQty}
                                                        </td>
                                                        {/* Ajuste */}
                                                        <td className="p-1 sm:p-1.5 text-center bg-indigo-50/10">
                                                            {modalReadOnly ? (
                                                                <span className="font-bold text-indigo-700 text-[11px] sm:text-xs">{hasAdj ? adj : '-'}</span>
                                                            ) : (
                                                                <input
                                                                    type="text"
                                                                    inputMode="decimal"
                                                                    title={t('bodegaOrders.adjustColTooltip')}
                                                                    value={hasAdj ? adj : ''}
                                                                    onChange={e => handleModalAdjustmentChange(line.inventory_item_id, e.target.value)}
                                                                    onFocus={e => e.target.select()}
                                                                    placeholder="-"
                                                                    className="w-full p-1.5 text-center bg-white border border-indigo-100 rounded-lg outline-none focus:ring-2 focus:ring-indigo-400 font-bold text-indigo-700 text-[11px] sm:text-xs"
                                                                />
                                                            )}
                                                        </td>
                                                        {/* Final */}
                                                        <td className={`p-2 sm:p-3 text-center font-black text-[12px] sm:text-sm ${finalQty > 0 ? 'text-slate-800 bg-slate-50/50' : 'text-slate-300'}`}>
                                                            {hideFinal ? '-' : finalQty}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            </div>

                            {/* ---- Combo de insumos extraordinarios (solo en modo edición) ---- */}
                            {!modalReadOnly && (
                                <div className="p-4 border-t border-slate-200 bg-indigo-50/10 flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                                    <span className="text-xs font-bold text-indigo-700 uppercase tracking-wider whitespace-nowrap flex items-center gap-1.5">
                                        🚨 {language === 'es' ? 'Agregar insumo extra:' : 'Add extra item:'}
                                    </span>
                                    <div className="relative flex-1 z-25">
                                        <input
                                            type="text"
                                            placeholder={language === 'es' ? 'Escribe el nombre del insumo para buscar...' : 'Type item name to search...'}
                                            value={modalExtraSearch}
                                            onChange={e => {
                                                setModalExtraSearch(e.target.value)
                                                setShowModalExtraDropdown(true)
                                            }}
                                            onFocus={() => setShowModalExtraDropdown(true)}
                                            className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl outline-none focus:ring-2 focus:ring-indigo-400 focus:border-indigo-400 font-medium"
                                        />
                                        
                                        {showModalExtraDropdown && modalExtraSearch.trim().length > 0 && (
                                            <div className="absolute left-0 right-0 bottom-full mb-1 z-30 bg-white border border-slate-200 rounded-xl shadow-xl max-h-60 overflow-y-auto">
                                                {mappedItems
                                                    .filter(item => {
                                                        const isAlreadyAdded = modalLines.some((l: any) => l.inventory_item_id === item.id)
                                                        const matchesSearch = item.name.toLowerCase().includes(modalExtraSearch.toLowerCase())
                                                        return !isAlreadyAdded && matchesSearch
                                                    })
                                                    .map(item => (
                                                        <button
                                                            key={item.id}
                                                            type="button"
                                                            onClick={() => {
                                                                const newModalLine = {
                                                                    id: `temp-${Date.now()}`,
                                                                    order_id: editModal.order?.id,
                                                                    inventory_item_id: item.id,
                                                                    item_name: item.name,
                                                                    unit_description: item.order_unit_description || item.unit_type,
                                                                    purchase_unit_cost: item.purchase_unit_cost,
                                                                    unit_measure: item.unit_measure,
                                                                    qb_item_id: item.qb_item_id,
                                                                    par_value: 0,
                                                                    leftover_value: 0,
                                                                    calculated_qty: 0,
                                                                    adjusted_qty: 1,
                                                                    is_extraordinary: true
                                                                }
                                                                setModalLines((prev: any[]) => [...prev, newModalLine])
                                                                setModalExtraSearch('')
                                                                setShowModalExtraDropdown(false)
                                                            }}
                                                            className="w-full px-4 py-2.5 text-left text-sm hover:bg-slate-50 transition-colors flex items-center justify-between border-b border-slate-100 last:border-0"
                                                        >
                                                            {renderItemName(item.name, "font-semibold text-slate-800")}
                                                            <span className="text-xs text-slate-400 font-medium">({item.unit_type})</span>
                                                        </button>
                                                    ))
                                                }
                                                {mappedItems.filter(item => {
                                                    const isAlreadyAdded = modalLines.some((l: any) => l.inventory_item_id === item.id)
                                                    const matchesSearch = item.name.toLowerCase().includes(modalExtraSearch.toLowerCase())
                                                    return !isAlreadyAdded && matchesSearch
                                                }).length === 0 && (
                                                    <div className="p-4 text-center text-xs text-slate-400">
                                                        {language === 'es' ? 'No se encontraron insumos' : 'No items found'}
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                    {showModalExtraDropdown && (
                                        <div 
                                            className="fixed inset-0 z-10 bg-transparent"
                                            onClick={() => setShowModalExtraDropdown(false)}
                                        />
                                    )}
                                </div>
                            )}
                        </div>

                        {/* Footer */}
                        <div className="px-5 py-4 bg-slate-50 border-t border-slate-200 flex flex-wrap gap-2 justify-end">
                            <button
                                onClick={() => setEditModal({ open: false, order: null })}
                                disabled={savingModal || sendingModal}
                                className="px-4 py-2 border border-slate-300 text-slate-700 rounded-xl font-bold text-xs sm:text-sm hover:bg-slate-100 transition-colors disabled:opacity-50"
                            >
                                {modalReadOnly ? (language === 'es' ? 'Cerrar' : 'Close') : 'Cancelar'}
                            </button>
                            {!modalReadOnly && (
                                <>
                                    <button
                                        onClick={handleSaveModalChanges}
                                        disabled={savingModal || sendingModal}
                                        className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-xs sm:text-sm shadow-sm transition-colors disabled:opacity-50 flex items-center gap-1.5"
                                    >
                                        <Save size={14} /> {savingModal ? 'Guardando...' : 'Guardar Local'}
                                    </button>
                                    <button
                                        onClick={handleSendModalToQb}
                                        disabled={savingModal || sendingModal}
                                        className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs sm:text-sm shadow-sm transition-colors disabled:opacity-50 flex items-center gap-1.5"
                                    >
                                        <Send size={14} /> {sendingModal ? 'Enviando...' : 'Enviar a QB'}
                                    </button>
                                </>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* ============ HEADER BAR ============ */}
            <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center mb-5 gap-4">
                <div>
                    <h1 className="text-2xl font-black text-slate-800 flex items-center gap-2">
                        📦 {orderType === 'daily' ? t('bodegaOrders.title') : orderType === 'liquids' ? t('bodegaOrders.liquidsTitle') : t('bodegaOrders.uniformsTitle')}
                        <button
                            onClick={() => setShowInfoModal(true)}
                            className="p-1 text-slate-400 hover:text-blue-600 hover:bg-slate-100 rounded-full transition-all"
                            title="Guía de uso / User guide"
                        >
                            <Info size={18} />
                        </button>
                    </h1>
                    <p className="text-slate-500 text-sm mt-0.5">{t('bodegaOrders.subtitle')}</p>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                    {/* Order Type Toggle */}
                    <div className="flex bg-slate-100 p-0.5 rounded-xl border border-slate-200 shadow-sm">
                        <button
                            onClick={() => setOrderType('daily')}
                            className={`flex items-center gap-1.5 px-3 py-2 rounded-lg font-bold text-xs transition-all ${
                                orderType === 'daily'
                                    ? 'bg-white text-slate-800 shadow-sm'
                                    : 'text-slate-500 hover:text-slate-700'
                            }`}
                        >
                            📦 {t('bodegaOrders.title')}
                        </button>
                        <button
                            onClick={() => setOrderType('liquids')}
                            className={`flex items-center gap-1.5 px-3 py-2 rounded-lg font-bold text-xs transition-all ${
                                orderType === 'liquids'
                                    ? 'bg-white text-slate-800 shadow-sm'
                                    : 'text-slate-500 hover:text-slate-700'
                            }`}
                        >
                            🧴 {t('bodegaOrders.liquidsTitle')}
                        </button>
                        <button
                            onClick={() => setOrderType('uniforms')}
                            className={`flex items-center gap-1.5 px-3 py-2 rounded-lg font-bold text-xs transition-all ${
                                orderType === 'uniforms'
                                    ? 'bg-white text-slate-800 shadow-sm'
                                    : 'text-slate-500 hover:text-slate-700'
                            }`}
                        >
                            🎽 {t('bodegaOrders.uniformsTitle')}
                        </button>
                    </div>

                    {/* Store selector — hidden for single-store managers, visible for admins/supervisors */}
                    {stores.length <= 1 ? (
                        <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl px-4 py-2.5 font-bold text-sm shadow-sm flex items-center gap-2">
                            <span className="text-base">📍</span>
                            {stores[0]?.name || '...'}
                        </div>
                    ) : (
                        <select
                            value={storeId}
                            onChange={e => {
                                setStoreId(e.target.value)
                                localStorage.setItem('teg_preparador_store', e.target.value)
                            }}
                            className="bg-white border border-slate-200 text-slate-700 rounded-xl px-4 py-2.5 font-bold focus:border-blue-500 focus:ring-2 focus:ring-blue-100 outline-none shadow-sm text-sm"
                        >
                            {stores.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                        </select>
                    )}

                    {/* Week navigator — only visible on weekly_config tab */}
                    {activeTab === 'weekly_config' && (
                        <div className="flex items-center gap-0 bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
                            <button className="px-3 py-2.5 hover:bg-slate-100 transition-colors" onClick={() => setActiveMonday(addDays(activeMonday, -7))}>
                                <ArrowLeft className="w-4 h-4 text-slate-500" />
                            </button>
                            <div className="px-3 py-2 font-bold text-sm border-x border-slate-200 min-w-[120px] text-center">
                                {isCurrentWeek && <span className="text-xs text-emerald-600 block font-medium">{t('bodegaOrders.currentWeek')}</span>}
                                {activeMonday}
                            </div>
                            <button className="px-3 py-2.5 hover:bg-slate-100 transition-colors" onClick={() => setActiveMonday(addDays(activeMonday, 7))}>
                                <ArrowRight className="w-4 h-4 text-slate-500" />
                            </button>
                        </div>
                    )}

                </div>
            </div>

            {/* QB Re-auth Alert Banner */}
            {qbAuthRequired && (
                <div className="mb-4 p-4 bg-amber-50 border border-amber-200 rounded-2xl flex items-center justify-between text-amber-800 text-sm shadow-2xs animate-fade-in max-w-5xl">
                    <div className="flex items-center gap-2 font-semibold">
                        <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0" />
                        <span>
                            {language === 'es' 
                                ? 'La sesión de QuickBooks ha expirado. Sincronización en vivo pausada.' 
                                : 'QuickBooks session expired. Live synchronization paused.'}
                        </span>
                    </div>
                    <button
                        onClick={handleForceQbSync}
                        disabled={syncingQb}
                        className="bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white font-bold px-4 py-2 rounded-xl text-xs transition-colors shadow-2xs flex items-center gap-1.5"
                    >
                        <RefreshCcw size={12} className={syncingQb ? 'animate-spin' : ''} />
                        {syncingQb 
                            ? (language === 'es' ? 'Autorizando...' : 'Authorizing...') 
                            : (language === 'es' ? 'Iniciar Sesión en QB' : 'Log In to QB')}
                    </button>
                </div>
            )}

            {/* ============ TAB BAR ============ */}
            <div className="flex gap-2 mb-0">
                {/* Tab: Pedido del Día */}
                <button
                    onClick={() => setActiveTab('daily_order')}
                    className={`flex items-center gap-2 px-6 py-3 rounded-t-2xl font-bold text-sm transition-all duration-200 border-t-[3px] ${
                        activeTab === 'daily_order'
                            ? 'bg-white border-t-blue-600 text-blue-800 shadow-sm'
                            : 'bg-slate-100 border-t-transparent text-slate-500 hover:bg-slate-200 hover:text-slate-700'
                    }`}
                >
                    📋 {t('bodegaOrders.dailyOrderTab')}
                    {itemsToOrder > 0 && (
                        <span className={`text-xs px-2 py-0.5 rounded-full font-bold ${
                            activeTab === 'daily_order' ? 'bg-blue-100 text-blue-700' : 'bg-slate-200 text-slate-600'
                        }`}>
                            {itemsToOrder}
                        </span>
                    )}
                </button>

                {/* Tab: Config Semanal */}
                <button
                    onClick={() => setActiveTab('weekly_config')}
                    className={`flex items-center gap-2 px-6 py-3 rounded-t-2xl font-bold text-sm transition-all duration-200 border-t-[3px] ${
                        activeTab === 'weekly_config'
                            ? 'bg-white border-t-indigo-600 text-indigo-800 shadow-sm'
                            : 'bg-slate-100 border-t-transparent text-slate-500 hover:bg-slate-200 hover:text-slate-700'
                    }`}
                >
                    ⚙️ {t('bodegaOrders.weeklyConfigTab')}
                </button>

                {/* Tab: Historial */}
                <button
                    onClick={() => setActiveTab('history')}
                    className={`flex items-center gap-2 px-6 py-3 rounded-t-2xl font-bold text-sm transition-all duration-200 border-t-[3px] ${
                        activeTab === 'history'
                            ? 'bg-white border-t-amber-500 text-amber-800 shadow-sm'
                            : 'bg-slate-100 border-t-transparent text-slate-500 hover:bg-slate-200 hover:text-slate-700'
                    }`}
                >
                    📄 {t('bodegaOrders.historyTab')}
                    {orders && orders.length > 0 && (
                        <span className={`text-xs px-2 py-0.5 rounded-full font-bold ${
                            activeTab === 'history' ? 'bg-amber-100 text-amber-700' : 'bg-slate-200 text-slate-600'
                        }`}>
                            {orders.length}
                        </span>
                    )}
                </button>

                {/* Tab: Sobrantes */}
                <button
                    onClick={() => setActiveTab('leftovers')}
                    className={`flex items-center gap-2 px-6 py-3 rounded-t-2xl font-bold text-sm transition-all duration-200 border-t-[3px] ${
                        activeTab === 'leftovers'
                            ? 'bg-white border-t-orange-500 text-orange-800 shadow-sm'
                            : 'bg-slate-100 border-t-transparent text-slate-500 hover:bg-slate-200 hover:text-slate-700'
                    }`}
                >
                    📦 {t('bodegaOrders.leftoversTab')}
                </button>
            </div>

            {/* ============ CONTENT ============ */}
            <div className="bg-white border border-slate-200 shadow-sm rounded-b-2xl rounded-tr-2xl min-h-[500px]">
                {loading ? (
                    <div className="p-16 text-center text-slate-400 flex flex-col items-center gap-3">
                        <div className="w-8 h-8 border-4 border-blue-200 border-t-blue-600 rounded-full animate-spin" />
                        {t('bodegaOrders.loading')}
                    </div>
                ) : (
                    <>
                        {/* ======================================================== */}
                        {/* TAB 1: DAILY ORDER                                       */}
                        {/* ======================================================== */}
                        {activeTab === 'daily_order' && (() => {
                            const existingOrder = orders.find((o: any) => o.order_date === selectedOrderDate)

                            if (!isCurrentWeek) {
                                return (
                                    <div className="p-16 text-center text-slate-400 flex flex-col items-center gap-4">
                                        <AlertTriangle className="w-10 h-10 text-amber-400" />
                                        <span className="text-lg font-bold text-slate-500">{t('bodegaOrders.notCurrentWeek')}</span>
                                        <button
                                            type="button"
                                            onClick={() => handleOrderDateChange(todayStr)}
                                            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-xl shadow-sm transition-all active:scale-95"
                                        >
                                            {t('bodegaOrders.backToToday')}
                                        </button>
                                    </div>
                                )
                            }

                            return (
                                <div>
                                    {/* ---- Header: Pedido para [TOMORROW] ---- */}
                                    <div className="px-5 pt-5 pb-3 flex flex-wrap items-center justify-between gap-4">
                                        <h2 className="text-xl font-black text-slate-800">
                                            📦 {t('bodegaOrders.orderForDate')} {tomorrowDayName?.es || ''} ({tomorrowFormatted})
                                        </h2>
                                        
                                        <div className="flex flex-wrap items-center gap-3">
                                            {/* Selector de fecha de conteo con botones de navegación rápida */}
                                            <div className="flex items-center gap-1.5 bg-blue-50 border border-blue-200 rounded-xl p-1 shadow-sm text-xs">
                                                <button
                                                    type="button"
                                                    onClick={() => handleOrderDateChange(addDays(selectedOrderDate, -1))}
                                                    className="px-2 py-1 bg-white hover:bg-blue-100 text-blue-800 font-bold rounded-lg border border-blue-200 shadow-2xs transition-all active:scale-95"
                                                    title="Ver fecha anterior (ej. Ayer)"
                                                >
                                                    ◀ Ayer
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => handleOrderDateChange(todayStr)}
                                                    className={`px-2 py-1 font-bold rounded-lg transition-all ${
                                                        selectedOrderDate === todayStr 
                                                            ? 'bg-blue-600 text-white shadow-2xs' 
                                                            : 'bg-white text-blue-700 hover:bg-blue-50 border border-blue-200'
                                                    }`}
                                                >
                                                    Hoy
                                                </button>
                                                <input
                                                    type="date"
                                                    value={selectedOrderDate}
                                                    onChange={e => handleOrderDateChange(e.target.value)}
                                                    className="bg-white text-blue-900 font-black outline-none cursor-pointer focus:ring-2 focus:ring-blue-500 rounded-lg px-2 py-1 border border-blue-300 font-sans"
                                                />
                                                <button
                                                    type="button"
                                                    onClick={() => handleOrderDateChange(addDays(selectedOrderDate, 1))}
                                                    className="px-2 py-1 bg-white hover:bg-blue-100 text-blue-800 font-bold rounded-lg border border-blue-200 shadow-2xs transition-all active:scale-95"
                                                    title="Ver fecha siguiente"
                                                >
                                                    Mañana ▶
                                                </button>
                                            </div>

                                            {/* Dropdown to override PAR base day field (only applicable to Daily Order) */}
                                            {orderType === 'daily' && (
                                                <div className="flex items-center gap-2 bg-slate-100 border border-slate-200 rounded-xl px-3 py-1.5 shadow-sm text-xs">
                                                    <span className="font-bold text-slate-500">📅 Usar PAR de:</span>
                                                    <select
                                                        value={overrideDayField}
                                                        onChange={e => setOverrideDayField(e.target.value)}
                                                        className="bg-transparent text-slate-700 font-bold outline-none cursor-pointer focus:text-blue-600 font-sans"
                                                    >
                                                        <option value="auto">Automático ({tomorrowDayName?.es || ''})</option>
                                                        <option value="mon_par">Lunes / Monday</option>
                                                        <option value="tue_par">Martes / Tuesday</option>
                                                        <option value="wed_par">Miércoles / Wednesday</option>
                                                        <option value="thu_par">Jueves / Thursday</option>
                                                        <option value="fri_par">Viernes / Friday</option>
                                                        <option value="sat_par">Sábado / Saturday</option>
                                                        <option value="sun_par">Domingo / Sunday</option>
                                                    </select>
                                                </div>
                                            )}

                                            {/* Selector de Incremento de PAR (Emergencia) */}
                                            <div className="flex items-center gap-2 bg-indigo-50 border border-indigo-200 rounded-xl px-3 py-1.5 shadow-sm text-xs text-indigo-800">
                                                <span className="font-bold text-indigo-700">{t('bodegaOrders.parBoost')}:</span>
                                                <select
                                                    value={parBoostPercent}
                                                    onChange={e => setParBoostPercent(Number(e.target.value))}
                                                    className="bg-transparent font-bold outline-none cursor-pointer text-indigo-900"
                                                >
                                                    <option value="0">{t('bodegaOrders.noBoost')}</option>
                                                    <option value="10">{t('bodegaOrders.boost10')}</option>
                                                    <option value="15">{t('bodegaOrders.boost15')}</option>
                                                    <option value="20">{t('bodegaOrders.boost20')}</option>
                                                    <option value="25">{t('bodegaOrders.boost25')}</option>
                                                </select>
                                            </div>
                                        </div>
                                    </div>

                                    {/* ---- Banner Explicativo de Cálculo ---- */}
                                    {orderType === 'uniforms' ? (
                                        <div className="mx-5 mb-3 p-3 bg-emerald-50/90 border border-emerald-200 rounded-xl flex items-center justify-between gap-3 text-xs text-emerald-900 shadow-2xs">
                                            <div className="flex items-center gap-2">
                                                <span className="text-base">🎽</span>
                                                <div>
                                                    <span className="font-bold text-emerald-950">Sincronización en Vivo con Módulo de Uniformes: </span>
                                                    <span className="font-medium bg-white px-2 py-0.5 rounded border border-emerald-200 text-emerald-900">
                                                        PAR = Stock Mínimo | Sobrante = En Existencia Real | Pedir = PAR − Sobrante
                                                    </span>
                                                </div>
                                            </div>
                                            <span className="text-[11px] font-semibold text-emerald-800 bg-emerald-100 px-2 py-1 rounded-lg border border-emerald-300">
                                                ✨ Captura automática activa. No requiere ingresar sobrantes manualmente.
                                            </span>
                                        </div>
                                    ) : (
                                        <div className="mx-5 mb-3 p-3 bg-cyan-50/80 border border-cyan-200 rounded-xl flex items-center justify-between gap-3 text-xs text-cyan-900 shadow-2xs">
                                            <div className="flex items-center gap-2">
                                                <span className="text-base">🤖</span>
                                                <div>
                                                    <span className="font-bold text-cyan-950">{t('bodegaOrders.theoreticalLeftoverFormulaLabel')}</span>
                                                    <span className="font-mono font-semibold bg-white px-2 py-0.5 rounded border border-cyan-200 text-cyan-900">
                                                        {language === 'es'
                                                            ? `Sobrante Ayer + Llegó Hoy AM − Ventas Toast (${selectedOrderDate})`
                                                            : `Yesterday Leftover + Today AM Arrival − Toast Sales (${selectedOrderDate})`}
                                                    </span>
                                                </div>
                                            </div>
                                            {selectedOrderDate === todayStr && (
                                                <span className="text-[11px] font-semibold text-cyan-800 bg-cyan-100 px-2 py-1 rounded-lg border border-cyan-300">
                                                    💡 Consejo: Cambia a una fecha pasada (ej. <b>◀ Ayer</b>) para auditar ventas cerradas.
                                                </span>
                                            )}
                                        </div>
                                    )}

                                    {pilotSession.enabled && (
                                        <div className={`mx-5 mb-4 p-4 rounded-xl border flex flex-wrap items-center justify-between gap-3 shadow-sm ${
                                            isAutoOrderVisible
                                                ? 'bg-sky-50/90 border-sky-200 text-sky-950'
                                                : isAssisted2Tier
                                                ? 'bg-amber-50/90 border-amber-300 text-amber-950'
                                                : isPilotBlind
                                                ? 'bg-violet-50 border-violet-200 text-violet-900'
                                                : 'bg-emerald-50 border-emerald-200 text-emerald-900'
                                        }`}>
                                            <div className="space-y-1.5">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span className="font-black text-sm">
                                                        {isAutoOrderVisible
                                                            ? t('bodegaOrders.autoVisibleBannerTitle', { store: pilotSession.storeName || '' })
                                                            : pilotSession.automationMode === 'assisted_2tier' && pilotSession.isSundayAnchor
                                                            ? t('bodegaOrders.sundayAnchorTitle')
                                                            : isAssisted2Tier
                                                            ? t('bodegaOrders.assisted2TierTitle', { store: pilotSession.storeName || '' })
                                                            : isPilotBlind
                                                            ? `🔒 Piloto ${pilotSession.storeName || 'de inventario'} · Conteo ciego`
                                                            : `✅ Piloto ${pilotSession.storeName || 'de inventario'} · Comparación revelada`}
                                                    </span>
                                                    {isAutoOrderVisible && (
                                                        <span className="text-[11px] font-bold bg-white/90 text-sky-900 border border-sky-300 px-2.5 py-0.5 rounded-full shadow-2xs">
                                                            {t('bodegaOrders.autoVisibleProgressBadge', {
                                                                manual: manualCapturedToday,
                                                                auto: autoBackedToday
                                                            })}
                                                        </span>
                                                    )}
                                                    {isAssisted2Tier && criticalRemainingToday > 0 && (
                                                        <span className="text-[11px] font-bold bg-red-100 text-red-800 border border-red-200 px-2 py-0.5 rounded-full">
                                                            {t('bodegaOrders.criticalRemainingBadge', { count: criticalRemainingToday })}
                                                        </span>
                                                    )}
                                                </div>
                                                <p className="text-xs max-w-3xl leading-relaxed">
                                                    {isAutoOrderVisible
                                                        ? t('bodegaOrders.autoVisibleBannerDesc')
                                                        : pilotSession.automationMode === 'assisted_2tier' && pilotSession.isSundayAnchor
                                                        ? t('bodegaOrders.sundayAnchorDesc')
                                                        : isAssisted2Tier
                                                        ? t('bodegaOrders.assisted2TierDesc')
                                                        : isPilotBlind
                                                        ? 'Captura primero todos los sobrantes físicos. El cálculo automático y el pedido permanecen ocultos para no influir en el conteo.'
                                                        : `El conteo físico sigue siendo el oficial. La estimación automática se muestra solo para validar su precisión${pilotSession.completedBy ? ` · Cerrado por ${pilotSession.completedBy}` : ''}.`}
                                                </p>
                                                {pilotSession.canManageMode && (
                                                    <div className="flex flex-wrap items-center gap-2 pt-1">
                                                        <span className="text-[11px] font-bold uppercase tracking-wider opacity-80">
                                                            {t('bodegaOrders.automationModeLabel')}
                                                        </span>
                                                        <select
                                                            value={pilotSession.automationMode || 'auto_order_visible'}
                                                            disabled={switchingAutomationMode}
                                                            onChange={(e) => handleSwitchAutomationMode(e.target.value as InventoryAutomationMode)}
                                                            className="bg-white border border-slate-300 text-slate-800 rounded-lg px-2.5 py-1 text-xs font-bold shadow-2xs outline-none cursor-pointer"
                                                        >
                                                            <option value="auto_order_visible">{t('bodegaOrders.automationModeAutoVisible')}</option>
                                                            <option value="assisted_2tier">{t('bodegaOrders.automationModeAssisted2Tier')}</option>
                                                            <option value="shadow_blind">{t('bodegaOrders.automationModeShadowBlind')}</option>
                                                            <option value="off">{t('bodegaOrders.automationModeOff')}</option>
                                                        </select>
                                                    </div>
                                                )}
                                                {!pilotSession.schemaReady && (
                                                    <p className="text-xs font-bold text-red-700 mt-2">
                                                        Falta aplicar en Supabase la migración 202609250001_inventory_automation_pilot.sql.
                                                    </p>
                                                )}
                                            </div>
                                            <div className="flex flex-wrap items-center gap-2">
                                                <button
                                                    type="button"
                                                    onClick={() => setShowTransferModal(true)}
                                                    className="px-3.5 py-2.5 rounded-xl bg-white hover:bg-indigo-50 text-indigo-800 border border-indigo-300 text-xs font-black shadow-2xs flex items-center gap-1.5 cursor-pointer transition-all"
                                                >
                                                    <ArrowRightLeft size={13} />
                                                    <span>{t('food_cost.store_transfers.open_btn')}</span>
                                                </button>
                                                {orderType === 'daily' && (
                                                    <>
                                                        <button
                                                            type="button"
                                                            onClick={handleRefreshToastSales}
                                                            disabled={refreshingToast || loading}
                                                            className="px-3.5 py-2.5 rounded-xl bg-white hover:bg-sky-100/70 text-sky-900 border border-sky-300 text-xs font-black shadow-2xs flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-all"
                                                        >
                                                            <RefreshCcw size={13} className={refreshingToast ? 'animate-spin' : ''} />
                                                            <span>{refreshingToast ? t('bodegaOrders.refreshingToast') : t('bodegaOrders.refreshToastBtn')}</span>
                                                        </button>
                                                    </>
                                                )}
                                                {isAssisted2Tier && (
                                                    <button
                                                        type="button"
                                                        onClick={handlePrefillCycleCounts}
                                                        disabled={prefillingCycle || prefillableCycleCount === 0}
                                                        className="px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-black shadow-sm disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-all"
                                                    >
                                                        {prefillingCycle
                                                            ? t('bodegaOrders.prefillingStable')
                                                            : t('bodegaOrders.prefillStableBtn', { count: prefillableCycleCount })}
                                                    </button>
                                                )}
                                                {pilotSession.status === 'revealed' && pilotSession.lines && pilotSession.lines.length > 0 ? (
                                                    <button
                                                        type="button"
                                                        onClick={() => setShowPilotComparisonModal(true)}
                                                        className="px-4 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-black shadow-sm flex items-center gap-2 cursor-pointer transition-all hover:shadow"
                                                    >
                                                        <span>📊</span>
                                                        <span>{t('bodegaOrders.viewPilotComparison')} ({pilotSession.lines.length})</span>
                                                    </button>
                                                ) : !isAutoOrderVisible ? (
                                                    <button
                                                        type="button"
                                                        onClick={handleClosePilotCount}
                                                        disabled={!pilotCanClose || closingPilotCount}
                                                        className="px-4 py-2.5 rounded-xl bg-violet-700 hover:bg-violet-800 text-white text-xs font-black disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                                                    >
                                                        {closingPilotCount ? 'Cerrando...' : `Cerrar conteo y comparar (${capturedToday}/${items.length})`}
                                                    </button>
                                                ) : pilotCanClose ? (
                                                    <button
                                                        type="button"
                                                        onClick={handleClosePilotCount}
                                                        disabled={closingPilotCount}
                                                        className="px-3.5 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-black shadow-sm cursor-pointer transition-all"
                                                    >
                                                        {closingPilotCount ? 'Cerrando...' : `📊 Guardar comparativa (${capturedToday}/${items.length})`}
                                                    </button>
                                                ) : null}
                                            </div>
                                        </div>
                                    )}

                                    {/* ---- Success banner if already sent to QB ---- */}
                                    {existingOrder?.qb_estimate_number && (
                                        <div className="mx-5 mb-4 bg-emerald-50 border border-emerald-200 p-4 rounded-xl flex flex-wrap gap-4 items-center justify-between shadow-sm">
                                            <div className="flex items-center gap-3">
                                                <div className="p-2 bg-emerald-100 text-emerald-700 rounded-lg">
                                                    <Check className="w-5 h-5" />
                                                </div>
                                                <div>
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        <h4 className="font-bold text-slate-800 text-sm">
                                                            {t('bodegaOrders.orderSent')}
                                                        </h4>
                                                        {existingOrder?.qb_invoice_number && (
                                                            <span className="text-[11px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200 px-2.5 py-0.5 rounded-full">
                                                                {t('bodegaOrders.qbInvoiceReconciledBadge', { number: existingOrder.qb_invoice_number })}
                                                            </span>
                                                        )}
                                                    </div>
                                                    <p className="text-xs text-slate-500">
                                                        {t('bodegaOrders.orderSentDesc', { number: existingOrder.qb_estimate_number })}
                                                    </p>
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <button 
                                                    onClick={() => window.open(`/api/inventory/orders/estimate-pdf?estimateId=${existingOrder.qb_estimate_id}`, '_blank')}
                                                    className="flex items-center gap-1.5 bg-white border border-emerald-200 text-emerald-700 hover:bg-emerald-50 px-3.5 py-2 rounded-xl font-bold text-xs shadow-sm transition-all"
                                                >
                                                    <Download size={14} /> {t('bodegaOrders.printPdf')}
                                                </button>
                                            </div>
                                        </div>
                                    )}

                                    {/* ---- Summary cards ---- */}
                                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 px-5 pb-4">
                                        <div className="bg-blue-50 rounded-xl p-4 border border-blue-100">
                                            <div className="text-xs text-blue-500 font-bold uppercase tracking-wider">{t('bodegaOrders.totalItemsToOrder')}</div>
                                            <div className="flex items-baseline justify-between gap-2 mt-1">
                                                <span className="text-3xl font-black text-blue-700">{isPilotBlind ? '🔒' : itemsToOrder}</span>
                                                {!isPilotBlind && estimatedOrderCost > 0 && (
                                                    <span className="text-xs font-bold text-blue-800 bg-blue-100/80 border border-blue-200 px-2 py-0.5 rounded-lg">
                                                        {t('bodegaOrders.estimatedOrderTotal')}: ${estimatedOrderCost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                        <div className="bg-amber-50 rounded-xl p-4 border border-amber-100">
                                            <div className="text-xs text-amber-500 font-bold uppercase tracking-wider">{t('bodegaOrders.excessItems')}</div>
                                            <div className="text-3xl font-black text-amber-600 mt-1">{isPilotBlind ? '🔒' : excessItems}</div>
                                        </div>
                                        <div className="bg-emerald-50 rounded-xl p-4 border border-emerald-100">
                                            <div className="text-xs text-emerald-500 font-bold uppercase tracking-wider">{t('bodegaOrders.qbEstimate')}</div>
                                            <div className="text-lg font-black text-emerald-700 mt-1">
                                                {existingOrder?.qb_estimate_number
                                                    ? `#${existingOrder.qb_estimate_number}`
                                                    : '—'}
                                            </div>
                                            {existingOrder?.qb_invoice_number && (
                                                <div className="text-[11px] font-bold text-indigo-700 mt-0.5">
                                                    {t('bodegaOrders.qbInvoiceReconciledBadge', { number: existingOrder.qb_invoice_number })}
                                                </div>
                                            )}
                                        </div>
                                    </div>

                                    {/* ---- Banner de Balance de Control de Porciones (Carne Asada #1 + Proteínas Críticas) ---- */}
                                    {orderType === 'daily' && !isPilotBlind && meatPortionBalances.length > 0 && (() => {
                                        const asadaRow = meatPortionBalances.find((m) => m.meatKey === 'asada') || meatPortionBalances[0]
                                        const otherMeats = meatPortionBalances.filter((m) => m.itemId !== asadaRow.itemId)
                                        const hasAsadaAlert = (asadaRow.excessConsumedBags ?? 0) >= 1.5
                                        return (
                                            <div className={`mx-5 mb-4 rounded-xl border p-3.5 shadow-2xs ${
                                                hasAsadaAlert
                                                    ? 'bg-rose-50/90 border-rose-300 text-rose-950'
                                                    : 'bg-slate-50/90 border-slate-200 text-slate-800'
                                            }`}>
                                                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                                                    <div className="flex items-center gap-2">
                                                        <span className={`px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wider ${
                                                            hasAsadaAlert ? 'bg-rose-600 text-white' : 'bg-red-700 text-white'
                                                        }`}>
                                                            🥩 {language === 'en' ? 'Portion Control Balance' : 'Balance de Control de Porciones'}
                                                        </span>
                                                        <span className="text-xs font-extrabold">
                                                            {asadaRow.itemName} ({asadaRow.bagLbs} lb · ${asadaRow.bagCost.toFixed(2)})
                                                        </span>
                                                    </div>
                                                    {asadaRow.excessConsumedBags !== null ? (
                                                        <span className={`text-xs font-black px-2.5 py-0.5 rounded-full border ${
                                                            asadaRow.excessConsumedBags >= 1.5
                                                                ? 'bg-rose-100 text-rose-800 border-rose-300'
                                                                : asadaRow.excessConsumedBags > 0.5
                                                                ? 'bg-amber-100 text-amber-800 border-amber-300'
                                                                : 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                                        }`}>
                                                            {asadaRow.excessConsumedBags > 0
                                                                ? `${language === 'en' ? 'Excess Used' : 'Exceso Usado'}: +${asadaRow.excessConsumedBags} ${language === 'en' ? 'bags' : 'bolsas'} (+${asadaRow.excessConsumedLbs} lb · +$${Math.abs(asadaRow.dollarImpact || 0).toFixed(2)})`
                                                                : `${language === 'en' ? 'On Target' : 'En Meta'}: ${asadaRow.excessConsumedBags} ${language === 'en' ? 'bags' : 'bolsas'} (${asadaRow.excessConsumedLbs} lb)`}
                                                        </span>
                                                    ) : (
                                                        <span className="text-[11px] font-semibold text-slate-500">
                                                            {language === 'en'
                                                                ? 'Enter physical leftover to verify portion variance before submitting'
                                                                : 'Captura el sobrante físico para verificar varianza de porciones antes de enviar'}
                                                        </span>
                                                    )}
                                                </div>

                                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-mono bg-white/85 border border-slate-200/80 rounded-lg px-3 py-2">
                                                    <span>
                                                        <strong>{language === 'en' ? 'Opening' : 'Inicial'}:</strong>{' '}
                                                        {asadaRow.openingBags !== null ? `${asadaRow.openingBags}` : '—'}
                                                    </span>
                                                    <span className="text-slate-400">+</span>
                                                    <span>
                                                        <strong>{language === 'en' ? 'Arrivals' : 'Llegadas'}:</strong> {asadaRow.arrivedBags}
                                                    </span>
                                                    <span className="text-slate-400">−</span>
                                                    <span>
                                                        <strong>{language === 'en' ? 'POS Usage' : 'Consumo POS'}:</strong>{' '}
                                                        {asadaRow.posUsageBags !== null ? `${asadaRow.posUsageBags}` : '—'}
                                                    </span>
                                                    <span className="text-slate-400">=</span>
                                                    <span className="text-cyan-800 font-bold">
                                                        {language === 'en' ? 'Expected Leftover' : 'Sobrante Esperado'}:{' '}
                                                        {asadaRow.expectedLeftoverBags !== null ? `${asadaRow.expectedLeftoverBags}` : '—'}
                                                    </span>
                                                    <span className="text-slate-400">vs</span>
                                                    <span className="text-orange-800 font-bold">
                                                        {language === 'en' ? 'Physical Leftover' : 'Sobrante Físico'}:{' '}
                                                        {asadaRow.physicalLeftoverBags !== null ? `${asadaRow.physicalLeftoverBags}` : '—'}
                                                    </span>
                                                </div>

                                                {otherMeats.some((m) => m.expectedLeftoverBags !== null || m.physicalLeftoverBags !== null) && (
                                                    <div className="flex flex-wrap items-center gap-1.5 mt-2">
                                                        {otherMeats.map((m) => {
                                                            const over = (m.excessConsumedBags ?? 0) >= 1
                                                            return (
                                                                <span
                                                                    key={m.itemId}
                                                                    className={`text-[10px] font-semibold px-2 py-0.5 rounded-md border ${
                                                                        m.excessConsumedBags === null
                                                                            ? 'bg-white text-slate-600 border-slate-200'
                                                                            : over
                                                                            ? 'bg-rose-100 text-rose-800 border-rose-200 font-bold'
                                                                            : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                                                    }`}
                                                                >
                                                                    {m.itemName}: {language === 'en' ? 'Exp' : 'Esp'} {m.expectedLeftoverBags ?? '—'} vs {language === 'en' ? 'Phys' : 'Fís'} {m.physicalLeftoverBags ?? '—'}
                                                                    {m.excessConsumedBags !== null && m.excessConsumedBags > 0 ? ` (+${m.excessConsumedBags}b / +$${Math.abs(m.dollarImpact || 0).toFixed(0)})` : ''}
                                                                </span>
                                                            )
                                                        })}
                                                    </div>
                                                )}
                                            </div>
                                        )
                                    })()}

                                    {/* ---- Progress bar ---- */}
                                    <div className="px-5 pb-3">
                                        <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                                            <span className="text-xs font-bold text-slate-500">
                                                {t('bodegaOrders.itemsCaptured', { count: capturedToday, total: items.length })}
                                            </span>
                                            <div className="flex flex-wrap items-center gap-2">
                                                {isAutoOrderVisible && readyTodayCount > 0 && (
                                                    <span className="text-xs font-bold text-sky-800 bg-sky-100 border border-sky-200 px-3 py-0.5 rounded-full flex items-center gap-1">
                                                        🤖 {t('bodegaOrders.readyForQbStatus', { ready: readyTodayCount, total: items.length })}
                                                    </span>
                                                )}
                                                {capturedToday === items.length && items.length > 0 && (
                                                    <span className="text-xs font-bold text-emerald-600 bg-emerald-100 px-3 py-0.5 rounded-full flex items-center gap-1">
                                                        <Check size={12} /> {t('bodegaOrders.allItemsCaptured')}
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                        <div className="w-full bg-slate-200 rounded-full h-1.5 overflow-hidden flex">
                                            <div
                                                className="bg-emerald-500 h-1.5 transition-all duration-500"
                                                style={{ width: `${items.length ? (capturedToday / items.length) * 100 : 0}%` }}
                                            />
                                            {isAutoOrderVisible && readyTodayCount > capturedToday && (
                                                <div
                                                    className="bg-sky-400 h-1.5 transition-all duration-500"
                                                    style={{ width: `${items.length ? ((readyTodayCount - capturedToday) / items.length) * 100 : 0}%` }}
                                                />
                                            )}
                                        </div>
                                    </div>

                                    {leftoverSyncError && (
                                        <div className="mx-5 mb-3 p-3 bg-red-50 border border-red-200 rounded-xl flex items-center justify-between text-xs text-red-800 font-semibold shadow-2xs">
                                            <div className="flex items-center gap-2">
                                                <span>⚠️</span>
                                                <span>{leftoverSyncError}</span>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => setLeftoverSyncError(null)}
                                                className="text-red-500 hover:text-red-700 text-xs px-2 py-0.5 rounded font-bold cursor-pointer"
                                            >
                                                ✕
                                            </button>
                                        </div>
                                    )}

                                    {/* ---- Action buttons (Top duplicate for easy access) ---- */}
                                    <div className="mx-5 mb-4 p-4 bg-slate-50 border border-slate-200 rounded-xl flex flex-wrap gap-3 justify-end items-center">
                                        <span className="text-xs font-black text-slate-500 uppercase tracking-wider mr-auto">
                                            ⚡ Acciones Rápidas
                                        </span>

                                        {/* Column Visibility Toggles */}
                                        <div className="flex items-center gap-1.5 bg-white border border-slate-200 rounded-xl p-1 shadow-2xs text-xs font-semibold select-none">
                                            <span className="text-slate-400 font-bold text-[11px] uppercase px-1.5 flex items-center gap-1">
                                                <Eye size={12} /> {t('bodegaOrders.toggleColumns')}:
                                            </span>
                                            <button
                                                type="button"
                                                onClick={toggleParIdealCol}
                                                className={`px-2.5 py-1 rounded-lg transition-all text-xs font-bold flex items-center gap-1 cursor-pointer ${
                                                    showParIdealCol
                                                        ? 'bg-violet-100 text-violet-800 border border-violet-300 shadow-2xs'
                                                        : 'bg-slate-100 text-slate-400 border border-slate-200 hover:bg-slate-200 line-through opacity-70'
                                                }`}
                                                title="Mostrar u ocultar la columna PAR Ideal"
                                            >
                                                {showParIdealCol ? <Eye size={12} /> : <EyeOff size={12} />} {t('bodegaOrders.toggleParIdeal')}
                                            </button>
                                            <button
                                                type="button"
                                                onClick={toggleSuggestedCol}
                                                className={`px-2.5 py-1 rounded-lg transition-all text-xs font-bold flex items-center gap-1 cursor-pointer ${
                                                    showSuggestedCol
                                                        ? 'bg-cyan-100 text-cyan-800 border border-cyan-300 shadow-2xs'
                                                        : 'bg-slate-100 text-slate-400 border border-slate-200 hover:bg-slate-200 line-through opacity-70'
                                                }`}
                                                title={t('bodegaOrders.toggleSuggestedTooltip')}
                                            >
                                                {showSuggestedCol ? <Eye size={12} /> : <EyeOff size={12} />} {t('bodegaOrders.toggleSuggested')}
                                            </button>
                                        </div>

                                        {/* Live Sync Indicator */}
                                        <div className={`flex items-center gap-1.5 px-3 py-2 border rounded-xl shadow-2xs select-none ${hasUnsavedAdjustments && !isLiveSaving ? 'bg-amber-50 border-amber-200' : 'bg-white border-slate-200'}`}>
                                            <span className={`w-2.5 h-2.5 rounded-full transition-all ${isLiveSaving ? 'bg-amber-500 animate-ping' : hasUnsavedAdjustments ? 'bg-amber-500' : 'bg-emerald-500'}`} />
                                            <span className={`text-[11px] font-bold ${hasUnsavedAdjustments && !isLiveSaving ? 'text-amber-800' : 'text-slate-600'}`}>
                                                {isLiveSaving 
                                                    ? (language === 'es' ? 'Guardando en la nube...' : 'Saving to cloud...') 
                                                    : hasUnsavedAdjustments
                                                        ? t('bodegaOrders.unsavedAdjustmentsBadge')
                                                        : (language === 'es' ? 'Sincronizado' : 'Synced')}
                                            </span>
                                        </div>

                                        {orderType === 'daily' && !pilotSession.enabled && (
                                            <button
                                                type="button"
                                                onClick={handleRefreshToastSales}
                                                disabled={refreshingToast || loading}
                                                className="flex items-center gap-1.5 bg-sky-50 hover:bg-sky-100 text-sky-900 border border-sky-200 px-3.5 py-2.5 rounded-xl font-bold text-xs shadow-sm transition-colors disabled:opacity-50"
                                            >
                                                <RefreshCcw size={14} className={refreshingToast ? 'animate-spin' : ''} />
                                                {refreshingToast ? t('bodegaOrders.refreshingToast') : t('bodegaOrders.refreshToastBtn')}
                                            </button>
                                        )}
                                        <button
                                            onClick={() => {
                                                const url = `/inventory/orders/print-sheet?storeId=${storeId}&orderType=${orderType}&week=${activeMonday}`
                                                window.open(url, '_blank')
                                            }}
                                            className="flex items-center gap-2 bg-slate-600 hover:bg-slate-700 text-white px-4 py-2.5 rounded-xl font-bold text-xs shadow-sm transition-colors"
                                        >
                                            <Printer size={14} /> {t('bodegaOrders.printSheet')}
                                        </button>
                                        {isPilotBlind && (
                                            <button onClick={handleClosePilotCount} disabled={!pilotCanClose || closingPilotCount}
                                                className="flex items-center gap-2 bg-violet-700 hover:bg-violet-800 text-white px-5 py-2.5 rounded-xl font-bold text-xs shadow-sm disabled:opacity-40">
                                                <Check size={14} /> {closingPilotCount ? 'Cerrando...' : 'Cerrar conteo y comparar'}
                                            </button>
                                        )}
                                        <button onClick={() => handleGenerateOrder()} disabled={saving || isPilotBlind}
                                            className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white px-5 py-2.5 rounded-xl font-bold text-xs shadow-sm transition-colors disabled:opacity-50">
                                            <Save size={14} /> {saving ? t('bodegaOrders.saving') : t('bodegaOrders.generateOrder')}
                                        </button>
                                        <button onClick={() => handleSendToQb()} disabled={sendingToQb || !isCurrentWeek || isPilotBlind}
                                            className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white px-5 py-2.5 rounded-xl font-bold text-xs shadow-sm transition-all disabled:opacity-50 disabled:cursor-not-allowed">
                                            <Send size={14} /> {sendingToQb ? t('bodegaOrders.sendingToQb') : t('bodegaOrders.sendToQb')}
                                        </button>
                                    </div>

                                    {/* ---- Unified order table ---- */}
                                    <div className="overflow-x-auto border border-slate-200 rounded-xl shadow-sm bg-white">
                                        <table className="w-full text-sm border-collapse whitespace-nowrap">
                                            <thead>
                                                <tr className="bg-slate-50 text-slate-600 font-bold border-b-2 border-slate-300 text-xs">
                                                    <th className="sticky left-0 bg-slate-50 border-b-2 border-slate-300 p-3 text-left w-72 min-w-[220px] max-w-[300px] z-10 shadow-[2px_0_5px_rgba(0,0,0,0.05)]">
                                                        {t('bodegaOrders.item')}
                                                    </th>
                                                    <th className="p-3 text-left w-52 min-w-[160px] bg-slate-50 text-slate-600 border-b-2 border-slate-300">
                                                        {t('bodegaOrders.packagingCol')}
                                                    </th>
                                                    <th className="p-3 text-center w-28 min-w-[90px] bg-slate-50 text-slate-600 border-b-2 border-slate-300">
                                                        {t('bodegaOrders.costCol')}
                                                    </th>
                                                    {showParIdealCol && (
                                                         <th className="p-3 text-center w-24 bg-violet-50 text-violet-700 border-b-2 border-violet-200">
                                                             <div className="flex items-center justify-center gap-1">
                                                                 <span>{t('bodegaOrders.parIdeal')}</span>
                                                                 <button
                                                                     type="button"
                                                                     onClick={() => setShowIdealInfo(true)}
                                                                     className="text-violet-400 hover:text-violet-600 transition-colors"
                                                                     title="¿Cómo se calcula?"
                                                                 >
                                                                     <Info size={13} />
                                                                 </button>
                                                             </div>
                                                         </th>
                                                     )}
                                                     <th className="p-3 text-center w-20 bg-emerald-50 text-emerald-700 border-b-2 border-emerald-200">
                                                         {orderType === 'daily' ? t('bodegaOrders.parTomorrow') : 'PAR'}
                                                     </th>
                                                     {showSuggestedCol && (
                                                         <th className="p-3 text-center w-32 min-w-[125px] bg-cyan-50 text-cyan-800 border-b-2 border-cyan-200">
                                                             <div className="flex items-center justify-center gap-1" title={t('bodegaOrders.theoreticalColTooltip')}>
                                                                 <span>🤖 {t('bodegaOrders.suggested')}</span>
                                                             </div>
                                                         </th>
                                                     )}
                                                    <th className={`p-3 text-center w-24 border-b-2 ${orderType === 'uniforms' ? 'bg-emerald-50 text-emerald-800 border-emerald-300' : 'bg-orange-50 text-orange-700 border-orange-200'}`}>
                                                        {orderType === 'uniforms' ? `🎽 ${t('bodegaOrders.inStock')}` : t('bodegaOrders.leftover')}
                                                    </th>
                                                    <th className="p-3 text-center w-20 bg-blue-50 text-blue-700 border-b-2 border-blue-200">
                                                        {t('bodegaOrders.orderCol')}
                                                    </th>
                                                    <th className="p-3 text-center w-24 bg-indigo-50 text-indigo-700 border-b-2 border-indigo-200" title={t('bodegaOrders.adjustColTooltip')}>
                                                        {t('bodegaOrders.adjustCol')}
                                                    </th>
                                                    <th className="p-3 text-center w-20 bg-slate-100 text-slate-800 border-b-2 border-slate-300 font-black">
                                                        {t('bodegaOrders.finalQty')}
                                                    </th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {/* ---- Orderable items ---- */}
                                                {orderableLines.map((line, rowIndex) => {
                                                    const rawAdj = adjustments[line.inventory_item_id]
                                                    const adjNum = rawAdj !== undefined && rawAdj !== '' ? Number(rawAdj) : undefined
                                                    const hasManualAdj = adjNum !== undefined && !isNaN(adjNum)
                                                    const finalQty = hasManualAdj ? adjNum : line.calculated_qty
                                                    const isNegative = line.calculated_qty < 0
                                                    const hasEffectiveLeftover =
                                                        (line.leftover_value !== null && line.leftover_value !== undefined) ||
                                                        (line.effective_leftover !== null && line.effective_leftover !== undefined)
                                                    const hideFinalCell = !hasEffectiveLeftover && !(orderType !== 'daily' && hasManualAdj)
                                                    const currentLeftover = counts[line.inventory_item_id]?.[selectedOrderDate]
                                                    const currentCountSource =
                                                        countSources[line.inventory_item_id]?.[selectedOrderDate] ?? line.count_source ?? null
                                                    const isPersistedAutoCycle =
                                                        orderType === 'daily' &&
                                                        currentLeftover !== undefined &&
                                                        currentCountSource === 'auto_cycle_v2'
                                                    const isAutoBackedRow =
                                                        orderType === 'daily' &&
                                                        (
                                                            isPersistedAutoCycle ||
                                                            (
                                                                currentLeftover === undefined &&
                                                                line.effective_leftover !== null &&
                                                                line.effective_leftover !== undefined
                                                            )
                                                        )
                                                    const isManualSource =
                                                        currentLeftover !== undefined
                                                            ? currentCountSource !== 'auto_cycle_v2'
                                                            : line.effective_source === 'manual'
                                                    const par = line.par_value || 0
                                                    const isTrackOnlyDaily = !line.is_extraordinary && orderType === 'daily' && isTrackOnlyOrderItem(line)
                                                    const isHighLeftover = orderType !== 'uniforms' && !line.is_extraordinary && !isTrackOnlyDaily && currentLeftover !== undefined && currentLeftover !== null && par > 0 &&
                                                        ((par >= 3 && currentLeftover >= par * 1.5 && (currentLeftover - par >= 4)) || (par < 3 && currentLeftover >= 8))
                                                    const isNegativeAdjust = hasManualAdj && adjNum < 0
                                                    const isHighAdjust = !isTrackOnlyDaily && hasManualAdj && adjNum >= 0 && (
                                                        (par >= 4 && adjNum >= par * 2.5 && (adjNum - par >= 8)) ||
                                                        (par < 4 && par > 0 && adjNum >= 25) ||
                                                        (par === 0 && adjNum >= 50)
                                                    )
                                                    const isHighFinal = !isTrackOnlyDaily && par > 0 && finalQty > Math.max(par * 2.5, 30)
                                                    const isMultiPiecePack =
                                                        !isPapelitoPieceOrderLine(line) &&
                                                        line.unit_measure === 'pza' &&
                                                        /pack|paq|bag|bolsa|case|caja/i.test(line.unit_description || '')
                                                    const meatBalance = !isPilotBlind ? meatPortionByItemId.get(line.inventory_item_id) : undefined

                                                    return (
                                                        <tr key={line.inventory_item_id}
                                                            className={`transition-colors border-b border-slate-100 ${isNegative ? 'bg-red-50/30' : finalQty > 0 ? 'hover:bg-blue-50/20' : 'hover:bg-slate-50/50'}`}>
                                                            {/* Producto */}
                                                            <td className="sticky left-0 bg-white border-b border-slate-100 p-2.5 z-10 shadow-[2px_0_5px_rgba(0,0,0,0.03)] w-72 min-w-[220px] max-w-[300px]">
                                                                <div className="flex flex-wrap items-center gap-1.5">
                                                                    {renderItemName(line.item_name, "font-semibold text-slate-800")}
                                                                    {orderType === 'daily' && pilotSession.automationMode === 'assisted_2tier' && line.sku_tier === 'critical_daily' && (
                                                                        <span className="text-[9px] font-black bg-rose-50 text-rose-700 border border-rose-200 px-1.5 py-0.5 rounded">
                                                                            {t('bodegaOrders.tierCriticalBadge')}
                                                                        </span>
                                                                    )}
                                                                    {orderType === 'daily' && isPersistedAutoCycle && (
                                                                        <span
                                                                            title={t('bodegaOrders.autoCycleUnverifiedTooltip')}
                                                                            className={`text-[9px] font-black px-1.5 py-0.5 rounded border ${
                                                                                isAutoOrderVisible
                                                                                    ? 'bg-sky-100 text-sky-800 border-sky-200'
                                                                                    : 'bg-amber-100 text-amber-800 border-amber-200'
                                                                            }`}
                                                                        >
                                                                            {t('bodegaOrders.tierCycleAutoBadge')}
                                                                        </span>
                                                                    )}
                                                                    {meatBalance && meatBalance.excessConsumedBags !== null && (
                                                                        <span
                                                                            title={`${language === 'en' ? 'Opening' : 'Inicial'} ${meatBalance.openingBags ?? '-'} + ${language === 'en' ? 'Arrivals' : 'Llegadas'} ${meatBalance.arrivedBags} - POS ${meatBalance.posUsageBags ?? '-'} = ${language === 'en' ? 'Exp' : 'Esp'} ${meatBalance.expectedLeftoverBags ?? '-'} vs ${language === 'en' ? 'Phys' : 'Fís'} ${meatBalance.physicalLeftoverBags}`}
                                                                            className={`text-[9px] font-black px-1.5 py-0.5 rounded border ${
                                                                                meatBalance.excessConsumedBags >= 1.5
                                                                                    ? 'bg-rose-100 text-rose-800 border-rose-300'
                                                                                    : meatBalance.excessConsumedBags > 0.5
                                                                                    ? 'bg-amber-100 text-amber-800 border-amber-300'
                                                                                    : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                                                            }`}
                                                                        >
                                                                            {meatBalance.excessConsumedBags > 0
                                                                                ? `+${meatBalance.excessConsumedBags}b (+$${Math.abs(meatBalance.dollarImpact || 0).toFixed(0)})`
                                                                                : `✓ ${meatBalance.excessConsumedBags}b`}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            </td>
                                                            {/* Empaque (QB) */}
                                                            <td className="p-2.5 text-left text-slate-600 border-b border-slate-100 font-medium text-xs w-52 min-w-[160px]">
                                                                <div>{line.unit_description || '-'}</div>
                                                                {isMultiPiecePack && (
                                                                    <span className="inline-block mt-0.5 text-[9px] font-bold text-indigo-700 bg-indigo-50 border border-indigo-200 px-1.5 py-0.2 rounded">
                                                                        {t('bodegaOrders.countPacksHint')}
                                                                    </span>
                                                                )}
                                                            </td>
                                                            {/* Costo (QB) */}
                                                            <td className="p-2.5 text-center text-slate-700 border-b border-slate-100 font-bold text-xs w-28 min-w-[90px]">
                                                                {line.purchase_unit_cost !== undefined && line.purchase_unit_cost !== null ? (
                                                                    `$${resolveEffectiveOrderUnitCost(line).toFixed(2)}`
                                                                ) : (
                                                                    '-'
                                                                )}
                                                                {line.purchase_unit_cost !== undefined && line.purchase_unit_cost !== null && (
                                                                    <span className="text-[9px] text-slate-400 font-normal block">
                                                                        {isPapelitoPieceOrderLine(line) ? '/ pza' : t('bodegaOrders.perPackCostSuffix')}
                                                                    </span>
                                                                )}
                                                            </td>
                                                            {/* PAR Ideal (readonly) */}
                                                            {showParIdealCol && (
                                                                <td className="p-2 text-center text-violet-600 border-b border-slate-100 font-semibold text-xs bg-violet-50/20">
                                                                    {(line.par_ideal_value ?? line.par_ideal) !== null && (line.par_ideal_value ?? line.par_ideal) !== undefined ? (line.par_ideal_value ?? line.par_ideal) : '-'}
                                                                </td>
                                                            )}
                                                            {/* PAR (actual) */}
                                                            <td className="p-2 text-center text-slate-700 border-b border-slate-100 font-bold text-sm bg-slate-50/30">
                                                                {line.par_value}
                                                            </td>
                                                            {/* Sugerido (theoretical leftover) */}
                                                            {showSuggestedCol && (
                                                                <td className="p-2 text-center border-b border-slate-100 font-medium text-xs bg-cyan-50/25 text-cyan-900">
                                                                    {isPilotBlind ? (
                                                                        <span className="text-violet-500" title="Se revela al cerrar el conteo">🔒</span>
                                                                    ) : line.suggested_leftover !== null && line.suggested_leftover !== undefined ? (
                                                                        <div className="inline-flex items-center justify-center gap-1">
                                                                            <span
                                                                                className="font-bold"
                                                                                title={`${line.is_burn_rate ? 'Balance de masas histórico causal' : 'Recetas deterministas Toast POS'} | Consumo estimado: ${line.theoretical_consumption ?? '-'} | Órdenes recibidas: ${line.yesterday_order_qty ?? '-'} | ${line.theoretical_source_reason || ''}`}
                                                                            >
                                                                                {line.suggested_leftover}
                                                                            </span>
                                                                            {orderType === 'daily' && (currentLeftover === undefined || isPersistedAutoCycle) && (
                                                                                <button
                                                                                    type="button"
                                                                                    tabIndex={-1}
                                                                                    onClick={() => handleAcceptSingleSuggested(line.inventory_item_id, Number(line.suggested_leftover))}
                                                                                    title={t('bodegaOrders.stampSuggestedTooltip', { val: line.suggested_leftover })}
                                                                                    className="text-[10px] font-black text-emerald-700 bg-emerald-100 hover:bg-emerald-200 border border-emerald-200 px-1 py-0.2 rounded transition-colors cursor-pointer"
                                                                                >
                                                                                    ✓
                                                                                </button>
                                                                            )}
                                                                        </div>
                                                                    ) : (
                                                                        <span className="text-slate-300" title={line.theoretical_source_reason || 'Sobrante teórico no certificado'}>-</span>
                                                                    )}
                                                                </td>
                                                            )}
                                                            {/* Sobrante (daily count) */}
                                                            <td className={`p-0 border-b ${isHighLeftover ? 'bg-amber-100/30 border-amber-300' : isAutoBackedRow ? 'border-sky-100 bg-sky-50/25' : 'border-orange-100 bg-orange-50/20'}`}>
                                                                {orderType === 'uniforms' ? (
                                                                    <div className="w-full p-2.5 text-center font-bold text-emerald-800 text-xs bg-emerald-50/60 border-l-[3px] border-l-emerald-500">
                                                                        🎽 {currentLeftover !== undefined ? currentLeftover : '-'}
                                                                    </div>
                                                                ) : (
                                                                    <div className="relative flex items-center">
                                                                        {isHighLeftover ? (
                                                                            <span className="absolute left-1 bg-amber-500 text-white text-[9px] font-black px-1.5 py-0.5 rounded shadow-2xs z-1" title={t('bodegaOrders.anomalyReasonHighLeftover').replace('{leftover}', String(currentLeftover)).replace('{par}', String(line.par_value)).replace('{percent}', String(Math.round(((currentLeftover - line.par_value)/line.par_value)*100)))}>
                                                                                {t('bodegaOrders.anomalyWarningLeftoverChip')}
                                                                            </span>
                                                                        ) : isPersistedAutoCycle ? (
                                                                            <span
                                                                                title={t('bodegaOrders.autoCycleUnverifiedTooltip')}
                                                                                className="absolute left-1 bg-sky-100 text-sky-800 border border-sky-300 text-[9px] font-black px-1.5 py-0.5 rounded z-1 pointer-events-none"
                                                                            >
                                                                                {t('bodegaOrders.autoCycleUnverifiedChip')}
                                                                            </span>
                                                                        ) : null}
                                                                        <input
                                                                            id={`input_${rowIndex}_0`}
                                                                            type="number"
                                                                            min="0"
                                                                            placeholder={isAutoBackedRow ? t('bodegaOrders.autoPlaceholder', { val: line.effective_leftover }) : t('bodegaOrders.enterLeftover')}
                                                                            className={`w-full p-2.5 text-center outline-none font-bold text-sm placeholder:text-xs border-l-[4px] transition-all ${
                                                                                isHighLeftover
                                                                                    ? 'bg-amber-100/70 focus:bg-white focus:ring-2 focus:ring-amber-500 text-amber-950 border-l-amber-500 placeholder:font-normal'
                                                                                    : isPersistedAutoCycle
                                                                                    ? 'bg-sky-50/40 focus:bg-white focus:ring-2 focus:ring-sky-500 text-sky-800 italic border-l-sky-400 placeholder:text-sky-700 placeholder:font-bold'
                                                                                    : isAutoBackedRow
                                                                                    ? 'bg-transparent focus:bg-white focus:ring-2 focus:ring-orange-400 text-orange-800 placeholder:text-sky-700 placeholder:font-bold border-l-sky-400'
                                                                                    : 'bg-transparent focus:bg-white focus:ring-2 focus:ring-orange-400 text-orange-800 placeholder:text-orange-300 placeholder:font-normal border-l-orange-400'
                                                                            }`}
                                                                            value={currentLeftover !== undefined ? currentLeftover : ''}
                                                                            onChange={e => handleInlineLeftoverChange(line.inventory_item_id, e.target.value)}
                                                                            onBlur={() => handleInlineLeftoverBlur(line.inventory_item_id)}
                                                                            onKeyDown={e => handleGridKeyDown(e, rowIndex, 0)}
                                                                            onFocus={e => e.target.select()}
                                                                        />
                                                                        {!isPilotBlind && line.variance !== null && line.variance !== undefined && currentLeftover !== undefined && (
                                                                            <span className={`absolute right-1 text-[9px] px-1 py-0.5 rounded font-black ${
                                                                                (line as any).within_tolerance === true || line.variance === 0
                                                                                    ? 'bg-emerald-100 text-emerald-800'
                                                                                    : Math.abs(line.variance) <= 2
                                                                                    ? 'bg-amber-100 text-amber-800'
                                                                                    : 'bg-red-100 text-red-800'
                                                                            }`} title={`Varianza: ${line.variance > 0 ? '+' : ''}${line.variance}${(line as any).tolerance_value !== undefined ? ` (Tol: ±${(line as any).tolerance_value})` : ''}`}>
                                                                                {line.variance > 0 ? `+${line.variance}` : line.variance}
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                )}
                                                            </td>
                                                            {/* Pedir (calculated) */}
                                                            <td className={`p-2 text-center font-bold border-b ${
                                                                isNegative ? 'text-red-600 bg-red-50/40 border-red-100'
                                                                : !hasEffectiveLeftover ? 'text-slate-400 bg-slate-50 border-slate-100'
                                                                : 'text-blue-700 bg-blue-50/30 border-blue-100'
                                                            }`}>
                                                                {isPilotBlind ? '🔒' : !hasEffectiveLeftover ? '-' : (
                                                                    <div className="flex flex-col items-center justify-center leading-tight">
                                                                        <span>{line.calculated_qty}</span>
                                                                        {orderType === 'daily' && isAutoOrderVisible && (
                                                                            <span className={`text-[9px] font-extrabold px-1.5 py-0.2 rounded mt-0.5 ${
                                                                                isManualSource
                                                                                    ? 'bg-emerald-100 text-emerald-800'
                                                                                    : 'bg-sky-100 text-sky-800'
                                                                            }`}>
                                                                                {isManualSource ? t('bodegaOrders.sourceManualShort') : t('bodegaOrders.sourceAutoShort')}
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                )}
                                                            </td>
                                                            {/* Ajuste (optional override) */}
                                                            <td className={`p-0 border-b ${isNegativeAdjust ? 'bg-red-100/30 border-red-300' : isHighAdjust ? 'bg-purple-100/30 border-purple-300' : 'border-indigo-100 bg-indigo-50/20'}`}>
                                                                <div className="relative flex items-center">
                                                                    {(isNegativeAdjust || isHighAdjust) && (
                                                                        <span className={`absolute left-1 ${isNegativeAdjust ? 'bg-red-600' : 'bg-purple-600'} text-white text-[9px] font-black px-1.5 py-0.5 rounded shadow-2xs z-1`} title={isNegativeAdjust ? t('bodegaOrders.anomalyReasonNegative').replace('{final}', String(adjNum)) : t('bodegaOrders.anomalyReasonHighAdjust').replace('{adjust}', String(adjNum)).replace('{par}', String(line.par_value))}>
                                                                            {isNegativeAdjust ? '⚠️ Inválido' : t('bodegaOrders.anomalyWarningAdjustChip')}
                                                                        </span>
                                                                    )}
                                                                    <input
                                                                        id={`input_${rowIndex}_1`}
                                                                        type="text"
                                                                        inputMode="decimal"
                                                                        placeholder="-"
                                                                        title={t('bodegaOrders.adjustColTooltip')}
                                                                        disabled={isPilotBlind}
                                                                        className={`w-full p-2.5 text-center outline-none font-bold text-sm placeholder:text-indigo-200 border-l-[4px] transition-all ${
                                                                            isNegativeAdjust
                                                                                ? 'bg-red-100/70 focus:bg-white focus:ring-2 focus:ring-red-500 text-red-900 border-l-red-500'
                                                                                : isHighAdjust
                                                                                ? 'bg-purple-100/70 focus:bg-white focus:ring-2 focus:ring-purple-500 text-purple-900 border-l-purple-500'
                                                                                : 'bg-transparent focus:bg-white focus:ring-2 focus:ring-indigo-400 text-indigo-700 border-l-transparent'
                                                                        }`}
                                                                        value={rawAdj !== undefined ? rawAdj : ''}
                                                                        onChange={e => {
                                                                            const v = e.target.value
                                                                            if (v === '') {
                                                                                setAdjustments(prev => {
                                                                                    const newAdj = { ...prev }
                                                                                    delete newAdj[line.inventory_item_id]
                                                                                    return newAdj
                                                                                })
                                                                            } else if (/^\d*\.?\d*$/.test(v)) {
                                                                                setAdjustments(prev => ({ ...prev, [line.inventory_item_id]: v }))
                                                                            }
                                                                        }}
                                                                        onKeyDown={e => handleGridKeyDown(e, rowIndex, 1)}
                                                                        onFocus={e => e.target.select()}
                                                                    />
                                                                    {rawAdj !== undefined && !isPilotBlind && (
                                                                        <button
                                                                            type="button"
                                                                            tabIndex={-1}
                                                                            onClick={() => {
                                                                                setAdjustments(prev => {
                                                                                    const newAdj = { ...prev }
                                                                                    delete newAdj[line.inventory_item_id]
                                                                                    return newAdj
                                                                                })
                                                                            }}
                                                                            title={t('bodegaOrders.clearAdjustmentTitle')}
                                                                            className="absolute right-1 text-slate-300 hover:text-slate-600 text-[10px] font-bold px-1 py-0.5 rounded transition-colors"
                                                                        >
                                                                            ✕
                                                                        </button>
                                                                    )}
                                                                </div>
                                                            </td>
                                                            {/* Final */}
                                                            <td className={`p-2 text-center font-black text-base border-b border-indigo-100 ${
                                                                isHighFinal ? 'bg-purple-100/40 text-purple-950 font-black' : hideFinalCell ? 'text-slate-300 bg-indigo-50/20' : 'text-indigo-800 bg-indigo-50/20'
                                                            }`}>
                                                                {isPilotBlind ? '🔒' : hideFinalCell ? '-' : (
                                                                    <div className="flex flex-col items-center justify-center">
                                                                        <span>{finalQty}</span>
                                                                        {isHighFinal && (
                                                                            <span className="text-[9px] font-bold text-purple-700 bg-purple-100 px-1 py-0.2 rounded mt-0.5">
                                                                                ⚠️ {t('bodegaOrders.anomalyHighFinalBadge')}
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                )}
                                                            </td>
                                                        </tr>
                                                    )
                                                })}

                                                {/* ---- Extraordinary items ---- */}
                                                {extraordinaryLines.length > 0 && (
                                                    <tr>
                                                        <td colSpan={8 + (showParIdealCol ? 1 : 0) + (showSuggestedCol ? 1 : 0)} className="p-3 text-center bg-indigo-50/50 border-y-2 border-indigo-200">
                                                            <span className="text-xs font-black text-indigo-700 uppercase tracking-widest">
                                                                ── Insumos Extraordinarios / Emergency Items ──
                                                            </span>
                                                        </td>
                                                    </tr>
                                                )}

                                                {extraordinaryLines.map((line, idx) => {
                                                    const rowIndex = orderableLines.length + idx + 1
                                                    const rawAdj = adjustments[line.inventory_item_id]
                                                    const adjNum = rawAdj !== undefined && rawAdj !== '' ? Number(rawAdj) : undefined
                                                    const finalQty = adjNum !== undefined && !isNaN(adjNum) ? adjNum : line.calculated_qty
                                                    const isNegativeAdjust = adjNum !== undefined && !isNaN(adjNum) && adjNum < 0
                                                    const isHighAdjust = adjNum !== undefined && !isNaN(adjNum) && adjNum >= 50
                                                    const isHighFinal = finalQty > 50

                                                    return (
                                                        <tr key={line.inventory_item_id} className="transition-colors border-b border-indigo-100/50 hover:bg-indigo-50/10">
                                                            {/* Producto */}
                                                            <td className="sticky left-0 bg-white border-b border-indigo-100 p-2.5 z-10 shadow-[2px_0_5px_rgba(0,0,0,0.03)]">
                                                                <div className="flex items-center gap-2">
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => {
                                                                            setOrderLines(prev => prev.filter(l => l.inventory_item_id !== line.inventory_item_id))
                                                                            setAdjustments(prev => {
                                                                                const copy = { ...prev }
                                                                                delete copy[line.inventory_item_id]
                                                                                return copy
                                                                            })
                                                                        }}
                                                                        className="text-red-500 hover:text-red-700 transition-colors p-1"
                                                                        title="Eliminar insumo extraordinario"
                                                                    >
                                                                        <Trash2 size={15} />
                                                                    </button>
                                                                    <div className="flex flex-col">
                                                                        {line.unit_description && (
                                                                            <span className="text-[10px] text-slate-400 font-medium leading-tight">{line.unit_description}</span>
                                                                        )}
                                                                        {renderItemName(line.item_name, "font-semibold text-indigo-900")}
                                                                    </div>
                                                                </div>
                                                            </td>
                                                            {/* Empaque (QB) */}
                                                            <td className="p-2 text-center text-slate-600 border-b border-indigo-100 font-medium text-xs font-mono">{line.unit_description || '-'}</td>
                                                            {/* Costo (QB) */}
                                                            <td className="p-2 text-center text-slate-700 border-b border-indigo-100 font-bold text-xs">
                                                                {line.purchase_unit_cost !== undefined && line.purchase_unit_cost !== null ? `$${resolveEffectiveOrderUnitCost(line).toFixed(2)}` : '-'}
                                                            </td>
                                                            {/* PAR Ideal — dash */}
                                                            {showParIdealCol && (
                                                                <td className="p-2 text-center text-slate-300 border-b border-indigo-100 bg-indigo-50/5">—</td>
                                                            )}
                                                            {/* PAR — dash */}
                                                            <td className="p-2 text-center text-slate-300 border-b border-indigo-100 bg-indigo-50/5">—</td>
                                                            {/* Sugerido — dash */}
                                                            {showSuggestedCol && (
                                                                <td className="p-2 text-center text-slate-300 border-b border-indigo-100 bg-indigo-50/5">—</td>
                                                            )}
                                                            {/* Sobrante — dash */}
                                                            <td className="p-2 text-center text-slate-300 border-b border-indigo-100 bg-indigo-50/5">—</td>
                                                            {/* Pedir — dash */}
                                                            <td className="p-2 text-center text-slate-300 border-b border-indigo-100 bg-indigo-50/5">—</td>
                                                            {/* Ajuste (optional override) */}
                                                            <td className={`p-0 border-b ${isNegativeAdjust ? 'bg-red-100/30 border-red-300' : isHighAdjust ? 'bg-purple-100/30 border-purple-300' : 'border-indigo-250 bg-indigo-50/20'}`}>
                                                                <div className="relative flex items-center">
                                                                    {(isNegativeAdjust || isHighAdjust) && (
                                                                        <span className={`absolute left-1 ${isNegativeAdjust ? 'bg-red-600' : 'bg-purple-600'} text-white text-[9px] font-black px-1.5 py-0.5 rounded shadow-2xs z-1`}>
                                                                            {isNegativeAdjust ? '⚠️ Inválido' : t('bodegaOrders.anomalyWarningAdjustChip')}
                                                                        </span>
                                                                    )}
                                                                    <input
                                                                        id={`input_${rowIndex}_1`}
                                                                        type="text"
                                                                        inputMode="decimal"
                                                                        placeholder="-"
                                                                        title={t('bodegaOrders.adjustColTooltip')}
                                                                        className={`w-full p-2.5 text-center outline-none font-bold text-sm placeholder:text-indigo-200 border-l-[4px] transition-all ${
                                                                            isNegativeAdjust
                                                                                ? 'bg-red-100/70 focus:bg-white focus:ring-2 focus:ring-red-500 text-red-900 border-l-red-500'
                                                                                : isHighAdjust
                                                                                ? 'bg-purple-100/70 focus:bg-white focus:ring-2 focus:ring-purple-500 text-purple-900 border-l-purple-500'
                                                                                : 'bg-transparent focus:bg-white focus:ring-2 focus:ring-indigo-400 text-indigo-700 border-l-transparent'
                                                                        }`}
                                                                        value={rawAdj !== undefined ? rawAdj : ''}
                                                                        onChange={e => {
                                                                            const v = e.target.value
                                                                            if (v === '') {
                                                                                setAdjustments(prev => {
                                                                                    const newAdj = { ...prev }
                                                                                    delete newAdj[line.inventory_item_id]
                                                                                    return newAdj
                                                                                })
                                                                            } else if (/^\d*\.?\d*$/.test(v)) {
                                                                                setAdjustments(prev => ({ ...prev, [line.inventory_item_id]: v }))
                                                                            }
                                                                        }}
                                                                        onKeyDown={e => handleGridKeyDown(e, rowIndex, 1)}
                                                                        onFocus={e => e.target.select()}
                                                                    />
                                                                </div>
                                                            </td>
                                                            {/* Final */}
                                                            <td className={`p-2 text-center font-black text-base border-b border-indigo-100 ${
                                                                isHighFinal ? 'bg-purple-100/40 text-purple-950 font-black' : 'text-indigo-800 bg-indigo-50/20'
                                                            }`}>
                                                                <div className="flex flex-col items-center justify-center">
                                                                    <span>{finalQty}</span>
                                                                    {isHighFinal && (
                                                                        <span className="text-[9px] font-bold text-purple-700 bg-purple-100 px-1 py-0.2 rounded mt-0.5">
                                                                            ⚠️ {t('bodegaOrders.anomalyHighFinalBadge')}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            </td>
                                                        </tr>
                                                    )
                                                })}

                                                {/* ---- Tracking Only separator ---- */}
                                                {trackingLines.length > 0 && (
                                                    <tr>
                                                        <td colSpan={8 + (showParIdealCol ? 1 : 0) + (showSuggestedCol ? 1 : 0)} className="p-3 text-center bg-slate-100 border-y-2 border-slate-300">
                                                            <span className="text-xs font-black text-slate-500 uppercase tracking-widest">
                                                                ── {t('bodegaOrders.trackingOnly')} / Tracking Only ──
                                                            </span>
                                                        </td>
                                                    </tr>
                                                )}

                                                {/* ---- Tracking-only items ---- */}
                                                {trackingLines.map((line, idx) => {
                                                    const rowIndex = orderableLines.length + (extraordinaryLines.length > 0 ? extraordinaryLines.length + 1 : 0) + idx
                                                    const currentLeftover = counts[line.inventory_item_id]?.[selectedOrderDate]
                                                    const currentTrackSource =
                                                        countSources[line.inventory_item_id]?.[selectedOrderDate] ?? line.count_source ?? null
                                                    const isPersistedAutoTrack =
                                                        orderType === 'daily' &&
                                                        currentLeftover !== undefined &&
                                                        currentTrackSource === 'auto_cycle_v2'
                                                    const isAutoBackedTrackRow =
                                                        orderType === 'daily' &&
                                                        (
                                                            isPersistedAutoTrack ||
                                                            (
                                                                currentLeftover === undefined &&
                                                                line.effective_leftover !== null &&
                                                                line.effective_leftover !== undefined
                                                            )
                                                        )

                                                    return (
                                                        <tr key={line.inventory_item_id} className="transition-colors border-b border-slate-100 hover:bg-slate-50/50">
                                                            {/* Producto */}
                                                            <td className="sticky left-0 bg-white border-b border-slate-100 p-2.5 z-10 shadow-[2px_0_5px_rgba(0,0,0,0.03)]">
                                                                <div className="flex flex-col">
                                                                    {line.unit_description && (
                                                                        <span className="text-[10px] text-slate-400 font-medium leading-tight">{line.unit_description}</span>
                                                                    )}
                                                                    <div className="flex flex-wrap items-center gap-1.5">
                                                                        {renderItemName(line.item_name, "font-semibold text-slate-500")}
                                                                        {orderType === 'daily' && pilotSession.automationMode === 'assisted_2tier' && line.sku_tier === 'critical_daily' && (
                                                                            <span className="text-[9px] font-black bg-rose-50 text-rose-700 border border-rose-200 px-1.5 py-0.5 rounded">
                                                                                {t('bodegaOrders.tierCriticalBadge')}
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                </div>
                                                            </td>
                                                            {/* Empaque (QB) */}
                                                            <td className="p-2 text-center text-slate-600 border-b border-slate-100 font-medium text-xs">{line.unit_description || '-'}</td>
                                                            {/* Costo (QB) */}
                                                            <td className="p-2 text-center text-slate-700 border-b border-slate-100 font-bold text-xs">
                                                                {line.purchase_unit_cost !== undefined && line.purchase_unit_cost !== null ? `$${resolveEffectiveOrderUnitCost(line).toFixed(2)}` : '-'}
                                                            </td>
                                                            {/* PAR Ideal */}
                                                            {showParIdealCol && (
                                                                <td className="p-2 text-center font-medium text-violet-500 bg-violet-50/20 border-b border-violet-100">
                                                                    {line.par_ideal_value || '-'}
                                                                </td>
                                                            )}
                                                            {/* PAR */}
                                                            <td className="p-2 text-center font-bold text-emerald-600 bg-emerald-50/30 border-b border-emerald-100">
                                                                {line.par_value || '-'}
                                                            </td>
                                                            {/* Sugerido (theoretical leftover for external vendor items) */}
                                                            {showSuggestedCol && (
                                                                <td className="p-2 text-center border-b border-slate-100 font-medium text-xs bg-cyan-50/25 text-cyan-900">
                                                                    {isPilotBlind ? (
                                                                        <span className="text-violet-500" title="Se revela al cerrar el conteo">🔒</span>
                                                                    ) : line.suggested_leftover !== null && line.suggested_leftover !== undefined ? (
                                                                        <div className="inline-flex items-center justify-center gap-1">
                                                                            <span
                                                                                className="font-bold"
                                                                                title={`Recetas deterministas Toast POS (Proveedor Externo) | Consumo estimado: ${line.theoretical_consumption ?? '-'} | Llegada Bodega: 0`}
                                                                            >
                                                                                {line.suggested_leftover}
                                                                            </span>
                                                                            {orderType === 'daily' && (currentLeftover === undefined || isPersistedAutoTrack) && (
                                                                                <button
                                                                                    type="button"
                                                                                    tabIndex={-1}
                                                                                    onClick={() => handleAcceptSingleSuggested(line.inventory_item_id, Number(line.suggested_leftover))}
                                                                                    title={t('bodegaOrders.stampSuggestedTooltip', { val: line.suggested_leftover })}
                                                                                    className="text-[10px] font-black text-emerald-700 bg-emerald-100 hover:bg-emerald-200 border border-emerald-200 px-1 py-0.2 rounded transition-colors cursor-pointer"
                                                                                >
                                                                                    ✓
                                                                                </button>
                                                                            )}
                                                                        </div>
                                                                    ) : (
                                                                        <span className="text-slate-300">—</span>
                                                                    )}
                                                                </td>
                                                            )}
                                                            {/* Sobrante (EDITABLE for tracking too) */}
                                                            <td className={`p-0 border-b ${isAutoBackedTrackRow ? 'border-sky-200 bg-sky-50/25' : 'border-orange-200 bg-orange-50/20'}`}>
                                                                <div className="relative flex items-center">
                                                                    {isPersistedAutoTrack && (
                                                                        <span
                                                                            title={t('bodegaOrders.autoCycleUnverifiedTooltip')}
                                                                            className="absolute left-1 bg-sky-100 text-sky-800 border border-sky-300 text-[9px] font-black px-1 py-0.5 rounded z-1 pointer-events-none"
                                                                        >
                                                                            {t('bodegaOrders.autoCycleUnverifiedChip')}
                                                                        </span>
                                                                    )}
                                                                    <input
                                                                        id={`input_${rowIndex}_0`}
                                                                        type="number"
                                                                        min="0"
                                                                        placeholder={isAutoBackedTrackRow ? t('bodegaOrders.autoPlaceholder', { val: line.effective_leftover }) : t('bodegaOrders.enterLeftover')}
                                                                        className={`w-full py-2.5 ${isPersistedAutoTrack ? 'pl-12 pr-14 text-left text-sky-800 italic bg-sky-50/40' : currentLeftover !== undefined ? 'pl-3 pr-14 text-left text-orange-700 bg-transparent' : 'px-2.5 text-center text-orange-700 bg-transparent'} outline-none focus:bg-white focus:ring-2 focus:ring-orange-400 font-bold text-sm placeholder:text-xs border-l-[3px] ${
                                                                            isAutoBackedTrackRow
                                                                                ? 'placeholder:text-sky-700 placeholder:font-bold border-l-sky-400'
                                                                                : 'placeholder:text-orange-300 placeholder:font-normal border-l-orange-300'
                                                                        }`}
                                                                        value={currentLeftover !== undefined ? currentLeftover : ''}
                                                                        onChange={e => handleInlineLeftoverChange(line.inventory_item_id, e.target.value)}
                                                                        onBlur={() => handleInlineLeftoverBlur(line.inventory_item_id)}
                                                                        onKeyDown={e => handleGridKeyDown(e, rowIndex, 0)}
                                                                        onFocus={e => e.target.select()}
                                                                    />
                                                                    {!isPilotBlind && line.variance !== null && line.variance !== undefined && currentLeftover !== undefined && (
                                                                        <span className={`absolute right-1 text-[9px] px-1 py-0.5 rounded font-black ${
                                                                            (line as any).within_tolerance === true || line.variance === 0
                                                                                ? 'bg-emerald-100 text-emerald-800'
                                                                                : line.variance >= 10
                                                                                ? 'bg-sky-100 text-sky-800'
                                                                                : Math.abs(line.variance) <= 2
                                                                                ? 'bg-amber-100 text-amber-800'
                                                                                : 'bg-red-100 text-red-800'
                                                                        }`} title={line.variance >= 10 ? `Resurtido de proveedor externo (+${line.variance})` : `Varianza: ${line.variance > 0 ? '+' : ''}${line.variance}`}>
                                                                            {line.variance >= 10 ? `📦 +${line.variance}` : line.variance > 0 ? `+${line.variance}` : line.variance}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            </td>
                                                            {/* Pedir — dash */}
                                                            <td className="p-2 text-center text-slate-300 border-b border-slate-100">—</td>
                                                            {/* Ajuste — dash */}
                                                            <td className="p-2 text-center text-slate-300 border-b border-slate-100">—</td>
                                                            {/* Final — dash */}
                                                            <td className="p-2 text-center text-slate-300 border-b border-slate-100">—</td>
                                                        </tr>
                                                    )
                                                })}
                                            </tbody>
                                        </table>
                                    </div>

                                    {/* ---- Search bar for emergency items (Outside the table) ---- */}
                                    <div className="p-4 border-t border-slate-200 bg-indigo-50/10 flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                                        <span className="text-xs font-bold text-indigo-700 uppercase tracking-wider whitespace-nowrap flex items-center gap-1.5">
                                            🚨 ¿Pedir insumo extraordinario de emergencia?:
                                        </span>
                                        <div className="relative flex-1 z-25">
                                            <input
                                                type="text"
                                                placeholder="Escribe el nombre del insumo para buscar..."
                                                value={extraordinarySearch}
                                                onChange={e => {
                                                    setExtraordinarySearch(e.target.value)
                                                    setShowExtraordinaryDropdown(true)
                                                }}
                                                onFocus={() => setShowExtraordinaryDropdown(true)}
                                                className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl outline-none focus:ring-2 focus:ring-indigo-400 focus:border-indigo-400 font-medium"
                                            />
                                            
                                            {showExtraordinaryDropdown && extraordinarySearch.trim().length > 0 && (
                                                <div className="absolute left-0 right-0 bottom-full mb-1 z-30 bg-white border border-slate-200 rounded-xl shadow-xl max-h-60 overflow-y-auto">
                                                    {mappedItems
                                                        .filter(item => {
                                                            const isAlreadyAdded = orderLines.some(l => l.inventory_item_id === item.id)
                                                            const matchesSearch = item.name.toLowerCase().includes(extraordinarySearch.toLowerCase())
                                                            return !isAlreadyAdded && matchesSearch
                                                        })
                                                        .map(item => (
                                                            <button
                                                                key={item.id}
                                                                type="button"
                                                                onClick={() => {
                                                                    const newLine = {
                                                                        inventory_item_id: item.id,
                                                                        item_name: item.name,
                                                                        unit_description: item.order_unit_description || item.unit_type,
                                                                        par_value: 0,
                                                                        par_ideal_value: 0,
                                                                        leftover_value: null,
                                                                        calculated_qty: 0,
                                                                        rounding_rule: 'none',
                                                                        qb_item_id: item.qb_item_id,
                                                                        is_extraordinary: true
                                                                    }
                                                                    setOrderLines(prev => [...prev, newLine])
                                                                    setAdjustments(prev => ({ ...prev, [item.id]: 1 }))
                                                                    setExtraordinarySearch('')
                                                                    setShowExtraordinaryDropdown(false)
                                                                }}
                                                                className="w-full px-4 py-2.5 text-left text-sm hover:bg-slate-50 transition-colors flex items-center justify-between border-b border-slate-100 last:border-0"
                                                            >
                                                                {renderItemName(item.name, "font-semibold text-slate-800")}
                                                                <span className="text-xs text-slate-400 font-medium">({item.unit_type})</span>
                                                            </button>
                                                        ))
                                                    }
                                                    {mappedItems.filter(item => {
                                                        const isAlreadyAdded = orderLines.some(l => l.inventory_item_id === item.id)
                                                        const matchesSearch = item.name.toLowerCase().includes(extraordinarySearch.toLowerCase())
                                                        return !isAlreadyAdded && matchesSearch
                                                    }).length === 0 && (
                                                        <div className="p-4 text-center text-xs text-slate-400">
                                                            No se encontraron insumos mapeados
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                        {/* Click outside backdrop */}
                                        {showExtraordinaryDropdown && (
                                            <div 
                                                className="fixed inset-0 z-10 bg-transparent"
                                                onClick={() => setShowExtraordinaryDropdown(false)}
                                            />
                                        )}
                                    </div>

                                    {/* ---- Observations textarea ---- */}
                                    <div className="p-5 border-t border-slate-200 bg-slate-50/30">
                                        <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">
                                            📝 {t('bodegaOrders.observations')}
                                        </label>
                                        <textarea
                                            value={orderNotes}
                                            onChange={e => setOrderNotes(e.target.value)}
                                            placeholder={t('bodegaOrders.observationsPlaceholder')}
                                            rows={2}
                                            className="w-full px-4 py-2.5 border border-slate-300 rounded-xl text-sm focus:ring-2 focus:ring-blue-400 focus:border-blue-400 resize-none bg-white placeholder:text-slate-400"
                                        />
                                    </div>

                                    {/* ---- Action buttons ---- */}
                                    <div className="p-5 border-t border-slate-200 bg-slate-50/50 flex flex-wrap gap-3 justify-end">
                                        <button
                                            onClick={() => {
                                                const url = `/inventory/orders/print-sheet?storeId=${storeId}&orderType=${orderType}&week=${activeMonday}`
                                                window.open(url, '_blank')
                                            }}
                                            className="flex items-center gap-2 bg-slate-600 hover:bg-slate-700 text-white px-5 py-3 rounded-xl font-bold shadow-sm transition-colors"
                                        >
                                            <Printer size={16} /> {t('bodegaOrders.printSheet')}
                                        </button>
                                        {isPilotBlind && (
                                            <button onClick={handleClosePilotCount} disabled={!pilotCanClose || closingPilotCount}
                                                className="flex items-center gap-2 bg-violet-700 hover:bg-violet-800 text-white px-6 py-3 rounded-xl font-bold shadow-sm disabled:opacity-40">
                                                <Check size={16} /> {closingPilotCount ? 'Cerrando...' : 'Cerrar conteo y comparar'}
                                            </button>
                                        )}
                                        <button onClick={() => handleGenerateOrder()} disabled={saving || isPilotBlind}
                                            className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white px-6 py-3 rounded-xl font-bold shadow-sm transition-colors disabled:opacity-50">
                                            <Save size={16} /> {saving ? t('bodegaOrders.saving') : t('bodegaOrders.generateOrder')}
                                        </button>
                                        <button onClick={() => handleSendToQb()} disabled={sendingToQb || !isCurrentWeek || isPilotBlind}
                                            className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white px-6 py-3 rounded-xl font-bold shadow-sm transition-all disabled:opacity-50 disabled:cursor-not-allowed">
                                            <Send size={16} /> {sendingToQb ? t('bodegaOrders.sendingToQb') : t('bodegaOrders.sendToQb')}
                                        </button>
                                    </div>

                                </div>
                            )
                        })()}

                        {/* ======================================================== */}
                        {/* TAB 2: WEEKLY CONFIG                                     */}
                        {/* ======================================================== */}
                        {activeTab === 'weekly_config' && (
                            <div>
                                {/* ---- Header ---- */}
                                <div className="px-5 pt-5 pb-3 border-b border-slate-200">
                                    <h2 className="text-xl font-black text-slate-800">
                                        ⚙️ {t('bodegaOrders.weeklyConfigTitle')}
                                    </h2>
                                    <p className="text-sm text-slate-500 mt-0.5">{t('bodegaOrders.weeklyConfigSubtitle')}</p>
                                </div>

                                {/* ---- Action buttons bar ---- */}
                                <div className="px-5 py-3 border-b border-slate-200 bg-slate-50/50 flex flex-wrap items-center gap-2">
                                    <button onClick={handleSavePar} disabled={savingPar || !hasBaseChanges}
                                        className={`flex items-center gap-1.5 px-4 py-2 rounded-xl font-bold text-xs shadow-sm transition-all duration-200 ${
                                            hasBaseChanges 
                                                ? 'bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer ring-2 ring-emerald-400 ring-offset-1' 
                                                : 'bg-slate-100 text-slate-400 border border-slate-200 cursor-not-allowed'
                                        }`}>
                                        <Save size={14} /> {savingPar ? t('bodegaOrders.savingPar') : t('bodegaOrders.savePar')}
                                    </button>

                                    {/* Live Auto-Save Badge */}
                                    <span className="flex items-center gap-1.5 bg-emerald-50 border border-emerald-200 text-emerald-700 px-2.5 py-1.5 rounded-xl font-bold text-[11px] shadow-2xs">
                                        <span className={`w-2 h-2 rounded-full ${isLiveSaving ? 'bg-amber-500 animate-ping' : 'bg-emerald-500'}`} />
                                        {isLiveSaving 
                                            ? (language === 'es' ? 'Guardando en vivo...' : 'Saving live...') 
                                            : (language === 'es' ? '⚡ Guardado en vivo activo' : '⚡ Live Auto-Save Active')
                                        }
                                    </span>
                                    {hasBaseChanges && (
                                        <button onClick={handleUndoBases}
                                            className="flex items-center gap-1.5 bg-red-50 border border-red-200 hover:bg-red-100 text-red-700 px-3 py-2 rounded-xl font-semibold text-xs shadow-sm transition-colors cursor-pointer"
                                        >
                                            <X size={14} /> Deshacer / Descartar
                                        </button>
                                    )}
                                    <button onClick={handleCopyPreviousWeek} disabled={loading}
                                        className="flex items-center gap-1.5 bg-white border border-slate-200 hover:bg-slate-50 px-3 py-2 rounded-xl font-semibold text-xs shadow-sm transition-colors disabled:opacity-50">
                                        <Copy size={14} /> {t('bodegaOrders.copyPrevWeek')}
                                    </button>
                                    <button onClick={handleCopyParIdeal} disabled={loading}
                                        className="flex items-center gap-1.5 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 text-indigo-700 px-3 py-2 rounded-xl font-semibold text-xs shadow-sm transition-colors disabled:opacity-50">
                                        <RefreshCcw size={14} /> {t('bodegaOrders.copyFromParIdeal')}
                                    </button>
                                    {orderType === 'daily' && (
                                        <button
                                            type="button"
                                            onClick={handleRecalcParIdeal}
                                            disabled={loading || recalculatingParIdeal}
                                            className="flex items-center gap-1.5 bg-violet-50 border border-violet-200 hover:bg-violet-100 text-violet-700 px-3 py-2 rounded-xl font-semibold text-xs shadow-sm transition-colors disabled:opacity-50 cursor-pointer"
                                        >
                                            <RefreshCcw size={14} className={recalculatingParIdeal ? 'animate-spin' : ''} />
                                            {recalculatingParIdeal ? t('bodegaOrders.recalculatingParIdeal') : t('bodegaOrders.recalcParIdealBtn')}
                                        </button>
                                    )}

                                    {orderType === 'daily' && (
                                         <div className="flex items-center gap-1.5 bg-slate-100 border border-slate-200 rounded-xl px-3 py-1.5 shadow-sm text-xs select-none">
                                             <span className="font-bold text-slate-500">{t('bodegaOrders.copyParLabel')}</span>
                                             <select 
                                                 value={copySrcDay} 
                                                 onChange={(e) => setCopySrcDay(e.target.value)} 
                                                 className="bg-transparent text-slate-700 font-bold outline-none cursor-pointer focus:text-blue-600 font-sans border-0 p-0"
                                             >
                                                 <option value="mon_par">{t('bodegaOrders.dayLabels.mon_par')}</option>
                                                 <option value="tue_par">{t('bodegaOrders.dayLabels.tue_par')}</option>
                                                 <option value="wed_par">{t('bodegaOrders.dayLabels.wed_par')}</option>
                                                 <option value="thu_par">{t('bodegaOrders.dayLabels.thu_par')}</option>
                                                 <option value="fri_par">{t('bodegaOrders.dayLabels.fri_par')}</option>
                                                 <option value="sat_par">{t('bodegaOrders.dayLabels.sat_par')}</option>
                                             </select>
                                             <span className="font-bold text-slate-400">{t('bodegaOrders.copyParTo')}</span>
                                             <select 
                                                 value={copyTgtDay} 
                                                 onChange={(e) => setCopyTgtDay(e.target.value)} 
                                                 className="bg-transparent text-slate-700 font-bold outline-none cursor-pointer focus:text-blue-600 font-sans border-0 p-0"
                                             >
                                                 <option value="">{t('bodegaOrders.copyParSelectTarget')}</option>
                                                 <option value="weekdays">{t('bodegaOrders.dayLabels.weekdays')}</option>
                                                 <option value="mon_par">{t('bodegaOrders.dayLabels.mon_par')}</option>
                                                 <option value="tue_par">{t('bodegaOrders.dayLabels.tue_par')}</option>
                                                 <option value="wed_par">{t('bodegaOrders.dayLabels.wed_par')}</option>
                                                 <option value="thu_par">{t('bodegaOrders.dayLabels.thu_par')}</option>
                                                 <option value="fri_par">{t('bodegaOrders.dayLabels.fri_par')}</option>
                                                 <option value="sat_par">{t('bodegaOrders.dayLabels.sat_par')}</option>
                                             </select>
                                             <button 
                                                 type="button"
                                                 disabled={!copyTgtDay || copySrcDay === copyTgtDay}
                                                 onClick={() => handleCopyDayPar(copySrcDay, copyTgtDay)}
                                                 className="ml-1 bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white font-black px-2.5 py-1 rounded-lg transition-all text-xs cursor-pointer"
                                             >
                                                 {t('bodegaOrders.copyParBtn')}
                                             </button>
                                         </div>
                                    )}

                                    {orderType === 'daily' && (
                                         <div className="flex items-center gap-1 bg-slate-100 border border-slate-200 rounded-xl p-1 shadow-sm text-xs select-none ml-auto sm:ml-2">
                                             <button
                                                 type="button"
                                                 onClick={() => setWeeklyRightView('leftovers')}
                                                 className={`px-3 py-1 font-bold rounded-lg transition-all ${
                                                     weeklyRightView === 'leftovers'
                                                         ? 'bg-orange-600 text-white shadow-2xs'
                                                         : 'hover:bg-slate-200 text-slate-700'
                                                 }`}
                                             >
                                                 📦 {t('bodegaOrders.showLeftovers')}
                                             </button>
                                             <button
                                                 type="button"
                                                 onClick={() => setWeeklyRightView('par_ideal')}
                                                 className={`px-3 py-1 font-bold rounded-lg transition-all ${
                                                     weeklyRightView === 'par_ideal'
                                                         ? 'bg-indigo-600 text-white shadow-2xs'
                                                         : 'hover:bg-slate-200 text-slate-700'
                                                 }`}
                                             >
                                                 ✨ {t('bodegaOrders.showParIdeal')}
                                             </button>
                                         </div>
                                    )}

                                    <div className="flex-1" />

                                    {/* Close Week button */}
                                    {isCurrentWeek && capturedSunday === items.length && items.length > 0 && (
                                        <button onClick={handleCloseWeek} disabled={loading}
                                            className="flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-2 rounded-xl font-bold text-xs shadow-sm transition-colors">
                                            <Check size={14} /> {t('bodegaOrders.closeWeek')}
                                        </button>
                                    )}
                                </div>

                                {/* ---- BASE PAR table (editable grid) ---- */}
                                <div className="overflow-auto max-h-[calc(100vh-280px)] border border-slate-200 rounded-xl shadow-sm bg-white">
                                    <table className="w-full text-sm text-left border-collapse whitespace-nowrap">
                                        <thead>
                                            {/* Primera Fila: Encabezados de grupo */}
                                            <tr>
                                                <th rowSpan={2} className="bg-slate-100 border-b-2 border-slate-300 p-3 sticky left-0 top-0 z-30 font-black min-w-[200px] shadow-[2px_0_5px_rgba(0,0,0,0.05)] align-middle text-slate-700">
                                                    {t('bodegaOrders.item')}
                                                </th>
                                                {orderType === 'daily' ? (
                                                    <>
                                                        <th colSpan={7} className="bg-emerald-100/80 text-emerald-800 text-center font-black text-xs uppercase tracking-wider py-1.5 border-b-2 border-emerald-300 sticky top-0 z-20">
                                                            {t('bodegaOrders.parActualHeader')}
                                                        </th>
                                                        <th rowSpan={2} className="bg-slate-300 border-b-2 border-slate-300 p-0 w-[2px] sticky top-0 z-20"></th>
                                                        <th colSpan={7} className={`text-center font-black text-xs uppercase tracking-wider py-1.5 border-b-2 sticky top-0 z-20 ${
                                                            weeklyRightView === 'leftovers'
                                                                ? 'bg-orange-100/80 text-orange-800 border-orange-300'
                                                                : 'bg-violet-100/80 text-violet-800 border-violet-300'
                                                        }`}>
                                                            {weeklyRightView === 'leftovers' ? t('bodegaOrders.showLeftovers') : t('bodegaOrders.parIdealHeader')}
                                                        </th>
                                                    </>
                                                ) : (
                                                    <>
                                                        <th className="bg-emerald-100/80 text-emerald-800 text-center font-black text-xs uppercase tracking-wider py-1.5 border-b-2 border-emerald-300 w-32 sticky top-0 z-20">
                                                            {t('bodegaOrders.parActualHeader')}
                                                        </th>
                                                        <th rowSpan={2} className="bg-slate-300 border-b-2 border-slate-300 p-0 w-[2px] sticky top-0 z-20"></th>
                                                        <th className="bg-violet-100/80 text-violet-800 text-center font-black text-xs uppercase tracking-wider py-1.5 border-b-2 border-violet-300 w-24 sticky top-0 z-20">
                                                            {t('bodegaOrders.parIdealHeader')}
                                                        </th>
                                                    </>
                                                )}
                                            </tr>
                                            {/* Segunda Fila: Detalles de los días */}
                                            <tr>
                                                {orderType === 'daily' ? (
                                                    <>
                                                        {weekDays.map(d => (
                                                            <th key={`bh_${d.key}`} className="bg-emerald-50 border-b border-emerald-200 p-2 text-center w-20 text-xs text-emerald-700 font-bold sticky top-[36px] z-20">
                                                                {d.label}<br/>
                                                                <span className="font-normal text-emerald-500">{d.dateStr.slice(5)}</span>
                                                            </th>
                                                        ))}
                                                        {weekDays.map(d => (
                                                            <th key={`pih_${d.key}`} className={`border-b p-2 text-center w-16 text-[10px] font-bold sticky top-[36px] z-20 ${
                                                                weeklyRightView === 'leftovers'
                                                                    ? 'bg-orange-50 border-orange-200 text-orange-700'
                                                                    : 'bg-violet-50/60 border-violet-200 text-violet-600'
                                                            }`}>
                                                                {d.label}<br/>
                                                                <span className="font-normal">{weeklyRightView === 'leftovers' ? d.dateStr.slice(5) : 'Ideal'}</span>
                                                            </th>
                                                        ))}
                                                    </>
                                                ) : (
                                                    <>
                                                        <th className="bg-emerald-50 border-b border-emerald-200 p-1.5 text-center text-xs text-emerald-700 font-bold sticky top-[36px] z-20">
                                                            PAR
                                                        </th>
                                                        <th className="bg-violet-50/60 border-b border-violet-200 p-1.5 text-center text-[10px] text-violet-600 font-bold sticky top-[36px] z-20">
                                                            Ideal
                                                        </th>
                                                    </>
                                                )}
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {items.map((item, rowIndex) => {
                                                const b = bases[item.id]

                                                return (
                                                    <tr key={item.id} className="hover:bg-emerald-50/20 transition-colors border-b border-slate-100">
                                                        <td className="sticky left-0 bg-white border-b border-slate-100 p-2.5 font-semibold text-slate-800 shadow-[2px_0_5px_rgba(0,0,0,0.03)] z-10">
                                                            <div className="flex flex-col">
                                                                <span className="text-[10px] text-slate-400 font-medium leading-tight">{item.order_unit_description || ''}</span>
                                                                {renderItemName(item.excel_reference || item.name, "")}
                                                            </div>
                                                        </td>
                                                        {orderType === 'daily' ? (
                                                            <>
                                                            {weekDays.map((d, colIndex) => {
                                                                const val = b ? (b as any)[d.baseField] : undefined
                                                                const piVal = parIdeal[item.id] ? (parIdeal[item.id] as any)[d.baseField] : undefined
                                                                const isOver = val !== undefined && piVal !== undefined && piVal !== null && val > piVal
                                                                const isUnder = val !== undefined && piVal !== undefined && piVal !== null && val < piVal

                                                                const dayOffset = fieldIndexMap[d.baseField] ?? 0
                                                                const fieldDateStr = addDays(activeMonday, dayOffset)
                                                                const hasLeftover = counts[item.id]?.[fieldDateStr] !== undefined && counts[item.id]?.[fieldDateStr] !== null
                                                                const isPastDay = fieldDateStr < todayStr
                                                                const isLocked = hasLeftover || isPastDay
                                                                const nextWeekVal = nextWeekBases[item.id] ? (nextWeekBases[item.id] as any)[d.baseField] : undefined

                                                                return (
                                                                    <td key={`bc_${item.id}_${d.key}`} className="p-1 border-b border-emerald-100/50 text-center">
                                                                        <input
                                                                            id={`input_${rowIndex}_${colIndex}`}
                                                                            type="number"
                                                                            placeholder=""
                                                                            className={`w-full p-2 text-center outline-none focus:bg-white focus:ring-2 text-sm transition-all rounded-lg ${
                                                                                isOver
                                                                                ? 'bg-indigo-50/50 text-indigo-700 font-bold border-b-2 border-b-indigo-400 focus:ring-indigo-400'
                                                                                : isUnder
                                                                                ? 'bg-amber-50/50 text-amber-700 font-bold border-b-2 border-b-amber-400 focus:ring-amber-400'
                                                                                : 'bg-transparent text-slate-800 font-medium border-b border-b-transparent focus:ring-emerald-400'
                                                                            }`}
                                                                            value={val !== undefined && val !== null ? val : ''}
                                                                            onChange={e => handleBaseChange(item.id, d.baseField, e.target.value)}
                                                                            onBlur={() => handleBaseBlur(item.id, d.baseField)}
                                                                            onKeyDown={e => handleGridKeyDown(e, rowIndex, colIndex)}
                                                                            onFocus={e => e.target.select()}
                                                                        />
                                                                        {isLocked && nextWeekVal !== undefined && nextWeekVal !== val && (
                                                                            <div className="text-[10px] font-bold text-blue-700 bg-blue-50 border border-blue-200 rounded px-1 py-0.5 mt-0.5 text-center shadow-2xs" title="Este valor está guardado y se aplicará automáticamente a partir de la PRÓXIMA SEMANA">
                                                                                ➡️ Próx: {nextWeekVal}
                                                                            </div>
                                                                        )}
                                                                    </td>
                                                                )
                                                            })}
                                                            {/* PAR Ideal values (violet, readonly) */}
                                                            <td className="bg-slate-200 p-0 w-[2px] border-b border-slate-200"></td>
                                                            {weekDays.map(d => {
                                                                if (weeklyRightView === 'leftovers') {
                                                                    const itemCounts = counts[item.id] || {}
                                                                    const leftover = itemCounts[d.dateStr]
                                                                    const hasVal = leftover !== undefined && leftover !== null
                                                                    const origB = originalBases[item.id] || b
                                                                    const parVal = origB ? Number((origB as any)[d.baseField]) || 0 : (b ? Number((b as any)[d.baseField]) || 0 : 0)
                                                                    const isSaturday = d.key === 'sat'

                                                                    let pct: number | null = null
                                                                    let traffic = { bg: '', text: 'text-slate-300', border: '', label: '' }

                                                                    if (hasVal && parVal >= 8) {
                                                                        pct = Math.round((leftover / parVal) * 100)
                                                                        traffic = getTrafficLight(pct, isSaturday)
                                                                    } else if (hasVal && leftover === 0) {
                                                                        pct = 0
                                                                        traffic = { bg: 'bg-red-50', text: 'text-red-600', border: 'border-red-200', label: '🔴' }
                                                                    }

                                                                    if (!hasVal) {
                                                                        return (
                                                                            <td key={`cnt_${item.id}_${d.key}`} className="border-b border-slate-100 text-slate-200 p-1.5 text-center bg-slate-50/10">
                                                                                -
                                                                            </td>
                                                                        )
                                                                    }

                                                                    return (
                                                                        <td key={`cnt_${item.id}_${d.key}`} className={`border-b border-slate-100 p-1 text-center font-bold ${traffic.bg} transition-all`}>
                                                                            <div className="flex items-center justify-center gap-1.5 min-h-[32px]">
                                                                                <span className={`text-sm font-black ${leftover === 0 ? 'text-red-600' : 'text-slate-800'}`}>
                                                                                    {leftover}
                                                                                </span>
                                                                                {pct !== null ? (
                                                                                    <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full ${traffic.text} ${
                                                                                        traffic.bg === 'bg-red-50' ? 'bg-red-100' 
                                                                                        : traffic.bg === 'bg-emerald-50' ? 'bg-emerald-100' 
                                                                                        : traffic.bg === 'bg-amber-50' ? 'bg-amber-100' 
                                                                                        : 'bg-slate-100'
                                                                                    }`}>
                                                                                        {pct}%
                                                                                    </span>
                                                                                ) : null}
                                                                            </div>
                                                                        </td>
                                                                    )
                                                                } else {
                                                                    const piVal = parIdeal[item.id] ? (parIdeal[item.id] as any)[d.baseField] : null
                                                                    return (
                                                                        <td key={`pi_${item.id}_${d.key}`} className="border-b border-violet-100/50 p-1.5 text-center text-violet-500 font-medium text-xs bg-violet-50/20">
                                                                            {piVal || '-'}
                                                                        </td>
                                                                    )
                                                                }
                                                            })}
                                                            </>
                                                        ) : (
                                                            <>
                                                            {(() => {
                                                                const val = b ? b.mon_par : undefined
                                                                const piVal = parIdeal[item.id] ? parIdeal[item.id].mon_par : undefined
                                                                const isOver = val !== undefined && (val || 0) > (piVal || 0)
                                                                const isUnder = val !== undefined && (val || 0) < (piVal || 0)

                                                                return (
                                                                    <td className="p-0 border-b border-emerald-100/50">
                                                                        <input
                                                                            id={`input_${rowIndex}_0`}
                                                                            type="number"
                                                                            placeholder=""
                                                                            className={`w-full h-full p-2.5 text-center outline-none focus:bg-white focus:ring-2 text-sm transition-all ${
                                                                                isOver
                                                                                ? 'bg-indigo-50/50 text-indigo-700 font-bold border-b-2 border-b-indigo-400 focus:ring-indigo-400'
                                                                                : isUnder
                                                                                ? 'bg-amber-50/50 text-amber-700 font-bold border-b-2 border-b-amber-400 focus:ring-amber-400'
                                                                                : 'bg-transparent text-slate-800 font-medium border-b border-b-transparent focus:ring-emerald-400'
                                                                            }`}
                                                                            value={val !== undefined && val !== null ? val : ''}
                                                                            onChange={e => handleLiquidsParChange(item.id, e.target.value)}
                                                                            onBlur={() => handleLiquidsParBlur(item.id)}
                                                                            onKeyDown={e => handleGridKeyDown(e, rowIndex, 0)}
                                                                            onFocus={e => e.target.select()}
                                                                        />
                                                                    </td>
                                                                )
                                                            })()}
                                                            {/* PAR Ideal value (violet, readonly) */}
                                                            <td className="bg-slate-200 p-0 w-[2px] border-b border-slate-200"></td>
                                                            <td className="border-b border-violet-100/50 p-1.5 text-center text-violet-500 font-medium text-xs bg-violet-50/20">
                                                                {parIdeal[item.id]?.mon_par || '-'}
                                                            </td>
                                                            </>
                                                        )}
                                                    </tr>
                                                )
                                            })}
                                        </tbody>
                                    </table>
                                </div>


                            </div>
                        )}

                        {/* ======================================================== */}
                        {/* TAB 3: HISTORY                                            */}
                        {/* ======================================================== */}
                        {activeTab === 'history' && (
                            <div className="p-6">
                                {/* Header + Week Navigator */}
                                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-5 gap-3">
                                    <div>
                                        <h2 className="text-xl font-black text-slate-800 flex items-center gap-2">
                                            📄 {t('bodegaOrders.historyTab')}
                                        </h2>
                                        <p className="text-sm text-slate-500 mt-0.5">
                                            {language === 'es' 
                                                ? `Pedidos registrados de la semana` 
                                                : `Registered orders for the week`}
                                        </p>
                                    </div>
                                    {/* Week navigator */}
                                    <div className="flex items-center gap-0 bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
                                        <button className="px-3 py-2.5 hover:bg-slate-100 transition-colors" onClick={() => setHistoryMonday(addDays(historyMonday, -7))}>
                                            <ArrowLeft className="w-4 h-4 text-slate-500" />
                                        </button>
                                        <div className="px-3 py-2 font-bold text-sm border-x border-slate-200 min-w-[140px] text-center">
                                            {historyMonday === getMonday(new Date()) && <span className="text-xs text-emerald-600 block font-medium">{language === 'es' ? 'Semana Actual' : 'Current Week'}</span>}
                                            {historyMonday} → {addDays(historyMonday, 6)}
                                        </div>
                                        <button className="px-3 py-2.5 hover:bg-slate-100 transition-colors" onClick={() => setHistoryMonday(addDays(historyMonday, 7))}>
                                            <ArrowRight className="w-4 h-4 text-slate-500" />
                                        </button>
                                    </div>
                                </div>

                                {/* Advertencia */}
                                <div className="mb-5 bg-amber-50 border border-amber-200 p-4 rounded-xl flex gap-3 text-xs text-amber-800 leading-relaxed shadow-sm">
                                    <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
                                    <div>
                                        <strong className="block font-bold mb-0.5 text-amber-900">⚠️ {language === 'es' ? 'ADVERTENCIA OPERATIVA' : 'OPERATIONAL WARNING'}</strong>
                                        {language === 'es' 
                                            ? 'Desde aquí puedes editar cantidades de pedidos anteriores con el botón ✏️ Editar, lo cual actualizará el Estimate en QuickBooks automáticamente. Al eliminar un pedido, también se eliminará de forma definitiva el Estimate en QuickBooks.'
                                            : 'From here you can edit quantities of previous orders using the ✏️ Edit button, which will automatically update the QuickBooks Estimate. Deleting an order will also permanently delete the QuickBooks Estimate.'}
                                    </div>
                                </div>

                                {historyLoading ? (
                                    <div className="p-16 text-center text-slate-400 flex flex-col items-center gap-3">
                                        <div className="w-8 h-8 border-4 border-amber-200 border-t-amber-600 rounded-full animate-spin" />
                                        {language === 'es' ? 'Cargando historial...' : 'Loading history...'}
                                    </div>
                                ) : historyOrders.length > 0 ? (
                                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                                        {historyOrders.map((order: any) => {
                                            const isDeleting = deletingOrderId === order.id
                                            const orderedItemsCount = Array.isArray(order.inventory_order_lines)
                                                ? order.inventory_order_lines.filter((l: any) => Number(l.final_qty ?? l.adjusted_qty ?? l.calculated_qty ?? 0) > 0).length
                                                : 0
                                            const orderTypeBadge = order.order_type === 'uniforms'
                                                ? t('bodegaOrders.orderTypeUniformsBadge')
                                                : order.order_type === 'liquids'
                                                    ? t('bodegaOrders.orderTypeLiquidsBadge')
                                                    : t('bodegaOrders.orderTypeDailyBadge')
                                            const orderTypeBadgeClass = order.order_type === 'uniforms'
                                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                                : order.order_type === 'liquids'
                                                    ? 'bg-purple-50 text-purple-700 border-purple-200'
                                                    : 'bg-blue-50 text-blue-700 border-blue-200'
                                            return (
                                                <div key={order.id} className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm hover:shadow-md transition-shadow relative flex flex-col justify-between min-h-[160px]">
                                                    <div>
                                                        <div className="flex justify-between items-start gap-2 mb-2">
                                                            <div className="flex flex-col gap-1">
                                                                <span className="font-black text-slate-800 text-sm">📅 {language === 'es' ? 'Pedido del' : 'Order from'} {order.order_date}</span>
                                                                <span className={`self-start text-[10px] px-2 py-0.5 rounded-md font-bold border ${orderTypeBadgeClass}`}>
                                                                    {orderTypeBadge}
                                                                </span>
                                                            </div>
                                                            <span className={`text-[10px] px-2.5 py-0.5 rounded-full font-bold uppercase tracking-wider ${
                                                                order.status === 'sent' ? 'bg-emerald-100 text-emerald-800 border border-emerald-200' :
                                                                order.status === 'draft' ? 'bg-slate-100 text-slate-600 border border-slate-200' :
                                                                'bg-blue-100 text-blue-800 border border-blue-200'
                                                            }`}>
                                                                {t(`bodegaOrders.status.${order.status}`)}
                                                            </span>
                                                        </div>

                                                        {order.qb_estimate_number && (
                                                            <div className="text-xs text-emerald-600 font-bold mb-1 flex items-center gap-1">
                                                                <span>Estimate QB: #{order.qb_estimate_number}</span>
                                                            </div>
                                                        )}

                                                        <div className="text-[11px] text-slate-400 mt-1">
                                                            {language === 'es' ? 'Creado por' : 'Created by'}: {order.created_by || 'Sistema'}
                                                        </div>

                                                        {order.notes && (
                                                            <p className="text-xs text-slate-500 bg-slate-50 p-2 rounded-lg mt-2 border border-slate-100 italic truncate max-h-[50px]">
                                                                &quot;{order.notes}&quot;
                                                            </p>
                                                        )}

                                                        {order.inventory_order_lines && (
                                                            <div className="text-[11px] text-blue-500 mt-2 font-medium">
                                                                📦 {orderedItemsCount} {language === 'es' ? 'items' : 'items'}
                                                            </div>
                                                        )}
                                                    </div>

                                                    <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between gap-2">
                                                        <div className="flex gap-2">
                                                            {order.qb_estimate_number ? (
                                                                <button 
                                                                    onClick={() => window.open(`/api/inventory/orders/estimate-pdf?estimateId=${order.qb_estimate_id}`, '_blank')}
                                                                    className="text-xs text-blue-600 hover:text-blue-800 font-bold transition-colors flex items-center gap-1"
                                                                >
                                                                    🖨️ PDF
                                                                </button>
                                                            ) : (
                                                                <span className="text-[11px] text-slate-400">{language === 'es' ? 'Sin QB' : 'No QB'}</span>
                                                            )}

                                                            <button
                                                                onClick={() => handleOpenEditModal(order)}
                                                                className={`text-xs px-2.5 py-1 rounded-lg font-black transition-all flex items-center gap-0.5 ${order.order_date === todayStr ? 'text-amber-600 hover:text-amber-800 hover:bg-amber-50' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-100'}`}
                                                            >
                                                                {order.order_date === todayStr
                                                                    ? `✏️ ${language === 'es' ? 'Editar' : 'Edit'}`
                                                                    : `👁️ ${language === 'es' ? 'Ver' : 'View'}`
                                                                }
                                                            </button>
                                                        </div>

                                                        <button
                                                            onClick={() => handleDeleteOrder(order.id, order.qb_estimate_number)}
                                                            disabled={isDeleting || loading}
                                                            className="text-xs text-red-600 hover:text-red-800 hover:bg-red-50 p-1.5 rounded-lg font-bold flex items-center gap-1 transition-all disabled:opacity-50"
                                                        >
                                                            <Trash2 size={13} className={isDeleting ? 'animate-pulse' : ''} />
                                                            {isDeleting 
                                                                ? (language === 'es' ? 'Eliminando...' : 'Deleting...') 
                                                                : (language === 'es' ? 'Eliminar' : 'Delete')}
                                                        </button>
                                                    </div>
                                                </div>
                                            )
                                        })}
                                    </div>
                                ) : (
                                    <div className="text-center py-16 text-slate-400">
                                        <div className="text-5xl mb-3">📭</div>
                                        <p className="text-lg font-bold text-slate-500">
                                            {language === 'es' ? 'No hay pedidos esta semana' : 'No orders this week'}
                                        </p>
                                        <p className="text-sm mt-1">
                                            {language === 'es' 
                                                ? 'Los pedidos que generes aparecerán aquí' 
                                                : 'Orders you create will appear here'}
                                        </p>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* ======================================================== */}
                        {activeTab === 'leftovers' && (() => {
                            const historyWeekDays = WEEK_DAYS.map(d => ({
                                ...d,
                                dateStr: addDays(historyMonday, d.offset),
                                label: t(`bodegaOrders.${d.key}`),
                            }))
                            const itemsWithCounts = items.filter(item => {
                                const itemCounts = historyCounts[item.id]
                                return itemCounts && Object.keys(itemCounts).length > 0
                            })
                            const allOrderableItems = items

                            return (
                                <div className="p-6">
                                    {/* Header + Week Navigator */}
                                    <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-5 gap-3">
                                        <div>
                                            <h2 className="text-xl font-black text-slate-800 flex items-center gap-2">
                                                📦 {t('bodegaOrders.leftoversTab')}
                                            </h2>
                                            <p className="text-sm text-slate-500 mt-0.5">
                                                {language === 'es' 
                                                    ? `Sobrantes capturados por día — ${itemsWithCounts.length} de ${allOrderableItems.length} items con datos` 
                                                    : `Captured leftovers by day — ${itemsWithCounts.length} of ${allOrderableItems.length} items with data`}
                                            </p>
                                        </div>
                                        {/* Week navigator */}
                                        <div className="flex items-center gap-0 bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
                                            <button className="px-3 py-2.5 hover:bg-slate-100 transition-colors" onClick={() => setHistoryMonday(addDays(historyMonday, -7))}>
                                                <ArrowLeft className="w-4 h-4 text-slate-500" />
                                            </button>
                                            <div className="px-3 py-2 font-bold text-sm border-x border-slate-200 min-w-[140px] text-center">
                                                {historyMonday === getMonday(new Date()) && <span className="text-xs text-emerald-600 block font-medium">{language === 'es' ? 'Semana Actual' : 'Current Week'}</span>}
                                                {historyMonday} → {addDays(historyMonday, 6)}
                                            </div>
                                            <button className="px-3 py-2.5 hover:bg-slate-100 transition-colors" onClick={() => setHistoryMonday(addDays(historyMonday, 7))}>
                                                <ArrowRight className="w-4 h-4 text-slate-500" />
                                            </button>
                                        </div>
                                    </div>

                                    {/* Legend - Clean pill design */}
                                    <div className="mb-4 flex flex-wrap items-center gap-2 text-xs">
                                        <span className="font-bold text-slate-500 mr-1">% =</span>
                                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-700 font-bold">
                                            ✅ 20–60% {language === 'es' ? 'Ideal' : 'Ideal'}
                                        </span>
                                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-amber-100 text-amber-700 font-bold">
                                            ⬆️ &lt;20% {language === 'es' ? 'Riesgo' : 'Risk'}
                                        </span>
                                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-red-100 text-red-700 font-bold">
                                            ⬇️ ≥60% {language === 'es' ? 'Exceso' : 'Excess'}
                                        </span>
                                        <span className="text-slate-400 ml-1">
                                            {language === 'es' ? '(Sáb: <15% riesgo, 15-40% ideal, ≥40% exceso)' : '(Sat: <15% risk, 15-40% ideal, ≥40% excess)'}
                                        </span>
                                    </div>

                                    {historyLoading ? (
                                        <div className="p-16 text-center text-slate-400 flex flex-col items-center gap-3">
                                            <div className="w-8 h-8 border-4 border-orange-200 border-t-orange-600 rounded-full animate-spin" />
                                            {language === 'es' ? 'Cargando sobrantes...' : 'Loading leftovers...'}
                                        </div>
                                    ) : allOrderableItems.length > 0 ? (
                                        <div className="overflow-x-auto border border-slate-200 rounded-2xl">
                                            <table className="w-full text-sm border-collapse">
                                                <thead>
                                                    <tr className="bg-slate-100">
                                                        <th className="sticky left-0 bg-slate-100 p-3 text-left font-black text-slate-700 min-w-[200px] z-10 border-b-2 border-slate-300 shadow-[2px_0_5px_rgba(0,0,0,0.06)]">
                                                            {language === 'es' ? 'Producto' : 'Product'}
                                                        </th>
                                                        {historyWeekDays.map(d => (
                                                            <th key={d.key} className="p-2.5 text-center font-bold text-slate-600 min-w-[90px] border-b-2 border-slate-300">
                                                                <div className="text-xs font-black">{d.label}</div>
                                                                <div className="text-[10px] text-slate-400 font-normal">{d.dateStr.slice(5)}</div>
                                                            </th>
                                                        ))}
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    {allOrderableItems.map((item) => {
                                                        const itemCounts = historyCounts[item.id] || {}
                                                        const itemBases = historyBases[item.id]
                                                        const hasAnyCounts = Object.keys(itemCounts).length > 0
                                                        
                                                        return (
                                                            <tr key={item.id} className={`transition-colors ${hasAnyCounts ? '' : 'opacity-30'}`}>
                                                                <td className="sticky left-0 bg-white p-2.5 z-10 border-b border-slate-100 shadow-[2px_0_5px_rgba(0,0,0,0.04)]">
                                                                    <div className="flex flex-col">
                                                                        {item.order_unit_description && (
                                                                            <span className="text-[10px] text-slate-400 font-medium leading-tight">{item.order_unit_description}</span>
                                                                        )}
                                                                        {renderItemName(item.excel_reference || item.name, "font-semibold text-slate-800 text-xs")}
                                                                    </div>
                                                                </td>
                                                                {historyWeekDays.map(d => {
                                                                    const leftover = itemCounts[d.dateStr]
                                                                    const hasVal = leftover !== undefined && leftover !== null
                                                                    const parVal = itemBases ? Number((itemBases as any)[d.baseField]) || 0 : 0
                                                                    const isSaturday = d.key === 'sat'
                                                                    
                                                                    // Calculate percentage
                                                                    let pct: number | null = null
                                                                    let traffic = { bg: '', text: 'text-slate-300', border: '', label: '' }
                                                                    
                                                                    if (hasVal && parVal >= 8) {
                                                                        pct = Math.round((leftover / parVal) * 100)
                                                                        traffic = getTrafficLight(pct, isSaturday)
                                                                    } else if (hasVal && leftover === 0) {
                                                                        pct = 0
                                                                        traffic = { bg: 'bg-red-50', text: 'text-red-600', border: 'border-red-200', label: '🔴' }
                                                                    }

                                                                    if (!hasVal) {
                                                                        return (
                                                                            <td key={d.key} className="text-center border-b border-slate-100 text-slate-200 p-2">
                                                                                -
                                                                            </td>
                                                                        )
                                                                    }

                                                                    return (
                                                                        <td key={d.key} className={`border-b border-slate-100 p-0`}>
                                                                            <div className={`flex flex-col items-center justify-center py-2 px-1 ${traffic.bg} min-h-[56px]`}>
                                                                                {/* PAR reference - subtle top label */}
                                                                                {parVal > 0 && (
                                                                                    <span className="text-[9px] text-slate-400 font-medium leading-none">
                                                                                        PAR {parVal}
                                                                                    </span>
                                                                                )}
                                                                                {/* Leftover - protagonist number */}
                                                                                <span className={`text-base font-black leading-tight ${leftover === 0 ? 'text-red-600' : 'text-slate-800'}`}>
                                                                                    {leftover}
                                                                                </span>
                                                                                {/* Percentage pill */}
                                                                                {pct !== null ? (
                                                                                    <span className={`text-[10px] font-bold px-1.5 rounded-full mt-0.5 ${traffic.text} ${
                                                                                        traffic.bg === 'bg-red-50' ? 'bg-red-100' 
                                                                                        : traffic.bg === 'bg-emerald-50' ? 'bg-emerald-100' 
                                                                                        : traffic.bg === 'bg-amber-50' ? 'bg-amber-100' 
                                                                                        : 'bg-slate-100'
                                                                                    }`}>
                                                                                        {pct}%
                                                                                    </span>
                                                                                ) : parVal > 0 && parVal < 8 ? (
                                                                                    <span className="text-[9px] text-slate-300 mt-0.5">—</span>
                                                                                ) : null}
                                                                            </div>
                                                                        </td>
                                                                    )
                                                                })}
                                                            </tr>
                                                        )
                                                    })}
                                                </tbody>
                                            </table>
                                        </div>
                                    ) : (
                                        <div className="text-center py-16 text-slate-400">
                                            <div className="text-5xl mb-3">📦</div>
                                            <p className="text-lg font-bold text-slate-500">
                                                {language === 'es' ? 'No hay sobrantes registrados esta semana' : 'No leftovers recorded this week'}
                                            </p>
                                            <p className="text-sm mt-1">
                                                {language === 'es' 
                                                    ? 'Los sobrantes capturados aparecerán aquí' 
                                                    : 'Captured leftovers will appear here'}
                                            </p>
                                        </div>
                                    )}
                                </div>
                            )
                        })()}
                    </>
                )}
            </div>

            {/* ============ ANOMALY REVIEW MODAL (CAPA 2 PRE-FLIGHT SAFEGUARD) ============ */}
            {anomalyModal.open && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm overflow-y-auto">
                    <div className="relative bg-white rounded-2xl max-w-3xl w-full max-h-[85vh] overflow-hidden shadow-2xl border border-slate-100 flex flex-col">
                        {/* Header */}
                        <div className="sticky top-0 bg-gradient-to-r from-amber-50 to-orange-50 px-6 py-4 border-b border-amber-200 flex items-center justify-between z-10">
                            <div className="flex items-center gap-3">
                                <div className="w-10 h-10 rounded-xl bg-amber-500 text-white flex items-center justify-center shadow-sm text-xl font-bold">
                                    ⚠️
                                </div>
                                <div>
                                    <h3 className="text-base font-black text-slate-800 tracking-wide">
                                        {t('bodegaOrders.anomalyModalTitle')}
                                    </h3>
                                    <p className="text-xs text-slate-600 mt-0.5">
                                        {t('bodegaOrders.anomalyModalSubtitle')}
                                    </p>
                                </div>
                            </div>
                            <button
                                onClick={() => setAnomalyModal({ open: false, anomalies: [], pendingAction: null })}
                                className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-white/80 rounded-full transition-all"
                            >
                                <X size={20} />
                            </button>
                        </div>

                        {/* Content: List of Anomalies */}
                        <div className="p-6 space-y-3.5 overflow-y-auto max-h-[60vh]">
                            {anomalyModal.anomalies.map((ano, idx) => {
                                const badgeConfig = {
                                    high_leftover: {
                                        badge: t('bodegaOrders.anomalyHighLeftoverBadge'),
                                        style: 'bg-amber-100 text-amber-900 border-amber-300',
                                        border: 'border-l-amber-500'
                                    },
                                    high_adjust: {
                                        badge: t('bodegaOrders.anomalyHighAdjustBadge'),
                                        style: 'bg-purple-100 text-purple-900 border-purple-300',
                                        border: 'border-l-purple-500'
                                    },
                                    high_final: {
                                        badge: t('bodegaOrders.anomalyHighFinalBadge'),
                                        style: 'bg-indigo-100 text-indigo-900 border-indigo-300',
                                        border: 'border-l-indigo-500'
                                    },
                                    zero_critical: {
                                        badge: t('bodegaOrders.anomalyZeroCriticalBadge'),
                                        style: 'bg-rose-100 text-rose-900 border-rose-300',
                                        border: 'border-l-rose-500'
                                    },
                                    negative_final: {
                                        badge: t('bodegaOrders.anomalyNegativeBadge'),
                                        style: 'bg-red-100 text-red-900 border-red-300',
                                        border: 'border-l-red-500'
                                    },
                                    mass_zero_leftovers: {
                                        badge: t('bodegaOrders.anomalyMassZeroBadge'),
                                        style: 'bg-rose-600 text-white border-rose-700',
                                        border: 'border-l-rose-600'
                                    }
                                }[ano.type] || {
                                    badge: 'Alerta',
                                    style: 'bg-slate-100 text-slate-800 border-slate-300',
                                    border: 'border-l-slate-400'
                                }

                                return (
                                    <div
                                        key={`${ano.itemId}-${idx}`}
                                        className={`p-4 rounded-xl border border-slate-200 bg-slate-50/50 border-l-[5px] ${badgeConfig.border} flex flex-col md:flex-row md:items-center justify-between gap-3 hover:bg-slate-50 transition-colors`}
                                    >
                                        <div className="flex-1">
                                            <div className="flex items-center gap-2 mb-1 flex-wrap">
                                                <span className="font-bold text-slate-900 text-sm">
                                                    {ano.itemName}
                                                </span>
                                                <span className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full border ${badgeConfig.style}`}>
                                                    {badgeConfig.badge}
                                                </span>
                                            </div>
                                            <p className="text-xs text-slate-600 font-medium">
                                                {ano.message}
                                            </p>
                                        </div>

                                        {/* Metrics pill */}
                                        <div className="flex items-center gap-2 bg-white px-3 py-1.5 rounded-lg border border-slate-200 shadow-2xs text-xs font-mono self-start md:self-auto">
                                            <div className="text-center px-1">
                                                <span className="text-[10px] text-slate-400 block font-sans">PAR</span>
                                                <span className="font-bold text-slate-700">{ano.parValue}</span>
                                            </div>
                                            <div className="h-5 w-[1px] bg-slate-200" />
                                            <div className="text-center px-1">
                                                <span className="text-[10px] text-slate-400 block font-sans">Sobrante</span>
                                                <span className="font-bold text-orange-600">{ano.leftoverValue ?? '-'}</span>
                                            </div>
                                            <div className="h-5 w-[1px] bg-slate-200" />
                                            <div className="text-center px-1">
                                                <span className="text-[10px] text-slate-400 block font-sans">Ajuste</span>
                                                <span className="font-bold text-indigo-600">{ano.adjustedQty !== undefined ? ano.adjustedQty : '-'}</span>
                                            </div>
                                            <div className="h-5 w-[1px] bg-slate-200" />
                                            <div className="text-center px-1">
                                                <span className="text-[10px] text-slate-400 block font-sans">Final</span>
                                                <span className="font-black text-slate-900">{ano.finalQty}</span>
                                            </div>
                                        </div>
                                    </div>
                                )
                            })}
                        </div>

                        {/* Footer with actions */}
                        {(() => {
                            const hasMassZero = anomalyModal.anomalies.some(a => a.type === 'mass_zero_leftovers')
                            const confirmDisabled = hasMassZero && !massZeroConfirmed
                            return (
                                <div className="sticky bottom-0 bg-slate-50 px-6 py-4 border-t border-slate-200 space-y-3 z-10">
                                    {hasMassZero && (
                                        <label className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-50 border border-rose-200 cursor-pointer select-none">
                                            <input
                                                type="checkbox"
                                                checked={massZeroConfirmed}
                                                onChange={(e) => setMassZeroConfirmed(e.target.checked)}
                                                className="mt-0.5 h-4 w-4 rounded border-rose-400 text-rose-600 focus:ring-rose-500 shrink-0"
                                            />
                                            <span className="text-xs font-bold text-rose-900 leading-snug">
                                                {t('bodegaOrders.anomalyMassZeroCheckLabel')}
                                            </span>
                                        </label>
                                    )}
                                    <div className="flex flex-col sm:flex-row items-center justify-end gap-3">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setMassZeroConfirmed(false)
                                                setAnomalyModal({ open: false, anomalies: [], pendingAction: null })
                                            }}
                                            className="w-full sm:w-auto px-5 py-2.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 font-bold text-xs shadow-2xs transition-all flex items-center justify-center gap-2"
                                        >
                                            {t('bodegaOrders.anomalyCorrectBtn')}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={confirmDisabled}
                                            onClick={() => {
                                                const action = anomalyModal.pendingAction
                                                setMassZeroConfirmed(false)
                                                setAnomalyModal({ open: false, anomalies: [], pendingAction: null })
                                                if (action === 'generate') {
                                                    handleGenerateOrder(true)
                                                } else if (action === 'qb') {
                                                    handleSendToQb(true)
                                                }
                                            }}
                                            className={`w-full sm:w-auto px-5 py-2.5 rounded-xl font-bold text-xs shadow-md transition-all flex items-center justify-center gap-2 ${
                                                confirmDisabled
                                                    ? 'bg-slate-300 text-slate-500 cursor-not-allowed shadow-none'
                                                    : 'bg-gradient-to-r from-amber-600 to-orange-600 hover:from-amber-700 hover:to-orange-700 text-white'
                                            }`}
                                        >
                                            {t('bodegaOrders.anomalyConfirmBtn')}
                                        </button>
                                    </div>
                                </div>
                            )
                        })()}
                    </div>
                </div>
            )}

            {/* ============ PILOT THEORETICAL VS PHYSICAL COMPARISON MODAL ============ */}
            <PilotComparisonModal
                isOpen={showPilotComparisonModal}
                onClose={() => setShowPilotComparisonModal(false)}
                storeName={pilotSession.storeName || 'Lynwood'}
                businessDate={selectedOrderDate}
                completedBy={pilotSession.completedBy}
                completedAt={pilotSession.completedAt}
                lines={pilotSession.lines && pilotSession.lines.length > 0
                    ? pilotSession.lines.map((pl: any) => ({
                        inventory_item_id: pl.inventory_item_id,
                        item_name: pl.item_name,
                        physical_leftover: pl.physical_leftover,
                        automatic_leftover: pl.automatic_leftover,
                        variance: pl.variance,
                        tolerance_value: pl.tolerance_value,
                        within_tolerance: pl.within_tolerance,
                        par_value: pl.par_value,
                        automatic_order_qty: pl.automatic_order_qty,
                        official_order_qty: pl.official_order_qty,
                    }))
                    : orderLines.filter(l => !l.is_extraordinary).map(l => ({
                        inventory_item_id: l.inventory_item_id,
                        item_name: l.item_name,
                        physical_leftover: l.leftover_value,
                        automatic_leftover: l.suggested_leftover ?? null,
                        variance: l.variance,
                        tolerance_value: (l as any).tolerance_value ?? 1,
                        within_tolerance: (l as any).within_tolerance ?? (l.variance === 0),
                        par_value: l.par_value,
                        automatic_order_qty: l.suggested_order_qty ?? 0,
                        official_order_qty: l.calculated_qty,
                        unit_description: l.unit_description
                    }))
                }
            />

            {/* ============ INFORMATION MODAL (i) ============ */}
            {showInfoModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm overflow-y-auto">
                    <div className="relative bg-white rounded-2xl max-w-3xl w-full max-h-[85vh] overflow-y-auto shadow-2xl border border-slate-100 flex flex-col">
                        {/* Header */}
                        <div className="sticky top-0 bg-white px-6 py-4 border-b border-slate-200 flex items-center justify-between z-10">
                            <div className="flex items-center gap-2">
                                <span className="text-xl">ℹ️</span>
                                <h3 className="text-lg font-black text-slate-800 uppercase tracking-wider font-sans">
                                    {language === 'es' ? 'Guía del Módulo de Pedidos a Bodega' : 'Warehouse Orders Module Guide'}
                                </h3>
                            </div>
                            <button
                                onClick={() => setShowInfoModal(false)}
                                className="p-1 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-all"
                            >
                                <X size={20} />
                            </button>
                        </div>

                        {/* Content */}
                        <div className="p-6 space-y-6 text-sm text-slate-600 leading-relaxed font-sans max-h-[60vh] overflow-y-auto">
                            {language === 'es' ? (
                                <>
                                    {/* PESTAÑAS DEL MÓDULO */}
                                    <div>
                                        <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                            📂 Pestañas del Módulo (¿Qué hace cada una?)
                                        </h4>
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                                            <div className="border border-slate-200 p-3 rounded-lg bg-slate-50/50">
                                                <span className="font-bold text-slate-800 block mb-0.5">📝 Pedido del Día</span>
                                                Pantalla principal para capturar sobrantes del cierre del restaurante, ver el cálculo automático del pedido diario, hacer ajustes y enviarlo a QuickBooks.
                                            </div>
                                            <div className="border border-slate-200 p-3 rounded-lg bg-slate-50/50">
                                                <span className="font-bold text-slate-800 block mb-0.5">⚙️ Config Semanal</span>
                                                Permite configurar el PAR diario (base de inventario) de Lunes a Domingo, y compararlo contra el PAR Ideal sugerido por estadísticas.
                                            </div>
                                            <div className="border border-slate-200 p-3 rounded-lg bg-slate-50/50">
                                                <span className="font-bold text-slate-800 block mb-0.5">📋 Historial</span>
                                                Permite buscar, auditar y consultar todos los pedidos pasados que ya fueron generados y enviados a QuickBooks.
                                            </div>
                                            <div className="border border-slate-200 p-3 rounded-lg bg-slate-50/50">
                                                <span className="font-bold text-slate-800 block mb-0.5">📊 Sobrantes</span>
                                                Reporte de auditoría para verificar y comparar los sobrantes físicos reportados en semanas anteriores y analizar tendencias de consumo.
                                            </div>
                                        </div>
                                    </div>

                                    {/* PASO A PASO */}
                                    <div className="bg-blue-50/50 border border-blue-100 p-4 rounded-xl">
                                        <h4 className="font-bold text-blue-900 text-sm flex items-center gap-1.5 mb-2">
                                            🚀 ¿Cómo hacer el Pedido Diario? (Paso a Paso)
                                        </h4>
                                        <ol className="list-decimal pl-5 space-y-1.5 text-blue-900/80">
                                            <li><strong>Selecciona la Sucursal:</strong> Elige tu tienda en el selector arriba a la derecha.</li>
                                            <li><strong>Verifica la Fecha de Conteo:</strong> Selecciona el día en el que estás contando los productos físicos (por defecto hoy). El pedido se programará para entregarse el **día siguiente**.</li>
                                            <li><strong>Ingresa los Sobrantes (Conteo Físico):</strong> En la columna naranja <strong>"Sobrante"</strong>, escribe la cantidad de producto que quedó en tu restaurante al cierre. Si ya se habían capturado sobrantes para esta fecha, se cargarán solos de inmediato.</li>
                                            <li><strong>Revisa la Cantidad Calculada:</strong> El sistema calculará automáticamente cuánto pedir en la columna <strong>"Pedir"</strong> utilizando la fórmula: <code className="bg-white px-1.5 py-0.5 rounded border font-bold text-blue-700">PAR de Mañana − Sobrante</code>. Si tienes suficiente stock, te marcará "Exceso".</li>
                                            <li><strong>Haz Ajustes Manuales (Opcional):</strong> Si por algún evento especial quieres pedir una cantidad distinta al cálculo del sistema, escribe la cantidad deseada en la columna <strong>"Ajuste"</strong>. La columna <strong>"Final"</strong> tomará ese valor ajustado.</li>
                                            <li><strong>Guarda y Sincroniza:</strong> Haz clic en <strong>"Generar Orden"</strong> para guardar localmente y luego en <strong>"Enviar a QuickBooks"</strong> para crear el Estimate oficial.</li>
                                        </ol>
                                    </div>

                                    {/* HORARIO LABORAL DE NEGOCIO */}
                                    <div className="bg-slate-50 border border-slate-200 p-4 rounded-xl">
                                        <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                            ⏰ Día Laboral Operativo (Transición Nocturna)
                                        </h4>
                                        <p className="text-xs text-slate-600">
                                            El sistema se rige bajo el horario operativo oficial de la empresa: <strong>el día laboral inicia a las 6:00 AM y termina a las 5:59 AM del siguiente día</strong> (el turno PM inicia a las 5:00 PM).
                                        </p>
                                        <ul className="list-disc pl-5 mt-1.5 text-xs space-y-1 text-slate-500">
                                            <li>Si capturas sobrantes a las 11:30 PM de un Domingo o a la 1:00 AM de un Lunes calendario, el sistema sabe que operativamente sigue siendo el día de negocio <strong>Domingo</strong> y guardará tus datos de forma correcta.</li>
                                        </ul>
                                    </div>

                                    {/* ORDEN DE LÍQUIDOS */}
                                    <div className="bg-amber-50/50 border border-amber-100 p-4 rounded-xl">
                                        <h4 className="font-bold text-amber-900 text-sm flex items-center gap-1.5 mb-2">
                                            🧴 ¿Cómo hacer la Orden de Líquidos? (Semanal)
                                        </h4>
                                        <ol className="list-decimal pl-5 space-y-1.5 text-amber-900/80">
                                            <li><strong>Cambia el Selector de Arriba:</strong> Selecciona el botón de <strong>"🧴 Orden Líquidos"</strong> en el header.</li>
                                            <li><strong>Día de Pedido:</strong> Recuerda que esta orden se solicita los <strong>Domingos</strong> para recibirse los <strong>Lunes</strong>.</li>
                                            <li><strong>Carga y Conteo:</strong> La tabla se filtrará automáticamente con los insumos del template oficial de QB. Captura los sobrantes en la columna naranja.</li>
                                            <li><strong>Cálculo y Envió:</strong> Funciona igual que la orden diaria. Calcula automáticamente <code>PAR - Sobrante</code> y al enviarse a QB genera un Estimate con el prefijo <code>[LÍQUIDOS]</code> en el memo para control administrativo.</li>
                                        </ol>
                                    </div>

                                    {/* ORDEN DE UNIFORMES */}
                                    <div className="bg-violet-50/50 border border-violet-100 p-4 rounded-xl">
                                        <h4 className="font-bold text-violet-900 text-sm flex items-center gap-1.5 mb-2">
                                            🎽 ¿Cómo hacer la Orden de Uniformes?
                                        </h4>
                                        <ol className="list-decimal pl-5 space-y-1.5 text-violet-900/80">
                                            <li><strong>Cambia el Selector de Arriba:</strong> Selecciona el botón de <strong>"🎽 Orden Uniformes"</strong> en el header.</li>
                                            <li><strong>Template Único:</strong> A diferencia de la orden diaria (que tiene un template diferente por tienda), la orden de uniformes usa <strong>un solo template maestro</strong> de QuickBooks que aplica a todas las tiendas.</li>
                                            <li><strong>Misma Mecánica:</strong> Funciona igual que las otras órdenes. Captura sobrantes → el sistema calcula <code className="bg-white px-1.5 py-0.5 rounded border font-bold text-violet-700">PAR − Sobrante</code> → Genera Orden → Envía a QB.</li>
                                            <li><strong>Identificación:</strong> Al enviarse a QuickBooks, el Estimate se crea con el Customer de tu tienda (nombre, correo, domicilio) y el prefijo <code>[UNIFORMES]</code> en el memo para control administrativo.</li>
                                            <li><strong>Productos:</strong> Incluye playeras (Team Members, Shift Leader, Assistant Manager, Store Manager), chamarras (rojas y negras) y gorras en todas las tallas disponibles.</li>
                                        </ol>
                                    </div>

                                    {/* SIGNIFICA CADA COSA */}
                                    <div>
                                        <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                            📋 ¿Qué significa cada columna de la Tabla?
                                        </h4>
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                            <div className="border border-slate-100 p-3 rounded-lg">
                                                <span className="font-bold text-emerald-600 block text-xs uppercase">PAR Mañana</span>
                                                La cantidad óptima del producto que debe tener el restaurante al inicio del día siguiente.
                                            </div>
                                            <div className="border border-cyan-100 p-3 rounded-lg bg-cyan-50/20">
                                                <span className="font-bold text-cyan-800 block text-xs uppercase">🤖 Sobrante Teórico (Cian)</span>
                                                Lo que debería sobrarte hoy según el sistema (<code className="bg-white px-1 py-0.5 rounded text-[10px]">Sobrante Ayer + Llegó Hoy − Ventas Toast</code>). Tu conteo físico siempre manda para el pedido.
                                            </div>
                                            <div className="border border-slate-100 p-3 rounded-lg bg-orange-50/10">
                                                <span className="font-bold text-orange-600 block text-xs uppercase">Sobrante (Naranja)</span>
                                                El inventario físico actual (lo que te queda en el restaurante hoy).
                                            </div>
                                            <div className="border border-slate-100 p-3 rounded-lg bg-blue-50/10">
                                                <span className="font-bold text-blue-600 block text-xs uppercase">Pedir (Azul)</span>
                                                La cantidad sugerida por el sistema (<code className="bg-slate-50 px-1 py-0.5 rounded text-[10px]">PAR − Sobrante</code>).
                                            </div>
                                            <div className="border border-slate-100 p-3 rounded-lg bg-indigo-50/10">
                                                <span className="font-bold text-indigo-600 block text-xs uppercase">Ajuste (Índigo)</span>
                                                Sobrescribe el pedido automático en caso de emergencias, eventos especiales o redondeos.
                                            </div>
                                            <div className="border border-slate-100 p-3 rounded-lg col-span-1 md:col-span-2">
                                                <span className="font-bold text-slate-800 block text-xs uppercase">Final</span>
                                                La cantidad real que se enviará en la orden final (toma el valor de Ajuste si existe, sino toma el de Pedir).
                                            </div>
                                        </div>
                                    </div>

                                    {/* CONFIGURACIÓN SEMANAL */}
                                    <div>
                                        <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                            ⚙️ Pestaña: Configuración Semanal (PAR)
                                        </h4>
                                        <p className="mb-2">Aquí es donde los administradores configuran el PAR ideal diario de cada día de la semana (Lunes a Domingo):</p>
                                        <ul className="list-disc pl-5 space-y-1.5">
                                            <li><strong>Edición de Celdas:</strong> Haz clic y escribe directamente en la cuadrícula de días para ajustar el PAR diario de cualquier producto.</li>
                                            <li><strong>📋 Copiar PAR:</strong> Si vas a tener un día festivo o de ventas inusuales, puedes duplicar las bases de un día a otro. Selecciona el día de origen (ej. Viernes), selecciona el día de destino (ej. Lunes o "Todos los días") y haz clic en <strong>Copiar</strong>.</li>
                                            <li><strong>↩️ Deshacer / Descartar:</strong> Si cometes un error durante la edición y no has presionado "Guardar", haz clic en este botón rojo para revertir la tabla completa a su estado inicial.</li>
                                            <li><strong>PAR Ideal (Referencia):</strong> Muestra una sugerencia matemática basada en el historial de las últimas 4 semanas y ajustada automáticamente según el porcentaje de sobrantes.</li>
                                            <li><strong>🎨 Resaltado Semántico de Alertas:</strong> Al editar valores, se te alertará visualmente en comparación con la recomendación ideal:
                                                <ul className="list-disc pl-5 mt-1 space-y-0.5 text-xs text-slate-500">
                                                    <li><span className="text-indigo-600 font-bold">Color Azul/Índigo:</span> Tu PAR actual es <strong>mayor (exceso)</strong> que el ideal sugerido.</li>
                                                    <li><span className="text-amber-600 font-bold">Color Naranja/Ámbar:</span> Tu PAR actual es <strong>menor (faltante)</strong> que el ideal sugerido (riesgo de desabasto).</li>
                                                    <li>Las semanas futuras que no han sido configuradas o clonadas se muestran limpias en blanco con una guía del ideal en gris claro.</li>
                                                </ul>
                                            </li>
                                        </ul>
                                    </div>

                                    {/* QUICKBOOKS */}
                                    <div className="border-t border-slate-100 pt-4">
                                        <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                            💼 Integración con QuickBooks (Estimates)
                                        </h4>
                                        <ul className="list-disc pl-5 space-y-1 text-xs text-slate-500">
                                            <li>El envío a QuickBooks crea automáticamente un Estimate para la tienda en cuestión.</li>
                                            <li><strong>Clase y Ubicación:</strong> El sistema preconfigura automáticamente el Class y Department/Location en "Warehouse" (Bodega) en QuickBooks para asegurar el flujo correcto en contabilidad.</li>
                                            <li><strong>Seguridad Antierrores:</strong> Si el Estimate anterior de la base de datos fue eliminado en QuickBooks o contiene productos que ya fueron desactivados, el sistema lo detectará solo y creará un Estimate nuevo limpio con tus productos activos actuales.</li>
                                            <li><strong>Sincronización Inteligente:</strong> Los precios y las plantillas se sincronizan automáticamente en segundo plano. Si realizaste cambios en QuickBooks y deseas verlos inmediatamente, puedes hacer clic en <strong>"Sincronizar con QuickBooks"</strong> arriba a la derecha.</li>
                                            <li><strong>Reglas de Redondeo:</strong> Para ciertos insumos (como panes y tortillas), el sistema aplica automáticamente redondeos de empaque cerrado (ej. múltiplos de 30 o 60) definidos por administración.</li>
                                        </ul>
                                    </div>
                                </>
                            ) : (
                                <>
                                    {/* MODULE TABS */}
                                    <div>
                                        <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                            📂 Module Tabs (What does each one do?)
                                        </h4>
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                                            <div className="border border-slate-200 p-3 rounded-lg bg-slate-50/50">
                                                <span className="font-bold text-slate-800 block mb-0.5">📝 Daily Order</span>
                                                Main screen to count leftovers, view the system-calculated daily warehouse order, apply manual adjustments, and send it to QuickBooks.
                                            </div>
                                            <div className="border border-slate-200 p-3 rounded-lg bg-slate-50/50">
                                                <span className="font-bold text-slate-800 block mb-0.5">⚙️ Weekly Config</span>
                                                Set the daily baseline PAR (inventory levels) from Monday to Sunday, and compare it against the statistically generated Ideal PAR.
                                            </div>
                                            <div className="border border-slate-200 p-3 rounded-lg bg-slate-50/50">
                                                <span className="font-bold text-slate-800 block mb-0.5">📋 History</span>
                                                Search, audit, and inspect all past orders that have been successfully finalized and sent to QuickBooks.
                                            </div>
                                            <div className="border border-slate-200 p-3 rounded-lg bg-slate-50/50">
                                                <span className="font-bold text-slate-800 block mb-0.5">📊 Leftovers</span>
                                                Audit log to verify and track physical leftovers logged in previous weeks to analyze usage patterns.
                                            </div>
                                        </div>
                                    </div>

                                    {/* STEP BY STEP */}
                                    <div className="bg-blue-50/50 border border-blue-100 p-4 rounded-xl">
                                        <h4 className="font-bold text-blue-900 text-sm flex items-center gap-1.5 mb-2">
                                            🚀 How to place the Daily Order? (Step by Step)
                                        </h4>
                                        <ol className="list-decimal pl-5 space-y-1.5 text-blue-900/80">
                                            <li><strong>Select Store:</strong> Choose your store in the selector on the top right.</li>
                                            <li><strong>Verify Count Date:</strong> Select the day you are counting physical products (today by default). The order is scheduled for delivery on the **next day**.</li>
                                            <li><strong>Enter Leftovers (Physical Count):</strong> In the orange <strong>"Leftover"</strong> column, type the quantity of product left in your restaurant at closing. If leftovers were already counted for this date, they will load automatically.</li>
                                            <li><strong>Check Calculated Qty:</strong> The system automatically calculates how much to order in the <strong>"Order"</strong> column using the formula: <code className="bg-white px-1.5 py-0.5 rounded border font-bold text-blue-700">Tomorrow's PAR − Leftover</code>. If you have enough stock, it will show "Excess".</li>
                                            <li><strong>Make Manual Adjustments (Optional):</strong> If you want to order a different quantity due to a special event, type the desired quantity in the <strong>"Adjustment"</strong> column. The <strong>"Final"</strong> column will use this value.</li>
                                            <li><strong>Save and Sync:</strong> Click <strong>"Generate Order"</strong> to save locally and then <strong>"Send to QuickBooks"</strong> to create the official Estimate.</li>
                                        </ol>
                                    </div>

                                    {/* BUSINESS HOURS / OPERATING DAY */}
                                    <div className="bg-slate-50 border border-slate-200 p-4 rounded-xl">
                                        <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                            ⏰ Operating Business Day (Night Shift Transition)
                                        </h4>
                                        <p className="text-xs text-slate-600">
                                            The system functions according to the company's official operating hours: <strong>the business day begins at 6:00 AM and ends at 5:59 AM of the following day</strong> (the PM shift starts at 5:00 PM).
                                        </p>
                                        <ul className="list-disc pl-5 mt-1.5 text-xs space-y-1 text-slate-500">
                                            <li>If you register leftovers at 11:30 PM on a Sunday or at 1:00 AM on a calendar Monday, the system understands it is operatively still <strong>Sunday</strong> and will route the count correctly.</li>
                                        </ul>
                                    </div>

                                    {/* LIQUIDS ORDER */}
                                    <div className="bg-amber-50/50 border border-amber-100 p-4 rounded-xl">
                                        <h4 className="font-bold text-amber-900 text-sm flex items-center gap-1.5 mb-2">
                                            🧴 How to make the Liquids Order? (Weekly)
                                        </h4>
                                        <ol className="list-decimal pl-5 space-y-1.5 text-amber-900/80">
                                            <li><strong>Switch the Selector Above:</strong> Select the <strong>"🧴 Liquids Order"</strong> button in the header.</li>
                                            <li><strong>Order Day:</strong> Remember this order is requested on <strong>Sundays</strong> for delivery on <strong>Mondays</strong>.</li>
                                            <li><strong>Load and Count:</strong> The table will filter automatically with items from the official QB template. Capture leftovers in the orange column.</li>
                                            <li><strong>Calculate and Send:</strong> Works exactly like the daily order. It calculates <code>PAR - Leftover</code> and when sent to QB generates an Estimate with the prefix <code>[LÍQUIDOS]</code> in the memo for administrative control.</li>
                                        </ol>
                                    </div>

                                    {/* UNIFORMS ORDER */}
                                    <div className="bg-violet-50/50 border border-violet-100 p-4 rounded-xl">
                                        <h4 className="font-bold text-violet-900 text-sm flex items-center gap-1.5 mb-2">
                                            🎽 How to make the Uniforms Order?
                                        </h4>
                                        <ol className="list-decimal pl-5 space-y-1.5 text-violet-900/80">
                                            <li><strong>Switch the Selector Above:</strong> Select the <strong>"🎽 Uniforms Order"</strong> button in the header.</li>
                                            <li><strong>Single Template:</strong> Unlike the daily order (which has a different template per store), the uniforms order uses <strong>a single master template</strong> from QuickBooks that applies to all stores.</li>
                                            <li><strong>Same Mechanics:</strong> Works exactly like other orders. Capture leftovers → system calculates <code className="bg-white px-1.5 py-0.5 rounded border font-bold text-violet-700">PAR − Leftover</code> → Generate Order → Send to QB.</li>
                                            <li><strong>Identification:</strong> When sent to QuickBooks, the Estimate is created with your store's Customer (name, email, address) and the prefix <code>[UNIFORMES]</code> in the memo.</li>
                                            <li><strong>Products:</strong> Includes shirts (Team Members, Shift Leader, Assistant Manager, Store Manager), jackets (red and black), and caps in all available sizes.</li>
                                        </ol>
                                    </div>

                                    {/* WHAT COLUMNS MEAN */}
                                    <div>
                                        <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                            📋 What does each table column mean?
                                        </h4>
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                            <div className="border border-slate-100 p-3 rounded-lg">
                                                <span className="font-bold text-emerald-600 block text-xs uppercase">Tomorrow's PAR</span>
                                                The optimal product quantity the restaurant should have at the start of the next day.
                                            </div>
                                            <div className="border border-cyan-100 p-3 rounded-lg bg-cyan-50/20">
                                                <span className="font-bold text-cyan-800 block text-xs uppercase">🤖 Theoretical Leftover (Cyan)</span>
                                                What should remain today per the system (<code className="bg-white px-1 py-0.5 rounded text-[10px]">Yesterday Leftover + Today Arrival − Toast Sales</code>). Your physical count always rules for the order.
                                            </div>
                                            <div className="border border-slate-100 p-3 rounded-lg bg-orange-50/10">
                                                <span className="font-bold text-orange-600 block text-xs uppercase">Leftover (Orange)</span>
                                                Current physical inventory (what you have left in the restaurant today).
                                            </div>
                                            <div className="border border-slate-100 p-3 rounded-lg bg-blue-50/10">
                                                <span className="font-bold text-blue-600 block text-xs uppercase">Order (Blue)</span>
                                                The system-suggested quantity (<code className="bg-slate-50 px-1 py-0.5 rounded text-[10px]">PAR − Leftover</code>).
                                            </div>
                                            <div className="border border-slate-100 p-3 rounded-lg bg-indigo-50/10">
                                                <span className="font-bold text-indigo-600 block text-xs uppercase">Adjustment (Indigo)</span>
                                                Overrides the automatic calculation for emergencies, special events, or packaging rounding rules.
                                            </div>
                                            <div className="border border-slate-100 p-3 rounded-lg col-span-1 md:col-span-2">
                                                <span className="font-bold text-slate-800 block text-xs uppercase">Final</span>
                                                The actual quantity that will be sent in the final order (uses the Adjustment value if it exists, otherwise uses the Order value).
                                            </div>
                                        </div>
                                    </div>

                                    {/* WEEKLY CONFIG */}
                                    <div>
                                        <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                            ⚙️ Tab: Weekly Config (PAR)
                                        </h4>
                                        <p className="mb-2">Here administrators configure the daily Ideal PAR for each day of the week (Monday to Sunday):</p>
                                        <ul className="list-disc pl-5 space-y-1.5">
                                            <li><strong>Edit Cells:</strong> Click and type directly in the day grid to adjust the daily PAR for any product.</li>
                                            <li><strong>📋 Copy PAR:</strong> If you have a holiday or unusual sales days, you can duplicate bases from one day to another. Select the source day (e.g., Friday), select the target day (e.g., Monday or "All days"), and click <strong>Copy</strong>.</li>
                                            <li><strong>↩️ Undo / Discard:</strong> If you make a mistake and haven't clicked "Save", click this red button to revert the entire grid to its initial state.</li>
                                            <li><strong>Ideal PAR (Reference):</strong> Shows a mathematical suggestion based on the last 4 weeks' history adjusted automatically by leftover percentages.</li>
                                            <li><strong>🎨 Semantical Color Highlights:</strong> When editing values, cells are color-coded to compare your PAR with the Ideal baseline:
                                                <ul className="list-disc pl-5 mt-1 space-y-0.5 text-xs text-slate-500">
                                                    <li><span className="text-indigo-600 font-bold">Blue/Indigo Highlight:</span> Your active PAR is <strong>greater (excess)</strong> than the suggested ideal.</li>
                                                    <li><span className="text-amber-600 font-bold">Orange/Amber Highlight:</span> Your active PAR is <strong>less (deficit)</strong> than the suggested ideal (risk of stockout).</li>
                                                    <li>Future weeks that have not been manually set or cloned will remain clean and white with the ideal value shown as a gray placeholder.</li>
                                                </ul>
                                            </li>
                                        </ul>
                                    </div>

                                    {/* QUICKBOOKS */}
                                    <div className="border-t border-slate-100 pt-4">
                                        <h4 className="font-bold text-slate-800 text-sm flex items-center gap-1.5 mb-2">
                                            💼 QuickBooks Integration (Estimates)
                                        </h4>
                                        <ul className="list-disc pl-5 space-y-1 text-xs text-slate-500">
                                            <li>Sending to QuickBooks automatically creates an Estimate for the respective store.</li>
                                            <li><strong>Class and Location:</strong> The system automatically preconfigures Class and Department/Location to "Warehouse" in QuickBooks to ensure correct accounting flows.</li>
                                            <li><strong>Error Prevention:</strong> If the previous Estimate from the database was deleted in QuickBooks or contains discontinued products, the system will detect it and create a new clean Estimate with your active products.</li>
                                            <li><strong>Smart Sync:</strong> Item prices and templates are synchronized automatically in the background. If you made changes in QuickBooks and need to see them immediately, click <strong>"Sincronizar con QuickBooks"</strong> on the top right.</li>
                                            <li><strong>Rounding Rules:</strong> For specific supplies (like breads or tortillas), the system automatically applies packaging rounding rules (e.g., multiples of 30 or 60) set by administration.</li>
                                        </ul>
                                    </div>
                                </>
                            )}
                        </div>

                        {/* Footer */}
                        <div className="bg-slate-50 px-6 py-4 border-t border-slate-200 flex justify-end">
                            <button
                                onClick={() => setShowInfoModal(false)}
                                className="bg-blue-600 hover:bg-blue-700 text-white font-bold px-5 py-2.5 rounded-xl shadow-sm transition-all"
                            >
                                {language === 'es' ? 'Entendido' : 'Understood'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            <StoreTransferModal
                isOpen={showTransferModal}
                onClose={() => setShowTransferModal(false)}
                defaultStoreId={storeId ? Number(storeId) : null}
                onTransfersUpdated={handleRefreshToastSales}
            />
        </div>
    )
}
