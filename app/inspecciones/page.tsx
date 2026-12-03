'use client'

/**
 * @module app/inspecciones/page
 * @description Panel ejecutivo y operativo del módulo de Inspecciones de Supervisor (`/inspecciones`)
 *              para Tacos Gavilan bajo el estándar visual nativo SM TEG (claro limpio + Dark Mode real).
 * @businessRules
 * - Acceso autorizado para `admin`, `supervisor`, `regional_manager`, `manager` (`gerente`/`general_manager`) y `auditor`.
 * - Consume exclusivamente `GET /api/inspections` (proyección escalar explícita sin truncamiento de 1,000 filas) y `DELETE /api/inspections/[id]`.
 * - Interruptor territorial para `supervisor`: `'mine'` (Mis tiendas, predeterminado) o `'all'` (Todas las tiendas).
 * - Botón `+ Nueva Inspección` visible únicamente cuando `canCreate` (`admin`/`supervisor`/`regional_manager`).
 * - Semáforo unificado `87 / 70` (Verde >= 87%, Ámbar 70–86%, Rojo < 70%) y día laboral `America/Los_Angeles` (6:00 AM–5:59 AM).
 * - Tres pestañas integradas: `Historial y Hallazgos`, `Cobertura de Ruta` (15 sucursales) y `Resumen` (8 secciones por sucursal/supervisor).
 * - Exportación limpia a CSV Excel (UTF-8 BOM) e impresión PDF (`window.print()`).
 * @dataFlow
 * - `GET /api/inspections` (con `Authorization: Bearer` + `credentials: 'include'` + `AbortController`) -> KPIs, tabla/tarjetas,
 *   Cobertura de Ruta y Resumen -> `ChecklistReviewModal` (carga de detalle bajo demanda vía `GET /api/inspections/[id]`).
 * @notes
 * - [2026-12-03] Rediseño integral Fase 2A + adaptación móvil 360px–430px: filtros colapsables en móvil,
 *   pestañas 3-col visibles, KPIs compactos, tarjetas móviles en Resumen, paginación móvil y cero diálogos nativos.
 */

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import {
  AlertTriangle,
  BarChart3,
  Building2,
  Camera,
  Car,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Clock,
  Edit,
  Eye,
  FileSpreadsheet,
  History,
  MapPin,
  MessageCircleMore,
  Navigation,
  Plus,
  Printer,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  UserCheck,
  X,
  XCircle,
} from 'lucide-react'
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import ChecklistReviewModal from '@/components/ChecklistReviewModal'
import SurpriseLoader from '@/components/SurpriseLoader'
import UsDateInput from '@/components/ui/UsDateInput'
import { clearClientAuthSession } from '@/lib/tablet-cache-cleaner'
import { getEmbeddableImageUrl } from '@/lib/imageUtils'
import { canEditChecklist, getStatusColor } from '@/lib/checklistPermissions'
import {
  calculateInspectionDuration,
  formatInspectionDate,
  formatInspectionTime12h,
  getInspectionRoleCapabilities,
  getInspectionScoreStyles,
  getLABusinessDateISO,
  getLAShift,
  shiftIsoDateDays,
  type InspectionSectionScoreColumn,
} from '@/lib/inspection-helpers'
import { getTranslatedSupervisor } from '@/lib/supervisor-translations'
import { formatStoreDisplayName } from '@/lib/store-display'
import { useLanguage } from '@/lib/i18n'

// ============================================================================
// TYPES (Exact API contract from GET /api/inspections)
// ============================================================================

interface InspectionListItem {
  id: number
  store_id: number
  store_name: string
  store_code: string | null
  inspector_id: number
  supervisor_name: string
  supervisor_display_name: string
  inspection_date: string
  inspection_time: string | null
  start_time: string | null
  end_time: string | null
  duration: string | null
  shift: string | null
  overall_score: number | null
  service_score: number | null
  meat_score: number | null
  food_score: number | null
  tortilla_score: number | null
  cleaning_score: number | null
  log_score: number | null
  grooming_score: number | null
  equipment_score: number | null
  findings_count: number
  failed_items_count: number
  partial_items_count: number
  correction_status: 'none' | 'action_required' | 'corrected' | 'verified' | string
  correction_notes: string | null
  correction_photos: string[]
  corrected_by: number | null
  corrected_at: string | null
  estatus_admin: string
  reviso_admin: string | null
  comentarios_admin: string | null
  fecha_revision_admin: string | null
  observaciones: string | null
  photos: string[]
  photos_count: number
  inspector_photo_url: string | null
  comments_count: number
  notificaciones_enviadas: boolean
  created_at: string
  updated_at: string
}

interface InspectionPagination {
  page: number
  pageSize: number
  totalCount: number
  totalPages: number
}

interface InspectionStats {
  total: number
  avgScore: number
  actionRequired: number
  corrected: number
  completed: number
  pending: number
  approved: number
  rejected: number
  below87: number
}

interface CoverageStoreRow {
  storeId: number
  storeCode: string | null
  storeName: string
  supervisorId: number | null
  supervisorName: string | null
  lastInspectionId: number | null
  lastInspectionDate: string | null
  lastScore: number | null
  lastFindingsCount: number
  daysSinceLastVisit: number | null
  visitedToday: boolean
  visitsLast7Days: number
  openActionCount: number
}

interface SummaryAggregateRow {
  id: number
  name: string
  visits: number
  avgScore: number | null
  avgDurationMin: number | null
  openActions: number
  findingsTotal: number
  sectionAverages: Record<InspectionSectionScoreColumn, number | null>
}

interface InspectionsMeta {
  todayBusinessDate: string
  scope: 'mine' | 'all'
  stores: Array<{
    id: number
    code: string | null
    name: string
    supervisor_id: number | null
    latitude?: number | null
    longitude?: number | null
  }>
  supervisors: Array<{
    id: number
    full_name: string
    role: string
  }>
  userRole: string
  userId: number | null
  assignedStoreIds: number[]
  canCreate: boolean
  canReview: boolean
  canDelete: boolean
}

interface InspectionsApiResponse {
  items: InspectionListItem[]
  pagination: InspectionPagination
  stats: InspectionStats
  coverage?: CoverageStoreRow[]
  summary?: {
    byStore: SummaryAggregateRow[]
    bySupervisor: SummaryAggregateRow[]
  }
  meta: InspectionsMeta
}

type ActiveTab = 'history' | 'coverage' | 'summary'

const ALLOWED_VIEW_ROLES = [
  'admin',
  'administrador',
  'supervisor',
  'regional_manager',
  'manager',
  'gerente',
  'general_manager',
  'auditor',
]

const PAGE_SIZE = 20

const SECTION_COLUMNS: ReadonlyArray<{
  key: InspectionSectionScoreColumn
  esTitle: string
  shortEs: string
  shortEn: string
}> = [
  { key: 'service_score', esTitle: 'Servicio al Cliente', shortEs: 'Servicio', shortEn: 'Service' },
  { key: 'meat_score', esTitle: 'Procedimiento de Carnes', shortEs: 'Carnes', shortEn: 'Meats' },
  { key: 'food_score', esTitle: 'Preparación de Alimentos', shortEs: 'Alimentos', shortEn: 'Food' },
  { key: 'tortilla_score', esTitle: 'Seguimiento a Tortillas', shortEs: 'Tortillas', shortEn: 'Tortillas' },
  { key: 'cleaning_score', esTitle: 'Limpieza General y Baños', shortEs: 'Limpieza', shortEn: 'Cleaning' },
  { key: 'log_score', esTitle: 'Checklists y Bitácoras', shortEs: 'Bitácoras', shortEn: 'Logs' },
  { key: 'grooming_score', esTitle: 'Aseo Personal', shortEs: 'Personal', shortEn: 'Grooming' },
  { key: 'equipment_score', esTitle: 'Equipo/Estaciones', shortEs: 'Equipo', shortEn: 'Equip.' },
]

function buildAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token) headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}

function escapeCsvCell(val: unknown): string {
  const str = val === null || val === undefined ? '' : String(val)
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function formatDurationMinutesLabel(mins: number | null | undefined): string {
  if (mins === null || mins === undefined || !Number.isFinite(mins)) return '—'
  const rounded = Math.round(mins)
  if (rounded >= 60) {
    const h = Math.floor(rounded / 60)
    const m = rounded % 60
    return `${h}h ${m}m`
  }
  return `${rounded} min`
}

function toModalChecklist(item: InspectionListItem) {
  return {
    ...item,
    checklist_type: 'supervisor',
    checklist_date: item.inspection_date || item.created_at,
    score: item.overall_score,
    supervisor_name: item.supervisor_display_name || item.supervisor_name,
    photo_urls: item.photos || [],
    has_comments: (item.comments_count || 0) > 0,
  }
}

// ============================================================================
// MAIN PAGE CONTENT
// ============================================================================

function InspeccionesContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { t, language } = useLanguage()
  const { user } = useAuth()

  const roleCaps = useMemo(() => getInspectionRoleCapabilities(user), [user])
  const isSupervisor = roleCaps.normalizedRole === 'supervisor'

  // URL deep-link parameters
  const urlOpenId = searchParams.get('openId') || searchParams.get('id')
  const urlStoreParam = searchParams.get('store') || searchParams.get('storeId')
  const urlInspectorIdParam = searchParams.get('inspector_id') || searchParams.get('supervisorId')
  const urlUserParam = searchParams.get('user')
  const urlStartDateParam = searchParams.get('startDate')
  const urlEndDateParam = searchParams.get('endDate')
  const urlStatusParam = searchParams.get('status')
  const urlTabParam = searchParams.get('tab')
  const urlScopeParam = searchParams.get('scope')

  // Tabs
  const [activeTab, setActiveTab] = useState<ActiveTab>(() => {
    if (urlTabParam === 'coverage' || urlTabParam === 'summary' || urlTabParam === 'history') {
      return urlTabParam
    }
    return 'history'
  })

  // Scope & Filters
  const [scope, setScope] = useState<'mine' | 'all'>(() => {
    if (urlScopeParam === 'all' || urlScopeParam === 'mine') return urlScopeParam
    // If navigating directly with a specific store or inspector from dashboard/alerts, open 'all' so filter isn't hidden
    if (urlStoreParam || urlInspectorIdParam || urlUserParam) return 'all'
    return roleCaps.defaultScope
  })
  const [scopeInitialized, setScopeInitialized] = useState(false)

  const [storeFilter, setStoreFilter] = useState<string>(() => {
    if (urlStoreParam && /^\d+$/.test(urlStoreParam.trim())) return urlStoreParam.trim()
    return 'all'
  })
  const [supervisorFilter, setSupervisorFilter] = useState<string>(() => {
    if (urlInspectorIdParam && /^\d+$/.test(urlInspectorIdParam.trim())) return urlInspectorIdParam.trim()
    return 'all'
  })
  const [shiftFilter, setShiftFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<string>(() => urlStatusParam || 'all')
  const [scoreBandFilter, setScoreBandFilter] = useState<string>('all')
  const [startDateFilter, setStartDateFilter] = useState<string>(() => urlStartDateParam || '')
  const [endDateFilter, setEndDateFilter] = useState<string>(() => urlEndDateParam || '')
  const [searchInput, setSearchInput] = useState<string>('')
  const [debouncedSearch, setDebouncedSearch] = useState<string>('')
  const [page, setPage] = useState<number>(1)

  // Coverage local quick filter
  const [coverageOnlyPendingToday, setCoverageOnlyPendingToday] = useState<boolean>(false)

  // API state
  const [items, setItems] = useState<InspectionListItem[]>([])
  const [pagination, setPagination] = useState<InspectionPagination>({
    page: 1,
    pageSize: PAGE_SIZE,
    totalCount: 0,
    totalPages: 1,
  })
  const [stats, setStats] = useState<InspectionStats>({
    total: 0,
    avgScore: 0,
    actionRequired: 0,
    corrected: 0,
    completed: 0,
    pending: 0,
    approved: 0,
    rejected: 0,
    below87: 0,
  })
  const [coverage, setCoverage] = useState<CoverageStoreRow[]>([])
  const [summary, setSummary] = useState<{
    byStore: SummaryAggregateRow[]
    bySupervisor: SummaryAggregateRow[]
  }>({ byStore: [], bySupervisor: [] })
  const [meta, setMeta] = useState<InspectionsMeta | null>(null)

  const [hasLoadedOnce, setHasLoadedOnce] = useState(false)
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [noticeBanner, setNoticeBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  // Mobile collapsible filter panel (< md)
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState<boolean>(false)

  // Inline Delete Confirmation (Admin only)
  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null)
  const [deletingId, setDeletingId] = useState<number | null>(null)

  // Review Modal
  const [selectedInspection, setSelectedInspection] = useState<any>(null)
  const [isModalOpen, setIsModalOpen] = useState(false)

  // Refs for clean async & one-shot URL param consumption
  const abortControllerRef = useRef<AbortController | null>(null)
  const processedDeepLinkIdRef = useRef<string | null>(null)
  const consumedStoreParamRef = useRef<string | null>(null)
  const consumedUserParamRef = useRef<string | null>(null)

  // Sync default scope once `user` hydrates
  useEffect(() => {
    if (!user || scopeInitialized) return
    if (urlScopeParam !== 'all' && urlScopeParam !== 'mine' && !urlStoreParam && !urlInspectorIdParam && !urlUserParam) {
      setScope(roleCaps.defaultScope)
    }
    setScopeInitialized(true)
  }, [user, scopeInitialized, roleCaps.defaultScope, urlScopeParam, urlStoreParam, urlInspectorIdParam, urlUserParam])

  // Debounce search text
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim())
    }, 280)
    return () => clearTimeout(timer)
  }, [searchInput])

  // Reset page to 1 when filters/scope change
  const isFirstFilterRender = useRef(true)
  useEffect(() => {
    if (isFirstFilterRender.current) {
      isFirstFilterRender.current = false
      return
    }
    setPage(1)
  }, [
    scope,
    storeFilter,
    supervisorFilter,
    shiftFilter,
    statusFilter,
    scoreBandFilter,
    startDateFilter,
    endDateFilter,
    debouncedSearch,
  ])

  // Clear ephemeral banner after 4.5s
  useEffect(() => {
    if (!noticeBanner) return
    const timer = setTimeout(() => setNoticeBanner(null), 4500)
    return () => clearTimeout(timer)
  }, [noticeBanner])

  const todayLA = meta?.todayBusinessDate || getLABusinessDateISO()
  const effectiveCanCreate = meta ? meta.canCreate : roleCaps.canCreate
  const effectiveCanDelete = meta ? meta.canDelete : roleCaps.canDelete
  const canAccessMilesIQ = ['admin', 'supervisor', 'regional_manager'].includes(roleCaps.normalizedRole)

  // Main fetch via GET /api/inspections with AbortController
  const fetchInspections = useCallback(
    async (opts?: { forceCoverage?: boolean; forceSummary?: boolean }) => {
      if (!user) return

      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
      const controller = new AbortController()
      abortControllerRef.current = controller

      setLoading(true)
      setErrorMsg(null)

      try {
        const params = new URLSearchParams()
        if (isSupervisor) params.set('scope', scope)
        if (storeFilter !== 'all') params.set('storeId', storeFilter)
        if (supervisorFilter !== 'all') params.set('supervisorId', supervisorFilter)
        if (shiftFilter === 'AM' || shiftFilter === 'PM') params.set('shift', shiftFilter)
        if (statusFilter !== 'all') params.set('status', statusFilter)
        if (scoreBandFilter !== 'all') params.set('scoreBand', scoreBandFilter)
        if (startDateFilter) params.set('startDate', startDateFilter)
        if (endDateFilter) params.set('endDate', endDateFilter)
        if (debouncedSearch) params.set('search', debouncedSearch)
        params.set('page', String(page))
        params.set('pageSize', String(PAGE_SIZE))

        if (activeTab === 'coverage' || opts?.forceCoverage) {
          params.set('includeCoverage', '1')
        }
        if (activeTab === 'summary' || opts?.forceSummary) {
          params.set('includeSummary', '1')
        }

        const res = await fetch(`/api/inspections?${params.toString()}`, {
          method: 'GET',
          credentials: 'include',
          headers: buildAuthHeaders(),
          signal: controller.signal,
        })

        if (res.status === 401) {
          setErrorMsg(t('inspections.alerts.no_access'))
          setTimeout(() => {
            clearClientAuthSession({ reason: 'logout', broadcast: false })
            window.location.href = '/login'
          }, 1500)
          return
        }

        const data = (await res.json().catch(() => null)) as InspectionsApiResponse & { error?: string } | null
        if (!res.ok || !data) {
          throw new Error(data?.error || t('inspections.alerts.load_error'))
        }

        if (controller.signal.aborted) return

        setItems(Array.isArray(data.items) ? data.items : [])
        if (data.pagination) setPagination(data.pagination)
        if (data.stats) setStats(data.stats)
        if (Array.isArray(data.coverage)) setCoverage(data.coverage)
        if (data.summary) setSummary(data.summary)
        if (data.meta) {
          setMeta(data.meta)

          // One-shot resolution for ?store=<name> (non-numeric store query param from legacy links)
          if (
            urlStoreParam &&
            !/^\d+$/.test(urlStoreParam.trim()) &&
            consumedStoreParamRef.current !== urlStoreParam
          ) {
            consumedStoreParamRef.current = urlStoreParam
            const cleanTarget = formatStoreDisplayName(urlStoreParam).toLowerCase().trim()
            const matchedStore = data.meta.stores.find(
              (s) =>
                s.name.toLowerCase().trim() === urlStoreParam.toLowerCase().trim() ||
                formatStoreDisplayName(s.name).toLowerCase().trim() === cleanTarget
            )
            if (matchedStore) {
              setStoreFilter(String(matchedStore.id))
            }
          }

          // One-shot resolution for ?user=<name> (prevents permanent supervisor filter trap!)
          if (
            urlUserParam &&
            !urlInspectorIdParam &&
            consumedUserParamRef.current !== urlUserParam
          ) {
            consumedUserParamRef.current = urlUserParam
            const cleanTarget = urlUserParam.toLowerCase().trim()
            const matchedSup = data.meta.supervisors.find(
              (s) =>
                String(s.id) === cleanTarget ||
                s.full_name.toLowerCase().trim() === cleanTarget ||
                s.full_name.toLowerCase().includes(cleanTarget)
            )
            if (matchedSup) {
              setSupervisorFilter(String(matchedSup.id))
            }
          }
        }

        setHasLoadedOnce(true)
      } catch (err: any) {
        if (err?.name === 'AbortError') return
        console.error('Error fetching /api/inspections:', err)
        setErrorMsg(err?.message || t('inspections.alerts.network_error'))
        setHasLoadedOnce(true)
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false)
        }
      }
    },
    [
      user,
      isSupervisor,
      scope,
      storeFilter,
      supervisorFilter,
      shiftFilter,
      statusFilter,
      scoreBandFilter,
      startDateFilter,
      endDateFilter,
      debouncedSearch,
      page,
      activeTab,
      urlStoreParam,
      urlUserParam,
      urlInspectorIdParam,
      t,
    ]
  )

  useEffect(() => {
    if (user && scopeInitialized) {
      fetchInspections()
    }
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
    }
  }, [user, scopeInitialized, fetchInspections])

  // One-shot deep-link modal opening for ?openId= / ?id= (prevents infinite reopen loop!)
  const openInspectionById = useCallback(
    async (inspectionId: number | string) => {
      const idStr = String(inspectionId)
      const inList = items.find((i) => String(i.id) === idStr)
      if (inList) {
        setSelectedInspection(toModalChecklist(inList))
        setIsModalOpen(true)
        return
      }

      try {
        const res = await fetch(`/api/inspections/${encodeURIComponent(idStr)}`, {
          method: 'GET',
          credentials: 'include',
          headers: buildAuthHeaders(),
          signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) return
        const payload = await res.json().catch(() => null)
        if (payload?.inspection) {
          setSelectedInspection(toModalChecklist(payload.inspection))
          setIsModalOpen(true)
        }
      } catch (err) {
        console.warn('Could not fetch deep-linked inspection:', err)
      }
    },
    [items]
  )

  useEffect(() => {
    if (!user || !hasLoadedOnce || !urlOpenId) return
    if (processedDeepLinkIdRef.current === urlOpenId) return
    processedDeepLinkIdRef.current = urlOpenId
    openInspectionById(urlOpenId)
  }, [user, hasLoadedOnce, urlOpenId, openInspectionById])

  const handleCloseModal = () => {
    setIsModalOpen(false)
    // Clean ?openId / ?id from browser URL without triggering full reload
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href)
      if (url.searchParams.has('openId') || url.searchParams.has('id')) {
        url.searchParams.delete('openId')
        url.searchParams.delete('id')
        const nextUrl = `${url.pathname}${url.searchParams.toString() ? `?${url.searchParams.toString()}` : ''}`
        window.history.replaceState({}, '', nextUrl)
      }
    }
  }

  // Row-level permission check for Edit button (only shown when genuinely allowed)
  const canEditRow = useCallback(
    (item: InspectionListItem): boolean => {
      if (!user) return false
      if (roleCaps.normalizedRole === 'admin') return true
      if (!roleCaps.canEditOwn) return false
      const perm = canEditChecklist(
        item.inspection_date || item.created_at,
        user.role,
        item.inspector_id,
        user.id,
        item.estatus_admin
      )
      return perm.canEdit
    },
    [user, roleCaps]
  )

  const handleDeleteInspection = async (inspectionId: number) => {
    if (!effectiveCanDelete || deletingId !== null) return
    setDeletingId(inspectionId)
    try {
      const res = await fetch(`/api/inspections/${inspectionId}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: buildAuthHeaders(),
        signal: AbortSignal.timeout(15_000),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data?.error || t('inspections.alerts.action_error'))
      }
      setPendingDeleteId(null)
      setNoticeBanner({ type: 'success', text: t('inspections.actions.delete_success') })
      fetchInspections()
    } catch (err: any) {
      setNoticeBanner({ type: 'error', text: err?.message || t('inspections.alerts.action_error') })
    } finally {
      setDeletingId(null)
    }
  }

  // Date preset helpers (America/Los_Angeles business date)
  const activeDatePreset = useMemo(() => {
    if (!startDateFilter || !endDateFilter) return null
    if (startDateFilter === todayLA && endDateFilter === todayLA) return 'today'
    if (endDateFilter === todayLA && startDateFilter === shiftIsoDateDays(todayLA, -6)) return '7d'
    if (endDateFilter === todayLA && startDateFilter === shiftIsoDateDays(todayLA, -13)) return '14d'
    if (endDateFilter === todayLA && startDateFilter === shiftIsoDateDays(todayLA, -29)) return '30d'
    if (endDateFilter === todayLA && startDateFilter === `${todayLA.slice(0, 7)}-01`) return 'month'
    return null
  }, [startDateFilter, endDateFilter, todayLA])

  const applyDatePreset = (preset: 'today' | '7d' | '14d' | '30d' | 'month') => {
    if (preset === 'today') {
      setStartDateFilter(todayLA)
      setEndDateFilter(todayLA)
    } else if (preset === '7d') {
      setStartDateFilter(shiftIsoDateDays(todayLA, -6))
      setEndDateFilter(todayLA)
    } else if (preset === '14d') {
      setStartDateFilter(shiftIsoDateDays(todayLA, -13))
      setEndDateFilter(todayLA)
    } else if (preset === '30d') {
      setStartDateFilter(shiftIsoDateDays(todayLA, -29))
      setEndDateFilter(todayLA)
    } else if (preset === 'month') {
      setStartDateFilter(`${todayLA.slice(0, 7)}-01`)
      setEndDateFilter(todayLA)
    }
  }

  const activeAdvancedFiltersCount = useMemo(() => {
    let count = 0
    if (storeFilter !== 'all') count += 1
    if (supervisorFilter !== 'all') count += 1
    if (shiftFilter !== 'all') count += 1
    if (statusFilter !== 'all') count += 1
    if (scoreBandFilter !== 'all') count += 1
    if (startDateFilter || endDateFilter) count += 1
    return count
  }, [storeFilter, supervisorFilter, shiftFilter, statusFilter, scoreBandFilter, startDateFilter, endDateFilter])

  const hasActiveFilters = Boolean(activeAdvancedFiltersCount > 0 || searchInput.trim())

  const handleClearFilters = () => {
    setStoreFilter('all')
    setSupervisorFilter('all')
    setShiftFilter('all')
    setStatusFilter('all')
    setScoreBandFilter('all')
    setStartDateFilter('')
    setEndDateFilter('')
    setSearchInput('')
    setDebouncedSearch('')
    setPage(1)
  }

  // Export CSV (UTF-8 BOM — works cleanly for History, Coverage, or Summary!)
  const handleExportCsv = () => {
    let lines: string[] = []
    let filename = `tacos_gavilan_inspecciones_${todayLA}.csv`

    if (activeTab === 'summary' && summary.byStore.length > 0) {
      filename = `tacos_gavilan_resumen_inspecciones_${todayLA}.csv`
      const headers = [
        t('inspections.table.store'),
        t('inspections.summary.visits'),
        t('inspections.summary.avg_score'),
        t('inspections.summary.avg_duration'),
        t('inspections.summary.open_findings'),
        ...SECTION_COLUMNS.map((s) => getTranslatedSupervisor(s.esTitle, language)),
      ]
      lines = [headers.map(escapeCsvCell).join(',')]
      for (const row of summary.byStore) {
        lines.push(
          [
            row.name,
            row.visits,
            row.avgScore !== null ? `${row.avgScore}%` : 'N/A',
            formatDurationMinutesLabel(row.avgDurationMin),
            row.openActions,
            ...SECTION_COLUMNS.map((c) => {
              const v = row.sectionAverages?.[c.key]
              return v !== null && v !== undefined ? `${v}%` : 'N/A'
            }),
          ]
            .map(escapeCsvCell)
            .join(',')
        )
      }
    } else if (activeTab === 'coverage' && coverage.length > 0) {
      filename = `tacos_gavilan_cobertura_ruta_${todayLA}.csv`
      const headers = [
        t('inspections.table.store'),
        t('inspections.coverage.assigned_to'),
        t('inspections.coverage.visited_today'),
        t('inspections.coverage.last_visit'),
        t('inspections.coverage.visits_7d'),
        t('inspections.coverage.last_score'),
        t('inspections.coverage.open_actions'),
      ]
      lines = [headers.map(escapeCsvCell).join(',')]
      for (const row of coverage) {
        lines.push(
          [
            row.storeName,
            row.supervisorName || t('inspections.coverage.unassigned'),
            row.visitedToday ? t('inspections.coverage.visited_today') : t('inspections.coverage.not_visited_today'),
            row.lastInspectionDate || t('inspections.coverage.never_visited'),
            row.visitsLast7Days,
            row.lastScore !== null ? `${row.lastScore}%` : 'N/A',
            row.openActionCount,
          ]
            .map(escapeCsvCell)
            .join(',')
        )
      }
    } else {
      if (items.length === 0) {
        setNoticeBanner({ type: 'error', text: t('inspections.export.export_empty') })
        return
      }
      const headers = [
        'ID',
        t('inspections.table.store'),
        t('inspections.table.supervisor'),
        t('inspections.table.date'),
        t('inspections.table.shift'),
        t('inspections.table.duration'),
        t('inspections.table.score'),
        t('inspections.table.findings'),
        t('inspections.table.correction'),
        t('inspections.table.status'),
        t('inspections.table.reviewed_by'),
        t('inspections.table.evidence'),
      ]
      lines = [headers.map(escapeCsvCell).join(',')]
      for (const item of items) {
        const displayShift = item.shift || getLAShift(item.start_time || item.inspection_time || item.created_at)
        const displayDur = item.duration || calculateInspectionDuration(item.start_time, item.end_time)
        lines.push(
          [
            item.id,
            item.store_name,
            item.supervisor_display_name || item.supervisor_name,
            item.inspection_date,
            displayShift,
            displayDur,
            item.overall_score !== null ? `${item.overall_score}%` : 'N/A',
            item.findings_count,
            t(`status.${item.correction_status || 'none'}`),
            t(`status.${(item.estatus_admin || 'pendiente').toLowerCase().trim()}`),
            item.reviso_admin || '',
            item.photos_count,
          ]
            .map(escapeCsvCell)
            .join(',')
        )
      }
    }

    const csv = `\uFEFF${lines.join('\r\n')}`
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    setNoticeBanner({ type: 'success', text: t('inspections.export.export_success') })
  }

  // Coverage stats & filtered cards
  const coverageSummary = useMemo(() => {
    const totalStores = coverage.length
    const visitedTodayCount = coverage.filter((c) => c.visitedToday).length
    const openActionsTotal = coverage.reduce((acc, c) => acc + (c.openActionCount || 0), 0)
    return {
      totalStores,
      visitedTodayCount,
      pendingTodayCount: Math.max(0, totalStores - visitedTodayCount),
      openActionsTotal,
    }
  }, [coverage])

  const filteredCoverage = useMemo(() => {
    if (!coverageOnlyPendingToday) return coverage
    return coverage.filter((c) => !c.visitedToday)
  }, [coverage, coverageOnlyPendingToday])

  // Bug-free pagination window (1-based, ZERO duplicate keys!)
  const pageNumbers = useMemo(() => {
    const totalPages = Math.max(1, pagination.totalPages)
    const windowCount = Math.min(5, totalPages)
    const windowStart = Math.max(1, Math.min(page - 2, totalPages - windowCount + 1))
    return Array.from({ length: windowCount }, (_, i) => windowStart + i)
  }, [page, pagination.totalPages])

  // Status badge helper (handles correction_status + estatus_admin cleanly)
  const renderCorrectionBadge = (corrStatus: string) => {
    const norm = (corrStatus || 'none').toLowerCase().trim()
    if (norm === 'action_required') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold border bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800">
          <AlertTriangle className="w-3 h-3 shrink-0" />
          {t('status.action_required')}
        </span>
      )
    }
    if (norm === 'corrected') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold border bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800">
          <Clock className="w-3 h-3 shrink-0" />
          {t('status.corrected')}
        </span>
      )
    }
    if (norm === 'verified') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold border bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800">
          <CheckCircle2 className="w-3 h-3 shrink-0" />
          {t('status.verified')}
        </span>
      )
    }
    return null
  }

  const getRelativeVisitLabel = (daysSince: number | null) => {
    if (daysSince === null || daysSince === undefined) return t('inspections.coverage.never_visited')
    if (daysSince === 0) return t('inspections.coverage.today_label')
    if (daysSince === 1) return t('inspections.coverage.yesterday_label')
    return t('inspections.coverage.days_ago', { n: daysSince })
  }

  // Initial full-screen loader ONLY before first response arrives
  if (!hasLoadedOnce && loading) {
    return <SurpriseLoader />
  }

  const avgScoreStyles = getInspectionScoreStyles(stats.total > 0 ? stats.avgScore : null)
  const storesOptions = meta?.stores || []
  const supervisorsOptions = meta?.supervisors || []
  const showStoreSelect = !roleCaps.isStoreScopedManager || storesOptions.length > 1
  const newInspectionHref =
    storeFilter !== 'all' && /^\d+$/.test(storeFilter)
      ? `/inspecciones/nueva?storeId=${storeFilter}`
      : '/inspecciones/nueva'

  return (
    <div className="w-full min-w-0 font-sans">
      <div className="max-w-7xl mx-auto px-3 sm:px-4 lg:px-0 py-3 lg:py-0 pb-6 space-y-4 sm:space-y-5 print:px-0 print:py-0">
        {/* 1. CABECERA LIMPIA SM TEG */}
        <header className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3 sm:gap-4 border-b border-slate-200 dark:border-slate-800 pb-4 sm:pb-5">
          <div className="flex items-start gap-3 min-w-0">
            <span className="p-2 sm:p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-900/60 shadow-2xs shrink-0 mt-0.5 print:hidden">
              <ClipboardCheck className="w-5 h-5" />
            </span>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl md:text-2xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight">
                {t('inspections.title')}
              </h1>
              <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5 line-clamp-2 sm:line-clamp-none">
                {t('inspections.subtitle')}
              </p>
              <p className="hidden print:block text-[11px] text-slate-500 mt-1">
                Tacos Gavilan • {startDateFilter || '—'} → {endDateFilter || todayLA}
              </p>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 w-full xl:w-auto min-w-0 print:hidden">
            {effectiveCanCreate && (
              <button
                type="button"
                onClick={() => router.push(newInspectionHref)}
                className="w-full sm:w-auto min-h-[46px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-bold shadow-sm transition-colors cursor-pointer"
              >
                <Plus className="w-4 h-4 shrink-0" />
                <span>{t('inspections.new_inspection')}</span>
              </button>
            )}

            <div className="flex items-center gap-2 w-full sm:w-auto min-w-0">
              {canAccessMilesIQ && (
                <button
                  type="button"
                  onClick={() => router.push('/miles')}
                  className="flex-1 sm:flex-none min-w-0 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs sm:text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
                >
                  <Car className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                  <span className="truncate">{t('inspections.open_milesiq')}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => fetchInspections()}
                disabled={loading}
                aria-label={t('inspections.filters.refresh')}
                title={t('inspections.filters.refresh')}
                className="min-h-[44px] min-w-[44px] shrink-0 inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0 ${loading ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">{t('inspections.filters.refresh')}</span>
              </button>

              <button
                type="button"
                onClick={handleExportCsv}
                disabled={loading}
                aria-label={t('inspections.export.excel_csv')}
                title={t('inspections.export.excel_csv')}
                className="min-h-[44px] min-w-[44px] shrink-0 inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="hidden sm:inline">{t('inspections.export.excel_csv')}</span>
              </button>

              <button
                type="button"
                onClick={() => window.print()}
                disabled={loading}
                aria-label={t('inspections.export.print_pdf')}
                title={t('inspections.export.print_pdf')}
                className="min-h-[44px] min-w-[44px] shrink-0 inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <Printer className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                <span className="hidden sm:inline">{t('inspections.export.print_pdf')}</span>
              </button>
            </div>
          </div>
        </header>

        {/* BANNERS DE ESTADO / ERROR (Visible en Desktop y Móvil) */}
        {errorMsg && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 px-4 py-3 rounded-xl text-sm font-semibold print:hidden">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => fetchInspections()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 text-xs font-bold hover:bg-red-50 dark:hover:bg-red-950/60 transition-colors cursor-pointer self-start sm:self-auto"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{t('inspections.filters.refresh')}</span>
            </button>
          </div>
        )}

        {noticeBanner && (
          <div
            className={`flex items-center justify-between gap-3 px-4 py-3 rounded-xl border text-sm font-semibold print:hidden ${
              noticeBanner.type === 'success'
                ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
            }`}
          >
            <div className="flex items-center gap-2">
              {noticeBanner.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <XCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{noticeBanner.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setNoticeBanner(null)}
              aria-label={t('common.close')}
              className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* 2. TARJETAS KPI CLICKEABLES (Compactas en móvil 3x2, 6 cols en desktop) */}
        <section className="grid grid-cols-3 lg:grid-cols-6 gap-2 sm:gap-3">
          {/* Total */}
          <button
            type="button"
            onClick={() => {
              setStatusFilter('all')
              setScoreBandFilter('all')
              setActiveTab('history')
            }}
            className={`text-left bg-white dark:bg-slate-900 rounded-xl border p-2.5 sm:p-4 shadow-2xs transition-all cursor-pointer min-w-0 ${
              statusFilter === 'all' && scoreBandFilter === 'all' && activeTab === 'history'
                ? 'border-red-300 dark:border-red-700 ring-1 ring-red-500/20 border-l-4 border-l-red-600'
                : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 border-l-4 border-l-slate-400 dark:border-l-slate-600'
            }`}
          >
            <p className="text-[10px] sm:text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 leading-tight truncate">
              {t('inspections.stats.total')}
            </p>
            <p className="text-lg sm:text-2xl font-bold text-slate-900 dark:text-white mt-0.5 sm:mt-1 tabular-nums">
              {stats.total.toLocaleString('en-US')}
            </p>
          </button>

          {/* Promedio (Semáforo 87/70) */}
          <button
            type="button"
            onClick={() => {
              setScoreBandFilter((prev) => (prev === 'below87' ? 'all' : 'below87'))
              setActiveTab('history')
            }}
            className={`text-left bg-white dark:bg-slate-900 rounded-xl border p-2.5 sm:p-4 shadow-2xs transition-all cursor-pointer min-w-0 ${
              scoreBandFilter === 'below87'
                ? 'border-amber-400 dark:border-amber-700 ring-1 ring-amber-500/30 border-l-4 border-l-amber-500'
                : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 border-l-4 border-l-emerald-500'
            }`}
          >
            <p className="text-[10px] sm:text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 leading-tight truncate">
              {t('inspections.stats.average')}
            </p>
            <div className="flex flex-wrap items-baseline justify-between gap-x-1 gap-y-0.5 mt-0.5 sm:mt-1">
              <p className={`text-lg sm:text-2xl font-bold tabular-nums ${avgScoreStyles.textClass}`}>
                {stats.total > 0 ? `${stats.avgScore}%` : '—'}
              </p>
              {stats.below87 > 0 && (
                <span className="text-[10px] font-bold text-red-600 dark:text-red-400 tabular-nums">
                  {stats.below87} &lt;87%
                </span>
              )}
            </div>
          </button>

          {/* Acción Requerida */}
          <button
            type="button"
            onClick={() => {
              setStatusFilter((prev) => (prev === 'action_required' ? 'all' : 'action_required'))
              setActiveTab('history')
            }}
            className={`text-left bg-white dark:bg-slate-900 rounded-xl border p-2.5 sm:p-4 shadow-2xs transition-all cursor-pointer min-w-0 ${
              statusFilter === 'action_required'
                ? 'border-amber-400 dark:border-amber-600 ring-1 ring-amber-500/30 border-l-4 border-l-amber-500'
                : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 border-l-4 border-l-amber-500'
            }`}
          >
            <p className="text-[10px] sm:text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 leading-tight truncate">
              {t('inspections.stats.action_required')}
            </p>
            <p className="text-lg sm:text-2xl font-bold text-amber-700 dark:text-amber-400 mt-0.5 sm:mt-1 tabular-nums">
              {stats.actionRequired.toLocaleString('en-US')}
            </p>
          </button>

          {/* Corregidas por Verificar */}
          <button
            type="button"
            onClick={() => {
              setStatusFilter((prev) => (prev === 'corrected' ? 'all' : 'corrected'))
              setActiveTab('history')
            }}
            className={`text-left bg-white dark:bg-slate-900 rounded-xl border p-2.5 sm:p-4 shadow-2xs transition-all cursor-pointer min-w-0 ${
              statusFilter === 'corrected'
                ? 'border-blue-400 dark:border-blue-600 ring-1 ring-blue-500/30 border-l-4 border-l-blue-500'
                : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 border-l-4 border-l-blue-500'
            }`}
          >
            <p className="text-[10px] sm:text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 leading-tight truncate">
              {t('inspections.stats.corrected')}
            </p>
            <p className="text-lg sm:text-2xl font-bold text-blue-700 dark:text-blue-400 mt-0.5 sm:mt-1 tabular-nums">
              {stats.corrected.toLocaleString('en-US')}
            </p>
          </button>

          {/* Completadas */}
          <button
            type="button"
            onClick={() => {
              setStatusFilter((prev) => (prev === 'aprobado' ? 'all' : 'aprobado'))
              setActiveTab('history')
            }}
            className={`text-left bg-white dark:bg-slate-900 rounded-xl border p-2.5 sm:p-4 shadow-2xs transition-all cursor-pointer min-w-0 ${
              statusFilter === 'aprobado'
                ? 'border-emerald-400 dark:border-emerald-600 ring-1 ring-emerald-500/30 border-l-4 border-l-emerald-600'
                : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 border-l-4 border-l-emerald-500'
            }`}
          >
            <p className="text-[10px] sm:text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 leading-tight truncate">
              {t('inspections.stats.completed')}
            </p>
            <p className="text-lg sm:text-2xl font-bold text-emerald-700 dark:text-emerald-400 mt-0.5 sm:mt-1 tabular-nums">
              {stats.completed.toLocaleString('en-US')}
            </p>
          </button>

          {/* Rechazadas */}
          <button
            type="button"
            onClick={() => {
              setStatusFilter((prev) => (prev === 'rechazado' ? 'all' : 'rechazado'))
              setActiveTab('history')
            }}
            className={`text-left bg-white dark:bg-slate-900 rounded-xl border p-2.5 sm:p-4 shadow-2xs transition-all cursor-pointer min-w-0 ${
              statusFilter === 'rechazado'
                ? 'border-red-400 dark:border-red-600 ring-1 ring-red-500/30 border-l-4 border-l-red-600'
                : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 border-l-4 border-l-red-500'
            }`}
          >
            <p className="text-[10px] sm:text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 leading-tight truncate">
              {t('inspections.stats.rejected')}
            </p>
            <p className="text-lg sm:text-2xl font-bold text-red-700 dark:text-red-400 mt-0.5 sm:mt-1 tabular-nums">
              {stats.rejected.toLocaleString('en-US')}
            </p>
          </button>
        </section>

        {/* 3. PESTAÑAS LIMPIAS (3 columnas 100% visibles en móvil sin recortes) + TOGGLE TERRITORIAL */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 border-b border-slate-200 dark:border-slate-800 print:hidden">
          <nav className="grid grid-cols-3 sm:flex sm:items-center sm:gap-1 -mb-px w-full sm:w-auto" aria-label="Tabs">
            <button
              type="button"
              onClick={() => setActiveTab('history')}
              className={`min-h-[44px] inline-flex items-center justify-center sm:justify-start gap-1.5 sm:gap-2 px-1.5 sm:px-4 py-2.5 sm:py-3 text-xs sm:text-sm font-bold whitespace-nowrap border-b-2 transition-colors cursor-pointer ${
                activeTab === 'history'
                  ? 'border-red-600 text-red-600 dark:text-red-400'
                  : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <History className="w-4 h-4 shrink-0" />
              <span className="sm:hidden">{t('inspections.tabs.history_short')}</span>
              <span className="hidden sm:inline">{t('inspections.tabs.history')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('coverage')}
              className={`min-h-[44px] inline-flex items-center justify-center sm:justify-start gap-1.5 sm:gap-2 px-1.5 sm:px-4 py-2.5 sm:py-3 text-xs sm:text-sm font-bold whitespace-nowrap border-b-2 transition-colors cursor-pointer ${
                activeTab === 'coverage'
                  ? 'border-red-600 text-red-600 dark:text-red-400'
                  : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <MapPin className="w-4 h-4 shrink-0" />
              <span className="sm:hidden">{t('inspections.tabs.coverage_short')}</span>
              <span className="hidden sm:inline">{t('inspections.tabs.coverage')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('summary')}
              className={`min-h-[44px] inline-flex items-center justify-center sm:justify-start gap-1.5 sm:gap-2 px-1.5 sm:px-4 py-2.5 sm:py-3 text-xs sm:text-sm font-bold whitespace-nowrap border-b-2 transition-colors cursor-pointer ${
                activeTab === 'summary'
                  ? 'border-red-600 text-red-600 dark:text-red-400'
                  : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              <BarChart3 className="w-4 h-4 shrink-0" />
              <span className="sm:hidden">{t('inspections.tabs.summary_short')}</span>
              <span className="hidden sm:inline">{t('inspections.tabs.summary')}</span>
            </button>
          </nav>

          {/* Toggle territorial exclusivo para supervisores (confirmado por Carlos) */}
          {isSupervisor && (
            <div className="grid grid-cols-2 sm:inline-flex items-center p-1 mb-2 sm:mb-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xs w-full sm:w-auto">
              <button
                type="button"
                onClick={() => {
                  setScope('mine')
                  setStoreFilter('all')
                }}
                className={`min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  scope === 'mine'
                    ? 'bg-red-600 text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {t('inspections.filters.my_stores')}
                {meta?.assignedStoreIds && meta.assignedStoreIds.length > 0
                  ? ` (${meta.assignedStoreIds.length})`
                  : ''}
              </button>
              <button
                type="button"
                onClick={() => setScope('all')}
                className={`min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  scope === 'all'
                    ? 'bg-red-600 text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {t('inspections.filters.all_stores_scope')}
              </button>
            </div>
          )}
        </div>

        {/* 4. BARRA DE FILTROS BLANCA SM TEG (Colapsable en móvil < md, siempre abierta en md+) */}
        {(activeTab === 'history' || activeTab === 'summary') && (
          <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-3 sm:p-4 shadow-2xs space-y-3 print:hidden">
            {/* Barra compacta móvil (< md): Buscador + Botón Filtros (N) + Presets deslizable */}
            <div className="md:hidden space-y-2.5">
              <div className="flex items-center gap-2">
                <div className="relative flex-1 min-w-0">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder={t('inspections.filters.search_placeholder')}
                    className="w-full min-h-[44px] pl-9 pr-8 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                  {searchInput && (
                    <button
                      type="button"
                      onClick={() => setSearchInput('')}
                      aria-label={t('common.clear')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setMobileFiltersOpen((v) => !v)}
                  aria-expanded={mobileFiltersOpen}
                  className={`shrink-0 min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold border transition-colors cursor-pointer ${
                    mobileFiltersOpen || activeAdvancedFiltersCount > 0
                      ? 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-300 dark:border-red-800'
                      : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-700'
                  }`}
                >
                  <SlidersHorizontal className="w-4 h-4 shrink-0" />
                  <span>{t('inspections.filters.toggle_btn')}</span>
                  {activeAdvancedFiltersCount > 0 && (
                    <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-red-600 text-white text-[10px] font-bold tabular-nums">
                      {activeAdvancedFiltersCount}
                    </span>
                  )}
                </button>
              </div>

              <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
                {(
                  [
                    { id: 'today', label: t('inspections.filters.preset_today') },
                    { id: '7d', label: t('inspections.filters.preset_7d') },
                    { id: '14d', label: t('inspections.filters.preset_14d') },
                    { id: '30d', label: t('inspections.filters.preset_30d') },
                    { id: 'month', label: t('inspections.filters.preset_month') },
                  ] as const
                ).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => applyDatePreset(preset.id)}
                    className={`shrink-0 min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                      activeDatePreset === preset.id
                        ? 'bg-red-600 text-white border-red-600 shadow-2xs'
                        : 'bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={handleClearFilters}
                    className="shrink-0 min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 cursor-pointer whitespace-nowrap"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>{t('common.clear')}</span>
                  </button>
                )}
              </div>
            </div>

            {/* Panel completo de filtros (oculto por defecto en < md, siempre visible en md+) */}
            <div className={`${mobileFiltersOpen ? 'block' : 'hidden'} md:block space-y-3.5 pt-2.5 md:pt-0 border-t md:border-t-0 border-slate-100 dark:border-slate-800`}>
              {/* Fila 1: Búsqueda (desktop) + Selectores */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
                {/* Buscador desktop */}
                <div className="hidden md:block lg:col-span-2 min-w-0">
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                    {t('common.search')}
                  </label>
                  <div className="relative">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder={t('inspections.filters.search_placeholder')}
                      className="w-full pl-9 pr-8 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                    />
                    {searchInput && (
                      <button
                        type="button"
                        onClick={() => setSearchInput('')}
                        aria-label={t('common.clear')}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Sucursal */}
                {showStoreSelect && (
                  <div className="lg:col-span-2 min-w-0">
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                      {t('inspections.table.store')}
                    </label>
                    <div className="relative">
                      <Building2 className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <select
                        value={storeFilter}
                        onChange={(e) => setStoreFilter(e.target.value)}
                        className="w-full pl-9 pr-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                      >
                        <option value="all">{t('inspections.filters.all_stores')}</option>
                        {storesOptions
                          .filter((st) =>
                            !isSupervisor ||
                            scope === 'all' ||
                            !meta?.assignedStoreIds?.length ||
                            meta.assignedStoreIds.includes(st.id)
                          )
                          .map((st) => (
                            <option key={st.id} value={st.id}>
                              {st.name}
                            </option>
                          ))}
                      </select>
                    </div>
                  </div>
                )}

                {/* Supervisor */}
                <div className={`min-w-0 ${showStoreSelect ? 'lg:col-span-2' : 'lg:col-span-3'}`}>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                    {t('inspections.table.supervisor')}
                  </label>
                  <div className="relative">
                    <UserCheck className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <select
                      value={supervisorFilter}
                      onChange={(e) => setSupervisorFilter(e.target.value)}
                      className="w-full pl-9 pr-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                    >
                      <option value="all">{t('inspections.filters.all_supervisors')}</option>
                      {supervisorsOptions.map((sup) => (
                        <option key={sup.id} value={sup.id}>
                          {sup.full_name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Turno */}
                <div className="lg:col-span-2 min-w-0">
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                    {t('inspections.table.shift')}
                  </label>
                  <select
                    value={shiftFilter}
                    onChange={(e) => setShiftFilter(e.target.value)}
                    className="w-full pl-3 pr-8 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                  >
                    <option value="all">{t('inspections.filters.all')}</option>
                    <option value="AM">AM</option>
                    <option value="PM">PM</option>
                  </select>
                </div>

                {/* Estado / Seguimiento */}
                <div className="lg:col-span-2 min-w-0">
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                    {t('inspections.table.status')}
                  </label>
                  <select
                    value={statusFilter}
                    onChange={(e) => setStatusFilter(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                  >
                    <option value="all">{t('inspections.filters.all')}</option>
                    <option value="action_required">{t('inspections.filters.action_required')}</option>
                    <option value="corrected">{t('inspections.filters.corrected')}</option>
                    <option value="verified">{t('inspections.filters.verified')}</option>
                    <option value="aprobado">{t('inspections.stats.completed')}</option>
                    <option value="pendiente">{t('inspections.filters.pending')}</option>
                    <option value="rechazado">{t('inspections.filters.rejected')}</option>
                  </select>
                </div>

                {/* Calificación / Hallazgos */}
                <div className={`min-w-0 ${showStoreSelect ? 'lg:col-span-2' : 'lg:col-span-3'}`}>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                    {t('inspections.table.score')}
                  </label>
                  <select
                    value={scoreBandFilter}
                    onChange={(e) => setScoreBandFilter(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                  >
                    <option value="all">{t('inspections.filters.all')}</option>
                    <option value="findings">{t('inspections.filters.with_findings')}</option>
                    <option value="below87">{t('inspections.filters.below_87')}</option>
                  </select>
                </div>
              </div>

              {/* Fila 2: Rango de fechas UsDateInput (1 col <420px -> 0 recorte MM/DD/YYYY) + Presets desktop */}
              <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
                <div className="grid grid-cols-1 min-[420px]:grid-cols-2 sm:flex sm:items-end gap-2.5">
                  <div className="min-w-0 sm:w-40">
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                      {t('inspections.filters.start_date')}
                    </label>
                    <UsDateInput
                      value={startDateFilter}
                      maxDate={endDateFilter || todayLA}
                      onChange={setStartDateFilter}
                      ariaLabel={t('inspections.filters.start_date')}
                      inputClassName="w-full pl-3 pr-9 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500"
                    />
                  </div>
                  <div className="min-w-0 sm:w-40">
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                      {t('inspections.filters.end_date')}
                    </label>
                    <UsDateInput
                      value={endDateFilter}
                      minDate={startDateFilter || undefined}
                      maxDate={todayLA}
                      onChange={setEndDateFilter}
                      ariaLabel={t('inspections.filters.end_date')}
                      popoverAlign="right"
                      inputClassName="w-full pl-3 pr-9 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500"
                    />
                  </div>
                </div>

                <div className="hidden md:flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: 'today', label: t('inspections.filters.preset_today') },
                      { id: '7d', label: t('inspections.filters.preset_7d') },
                      { id: '14d', label: t('inspections.filters.preset_14d') },
                      { id: '30d', label: t('inspections.filters.preset_30d') },
                      { id: 'month', label: t('inspections.filters.preset_month') },
                    ] as const
                  ).map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => applyDatePreset(preset.id)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer ${
                        activeDatePreset === preset.id
                          ? 'bg-red-600 text-white border-red-600 shadow-2xs'
                          : 'bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}

                  {hasActiveFilters && (
                    <button
                      type="button"
                      onClick={handleClearFilters}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 hover:bg-red-100 dark:hover:bg-red-950/50 transition-colors cursor-pointer ml-1"
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>{t('inspections.filters.clear_filters')}</span>
                    </button>
                  )}
                </div>

                {/* Acciones de pie del acordeón móvil */}
                <div className="flex items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 md:hidden">
                  {hasActiveFilters && (
                    <button
                      type="button"
                      onClick={() => {
                        handleClearFilters()
                        setMobileFiltersOpen(false)
                      }}
                      className="flex-1 min-h-[42px] inline-flex items-center justify-center gap-1 px-3 py-2 rounded-xl text-xs font-bold text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>{t('inspections.filters.clear_filters')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setMobileFiltersOpen(false)}
                    className="flex-1 min-h-[42px] inline-flex items-center justify-center px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold shadow-2xs cursor-pointer"
                  >
                    {t('inspections.filters.apply_btn')}
                  </button>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* ================================================================ */}
        {/* TAB 1: HISTORIAL Y HALLAZGOS                                     */}
        {/* ================================================================ */}
        {activeTab === 'history' && (
          <div className={`space-y-4 transition-opacity duration-200 ${loading ? 'opacity-65' : 'opacity-100'}`}>
            {/* DESKTOP TABLE (8 columnas compactas — 0 overflow horizontal en 1280px–1440px) */}
            <div className="hidden lg:block bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-bold">
                    <tr>
                      <th className="py-3 pl-4 pr-3">{t('inspections.table.store')}</th>
                      <th className="py-3 px-3">{t('inspections.table.supervisor')}</th>
                      <th className="py-3 px-3">{t('inspections.table.date')} / {t('inspections.table.shift')}</th>
                      <th className="py-3 px-2 text-center">{t('inspections.table.duration')}</th>
                      <th className="py-3 px-3 text-center">{t('inspections.table.score')}</th>
                      <th className="py-3 px-2 text-center">{t('inspections.table.evidence')}</th>
                      <th className="py-3 px-3">{t('inspections.table.status')}</th>
                      <th className="py-3 pl-2 pr-4 text-right print:hidden">{t('inspections.table.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
                    {items.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-12 px-6 text-center text-slate-400 dark:text-slate-500 font-medium">
                          {hasActiveFilters ? t('inspections.list.empty_search') : t('inspections.list.empty')}
                        </td>
                      </tr>
                    ) : (
                      items.map((item) => {
                        const scoreStyles = getInspectionScoreStyles(item.overall_score)
                        const displayShift =
                          item.shift || getLAShift(item.start_time || item.inspection_time || item.created_at)
                        const displayDuration =
                          item.duration || calculateInspectionDuration(item.start_time, item.end_time)
                        const timeLabel = formatInspectionTime12h(item.start_time || item.inspection_time)
                        const adminStatusNorm = (item.estatus_admin || 'pendiente').toLowerCase().trim()
                        const corrBadge = renderCorrectionBadge(item.correction_status)
                        const showEditBtn = canEditRow(item)
                        const isConfirmingDelete = pendingDeleteId === item.id

                        return (
                          <tr
                            key={item.id}
                            onClick={() => {
                              setSelectedInspection(toModalChecklist(item))
                              setIsModalOpen(true)
                            }}
                            className="hover:bg-slate-50/90 dark:hover:bg-slate-800/50 cursor-pointer transition-colors"
                          >
                            {/* 1. Sucursal */}
                            <td className="py-3 pl-4 pr-3">
                              <div className="font-bold text-slate-900 dark:text-white leading-snug">
                                {item.store_name}
                              </div>
                              {item.observaciones && (
                                <p className="text-xs text-slate-500 dark:text-slate-400 truncate max-w-[190px] mt-0.5">
                                  {item.observaciones}
                                </p>
                              )}
                            </td>

                            {/* 2. Supervisor */}
                            <td className="py-3 px-3 text-slate-700 dark:text-slate-300 font-medium whitespace-nowrap">
                              {item.supervisor_display_name || item.supervisor_name}
                            </td>

                            {/* 3. Fecha / Turno */}
                            <td className="py-3 px-3 whitespace-nowrap">
                              <div className="font-semibold text-slate-800 dark:text-slate-200 text-xs">
                                {formatInspectionDate(item.inspection_date || item.created_at, language)}
                              </div>
                              <div className="flex items-center gap-1.5 mt-0.5">
                                <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                  {timeLabel}
                                </span>
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                                    displayShift === 'AM'
                                      ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200/70 dark:border-amber-800/60'
                                      : 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border border-sky-200/70 dark:border-sky-800/60'
                                  }`}
                                >
                                  {displayShift}
                                </span>
                              </div>
                            </td>

                            {/* 4. Duración */}
                            <td className="py-3 px-2 text-center whitespace-nowrap">
                              <span className="inline-block text-xs font-semibold text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded-md tabular-nums">
                                {displayDuration}
                              </span>
                            </td>

                            {/* 5. Score + Hallazgos */}
                            <td className="py-3 px-3 text-center whitespace-nowrap">
                              <div className="inline-flex flex-col items-center gap-1">
                                <span
                                  className={`inline-flex items-center px-2.5 py-0.5 rounded-lg border text-sm font-bold tabular-nums ${scoreStyles.badgeClass}`}
                                >
                                  {item.overall_score !== null ? `${item.overall_score}%` : 'N/A'}
                                </span>
                                {(item.failed_items_count > 0 || item.partial_items_count > 0) && (
                                  <div className="flex items-center gap-1 text-[10px] font-bold">
                                    {item.failed_items_count > 0 && (
                                      <span className="px-1.5 py-0.2 rounded bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200/70 dark:border-red-900/60 tabular-nums">
                                        {item.failed_items_count} {t('inspections.table.failed_short')}
                                      </span>
                                    )}
                                    {item.partial_items_count > 0 && (
                                      <span className="px-1.5 py-0.2 rounded bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200/70 dark:border-amber-900/60 tabular-nums">
                                        {item.partial_items_count} {t('inspections.table.partial_short')}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                            </td>

                            {/* 6. Evidencia */}
                            <td className="py-3 px-2 text-center whitespace-nowrap">
                              {item.photos_count > 0 ? (
                                <div className="inline-flex items-center justify-center gap-1">
                                  {(item.photos || []).slice(0, 2).map((url, idx) => (
                                    <img
                                      key={idx}
                                      src={getEmbeddableImageUrl(url)}
                                      alt={`${t('inspections.table.evidence')} ${idx + 1}`}
                                      className="w-7 h-7 object-cover rounded-md border border-slate-200 dark:border-slate-700"
                                      referrerPolicy="no-referrer"
                                      onError={(e) => {
                                        ;(e.target as HTMLImageElement).style.display = 'none'
                                      }}
                                    />
                                  ))}
                                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-2 py-0.5 rounded-md tabular-nums">
                                    <Camera className="w-3 h-3 text-slate-400" />
                                    {item.photos_count}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-slate-400 dark:text-slate-600 text-xs">—</span>
                              )}
                            </td>

                            {/* 7. Estado / Seguimiento + Conteo real de comentarios */}
                            <td className="py-3 px-3">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {corrBadge}
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[11px] font-bold uppercase border tracking-wide ${getStatusColor(adminStatusNorm)}`}
                                >
                                  {t(`status.${adminStatusNorm}`)}
                                </span>
                                {item.comments_count > 0 && (
                                  <span
                                    title={t('inspections.review.chat_title')}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800/70 tabular-nums"
                                  >
                                    <MessageCircleMore className="w-3 h-3" />
                                    {item.comments_count}
                                  </span>
                                )}
                              </div>
                              {item.reviso_admin && (
                                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate max-w-[160px]">
                                  {t('inspections.table.reviewed_by')}: {item.reviso_admin}
                                </p>
                              )}
                            </td>

                            {/* 8. Acciones */}
                            <td
                              className="py-3 pl-2 pr-4 text-right whitespace-nowrap print:hidden"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {isConfirmingDelete ? (
                                <div className="inline-flex items-center gap-1.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg px-2 py-1">
                                  <button
                                    type="button"
                                    disabled={deletingId === item.id}
                                    onClick={() => handleDeleteInspection(item.id)}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-red-600 hover:bg-red-700 text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
                                  >
                                    <Check className="w-3 h-3" />
                                    <span>{t('inspections.actions.delete')}</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setPendingDeleteId(null)}
                                    className="px-2 py-1 rounded-md bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-300 dark:border-slate-700 text-[11px] font-semibold cursor-pointer"
                                  >
                                    {t('common.cancel')}
                                  </button>
                                </div>
                              ) : (
                                <div className="inline-flex items-center justify-end gap-1">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSelectedInspection(toModalChecklist(item))
                                      setIsModalOpen(true)
                                    }}
                                    title={t('inspections.actions.view')}
                                    aria-label={t('inspections.actions.view')}
                                    className="p-2 rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                                  >
                                    <Eye className="w-4 h-4" />
                                  </button>

                                  {showEditBtn && (
                                    <button
                                      type="button"
                                      onClick={() => router.push(`/inspecciones/editar/${item.id}`)}
                                      title={t('inspections.actions.edit')}
                                      aria-label={t('inspections.actions.edit')}
                                      className="p-2 rounded-lg text-slate-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors cursor-pointer"
                                    >
                                      <Edit className="w-4 h-4" />
                                    </button>
                                  )}

                                  {effectiveCanDelete && (
                                    <button
                                      type="button"
                                      onClick={() => setPendingDeleteId(item.id)}
                                      title={t('inspections.actions.delete')}
                                      aria-label={t('inspections.actions.delete')}
                                      className="p-2 rounded-lg text-slate-400 dark:text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors cursor-pointer"
                                    >
                                      <Trash2 className="w-4 h-4" />
                                    </button>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        )
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* MOBILE CARDS (< lg) — Táctiles, limpias, Dark Mode real, cero solapamiento */}
            <div className="lg:hidden space-y-3">
              {items.length === 0 ? (
                <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 py-12 px-4 text-center text-slate-500 dark:text-slate-400 font-semibold text-sm">
                  {hasActiveFilters ? t('inspections.list.empty_search') : t('inspections.list.empty')}
                </div>
              ) : (
                items.map((item) => {
                  const scoreStyles = getInspectionScoreStyles(item.overall_score)
                  const displayShift =
                    item.shift || getLAShift(item.start_time || item.inspection_time || item.created_at)
                  const displayDuration =
                    item.duration || calculateInspectionDuration(item.start_time, item.end_time)
                  const timeLabel = formatInspectionTime12h(item.start_time || item.inspection_time)
                  const adminStatusNorm = (item.estatus_admin || 'pendiente').toLowerCase().trim()
                  const corrBadge = renderCorrectionBadge(item.correction_status)
                  const showEditBtn = canEditRow(item)
                  const isConfirmingDelete = pendingDeleteId === item.id

                  return (
                    <div
                      key={item.id}
                      onClick={() => {
                        setSelectedInspection(toModalChecklist(item))
                        setIsModalOpen(true)
                      }}
                      className="bg-white dark:bg-slate-900 rounded-2xl p-4 border border-slate-200 dark:border-slate-800 shadow-2xs active:scale-[0.99] transition-transform cursor-pointer space-y-3"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h3 className="text-base font-bold text-slate-900 dark:text-white leading-tight truncate">
                            {item.store_name}
                          </h3>
                          <p className="text-xs font-semibold text-slate-600 dark:text-slate-300 mt-0.5 truncate">
                            {item.supervisor_display_name || item.supervisor_name}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 mt-1">
                            <span>{formatInspectionDate(item.inspection_date || item.created_at, language)}</span>
                            <span>•</span>
                            <span className="tabular-nums">{timeLabel}</span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                                displayShift === 'AM'
                                  ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300'
                                  : 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300'
                              }`}
                            >
                              {displayShift}
                            </span>
                            {displayDuration !== 'N/A' && (
                              <>
                                <span>•</span>
                                <span className="tabular-nums">{displayDuration}</span>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <span
                            className={`px-2.5 py-1 rounded-xl border text-base font-bold tabular-nums ${scoreStyles.badgeClass}`}
                          >
                            {item.overall_score !== null ? `${item.overall_score}%` : 'N/A'}
                          </span>
                          {(item.failed_items_count > 0 || item.partial_items_count > 0) && (
                            <span className="text-[10px] font-bold text-red-600 dark:text-red-400 tabular-nums">
                              {item.failed_items_count > 0
                                ? `${item.failed_items_count} ${t('inspections.table.failed_short')}`
                                : ''}
                              {item.failed_items_count > 0 && item.partial_items_count > 0 ? ' · ' : ''}
                              {item.partial_items_count > 0
                                ? `${item.partial_items_count} ${t('inspections.table.partial_short')}`
                                : ''}
                            </span>
                          )}
                        </div>
                      </div>

                      {item.observaciones && (
                        <p className="text-xs text-slate-600 dark:text-slate-400 line-clamp-2 bg-slate-50 dark:bg-slate-800/60 px-3 py-2 rounded-xl">
                          {item.observaciones}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-100 dark:border-slate-800">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {corrBadge}
                          <span
                            className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase border tracking-wide ${getStatusColor(adminStatusNorm)}`}
                          >
                            {t(`status.${adminStatusNorm}`)}
                          </span>
                          {item.comments_count > 0 && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 tabular-nums">
                              <MessageCircleMore className="w-3 h-3" />
                              {item.comments_count}
                            </span>
                          )}
                        </div>

                        <div
                          className="flex items-center gap-1.5 ml-auto"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {item.photos_count > 0 && (
                            <div className="flex items-center gap-1 mr-1">
                              {(item.photos || []).slice(0, 2).map((url, idx) => (
                                <img
                                  key={idx}
                                  src={getEmbeddableImageUrl(url)}
                                  alt={`${t('inspections.table.evidence')} ${idx + 1}`}
                                  className="w-8 h-8 object-cover rounded-lg border border-slate-200 dark:border-slate-700"
                                  referrerPolicy="no-referrer"
                                  onError={(e) => {
                                    ;(e.target as HTMLImageElement).style.display = 'none'
                                  }}
                                />
                              ))}
                              {item.photos_count > 2 && (
                                <span className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-bold flex items-center justify-center border border-slate-200 dark:border-slate-700 tabular-nums">
                                  +{item.photos_count - 2}
                                </span>
                              )}
                            </div>
                          )}

                          {showEditBtn && (
                            <button
                              type="button"
                              onClick={() => router.push(`/inspecciones/editar/${item.id}`)}
                              aria-label={t('inspections.actions.edit')}
                              className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 transition-colors cursor-pointer"
                            >
                              <Edit className="w-4 h-4" />
                            </button>
                          )}

                          {effectiveCanDelete && !isConfirmingDelete && (
                            <button
                              type="button"
                              onClick={() => setPendingDeleteId(item.id)}
                              aria-label={t('inspections.actions.delete')}
                              className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-400 hover:text-red-600 dark:hover:text-red-400 transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </div>

                      {isConfirmingDelete && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 space-y-2"
                        >
                          <p className="text-xs font-semibold text-red-800 dark:text-red-200">
                            {t('inspections.actions.delete_confirm')}
                          </p>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={deletingId === item.id}
                              onClick={() => handleDeleteInspection(item.id)}
                              className="flex-1 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                            >
                              {t('inspections.actions.delete')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setPendingDeleteId(null)}
                              className="flex-1 py-2 rounded-lg bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs font-semibold cursor-pointer"
                            >
                              {t('common.cancel')}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>

            {/* PAGINACIÓN CORREGIDA (0 keys duplicados, sin desmontar la vista) */}
            {pagination.totalPages > 1 && (
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3 py-3.5 px-4 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs print:hidden">
                <div className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 font-medium tabular-nums">
                  {t('inspections.showing_range')}{' '}
                  <span className="font-bold text-slate-900 dark:text-white">
                    {(pagination.page - 1) * pagination.pageSize + 1}
                  </span>{' '}
                  {t('inspections.range_to')}{' '}
                  <span className="font-bold text-slate-900 dark:text-white">
                    {Math.min(pagination.page * pagination.pageSize, pagination.totalCount)}
                  </span>{' '}
                  {t('inspections.range_of')}{' '}
                  <span className="font-bold text-slate-900 dark:text-white">
                    {pagination.totalCount.toLocaleString('en-US')}
                  </span>{' '}
                  {t('inspections.records_label')}
                </div>

                {/* Móvil (< sm): compacto sin desborde en 360px */}
                <div className="flex sm:hidden items-center justify-between gap-2 w-full">
                  <button
                    type="button"
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    disabled={pagination.page <= 1}
                    className="min-h-[44px] inline-flex items-center gap-1 px-3.5 py-2 rounded-xl text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                  >
                    <ChevronLeft className="w-4 h-4" />
                    <span>{t('common.previous')}</span>
                  </button>

                  <span className="text-xs font-bold text-slate-700 dark:text-slate-200 tabular-nums whitespace-nowrap">
                    {pagination.page} / {pagination.totalPages}
                  </span>

                  <button
                    type="button"
                    onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                    disabled={pagination.page >= pagination.totalPages}
                    className="min-h-[44px] inline-flex items-center gap-1 px-3.5 py-2 rounded-xl text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                  >
                    <span>{t('common.next')}</span>
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>

                {/* Tablet / Desktop (sm+): botones numéricos */}
                <div className="hidden sm:flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    disabled={pagination.page <= 1}
                    className="inline-flex items-center gap-1 px-3 py-2 rounded-xl text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                  >
                    <ChevronLeft className="w-4 h-4" />
                    <span>{t('common.previous')}</span>
                  </button>

                  <div className="flex items-center gap-1">
                    {pageNumbers.map((pageNum) => (
                      <button
                        key={pageNum}
                        type="button"
                        onClick={() => setPage(pageNum)}
                        className={`w-9 h-9 flex items-center justify-center rounded-xl text-xs font-bold tabular-nums transition-colors cursor-pointer ${
                          pagination.page === pageNum
                            ? 'bg-red-600 text-white shadow-sm'
                            : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                        }`}
                      >
                        {pageNum}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                    disabled={pagination.page >= pagination.totalPages}
                    className="inline-flex items-center gap-1 px-3 py-2 rounded-xl text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                  >
                    <span>{t('common.next')}</span>
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ================================================================ */}
        {/* TAB 2: COBERTURA DE RUTA (15 sucursales / zona del supervisor)   */}
        {/* ================================================================ */}
        {activeTab === 'coverage' && (
          <section className={`space-y-4 transition-opacity duration-200 ${loading ? 'opacity-65' : 'opacity-100'}`}>
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <h2 className="text-base font-bold text-slate-900 dark:text-white">
                  {t('inspections.coverage.title')}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {t('inspections.coverage.subtitle')}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-xs font-bold tabular-nums">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {t('inspections.stats.visited_today')}: {coverageSummary.visitedTodayCount}/{coverageSummary.totalStores}
                </span>
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs font-bold tabular-nums">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {t('inspections.stats.open_findings')}: {coverageSummary.openActionsTotal}
                </span>
                <button
                  type="button"
                  onClick={() => setCoverageOnlyPendingToday((v) => !v)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer ${
                    coverageOnlyPendingToday
                      ? 'bg-red-600 text-white border-red-600'
                      : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {t('inspections.coverage.not_visited_today')} ({coverageSummary.pendingTodayCount})
                </button>
              </div>
            </div>

            {loading && filteredCoverage.length === 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4" aria-busy="true">
                {[0, 1, 2, 3, 4, 5].map((idx) => (
                  <div
                    key={idx}
                    className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs space-y-3 animate-pulse"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="space-y-2 flex-1">
                        <div className="h-4 w-32 rounded bg-slate-200 dark:bg-slate-800" />
                        <div className="h-3 w-44 rounded bg-slate-100 dark:bg-slate-800/70" />
                      </div>
                      <div className="h-6 w-20 rounded-full bg-slate-100 dark:bg-slate-800" />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="h-14 rounded-xl bg-slate-100 dark:bg-slate-800/70" />
                      <div className="h-14 rounded-xl bg-slate-100 dark:bg-slate-800/70" />
                    </div>
                  </div>
                ))}
              </div>
            ) : filteredCoverage.length === 0 ? (
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 py-12 px-4 text-center text-slate-500 dark:text-slate-400 text-sm font-semibold">
                {t('inspections.list.empty')}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {filteredCoverage.map((st) => {
                  const scoreStyles = getInspectionScoreStyles(st.lastScore)
                  return (
                    <div
                      key={st.storeId}
                      className={`bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs flex flex-col justify-between gap-4 border-l-4 ${
                        st.visitedToday ? 'border-l-emerald-500' : 'border-l-amber-500'
                      }`}
                    >
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-start justify-between gap-1.5">
                          <div className="min-w-0 flex-1">
                            <h3 className="text-base font-bold text-slate-900 dark:text-white leading-snug">
                              {st.storeName}
                            </h3>
                            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                              {t('inspections.coverage.assigned_to')}:{' '}
                              <span className="font-semibold text-slate-700 dark:text-slate-300">
                                {st.supervisorName || t('inspections.coverage.unassigned')}
                              </span>
                            </p>
                          </div>

                          <span
                            className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-bold border ${
                              st.visitedToday
                                ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                            }`}
                          >
                            {st.visitedToday
                              ? t('inspections.coverage.visited_today')
                              : t('inspections.coverage.not_visited_today')}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                          <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl p-2.5">
                            <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              {t('inspections.coverage.last_visit')}
                            </span>
                            <span className="block text-xs font-bold text-slate-800 dark:text-slate-100 mt-0.5">
                              {getRelativeVisitLabel(st.daysSinceLastVisit)}
                            </span>
                            {st.lastInspectionDate && (
                              <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                                {formatInspectionDate(st.lastInspectionDate, language)}
                              </span>
                            )}
                          </div>

                          <div
                            onClick={() => {
                              if (st.lastInspectionId) openInspectionById(st.lastInspectionId)
                            }}
                            className={`bg-slate-50 dark:bg-slate-800/60 rounded-xl p-2.5 ${
                              st.lastInspectionId ? 'cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors' : ''
                            }`}
                          >
                            <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              {t('inspections.coverage.last_score')}
                            </span>
                            <span className={`block text-base font-bold mt-0.5 tabular-nums ${scoreStyles.textClass}`}>
                              {st.lastScore !== null ? `${st.lastScore}%` : '—'}
                            </span>
                          </div>

                          <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl p-2.5">
                            <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              {t('inspections.coverage.visits_7d')}
                            </span>
                            <span className="block text-sm font-bold text-slate-800 dark:text-slate-100 mt-0.5 tabular-nums">
                              {st.visitsLast7Days}
                            </span>
                          </div>

                          <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl p-2.5">
                            <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              {t('inspections.coverage.open_actions')}
                            </span>
                            <span
                              className={`block text-sm font-bold mt-0.5 tabular-nums ${
                                st.openActionCount > 0
                                  ? 'text-amber-700 dark:text-amber-400'
                                  : 'text-slate-700 dark:text-slate-300'
                              }`}
                            >
                              {st.openActionCount}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 print:hidden">
                        {effectiveCanCreate && (
                          <button
                            type="button"
                            onClick={() => router.push(`/inspecciones/nueva?storeId=${st.storeId}`)}
                            className="col-span-2 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold shadow-2xs transition-colors cursor-pointer"
                          >
                            <ClipboardCheck className="w-4 h-4 shrink-0" />
                            <span>{t('inspections.coverage.start_visit')}</span>
                          </button>
                        )}
                        {canAccessMilesIQ && (
                          <button
                            type="button"
                            onClick={() => router.push(`/miles?quickDrive=1&storeId=${st.storeId}`)}
                            title={t('inspections.miles_shortcut_drive')}
                            className="min-w-0 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs font-semibold transition-colors cursor-pointer"
                          >
                            <Navigation className="w-3.5 h-3.5 text-red-600 dark:text-red-400 shrink-0" />
                            <span className="truncate">{t('inspections.miles_shortcut_drive')}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setStoreFilter(String(st.storeId))
                            setPage(1)
                            setActiveTab('history')
                          }}
                          className={`${
                            canAccessMilesIQ ? '' : 'col-span-2'
                          } min-w-0 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs font-semibold transition-colors cursor-pointer`}
                        >
                          <History className="w-3.5 h-3.5 shrink-0" />
                          <span className="truncate">{t('inspections.coverage.view_history')}</span>
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {/* ================================================================ */}
        {/* TAB 3: RESUMEN POR SUCURSAL Y SUPERVISOR (8 SECCIONES)           */}
        {/* ================================================================ */}
        {activeTab === 'summary' && (
          <div className={`space-y-6 transition-opacity duration-200 ${loading ? 'opacity-65' : 'opacity-100'}`}>
            {/* Resumen por Sucursal */}
            <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
              <div className="px-4 sm:px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-white">
                    {t('inspections.summary.by_store')}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {t('inspections.summary.section_breakdown')}
                  </p>
                </div>
                <span className="text-xs font-bold text-slate-500 dark:text-slate-400 tabular-nums">
                  {summary.byStore.length}
                </span>
              </div>

              {loading && summary.byStore.length === 0 ? (
                <div className="p-5 space-y-2.5 animate-pulse" aria-busy="true">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-400 dark:text-slate-500 pb-1">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>{t('inspections.filters.refresh')}...</span>
                  </div>
                  {[0, 1, 2, 3].map((idx) => (
                    <div key={idx} className="h-9 rounded-xl bg-slate-100 dark:bg-slate-800/70" />
                  ))}
                </div>
              ) : summary.byStore.length === 0 ? (
                <div className="py-10 px-4 text-center text-sm text-slate-500 dark:text-slate-400">
                  {t('inspections.summary.empty')}
                </div>
              ) : (
                <>
                  {/* Tarjetas Móviles (< lg) — Resumen por Sucursal */}
                  <div className="lg:hidden divide-y divide-slate-100 dark:divide-slate-800">
                    {summary.byStore.map((row) => {
                      const avgSt = getInspectionScoreStyles(row.avgScore)
                      return (
                        <button
                          key={row.id}
                          type="button"
                          onClick={() => {
                            setStoreFilter(String(row.id))
                            setPage(1)
                            setActiveTab('history')
                          }}
                          className="w-full text-left p-4 space-y-2.5 hover:bg-slate-50/80 dark:hover:bg-slate-800/40 active:bg-slate-100/80 dark:active:bg-slate-800/60 transition-colors cursor-pointer"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <h3 className="text-sm font-bold text-slate-900 dark:text-white leading-snug">
                                {row.name}
                              </h3>
                              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                                <span>
                                  {t('inspections.summary.visits')}:{' '}
                                  <strong className="text-slate-800 dark:text-slate-200">{row.visits}</strong>
                                </span>
                                <span>•</span>
                                <span>{formatDurationMinutesLabel(row.avgDurationMin)}</span>
                                {row.openActions > 0 && (
                                  <>
                                    <span>•</span>
                                    <span className="font-bold text-amber-700 dark:text-amber-400">
                                      {row.openActions} {t('inspections.summary.open_findings')}
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                            <span
                              className={`shrink-0 px-2.5 py-1 rounded-lg border text-sm font-bold tabular-nums ${avgSt.badgeClass}`}
                            >
                              {row.avgScore !== null ? `${row.avgScore}%` : '—'}
                            </span>
                          </div>

                          <div className="grid grid-cols-2 gap-1.5">
                            {SECTION_COLUMNS.map((col) => {
                              const val = row.sectionAverages?.[col.key] ?? null
                              const sStyle = getInspectionScoreStyles(val)
                              return (
                                <div
                                  key={col.key}
                                  className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-700/70 text-[11px]"
                                >
                                  <span className="text-slate-600 dark:text-slate-300 font-medium truncate">
                                    {language === 'en' ? col.shortEn : col.shortEs}
                                  </span>
                                  <span
                                    className={`font-bold tabular-nums shrink-0 ${
                                      val !== null ? sStyle.textClass : 'text-slate-400 dark:text-slate-600'
                                    }`}
                                  >
                                    {val !== null ? `${val}%` : '—'}
                                  </span>
                                </div>
                              )
                            })}
                          </div>
                        </button>
                      )
                    })}
                  </div>

                  {/* Tabla Desktop (hidden lg:block) — 13 columnas */}
                  <div className="hidden lg:block overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-bold">
                      <tr>
                        <th className="py-3 pl-4 pr-3 sticky left-0 bg-slate-50 dark:bg-slate-800/90 z-10">
                          {t('inspections.table.store')}
                        </th>
                        <th className="py-3 px-2.5 text-center">{t('inspections.summary.visits')}</th>
                        <th className="py-3 px-2.5 text-center">{t('inspections.summary.avg_score')}</th>
                        <th className="py-3 px-2.5 text-center">{t('inspections.summary.avg_duration')}</th>
                        <th className="py-3 px-2.5 text-center">{t('inspections.summary.open_findings')}</th>
                        {SECTION_COLUMNS.map((col) => (
                          <th
                            key={col.key}
                            title={getTranslatedSupervisor(col.esTitle, language)}
                            className="py-3 px-2 text-center whitespace-nowrap"
                          >
                            {language === 'en' ? col.shortEn : col.shortEs}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {summary.byStore.map((row) => {
                        const avgSt = getInspectionScoreStyles(row.avgScore)
                        return (
                          <tr
                            key={row.id}
                            onClick={() => {
                              setStoreFilter(String(row.id))
                              setPage(1)
                              setActiveTab('history')
                            }}
                            className="hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer transition-colors"
                          >
                            <td className="py-3 pl-4 pr-3 font-bold text-slate-900 dark:text-white whitespace-nowrap sticky left-0 bg-white dark:bg-slate-900">
                              {row.name}
                            </td>
                            <td className="py-3 px-2.5 text-center font-semibold text-slate-700 dark:text-slate-300 tabular-nums">
                              {row.visits}
                            </td>
                            <td className="py-3 px-2.5 text-center">
                              <span className={`inline-block px-2 py-0.5 rounded-md border font-bold tabular-nums ${avgSt.badgeClass}`}>
                                {row.avgScore !== null ? `${row.avgScore}%` : '—'}
                              </span>
                            </td>
                            <td className="py-3 px-2.5 text-center text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap">
                              {formatDurationMinutesLabel(row.avgDurationMin)}
                            </td>
                            <td className="py-3 px-2.5 text-center tabular-nums">
                              <span
                                className={`font-bold ${
                                  row.openActions > 0
                                    ? 'text-amber-700 dark:text-amber-400'
                                    : 'text-slate-400 dark:text-slate-600'
                                }`}
                              >
                                {row.openActions}
                              </span>
                            </td>
                            {SECTION_COLUMNS.map((col) => {
                              const val = row.sectionAverages?.[col.key] ?? null
                              const sStyle = getInspectionScoreStyles(val)
                              return (
                                <td key={col.key} className="py-3 px-2 text-center tabular-nums">
                                  <span className={`font-semibold ${val !== null ? sStyle.textClass : 'text-slate-400 dark:text-slate-600'}`}>
                                    {val !== null ? `${val}%` : '—'}
                                  </span>
                                </td>
                              )
                            })}
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                  </div>
                </>
              )}
            </section>

            {/* Resumen por Supervisor */}
            <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden">
              <div className="px-4 sm:px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-white">
                    {t('inspections.summary.by_supervisor')}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {t('inspections.summary.section_breakdown')}
                  </p>
                </div>
                <span className="text-xs font-bold text-slate-500 dark:text-slate-400 tabular-nums">
                  {summary.bySupervisor.length}
                </span>
              </div>

              {loading && summary.bySupervisor.length === 0 ? (
                <div className="p-5 space-y-2.5 animate-pulse" aria-busy="true">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-400 dark:text-slate-500 pb-1">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>{t('inspections.filters.refresh')}...</span>
                  </div>
                  {[0, 1, 2].map((idx) => (
                    <div key={idx} className="h-9 rounded-xl bg-slate-100 dark:bg-slate-800/70" />
                  ))}
                </div>
              ) : summary.bySupervisor.length === 0 ? (
                <div className="py-10 px-4 text-center text-sm text-slate-500 dark:text-slate-400">
                  {t('inspections.summary.empty')}
                </div>
              ) : (
                <>
                  {/* Tarjetas Móviles (< lg) — Resumen por Supervisor */}
                  <div className="lg:hidden divide-y divide-slate-100 dark:divide-slate-800">
                    {summary.bySupervisor.map((row) => {
                      const avgSt = getInspectionScoreStyles(row.avgScore)
                      return (
                        <button
                          key={row.id}
                          type="button"
                          onClick={() => {
                            setSupervisorFilter(String(row.id))
                            setPage(1)
                            setActiveTab('history')
                          }}
                          className="w-full text-left p-4 space-y-2.5 hover:bg-slate-50/80 dark:hover:bg-slate-800/40 active:bg-slate-100/80 dark:active:bg-slate-800/60 transition-colors cursor-pointer"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <h3 className="text-sm font-bold text-slate-900 dark:text-white leading-snug">
                                {row.name}
                              </h3>
                              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                                <span>
                                  {t('inspections.summary.visits')}:{' '}
                                  <strong className="text-slate-800 dark:text-slate-200">{row.visits}</strong>
                                </span>
                                <span>•</span>
                                <span>{formatDurationMinutesLabel(row.avgDurationMin)}</span>
                                {row.openActions > 0 && (
                                  <>
                                    <span>•</span>
                                    <span className="font-bold text-amber-700 dark:text-amber-400">
                                      {row.openActions} {t('inspections.summary.open_findings')}
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                            <span
                              className={`shrink-0 px-2.5 py-1 rounded-lg border text-sm font-bold tabular-nums ${avgSt.badgeClass}`}
                            >
                              {row.avgScore !== null ? `${row.avgScore}%` : '—'}
                            </span>
                          </div>

                          <div className="grid grid-cols-2 gap-1.5">
                            {SECTION_COLUMNS.map((col) => {
                              const val = row.sectionAverages?.[col.key] ?? null
                              const sStyle = getInspectionScoreStyles(val)
                              return (
                                <div
                                  key={col.key}
                                  className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-700/70 text-[11px]"
                                >
                                  <span className="text-slate-600 dark:text-slate-300 font-medium truncate">
                                    {language === 'en' ? col.shortEn : col.shortEs}
                                  </span>
                                  <span
                                    className={`font-bold tabular-nums shrink-0 ${
                                      val !== null ? sStyle.textClass : 'text-slate-400 dark:text-slate-600'
                                    }`}
                                  >
                                    {val !== null ? `${val}%` : '—'}
                                  </span>
                                </div>
                              )
                            })}
                          </div>
                        </button>
                      )
                    })}
                  </div>

                  {/* Tabla Desktop (hidden lg:block) — 13 columnas */}
                  <div className="hidden lg:block overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 font-bold">
                      <tr>
                        <th className="py-3 pl-4 pr-3 sticky left-0 bg-slate-50 dark:bg-slate-800/90 z-10">
                          {t('inspections.table.supervisor')}
                        </th>
                        <th className="py-3 px-2.5 text-center">{t('inspections.summary.visits')}</th>
                        <th className="py-3 px-2.5 text-center">{t('inspections.summary.avg_score')}</th>
                        <th className="py-3 px-2.5 text-center">{t('inspections.summary.avg_duration')}</th>
                        <th className="py-3 px-2.5 text-center">{t('inspections.summary.open_findings')}</th>
                        {SECTION_COLUMNS.map((col) => (
                          <th
                            key={col.key}
                            title={getTranslatedSupervisor(col.esTitle, language)}
                            className="py-3 px-2 text-center whitespace-nowrap"
                          >
                            {language === 'en' ? col.shortEn : col.shortEs}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {summary.bySupervisor.map((row) => {
                        const avgSt = getInspectionScoreStyles(row.avgScore)
                        return (
                          <tr
                            key={row.id}
                            onClick={() => {
                              setSupervisorFilter(String(row.id))
                              setPage(1)
                              setActiveTab('history')
                            }}
                            className="hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer transition-colors"
                          >
                            <td className="py-3 pl-4 pr-3 font-bold text-slate-900 dark:text-white whitespace-nowrap sticky left-0 bg-white dark:bg-slate-900">
                              {row.name}
                            </td>
                            <td className="py-3 px-2.5 text-center font-semibold text-slate-700 dark:text-slate-300 tabular-nums">
                              {row.visits}
                            </td>
                            <td className="py-3 px-2.5 text-center">
                              <span className={`inline-block px-2 py-0.5 rounded-md border font-bold tabular-nums ${avgSt.badgeClass}`}>
                                {row.avgScore !== null ? `${row.avgScore}%` : '—'}
                              </span>
                            </td>
                            <td className="py-3 px-2.5 text-center text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap">
                              {formatDurationMinutesLabel(row.avgDurationMin)}
                            </td>
                            <td className="py-3 px-2.5 text-center tabular-nums">
                              <span
                                className={`font-bold ${
                                  row.openActions > 0
                                    ? 'text-amber-700 dark:text-amber-400'
                                    : 'text-slate-400 dark:text-slate-600'
                                }`}
                              >
                                {row.openActions}
                              </span>
                            </td>
                            {SECTION_COLUMNS.map((col) => {
                              const val = row.sectionAverages?.[col.key] ?? null
                              const sStyle = getInspectionScoreStyles(val)
                              return (
                                <td key={col.key} className="py-3 px-2 text-center tabular-nums">
                                  <span className={`font-semibold ${val !== null ? sStyle.textClass : 'text-slate-400 dark:text-slate-600'}`}>
                                    {val !== null ? `${val}%` : '—'}
                                  </span>
                                </td>
                              )
                            })}
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                  </div>
                </>
              )}
            </section>
          </div>
        )}
      </div>

      {/* Modal de Revisión y Corrección de Tienda */}
      {selectedInspection && user && (
        <ChecklistReviewModal
          isOpen={isModalOpen}
          onClose={handleCloseModal}
          checklist={selectedInspection}
          currentUser={{
            id: user?.id || 0,
            name: user?.name || user?.email || t('inspections.table.supervisor'),
            email: user?.email || '',
            role: user?.role || 'viewer',
          }}
          onUpdate={() => fetchInspections()}
        />
      )}
    </div>
  )
}

export default function InspeccionesPage() {
  return (
    <ProtectedRoute allowedRoles={ALLOWED_VIEW_ROLES}>
      <Suspense fallback={<SurpriseLoader />}>
        <InspeccionesContent />
      </Suspense>
    </ProtectedRoute>
  )
}
