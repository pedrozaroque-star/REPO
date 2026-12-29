'use client'

/**
 * @module ReportesChecklistTab
 * @description Pestaña de reportes del checklist de operaciones. Muestra cumplimiento diario
 *   por turno y tienda, con vista de calendario, comparativo entre tiendas, y detalle de
 *   actividades faltantes. Diseño premium con glassmorphism y animaciones.
 * @businessRules
 *   - El día laboral empieza a las 6:00 AM y termina a las 5:59 AM del siguiente día
 *   - Se compara actividades completadas vs total de actividades por turno
 *   - Las actividades con role='ROLES_MODULE' se excluyen del total
 *   - Cada tienda tiene reportes independientes
 *   - Los turnos son: Apertura (6-11:59), Regular (12-16:59), Cierre (17-5:59)
 * @dataFlow
 *   - Lee actividades totales de operating_procedures
 *   - Lee completados de checklist_completions filtrado por fecha/tienda
 *   - Computa porcentajes y métricas derivadas
 * @notes
 *   - Soporta i18n completo (ES/EN) via useLanguage()
 *   - Optimizado para pantalla completa y tableta
 *   - Fix: Se filtra correctamente el total de actividades por `store_model` al calcular el cumplimiento.
 *   - Fix: Soporte para consolidación 'ALL' con cálculo independiente de `has_drive_thru` por tienda.
 *   - Fix: Integración con `useAuth()` para restringir cambio de tienda según rol.
 *   - Fix: Identidad compuesta `(store_id, checklist_date, shift_type, activity_id)` y categoría única (`resolveEffectiveChecklistCategory`) para evitar duplicados o porcentajes >100%.
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react'
import {
  BarChart3, Calendar, ChevronLeft, ChevronRight, Store, TrendingUp,
  CheckCircle2, AlertCircle, Clock, Award, ArrowUpRight, ArrowDownRight
} from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'

import { useAuth } from '@/components/ProtectedRoute'
import { getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner'
import {
  extractCatalogProceduresPayload,
  getBusinessDateLA,
  parseStrictChecklistShiftType,
  resolveStoreCatalogActivitiesForDay,
} from '@/lib/actividades-resolution'
import { type StoreDayHours } from '@/lib/store-time-offset'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'

// ─── Types ───────────────────────────────────────────────────────────────────
interface StoreInfo {
  id: number
  name: string
  external_id: string
  opening_time?: string | null
  closing_time?: string | null
  weekly_hours?: StoreDayHours[] | string | null
  has_drive_thru?: boolean
}

interface CompletionRecord {
  store_id: string
  checklist_date: string
  shift_type: string
  activity_id: string
  completed_at: string
  completed_by_name: string
}

interface Procedure {
  id: string
  activity?: string
  description?: string
  start_time?: string
  duration_minutes?: number
  shift_type: string
  shift?: string
  frequency: string
  role: string
  store_model?: string
  overrides?: Record<string, any> | null
}

interface MissingActivityItem {
  id: string
  activity: string
  start_time?: string
  frequency?: string
  shift: string
}

interface CompletedActivityItem {
  id: string
  activity: string
  start_time?: string
  completed_by_name: string
  completed_at: string
  shift: string
}

interface ShiftStats {
  shift: string
  total: number
  completed: number
  percent: number
  missing: string[]
  missingItems: MissingActivityItem[]
  completedItems: CompletedActivityItem[]
}

interface DayReport {
  date: string
  totalActivities: number
  totalCompleted: number
  percent: number
  shifts: ShiftStats[]
}

// ─── Helpers (strictly America/Los_Angeles + UTC-noon date arithmetic — immune to device TZ) ──
function addDaysToISO(dateStr: string, offsetDays: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + offsetDays)
  return d.toISOString().slice(0, 10)
}

function getBusinessDate(offset = 0): string {
  const todayLa = getBusinessDateLA()
  return offset === 0 ? todayLa : addDaysToISO(todayLa, offset)
}

function getDayNameForDate(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00Z`)
  const days = ['Domingo', 'Lunes', 'Martes', 'Miercoles', 'Jueves', 'Viernes', 'Sabado']
  return days[d.getUTCDay()]
}

function formatDateDisplay(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00Z`)
  const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic']
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}

function getWeekDates(centerDate: string): string[] {
  const d = new Date(`${centerDate}T12:00:00Z`)
  const dayOfWeek = d.getUTCDay()
  const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek
  const dates: string[] = []
  for (let i = 0; i < 7; i++) {
    dates.push(addDaysToISO(centerDate, mondayOffset + i))
  }
  return dates
}

const REPORT_STORE_BOUND_ROLES = [
  'manager',
  'gerente',
  'general_manager',
  'asistente',
  'assistant',
  'shift_leader',
  'shift leader',
  'shiftleader',
]

function getPercentColor(pct: number): string {
  if (pct >= 90) return '#16a34a'
  if (pct >= 70) return '#ca8a04'
  if (pct >= 50) return '#ea580c'
  return '#dc2626'
}

function getPercentBg(pct: number): string {
  if (pct >= 90) return '#f0fdf4'
  if (pct >= 70) return '#fefce8'
  if (pct >= 50) return '#fff7ed'
  return '#fef2f2'
}

function getPercentEmoji(pct: number): string {
  if (pct >= 90) return '🟢'
  if (pct >= 70) return '🟡'
  if (pct >= 50) return '🟠'
  return '🔴'
}

// ─── Component ───────────────────────────────────────────────────────────────
export default function ReportesChecklistTab() {
  const { t } = useLanguage()
  const { user, loading: authLoading } = useAuth()

  const userRole = (user?.role || 'user').trim().toLowerCase()
  const isGlobalRole = ['admin', 'supervisor'].includes(userRole)
  const isStoreBoundRole = REPORT_STORE_BOUND_ROLES.includes(userRole)
  // Global roles can inspect ALL + any single store; store-bound roles can toggle between their own store and ALL comparative ranking (preventing 403 cross-store single-store requests)
  const canChangeStore = isGlobalRole || isStoreBoundRole

  const [stores, setStores] = useState<StoreInfo[]>([])
  const [selectedStoreId, setSelectedStoreId] = useState<string>('ALL')
  const [ownStoreId, setOwnStoreId] = useState<string | null>(null)
  const [storeScopeHydrated, setStoreScopeHydrated] = useState(false)
  const [procedures, setProcedures] = useState<Procedure[]>([])
  const [completions, setCompletions] = useState<CompletionRecord[]>([])
  const [selectedDate, setSelectedDate] = useState(getBusinessDate())
  const [loading, setLoading] = useState(true)
  const [catalogLoading, setCatalogLoading] = useState(true)
  const [catalogError, setCatalogError] = useState<string | null>(null)
  const [reportError, setReportError] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'day' | 'week'>('day')
  const [expandedShiftView, setExpandedShiftView] = useState<Record<string, 'missing' | 'completed' | null>>({})

  const todayBizDate = useMemo(() => getBusinessDate(), [])
  const weekDates = useMemo(() => getWeekDates(selectedDate), [selectedDate])

  // ─── Fetch active stores ONCE on mount ─────────────────────────────────
  useEffect(() => {
    let cancelled = false
    async function load() {
      const { data, error } = await supabase
        .from('stores')
        .select('id, name, external_id, opening_time, closing_time, weekly_hours, has_drive_thru')
        .eq('is_active', true)
        .order('name')
      if (cancelled) return
      if (error) {
        setCatalogError(error.message || 'No se pudieron cargar las sucursales activas.')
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
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [])

  // ─── Hydrate store scope strictly AFTER auth + active stores resolve (avoids premature store_id=ALL fan-out) ──
  useEffect(() => {
    if (authLoading || stores.length === 0) return

    const findMatchingStore = (candidate: string | number | null | undefined): StoreInfo | undefined => {
      if (candidate === null || candidate === undefined) return undefined
      const needle = String(candidate).trim()
      if (!needle) return undefined
      return stores.find((s) => String(s.id) === needle || s.external_id === needle)
    }

    const matchedOwn =
      findMatchingStore(user?.store_id) ||
      (Array.isArray(user?.store_ids)
        ? user!.store_ids.map((id) => findMatchingStore(id)).find(Boolean)
        : undefined)

    if (matchedOwn) {
      setOwnStoreId(String(matchedOwn.id))
      if (!isGlobalRole && !storeScopeHydrated) {
        setSelectedStoreId(String(matchedOwn.id))
      }
    }
    if (!storeScopeHydrated) {
      setStoreScopeHydrated(true)
    }
  }, [authLoading, stores, user?.store_id, user?.store_ids, isGlobalRole, storeScopeHydrated])

  // ─── Fetch procedures (con soporte dual de envoltorio de API y compuerta fail-closed) ──
  useEffect(() => {
    let cancelled = false
    async function load() {
      setCatalogLoading(true)
      setCatalogError(null)
      try {
        const res = await fetch('/api/procedimientos', {
          credentials: 'include',
          cache: 'no-store',
          headers: getTabletNoCacheHeaders(),
        })
        if (res.ok) {
          const payload = await res.json()
          const extracted = extractCatalogProceduresPayload<Procedure>(payload)
          if (extracted && extracted.length > 0) {
            if (!cancelled) {
              setProcedures(extracted.filter((p: Procedure) => p.role !== 'ROLES_MODULE'))
              setCatalogLoading(false)
            }
            return
          }
        }
      } catch {
        // Fallback a lectura directa de Supabase si la ruta local falla
      }

      const { data, error } = await supabase
        .from('operating_procedures')
        .select('id, activity, description, start_time, duration_minutes, shift_type, shift, frequency, role, store_model, overrides')
      if (cancelled) return
      if (error) {
        setProcedures([])
        setCatalogError(error.message || 'No se pudo cargar el catálogo de procedimientos.')
      } else if (data) {
        setProcedures(data.filter((p: Procedure) => p.role !== 'ROLES_MODULE'))
      } else {
        setProcedures([])
        setCatalogError('No se pudo cargar el catálogo de procedimientos.')
      }
      setCatalogLoading(false)
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [])

  // ─── Fetch completions for date range (compuerta fail-closed Hallazgo E) ──
  const fetchCompletions = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setReportError(null)
    try {
      const dateRange = viewMode === 'week' ? weekDates : [selectedDate]
      const startDate = dateRange[0]
      const endDate = dateRange[dateRange.length - 1]

      const targetStoreParam =
        selectedStoreId !== 'ALL'
          ? stores.find(s => String(s.id) === selectedStoreId)?.external_id || selectedStoreId
          : 'ALL'

      const apiRes = await fetch(
        `/api/roles/checklist?store_id=${encodeURIComponent(targetStoreParam)}&start_date=${encodeURIComponent(startDate)}&end_date=${encodeURIComponent(endDate)}`,
        {
          credentials: 'include',
          cache: 'no-store',
          headers: getTabletNoCacheHeaders(),
          signal,
        }
      )
      if (!apiRes.ok) {
        const errBody = await apiRes.json().catch(() => ({}))
        setCompletions([])
        setReportError(
          errBody.error || `Error HTTP ${apiRes.status} al cargar completados del checklist.`
        )
        setLoading(false)
        return
      }

      const apiRows = await apiRes.json()
      setCompletions(Array.isArray(apiRows) ? apiRows : [])
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      setCompletions([])
      setReportError(err?.message || 'Error de red al consultar completados del checklist.')
    }
    setLoading(false)
  }, [selectedDate, selectedStoreId, stores, viewMode, weekDates])

  useEffect(() => {
    if (!storeScopeHydrated || stores.length === 0) return
    const controller = new AbortController()
    void fetchCompletions(controller.signal)
    return () => controller.abort()
  }, [fetchCompletions, storeScopeHydrated, stores])

  // ─── Compute report for a specific date + store (Motor Unificado A01–A05, A07, A26, Hallazgo E) ──
  const computeDayReportForStore = useCallback((date: string, store: StoreInfo): DayReport => {
    const shifts = ['Apertura', 'Regular', 'Cierre']

    const dayCompletions = completions.filter(c => c.checklist_date === date && c.store_id === store.external_id)
    const completionByCompositeKey = new Map<string, CompletionRecord>()
    dayCompletions.forEach(c => {
      const strictCat = parseStrictChecklistShiftType(c.shift_type)
      if (!strictCat) return
      completionByCompositeKey.set(`${strictCat}::${c.activity_id}`, c)
    })

    const shiftStats: ShiftStats[] = shifts.map(shift => {
      const shiftProcs = resolveStoreCatalogActivitiesForDay({
        procedures,
        store,
        businessDateStr: date,
        categoryFilter: shift,
      })
      const completedProcs = shiftProcs.filter(p => completionByCompositeKey.has(`${shift}::${p.id}`))
      const missingProcs = shiftProcs.filter(p => !completionByCompositeKey.has(`${shift}::${p.id}`))

      const missingItems: MissingActivityItem[] = missingProcs.map(p => ({
        id: p.id,
        activity: p.activity || p.description || p.id,
        start_time: p.start_time,
        frequency: p.frequency,
        shift,
      }))

      const completedItems: CompletedActivityItem[] = completedProcs.map(p => {
        const comp = completionByCompositeKey.get(`${shift}::${p.id}`)!
        return {
          id: p.id,
          activity: p.activity || p.description || p.id,
          start_time: p.start_time,
          completed_by_name: comp.completed_by_name || 'Staff',
          completed_at: comp.completed_at,
          shift,
        }
      })

      return {
        shift,
        total: shiftProcs.length,
        completed: completedProcs.length,
        percent: shiftProcs.length > 0 ? Math.min(100, Math.round((completedProcs.length / shiftProcs.length) * 100)) : 0,
        missing: missingProcs.map(p => p.id),
        missingItems,
        completedItems,
      }
    })

    const totalActivities = shiftStats.reduce((s, ss) => s + ss.total, 0)
    const totalCompleted = shiftStats.reduce((s, ss) => s + ss.completed, 0)

    return {
      date,
      totalActivities,
      totalCompleted,
      percent: totalActivities > 0 ? Math.min(100, Math.round((totalCompleted / totalActivities) * 100)) : 0,
      shifts: shiftStats,
    }
  }, [procedures, completions])

  const computeDayReport = useCallback((date: string, storeExternalId?: string): DayReport => {
    if (storeExternalId) {
      const store = stores.find(s => s.external_id === storeExternalId)
      if (store) return computeDayReportForStore(date, store)
    }

    // Modo ALL: agregar todos los reportes de todas las tiendas
    const allReports = stores.map(store => ({ store, report: computeDayReportForStore(date, store) }))
    
    const shifts = ['Apertura', 'Regular', 'Cierre']
    const aggregatedShifts = shifts.map(shift => {
      let total = 0
      let completed = 0
      const missingCountById = new Map<string, { item: MissingActivityItem; count: number }>()
      const completedById = new Map<
        string,
        { item: CompletedActivityItem; count: number; storesList: string[]; latestCompletedAt: string }
      >()
      const applicableStoresById = new Map<string, number>()

      allReports.forEach(({ store, report: r }) => {
        const s = r.shifts.find(x => x.shift === shift)
        if (s) {
          total += s.total
          completed += s.completed
          s.completedItems.forEach(ci => {
            applicableStoresById.set(ci.id, (applicableStoresById.get(ci.id) || 0) + 1)
            const prev = completedById.get(ci.id)
            if (prev) {
              prev.count += 1
              if (!prev.storesList.includes(store.name)) prev.storesList.push(store.name)
              if (ci.completed_at && (!prev.latestCompletedAt || ci.completed_at > prev.latestCompletedAt)) {
                prev.latestCompletedAt = ci.completed_at
              }
            } else {
              completedById.set(ci.id, {
                item: ci,
                count: 1,
                storesList: [store.name],
                latestCompletedAt: ci.completed_at,
              })
            }
          })
          s.missingItems.forEach(mi => {
            applicableStoresById.set(mi.id, (applicableStoresById.get(mi.id) || 0) + 1)
            const prev = missingCountById.get(mi.id)
            if (prev) {
              prev.count += 1
            } else {
              missingCountById.set(mi.id, { item: mi, count: 1 })
            }
          })
        }
      })
      const aggregatedMissingItems = Array.from(missingCountById.values())
        .sort((a, b) => b.count - a.count)
        .map(({ item, count }) => {
          const denominator = applicableStoresById.get(item.id) || stores.length
          return {
            ...item,
            activity: `${item.activity} (${count}/${denominator})`,
          }
        })
      const aggregatedCompletedItems: CompletedActivityItem[] = Array.from(completedById.values())
        .sort((a, b) => b.count - a.count)
        .map(({ item, count, storesList, latestCompletedAt }) => {
          const denominator = applicableStoresById.get(item.id) || stores.length
          const previewStores =
            storesList.length <= 3
              ? storesList.join(', ')
              : `${storesList.slice(0, 3).join(', ')} +${storesList.length - 3}`
          return {
            ...item,
            activity: `${item.activity} (${count}/${denominator})`,
            completed_by_name: previewStores || item.completed_by_name,
            completed_at: latestCompletedAt || item.completed_at,
          }
        })
      return {
        shift,
        total,
        completed,
        percent: total > 0 ? Math.round((completed / total) * 100) : 0,
        missing: aggregatedMissingItems.map(x => x.id),
        missingItems: aggregatedMissingItems,
        completedItems: aggregatedCompletedItems,
      }
    })

    const totalActivities = aggregatedShifts.reduce((s, ss) => s + ss.total, 0)
    const totalCompleted = aggregatedShifts.reduce((s, ss) => s + ss.completed, 0)

    return {
      date,
      totalActivities,
      totalCompleted,
      percent: totalActivities > 0 ? Math.round((totalCompleted / totalActivities) * 100) : 0,
      shifts: aggregatedShifts,
    }

  }, [stores, computeDayReportForStore])

  // ─── Current report ────────────────────────────────────────────────────
  const selectedStore = useMemo(() => stores.find(s => String(s.id) === selectedStoreId), [stores, selectedStoreId])

  const dayReport = useMemo(() => {
    return computeDayReport(selectedDate, selectedStoreId !== 'ALL' ? selectedStore?.external_id : undefined)
  }, [selectedDate, selectedStoreId, selectedStore, computeDayReport])

  const weekReports = useMemo(() => {
    return weekDates.map(d => computeDayReport(d, selectedStoreId !== 'ALL' ? selectedStore?.external_id : undefined))
  }, [weekDates, selectedStoreId, selectedStore, computeDayReport])

  // ─── All-stores comparison ─────────────────────────────────────────────
  const storeComparison = useMemo(() => {
    if (selectedStoreId !== 'ALL') return []
    return stores.map(store => {
      const report = computeDayReport(selectedDate, store.external_id)
      return { store, ...report }
    }).sort((a, b) => b.percent - a.percent)
  }, [stores, selectedDate, selectedStoreId, computeDayReport])

  // ─── Weekly All-Stores Comparison (Phase 3) ────────────────────────────
  const weeklyStoreComparison = useMemo(() => {
    if (selectedStoreId !== 'ALL') return []
    return stores.map(store => {
      let totalActivities = 0
      let totalCompleted = 0
      weekDates.forEach(d => {
        const rep = computeDayReportForStore(d, store)
        totalActivities += rep.totalActivities
        totalCompleted += rep.totalCompleted
      })
      const percent = totalActivities > 0 ? Math.round((totalCompleted / totalActivities) * 100) : 0
      return { store, totalActivities, totalCompleted, percent }
    }).sort((a, b) => b.percent - a.percent)
  }, [stores, weekDates, selectedStoreId, computeDayReportForStore])

  // ─── Omitted Activity Patterns (Phase 3 — exact applicable denominator per activity) ───
  const omittedPatterns = useMemo(() => {
    const counts = new Map<string, { id: string; activity: string; shift: string; start_time?: string; count: number; maxPossible: number }>()
    const applicableById = new Map<string, number>()
    const targetDates = viewMode === 'week' ? weekDates : [selectedDate]
    const targetStores = selectedStoreId === 'ALL' ? stores : selectedStore ? [selectedStore] : []

    targetDates.forEach(date => {
      targetStores.forEach(store => {
        const rep = computeDayReportForStore(date, store)
        rep.shifts.forEach(s => {
          s.completedItems.forEach(ci => {
            applicableById.set(ci.id, (applicableById.get(ci.id) || 0) + 1)
          })
          s.missingItems.forEach(mi => {
            applicableById.set(mi.id, (applicableById.get(mi.id) || 0) + 1)
            const prev = counts.get(mi.id)
            if (prev) {
              prev.count += 1
            } else {
              counts.set(mi.id, {
                id: mi.id,
                activity: mi.activity,
                shift: mi.shift,
                start_time: mi.start_time,
                count: 1,
                maxPossible: 0,
              })
            }
          })
        })
      })
    })

    for (const entry of counts.values()) {
      entry.maxPossible = applicableById.get(entry.id) || entry.count
    }

    return Array.from(counts.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 12)
  }, [viewMode, weekDates, selectedDate, selectedStoreId, stores, selectedStore, computeDayReportForStore])

  // ─── Navigation ────────────────────────────────────────────────────────
  const navigateDate = (offset: number) => {
    setSelectedDate(prev => addDaysToISO(prev, viewMode === 'week' ? offset * 7 : offset))
  }

  // ─── Shift labels ──────────────────────────────────────────────────────
  const shiftEmoji: Record<string, string> = { Apertura: '🌅', Regular: '☀️', Cierre: '🌙' }
  const shiftLabel: Record<string, string> = {
    Apertura: t('actividades.checklist.shift_apertura'),
    Regular: t('actividades.checklist.shift_regular'),
    Cierre: t('actividades.checklist.shift_cierre'),
  }

  // ─── Render ────────────────────────────────────────────────────────────
  return (
    <div style={{ padding: '20px 16px', maxWidth: '1400px', margin: '0 auto' }}>
      {/* ─── Controls Bar ─────────────────────────────────────── */}
      <div style={{
        display: 'flex', flexWrap: 'wrap', gap: '12px', alignItems: 'center',
        marginBottom: '24px', padding: '16px 20px',
        background: '#fff', borderRadius: '16px',
        border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
      }}>
        {/* View Toggle */}
        <div style={{ display: 'flex', background: '#f1f5f9', borderRadius: '10px', padding: '3px' }}>
          {(['day', 'week'] as const).map(mode => (
            <button
              key={mode}
              onClick={() => setViewMode(mode)}
              style={{
                padding: '6px 16px', borderRadius: '8px', border: 'none', fontSize: '13px',
                fontWeight: 600, cursor: 'pointer', transition: 'all 0.2s',
                background: viewMode === mode ? '#fff' : 'transparent',
                color: viewMode === mode ? '#ea580c' : '#64748b',
                boxShadow: viewMode === mode ? '0 1px 3px rgba(0,0,0,0.1)' : 'none',
              }}
            >
              {mode === 'day' ? `📅 ${t('actividades.reports.day_view')}` : `📊 ${t('actividades.reports.week_view')}`}
            </button>
          ))}
        </div>

        {/* Date Navigation */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            onClick={() => navigateDate(-1)}
            style={{
              width: '34px', height: '34px', borderRadius: '10px', border: '1px solid #e2e8f0',
              background: '#fff', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            onClick={() => setSelectedDate(todayBizDate)}
            style={{
              padding: '6px 14px', borderRadius: '10px', border: '1px solid #e2e8f0',
              background: selectedDate === todayBizDate ? '#fff7ed' : '#fff',
              color: selectedDate === todayBizDate ? '#ea580c' : '#334155',
              fontWeight: 600, fontSize: '13px', cursor: 'pointer',
              minWidth: '160px', textAlign: 'center',
            }}
          >
            <Calendar size={14} style={{ display: 'inline', verticalAlign: '-2px', marginRight: '6px' }} />
            {viewMode === 'day'
              ? `${getDayNameForDate(selectedDate).substring(0, 3)} ${formatDateDisplay(selectedDate)}`
              : `${formatDateDisplay(weekDates[0])} – ${formatDateDisplay(weekDates[6])}`
            }
          </button>
          <button
            onClick={() => navigateDate(1)}
            style={{
              width: '34px', height: '34px', borderRadius: '10px', border: '1px solid #e2e8f0',
              background: '#fff', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            <ChevronRight size={16} />
          </button>
        </div>

        {/* Store Selector (store-bound roles see ALL comparative + own store; other non-global roles see only own store) */}
        <select
          value={selectedStoreId}
          disabled={!canChangeStore}
          onChange={e => {
            const nextVal = e.target.value
            if (!isGlobalRole && nextVal !== 'ALL' && ownStoreId && nextVal !== ownStoreId) {
              return
            }
            if (!canChangeStore) return
            setSelectedStoreId(nextVal)
          }}
          style={{
            padding: '8px 14px', borderRadius: '10px', border: '1px solid #e2e8f0',
            background: '#fff', color: '#334155', fontSize: '13px', fontWeight: 500,
            cursor: canChangeStore ? 'pointer' : 'not-allowed', minWidth: '180px',
            opacity: canChangeStore ? 1 : 0.7
          }}
        >
          {(isGlobalRole || isStoreBoundRole || !ownStoreId) && (
            <option value="ALL">🏢 {t('actividades.reports.all_stores')}</option>
          )}
          {(isGlobalRole
            ? stores
            : ownStoreId
              ? stores.filter(s => String(s.id) === ownStoreId)
              : []
          ).map(s => (
            <option key={s.id} value={String(s.id)}>{s.name}</option>
          ))}
        </select>
      </div>

      {/* Nota explícita sobre el denominador del catálogo actual (A26) */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: '10px',
        marginBottom: '18px', padding: '10px 16px',
        background: '#f8fafc', borderRadius: '12px',
        border: '1px solid #e2e8f0', color: '#475569', fontSize: '12px',
      }}>
        <Clock size={15} style={{ color: '#ea580c', flexShrink: 0 }} />
        <span>{t('actividades.reports.catalog_denominator_note')}</span>
      </div>

      {(catalogError || reportError) && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px',
          marginBottom: '18px', padding: '12px 16px',
          background: '#fef2f2', borderRadius: '12px',
          border: '1px solid #fecaca', color: '#dc2626', fontSize: '13px', fontWeight: 600,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <AlertCircle size={16} style={{ flexShrink: 0 }} />
            <span>{t('actividades.daily.error_load')}: {catalogError || reportError}</span>
          </div>
          {!catalogError && (
            <button
              type="button"
              onClick={() => void fetchCompletions()}
              style={{
                padding: '6px 12px', borderRadius: '8px', border: '1px solid #fca5a5',
                background: '#fff', color: '#dc2626', fontSize: '12px', fontWeight: 700,
                cursor: 'pointer', flexShrink: 0,
              }}
            >
              {t('common.retry')}
            </button>
          )}
        </div>
      )}

      {(loading || catalogLoading) ? (
        <SurpriseLoader size="md" message={t('actividades.reports.loading')} />
      ) : (catalogError || reportError) ? null : viewMode === 'day' ? (
        /* ═══════════════ DAY VIEW ═══════════════ */
        <>
          {/* ─── Score Card ──────────────────────────── */}
          <div style={{
            background: `linear-gradient(135deg, ${getPercentBg(dayReport.percent)}, #fff)`,
            borderRadius: '20px', padding: '20px',
            border: `2px solid ${getPercentColor(dayReport.percent)}20`,
            marginBottom: '24px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: '20px',
            boxShadow: '0 4px 20px rgba(0,0,0,0.04)',
          }}>
            {/* Circular Progress */}
            <div style={{ position: 'relative', width: '120px', height: '120px', flexShrink: 0 }}>
              <svg width="120" height="120" viewBox="0 0 120 120">
                <circle cx="60" cy="60" r="52" fill="none" stroke="#e2e8f0" strokeWidth="10" />
                <circle
                  cx="60" cy="60" r="52" fill="none"
                  stroke={getPercentColor(dayReport.percent)}
                  strokeWidth="10" strokeLinecap="round"
                  strokeDasharray={`${(dayReport.percent / 100) * 327} 327`}
                  transform="rotate(-90 60 60)"
                  style={{ transition: 'stroke-dasharray 0.8s ease' }}
                />
              </svg>
              <div style={{
                position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
                alignItems: 'center', justifyContent: 'center',
              }}>
                <span style={{
                  fontSize: '32px', fontWeight: 800, color: getPercentColor(dayReport.percent),
                  lineHeight: 1,
                }}>
                  {dayReport.percent}%
                </span>
              </div>
            </div>

            {/* Stats */}
            <div style={{ flex: 1 }}>
              <h2 style={{ fontSize: '22px', fontWeight: 700, color: '#1e293b', margin: '0 0 4px' }}>
                {t('actividades.reports.daily_compliance')}
              </h2>
              <p style={{ fontSize: '14px', color: '#64748b', margin: '0 0 16px' }}>
                {getDayNameForDate(selectedDate)} · {formatDateDisplay(selectedDate)}
                {selectedStore ? ` · ${selectedStore.name}` : ` · ${t('actividades.reports.all_stores')}`}
              </p>
              <div style={{ display: 'flex', gap: '24px', flexWrap: 'wrap' }}>
                <StatPill icon={<CheckCircle2 size={16} />} color="#16a34a"
                  label={t('actividades.reports.completed')} value={String(dayReport.totalCompleted)} />
                <StatPill icon={<AlertCircle size={16} />} color="#dc2626"
                  label={t('actividades.reports.pending')} value={String(dayReport.totalActivities - dayReport.totalCompleted)} />
                <StatPill icon={<BarChart3 size={16} />} color="#6366f1"
                  label={t('actividades.reports.total')} value={String(dayReport.totalActivities)} />
              </div>
            </div>
          </div>

          {/* ─── Shift Breakdown ──────────────────────── */}
          <div style={{
            display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
            gap: '16px', marginBottom: '24px',
          }}>
            {dayReport.shifts.map(s => (
              <div key={s.shift} style={{
                background: '#fff', borderRadius: '16px', padding: '20px',
                border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
                  <span style={{ fontSize: '16px', fontWeight: 700, color: '#1e293b' }}>
                    {shiftEmoji[s.shift]} {shiftLabel[s.shift]}
                  </span>
                  <span style={{
                    fontSize: '20px', fontWeight: 800, color: getPercentColor(s.percent),
                  }}>
                    {s.percent}%
                  </span>
                </div>
                {/* Progress Bar */}
                <div style={{ height: '8px', borderRadius: '99px', background: '#f1f5f9', overflow: 'hidden', marginBottom: '10px' }}>
                  <div style={{
                    height: '100%', borderRadius: '99px',
                    background: `linear-gradient(90deg, ${getPercentColor(s.percent)}, ${getPercentColor(s.percent)}90)`,
                    width: `${s.percent}%`, transition: 'width 0.5s ease',
                  }} />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: '#94a3b8', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedShiftView(prev => ({
                        ...prev,
                        [s.shift]: prev[s.shift] === 'completed' ? null : 'completed',
                      }))
                    }
                    style={{
                      background: expandedShiftView[s.shift] === 'completed' ? '#dcfce7' : '#f0fdf4',
                      border: '1px solid #bbf7d0', borderRadius: '8px', padding: '4px 10px',
                      color: '#166534', fontSize: '12px', fontWeight: 600, cursor: 'pointer',
                    }}
                  >
                    ✅ {s.completed} {t('actividades.reports.completed').toLowerCase()}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedShiftView(prev => ({
                        ...prev,
                        [s.shift]: prev[s.shift] === 'missing' ? null : 'missing',
                      }))
                    }
                    style={{
                      background: expandedShiftView[s.shift] === 'missing' ? '#fee2e2' : '#fef2f2',
                      border: '1px solid #fecaca', borderRadius: '8px', padding: '4px 10px',
                      color: '#991b1b', fontSize: '12px', fontWeight: 600, cursor: 'pointer',
                    }}
                  >
                    ❌ {s.total - s.completed} {t('actividades.reports.pending').toLowerCase()}
                  </button>
                </div>

                {/* Expandable Omitted / Completed Detail */}
                {expandedShiftView[s.shift] === 'missing' && (
                  <div style={{
                    marginTop: '12px', paddingTop: '12px', borderTop: '1px solid #f1f5f9',
                    maxHeight: '220px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px',
                  }}>
                    {s.missingItems.length === 0 ? (
                      <div style={{ fontSize: '12px', color: '#16a34a', fontWeight: 600 }}>
                        {t('actividades.reports.no_omitted_activities')}
                      </div>
                    ) : (
                      s.missingItems.map(mi => (
                        <div key={mi.id} style={{
                          fontSize: '12px', color: '#7f1d1d', background: '#fef2f2',
                          border: '1px solid #fecaca', borderRadius: '8px', padding: '6px 10px',
                          display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px',
                        }}>
                          <span style={{ fontWeight: 600, flex: 1 }}>{mi.activity}</span>
                          {mi.start_time && (
                            <span style={{ fontSize: '11px', color: '#dc2626', fontFamily: 'monospace', flexShrink: 0 }}>
                              {mi.start_time}
                            </span>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}

                {expandedShiftView[s.shift] === 'completed' && (
                  <div style={{
                    marginTop: '12px', paddingTop: '12px', borderTop: '1px solid #f1f5f9',
                    maxHeight: '220px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px',
                  }}>
                    {s.completedItems.length === 0 ? (
                      <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                        {t('actividades.reports.no_data')}
                      </div>
                    ) : (
                      s.completedItems.map(ci => (
                        <div key={ci.id} style={{
                          fontSize: '12px', color: '#14532d', background: '#f0fdf4',
                          border: '1px solid #bbf7d0', borderRadius: '8px', padding: '6px 10px',
                        }}>
                          <div style={{ fontWeight: 600 }}>{ci.activity}</div>
                          <div style={{ fontSize: '11px', color: '#15803d', marginTop: '2px' }}>
                            ✓ {ci.completed_by_name} · {new Date(ci.completed_at).toLocaleTimeString('en-US', {
                              hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'America/Los_Angeles',
                            })}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* ─── Store Comparison (only when ALL stores selected) ─── */}
          {selectedStoreId === 'ALL' && storeComparison.length > 0 && (
            <div style={{
              background: '#fff', borderRadius: '16px', padding: '24px',
              border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
            }}>
              <h3 style={{ fontSize: '16px', fontWeight: 700, color: '#1e293b', margin: '0 0 16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <TrendingUp size={18} style={{ color: '#ea580c' }} />
                {t('actividades.reports.store_ranking')}
              </h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {storeComparison.map((sc, idx) => (
                  <div key={sc.store.id} style={{
                    display: 'flex', alignItems: 'center', gap: '12px',
                    padding: '10px 14px', borderRadius: '10px',
                    background: idx === 0 ? '#f0fdf4' : idx < 3 ? '#fefce8' : '#f8fafc',
                    border: idx === 0 ? '1px solid #86efac' : '1px solid #e2e8f0',
                  }}>
                    <span style={{
                      width: '28px', height: '28px', borderRadius: '8px', display: 'flex',
                      alignItems: 'center', justifyContent: 'center', fontSize: '13px', fontWeight: 700,
                      background: idx === 0 ? '#dcfce7' : '#f1f5f9',
                      color: idx === 0 ? '#16a34a' : '#64748b',
                    }}>
                      {idx === 0 ? '🏆' : `#${idx + 1}`}
                    </span>
                    <span style={{ flex: 1, fontSize: '14px', fontWeight: 600, color: '#1e293b' }}>
                      {sc.store.name}
                    </span>
                    <div style={{ width: '120px', height: '6px', borderRadius: '99px', background: '#f1f5f9', overflow: 'hidden' }}>
                      <div style={{
                        height: '100%', borderRadius: '99px',
                        background: getPercentColor(sc.percent),
                        width: `${sc.percent}%`,
                      }} />
                    </div>
                    <span style={{
                      fontSize: '14px', fontWeight: 700, color: getPercentColor(sc.percent),
                      minWidth: '45px', textAlign: 'right',
                    }}>
                      {sc.percent}%
                    </span>
                    <span style={{ fontSize: '11px', color: '#94a3b8' }}>
                      {sc.totalCompleted}/{sc.totalActivities}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      ) : (
        /* ═══════════════ WEEK VIEW ═══════════════ */
        <>
          {/* Week Grid */}
          <div style={{ overflowX: 'auto', marginBottom: '24px', WebkitOverflowScrolling: 'touch' }}>
          <div style={{
            display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)',
            gap: '8px', minWidth: '520px',
          }}>
            {weekReports.map(wr => {
              const isToday = wr.date === todayBizDate
              const isSelected = wr.date === selectedDate
              return (
                <button
                  key={wr.date}
                  onClick={() => { setSelectedDate(wr.date); setViewMode('day') }}
                  style={{
                    background: isSelected ? '#fff7ed' : '#fff',
                    borderRadius: '14px', padding: '14px 10px',
                    border: isToday ? '2px solid #ea580c' : isSelected ? '2px solid #fdba74' : '1px solid #e2e8f0',
                    cursor: 'pointer', textAlign: 'center',
                    boxShadow: isToday ? '0 2px 12px rgba(234,88,12,0.12)' : '0 1px 3px rgba(0,0,0,0.04)',
                    transition: 'all 0.2s',
                  }}
                >
                  <div style={{ fontSize: '11px', fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase', marginBottom: '4px' }}>
                    {getDayNameForDate(wr.date).substring(0, 3)}
                  </div>
                  <div style={{ fontSize: '20px', fontWeight: 700, color: isToday ? '#ea580c' : '#1e293b', marginBottom: '8px' }}>
                    {new Date(`${wr.date}T12:00:00Z`).getUTCDate()}
                  </div>
                  {/* Mini circular progress */}
                  <div style={{ position: 'relative', width: '48px', height: '48px', margin: '0 auto 6px' }}>
                    <svg width="48" height="48" viewBox="0 0 48 48">
                      <circle cx="24" cy="24" r="20" fill="none" stroke="#e2e8f0" strokeWidth="4" />
                      <circle
                        cx="24" cy="24" r="20" fill="none"
                        stroke={getPercentColor(wr.percent)}
                        strokeWidth="4" strokeLinecap="round"
                        strokeDasharray={`${(wr.percent / 100) * 126} 126`}
                        transform="rotate(-90 24 24)"
                      />
                    </svg>
                    <span style={{
                      position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
                      fontSize: '11px', fontWeight: 700, color: getPercentColor(wr.percent),
                    }}>
                      {wr.percent}%
                    </span>
                  </div>
                  <div style={{ fontSize: '10px', color: '#94a3b8' }}>
                    {wr.totalCompleted}/{wr.totalActivities}
                  </div>
                </button>
              )
            })}
          </div>
          </div>

          {/* Week Summary Table */}
          <div style={{
            background: '#fff', borderRadius: '16px', overflowX: 'auto',
            border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
            WebkitOverflowScrolling: 'touch',
          }}>
            <table style={{ width: '100%', minWidth: '520px', borderCollapse: 'collapse', fontSize: '13px' }}>
              <thead>
                <tr style={{ background: '#f8fafc' }}>
                  <th style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 700, color: '#64748b', borderBottom: '1px solid #e2e8f0' }}>
                    {t('actividades.reports.day')}
                  </th>
                  {['Apertura', 'Regular', 'Cierre'].map(s => (
                    <th key={s} style={{ padding: '12px 16px', textAlign: 'center', fontWeight: 700, color: '#64748b', borderBottom: '1px solid #e2e8f0' }}>
                      {shiftEmoji[s]} {shiftLabel[s]}
                    </th>
                  ))}
                  <th style={{ padding: '12px 16px', textAlign: 'center', fontWeight: 700, color: '#64748b', borderBottom: '1px solid #e2e8f0' }}>
                    {t('actividades.reports.total')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {weekReports.map(wr => (
                  <tr key={wr.date} style={{
                    background: wr.date === todayBizDate ? '#fffbeb' : '#fff',
                    borderBottom: '1px solid #f1f5f9',
                  }}>
                    <td style={{ padding: '10px 16px', fontWeight: 600, color: '#1e293b' }}>
                      {getDayNameForDate(wr.date).substring(0, 3)} {new Date(`${wr.date}T12:00:00Z`).getUTCDate()}
                      {wr.date === todayBizDate && <span style={{ marginLeft: '6px', fontSize: '10px', color: '#ea580c', fontWeight: 700 }}>{t('actividades.reports.today')}</span>}
                    </td>
                    {wr.shifts.map(s => (
                      <td key={s.shift} style={{ padding: '10px 16px', textAlign: 'center' }}>
                        <span style={{
                          display: 'inline-block', padding: '3px 10px', borderRadius: '8px',
                          fontSize: '12px', fontWeight: 700,
                          color: getPercentColor(s.percent),
                          background: getPercentBg(s.percent),
                        }}>
                          {s.percent}%
                        </span>
                        <div style={{ fontSize: '10px', color: '#94a3b8', marginTop: '2px' }}>
                          {s.completed}/{s.total}
                        </div>
                      </td>
                    ))}
                    <td style={{ padding: '10px 16px', textAlign: 'center' }}>
                      <span style={{
                        fontSize: '14px', fontWeight: 800,
                        color: getPercentColor(wr.percent),
                      }}>
                        {getPercentEmoji(wr.percent)} {wr.percent}%
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* ─── Weekly Store Ranking (when ALL stores selected) ─── */}
          {selectedStoreId === 'ALL' && weeklyStoreComparison.length > 0 && (
            <div style={{
              marginTop: '24px', background: '#fff', borderRadius: '16px', padding: '24px',
              border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
            }}>
              <h3 style={{ fontSize: '16px', fontWeight: 700, color: '#1e293b', margin: '0 0 16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <TrendingUp size={18} style={{ color: '#ea580c' }} />
                {t('actividades.reports.weekly_store_ranking')}
              </h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {weeklyStoreComparison.map((sc, idx) => (
                  <div key={sc.store.id} style={{
                    display: 'flex', alignItems: 'center', gap: '12px',
                    padding: '10px 14px', borderRadius: '10px',
                    background: idx === 0 ? '#f0fdf4' : idx < 3 ? '#fefce8' : '#f8fafc',
                    border: idx === 0 ? '1px solid #86efac' : '1px solid #e2e8f0',
                  }}>
                    <span style={{
                      width: '28px', height: '28px', borderRadius: '8px', display: 'flex',
                      alignItems: 'center', justifyContent: 'center', fontSize: '13px', fontWeight: 700,
                      background: idx === 0 ? '#dcfce7' : '#f1f5f9',
                      color: idx === 0 ? '#16a34a' : '#64748b',
                    }}>
                      {idx === 0 ? '🏆' : `#${idx + 1}`}
                    </span>
                    <span style={{ flex: 1, fontSize: '14px', fontWeight: 600, color: '#1e293b' }}>
                      {sc.store.name}
                    </span>
                    <div style={{ width: '120px', height: '6px', borderRadius: '99px', background: '#f1f5f9', overflow: 'hidden' }}>
                      <div style={{
                        height: '100%', borderRadius: '99px',
                        background: getPercentColor(sc.percent),
                        width: `${sc.percent}%`,
                      }} />
                    </div>
                    <span style={{
                      fontSize: '14px', fontWeight: 700, color: getPercentColor(sc.percent),
                      minWidth: '45px', textAlign: 'right',
                    }}>
                      {sc.percent}%
                    </span>
                    <span style={{ fontSize: '11px', color: '#94a3b8' }}>
                      {sc.totalCompleted}/{sc.totalActivities}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {/* ═══════════════ OMITTED ACTIVITY PATTERNS (PHASE 3) ═══════════════ */}
      {!loading && !catalogLoading && !catalogError && !reportError && (
        <div style={{
          marginTop: '24px', background: '#fff', borderRadius: '16px', padding: '24px',
          border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
        }}>
          <div style={{ marginBottom: '16px' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 700, color: '#1e293b', margin: '0 0 4px', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <AlertCircle size={18} style={{ color: '#dc2626' }} />
              {t('actividades.reports.omitted_patterns_title')}
            </h3>
            <p style={{ fontSize: '12px', color: '#64748b', margin: 0 }}>
              {t('actividades.reports.omitted_patterns_subtitle')}
            </p>
          </div>
          {omittedPatterns.length === 0 ? (
            <div style={{
              padding: '16px', borderRadius: '12px', background: '#f0fdf4',
              border: '1px solid #86efac', color: '#166534', fontSize: '14px', fontWeight: 600,
              textAlign: 'center',
            }}>
              🎉 {t('actividades.reports.no_omitted_activities')}
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 260px), 1fr))', gap: '10px' }}>
              {omittedPatterns.map((op, idx) => (
                <div key={op.id} style={{
                  display: 'flex', alignItems: 'center', gap: '10px',
                  padding: '10px 12px', borderRadius: '10px',
                  background: '#fef2f2', border: '1px solid #fecaca',
                }}>
                  <span style={{
                    width: '26px', height: '26px', borderRadius: '7px',
                    background: '#fee2e2', color: '#b91c1c',
                    fontSize: '12px', fontWeight: 700, display: 'flex',
                    alignItems: 'center', justifyContent: 'center', flexShrink: 0,
                  }}>
                    #{idx + 1}
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: '13px', fontWeight: 600, color: '#7f1d1d', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {op.activity}
                    </div>
                    <div style={{ fontSize: '11px', color: '#b91c1c', marginTop: '2px' }}>
                      {shiftEmoji[op.shift]} {shiftLabel[op.shift]} {op.start_time ? `· ${op.start_time}` : ''}
                    </div>
                  </div>
                  <span style={{
                    fontSize: '12px', fontWeight: 700, color: '#dc2626',
                    background: '#fff', border: '1px solid #fca5a5',
                    borderRadius: '99px', padding: '2px 8px', flexShrink: 0,
                  }}>
                    {op.count} {t('actividades.reports.omitted_times')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ─── Subcomponents ─────────────────────────────────────────────────────────────
function StatPill({ icon, color, label, value }: { icon: React.ReactNode; color: string; label: string; value: string }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: '8px',
      padding: '8px 14px', borderRadius: '10px',
      background: `${color}08`, border: `1px solid ${color}20`,
    }}>
      <span style={{ color }}>{icon}</span>
      <div>
        <div style={{ fontSize: '18px', fontWeight: 700, color, lineHeight: 1 }}>{value}</div>
        <div style={{ fontSize: '10px', color: '#94a3b8', fontWeight: 500 }}>{label}</div>
      </div>
    </div>
  )
}
