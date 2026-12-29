'use client'

/**
 * @module ChecklistMode
 * @description Modo pantalla completa de checklist para tableta vertical. Muestra las actividades del turno
 *   actual como un checklist interactivo. El manager/asistente/shift-leader toca cada actividad para marcarla
 *   como completada. Si pasan 30 minutos de la hora programada sin marcar, la card parpadea en rojo.
 * @businessRules
 *   - Cada tienda tiene su propio checklist diario independiente
 *   - El checklist se resetea cada día laboral (6:00 AM)
 *   - Solo manager, asistente y shift leader pueden marcar actividades
 *   - 30 minutos de tolerancia antes de que una actividad parpadee en rojo
 *   - Las actividades con role='ROLES_MODULE' se excluyen
 *   - Auto-scroll a la sección de la hora actual al abrir
 * @dataFlow
 *   - Lee actividades de operating_procedures vía Supabase client
 *   - Lee/escribe completados en checklist_completions vía Supabase client
 * @notes
 *   - Optimizado para tableta en orientación vertical (portrait)
 *   - Touch targets de 60px+ para uso con dedos
 *   - Reloj en vivo de Los Ángeles actualizado cada segundo
 *   - Modo CLARO (light mode) por preferencia del cliente
 *   - Fix: Se filtra correctamente por `store_model` considerando si la tienda tiene drive thru o no.
 *   - Fix: Selector de tienda está deshabilitado para rol `manager`.
 *   - Fix: Identidad compuesta `(store_id, checklist_date, shift_type, activity_id)` con categoría única (`effective_category`).
 *   - Fix: Responsabilidad por actividad (`AM` vs `PM`) derivada del horario efectivo (`resolveChecklistActivityResponsibility`), sin forzar `Regular` nocturno/vespertino a `AM`.
 *   - Fix: Sanitización de instrucciones químicas y distintivo visual para procedimientos sensibles sujetos a validación Safety/Manager.
 */

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { X, Check, Clock, AlertTriangle, ChevronDown, Store, RefreshCw, CheckCircle2, Zap } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { useAuth } from '@/components/ProtectedRoute'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useWakeLock } from '@/lib/use-wake-lock'
import { getTabletNoCacheHeaders, purgeTabletStaleCaches } from '@/lib/tablet-cache-cleaner'
import { calculateStoreOffsetsForDate, type StoreOffsets } from '@/lib/store-time-offset'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import {
  extractCatalogProceduresPayload,
  getBusinessDaySortMinutes,
  resolveStoreCatalogActivitiesForDay,
  resolveChecklistActivityResponsibility,
  resolveEffectiveChecklistCategory,
  filterApprovedPositionActivities,
} from '@/lib/actividades-resolution'

// ─── Types ───────────────────────────────────────────────────────────────────
interface Procedure {
  id: string
  start_time: string
  duration_minutes: number
  activity: string
  description?: string | null
  shift_type: string
  raw_shift_type?: string
  effective_category?: 'Apertura' | 'Regular' | 'Cierre'
  effective_start_time?: string
  requires_safety_review?: boolean
  safety_review_categories?: string[]
  needs_review?: boolean
  frequency: string
  role: string
  store_model?: string
  shift?: string | null
  overrides?: { order_index?: number; time_anchor?: string }
}

interface Completion {
  id: string
  activity_id: string
  shift_type?: string | null
  completed_at: string
  completed_by_name: string
}

interface StoreInfo {
  id: number
  name: string
  external_id: string
  opening_time?: string
  closing_time?: string
  weekly_hours?: any
  has_drive_thru?: boolean
}

interface PositionActivityRow {
  id?: string
  position_key: string
  activity_id: string
  shift?: string | null
  store_model?: string | null
}

interface StationAssignmentRow {
  main_station?: string | null
  sub_position: string
  employee_id: string
  assignment_date: string
}

interface EmployeeRow {
  id: number | string
  first_name?: string
  last_name?: string
  preferred_name?: string
}

interface ChecklistModeProps {
  onClose: () => void
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function getLATime(): Date {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }))
}

function getBusinessDate(): string {
  const la = getLATime()
  if (la.getHours() < 6) {
    la.setDate(la.getDate() - 1)
  }
  return `${la.getFullYear()}-${String(la.getMonth() + 1).padStart(2, '0')}-${String(la.getDate()).padStart(2, '0')}`
}

function getCurrentShift(): string {
  const la = getLATime()
  const hour = la.getHours()
  // Apertura: 6:00 AM – 11:59 AM
  if (hour >= 6 && hour < 12) return 'Apertura'
  // Regular (tarde): 12:00 PM – 4:59 PM
  if (hour >= 12 && hour < 17) return 'Regular'
  // Turno PM (5:00 PM – 5:59 AM): muestra tanto tareas Regular vespertinas/nocturnas (17:00–00:30) como Cierre
  return 'PM'
}

function isDeadHoursLA(): boolean {
  const la = getLATime()
  const h = la.getHours()
  const m = la.getMinutes()
  return (h === 4 && m >= 15) || h === 5 || h === 6
}

function getDayName(): string {
  const la = getLATime()
  if (la.getHours() < 6) la.setDate(la.getDate() - 1)
  const days = ['Domingo', 'Lunes', 'Martes', 'Miercoles', 'Jueves', 'Viernes', 'Sabado']
  return days[la.getDay()]
}

function formatTime12(timeStr: string, noTimeLabel: string = ''): string {
  if (!timeStr || timeStr === 'SIN_HORA' || !timeStr.includes(':')) return noTimeLabel
  const [h, m] = timeStr.split(':').map(Number)
  const ampm = h >= 12 ? 'PM' : 'AM'
  let h12 = h % 12
  h12 = h12 === 0 ? 12 : h12
  return `${h12}:${String(m || 0).padStart(2, '0')} ${ampm}`
}

/** Returns minutes overdue (negative = not yet due) */
function getMinutesOverdue(startTime: string, toleranceMin: number = 30): number {
  if (!startTime || startTime === 'SIN_HORA' || !startTime.includes(':')) return -999
  const la = getLATime()
  const [sh, sm] = startTime.split(':').map(Number)
  const targetMinutes = sh * 60 + (sm || 0) + toleranceMin
  const currentMinutes = la.getHours() * 60 + la.getMinutes()
  let adjustedTarget = targetMinutes
  let adjustedCurrent = currentMinutes
  if (sh < 6) adjustedTarget += 24 * 60
  if (la.getHours() < 6) adjustedCurrent += 24 * 60
  return adjustedCurrent - adjustedTarget
}

/** Find the closest time group to current LA time */
function findCurrentTimeGroup(groups: { time: string }[]): string | null {
  const la = getLATime()
  const nowMinutes = la.getHours() * 60 + la.getMinutes()
  let closest: { time: string; diff: number } | null = null

  for (const g of groups) {
    if (!g.time || g.time === 'SIN_HORA' || !g.time.includes(':')) continue
    const [h, m] = g.time.split(':').map(Number)
    let gMinutes = h * 60 + (m || 0)
    // Adjust for business day wrapping
    if (h < 6) gMinutes += 24 * 60
    let adjustedNow = nowMinutes
    if (la.getHours() < 6) adjustedNow += 24 * 60

    const diff = adjustedNow - gMinutes
    // We want the group that is closest to now but <= now (current or most recently passed)
    if (diff >= 0 && (!closest || diff < closest.diff)) {
      closest = { time: g.time, diff }
    }
  }
  return closest?.time || groups[0]?.time || null
}

// ─── Component ───────────────────────────────────────────────────────────────
export default function ChecklistMode({ onClose }: ChecklistModeProps) {
  const { user, loading: authLoading } = useAuth()
  const { t } = useLanguage()
  const wakeLock = useWakeLock(true)

  const userRole = (user?.role || 'user').toLowerCase()
  const canChangeStore = userRole === 'admin' || userRole === 'supervisor'
  const canToggleChecklist = [
    'admin',
    'supervisor',
    'manager',
    'gerente',
    'general_manager',
    'asistente',
    'assistant',
    'shift_leader',
    'shift leader',
    'shiftleader',
  ].includes(userRole)

  // State
  const [stores, setStores] = useState<StoreInfo[]>([])
  const [selectedStoreId, setSelectedStoreId] = useState<string>('')
  const [procedures, setProcedures] = useState<Procedure[]>([])
  const [completions, setCompletions] = useState<Completion[]>([])
  const [positionActivities, setPositionActivities] = useState<PositionActivityRow[]>([])
  const [todayAssignments, setTodayAssignments] = useState<StationAssignmentRow[]>([])
  const [storeEmployees, setStoreEmployees] = useState<EmployeeRow[]>([])
  const [shiftFilter, setShiftFilter] = useState<string>(getCurrentShift())
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [toggleError, setToggleError] = useState<string | null>(null)
  const [saving, setSaving] = useState<string | null>(null)
  const [clock, setClock] = useState(getLATime())
  const [showStoreDropdown, setShowStoreDropdown] = useState(false)
  const [hasScrolled, setHasScrolled] = useState(false)
  const [wakingUpTablet, setWakingUpTablet] = useState(false)
  const [tabletWakeSuccess, setTabletWakeSuccess] = useState(false)
  const [showWakeUpModal, setShowWakeUpModal] = useState(false)
  const lastInteractionAtRef = useRef<number>(Date.now())
  const lastBusinessDateRef = useRef<string>(getBusinessDate())
  const lastAutoShiftRef = useRef<string>(getCurrentShift())
  const isManualShiftSelectionRef = useRef<boolean>(false)
  const storeDropdownRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const timeGroupRefs = useRef<Map<string, HTMLDivElement>>(new Map())

  // Reactive to date changes across live shifts (e.g. 6:00 AM cutoff)
  const businessDate = useMemo(() => getBusinessDate(), [clock.toDateString(), clock.getHours() < 6])
  const dayName = useMemo(() => getDayName(), [businessDate])

  // ─── Live clock & 24/7 Auto-Reconfiguration + 3-Hour Wake Modal ──────────
  const isPointerPressedRef = useRef<boolean>(false)
  useEffect(() => {
    const markInteraction = () => {
      lastInteractionAtRef.current = Date.now()
    }
    const onPointerDown = () => {
      isPointerPressedRef.current = true
      lastInteractionAtRef.current = Date.now()
    }
    const onPointerUpOrCancel = () => {
      isPointerPressedRef.current = false
    }
    window.addEventListener('pointerdown', onPointerDown, { passive: true })
    window.addEventListener('pointerup', onPointerUpOrCancel, { passive: true })
    window.addEventListener('pointercancel', onPointerUpOrCancel, { passive: true })
    window.addEventListener('keydown', markInteraction, { passive: true })
    window.addEventListener('touchstart', markInteraction, { passive: true })
    window.addEventListener('wheel', markInteraction, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerUpOrCancel)
      window.removeEventListener('pointercancel', onPointerUpOrCancel)
      window.removeEventListener('keydown', markInteraction)
      window.removeEventListener('touchstart', markInteraction)
      window.removeEventListener('wheel', markInteraction)
    }
  }, [])

  useEffect(() => {
    void purgeTabletStaleCaches({ force: false })
    const cacheTimer = setInterval(() => {
      void purgeTabletStaleCaches({ force: false })
    }, 15 * 60 * 1000)
    return () => clearInterval(cacheTimer)
  }, [])

  useEffect(() => {
    const INACTIVITY_WAKE_MODAL_MS = 3 * 60 * 60 * 1000 // 3 horas
    const interval = setInterval(() => {
      // Never re-render the 100+ checklist buttons while a finger is actively touching the screen
      if (isPointerPressedRef.current) return
      const now = getLATime()
      // Only trigger React state update when the displayed minute changes (clockStr only shows HH:MM)
      setClock(prev => (prev.getMinutes() === now.getMinutes() && prev.getHours() === now.getHours() ? prev : now))
      const currentBDate = getBusinessDate()
      const currentShiftNow = getCurrentShift()
      const idleMs = Date.now() - lastInteractionAtRef.current

      if (lastBusinessDateRef.current !== currentBDate) {
        lastBusinessDateRef.current = currentBDate
        lastAutoShiftRef.current = currentShiftNow
        isManualShiftSelectionRef.current = false
        setShiftFilter(currentShiftNow)
        setHasScrolled(false)
        void purgeTabletStaleCaches({ force: false })
      } else if (lastAutoShiftRef.current !== currentShiftNow) {
        lastAutoShiftRef.current = currentShiftNow
        if (!isManualShiftSelectionRef.current) {
          setShiftFilter(currentShiftNow)
          setHasScrolled(false)
        }
      }

      if (!showWakeUpModal && !wakingUpTablet && idleMs >= INACTIVITY_WAKE_MODAL_MS) {
        setShowWakeUpModal(true)
      }
    }, 1000)
    return () => clearInterval(interval)
  }, [showWakeUpModal, wakingUpTablet])

  // ─── Close store dropdown on outside click ───────────────────────────────
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (storeDropdownRef.current && !storeDropdownRef.current.contains(e.target as Node)) {
        setShowStoreDropdown(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  // ─── Fetch active stores ONCE on mount (never re-fetch per user hydration) ───
  useEffect(() => {
    let cancelled = false
    async function fetchStores() {
      const { data, error } = await supabase
        .from('stores')
        .select('id, name, external_id, opening_time, closing_time, weekly_hours, has_drive_thru')
        .eq('is_active', true)
        .order('name')
      if (cancelled) return
      if (error) {
        console.error('Error fetching stores:', error.message)
        setLoading(false)
        return
      }
      if (data) {
        const sorted = sortStoresAlphabetically(
          (data as StoreInfo[]).map((s) => ({ ...s, name: formatStoreDisplayName(s.name) })),
          (s) => s.name
        )
        setStores(sorted)
        if (sorted.length === 0) {
          setLoading(false)
        }
      } else {
        setLoading(false)
      }
    }
    void fetchStores()
    return () => {
      cancelled = true
    }
  }, [])

  // ─── Hydrate selectedStoreId strictly AFTER auth + active stores resolve (prevents cross-store 403s) ───
  useEffect(() => {
    if (authLoading || stores.length === 0) return

    const findMatchingStore = (candidate: string | number | null | undefined): StoreInfo | undefined => {
      if (candidate === null || candidate === undefined) return undefined
      const needle = String(candidate).trim()
      if (!needle) return undefined
      return stores.find((s) => String(s.id) === needle || s.external_id === needle)
    }

    const matchedUserStore =
      findMatchingStore(user?.store_id) ||
      (Array.isArray(user?.store_ids)
        ? user!.store_ids.map((id) => findMatchingStore(id)).find(Boolean)
        : undefined)

    if (!canChangeStore) {
      if (matchedUserStore) {
        if (String(matchedUserStore.id) !== selectedStoreId) {
          setSelectedStoreId(String(matchedUserStore.id))
        }
      } else {
        setLoading(false)
      }
      return
    }

    // Global roles (admin, supervisor): keep valid current selection, else URL/localStorage/user store/first active
    if (selectedStoreId && findMatchingStore(selectedStoreId)) return

    let urlStoreId: string | null = null
    let savedStoreId: string | null = null
    if (typeof window !== 'undefined') {
      try {
        urlStoreId = new URLSearchParams(window.location.search).get('store_id')
        savedStoreId = localStorage.getItem('actividades_store_id') || localStorage.getItem('planner_store')
      } catch {}
    }

    const resolved =
      findMatchingStore(urlStoreId) ||
      findMatchingStore(savedStoreId) ||
      matchedUserStore ||
      stores[0]

    if (resolved) {
      setSelectedStoreId(String(resolved.id))
    }
  }, [authLoading, stores, user?.store_id, user?.store_ids, canChangeStore, selectedStoreId])

  // ─── Derived store info ──────────────────────────────────────────────────
  const selectedStore = useMemo(() => {
    return stores.find(s => String(s.id) === String(selectedStoreId))
  }, [stores, selectedStoreId])

  const hasDriveThru = selectedStore?.has_drive_thru ?? false;

  // Calcular desfases horarios del día específico según weekly_hours (A02)
  const storeOffsets: StoreOffsets = useMemo(() => {
    if (!selectedStore) return { openingOffsetMinutes: 0, closingOffsetMinutes: 0, isValidConfig: false }
    return calculateStoreOffsetsForDate(selectedStore, businessDate)
  }, [selectedStore, businessDate])

  // ─── Fetch completions for today (estricto vía API autenticada, sin fallback inseguro) ──
  const fetchCompletions = useCallback(async (signal?: AbortSignal) => {
    if (!selectedStore) return
    try {
      const res = await fetch(
        `/api/roles/checklist?store_id=${encodeURIComponent(selectedStore.external_id)}&checklist_date=${encodeURIComponent(businessDate)}`,
        {
          credentials: 'include',
          cache: 'no-store',
          headers: getTabletNoCacheHeaders(),
          signal,
        }
      )
      if (!res.ok) {
        const errPayload = await res.json().catch(() => ({}))
        const message = errPayload?.error || `HTTP ${res.status}`
        console.warn('Error HTTP en /api/roles/checklist:', message)
        setLoadError(message)
        return
      }
      const rows = await res.json()
      setCompletions(Array.isArray(rows) ? rows : [])
      setLoadError(null)
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      console.warn('Error fetching completions:', err)
      setLoadError(err?.message || 'Error')
    }
  }, [selectedStore, businessDate])

  const fetchProcedures = useCallback(async () => {
    let loadedProcs: Procedure[] | null = null
    let procErrorMsg: string | null = null

    try {
      const apiRes = await fetch('/api/procedimientos', {
        credentials: 'include',
        cache: 'no-store',
        headers: getTabletNoCacheHeaders(),
      })
      if (apiRes.ok) {
        const payload = await apiRes.json()
        const extracted = extractCatalogProceduresPayload<Procedure>(payload)
        if (extracted) {
          loadedProcs = extracted.filter((p: Procedure) => p.role !== 'ROLES_MODULE')
        }
      }
    } catch {
      // Fallback controlado abajo si falla la ruta API
    }

    if (loadedProcs === null) {
      const { data: procData, error: procError } = await supabase
        .from('operating_procedures')
        .select('id, start_time, duration_minutes, activity, shift_type, frequency, role, description, overrides, store_model, shift')
        .order('start_time', { ascending: true })
      if (procError) {
        procErrorMsg = procError.message
      } else if (procData) {
        loadedProcs = procData.filter((p: Procedure) => p.role !== 'ROLES_MODULE')
      }
    }

    let loadedPos: PositionActivityRow[] | null = null
    try {
      const paRes = await fetch('/api/roles/activities', {
        credentials: 'include',
        cache: 'no-store',
        headers: getTabletNoCacheHeaders(),
      })
      if (paRes.ok) {
        const paJson = await paRes.json()
        if (Array.isArray(paJson)) {
          loadedPos = filterApprovedPositionActivities(paJson as PositionActivityRow[])
        }
      }
    } catch {
      // Fallback controlado abajo
    }

    if (loadedPos === null) {
      const { data: posData, error: posError } = await supabase
        .from('position_activities')
        .select('id, position_key, activity_id, shift, store_model')
      if (!posError && posData) {
        loadedPos = filterApprovedPositionActivities(posData as PositionActivityRow[])
      }
    }

    if (loadedProcs !== null) {
      setProcedures(loadedProcs)
    } else if (procErrorMsg) {
      console.warn('Error fetching operating_procedures:', procErrorMsg)
      setLoadError(procErrorMsg)
    }
    if (loadedPos !== null) {
      setPositionActivities(loadedPos)
    }
  }, [])

  const fetchStoreAssignmentsAndEmployees = useCallback(async (signal?: AbortSignal) => {
    if (!selectedStore?.external_id) return
    try {
      const storeGuid = selectedStore.external_id
      const reqInit: RequestInit = {
        credentials: 'include',
        cache: 'no-store',
        headers: getTabletNoCacheHeaders(),
        signal,
      }
      const [assignRes, empRes] = await Promise.all([
        fetch(
          `/api/roles?store_id=${encodeURIComponent(storeGuid)}&start_date=${encodeURIComponent(businessDate)}&end_date=${encodeURIComponent(businessDate)}`,
          reqInit
        ),
        fetch(
          `/api/roles/employees?store_id=${encodeURIComponent(storeGuid)}&reference_date=${encodeURIComponent(businessDate)}`,
          reqInit
        ),
      ])

      if (assignRes.ok) {
        const assignData = await assignRes.json()
        const list: StationAssignmentRow[] = Array.isArray(assignData)
          ? assignData
          : Array.isArray(assignData?.assignments)
          ? assignData.assignments
          : Array.isArray(assignData?.data)
          ? assignData.data
          : []
        setTodayAssignments(list)
      }

      if (empRes.ok) {
        const empData = await empRes.json()
        if (Array.isArray(empData)) {
          setStoreEmployees(empData as EmployeeRow[])
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      console.warn('Error fetching store station assignments for checklist:', err)
    }
  }, [selectedStore, businessDate])

  // ─── Initial Fetch ────────────────────────────────────────────────────────
  useEffect(() => {
    fetchProcedures()
  }, [fetchProcedures])

  useEffect(() => {
    if (selectedStore) {
      setLoading(true)
      Promise.all([fetchCompletions(), fetchStoreAssignmentsAndEmployees()]).finally(() => setLoading(false))
    }
  }, [selectedStore, fetchCompletions, fetchStoreAssignmentsAndEmployees])

  // ─── Supabase Realtime Live Sync for Tablet Checklist (Store-Filtered & Decoupled for ci_small) ───
  useEffect(() => {
    const storeGuid = selectedStore?.external_id
    if (!storeGuid) return

    let completionsTimer: ReturnType<typeof setTimeout> | null = null
    let assignmentsTimer: ReturnType<typeof setTimeout> | null = null
    let catalogTimer: ReturnType<typeof setTimeout> | null = null
    let heartbeatTimer: ReturnType<typeof setTimeout> | null = null
    let activeAbort: AbortController | null = null
    let realtimeSubscribed = false
    let disposed = false

    const withJitter = (baseMs: number, spreadMs: number) =>
      baseMs + Math.floor(Math.random() * spreadMs)

    const scheduleCompletionsRefresh = () => {
      if (completionsTimer) clearTimeout(completionsTimer)
      completionsTimer = setTimeout(() => {
        if (!disposed) void fetchCompletions()
      }, withJitter(800, 1500))
    }

    const scheduleAssignmentsRefresh = () => {
      if (assignmentsTimer) clearTimeout(assignmentsTimer)
      assignmentsTimer = setTimeout(() => {
        if (!disposed) void fetchStoreAssignmentsAndEmployees()
      }, withJitter(1000, 2000))
    }

    const scheduleCatalogRefresh = () => {
      if (catalogTimer) clearTimeout(catalogTimer)
      catalogTimer = setTimeout(() => {
        if (!disposed) void fetchProcedures()
      }, withJitter(1500, 2500))
    }

    const channel = supabase
      .channel(`checklist-mode-realtime-${storeGuid}`)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'checklist_completions',
        filter: `store_id=eq.${storeGuid}`,
      }, scheduleCompletionsRefresh)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'station_assignments',
        filter: `store_id=eq.${storeGuid}`,
      }, scheduleAssignmentsRefresh)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'operating_procedures',
      }, scheduleCatalogRefresh)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'position_activities',
      }, scheduleCatalogRefresh)
      .subscribe((status) => {
        realtimeSubscribed = status === 'SUBSCRIBED'
      })

    const scheduleNextHeartbeat = () => {
      if (disposed) return
      const delayMs = isDeadHoursLA()
        ? withJitter(5 * 60_000, 30_000)
        : realtimeSubscribed
          ? withJitter(5 * 60_000, 20_000)
          : withJitter(75_000, 15_000)
      heartbeatTimer = setTimeout(async () => {
        if (disposed) return
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          activeAbort?.abort()
          activeAbort = new AbortController()
          await fetchCompletions(activeAbort.signal)
          if (!realtimeSubscribed && !disposed) {
            await fetchStoreAssignmentsAndEmployees(activeAbort.signal)
          }
        }
        scheduleNextHeartbeat()
      }, delayMs)
    }

    scheduleNextHeartbeat()

    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && !disposed) {
        void fetchCompletions()
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)

    return () => {
      disposed = true
      if (completionsTimer) clearTimeout(completionsTimer)
      if (assignmentsTimer) clearTimeout(assignmentsTimer)
      if (catalogTimer) clearTimeout(catalogTimer)
      if (heartbeatTimer) clearTimeout(heartbeatTimer)
      activeAbort?.abort()
      document.removeEventListener('visibilitychange', handleVisibility)
      supabase.removeChannel(channel)
    }
  }, [fetchProcedures, fetchCompletions, fetchStoreAssignmentsAndEmployees, selectedStore?.external_id])

  // ─── Filter procedures (Motor Unificado A01–A05, A07, A25, Hallazgo 5) ─────
  const filteredProcedures = useMemo(() => {
    if (shiftFilter === 'PM') {
      const allDay = resolveStoreCatalogActivitiesForDay({
        procedures,
        store: selectedStore,
        businessDateStr: businessDate,
        categoryFilter: 'ALL',
        storeOffsets,
      })
      return allDay.filter((proc) => {
        if (proc.effective_category === 'Cierre') return true
        if (proc.effective_category === 'Regular') {
          const effTime = proc.effective_start_time || proc.start_time || ''
          if (!effTime) {
            const sh = String(proc.shift || 'AMBOS').trim().toUpperCase()
            return sh === 'PM' || sh === 'AMBOS'
          }
          const sortMins = getBusinessDaySortMinutes(effTime)
          // Evening / late-night Regular tasks (17:00–05:59, e.g. 17:00–00:30 Cash Drop, Baños, Cambio de Turno)
          return sortMins >= 1020 && sortMins < 1800
        }
        return false
      })
    }
    return resolveStoreCatalogActivitiesForDay({
      procedures,
      store: selectedStore,
      businessDateStr: businessDate,
      categoryFilter: shiftFilter,
      storeOffsets,
    })
  }, [procedures, selectedStore, businessDate, shiftFilter, storeOffsets])

  // ─── Mapa de Estación y Responsable Asignado por Actividad (Hallazgo 4) ────
  const activityResponsibilityMap = useMemo(() => {
    return resolveChecklistActivityResponsibility({
      procedures: filteredProcedures,
      positionActivities,
      assignments: todayAssignments,
      employees: storeEmployees,
      businessDateStr: businessDate,
      hasDriveThru,
      fallbackShift: shiftFilter === 'Cierre' || shiftFilter === 'PM' ? 'PM' : 'AM',
    })
  }, [filteredProcedures, positionActivities, todayAssignments, storeEmployees, hasDriveThru, shiftFilter, businessDate])

  // ─── Completion map (Hallazgo 5: identidad compuesta shift_type::activity_id) ─
  const completionMap = useMemo(() => {
    const map = new Map<string, Completion>()
    completions.forEach(c => {
      const cat = String(c.shift_type || 'Regular').trim()
      map.set(`${cat}::${c.activity_id}`, c)
    })
    return map
  }, [completions])

  const getCompletionForProcedure = useCallback((proc: Procedure): Completion | undefined => {
    const effCat = String(proc.effective_category || proc.shift_type || 'Regular').trim()
    return completionMap.get(`${effCat}::${proc.id}`)
  }, [completionMap])

  const completedCount = useMemo(() => {
    return filteredProcedures.filter(p => Boolean(getCompletionForProcedure(p))).length
  }, [filteredProcedures, getCompletionForProcedure])

  const progressPercent = filteredProcedures.length > 0
    ? Math.round((completedCount / filteredProcedures.length) * 100)
    : 0

  // ─── Toggle completion (vía servidor autenticado + identidad compuesta) ────
  const toggleCompletion = useCallback(async (proc: Procedure) => {
    if (!canToggleChecklist || !selectedStore || saving) return
    const activityId = proc.id
    const effectiveCategory =
      proc.effective_category ||
      resolveEffectiveChecklistCategory(
        proc.shift_type || 'Regular',
        proc.effective_start_time || proc.start_time || ''
      )
    setSaving(activityId)

    try {
      const existing = getCompletionForProcedure(proc)

      const res = await fetch('/api/roles/checklist', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          ...getTabletNoCacheHeaders(),
        },
        body: JSON.stringify({
          action: existing ? 'uncomplete' : 'complete',
          store_id: selectedStore.external_id,
          checklist_date: businessDate,
          activity_id: activityId,
          shift_type: effectiveCategory,
        }),
      })

      if (!res.ok) {
        const errPayload = await res.json().catch(() => ({}))
        const errMsg = errPayload?.error || res.statusText || `HTTP ${res.status}`
        console.warn('No se pudo actualizar estado de checklist:', errMsg)
        setToggleError(errMsg)
        return
      }

      setToggleError(null)
      await fetchCompletions()
    } catch (err: any) {
      console.error('Error toggling completion:', err)
      setToggleError(err?.message || 'Error')
    } finally {
      setSaving(null)
    }
  }, [canToggleChecklist, selectedStore, saving, getCompletionForProcedure, businessDate, fetchCompletions])

  // ─── Group by time (Regla A25: Nunca inventar 00:00 para actividades sin hora) ──
  const groupedByTime = useMemo(() => {
    const noTimeLabel = t('actividades.checklist.no_time')
    const groups: { time: string; label: string; items: Procedure[] }[] = []
    let currentTime = ''
    filteredProcedures.forEach(p => {
      const timeKey = p.start_time || 'SIN_HORA'
      if (timeKey !== currentTime) {
        currentTime = timeKey
        groups.push({
          time: timeKey,
          label: timeKey === 'SIN_HORA' ? noTimeLabel : formatTime12(timeKey, noTimeLabel),
          items: [],
        })
      }
      groups[groups.length - 1].items.push(p)
    })
    return groups
  }, [filteredProcedures, t])

  // ─── Auto-scroll to current time group ───────────────────────────────────
  useEffect(() => {
    if (!loading && groupedByTime.length > 0 && !hasScrolled) {
      const targetTime = findCurrentTimeGroup(groupedByTime)
      if (targetTime) {
        // Small delay to let DOM render
        setTimeout(() => {
          const el = timeGroupRefs.current.get(targetTime)
          if (el && bodyRef.current) {
            el.scrollIntoView({ behavior: 'smooth', block: 'start' })
            setHasScrolled(true)
          }
        }, 300)
      }
    }
  }, [loading, groupedByTime, hasScrolled])

  // ─── Format clock (HH:MM AM/PM — matches minute-level state update with no frozen seconds) ───
  const clockStr = useMemo(() => {
    const h = clock.getHours()
    const m = clock.getMinutes()
    const ampm = h >= 12 ? 'PM' : 'AM'
    const h12 = h % 12 || 12
    return `${h12}:${String(m).padStart(2, '0')} ${ampm}`
  }, [clock])

  // ─── Despertar Tableta (Checklist Mode) ──────────────────────────────────
  const handleWakeUpTablet = useCallback(async () => {
    lastInteractionAtRef.current = Date.now()
    setShowWakeUpModal(false)
    if (wakingUpTablet) return
    setWakingUpTablet(true)
    setTabletWakeSuccess(false)
    try {
      wakeLock.requestNow()
      await purgeTabletStaleCaches({ force: false })

      setClock(getLATime())
      const currentBDate = getBusinessDate()
      const currentShiftNow = getCurrentShift()
      lastBusinessDateRef.current = currentBDate
      lastAutoShiftRef.current = currentShiftNow
      isManualShiftSelectionRef.current = false
      setShiftFilter(currentShiftNow)
      setHasScrolled(false)
      setShowStoreDropdown(false)

      await Promise.all([fetchProcedures(), fetchCompletions(), fetchStoreAssignmentsAndEmployees()])

      setTabletWakeSuccess(true)
      setTimeout(() => setTabletWakeSuccess(false), 4000)
    } catch (err) {
      console.error('[ChecklistMode WakeUp] Error reconfigurando tableta:', err)
    } finally {
      setWakingUpTablet(false)
    }
  }, [wakingUpTablet, wakeLock, fetchProcedures, fetchCompletions, fetchStoreAssignmentsAndEmployees])

  // ─── Shift labels ───────────────────────────────────────────────────────
  const SHIFTS = [
    { key: 'Apertura', label: t('actividades.checklist.shift_apertura'), emoji: '🌅' },
    { key: 'Regular', label: t('actividades.checklist.shift_regular'), emoji: '☀️' },
    { key: 'PM', label: t('actividades.checklist.shift_pm'), emoji: '🌆' },
    { key: 'Cierre', label: t('actividades.checklist.shift_cierre'), emoji: '🌙' },
    { key: 'ALL', label: t('actividades.checklist.shift_all'), emoji: '📋' },
  ]

  // ─── Render (LIGHT MODE) ─────────────────────────────────────────────────
  const content = (
    <div
      style={{
        position: 'fixed', inset: 0, zIndex: 99999,
        background: '#f1f5f9',
        display: 'flex', flexDirection: 'column',
        fontFamily: "'Inter', 'Segoe UI', system-ui, sans-serif",
        overflow: 'hidden',
      }}
    >
      {/* ─── HEADER ─────────────────────────────────────────────── */}
      <div style={{
        background: 'linear-gradient(90deg, #ea580c 0%, #f97316 100%)',
        padding: '14px 20px',
        display: 'flex', flexDirection: 'column', gap: '10px',
        boxShadow: '0 4px 20px rgba(234,88,12,0.25)',
      }}>
        {/* Top row: Title + Wake Up + Clock + Close */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <span style={{ fontSize: '26px' }}>☑️</span>
            <div>
              <h1 style={{ color: '#fff', fontSize: '18px', fontWeight: 700, margin: 0, lineHeight: 1.2 }}>
                {t('actividades.checklist.title')}
              </h1>
              <p style={{ color: 'rgba(255,255,255,0.85)', fontSize: '12px', margin: 0 }}>
                {selectedStore?.name || '...'} · {dayName} · {businessDate}
              </p>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <div style={{
              background: 'rgba(0,0,0,0.2)', borderRadius: '10px', padding: '5px 12px',
              fontFamily: "'JetBrains Mono', 'Courier New', monospace",
              color: '#fff', fontSize: '16px', fontWeight: 600, letterSpacing: '1px',
            }}>
              🕐 {clockStr}
            </div>
            <button
              onClick={onClose}
              style={{
                background: 'rgba(0,0,0,0.2)', border: 'none', borderRadius: '12px',
                width: '40px', height: '40px', display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer', color: '#fff', transition: 'background 0.2s',
              }}
              onMouseOver={e => (e.currentTarget.style.background = 'rgba(0,0,0,0.35)')}
              onMouseOut={e => (e.currentTarget.style.background = 'rgba(0,0,0,0.2)')}
            >
              <X size={20} />
            </button>
          </div>
        </div>

        {/* Store Selector + Shift Tabs */}
        <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
          {/* Store Selector */}
          <div ref={storeDropdownRef} style={{ position: 'relative' }}>
            <button
              disabled={!canChangeStore}
              onClick={() => setShowStoreDropdown(!showStoreDropdown)}
              style={{
                background: 'rgba(0,0,0,0.15)', border: '1px solid rgba(255,255,255,0.25)',
                borderRadius: '10px', padding: '7px 12px', color: '#fff', fontSize: '13px',
                cursor: canChangeStore ? 'pointer' : 'not-allowed', display: 'flex', alignItems: 'center', gap: '6px',
                minWidth: '150px', opacity: canChangeStore ? 1 : 0.7
              }}
            >
              <Store size={14} />
              <span style={{ flex: 1, textAlign: 'left' }}>{selectedStore?.name || '...'}</span>
              <ChevronDown size={14} />
            </button>
            {showStoreDropdown && (
              <div style={{
                position: 'absolute', top: '100%', left: 0, marginTop: '4px',
                background: '#fff', border: '1px solid #e2e8f0',
                borderRadius: '12px', padding: '4px', zIndex: 10,
                maxHeight: '300px', overflowY: 'auto', minWidth: '200px',
                boxShadow: '0 10px 40px rgba(0,0,0,0.15)',
              }}>
                {stores.map(s => (
                  <button
                    key={s.id}
                    onClick={() => {
                      setSelectedStoreId(String(s.id))
                      try { localStorage.setItem('actividades_store_id', String(s.id)) } catch {}
                      setShowStoreDropdown(false)
                    }}
                    style={{
                      display: 'block', width: '100%', textAlign: 'left',
                      padding: '10px 14px', border: 'none', borderRadius: '8px',
                      background: String(s.id) === selectedStoreId ? '#fff7ed' : 'transparent',
                      color: String(s.id) === selectedStoreId ? '#ea580c' : '#334155',
                      fontSize: '14px', fontWeight: String(s.id) === selectedStoreId ? 600 : 400,
                      cursor: 'pointer',
                    }}
                    onMouseOver={e => { if (String(s.id) !== selectedStoreId) e.currentTarget.style.background = '#f8fafc' }}
                    onMouseOut={e => { if (String(s.id) !== selectedStoreId) e.currentTarget.style.background = 'transparent' }}
                  >
                    {s.name}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Shift Tabs */}
          <div style={{ display: 'flex', gap: '5px' }}>
            {SHIFTS.map(s => (
              <button
                key={s.key}
                onClick={() => {
                  isManualShiftSelectionRef.current = s.key !== getCurrentShift()
                  setShiftFilter(s.key)
                  setHasScrolled(false)
                }}
                style={{
                  padding: '7px 14px', borderRadius: '10px', border: 'none',
                  background: shiftFilter === s.key ? '#fff' : 'rgba(255,255,255,0.2)',
                  color: shiftFilter === s.key ? '#ea580c' : '#fff',
                  fontWeight: 600, fontSize: '13px', cursor: 'pointer',
                  transition: 'all 0.2s',
                }}
              >
                {s.emoji} {s.label}
              </button>
            ))}
          </div>
        </div>

        {/* Progress Bar */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
            <span style={{ color: 'rgba(255,255,255,0.95)', fontSize: '12px', fontWeight: 600 }}>
              ✅ {completedCount} {t('actividades.checklist.of')} {filteredProcedures.length} {t('actividades.checklist.completed')}
            </span>
            <span style={{ color: 'rgba(255,255,255,0.95)', fontSize: '12px', fontWeight: 700 }}>
              {progressPercent}%
            </span>
          </div>
          <div style={{
            height: '6px', borderRadius: '99px', background: 'rgba(0,0,0,0.2)', overflow: 'hidden',
          }}>
            <div style={{
              height: '100%', borderRadius: '99px',
              background: progressPercent === 100
                ? 'linear-gradient(90deg, #22c55e, #4ade80)'
                : 'linear-gradient(90deg, #fbbf24, #f59e0b)',
              width: `${progressPercent}%`,
              transition: 'width 0.5s ease',
            }} />
          </div>
        </div>
      </div>

      {/* ─── BODY (LIGHT) ──────────────────────────────────────── */}
      <div
        ref={bodyRef}
        style={{
          flex: 1, overflowY: 'auto', padding: '16px 16px 100px',
          WebkitOverflowScrolling: 'touch',
          background: '#f1f5f9',
        }}
      >
        {(toggleError || loadError) && (
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
            marginBottom: '12px', padding: '10px 14px', borderRadius: '12px',
            background: '#fef2f2', border: '1px solid #fecaca', color: '#dc2626',
            fontSize: '13px', fontWeight: 600,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <AlertTriangle size={16} style={{ flexShrink: 0 }} />
              <span>{toggleError || loadError}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setToggleError(null)
                if (loadError) {
                  setLoadError(null)
                  void fetchProcedures()
                  void fetchCompletions()
                }
              }}
              style={{
                background: '#fff', border: '1px solid #fca5a5', borderRadius: '8px',
                padding: '4px 10px', color: '#dc2626', fontSize: '12px', fontWeight: 700,
                cursor: 'pointer', flexShrink: 0,
              }}
            >
              {loadError ? t('common.retry') : t('common.close')}
            </button>
          </div>
        )}
        {tabletWakeSuccess && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: '8px',
            marginBottom: '12px', padding: '10px 14px', borderRadius: '12px',
            background: '#f0fdf4', border: '1px solid #86efac', color: '#166534',
            fontSize: '13px', fontWeight: 600,
          }}>
            <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
            <span>{t('prep.tabletAwakeSuccess')}</span>
          </div>
        )}
        {loading ? (
          <SurpriseLoader size="md" message={t('actividades.checklist.loading')} />
        ) : !selectedStore || filteredProcedures.length === 0 ? (
          <div style={{ textAlign: 'center', color: '#94a3b8', paddingTop: '60px', fontSize: '16px' }}>
            {t('actividades.checklist.no_activities')}
          </div>
        ) : (
          <>
            {progressPercent === 100 && (
              <div style={{
                background: 'linear-gradient(135deg, #dcfce7, #bbf7d0)', borderRadius: '16px',
                padding: '20px', textAlign: 'center', marginBottom: '20px',
                border: '1px solid #86efac',
              }}>
                <span style={{ fontSize: '40px', display: 'block', marginBottom: '6px' }}>🎉</span>
                <p style={{ color: '#166534', fontSize: '18px', fontWeight: 700, margin: 0 }}>
                  {t('actividades.checklist.all_done')}
                </p>
              </div>
            )}
            {renderGroups()}
          </>
        )}
      </div>

      {/* ═══ MODAL AUTOMÁTICO: DESPERTAR TABLETA TRAS 3 HORAS DE INACTIVIDAD (DISEÑO NATIVO SM TEG) ═══ */}
      {showWakeUpModal && (
        <div
          onClick={handleWakeUpTablet}
          className="fixed inset-0 z-[100000] bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-6 animate-in fade-in duration-300 cursor-pointer select-none"
        >
          <div
            onClick={(e) => {
              e.stopPropagation()
              void handleWakeUpTablet()
            }}
            className="relative w-full max-w-xl rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-8 text-center overflow-hidden"
          >
            <div className="mx-auto mb-5 w-20 h-20 rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 flex items-center justify-center">
              <RefreshCw className={`w-10 h-10 text-red-600 dark:text-red-400 ${wakingUpTablet ? 'animate-spin' : ''}`} />
            </div>

            <h2 className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white tracking-tight uppercase mb-2">
              {t('prep.wakeModalTitle')}
            </h2>
            <p className="text-sm sm:text-base text-slate-600 dark:text-slate-300 font-medium max-w-md mx-auto mb-6">
              {t('prep.wakeModalSubtitle')}
            </p>

            <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-2xl p-4 mb-6 text-left space-y-2.5">
              <div className="flex items-center gap-3 text-xs sm:text-sm font-semibold text-slate-700 dark:text-slate-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>{t('prep.wakeModalCheck1')}</span>
              </div>
              <div className="flex items-center gap-3 text-xs sm:text-sm font-semibold text-slate-700 dark:text-slate-200">
                <Clock className="w-4 h-4 text-orange-600 dark:text-orange-400 shrink-0" />
                <span>{t('actividades.checklist.wake_check_2')}</span>
              </div>
              <div className="flex items-center gap-3 text-xs sm:text-sm font-semibold text-slate-700 dark:text-slate-200">
                <Zap className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                <span>{t('actividades.checklist.wake_check_3')}</span>
              </div>
            </div>

            <button
              type="button"
              disabled={wakingUpTablet}
              onClick={(e) => {
                e.stopPropagation()
                void handleWakeUpTablet()
              }}
              className="w-full py-4 px-6 rounded-2xl bg-red-600 hover:bg-red-700 text-white font-bold text-lg sm:text-xl uppercase tracking-wider shadow-md active:scale-[0.98] transition-all flex items-center justify-center gap-3"
            >
              <RefreshCw className={`w-6 h-6 ${wakingUpTablet ? 'animate-spin' : ''}`} />
              <span>{wakingUpTablet ? t('prep.wakingUpTablet') : t('prep.wakeUpTablet')}</span>
            </button>

            <p className="mt-4 text-[11px] font-semibold uppercase tracking-widest text-slate-500 dark:text-slate-400">
              {t('prep.wakeModalTapHint')}
            </p>
          </div>
        </div>
      )}

      {/* ─── Pulse-red animation (CSS injected) ──────────────── */}
      <style>{`
        @keyframes checklist-pulse-red {
          0%, 100% { 
            background: #fff5f5;
            border-color: #fca5a5;
            box-shadow: 0 0 0 0 rgba(239,68,68,0);
          }
          50% { 
            background: #fef2f2;
            border-color: #ef4444;
            box-shadow: 0 0 16px 2px rgba(239,68,68,0.15);
          }
        }
        .checklist-overdue {
          animation: checklist-pulse-red 1.5s ease-in-out infinite;
        }
        .checklist-card:active {
          transform: scale(0.97);
        }
      `}</style>
    </div>
  )

  function renderGroups() {
    return groupedByTime.map((group, idx) => {
      // Determine if this is the "current" time group
      const currentTimeGroup = findCurrentTimeGroup(groupedByTime)
      const isCurrentGroup = group.time === currentTimeGroup

      return (
        <div
          key={`${group.time}-${idx}`}
          ref={el => { if (el) timeGroupRefs.current.set(group.time, el) }}
          style={{ marginBottom: '20px' }}
        >
          {/* Time separator */}
          <div style={{
            display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px',
            position: 'sticky', top: 0, zIndex: 5,
            background: 'linear-gradient(180deg, #f1f5f9 0%, #f1f5f9 80%, rgba(241,245,249,0) 100%)',
            paddingTop: '6px', paddingBottom: '10px',
          }}>
            <Clock size={16} style={{ color: isCurrentGroup ? '#ea580c' : '#94a3b8' }} />
            <span style={{
              color: isCurrentGroup ? '#ea580c' : '#64748b',
              fontWeight: 700, fontSize: '16px',
              fontFamily: "'JetBrains Mono', 'Courier New', monospace",
            }}>
              {group.label || t('actividades.checklist.no_time')}
            </span>
            {isCurrentGroup && (
              <span style={{
                fontSize: '10px', fontWeight: 700, color: '#ea580c',
                background: '#fff7ed', border: '1px solid #fed7aa',
                borderRadius: '6px', padding: '2px 8px', textTransform: 'uppercase',
              }}>
                {t('actividades.checklist.now')}
              </span>
            )}
            <div style={{ flex: 1, height: '1px', background: isCurrentGroup ? '#fdba74' : '#e2e8f0' }} />
          </div>

          {/* Activity cards */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {group.items.map(proc => {
              const completion = getCompletionForProcedure(proc)
              const isCompleted = Boolean(completion)
              const minutesOverdue = getMinutesOverdue(proc.start_time)
              const isOverdue = !isCompleted && minutesOverdue > 0
              const isSaving = saving === proc.id
              const isSpecialTask = Boolean(proc.frequency && proc.frequency.trim().toLowerCase() !== 'diario')
              const responsibility = activityResponsibilityMap.get(proc.id)

              return (
                <button
                  key={`${proc.effective_category || proc.shift_type || 'Regular'}::${proc.id}`}
                  className={`checklist-card ${isOverdue ? 'checklist-overdue' : ''}`}
                  onClick={() => toggleCompletion(proc)}
                  disabled={isSaving || !canToggleChecklist}
                  style={{
                    display: 'flex', alignItems: 'center', gap: '12px',
                    width: '100%', textAlign: 'left',
                    padding: '14px 16px',
                    borderRadius: '12px',
                    border: isCompleted
                      ? '2px solid #86efac'
                      : isOverdue
                      ? '2px solid #fca5a5'
                      : isSpecialTask
                      ? '2px solid #c084fc'
                      : '2px solid #e2e8f0',
                    background: isCompleted
                      ? '#f0fdf4'
                      : isOverdue
                      ? undefined // handled by animation
                      : isSpecialTask
                      ? '#faf5ff'
                      : '#fff',
                    cursor: isSaving ? 'wait' : canToggleChecklist ? 'pointer' : 'default',
                    transition: 'all 0.2s',
                    opacity: isSaving ? 0.6 : 1,
                    minHeight: '60px',
                    boxShadow: isCompleted
                      ? 'none'
                      : isOverdue
                      ? 'none'
                      : isSpecialTask
                      ? '0 2px 8px rgba(147,51,234,0.08)'
                      : '0 1px 3px rgba(0,0,0,0.06)',
                  }}
                >
                  {/* Checkbox */}
                  <div style={{
                    width: '40px', height: '40px', borderRadius: '10px', flexShrink: 0,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    background: isCompleted
                      ? 'linear-gradient(135deg, #22c55e, #16a34a)'
                      : isOverdue
                      ? '#fef2f2'
                      : isSpecialTask
                      ? '#f3e8ff'
                      : '#f8fafc',
                    border: isCompleted
                      ? 'none'
                      : isOverdue
                      ? '2px solid #ef4444'
                      : isSpecialTask
                      ? '2px solid #a855f7'
                      : '2px solid #cbd5e1',
                    transition: 'all 0.3s',
                  }}>
                    {isCompleted ? (
                      <Check size={22} style={{ color: '#fff' }} />
                    ) : isOverdue ? (
                      <AlertTriangle size={18} style={{ color: '#ef4444' }} />
                    ) : null}
                  </div>

                  {/* Text */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <p style={{
                        color: isCompleted ? '#a3a3a3' : isSpecialTask ? '#581c87' : '#1e293b',
                        fontSize: '14px', fontWeight: 600, margin: 0,
                        textDecoration: isCompleted ? 'line-through' : 'none',
                        lineHeight: 1.3,
                      }}>
                        {proc.activity}
                      </p>
                      {isSpecialTask && (
                        <span style={{
                          fontSize: '10px', fontWeight: 700, color: '#7e22ce',
                          background: '#f3e8ff', border: '1px solid #d8b4fe',
                          borderRadius: '6px', padding: '1px 7px',
                        }}>
                          🟣 {proc.frequency}
                        </span>
                      )}
                      {proc.requires_safety_review && (
                        <span style={{
                          fontSize: '10px', fontWeight: 700, color: '#b45309',
                          background: '#fffbeb', border: '1px solid #fde68a',
                          borderRadius: '6px', padding: '1px 7px',
                        }}>
                          🛡️ {t('actividades.checklist.safety_review_badge')}
                        </span>
                      )}
                      {proc.needs_review && !proc.requires_safety_review && (
                        <span style={{
                          fontSize: '10px', fontWeight: 700, color: '#9a3412',
                          background: '#ffedd5', border: '1px solid #fdba74',
                          borderRadius: '6px', padding: '1px 7px',
                        }}>
                          ⏳ {t('actividades.checklist.pending_review_badge')}
                        </span>
                      )}
                    </div>
                    {proc.description && (
                      <p style={{
                        color: isCompleted ? '#cbd5e1' : '#64748b',
                        fontSize: '12px', fontWeight: 400, margin: '3px 0 0 0',
                        lineHeight: 1.35,
                      }}>
                        {proc.description}
                      </p>
                    )}

                    {/* Metadata row: Duration, Station, Assigned Employee, Completion, Overdue */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '5px', flexWrap: 'wrap' }}>
                      {proc.duration_minutes > 0 && (
                        <span style={{
                          fontSize: '10px', color: '#94a3b8',
                          background: '#f1f5f9', borderRadius: '5px', padding: '1px 6px',
                        }}>
                          ⏱ {proc.duration_minutes} min
                        </span>
                      )}
                      {responsibility && responsibility.stations.length > 0 && (
                        <span style={{
                          fontSize: '10px', fontWeight: 600, color: '#0369a1',
                          background: '#f0f9ff', border: '1px solid #bae6fd',
                          borderRadius: '5px', padding: '1px 6px',
                        }}>
                          📍 {responsibility.stations.join(' / ')}
                        </span>
                      )}
                      {responsibility && responsibility.employees.length > 0 && (
                        <span style={{
                          fontSize: '10px', fontWeight: 700, color: '#047857',
                          background: '#ecfdf5', border: '1px solid #a7f3d0',
                          borderRadius: '5px', padding: '1px 6px',
                        }}>
                          👤 {responsibility.employees.join(', ')}
                        </span>
                      )}
                      {isCompleted && completion && (
                        <span style={{
                          fontSize: '10px', color: '#16a34a',
                          background: '#f0fdf4', borderRadius: '5px', padding: '1px 6px',
                        }}>
                          ✓ {new Date(completion.completed_at).toLocaleTimeString('en-US', {
                            hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'America/Los_Angeles',
                          })} {t('actividades.checklist.by')} {completion.completed_by_name}
                        </span>
                      )}
                      {isOverdue && (
                        <span style={{
                          fontSize: '10px', color: '#dc2626', fontWeight: 700,
                          background: '#fef2f2', borderRadius: '5px', padding: '1px 6px',
                          border: '1px solid #fecaca',
                        }}>
                          ⚠ {t('actividades.checklist.overdue')} {Math.round(minutesOverdue)} min
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )
    })
  }

  // Portal to body to escape any parent overflow/z-index
  if (typeof window === 'undefined') return null
  return createPortal(content, document.body)
}
