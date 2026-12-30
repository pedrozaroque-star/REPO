/**
 * @module HorariosPage
 * @description Módulo de Planificación y Control de Horarios para Supervisores y Dirección (Shift Scheduling & Store Coverage Matrix).
 * Visualiza y gestiona la cobertura quincenal (14 días) de las 15 sucursales de Tacos Gavilan con semáforo AM/PM,
 * presets rápidos, replicación segura de semana anterior, drag & drop de colaboradores, vista móvil día por día,
 * auditoría/sincronización en vivo con `/planificador` (`PlannerSyncModal`) y sincronización de ausencias con RONOS.
 *
 * @businessRules
 * 1. Día laboral: 06:00 AM a 05:59 AM del siguiente día (`America/Los_Angeles`). Bloque AM = 06:00–17:00, PM = 17:00–05:59.
 * 2. Regla de 4 Horas Mínimas (`240 min`): cada turno debe intersectar al menos 240 min del bloque para cubrirlo.
 * 3. Comodín Finito del Supervisor: puede cubrir un hueco AM/PM por día en una tienda, pero nunca se consume en tiendas vacías (`empty`).
 * 4. Ausencias Oficiales (`Enfermedad`, `Vacaciones`, `Permiso`): nunca cubren bloques operativos (`coversBlock = false`).
 * 5. Trazabilidad Real de Origen (`schedules.source`): solo muestra `"RONOS"` cuando `source === 'ronos'`, `"Plan"` cuando `source === 'planner'`, `"Copia"` cuando `source === 'replicated'`.
 * 6. Replicación Inteligente No Destructiva: excluye supervisores, ausencias e inactivos, y usa `ignoreDuplicates: true` para respetar turnos existentes.
 * 7. Sincronización con Planificador: protege siempre la Semana 2 no publicada y las ausencias oficiales de RONOS.
 * 8. Roles permitidos: Admin y Supervisor (`ProtectedRoute`).
 *
 * @dataFlow
 * - Tablas Supabase: `schedules` (columnas escalares + `source`), `users`, `stores`.
 * - Lógica pura compartida: `lib/horarios-logic.ts`.
 * - Validación y sincronización Planificador: `GET/POST /api/schedule/sync-planner` + `components/horarios/PlannerSyncModal.tsx`.
 * - Sincronización de ausencias RONOS: `POST /api/schedule/sync-ronos` y cron `/api/cron/sync-ronos-absences`.
 *
 * @notes
 * - [2026-12-29] Refactorización modular completa: extraídos `lib/horarios-logic.ts`, `WeekSelector.tsx`,
 *   `ShiftEditModal.tsx`, `ReplicationModal.tsx` y `PlannerSyncModal.tsx`. Corregidos todos los bugs críticos
 *   de sincronización, `store_id` nulo en supervisores, rollback en errores DB, Semana 2, ausencias `Permiso`,
 *   colisión `Mañana` vs `Visita Sup.`, zona horaria LA, dark mode, i18n y diseño nativo SM TEG.
 */

'use client'

import React, { useState, useEffect, Suspense, useRef, useMemo, useCallback } from 'react'
import { useSearchParams } from 'next/navigation'
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import { getSupabaseClient, formatStoreName } from '@/lib/supabase'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Clock,
  Store,
  ShieldCheck,
  ShieldAlert,
  AlertCircle,
  AlertTriangle,
  Activity,
  Edit3,
  Users,
  Check,
  CheckCircle2,
  Palmtree,
  FileText,
  RefreshCw,
  Loader2,
  ArrowLeft,
  Copy,
  X,
  GripVertical,
  Info,
  ClipboardCheck,
} from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import { sortStoresAlphabetically } from '@/lib/store-display'
import { format } from 'date-fns'
import { es, enUS } from 'date-fns/locale'
import {
  type HorariosShiftRecord,
  type ShiftSource,
  addDaysISO,
  calculateDailyStatus,
  formatTime12h,
  getAbsenceType,
  getBusinessTodayISO,
  getMondayISO,
  getRoleLabelKey,
  getRoleSortPriority,
  getShiftDisplayLabel,
  getShiftSourceBadge,
  isDayOffLabel,
  isValidDateISO,
  isoToLocalNoonDate,
  matchPresetByShift,
  normalizeHHMM,
  normalizeLabel,
} from '@/lib/horarios-logic'
import WeekSelector from '@/components/horarios/WeekSelector'
import ShiftEditModal, { type EditingShiftState } from '@/components/horarios/ShiftEditModal'
import ReplicationModal, { type ReplicationCandidate } from '@/components/horarios/ReplicationModal'
import PlannerSyncModal from '@/components/horarios/PlannerSyncModal'
import type { PlannerSyncReport } from '@/lib/sync-planner-to-schedules'

interface StoreRow {
  id: number
  name: string
  external_id?: string | null
  supervisor_id?: number | null
  is_active?: boolean | null
}

interface UserRow {
  id: number
  full_name: string | null
  role: string | null
  store_id: number | null
  is_active?: boolean | null
  toast_guid?: string | null
}

interface ToastMessage {
  type: 'success' | 'error' | 'warning' | 'info'
  text: string
}

const SCHEDULE_SELECT_COLS =
  'id, user_id, store_id, date, shift_label, start_time, end_time, role, source, source_updated_at, created_at, updated_at'
const USER_SELECT_COLS = 'id, full_name, role, store_id, is_active, toast_guid'
const STORE_SELECT_COLS = 'id, name, external_id, supervisor_id, is_active'
const ORDER_STORAGE_KEY = 'teg_schedule_employee_order'
const TOUR_STORAGE_KEY = 'teg_horarios_tour_done'

function getAuthHeaders(): HeadersInit {
  const token = typeof window !== 'undefined' ? localStorage.getItem('teg_token') : null
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

async function parseJsonSafe(res: Response): Promise<any> {
  const ct = res.headers.get('content-type') || ''
  if (!ct.includes('application/json')) return {}
  try {
    return await res.json()
  } catch {
    return {}
  }
}

function formatLATimestamp(iso: string | null | undefined, language: string): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'es-MX', {
      timeZone: 'America/Los_Angeles',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(d)
  } catch {
    return ''
  }
}

function SourceChip({ source, light = false }: { source: ShiftSource; light?: boolean }) {
  const meta = getShiftSourceBadge(source)
  if (!meta) return null
  if (meta.key === 'ronos') {
    return (
      <span
        className={`mt-0.5 inline-flex rounded px-1 py-0 text-[9px] font-bold uppercase tracking-wider ${
          light
            ? 'bg-white/25 text-white'
            : 'bg-white/80 text-slate-700 dark:bg-slate-900/70 dark:text-slate-200'
        }`}
      >
        RONOS
      </span>
    )
  }
  if (meta.key === 'planner') {
    return (
      <span
        className={`mt-0.5 inline-flex rounded px-1 py-0 text-[9px] font-semibold uppercase tracking-wide ${
          light
            ? 'bg-white/20 text-white'
            : 'bg-blue-50/90 text-blue-700 dark:bg-blue-950/70 dark:text-blue-300'
        }`}
      >
        {meta.shortText}
      </span>
    )
  }
  if (meta.key === 'replicated') {
    return (
      <span
        className={`mt-0.5 inline-flex rounded px-1 py-0 text-[9px] font-medium uppercase tracking-wide ${
          light
            ? 'bg-white/20 text-white'
            : 'bg-slate-200/70 text-slate-600 dark:bg-slate-800/80 dark:text-slate-300'
        }`}
      >
        {meta.shortText}
      </span>
    )
  }
  return null
}

function ScheduleManager() {
  const searchParams = useSearchParams()
  const { user: authUser } = useAuth()
  const { t, language } = useLanguage()
  const locale = language === 'en' ? enUS : es

  const canEdit = useMemo(() => {
    const role = (authUser?.role || '').trim().toLowerCase()
    return ['admin', 'administrador', 'supervisor', 'regional_manager'].includes(role)
  }, [authUser?.role])

  // --- ESTADO DE VISTA Y FECHA ---
  const [viewMode, setViewMode] = useState<'dashboard' | 'editor'>('dashboard')
  const [weekStartISO, setWeekStartISO] = useState<string>(() => getMondayISO(getBusinessTodayISO()))
  const weekEndISO = useMemo(() => addDaysISO(weekStartISO, 13), [weekStartISO])
  const weekDaysISO = useMemo(
    () => Array.from({ length: 14 }, (_, i) => addDaysISO(weekStartISO, i)),
    [weekStartISO]
  )
  const todayISO = getBusinessTodayISO()

  // --- DATOS ---
  const [stores, setStores] = useState<StoreRow[]>([])
  const [selectedStoreId, setSelectedStoreId] = useState<string>('')
  const [selectedSupervisorId, setSelectedSupervisorId] = useState<string>('')
  const [allSchedules, setAllSchedules] = useState<HorariosShiftRecord[]>([])
  const [allUsers, setAllUsers] = useState<UserRow[]>([])
  const [localUsers, setLocalUsers] = useState<UserRow[]>([])
  const [localSchedules, setLocalSchedules] = useState<HorariosShiftRecord[]>([])

  // --- ESTADO UI ---
  const [initialLoaded, setInitialLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [toast, setToast] = useState<ToastMessage | null>(null)

  const [editingShift, setEditingShift] = useState<EditingShiftState | null>(null)
  const [savingShift, setSavingShift] = useState(false)

  const [syncingPlanner, setSyncingPlanner] = useState(false)
  const [syncingRonos, setSyncingRonos] = useState(false)
  const [syncReport, setSyncReport] = useState<PlannerSyncReport | null>(null)
  const [syncReportLoading, setSyncReportLoading] = useState(false)
  const [syncReportError, setSyncReportError] = useState<string | null>(null)
  const [showSyncModal, setShowSyncModal] = useState(false)

  // --- ESTADO MÓVIL ---
  const [mobileWeekTab, setMobileWeekTab] = useState<'week1' | 'week2'>('week1')
  const [selectedDayIndex, setSelectedDayIndex] = useState(0)
  const [mobileActiveStoreId, setMobileActiveStoreId] = useState<string>('all')

  // --- REPLICACIÓN ---
  const [showReplicationModal, setShowReplicationModal] = useState(false)
  const [replicationCandidates, setReplicationCandidates] = useState<ReplicationCandidate[]>([])
  const [replicationLoading, setReplicationLoading] = useState(false)
  const dismissedReplicationsRef = useRef<Set<string>>(new Set())

  // --- DRAG & DROP REORDENAMIENTO (localStorage seguro) ---
  const [employeeOrderMap, setEmployeeOrderMap] = useState<Record<string, string[]>>({})
  const [draggingRowUser, setDraggingRowUser] = useState<string | null>(null)
  const orderHydratedRef = useRef(false)

  // --- QUICK COPY (Shift + Click & Drag) ---
  const [isDragging, setIsDragging] = useState(false)
  const [dragSourceShift, setDragSourceShift] = useState<HorariosShiftRecord | null | undefined>(undefined)
  const lastDraggedCellRef = useRef<string>('')
  const deleteDragConfirmedRef = useRef(false)

  // --- TOUR ---
  const [showTour, setShowTour] = useState(false)

  // --- CONTROL DE CONCURRENCIA ---
  const loadSeqRef = useRef(0)
  const syncStatusAbortRef = useRef<AbortController | null>(null)
  const deepLinkAppliedRef = useRef(false)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showToast = useCallback((type: ToastMessage['type'], text: string) => {
    setToast({ type, text })
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToast(null), 5000)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      syncStatusAbortRef.current?.abort()
    }
  }, [])

  // Hydrate orden de empleados y estado de tour en cliente (evita mismatch SSR)
  useEffect(() => {
    try {
      const saved = localStorage.getItem(ORDER_STORAGE_KEY)
      if (saved) setEmployeeOrderMap(JSON.parse(saved))
    } catch {
      // Ignore corrupt localStorage
    } finally {
      orderHydratedRef.current = true
    }
  }, [])

  useEffect(() => {
    if (!orderHydratedRef.current) return
    try {
      localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify(employeeOrderMap))
    } catch {
      // Ignore quota errors
    }
  }, [employeeOrderMap])

  // Tour solo la primera vez y únicamente en pantallas de escritorio (>= md)
  useEffect(() => {
    if (viewMode !== 'editor' || typeof window === 'undefined') return
    if (window.innerWidth < 768) return
    try {
      if (!localStorage.getItem(TOUR_STORAGE_KEY)) {
        setShowTour(true)
      }
    } catch {
      // Ignore storage errors
    }
  }, [viewMode])

  const completeTour = useCallback(() => {
    setShowTour(false)
    try {
      localStorage.setItem(TOUR_STORAGE_KEY, '1')
    } catch {
      // Ignore
    }
  }, [])

  // --- CARGA INICIAL DE TIENDAS ---
  useEffect(() => {
    let active = true
    async function initStores() {
      const supabase = await getSupabaseClient()
      const { data, error } = await supabase
        .from('stores')
        .select(STORE_SELECT_COLS)
        .eq('is_active', true)
      if (!active) return
      if (error) {
        console.error('[horarios] Error cargando tiendas:', error)
        setLoadError(t('schedule.err_load_data'))
        return
      }
      const sorted = sortStoresAlphabetically(data || []) as StoreRow[]
      setStores(sorted)
      if (sorted.length > 0) {
        setSelectedStoreId(prev => prev || String(sorted[0].id))
      }
    }
    initStores()
    return () => {
      active = false
    }
  }, [t])

  // --- DEEP LINKING (una sola vez desde notificaciones) ---
  useEffect(() => {
    if (deepLinkAppliedRef.current || stores.length === 0) return
    const storeParam = searchParams.get('store_id')
    const dateParam = searchParams.get('date')
    if (!storeParam && !dateParam) return

    deepLinkAppliedRef.current = true

    if (dateParam && isValidDateISO(dateParam)) {
      setWeekStartISO(getMondayISO(dateParam))
    }

    if (storeParam) {
      const matched = stores.find(s => String(s.id) === String(storeParam))
      if (matched) {
        setSelectedSupervisorId('')
        setSelectedStoreId(String(matched.id))
        setMobileActiveStoreId(String(matched.id))
        setViewMode('editor')
      }
    }
  }, [searchParams, stores])

  // --- CARGA GLOBAL DE HORARIOS Y USUARIOS (con paginación segura, cero SELECT * y guard anti-carrera) ---
  const loadGlobalData = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const supabase = await getSupabaseClient()
      const allSchedRows: HorariosShiftRecord[] = []
      const PAGE_SIZE = 1000
      const MAX_PAGES = 5
      for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE
        const to = from + PAGE_SIZE - 1
        const { data: sPage, error: sErr } = await supabase
          .from('schedules')
          .select(SCHEDULE_SELECT_COLS)
          .gte('date', weekStartISO)
          .lte('date', weekEndISO)
          .order('date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
        if (sErr) throw new Error(sErr.message)
        if (sPage && sPage.length > 0) allSchedRows.push(...(sPage as HorariosShiftRecord[]))
        if (!sPage || sPage.length < PAGE_SIZE) break
      }

      const { data: uData, error: uErr } = await supabase
        .from('users')
        .select(USER_SELECT_COLS)
        .eq('is_active', true)
        .order('id', { ascending: true })
        .limit(500)
      if (uErr) throw new Error(uErr.message)

      if (seq !== loadSeqRef.current) return
      setAllSchedules(allSchedRows)
      setAllUsers((uData || []) as UserRow[])
      setInitialLoaded(true)
    } catch (e: any) {
      if (seq !== loadSeqRef.current) return
      console.error('[horarios] Error cargando datos:', e)
      setLoadError(t('schedule.err_load_data'))
      // Nunca borramos datos previos silenciosamente
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [weekStartISO, weekEndISO, t])

  useEffect(() => {
    loadGlobalData()
  }, [loadGlobalData])

  // --- VALIDACIÓN EN VIVO DE SINCRONIZACIÓN CON PLANIFICADOR (solo lectura) ---
  const fetchPlannerSyncStatus = useCallback(async () => {
    if (!authUser) return
    syncStatusAbortRef.current?.abort()
    const controller = new AbortController()
    syncStatusAbortRef.current = controller
    setSyncReportLoading(true)
    setSyncReportError(null)
    try {
      const url = `/api/schedule/sync-planner?start_date=${encodeURIComponent(weekStartISO)}&end_date=${encodeURIComponent(weekEndISO)}`
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: getAuthHeaders(),
        signal: controller.signal,
      })
      const data = await parseJsonSafe(res)
      if (controller.signal.aborted) return
      if (res.status === 401 || res.status === 403) {
        setSyncReportError(t('schedule.err_session'))
        return
      }
      if (!res.ok || !data?.success) {
        setSyncReportError(data?.error || t('schedule.err_sync_planner'))
        return
      }
      setSyncReport(data.report as PlannerSyncReport)
    } catch (e: any) {
      if (e?.name === 'AbortError') return
      setSyncReportError(e?.message || t('schedule.err_sync_planner'))
    } finally {
      if (!controller.signal.aborted) setSyncReportLoading(false)
    }
  }, [authUser, weekStartISO, weekEndISO, t])

  useEffect(() => {
    if (!initialLoaded) return
    const timer = setTimeout(() => {
      fetchPlannerSyncStatus()
    }, 150)
    return () => clearTimeout(timer)
  }, [initialLoaded, fetchPlannerSyncStatus])

  // --- TIENDAS OBJETIVO SEGÚN VISTA ---
  const targetStores = useMemo(() => {
    if (selectedSupervisorId) {
      return stores.filter(s => String(s.supervisor_id) === String(selectedSupervisorId))
    }
    return stores.filter(s => String(s.id) === String(selectedStoreId))
  }, [stores, selectedSupervisorId, selectedStoreId])

  const targetStoreIdsSet = useMemo(() => new Set(targetStores.map(s => String(s.id))), [targetStores])

  // --- FILTRADO LOCAL (sin dependencias faltantes, orden correcto Manager → Asistente → Otros) ---
  useEffect(() => {
    if (viewMode !== 'editor') return
    const filteredUsers = allUsers
      .filter(u => {
        if (!u.store_id) return false
        const r = normalizeLabel(u.role)
        if (r === 'admin' || r === 'administrador' || r === 'planificador' || r === 'basecamp') return false
        if (r === 'supervisor' || r === 'regional_manager') return false
        return targetStoreIdsSet.has(String(u.store_id))
      })
      .sort((a, b) => {
        const pa = getRoleSortPriority(a.role)
        const pb = getRoleSortPriority(b.role)
        if (pa !== pb) return pa - pb
        return (a.full_name || '').localeCompare(b.full_name || '', 'es')
      })

    const relevantScheds = allSchedules.filter(
      sc =>
        targetStoreIdsSet.has(String(sc.store_id)) ||
        (selectedSupervisorId && String(sc.user_id) === String(selectedSupervisorId))
    )

    setLocalUsers(filteredUsers)
    setLocalSchedules(relevantScheds)
  }, [viewMode, allUsers, allSchedules, targetStoreIdsSet, selectedSupervisorId])

  // --- REORDENAMIENTO POR TIENDA (incluye empleados nuevos) ---
  const getOrderedStoreUsers = useCallback(
    (storeId: number): UserRow[] => {
      const storeUsers = localUsers.filter(u => Number(u.store_id) === storeId)
      const savedOrder = employeeOrderMap[String(storeId)]
      if (!savedOrder || savedOrder.length === 0) return storeUsers
      return [...storeUsers].sort((a, b) => {
        const ia = savedOrder.indexOf(String(a.id))
        const ib = savedOrder.indexOf(String(b.id))
        if (ia === -1 && ib === -1) return 0
        if (ia === -1) return 1
        if (ib === -1) return -1
        return ia - ib
      })
    },
    [localUsers, employeeOrderMap]
  )

  const handleRowDragStart = (e: React.DragEvent, userId: number) => {
    if (!canEdit) return
    setDraggingRowUser(String(userId))
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', String(userId))
  }

  const handleRowDrop = (e: React.DragEvent, targetUserId: number, storeId: number) => {
    e.preventDefault()
    const draggedId = draggingRowUser
    setDraggingRowUser(null)
    if (!canEdit || !draggedId || draggedId === String(targetUserId)) return

    const currentUsers = getOrderedStoreUsers(storeId)
    const ids = currentUsers.map(u => String(u.id))
    const fromIdx = ids.indexOf(draggedId)
    const toIdx = ids.indexOf(String(targetUserId))
    if (fromIdx === -1 || toIdx === -1) return

    const nextOrder = [...ids]
    nextOrder.splice(fromIdx, 1)
    nextOrder.splice(toIdx, 0, draggedId)
    setEmployeeOrderMap(prev => ({ ...prev, [String(storeId)]: nextOrder }))
  }

  // --- CHECK REPLICATION (memoizado, con manejo de error, solo si canEdit, excluye supervisores/ausencias) ---
  useEffect(() => {
    if (!canEdit || viewMode !== 'editor' || loading || showTour || showReplicationModal) return
    if (targetStores.length === 0) return

    const dismissKey = `${viewMode}:${selectedSupervisorId}:${selectedStoreId}:${weekStartISO}`
    if (dismissedReplicationsRef.current.has(dismissKey)) return

    let cancelled = false
    const prevStart = addDaysISO(weekStartISO, -7)
    const prevEnd = addDaysISO(weekStartISO, -1)
    const curStart = weekStartISO
    const curEnd = addDaysISO(weekStartISO, 6)

    async function runCheck() {
      const supabase = await getSupabaseClient()
      const candidates: ReplicationCandidate[] = []
      for (const st of targetStores) {
        if (cancelled) return
        const [{ count: prevCount, error: prevErr }, { count: curCount, error: curErr }] = await Promise.all([
          supabase
            .from('schedules')
            .select('id', { count: 'exact', head: true })
            .eq('store_id', st.id)
            .neq('role', 'supervisor')
            .not('shift_label', 'in', '(Enfermedad,Vacaciones,Permiso)')
            .gte('date', prevStart)
            .lte('date', prevEnd),
          supabase
            .from('schedules')
            .select('id', { count: 'exact', head: true })
            .eq('store_id', st.id)
            .neq('role', 'supervisor')
            .gte('date', curStart)
            .lte('date', curEnd),
        ])

        if (cancelled || prevErr || curErr) return
        const safePrev = prevCount ?? 0
        const safeCur = curCount ?? 0
        const threshold = safePrev <= 1 ? safePrev : Math.ceil(safePrev * 0.5)
        if (safePrev > 0 && (safeCur === 0 || safeCur < threshold)) {
          candidates.push({
            storeId: String(st.id),
            storeName: st.name,
            existingCount: safeCur,
            prevCount: safePrev,
          })
        }
      }

      if (!cancelled && candidates.length > 0) {
        setReplicationCandidates(candidates)
        setShowReplicationModal(true)
      }
    }

    runCheck()
    return () => {
      cancelled = true
    }
  }, [
    canEdit,
    viewMode,
    loading,
    showTour,
    showReplicationModal,
    selectedSupervisorId,
    selectedStoreId,
    weekStartISO,
    targetStores,
  ])

  const dismissReplication = () => {
    const dismissKey = `${viewMode}:${selectedSupervisorId}:${selectedStoreId}:${weekStartISO}`
    dismissedReplicationsRef.current.add(dismissKey)
    setShowReplicationModal(false)
  }

  // --- REPLICACIÓN SEGURA (solo empleados activos, sin supervisores ni ausencias, ignoreDuplicates: true) ---
  const replicateStoresFromPreviousWeek = async (storeIds: number[]) => {
    if (!canEdit || storeIds.length === 0) return
    setReplicationLoading(true)
    try {
      const supabase = await getSupabaseClient()
      const prevStart = addDaysISO(weekStartISO, -7)
      const prevEnd = addDaysISO(weekStartISO, -1)
      const activeUserIds = new Set(allUsers.filter(u => u.is_active !== false).map(u => Number(u.id)))
      const nowIso = new Date().toISOString()
      const payloads: any[] = []

      for (const sid of storeIds) {
        const { data: prevShifts, error } = await supabase
          .from('schedules')
          .select('user_id, store_id, date, shift_label, start_time, end_time, role')
          .eq('store_id', sid)
          .neq('role', 'supervisor')
          .gte('date', prevStart)
          .lte('date', prevEnd)
        if (error) throw new Error(error.message)

        for (const s of prevShifts || []) {
          if (!activeUserIds.has(Number(s.user_id))) continue
          if (getAbsenceType(s) !== null) continue
          if (isDayOffLabel(s.shift_label)) continue
          const newDate = addDaysISO(String(s.date).slice(0, 10), 7)
          payloads.push({
            user_id: Number(s.user_id),
            store_id: Number(s.store_id),
            date: newDate,
            shift_label: s.shift_label,
            start_time: s.start_time,
            end_time: s.end_time,
            role: s.role || 'asistente',
            source: 'replicated',
            source_updated_at: nowIso,
          })
        }
      }

      if (payloads.length === 0) {
        showToast('info', t('schedule.alert_no_schedules'))
        dismissReplication()
        return
      }

      let insertedTotal = 0
      for (let i = 0; i < payloads.length; i += 150) {
        const batch = payloads.slice(i, i + 150)
        const { data: inserted, error: upsertErr } = await supabase
          .from('schedules')
          .upsert(batch, { onConflict: 'user_id,date', ignoreDuplicates: true })
          .select('id')
        if (upsertErr) throw new Error(upsertErr.message)
        insertedTotal += inserted?.length ?? 0
      }

      dismissReplication()
      await loadGlobalData()
      showToast('success', t('schedule.alert_copy_success', { n: insertedTotal }))
    } catch (e: any) {
      console.error('[horarios] Error replicando semana:', e)
      showToast('error', `${t('schedule.err_replicate')}: ${e?.message || ''}`)
    } finally {
      setReplicationLoading(false)
    }
  }

  // --- SINCRONIZACIÓN CON PLANIFICADOR ---
  const handleSyncFromPlanner = async (specificStoreId?: number) => {
    if (!canEdit || syncingPlanner || syncingRonos) return
    setSyncingPlanner(true)
    try {
      const payload: Record<string, any> = {
        start_date: weekStartISO,
        end_date: weekEndISO,
      }
      if (specificStoreId) {
        payload.store_id = specificStoreId
      } else if (viewMode === 'dashboard') {
        payload.store_id = 'all'
      } else if (selectedSupervisorId) {
        payload.store_ids = targetStores.map(s => s.id)
      } else if (selectedStoreId) {
        payload.store_id = Number(selectedStoreId)
      } else {
        payload.store_id = 'all'
      }

      const res = await fetch('/api/schedule/sync-planner', {
        method: 'POST',
        credentials: 'include',
        headers: getAuthHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(60_000),
      })
      const data = await parseJsonSafe(res)
      if (res.status === 401 || res.status === 403) {
        throw new Error(t('schedule.err_session'))
      }
      if (!res.ok && !data?.partial) {
        throw new Error(data?.error || t('schedule.err_sync_planner'))
      }

      await Promise.all([loadGlobalData(), fetchPlannerSyncStatus()])

      const count = Number(data?.totalSynced ?? data?.result?.syncedShiftsCount ?? 0)
      const preserved = Number(data?.totalPreservedAbsences ?? 0)
      const unlinked: string[] = Array.isArray(data?.unlinkedLeaders) ? data.unlinkedLeaders : []
      const failedCount = Number(data?.failedCount ?? 0)

      const parts: string[] = [
        count > 0
          ? t('schedule.sync_planner_success', { n: count })
          : t('schedule.sync_planner_empty'),
      ]
      if (preserved > 0) parts.push(t('schedule.sync_preserved_absences', { n: preserved }))
      if (failedCount > 0) parts.push(t('schedule.sync_partial_warn', { f: failedCount }))
      if (unlinked.length > 0) parts.push(t('schedule.sync_unlinked_warn', { list: unlinked.join(', ') }))

      showToast(
        failedCount > 0 || unlinked.length > 0 ? 'warning' : count > 0 ? 'success' : 'info',
        parts.join(' · ')
      )
    } catch (e: any) {
      console.error('[horarios] Error sync planner:', e)
      showToast('error', e?.message || t('schedule.err_sync_planner'))
    } finally {
      setSyncingPlanner(false)
    }
  }

  // --- SINCRONIZACIÓN DE AUSENCIAS RONOS ---
  const handleSyncFromRonos = async () => {
    if (!canEdit || syncingRonos || syncingPlanner) return
    setSyncingRonos(true)
    try {
      const targetStoreParam =
        viewMode === 'dashboard' || selectedSupervisorId ? 'all' : selectedStoreId || 'all'

      const res = await fetch('/api/schedule/sync-ronos', {
        method: 'POST',
        credentials: 'include',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          store_id: targetStoreParam,
          start_date: weekStartISO,
          end_date: weekEndISO,
          force_refresh: true,
        }),
        signal: AbortSignal.timeout(95_000),
      })
      const data = await parseJsonSafe(res)
      if (res.status === 401 || res.status === 403) {
        throw new Error(t('schedule.err_session'))
      }
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || t('schedule.err_sync_ronos'))
      }

      await Promise.all([loadGlobalData(), fetchPlannerSyncStatus()])
      const count = Number(data?.totalSynced ?? 0)
      const errCount = Number(data?.errorCount ?? 0)
      if (errCount > 0) {
        showToast(
          'warning',
          `${t('schedule.sync_ronos_success', { n: count })} · ${t('schedule.sync_partial_warn', { f: errCount })}`
        )
      } else if (count > 0) {
        showToast('success', t('schedule.sync_ronos_success', { n: count }))
      } else {
        showToast('info', t('schedule.sync_ronos_empty'))
      }
    } catch (e: any) {
      console.error('[horarios] Error sync RONOS:', e)
      showToast('error', e?.message || t('schedule.err_sync_ronos'))
    } finally {
      setSyncingRonos(false)
    }
  }

  // --- EDICIÓN / GUARDADO DE TURNO CON ROLLBACK ---
  const openEditModal = (
    userObj: UserRow,
    dateStr: string,
    currentShift: HorariosShiftRecord | undefined,
    explicitStoreId?: number | string
  ) => {
    if (!canEdit) return
    const fallbackStore =
      currentShift?.store_id ??
      explicitStoreId ??
      userObj.store_id ??
      targetStores[0]?.id ??
      selectedStoreId
    const matchedPreset = matchPresetByShift(currentShift)

    setEditingShift({
      userId: String(userObj.id),
      userName: userObj.full_name || t('schedule.unnamed'),
      role: userObj.role || 'asistente',
      date: dateStr,
      storeId: fallbackStore ? String(fallbackStore) : '',
      start: normalizeHHMM(currentShift?.start_time),
      end: normalizeHHMM(currentShift?.end_time),
      presetId: currentShift ? (matchedPreset ? matchedPreset.id : 'custom') : 'off',
      source: currentShift?.source,
    })
  }

  const saveShift = async () => {
    if (!editingShift || !canEdit || savingShift) return

    const targetStoreId = Number(editingShift.storeId)
    const targetUserId = Number(editingShift.userId)
    if (!Number.isSafeInteger(targetStoreId) || targetStoreId <= 0) {
      showToast('error', t('schedule.err_missing_store'))
      return
    }
    if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
      showToast('error', t('schedule.err_save_shift'))
      return
    }

    const isAbsence =
      editingShift.presetId === 'enfermedad' ||
      editingShift.presetId === 'vacaciones' ||
      editingShift.presetId === 'permiso'
    const isDelete =
      editingShift.presetId === 'off' || (!isAbsence && (!editingShift.start || !editingShift.end))

    const prevSnapshot = allSchedules
    setSavingShift(true)

    try {
      const supabase = await getSupabaseClient()
      if (isDelete) {
        setAllSchedules(prev =>
          prev.filter(s => !(Number(s.user_id) === targetUserId && s.date === editingShift.date))
        )
        const { error } = await supabase
          .from('schedules')
          .delete()
          .match({ user_id: targetUserId, date: editingShift.date })
        if (error) throw error
        setEditingShift(null)
        showToast('success', t('schedule.deleted_shift'))
        fetchPlannerSyncStatus()
        return
      }

      const normStart = isAbsence ? '00:00' : normalizeHHMM(editingShift.start)
      const normEnd = isAbsence ? '00:00' : normalizeHHMM(editingShift.end)
      if (!isAbsence && (!normStart || !normEnd || normStart === normEnd)) {
        showToast('error', t('schedule.err_same_hours'))
        setSavingShift(false)
        return
      }

      const selectedPreset = matchPresetByShift({
        shift_label:
          editingShift.presetId === 'visita'
            ? 'Visita Sup.'
            : editingShift.presetId === 'enfermedad'
              ? 'Enfermedad'
              : editingShift.presetId === 'vacaciones'
                ? 'Vacaciones'
                : editingShift.presetId === 'permiso'
                  ? 'Permiso'
                  : undefined,
        start_time: normStart,
        end_time: normEnd,
      })

      const label =
        editingShift.presetId === 'visita'
          ? 'Visita Sup.'
          : editingShift.presetId === 'enfermedad'
            ? 'Enfermedad'
            : editingShift.presetId === 'vacaciones'
              ? 'Vacaciones'
              : editingShift.presetId === 'permiso'
                ? 'Permiso'
                : selectedPreset?.label || 'Custom'

      const nowIso = new Date().toISOString()
      const payload = {
        user_id: targetUserId,
        store_id: targetStoreId,
        date: editingShift.date,
        start_time: `${normStart}:00`,
        end_time: `${normEnd}:00`,
        shift_label: label,
        role: editingShift.role || 'asistente',
        source: 'manual' as ShiftSource,
        source_updated_at: nowIso,
      }

      setAllSchedules(prev => {
        const next = prev.filter(
          s => !(Number(s.user_id) === targetUserId && s.date === editingShift.date)
        )
        next.push({ ...payload, created_at: nowIso, updated_at: nowIso })
        return next
      })

      const { error } = await supabase
        .from('schedules')
        .upsert(payload, { onConflict: 'user_id,date' })
      if (error) throw error

      setEditingShift(null)
      showToast('success', t('schedule.saved_shift'))
      fetchPlannerSyncStatus()
    } catch (e: any) {
      console.error('[horarios] Error guardando turno:', e)
      setAllSchedules(prevSnapshot)
      showToast('error', `${t('schedule.err_save_shift')} ${e?.message ? `(${e.message})` : ''}`)
    } finally {
      setSavingShift(false)
    }
  }

  // --- QUICK COPY (Shift + Click & Drag con confirmación si borra y rollback real) ---
  useEffect(() => {
    const endDrag = () => {
      setIsDragging(false)
      setDragSourceShift(undefined)
      lastDraggedCellRef.current = ''
      deleteDragConfirmedRef.current = false
    }
    window.addEventListener('mouseup', endDrag)
    window.addEventListener('blur', endDrag)
    window.addEventListener('pointercancel', endDrag)
    return () => {
      window.removeEventListener('mouseup', endDrag)
      window.removeEventListener('blur', endDrag)
      window.removeEventListener('pointercancel', endDrag)
    }
  }, [])

  const duplicateShiftToCell = async (
    targetUser: UserRow,
    targetDate: string,
    cellStoreId: number,
    sourceShift: HorariosShiftRecord | null | undefined
  ) => {
    if (!canEdit || !Number.isSafeInteger(cellStoreId) || cellStoreId <= 0) return
    const cellKey = `${targetUser.id}_${targetDate}`
    if (lastDraggedCellRef.current === cellKey) return
    lastDraggedCellRef.current = cellKey

    const isDelete = !sourceShift
    if (isDelete && !deleteDragConfirmedRef.current) {
      const ok = window.confirm(t('schedule.confirm_delete_drag'))
      if (!ok) {
        setIsDragging(false)
        setDragSourceShift(undefined)
        return
      }
      deleteDragConfirmedRef.current = true
    }

    const uid = Number(targetUser.id)
    const nowIso = new Date().toISOString()

    // Captura previa para rollback exacto de esa celda
    let previousRow: HorariosShiftRecord | undefined
    setAllSchedules(prev => {
      previousRow = prev.find(s => Number(s.user_id) === uid && s.date === targetDate)
      const filtered = prev.filter(s => !(Number(s.user_id) === uid && s.date === targetDate))
      if (!isDelete && sourceShift) {
        filtered.push({
          user_id: uid,
          store_id: cellStoreId,
          date: targetDate,
          start_time: sourceShift.start_time,
          end_time: sourceShift.end_time,
          shift_label: sourceShift.shift_label,
          role: targetUser.role || 'asistente',
          source: 'manual',
          source_updated_at: nowIso,
          created_at: nowIso,
          updated_at: nowIso,
        })
      }
      return filtered
    })

    try {
      const supabase = await getSupabaseClient()
      if (isDelete) {
        const { error } = await supabase.from('schedules').delete().match({ user_id: uid, date: targetDate })
        if (error) throw error
      } else if (sourceShift) {
        const { error } = await supabase.from('schedules').upsert(
          {
            user_id: uid,
            store_id: cellStoreId,
            date: targetDate,
            start_time: sourceShift.start_time,
            end_time: sourceShift.end_time,
            shift_label: sourceShift.shift_label,
            role: targetUser.role || 'asistente',
            source: 'manual',
            source_updated_at: nowIso,
          },
          { onConflict: 'user_id,date' }
        )
        if (error) throw error
      }
    } catch (e: any) {
      console.error('[horarios] Error en copia rápida:', e)
      setAllSchedules(prev => {
        const filtered = prev.filter(s => !(Number(s.user_id) === uid && s.date === targetDate))
        if (previousRow) filtered.push(previousRow)
        return filtered
      })
      showToast('error', t('schedule.err_save_shift'))
    }
  }

  const handleCellClick = (
    e: React.MouseEvent,
    userObj: UserRow,
    dateStr: string,
    currentShift: HorariosShiftRecord | undefined,
    cellStoreId: number
  ) => {
    if (!canEdit || e.button !== 0) return
    if (e.shiftKey) {
      e.preventDefault()
      setIsDragging(true)
      setDragSourceShift(currentShift || null)
      lastDraggedCellRef.current = `${userObj.id}_${dateStr}`
      return
    }
    openEditModal(userObj, dateStr, currentShift, cellStoreId)
  }

  // --- CÁLCULO MEMOIZADO DE DASHBOARD ---
  const dashboardCards = useMemo(() => {
    const supIds = Array.from(new Set(stores.map(s => s.supervisor_id).filter(Boolean) as number[]))
    return supIds
      .map(supId => {
        const supUser = allUsers.find(u => Number(u.id) === Number(supId))
        const supStores = stores.filter(s => Number(s.supervisor_id) === Number(supId))
        let lastCaptureIso: string | null = null
        let lastCaptureMs = 0

        const storeSummaries = supStores.map(store => {
          const storeShifts = allSchedules.filter(
            sc =>
              Number(sc.store_id) === Number(store.id) &&
              Number(sc.user_id) !== Number(supId) &&
              normalizeLabel(sc.role) !== 'supervisor'
          )
          for (const s of storeShifts) {
            const ts = s.updated_at || s.created_at
            const ms = ts ? Date.parse(ts) : 0
            if (ms > lastCaptureMs) {
              lastCaptureMs = ms
              lastCaptureIso = ts || null
            }
          }
          return { store, shifts: storeShifts }
        })

        // Evaluar cobertura diaria con comodín finito (solo sobre tiendas NO vacías)
        let badStoreCount = 0
        let emptyStoreCount = 0
        let totalOkDays = 0
        let totalEvaluatedDays = 0
        const dailySupAvail: Record<string, { am: boolean; pm: boolean }> = {}

        for (const dayStr of weekDaysISO) {
          dailySupAvail[dayStr] = { am: true, pm: true }
        }

        const perStoreStatus = storeSummaries.map(({ store, shifts }) => {
          const badDates: string[] = []
          const emptyDates: string[] = []

          for (const dayStr of weekDaysISO) {
            const dayShifts = shifts.filter(s => s.date === dayStr)
            const supShift = allSchedules.find(
              s => Number(s.user_id) === Number(supId) && s.date === dayStr
            )
            const avail = dailySupAvail[dayStr]
            const res = calculateDailyStatus(dayShifts, supShift, avail)

            if (res.usedSupAM) avail.am = false
            if (res.usedSupPM) avail.pm = false

            totalEvaluatedDays++
            if (res.status === 'ok' || res.status === 'ok-sup') {
              totalOkDays++
            } else if (res.status === 'bad') {
              badDates.push(dayStr)
            } else {
              emptyDates.push(dayStr)
            }
          }

          if (badDates.length > 0) badStoreCount++
          else if (emptyDates.length > 0) emptyStoreCount++

          return { store, badDates, emptyDates }
        })

        const overallStatus: 'bad' | 'empty' | 'ok' =
          badStoreCount > 0 ? 'bad' : emptyStoreCount > 0 || supStores.length === 0 ? 'empty' : 'ok'

        const coveragePct =
          totalEvaluatedDays > 0 ? Math.round((totalOkDays / totalEvaluatedDays) * 100) : 0

        return {
          supId,
          supName: supUser?.full_name || t('schedule.unnamed'),
          storeCount: supStores.length,
          badStoreCount,
          emptyStoreCount,
          overallStatus,
          coveragePct,
          lastCaptureIso,
          perStoreStatus,
        }
      })
      .sort((a, b) => a.supName.localeCompare(b.supName, 'es'))
  }, [stores, allUsers, allSchedules, weekDaysISO, t])

  // --- MAPA UNIFICADO DE COBERTURA PARA EDITOR (Escritorio y Móvil comparten la MISMA lógica de comodín) ---
  const editorCoverage = useMemo(() => {
    const supUser = selectedSupervisorId
      ? allUsers.find(u => String(u.id) === String(selectedSupervisorId))
      : undefined
    const storeDayMap: Record<string, ReturnType<typeof calculateDailyStatus>> = {}
    const globalDayStatus: Record<string, 'ok' | 'ok-sup' | 'bad' | 'empty'> = {}

    for (const dayStr of weekDaysISO) {
      const avail = { am: true, pm: true }
      const supShift = supUser
        ? localSchedules.find(s => Number(s.user_id) === Number(supUser.id) && s.date === dayStr)
        : undefined

      let hasBad = false
      let hasEmpty = false
      let hasOkSup = false
      let hasOk = false

      for (const st of targetStores) {
        const dayShifts = localSchedules.filter(
          s =>
            Number(s.store_id) === Number(st.id) &&
            s.date === dayStr &&
            (!supUser || Number(s.user_id) !== Number(supUser.id)) &&
            normalizeLabel(s.role) !== 'supervisor'
        )
        const res = calculateDailyStatus(dayShifts, supShift, avail)
        if (res.usedSupAM) avail.am = false
        if (res.usedSupPM) avail.pm = false
        storeDayMap[`${st.id}_${dayStr}`] = res

        if (res.status === 'bad') hasBad = true
        else if (res.status === 'empty') hasEmpty = true
        else if (res.status === 'ok-sup') hasOkSup = true
        else hasOk = true
      }

      if (targetStores.length === 0) globalDayStatus[dayStr] = 'empty'
      else if (hasBad) globalDayStatus[dayStr] = 'bad'
      else if (hasEmpty) globalDayStatus[dayStr] = 'empty'
      else if (hasOkSup) globalDayStatus[dayStr] = 'ok-sup'
      else if (hasOk) globalDayStatus[dayStr] = 'ok'
      else globalDayStatus[dayStr] = 'empty'
    }

    return { supUser, storeDayMap, globalDayStatus }
  }, [selectedSupervisorId, allUsers, localSchedules, targetStores, weekDaysISO])

  // --- BANNER COMPACTO DE VALIDACIÓN PLANIFICADOR ---
  const renderSyncStatusBanner = () => {
    if (!syncReport && !syncReportLoading && !syncReportError) return null
    const diffTotal = (syncReport?.totalMissing ?? 0) + (syncReport?.totalMismatches ?? 0)
    const draftsTotal = syncReport?.totalDraftDays ?? 0
    const conflictsTotal = syncReport?.totalAbsenceConflicts ?? 0
    const unlinkedTotal = syncReport?.totalUnlinkedLeaders ?? 0

    let toneClass =
      'border-emerald-200 bg-emerald-50/80 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200'
    let icon = <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
    if (syncReportError) {
      toneClass =
        'border-red-200 bg-red-50/80 text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200'
      icon = <AlertCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
    } else if (diffTotal > 0) {
      toneClass =
        'border-red-200 bg-red-50/80 text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200'
      icon = <AlertCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
    } else if (draftsTotal > 0 || conflictsTotal > 0 || unlinkedTotal > 0) {
      toneClass =
        'border-amber-200 bg-amber-50/80 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200'
      icon = <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
    }

    return (
      <div
        className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs ${toneClass}`}
      >
        <div className="flex flex-wrap items-center gap-2 font-semibold">
          {icon}
          {syncReportLoading && !syncReport ? (
            <span>{t('schedule.sync_audit_loading')}</span>
          ) : syncReportError ? (
            <span>{syncReportError}</span>
          ) : syncReport ? (
            <>
              <span>
                {diffTotal > 0
                  ? t('schedule.sync_planner_status_diff', { n: diffTotal })
                  : t('schedule.sync_planner_status_ok', {
                      ok: syncReport.syncedStores,
                      total: syncReport.totalStores,
                    })}
              </span>
              {draftsTotal > 0 && (
                <span className="rounded-md bg-white/80 px-1.5 py-0.5 text-[11px] font-bold text-amber-800 dark:bg-slate-900/70 dark:text-amber-300">
                  {t('schedule.sync_planner_status_drafts', { n: draftsTotal })}
                </span>
              )}
              {conflictsTotal > 0 && (
                <span className="rounded-md bg-white/80 px-1.5 py-0.5 text-[11px] font-bold text-rose-700 dark:bg-slate-900/70 dark:text-rose-300">
                  {t('schedule.sync_kpi_conflicts')}: {conflictsTotal}
                </span>
              )}
              {unlinkedTotal > 0 && (
                <span className="rounded-md bg-white/80 px-1.5 py-0.5 text-[11px] font-bold text-slate-700 dark:bg-slate-900/70 dark:text-slate-200">
                  {t('schedule.sync_kpi_unlinked')}: {unlinkedTotal}
                </span>
              )}
            </>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => {
            setShowSyncModal(true)
            fetchPlannerSyncStatus()
          }}
          className="inline-flex items-center gap-1.5 rounded-lg border border-current/25 bg-white px-2.5 py-1 text-[11px] font-bold text-slate-800 transition-colors hover:bg-slate-50 dark:bg-slate-900 dark:text-white dark:hover:bg-slate-800"
        >
          <ClipboardCheck className="h-3.5 w-3.5 text-red-600 dark:text-red-400" />
          {t('schedule.sync_validate_btn')}
        </button>
      </div>
    )
  }

  // --- HELPER: RENDERIZAR CONTENIDO DE CELDA (Escritorio y Móvil consistentes) ---
  const renderShiftBadge = (shift: HorariosShiftRecord | undefined, compact = true) => {
    if (!shift) return null
    const abs = getAbsenceType(shift)
    if (abs === 'sick') {
      return (
        <div
          className={`flex flex-col items-center justify-center rounded-lg border border-rose-300 bg-rose-100 text-rose-800 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-200 ${
            compact ? 'min-h-[46px] px-1.5 py-1' : 'px-3 py-1.5'
          }`}
        >
          <span className="flex items-center gap-1 text-[10px] font-bold leading-tight">
            <AlertCircle className="h-3 w-3 shrink-0" />
            <span className="truncate">{t('schedule.sick')}</span>
          </span>
          <SourceChip source={shift.source} />
        </div>
      )
    }
    if (abs === 'vacation') {
      return (
        <div
          className={`flex flex-col items-center justify-center rounded-lg border border-sky-300 bg-sky-100 text-sky-800 dark:border-sky-800 dark:bg-sky-950/60 dark:text-sky-200 ${
            compact ? 'min-h-[46px] px-1.5 py-1' : 'px-3 py-1.5'
          }`}
        >
          <span className="flex items-center gap-1 text-[10px] font-bold leading-tight">
            <Palmtree className="h-3 w-3 shrink-0" />
            <span className="truncate">{t('schedule.vacation')}</span>
          </span>
          <SourceChip source={shift.source} />
        </div>
      )
    }
    if (abs === 'permission') {
      return (
        <div
          className={`flex flex-col items-center justify-center rounded-lg border border-violet-300 bg-violet-100 text-violet-800 dark:border-violet-800 dark:bg-violet-950/60 dark:text-violet-200 ${
            compact ? 'min-h-[46px] px-1.5 py-1' : 'px-3 py-1.5'
          }`}
        >
          <span className="flex items-center gap-1 text-[10px] font-bold leading-tight">
            <FileText className="h-3 w-3 shrink-0" />
            <span className="truncate">{t('schedule.permission')}</span>
          </span>
          <SourceChip source={shift.source} />
        </div>
      )
    }

    const preset = matchPresetByShift(shift)
    const colorCls =
      preset?.badgeClass ||
      'bg-slate-100 text-slate-800 border border-slate-200 dark:bg-slate-800 dark:text-slate-100 dark:border-slate-700'
    const startText = formatTime12h(shift.start_time)
    const endText = formatTime12h(shift.end_time)

    return (
      <div
        className={`flex flex-col items-center justify-center rounded-lg text-center ${colorCls} ${
          compact ? 'min-h-[46px] px-1 py-1' : 'px-3 py-1.5'
        }`}
      >
        <span className={`${compact ? 'text-[10px]' : 'text-xs'} font-bold leading-tight tabular-nums`}>
          {startText || '—'}
        </span>
        <span className={`${compact ? 'text-[10px]' : 'text-xs'} font-medium leading-tight tabular-nums opacity-85`}>
          {endText || '—'}
        </span>
        <SourceChip source={shift.source} />
      </div>
    )
  }

  const busySync = syncingPlanner || syncingRonos
  const hasAnyRedAlert = dashboardCards.some(c => c.badStoreCount > 0)

  // --- VISTA DASHBOARD ---
  const renderDashboard = () => (
    <div className="space-y-5">
      {/* Cabecera limpia SM TEG */}
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-4 dark:border-slate-800 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-3">
          <div className="shrink-0 rounded-xl border border-red-200 bg-red-50 p-2.5 text-red-600 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-400">
            <Clock className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-white md:text-2xl">
              {t('schedule.title')}
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 md:text-sm">
              {canEdit ? t('schedule.subtitle_edit') : t('schedule.subtitle_view')}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <WeekSelector weekStartISO={weekStartISO} onChangeWeekStart={setWeekStartISO} />
          {canEdit && (
            <>
              <button
                type="button"
                disabled={busySync}
                onClick={() => handleSyncFromPlanner()}
                title={t('schedule.sync_planner_desc')}
                className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {syncingPlanner ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                <span>{syncingPlanner ? t('schedule.syncing_planner') : t('schedule.sync_planner')}</span>
              </button>
              <button
                type="button"
                disabled={busySync}
                onClick={handleSyncFromRonos}
                title={t('schedule.sync_ronos_desc')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                {syncingRonos ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Activity className="h-4 w-4 text-rose-600 dark:text-rose-400" />
                )}
                <span>{syncingRonos ? t('schedule.syncing_ronos') : t('schedule.sync_ronos_absences')}</span>
              </button>
            </>
          )}
          {hasAnyRedAlert && (
            <span className="inline-flex items-center gap-1.5 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
              <span className="h-2 w-2 animate-pulse rounded-full bg-red-500 motion-reduce:animate-none" />
              {t('schedule.alert_red')}
            </span>
          )}
        </div>
      </div>

      {/* Franja en vivo de validación Planificador ↔ Horarios */}
      {renderSyncStatusBanner()}

      {/* Error de carga no silencioso */}
      {loadError && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          <div className="flex items-center gap-2 font-semibold">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            onClick={loadGlobalData}
            className="rounded-lg border border-red-300 bg-white px-3 py-1 text-xs font-bold text-red-700 hover:bg-red-50 dark:border-red-800 dark:bg-slate-900 dark:text-red-300"
          >
            {t('schedule.retry')}
          </button>
        </div>
      )}

      {/* Tarjetas de Supervisores */}
      {dashboardCards.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          {t('schedule.no_supervisors')}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
          {dashboardCards.map(card => {
            const borderAccent =
              card.overallStatus === 'bad'
                ? 'border-l-red-600'
                : card.overallStatus === 'empty'
                  ? 'border-l-amber-500'
                  : 'border-l-emerald-500'
            const pctColor =
              card.overallStatus === 'bad'
                ? 'text-red-600 dark:text-red-400'
                : card.overallStatus === 'empty'
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-emerald-600 dark:text-emerald-400'

            return (
              <button
                key={card.supId}
                type="button"
                onClick={() => {
                  setSelectedSupervisorId(String(card.supId))
                  setMobileActiveStoreId('all')
                  setSelectedDayIndex(0)
                  setMobileWeekTab('week1')
                  setViewMode('editor')
                }}
                className={`group flex flex-col rounded-2xl border border-slate-200 border-l-4 ${borderAccent} bg-white p-5 text-left shadow-2xs transition-colors hover:border-slate-300 hover:bg-slate-50/50 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700 dark:hover:bg-slate-800/50`}
              >
                <div className="flex w-full items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-base font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                      {(card.supName || '?').slice(0, 1).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {t('schedule.supervisor_zone')}
                      </div>
                      <h2 className="truncate text-base font-bold text-slate-900 dark:text-white">
                        {card.supName}
                      </h2>
                    </div>
                  </div>
                  <div className={`shrink-0 text-right tabular-nums ${pctColor}`}>
                    <div className="text-lg font-bold leading-none">{card.coveragePct}%</div>
                    <div className="mt-1 text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
                      {card.storeCount} {t('schedule.assigned_stores').toLowerCase()}
                    </div>
                  </div>
                </div>

                {/* Alertas claras (sin else-if que oculte tiendas pendientes) */}
                <div className="mt-4 w-full space-y-1.5">
                  {card.badStoreCount > 0 && (
                    <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs font-semibold text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">
                        {card.perStoreStatus
                          .filter(s => s.badDates.length > 0)
                          .map(s => formatStoreName(s.store.name))
                          .join(', ')}{' '}
                        — {t('schedule.alert_missing_coverage')}
                      </span>
                    </div>
                  )}
                  {card.emptyStoreCount > 0 && (
                    <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-semibold text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {card.emptyStoreCount}{' '}
                        {card.emptyStoreCount === 1
                          ? t('schedule.pending_store_singular')
                          : t('schedule.alert_missing_shifts')}
                      </span>
                    </div>
                  )}
                  {card.badStoreCount === 0 && card.emptyStoreCount === 0 && card.storeCount > 0 && (
                    <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300">
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                      <span>{t('schedule.alert_covered')}</span>
                    </div>
                  )}
                </div>

                <div className="mt-4 flex w-full items-center justify-between border-t border-slate-100 pt-2.5 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  <span>{t('schedule.last_capture')}</span>
                  <span className="font-semibold tabular-nums">
                    {card.lastCaptureIso ? formatLATimestamp(card.lastCaptureIso, language) : '—'}
                  </span>
                </div>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )

  // --- VISTA EDITOR (Matriz de Escritorio + Vista Táctil Móvil) ---
  const renderEditor = () => {
    const mobileDays = mobileWeekTab === 'week1' ? weekDaysISO.slice(0, 7) : weekDaysISO.slice(7, 14)
    const currentMobileDayISO = mobileDays[selectedDayIndex] || mobileDays[0] || weekStartISO
    const visibleMobileStores =
      mobileActiveStoreId === 'all'
        ? targetStores
        : targetStores.filter(s => String(s.id) === String(mobileActiveStoreId))
    const supUser = editorCoverage.supUser
    const supMobileShift = supUser
      ? localSchedules.find(s => Number(s.user_id) === Number(supUser.id) && s.date === currentMobileDayISO)
      : undefined
    const activeMobileStore = visibleMobileStores[0] || targetStores[0]
    const activeMobileCoverage = activeMobileStore
      ? editorCoverage.storeDayMap[`${activeMobileStore.id}_${currentMobileDayISO}`]
      : undefined

    const fmtDayShort = (iso: string) =>
      format(isoToLocalNoonDate(iso), 'EEE', { locale }).slice(0, 3).replace(/\.$/, '').toUpperCase()
    const fmtRange = (a: string, b: string) => {
      const da = isoToLocalNoonDate(a)
      const db = isoToLocalNoonDate(b)
      return language === 'en'
        ? `${format(da, 'MMM d', { locale })} – ${format(db, 'MMM d', { locale })}`
        : `${format(da, 'd MMM', { locale })} – ${format(db, 'd MMM', { locale })}`
    }

    return (
      <div className="space-y-4">
        {/* Cabecera Editor limpia SM TEG */}
        <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <button
                type="button"
                aria-label={t('schedule.back_to_dashboard')}
                onClick={() => {
                  setViewMode('dashboard')
                  setSelectedSupervisorId('')
                  setMobileActiveStoreId('all')
                  setSelectedDayIndex(0)
                }}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-300 bg-white text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <ArrowLeft className="h-5 w-5" />
              </button>
              <div className="min-w-0">
                <h1 className="truncate text-lg font-bold text-slate-900 dark:text-white md:text-xl">
                  {supUser ? supUser.full_name : t('schedule.organizer')}
                </h1>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {targetStores.map(s => formatStoreName(s.name)).join(' · ') || t('schedule.no_stores')}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <WeekSelector weekStartISO={weekStartISO} onChangeWeekStart={setWeekStartISO} />
              {canEdit && (
                <>
                  <button
                    type="button"
                    disabled={busySync}
                    onClick={() => handleSyncFromPlanner()}
                    title={t('schedule.sync_planner_desc')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {syncingPlanner ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <RefreshCw className="h-4 w-4" />
                    )}
                    <span className="hidden sm:inline">
                      {syncingPlanner ? t('schedule.syncing_planner') : t('schedule.sync_planner')}
                    </span>
                    <span className="sm:hidden">{t('schedule.sync_short')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busySync}
                    onClick={handleSyncFromRonos}
                    title={t('schedule.sync_ronos_desc')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    {syncingRonos ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Activity className="h-4 w-4 text-rose-600 dark:text-rose-400" />
                    )}
                    <span className="hidden sm:inline">
                      {syncingRonos ? t('schedule.syncing_ronos') : t('schedule.sync_ronos_absences')}
                    </span>
                    <span className="sm:hidden">RONOS</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Leyenda completa de escritorio */}
          <div className="hidden flex-wrap items-center gap-3 border-t border-slate-100 pt-2.5 text-[11px] font-semibold text-slate-600 dark:border-slate-800 dark:text-slate-300 md:flex">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
              {t('schedule.covered')}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-indigo-500" />
              {t('schedule.legend_covered_sup')}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-red-500" />
              {t('schedule.missing')}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-amber-400" />
              {t('schedule.pending')}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-rose-400" />
              {t('schedule.legend_absences')} (RONOS)
            </span>
            <span className="ml-auto inline-flex items-center gap-1 text-slate-400">
              <Info className="h-3.5 w-3.5" />
              {t('schedule.tour_tip_body')}
            </span>
          </div>
        </div>

        {/* Franja de validación en vivo */}
        {renderSyncStatusBanner()}

        {/* Tour compacto no bloqueante (solo desktop, persistente en localStorage) */}
        {showTour && (
          <div className="hidden items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white p-4 shadow-2xs dark:border-slate-700 dark:bg-slate-900 md:flex">
            <div className="grid flex-1 grid-cols-4 gap-3 text-xs">
              <div>
                <div className="font-bold text-emerald-700 dark:text-emerald-400">{t('schedule.tour_ok_title')}</div>
                <div className="text-slate-500 dark:text-slate-400">{t('schedule.tour_ok_desc')}</div>
              </div>
              <div>
                <div className="font-bold text-indigo-700 dark:text-indigo-400">{t('schedule.tour_sup_title')}</div>
                <div className="text-slate-500 dark:text-slate-400">{t('schedule.tour_sup_desc')}</div>
              </div>
              <div>
                <div className="font-bold text-red-700 dark:text-red-400">{t('schedule.tour_bad_title')}</div>
                <div className="text-slate-500 dark:text-slate-400">{t('schedule.tour_bad_desc')}</div>
              </div>
              <div>
                <div className="font-bold text-amber-700 dark:text-amber-400">{t('schedule.tour_empty_title')}</div>
                <div className="text-slate-500 dark:text-slate-400">{t('schedule.tour_empty_desc')}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={completeTour}
              className="shrink-0 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700"
            >
              {t('schedule.tour_got_it')}
            </button>
          </div>
        )}

        {/* --- VISTA MÓVIL TÁCTIL (Día por Día) --- */}
        <div className="block space-y-4 lg:hidden">
          {/* Selector de Semana 1 / Semana 2 */}
          <div className="grid grid-cols-2 gap-2 rounded-xl border border-slate-200 bg-white p-1 dark:border-slate-800 dark:bg-slate-900">
            <button
              type="button"
              onClick={() => {
                setMobileWeekTab('week1')
                setSelectedDayIndex(0)
              }}
              className={`rounded-lg px-2 py-2 text-center transition-colors ${
                mobileWeekTab === 'week1'
                  ? 'bg-red-600 text-white'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              <div className="text-xs font-bold">{t('schedule.week_1')}</div>
              <div className="text-[10px] opacity-85">{fmtRange(weekDaysISO[0], weekDaysISO[6])}</div>
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileWeekTab('week2')
                setSelectedDayIndex(0)
              }}
              className={`rounded-lg px-2 py-2 text-center transition-colors ${
                mobileWeekTab === 'week2'
                  ? 'bg-red-600 text-white'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              <div className="text-xs font-bold">{t('schedule.week_2')}</div>
              <div className="text-[10px] opacity-85">{fmtRange(weekDaysISO[7], weekDaysISO[13])}</div>
            </button>
          </div>

          {/* Chips de tiendas */}
          {targetStores.length > 1 && (
            <div className="flex gap-1.5 overflow-x-auto pb-1">
              <button
                type="button"
                onClick={() => setMobileActiveStoreId('all')}
                className={`shrink-0 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${
                  mobileActiveStoreId === 'all'
                    ? 'border-red-600 bg-red-600 text-white'
                    : 'border-slate-300 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
                }`}
              >
                {t('schedule.all_stores')} ({targetStores.length})
              </button>
              {targetStores.map(st => {
                const stStatus = editorCoverage.storeDayMap[`${st.id}_${currentMobileDayISO}`]
                const dotCls =
                  stStatus?.status === 'ok'
                    ? 'bg-emerald-500'
                    : stStatus?.status === 'ok-sup'
                      ? 'bg-indigo-500'
                      : stStatus?.status === 'bad'
                        ? 'bg-red-500'
                        : 'bg-amber-400'
                const active = String(mobileActiveStoreId) === String(st.id)
                return (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => setMobileActiveStoreId(String(st.id))}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${
                      active
                        ? 'border-red-600 bg-red-600 text-white'
                        : 'border-slate-300 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
                    }`}
                  >
                    <span className={`h-2 w-2 rounded-full ${active ? 'bg-white' : dotCls}`} />
                    {formatStoreName(st.name)}
                  </button>
                )
              })}
            </div>
          )}

          {/* Carrusel 7 días (usa EXACTAMENTE el mismo editorCoverage con comodín finito) */}
          <div className="grid grid-cols-7 gap-1">
            {mobileDays.map((iso, idx) => {
              const selected = idx === selectedDayIndex
              const cov =
                mobileActiveStoreId === 'all'
                  ? editorCoverage.globalDayStatus[iso]
                  : editorCoverage.storeDayMap[`${mobileActiveStoreId}_${iso}`]?.status || 'empty'
              const dotCls =
                cov === 'ok'
                  ? 'bg-emerald-500'
                  : cov === 'ok-sup'
                    ? 'bg-indigo-500'
                    : cov === 'bad'
                      ? 'bg-red-500'
                      : 'bg-amber-400'
              const isToday = iso === todayISO
              return (
                <button
                  key={iso}
                  type="button"
                  onClick={() => setSelectedDayIndex(idx)}
                  className={`flex flex-col items-center rounded-xl border py-2 transition-colors ${
                    selected
                      ? 'border-red-600 bg-red-600 text-white'
                      : isToday
                        ? 'border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200'
                        : 'border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200'
                  }`}
                >
                  <span className="text-[10px] font-semibold">{fmtDayShort(iso)}</span>
                  <span className="text-sm font-bold tabular-nums">{Number(iso.slice(8, 10))}</span>
                  <span className={`mt-1 h-1.5 w-1.5 rounded-full ${selected ? 'bg-white' : dotCls}`} />
                </button>
              )
            })}
          </div>

          {/* Resumen de cobertura del día + Copiar semana anterior (usa activeMobileStore!) */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-bold capitalize text-slate-900 dark:text-white">
                  {format(
                    isoToLocalNoonDate(currentMobileDayISO),
                    language === 'en' ? 'EEEE, MMMM d' : 'EEEE, d MMMM',
                    { locale }
                  )}
                </div>
                {activeMobileStore && (
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {formatStoreName(activeMobileStore.name)}
                  </div>
                )}
              </div>
              {canEdit && targetStores.length === 1 && (
                <button
                  type="button"
                  disabled={replicationLoading}
                  onClick={() => replicateStoresFromPreviousWeek([targetStores[0].id])}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  <Copy className="h-3.5 w-3.5" />
                  {t('schedule.quick_copy')}
                </button>
              )}
            </div>

            {activeMobileCoverage && (
              <div className="grid grid-cols-2 gap-2">
                <div
                  className={`rounded-xl border p-2.5 text-xs font-bold ${
                    activeMobileCoverage.status === 'empty'
                      ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300'
                      : activeMobileCoverage.missingAM
                        ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300'
                        : 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300'
                  }`}
                >
                  <div>{t('schedule.am_block')}</div>
                  <div className="mt-0.5 text-[11px]">
                    {activeMobileCoverage.status === 'empty'
                      ? t('schedule.pending')
                      : activeMobileCoverage.missingAM
                        ? t('schedule.missing_am')
                        : activeMobileCoverage.usedSupAM
                          ? t('schedule.covered_by_sup_short')
                          : t('schedule.covered')}
                  </div>
                </div>
                <div
                  className={`rounded-xl border p-2.5 text-xs font-bold ${
                    activeMobileCoverage.status === 'empty'
                      ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300'
                      : activeMobileCoverage.missingPM
                        ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300'
                        : 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300'
                  }`}
                >
                  <div>{t('schedule.pm_block')}</div>
                  <div className="mt-0.5 text-[11px]">
                    {activeMobileCoverage.status === 'empty'
                      ? t('schedule.pending')
                      : activeMobileCoverage.missingPM
                        ? t('schedule.missing_pm')
                        : activeMobileCoverage.usedSupPM
                          ? t('schedule.covered_by_sup_short')
                          : t('schedule.covered')}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Tarjeta móvil del Supervisor */}
          {supUser && (
            <button
              type="button"
              disabled={!canEdit}
              onClick={() =>
                openEditModal(
                  supUser,
                  currentMobileDayISO,
                  supMobileShift,
                  activeMobileStore?.id || targetStores[0]?.id
                )
              }
              className="flex w-full items-center justify-between gap-3 rounded-2xl border border-indigo-200 bg-indigo-50/60 p-4 text-left transition-colors hover:bg-indigo-50 disabled:cursor-default dark:border-indigo-900/60 dark:bg-indigo-950/30"
            >
              <div className="min-w-0">
                <div className="text-[10px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                  {t('schedule.supervisor_shift_for_day')}
                </div>
                <div className="truncate text-sm font-bold text-slate-900 dark:text-white">
                  {supUser.full_name}
                </div>
              </div>
              <div className="shrink-0">
                {supMobileShift ? (
                  renderShiftBadge(supMobileShift, false)
                ) : (
                  <span className="rounded-lg border border-indigo-200 bg-white px-3 py-1.5 text-xs font-semibold text-indigo-700 dark:border-indigo-800 dark:bg-slate-900 dark:text-indigo-300">
                    {canEdit ? t('schedule.add_shift') : t('schedule.off')}
                  </span>
                )}
              </div>
            </button>
          )}

          {/* Lista móvil de colaboradores por tienda */}
          {visibleMobileStores.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
              {t('schedule.no_stores')}
            </div>
          ) : (
            visibleMobileStores.map(st => {
              const storeUsers = getOrderedStoreUsers(st.id)
              const stStatus = editorCoverage.storeDayMap[`${st.id}_${currentMobileDayISO}`]
              const badgeCls =
                stStatus?.status === 'ok'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300'
                  : stStatus?.status === 'ok-sup'
                    ? 'border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/50 dark:text-indigo-300'
                    : stStatus?.status === 'bad'
                      ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300'
                      : 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-300'

              return (
                <div key={st.id} className="space-y-2">
                  <div className="flex items-center justify-between px-1">
                    <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-900 dark:text-white">
                      <Store className="h-4 w-4 text-red-600 dark:text-red-400" />
                      {formatStoreName(st.name)}
                    </h3>
                    {stStatus && (
                      <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${badgeCls}`}>
                        {t(stStatus.labelKey)}
                      </span>
                    )}
                  </div>

                  {storeUsers.length === 0 ? (
                    <div className="rounded-xl border border-slate-200 bg-white p-4 text-center text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                      {t('schedule.no_store_selected')}
                    </div>
                  ) : (
                    storeUsers.map(u => {
                      const shift = localSchedules.find(
                        s => Number(s.user_id) === Number(u.id) && s.date === currentMobileDayISO
                      )
                      return (
                        <button
                          key={`${st.id}-${u.id}`}
                          type="button"
                          disabled={!canEdit}
                          onClick={() => openEditModal(u, currentMobileDayISO, shift, st.id)}
                          className={`flex w-full items-center justify-between gap-3 rounded-xl border border-slate-200 p-3.5 text-left transition-colors dark:border-slate-800 ${
                            shift
                              ? 'bg-white dark:bg-slate-900'
                              : 'bg-slate-50/70 dark:bg-slate-800/40'
                          } ${canEdit ? 'hover:border-slate-300 dark:hover:border-slate-700' : 'cursor-default'}`}
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-100 text-sm font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                              {(u.full_name || '?').slice(0, 1).toUpperCase()}
                            </div>
                            <div className="min-w-0">
                              <div className="truncate text-sm font-bold text-slate-900 dark:text-white">
                                {u.full_name || t('schedule.unnamed')}
                              </div>
                              <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                                {t(getRoleLabelKey(u.role))}
                                {shift ? ` · ${getShiftDisplayLabel(shift.shift_label, t)}` : ''}
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            {shift ? (
                              renderShiftBadge(shift, false)
                            ) : (
                              <span className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
                                {t('schedule.off')}
                              </span>
                            )}
                            {canEdit && <Edit3 className="h-3.5 w-3.5 text-slate-400" />}
                          </div>
                        </button>
                      )
                    })
                  )}
                </div>
              )
            })
          )}
        </div>

        {/* --- VISTA ESCRITORIO: MATRIZ QUINCENAL 14 DÍAS --- */}
        <div className="hidden overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-2xs dark:border-slate-800 dark:bg-slate-900 lg:block">
          <table className="w-full min-w-[1160px] border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-800/80">
                <th className="sticky left-0 z-20 w-[230px] border-r border-slate-200 bg-slate-50 px-4 py-3 text-left text-xs font-bold uppercase tracking-wider text-slate-600 dark:border-slate-800 dark:bg-slate-800 dark:text-slate-300">
                  {t('schedule.collab')}
                </th>
                {weekDaysISO.map((iso, idx) => {
                  const isToday = iso === todayISO
                  const isWeekDivider = idx === 7
                  const gStatus = editorCoverage.globalDayStatus[iso] || 'empty'
                  const pillCls =
                    gStatus === 'ok'
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                      : gStatus === 'ok-sup'
                        ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                        : gStatus === 'bad'
                          ? 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300'
                          : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                  return (
                    <th
                      key={iso}
                      className={`px-1 py-2 text-center ${
                        isWeekDivider ? 'border-l-2 border-l-slate-300 dark:border-l-slate-600' : ''
                      } ${isToday ? 'bg-red-50/70 dark:bg-red-950/20' : ''}`}
                    >
                      <div className="text-[10px] font-bold text-slate-500 dark:text-slate-400">
                        {fmtDayShort(iso)}
                      </div>
                      <div
                        className={`text-sm font-bold tabular-nums ${
                          isToday ? 'text-red-600 dark:text-red-400' : 'text-slate-900 dark:text-white'
                        }`}
                      >
                        {Number(iso.slice(8, 10))}
                      </div>
                      <span className={`mt-1 inline-block rounded px-1 py-0.5 text-[9px] font-bold ${pillCls}`}>
                        {gStatus === 'ok'
                          ? 'OK'
                          : gStatus === 'ok-sup'
                            ? 'SUP'
                            : gStatus === 'bad'
                              ? '!'
                              : '·'}
                      </span>
                    </th>
                  )
                })}
              </tr>

              {/* Fila del Supervisor */}
              {supUser && (
                <tr className="group border-b-2 border-slate-200 bg-indigo-50/40 dark:border-slate-700 dark:bg-indigo-950/20">
                  <td className="sticky left-0 z-20 border-r border-slate-200 bg-indigo-50 px-4 py-2.5 dark:border-slate-700 dark:bg-slate-900">
                    <div className="flex items-center gap-2.5">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-xs font-bold text-white">
                        {(supUser.full_name || '?').slice(0, 1).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-xs font-bold text-slate-900 dark:text-white">
                          {supUser.full_name || t('schedule.unnamed')}
                        </div>
                        <div className="text-[10px] font-semibold uppercase text-indigo-700 dark:text-indigo-300">
                          {t('schedule.role_supervisor')}
                        </div>
                      </div>
                    </div>
                  </td>
                  {weekDaysISO.map((iso, idx) => {
                    const shift = localSchedules.find(
                      s => Number(s.user_id) === Number(supUser.id) && s.date === iso
                    )
                    const fallbackStoreId = Number(targetStores[0]?.id || selectedStoreId)
                    return (
                      <td
                        key={iso}
                        onClick={e => handleCellClick(e, supUser, iso, shift, fallbackStoreId)}
                        onMouseEnter={() => {
                          if (isDragging) duplicateShiftToCell(supUser, iso, fallbackStoreId, dragSourceShift)
                        }}
                        className={`p-1 align-middle transition-colors ${
                          idx === 7 ? 'border-l-2 border-l-slate-300 dark:border-l-slate-600' : ''
                        } ${
                          canEdit
                            ? 'cursor-pointer hover:bg-indigo-100/60 dark:hover:bg-indigo-900/30'
                            : 'cursor-default'
                        }`}
                      >
                        {shift ? (
                          renderShiftBadge(shift, true)
                        ) : (
                          <div className="flex h-[46px] items-center justify-center rounded-lg border border-dashed border-slate-300/70 text-[10px] text-slate-400 dark:border-slate-700">
                            —
                          </div>
                        )}
                      </td>
                    )
                  })}
                </tr>
              )}
            </thead>

            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {targetStores.map(st => {
                const storeUsers = getOrderedStoreUsers(st.id)
                return (
                  <React.Fragment key={st.id}>
                    {/* Fila de encabezado de tienda */}
                    <tr className="bg-slate-100/80 dark:bg-slate-800/60">
                      <td className="sticky left-0 z-10 border-r border-slate-200 bg-slate-100 px-4 py-2 text-xs font-bold text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 truncate">
                            <Store className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" />
                            {formatStoreName(st.name)}
                          </span>
                          {canEdit && (
                            <button
                              type="button"
                              disabled={replicationLoading}
                              onClick={() => replicateStoresFromPreviousWeek([st.id])}
                              title={t('schedule.copy_week')}
                              className="rounded p-1 text-slate-500 hover:bg-white hover:text-red-600 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-red-400"
                            >
                              <Copy className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                      {weekDaysISO.map((iso, idx) => {
                        const cov = editorCoverage.storeDayMap[`${st.id}_${iso}`]
                        const badgeCls =
                          cov?.status === 'ok'
                            ? 'bg-emerald-100 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800'
                            : cov?.status === 'ok-sup'
                              ? 'bg-indigo-100 text-indigo-700 border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800'
                              : cov?.status === 'bad'
                                ? 'bg-red-100 text-red-700 border-red-200 animate-pulse motion-reduce:animate-none dark:bg-red-950/60 dark:text-red-300 dark:border-red-800'
                                : 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
                        return (
                          <td
                            key={iso}
                            className={`px-1 py-1.5 text-center ${
                              idx === 7 ? 'border-l-2 border-l-slate-300 dark:border-l-slate-600' : ''
                            }`}
                          >
                            {cov && (
                              <span
                                className={`inline-block rounded border px-1 py-0.5 text-[9px] font-bold leading-none ${badgeCls}`}
                              >
                                {cov.status === 'ok'
                                  ? 'OK'
                                  : cov.status === 'ok-sup'
                                    ? 'SUP'
                                    : cov.status === 'bad'
                                      ? t(cov.labelKey)
                                      : '—'}
                              </span>
                            )}
                          </td>
                        )
                      })}
                    </tr>

                    {/* Filas de colaboradores de la tienda */}
                    {storeUsers.length === 0 ? (
                      <tr>
                        <td
                          colSpan={15}
                          className="px-4 py-4 text-center text-xs text-slate-500 dark:text-slate-400"
                        >
                          {t('schedule.no_store_selected')}
                        </td>
                      </tr>
                    ) : (
                      storeUsers.map(u => {
                        const isDraggingThis = draggingRowUser === String(u.id)
                        return (
                          <tr
                            key={`${st.id}-${u.id}`}
                            draggable={canEdit}
                            onDragStart={e => handleRowDragStart(e, u.id)}
                            onDragOver={e => canEdit && e.preventDefault()}
                            onDrop={e => handleRowDrop(e, u.id, st.id)}
                            onDragEnd={() => setDraggingRowUser(null)}
                            className={`transition-opacity ${
                              isDraggingThis ? 'bg-slate-100 opacity-40 dark:bg-slate-800' : ''
                            }`}
                          >
                            <td className="sticky left-0 z-10 border-r border-slate-200 bg-white px-3 py-2 dark:border-slate-800 dark:bg-slate-900">
                              <div className="flex items-center gap-2">
                                {canEdit && (
                                  <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-slate-300 dark:text-slate-600" />
                                )}
                                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-xs font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                                  {(u.full_name || '?').slice(0, 1).toUpperCase()}
                                </div>
                                <div className="min-w-0">
                                  <div className="truncate text-xs font-bold text-slate-900 dark:text-white">
                                    {u.full_name || t('schedule.unnamed')}
                                  </div>
                                  <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400">
                                    {t(getRoleLabelKey(u.role))}
                                  </div>
                                </div>
                              </div>
                            </td>

                            {weekDaysISO.map((iso, idx) => {
                              const shift = localSchedules.find(
                                s => Number(s.user_id) === Number(u.id) && s.date === iso
                              )
                              const dayCov = editorCoverage.storeDayMap[`${st.id}_${iso}`]
                              const isBadEmpty = !shift && dayCov?.status === 'bad'
                              return (
                                <td
                                  key={iso}
                                  onClick={e => handleCellClick(e, u, iso, shift, st.id)}
                                  onMouseEnter={() => {
                                    if (isDragging) duplicateShiftToCell(u, iso, st.id, dragSourceShift)
                                  }}
                                  className={`p-1 align-middle transition-colors ${
                                    idx === 7 ? 'border-l-2 border-l-slate-300 dark:border-l-slate-600' : ''
                                  } ${
                                    canEdit
                                      ? 'cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800/70'
                                      : 'cursor-default'
                                  }`}
                                >
                                  {shift ? (
                                    renderShiftBadge(shift, true)
                                  ) : (
                                    <div
                                      className={`flex h-[46px] items-center justify-center rounded-lg border border-dashed text-[10px] ${
                                        isBadEmpty
                                          ? 'border-red-300 bg-red-50/60 text-red-400 dark:border-red-800 dark:bg-red-950/30 dark:text-red-400'
                                          : 'border-slate-200 bg-slate-50/40 text-slate-300 dark:border-slate-800 dark:bg-slate-800/20 dark:text-slate-600'
                                      }`}
                                    >
                                      {isBadEmpty ? '!' : '—'}
                                    </div>
                                  )}
                                </td>
                              )
                            })}
                          </tr>
                        )
                      })
                    )}
                  </React.Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    )
  }

  return (
    <div className="relative min-h-[calc(100dvh-64px)] bg-slate-50 p-4 dark:bg-slate-950 md:p-6">
      {/* Toast flotante nativo (reemplaza alert() bloqueante) */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: -16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -16 }}
            className={`fixed right-4 top-20 z-[130] flex max-w-md items-start gap-2.5 rounded-xl border px-4 py-3 text-sm font-semibold shadow-lg ${
              toast.type === 'success'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200'
                : toast.type === 'error'
                  ? 'border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200'
                  : toast.type === 'warning'
                    ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200'
                    : 'border-slate-200 bg-white text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
            }`}
          >
            {toast.type === 'success' ? (
              <Check className="mt-0.5 h-4 w-4 shrink-0" />
            ) : toast.type === 'error' ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            <span className="flex-1 text-xs leading-relaxed">{toast.text}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label={t('schedule.close')}
              className="shrink-0 opacity-70 hover:opacity-100"
            >
              <X className="h-4 w-4" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Carga inicial vs recarga con overlay (siempre SurpriseLoader oficial) */}
      {!initialLoaded && loading ? (
        <SurpriseLoader size="lg" message={t('schedule.syncing')} />
      ) : (
        <div className="relative">
          {loading && <SurpriseLoader overlay message={t('schedule.syncing')} />}
          {viewMode === 'dashboard' ? renderDashboard() : renderEditor()}
        </div>
      )}

      {/* Modales */}
      <ShiftEditModal
        editingShift={editingShift}
        saving={savingShift}
        onChange={setEditingShift}
        onClose={() => setEditingShift(null)}
        onSave={saveShift}
      />

      <ReplicationModal
        isOpen={showReplicationModal}
        loading={replicationLoading}
        weekStartISO={weekStartISO}
        candidates={replicationCandidates}
        onDismiss={dismissReplication}
        onConfirm={() => replicateStoresFromPreviousWeek(replicationCandidates.map(c => Number(c.storeId)))}
      />

      <PlannerSyncModal
        isOpen={showSyncModal}
        onClose={() => setShowSyncModal(false)}
        report={syncReport}
        loading={syncReportLoading}
        error={syncReportError}
        syncing={syncingPlanner}
        canEdit={canEdit}
        onRefresh={fetchPlannerSyncStatus}
        onSyncStore={sid => handleSyncFromPlanner(sid)}
        onSyncAll={() => handleSyncFromPlanner()}
      />
    </div>
  )
}

export default function HorariosPage() {
  return (
    <ProtectedRoute allowedRoles={['admin', 'supervisor']}>
      <Suspense fallback={<SurpriseLoader fullScreen />}>
        <ScheduleManager />
      </Suspense>
    </ProtectedRoute>
  )
}
