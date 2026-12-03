'use client'

/**
 * @module app/miles/page
 * @description Panel maestro y operativo de MilesIQ (`/miles`) para el control de millas de supervisores,
 *              puente bidireccional con Inspecciones (`/inspecciones`) y despacho de nómina a RRHH,
 *              diseñado bajo el estándar visual nativo SM TEG (claro limpio + Dark Mode real).
 * @businessRules
 * - Acceso autorizado para `admin`, `supervisor` y `regional_manager`.
 * - Supervisores y regional_manager ven únicamente su Bitácora de Viajes y sus propios recorridos;
 *   admins ven las 4 pestañas (Bitácora, Despacho a RRHH, Historial de Envíos, Matriz & Configuración).
 * - ESTRICTAMENTE 2 acciones por fila en Bitácora (Escritorio y Móvil): Editar y Eliminar.
 *   Los viajes `submitted_hr` o `paid` permanecen bloqueados para todos; `approved`/`rejected` bloqueados para no-admins.
 * - Catálogo estricto de 16 ubicaciones autorizadas (15 sucursales + `Bodega Central (Warehouse - 5182 Malabar St, Vernon)`),
 *   cero `Oficina Corporativa`.
 * - Subtotales y KPIs suman exclusivamente viajes reembolsables (`Business` no `rejected`) usando tarifa dinámica `currentRate`.
 * - Alias `roque@tacosgavilan.com` se resuelve siempre a `carlos@tacosgavilan.com` en envíos y pruebas.
 * - Consultas acotadas por rango de fechas (`GET /api/miles?start_date=...&end_date=...`) con `AbortController`,
 *   `credentials: 'include'`, `Authorization: Bearer` y timeout 15s (`server-db-protection.md`).
 * - Descargas CSV y PDF autenticadas mediante `fetch()` -> `Blob` (compatibles con cookie, Bearer y PWA iOS).
 * @dataFlow
 * - Client (React) <-> REST API (`/api/miles/*`, `/api/stores`) <-> Supabase DB tables.
 * @notes
 * - [2026-12-03] Rediseño integral SM TEG nativo (cero bloques `from-slate-900`, cero `<Sparkles />`, cero `confirm()`,
 *   cero `dangerouslySetInnerHTML`, tira "Ruta de Hoy", pills de origen de viaje, deep links `?date=`/`?quickDrive=1`,
 *   tarjetas móviles en Despacho RRHH, matriz de distancias con `<select>` de 16 ubicaciones + búsqueda + editar/eliminar).
 * - [2026-12-03] Blindaje móvil integral: contenedor full-bleed alineado con `ClientLayout` (`isModernFullBleedMobile`),
 *   helper UI `formatMilesLocationLabel` (`Bodega Central (Vernon)`) + `stripLeadingEmoji`, cabecera 2 filas en móvil,
 *   KPIs sin truncamiento, tabs 2×2 en móvil (ocultos para supervisores), filtros en grid 100% ancho, breakpoint unificado `lg:`,
 *   tarjetas de viaje con origen/destino apilados y confirmación de borrado debajo del footer, tarjetas móviles de matriz de distancias.
 */

import React, { Suspense, useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Car,
  Plus,
  MapPin,
  DollarSign,
  Send,
  CheckCircle2,
  Clock,
  AlertCircle,
  AlertTriangle,
  Download,
  RefreshCw,
  Settings,
  Search,
  RotateCw,
  Trash2,
  Edit3,
  ShieldCheck,
  Mail,
  FileSpreadsheet,
  Navigation,
  FileText,
  ClipboardCheck,
  Lock,
  X,
} from 'lucide-react'
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import TripModal from '@/components/miles/TripModal'
import QuickDriveModal from '@/components/miles/QuickDriveModal'
import DateRangeFilter from '@/components/sales/DateRangeFilter'
import { getCaliforniaBusinessDate, getCaliforniaDate } from '@/lib/business-date'
import {
  CANONICAL_STORE_COORDINATES,
  haversineDistanceMiles,
  normalizeStoreName,
} from '@/lib/store-coordinates'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'

const WAREHOUSE_NAME = 'Bodega Central (Warehouse - 5182 Malabar St, Vernon)'
const FALLBACK_DEFAULT_MILES = 4.5

/**
 * UI-only compact display label for MilesIQ locations.
 * Turns the 52-char canonical warehouse string into 'Bodega Central (Vernon)'
 * while preserving the exact canonical string in <option value={...}> and DB/API payloads.
 */
function formatMilesLocationLabel(rawName?: string | null): string {
  const clean = (rawName || '').trim()
  if (!clean) return ''
  const lower = clean.toLowerCase()
  if (
    clean === WAREHOUSE_NAME ||
    lower.includes('bodega central') ||
    lower.includes('5182 malabar')
  ) {
    return 'Bodega Central (Vernon)'
  }
  return formatStoreDisplayName(clean) || clean
}

/**
 * Strips leading presentation emojis (e.g. '🚗 ', '📍 ') when rendering alongside a Lucide icon
 * so buttons never display duplicate icons.
 */
function stripLeadingEmoji(label: string): string {
  return label.replace(/^(?:🚗|📍|🚙|🧭|✅|✓)\s*/u, '').trim()
}

interface TripRecord {
  id: string
  supervisor_id: string
  supervisor_name: string
  supervisor_email: string
  trip_date: string
  start_time?: string
  end_time?: string
  origin_type?: 'store' | 'custom'
  origin_name: string
  destination_type?: 'store' | 'custom'
  destination_name: string
  is_round_trip: boolean
  purpose: 'Business' | 'Personal' | 'Commute'
  purpose_notes?: string
  odometer_start?: number
  odometer_end?: number
  distance_miles: number
  rate_per_mile: number
  mileage_value: number
  parking_amount: number
  tolls_amount: number
  total_reimbursement: number
  status: 'draft' | 'pending' | 'approved' | 'submitted_hr' | 'paid' | 'rejected'
  inspection_id?: number | null
  hr_submission_id?: string
  hr_submitted_at?: string
  approved_by?: string
  approved_at?: string
  rejection_reason?: string
  created_at: string
  updated_at?: string
}

interface RecurrentEmail {
  id: string
  email: string
  label?: string
  use_count: number
}

interface StoreDistance {
  id: string
  origin_name: string
  destination_name: string
  distance_miles: number
  notes?: string
}

type TripSourceType = 'inspection' | 'gps' | 'quick_drive' | 'gap' | 'manual'

// Converts 12h AM/PM strings (e.g. "09:30 AM", "02:15 PM") or timestamps into LA business-day minutes
// (06:00 AM = 360 .. 11:59 PM = 1439 .. 12:00 AM = 1440 .. 05:59 AM = 1799)
function toBusinessDayMinutes(rawMinutes: number): number {
  const normalized = ((rawMinutes % 1440) + 1440) % 1440
  return normalized < 360 ? normalized + 1440 : normalized
}

function parseTimeToMinutes(timeStr?: string, createdAt?: string): number {
  if (timeStr && timeStr.trim()) {
    const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i)
    if (match) {
      let hours = parseInt(match[1], 10)
      const minutes = parseInt(match[2], 10)
      const ampm = match[3]?.toUpperCase()
      if (ampm === 'PM' && hours < 12) hours += 12
      if (ampm === 'AM' && hours === 12) hours = 0
      return toBusinessDayMinutes(hours * 60 + minutes)
    }
  }
  if (createdAt) {
    const d = new Date(createdAt)
    if (!isNaN(d.getTime())) {
      try {
        const parts = new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/Los_Angeles',
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        }).formatToParts(d)
        const hRaw = Number(parts.find((p) => p.type === 'hour')?.value ?? NaN)
        const mRaw = Number(parts.find((p) => p.type === 'minute')?.value ?? NaN)
        if (Number.isFinite(hRaw) && Number.isFinite(mRaw)) {
          const h24 = hRaw === 24 ? 0 : hRaw
          return toBusinessDayMinutes(h24 * 60 + mRaw)
        }
      } catch {
        // fallback below
      }
      return toBusinessDayMinutes(d.getHours() * 60 + d.getMinutes())
    }
  }
  return -1
}

function formatMinutesToTime(totalMinutes: number): string {
  const m = ((Math.round(totalMinutes) % 1440) + 1440) % 1440
  let hours = Math.floor(m / 60)
  const minutes = m % 60
  const ampm = hours >= 12 ? 'PM' : 'AM'
  if (hours > 12) hours -= 12
  if (hours === 0) hours = 12
  const minStr = minutes < 10 ? `0${minutes}` : `${minutes}`
  const hourStr = hours < 10 ? `0${hours}` : `${hours}`
  return `${hourStr}:${minStr} ${ampm}`
}

function resolveMilesEmail(rawEmail?: string | null): string {
  const clean = (rawEmail || '').trim()
  if (!clean) return ''
  return clean.toLowerCase() === 'roque@tacosgavilan.com' ? 'carlos@tacosgavilan.com' : clean
}

function getMilesAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra || {}) }
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token && token !== 'null' && token !== 'undefined') {
      headers['Authorization'] = `Bearer ${token}`
    }
  }
  return headers
}

async function milesFetch(
  url: string,
  options: RequestInit = {},
  timeoutMs = 15_000,
  externalSignal?: AbortSignal
): Promise<Response> {
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort()
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const mergedHeaders = getMilesAuthHeaders(
      options.headers instanceof Headers
        ? Object.fromEntries(options.headers.entries())
        : (options.headers as Record<string, string> | undefined)
    )
    return await fetch(url, {
      ...options,
      credentials: 'include',
      headers: mergedHeaders,
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timeoutId)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
}

function isReimbursableTrip(t: TripRecord): boolean {
  return (!t.purpose || t.purpose === 'Business') && t.status !== 'rejected'
}

function computeTripTotal(t: TripRecord, fallbackRate: number): number {
  const m = Number(t.distance_miles) || 0
  const r = Number(t.rate_per_mile) || fallbackRate
  const p = Number(t.parking_amount) || 0
  const to = Number(t.tolls_amount) || 0
  return m * r + p + to
}

function parseTripSourceAndNotes(trip: TripRecord): { source: TripSourceType; cleanNotes: string } {
  const raw = String(trip.purpose_notes || '').trim()
  const lower = raw.toLowerCase()

  let source: TripSourceType = 'manual'
  if (
    (trip.inspection_id !== null && trip.inspection_id !== undefined) ||
    lower.includes('inspection_realtime_autosync') ||
    lower.includes('inspection_bulk_sync') ||
    lower.includes('auto-sync inspecciones')
  ) {
    source = 'inspection'
  } else if (lower.includes('quick_drive_modal')) {
    source = 'quick_drive'
  } else if (
    lower.includes('passive_gps_tracker') ||
    lower.includes('arrival_toast_confirm') ||
    lower.includes('gps_auto') ||
    lower.includes('presencia gps')
  ) {
    source = 'gps'
  } else if (lower.includes('ruta intermedia detectada')) {
    source = 'gap'
  }

  // Strip raw internal sync tokens from visible user notes
  let clean = raw
    .replace(/\[inspection_realtime_autosync\]/gi, '')
    .replace(/\[inspection_bulk_sync\]/gi, '')
    .replace(/\(auto-sync inspecciones\)/gi, '')
    .replace(/inspección de calidad\s*$/i, '')
    .replace(/auto-detectado por presencia gps\s*\([^)]*\)/gi, '')
    .replace(/\((?:quick_drive_modal|passive_gps_tracker|arrival_toast_confirm|gps_auto)\)/gi, '')
    .replace(/^\s*[-•:]+\s*|\s*[-•:]+\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()

  if (source === 'inspection' && /^inspecci[oó]n de calidad$/i.test(clean)) {
    clean = ''
  }

  return { source, cleanNotes: clean }
}

function resolveInspectableStoreId(storeName?: string | null): number | null {
  if (!storeName) return null
  const norm = normalizeStoreName(storeName)
  const loc = CANONICAL_STORE_COORDINATES[norm]
  if (!loc || loc.isWarehouse) return null
  if (typeof loc.id === 'number' && loc.id > 0 && loc.id !== 99) return loc.id
  return null
}

function buildOfficialStoreFallbackList(): { id: string; name: string }[] {
  const items = Object.entries(CANONICAL_STORE_COORDINATES)
    .filter(([key]) => key !== 'Bodega Central' && !key.toLowerCase().includes('corporativa'))
    .map(([key, loc]) => ({
      id: loc.isWarehouse ? 'warehouse' : String(loc.id || key),
      name: key,
    }))
  return sortStoresAlphabetically(items, (s) => s.name)
}

export default function MilesIQPage() {
  return (
    <ProtectedRoute allowedRoles={['admin', 'supervisor', 'regional_manager']}>
      <Suspense fallback={<SurpriseLoader />}>
        <MilesIQContent />
      </Suspense>
    </ProtectedRoute>
  )
}

function MilesIQContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { user } = useAuth()
  const { t, language } = useLanguage()

  const normalizedRole = String(user?.role || '').trim().toLowerCase()
  const isAdmin = normalizedRole === 'admin' || normalizedRole === 'administrador'

  const currentUser = useMemo(() => {
    const rawEmail = String(user?.email || '').trim().toLowerCase()
    const isProtected = rawEmail === 'roque@tacosgavilan.com' || rawEmail === 'carlos@tacosgavilan.com'
    const resolvedMailbox = resolveMilesEmail(user?.email) || 'carlos@tacosgavilan.com'
    return {
      id: String(user?.id || '0'),
      name: isProtected ? 'Sistema de Monitoreo' : user?.name || 'Supervisor',
      email: isProtected ? 'noreply@tacosgavilan.com' : resolvedMailbox,
      testRecipientEmail: resolvedMailbox,
      role: normalizedRole,
    }
  }, [user, normalizedRole])

  const todayBiz = useMemo(() => getCaliforniaBusinessDate(), [])

  const [activeTab, setActiveTab] = useState<'trips' | 'hr_dispatch' | 'history' | 'settings'>('trips')
  const [hasLoadedOnce, setHasLoadedOnce] = useState<boolean>(false)
  const [loadingTrips, setLoadingTrips] = useState<boolean>(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [trips, setTrips] = useState<TripRecord[]>([])
  const [todayTripsFallback, setTodayTripsFallback] = useState<TripRecord[]>([])
  const [recurrentEmails, setRecurrentEmails] = useState<RecurrentEmail[]>([])
  const [distances, setDistances] = useState<StoreDistance[]>([])
  const [currentRate, setCurrentRate] = useState<number>(0.76)
  const [editingRate, setEditingRate] = useState<string>('0.76')

  // Dynamic Lists from Database (strictly 16 authorized locations)
  const [storesList, setStoresList] = useState<{ id: string; name: string }[]>(() =>
    buildOfficialStoreFallbackList()
  )
  const [supervisorsList, setSupervisorsList] = useState<{ id: string; name: string; email: string }[]>([])
  const [submissions, setSubmissions] = useState<any[]>([])

  // Single Date Range State + Filters
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [supervisorFilter, setSupervisorFilter] = useState<string>('all')
  const [searchTerm, setSearchTerm] = useState<string>('')
  const [period, setPeriod] = useState<string>('month')
  const [dateRange, setDateRange] = useState<{ start: string; end: string }>(() => {
    const firstDay = `${todayBiz.slice(0, 7)}-01`
    return { start: firstDay, end: todayBiz }
  })

  // Active Store state for "Ruta de Hoy" Field Strip
  const [activeStoreToday, setActiveStoreToday] = useState<string>('')

  // HR Dispatch & Async action states
  const [selectedRecipientEmail, setSelectedRecipientEmail] = useState<string>('raquel@tacosgavilan.com')
  const [customEmailInput, setCustomEmailInput] = useState<string>('')
  const [sendingHr, setSendingHr] = useState<boolean>(false)
  const [syncingInspections, setSyncingInspections] = useState<boolean>(false)
  const [syncProgress, setSyncProgress] = useState<string | null>(null)
  const [exportingCsv, setExportingCsv] = useState<boolean>(false)
  const [downloadingPdfId, setDownloadingPdfId] = useState<string | null>(null)
  const [creatingGapKey, setCreatingGapKey] = useState<string | null>(null)
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' | 'warning' } | null>(null)

  // Inline 2-step confirmation states (ZERO window.confirm!)
  const [confirmDeleteTripId, setConfirmDeleteTripId] = useState<string | null>(null)
  const [deletingTripId, setDeletingTripId] = useState<string | null>(null)
  const [confirmGenerateMatrix, setConfirmGenerateMatrix] = useState<boolean>(false)
  const [confirmDeleteDistId, setConfirmDeleteDistId] = useState<string | null>(null)
  const [deletingDistId, setDeletingDistId] = useState<string | null>(null)

  // Modal state
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false)
  const [isQuickDriveOpen, setIsQuickDriveOpen] = useState<boolean>(false)
  const [quickDriveTargetStoreId, setQuickDriveTargetStoreId] = useState<string | null>(null)
  const [quickDriveTargetStoreName, setQuickDriveTargetStoreName] = useState<string | null>(null)
  const [editingTrip, setEditingTrip] = useState<TripRecord | null>(null)

  // Settings Distance Matrix state
  const [isPopulatingMatrix, setIsPopulatingMatrix] = useState<boolean>(false)
  const [matrixSearch, setMatrixSearch] = useState<string>('')
  const [newOrigin, setNewOrigin] = useState<string>('')
  const [newDest, setNewDest] = useState<string>('')
  const [newDistMiles, setNewDistMiles] = useState<string>('')

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tripsAbortRef = useRef<AbortController | null>(null)
  const refAbortRef = useRef<AbortController | null>(null)
  const processedDeepLinkRef = useRef<string | null>(null)

  const showToast = useCallback((message: string, type: 'success' | 'error' | 'warning') => {
    setToast({ message, type })
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToast(null), 4500)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      tripsAbortRef.current?.abort()
      refAbortRef.current?.abort()
    }
  }, [])

  // Safety: non-admins are restricted strictly to Drive Log tab
  useEffect(() => {
    if (!isAdmin && activeTab !== 'trips') {
      setActiveTab('trips')
    }
  }, [isAdmin, activeTab])

  // Sync active store from localStorage + cross-tab / custom events for "Ruta de Hoy"
  const syncActiveStoreFromStorage = useCallback(() => {
    if (typeof window === 'undefined') return
    try {
      const storedDate = window.localStorage.getItem('teg_supervisor_active_store_date')
      const storedStore = window.localStorage.getItem('teg_supervisor_active_store')
      if (storedStore && storedDate === getCaliforniaBusinessDate()) {
        setActiveStoreToday(normalizeStoreName(storedStore))
      } else {
        setActiveStoreToday('')
      }
    } catch {
      // ignore storage errors
    }
  }, [])

  useEffect(() => {
    syncActiveStoreFromStorage()
    const handleStorage = (ev: StorageEvent) => {
      if (ev.key === 'teg_supervisor_active_store' || ev.key === 'teg_supervisor_active_store_date') {
        syncActiveStoreFromStorage()
      }
    }
    const handleCustom = (ev: Event) => {
      const detail = (ev as CustomEvent<{ store?: string; date?: string }>).detail
      if (detail?.store && (!detail.date || detail.date === getCaliforniaBusinessDate())) {
        setActiveStoreToday(normalizeStoreName(detail.store))
      } else {
        syncActiveStoreFromStorage()
      }
    }
    window.addEventListener('storage', handleStorage)
    window.addEventListener('teg:active-store-updated', handleCustom)
    return () => {
      window.removeEventListener('storage', handleStorage)
      window.removeEventListener('teg:active-store-updated', handleCustom)
    }
  }, [syncActiveStoreFromStorage])

  // One-shot URL deep-link handler (?date=YYYY-MM-DD, ?quickDrive=1&storeId=<id>, ?store=<name>)
  useEffect(() => {
    const paramDate = searchParams.get('date')
    const paramQuickDrive = searchParams.get('quickDrive')
    const paramStoreId = searchParams.get('storeId')
    const paramStore = searchParams.get('store')
    const signature = `${paramDate || ''}|${paramQuickDrive || ''}|${paramStoreId || ''}|${paramStore || ''}`
    if (!paramDate && !paramQuickDrive && !paramStoreId && !paramStore) return
    if (processedDeepLinkRef.current === signature) return
    processedDeepLinkRef.current = signature

    if (paramDate && /^\d{4}-\d{2}-\d{2}$/.test(paramDate)) {
      setPeriod('custom')
      setDateRange({ start: paramDate, end: paramDate })
    }
    if (paramQuickDrive === '1' || paramQuickDrive === 'true') {
      setQuickDriveTargetStoreId(paramStoreId || null)
      setQuickDriveTargetStoreName(paramStore || null)
      setIsQuickDriveOpen(true)
    } else if (paramStore) {
      setSearchTerm(paramStore)
    }

    if (typeof window !== 'undefined') {
      window.history.replaceState({}, '', '/miles')
    }
  }, [searchParams])

  // Fetch reference catalogs with bounded concurrency <= 3 & admin gating
  const fetchReferenceData = useCallback(async () => {
    refAbortRef.current?.abort()
    const controller = new AbortController()
    refAbortRef.current = controller

    try {
      // Batch 1 (concurrency = 2): Stores + Settings/Matrix
      const [storesRes, settingsRes] = await Promise.all([
        milesFetch('/api/stores', {}, 15_000, controller.signal).catch(() => null),
        milesFetch('/api/miles/settings', {}, 15_000, controller.signal).catch(() => null),
      ])

      if (controller.signal.aborted) return

      if (storesRes && storesRes.ok) {
        const jsonStores = await storesRes.json().catch(() => null)
        if (Array.isArray(jsonStores)) {
          const seen = new Set<string>()
          const formatted: { id: string; name: string }[] = []
          for (const s of jsonStores) {
            const rawName = String(s?.name || '').trim()
            const lower = rawName.toLowerCase()
            if (
              !rawName ||
              Number(s?.id) === 99 ||
              lower.includes('corporativa') ||
              lower.includes('corporate') ||
              lower.includes('office') ||
              lower.includes('bodega') ||
              lower.includes('warehouse') ||
              lower.includes('malabar')
            ) {
              continue
            }
            const canonical = normalizeStoreName(rawName)
            if (canonical && !seen.has(canonical)) {
              seen.add(canonical)
              formatted.push({ id: String(s.id), name: canonical })
            }
          }
          formatted.push({ id: 'warehouse', name: WAREHOUSE_NAME })
          setStoresList(sortStoresAlphabetically(formatted, (item) => item.name))
        }
      }

      if (settingsRes && settingsRes.ok) {
        const jsonSettings = await settingsRes.json().catch(() => null)
        if (jsonSettings?.success) {
          const rate = Number(jsonSettings.rate_per_mile) || 0.76
          setCurrentRate(rate)
          setEditingRate(String(rate))
          setDistances(jsonSettings.distances || [])
        }
      }

      // Batch 2 (admin-only, concurrency = 3): Supervisors, Recurrent Emails, Submissions
      if (isAdmin) {
        const [supsRes, emailsRes, subsRes] = await Promise.all([
          milesFetch('/api/miles/supervisors', {}, 15_000, controller.signal).catch(() => null),
          milesFetch('/api/miles/recurrent-emails', {}, 15_000, controller.signal).catch(() => null),
          milesFetch('/api/miles/submissions', {}, 15_000, controller.signal).catch(() => null),
        ])

        if (controller.signal.aborted) return

        if (supsRes && supsRes.ok) {
          const jsonSups = await supsRes.json().catch(() => null)
          if (jsonSups?.success && Array.isArray(jsonSups.supervisors)) {
            setSupervisorsList(jsonSups.supervisors)
          }
        }

        if (emailsRes && emailsRes.ok) {
          const jsonEmails = await emailsRes.json().catch(() => null)
          if (jsonEmails?.success && jsonEmails.emails?.length > 0) {
            const dedupedMap = new Map<string, RecurrentEmail>()
            for (const rec of jsonEmails.emails as RecurrentEmail[]) {
              const cleanEmail = resolveMilesEmail(rec.email).toLowerCase()
              if (!cleanEmail) continue
              const existing = dedupedMap.get(cleanEmail)
              if (existing) {
                existing.use_count = (existing.use_count || 0) + (rec.use_count || 0)
              } else {
                dedupedMap.set(cleanEmail, { ...rec, email: cleanEmail })
              }
            }
            const normalizedEmails = Array.from(dedupedMap.values())
            setRecurrentEmails(normalizedEmails)
            if (normalizedEmails.length > 0) {
              setSelectedRecipientEmail((prev) => {
                const resolvedPrev = resolveMilesEmail(prev).toLowerCase()
                return normalizedEmails.some((e) => e.email === resolvedPrev)
                  ? resolvedPrev
                  : normalizedEmails[0].email
              })
            }
          }
        }

        if (subsRes && subsRes.ok) {
          const jsonSubs = await subsRes.json().catch(() => null)
          if (jsonSubs?.success) {
            setSubmissions(jsonSubs.submissions || [])
          }
        }
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        console.warn('Error fetching MilesIQ reference data:', err)
      }
    }
  }, [isAdmin])

  // Fetch trips strictly scoped to active dateRange (+ today's trips if outside range for Ruta de Hoy)
  const fetchTrips = useCallback(
    async (range: { start: string; end: string } = dateRange) => {
      tripsAbortRef.current?.abort()
      const controller = new AbortController()
      tripsAbortRef.current = controller

      setLoadingTrips(true)
      setLoadError(null)

      try {
        const params = new URLSearchParams()
        if (range.start) params.set('start_date', range.start)
        if (range.end) params.set('end_date', range.end)

        const includesToday =
          (!range.start || todayBiz >= range.start) && (!range.end || todayBiz <= range.end)

        const requests: Promise<Response>[] = [
          milesFetch(`/api/miles?${params.toString()}`, {}, 15_000, controller.signal),
        ]
        if (!includesToday) {
          requests.push(
            milesFetch(
              `/api/miles?start_date=${todayBiz}&end_date=${todayBiz}`,
              {},
              15_000,
              controller.signal
            )
          )
        }

        const [mainRes, todayRes] = await Promise.all(requests)
        if (controller.signal.aborted) return

        const mainJson = await mainRes.json().catch(() => null)
        if (!mainRes.ok || !mainJson?.success) {
          throw new Error(mainJson?.error || t('miles.load_error'))
        }

        setTrips(mainJson.trips || [])

        if (todayRes) {
          const todayJson = await todayRes.json().catch(() => null)
          if (todayRes.ok && todayJson?.success) {
            setTodayTripsFallback(todayJson.trips || [])
          }
        } else {
          setTodayTripsFallback([])
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') return
        console.error('Error loading MilesIQ trips:', err)
        setLoadError(err?.message || t('miles.load_error'))
      } finally {
        if (!controller.signal.aborted) {
          setLoadingTrips(false)
          setHasLoadedOnce(true)
        }
      }
    },
    [dateRange, todayBiz, t]
  )

  useEffect(() => {
    void fetchReferenceData()
  }, [fetchReferenceData])

  useEffect(() => {
    void fetchTrips(dateRange)
  }, [dateRange, fetchTrips])

  const handleManualRefresh = () => {
    void fetchTrips(dateRange)
    void fetchReferenceData()
  }

  // Helper to check if a trip belongs to the current user
  const isOwnTrip = useCallback(
    (trip: TripRecord) => {
      if (String(trip.supervisor_id) === String(currentUser.id)) return true
      if (
        trip.supervisor_email &&
        currentUser.testRecipientEmail &&
        resolveMilesEmail(trip.supervisor_email).toLowerCase() ===
          currentUser.testRecipientEmail.toLowerCase()
      ) {
        return true
      }
      if (
        trip.supervisor_name &&
        user?.name &&
        trip.supervisor_name.toLowerCase() === user.name.toLowerCase()
      ) {
        return true
      }
      return false
    },
    [currentUser.id, currentUser.testRecipientEmail, user?.name]
  )

  // Can modify trip? Locked for submitted_hr/paid (everyone) & approved/rejected (non-admins)
  const canModifyTrip = useCallback(
    (trip: TripRecord): { allowed: boolean; isLockedPayroll: boolean } => {
      const isLockedPayroll = trip.status === 'submitted_hr' || trip.status === 'paid'
      if (isLockedPayroll) return { allowed: false, isLockedPayroll: true }
      if (!isAdmin && (trip.status === 'approved' || trip.status === 'rejected')) {
        return { allowed: false, isLockedPayroll: false }
      }
      return { allowed: true, isLockedPayroll: false }
    },
    [isAdmin]
  )

  // Open modal in create / edit mode
  const handleOpenNewTripModal = () => {
    setEditingTrip(null)
    setIsModalOpen(true)
  }

  const handleOpenEditModal = (trip: TripRecord) => {
    const perms = canModifyTrip(trip)
    if (!perms.allowed) {
      showToast(t('miles.cannot_edit_submitted'), 'warning')
      return
    }
    setEditingTrip(trip)
    setIsModalOpen(true)
  }

  // Handle trip creation or update from TripModal — returns Promise<boolean> strictly!
  const handleSaveTrip = async (tripData: any): Promise<boolean> => {
    try {
      const isEdit = Boolean(tripData.id)
      const url = isEdit ? `/api/miles/${tripData.id}` : '/api/miles'
      const method = isEdit ? 'PUT' : 'POST'

      const res = await milesFetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tripData),
      })
      const json = await res.json().catch(() => null)
      if (res.ok && json?.success) {
        showToast(isEdit ? t('miles.trip_updated') : t('miles.trip_saved'), 'success')
        setEditingTrip(null)
        void fetchTrips(dateRange)
        return true
      } else {
        showToast(json?.error || t('miles.error_save'), 'error')
        return false
      }
    } catch (err: any) {
      showToast(err?.message || t('miles.error_connection'), 'error')
      return false
    }
  }

  // Delete trip (inline 2-step confirmed — ZERO window.confirm!)
  const handleExecuteDeleteTrip = async (id: string) => {
    setDeletingTripId(id)
    try {
      const res = await milesFetch(`/api/miles/${id}`, { method: 'DELETE' })
      const json = await res.json().catch(() => null)
      if (res.ok && json?.success) {
        showToast(t('miles.trip_deleted'), 'warning')
        setTrips((prev) => prev.filter((item) => item.id !== id))
        setTodayTripsFallback((prev) => prev.filter((item) => item.id !== id))
        setConfirmDeleteTripId(null)
      } else {
        showToast(json?.error || t('miles.error_save'), 'error')
      }
    } catch (err: any) {
      showToast(err?.message || t('miles.error_connection'), 'error')
    } finally {
      setDeletingTripId(null)
    }
  }

  // 1-click Gap Resolver with per-gap in-flight lock (prevents duplicate double-taps)
  const handleCreateGapTrip = async (
    gapKey: string,
    gap: {
      origin: string
      dest: string
      supId: string
      supName: string
      supEmail: string
      date: string
      startTime?: string
      distance: number
      amount: number
    }
  ) => {
    if (creatingGapKey) return
    setCreatingGapKey(gapKey)
    try {
      const originLabel = formatMilesLocationLabel(gap.origin)
      const destLabel = formatMilesLocationLabel(gap.dest)
      const res = await milesFetch('/api/miles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          supervisor_id: gap.supId || currentUser.id,
          supervisor_name: gap.supName || currentUser.name,
          supervisor_email: gap.supEmail || currentUser.testRecipientEmail,
          trip_date: gap.date,
          start_time: gap.startTime,
          origin_name: normalizeStoreName(gap.origin),
          destination_name: normalizeStoreName(gap.dest),
          distance_miles: gap.distance,
          rate_per_mile: currentRate,
          purpose: 'Business',
          purpose_notes: `Ruta intermedia detectada (${originLabel} → ${destLabel})`,
          is_round_trip: false,
          parking_amount: 0,
          tolls_amount: 0,
          status: 'pending',
        }),
      })
      const data = await res.json().catch(() => null)
      if (res.ok && data?.success) {
        showToast(t('miles.gap_trip_added'), 'success')
        void fetchTrips(dateRange)
      } else {
        showToast(data?.error || t('miles.error_save'), 'error')
      }
    } catch (err: any) {
      showToast(err?.message || t('miles.error_connection'), 'error')
    } finally {
      setCreatingGapKey(null)
    }
  }

  // Sync trips from supervisor quality inspections across selected date range (sequential, max 31 days)
  const handleSyncInspections = async () => {
    setSyncingInspections(true)
    setSyncProgress(null)
    try {
      const selectedSup = supervisorsList.find(
        (s) => String(s.id) === String(supervisorFilter) || s.name === supervisorFilter
      )
      const targetSupName = !isAdmin
        ? user?.name || currentUser.name
        : selectedSup?.name || (supervisorFilter !== 'all' ? supervisorFilter : undefined)
      const targetSupId = !isAdmin
        ? currentUser.id
        : selectedSup?.id || (supervisorFilter !== 'all' ? supervisorFilter : undefined)

      const endIso = dateRange.end || todayBiz
      const startIso = dateRange.start || endIso

      const buildDateList = (fromIso: string, toIso: string): string[] => {
        const parseIso = (s: string) => {
          const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
          if (!m) return null
          return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0))
        }
        const dStart = parseIso(fromIso)
        const dEnd = parseIso(toIso)
        if (!dStart || !dEnd || dStart > dEnd) return [toIso]
        const list: string[] = []
        const cur = new Date(dStart.getTime())
        while (cur <= dEnd && list.length < 366) {
          const y = cur.getUTCFullYear()
          const mo = String(cur.getUTCMonth() + 1).padStart(2, '0')
          const da = String(cur.getUTCDate()).padStart(2, '0')
          list.push(`${y}-${mo}-${da}`)
          cur.setUTCDate(cur.getUTCDate() + 1)
        }
        return list.length > 31 ? list.slice(-31) : list
      }

      const datesToSync = buildDateList(startIso, endIso)
      let totalCreated = 0
      let failedDays = 0
      let lastSuccessMessage = ''

      for (let i = 0; i < datesToSync.length; i++) {
        const targetDate = datesToSync[i]
        if (datesToSync.length > 1) {
          setSyncProgress(`${i + 1}/${datesToSync.length}`)
        }

        const res = await milesFetch(
          '/api/miles/sync-inspections',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              date: targetDate,
              supervisor_name: targetSupName,
              supervisor_id: targetSupId,
            }),
          },
          45_000
        )
        const data = await res.json().catch(() => null)
        if (res.ok && data?.success) {
          totalCreated += Number(data.trips_created ?? data.created ?? data.createdCount ?? 0) || 0
          if (data.message) lastSuccessMessage = String(data.message)
        } else {
          failedDays += 1
        }
      }

      if (failedDays === datesToSync.length) {
        showToast(t('miles.sync_inspections_error'), 'error')
      } else if (datesToSync.length === 1) {
        showToast(lastSuccessMessage || t('miles.sync_inspections_success'), 'success')
        void fetchTrips(dateRange)
      } else {
        showToast(
          `${t('miles.sync_inspections_success')} (${datesToSync.length - failedDays}/${datesToSync.length} • +${totalCreated} ${t('miles.trips_unit')})`,
          failedDays > 0 ? 'warning' : 'success'
        )
        void fetchTrips(dateRange)
      }
    } catch (err: any) {
      showToast(err?.message || t('miles.error_connection'), 'error')
    } finally {
      setSyncingInspections(false)
      setSyncProgress(null)
    }
  }

  // Dispatch batch report to HR
  const handleSendToHr = async () => {
    const emailToUse = resolveMilesEmail(customEmailInput.trim() || selectedRecipientEmail)
    if (!emailToUse || !emailToUse.includes('@')) {
      showToast(t('miles.valid_email_required'), 'warning')
      return
    }

    try {
      setSendingHr(true)
      const res = await milesFetch(
        '/api/miles/send-hr',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sender_id: currentUser.id,
            sender_name: currentUser.name,
            sender_email: currentUser.testRecipientEmail,
            recipient_email: emailToUse,
            period_start: dateRange.start,
            period_end: dateRange.end,
          }),
        },
        60_000
      )

      const json = await res.json().catch(() => null)
      if (res.ok && json?.success) {
        showToast(`${t('miles.report_sent')} ${emailToUse}`, 'success')
        setCustomEmailInput('')
        void fetchTrips(dateRange)
        void fetchReferenceData()
      } else {
        showToast(json?.error || t('miles.error_send_hr'), 'error')
      }
    } catch (err: any) {
      showToast(err?.message || t('miles.error_send_email'), 'error')
    } finally {
      setSendingHr(false)
    }
  }

  // Dispatch test report to current user's resolved mailbox (carlos@tacosgavilan.com, NEVER noreply@/roque@)
  const handleSendTestToMe = async () => {
    const targetEmail = resolveMilesEmail(currentUser.testRecipientEmail)
    if (!targetEmail || !targetEmail.includes('@')) {
      showToast(t('miles.valid_email_required'), 'error')
      return
    }

    try {
      setSendingHr(true)
      const res = await milesFetch(
        '/api/miles/send-hr',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sender_id: currentUser.id,
            sender_name: currentUser.name,
            sender_email: targetEmail,
            recipient_email: targetEmail,
            period_start: dateRange.start,
            period_end: dateRange.end,
            is_test: true,
          }),
        },
        60_000
      )

      const json = await res.json().catch(() => null)
      if (res.ok && json?.success) {
        showToast(t('miles.test_sent_success').replace('{email}', targetEmail), 'success')
        void fetchReferenceData()
      } else {
        showToast(json?.error || t('miles.error_send_hr'), 'error')
      }
    } catch (err: any) {
      showToast(err?.message || t('miles.error_send_email'), 'error')
    } finally {
      setSendingHr(false)
    }
  }

  // Save mileage rate update
  const handleSaveRate = async () => {
    const val = parseFloat(editingRate)
    if (isNaN(val) || val <= 0) return

    try {
      const res = await milesFetch('/api/miles/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update_rate',
          rate_per_mile: val,
          updated_by: currentUser.id,
        }),
      })
      const json = await res.json().catch(() => null)
      if (res.ok && json?.success) {
        setCurrentRate(val)
        showToast(`${t('miles.rate_updated')}: $${val.toFixed(3)}/mi`, 'success')
      } else {
        showToast(json?.error || t('miles.error_save'), 'error')
      }
    } catch (err: any) {
      showToast(err?.message || t('miles.error_connection'), 'error')
    }
  }

  // Auto-populate missing distance pairs (inline confirmed — ZERO window.confirm!)
  const handleAutoPopulateMatrix = async () => {
    setConfirmGenerateMatrix(false)
    try {
      setIsPopulatingMatrix(true)
      const res = await milesFetch(
        '/api/miles/settings',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'auto_populate_matrix' }),
        },
        30_000
      )
      const json = await res.json().catch(() => null)
      if (res.ok && json?.success) {
        if (json.distances && json.distances.length > 0) {
          setDistances(json.distances)
        }
        showToast(json.message || t('miles.matrix_updated'), 'success')
        void fetchReferenceData()
      } else {
        showToast(json?.error || t('miles.error_matrix'), 'error')
      }
    } catch (err: any) {
      showToast(err?.message || t('miles.error_auto_calc'), 'error')
    } finally {
      setIsPopulatingMatrix(false)
    }
  }

  // Save/update canonical store distance pair
  const handleSaveDistancePair = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newOrigin || !newDest || !newDistMiles || newOrigin === newDest) return
    const parsedMiles = parseFloat(newDistMiles)
    if (!Number.isFinite(parsedMiles) || parsedMiles <= 0) return

    try {
      const res = await milesFetch('/api/miles/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'upsert_distance',
          origin_name: normalizeStoreName(newOrigin),
          destination_name: normalizeStoreName(newDest),
          distance_miles: parsedMiles,
        }),
      })
      const json = await res.json().catch(() => null)
      if (res.ok && json?.success) {
        showToast(t('miles.distance_saved'), 'success')
        setNewOrigin('')
        setNewDest('')
        setNewDistMiles('')
        void fetchReferenceData()
      } else {
        showToast(json?.error || t('miles.error_save'), 'error')
      }
    } catch (err: any) {
      showToast(err?.message || t('miles.error_connection'), 'error')
    }
  }

  // Delete distance matrix pair (inline confirmed)
  const handleDeleteDistancePair = async (id: string) => {
    setDeletingDistId(id)
    try {
      const res = await milesFetch('/api/miles/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete_distance', id }),
      })
      const json = await res.json().catch(() => null)
      if (res.ok && json?.success) {
        setDistances((prev) => prev.filter((d) => d.id !== id))
        setConfirmDeleteDistId(null)
        showToast(t('miles.matrix_updated'), 'warning')
      } else {
        showToast(json?.error || t('miles.error_matrix'), 'error')
      }
    } catch (err: any) {
      showToast(err?.message || t('miles.error_connection'), 'error')
    } finally {
      setDeletingDistId(null)
    }
  }

  // Authenticated Blob CSV Export (works with cookies, Bearer token, and iOS PWA!)
  const handleExportCsv = async () => {
    if (exportingCsv) return
    setExportingCsv(true)
    try {
      const supParam = !isAdmin
        ? currentUser.id
        : supervisorFilter !== 'all'
          ? supervisorFilter
          : ''
      const params = new URLSearchParams({
        start_date: dateRange.start,
        end_date: dateRange.end,
        status: statusFilter,
      })
      if (supParam) params.set('supervisor_id', supParam)

      const res = await milesFetch(`/api/miles/export?${params.toString()}`, {}, 30_000)
      if (!res.ok) {
        const errJson = await res.json().catch(() => null)
        throw new Error(errJson?.error || t('miles.load_error'))
      }
      const blob = await res.blob()
      const objectUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objectUrl
      a.download = `MilesIQ_Reporte_Millas_${getCaliforniaDate()}.csv`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1500)
    } catch (err: any) {
      showToast(err?.message || t('miles.error_connection'), 'error')
    } finally {
      setExportingCsv(false)
    }
  }

  // Authenticated Blob PDF Download per supervisor
  const handleDownloadPdf = async (supId: string, supName: string) => {
    if (downloadingPdfId) return
    setDownloadingPdfId(supId)
    try {
      const params = new URLSearchParams({
        supervisor_id: supId,
        supervisor_name: supName,
        start_date: dateRange.start,
        end_date: dateRange.end,
      })
      const res = await milesFetch(`/api/miles/pdf?${params.toString()}`, {}, 30_000)
      if (!res.ok) {
        const errJson = await res.json().catch(() => null)
        throw new Error(errJson?.error || t('miles.load_error'))
      }
      const blob = await res.blob()
      const objectUrl = URL.createObjectURL(blob)
      const safeName = supName.replace(/[^a-zA-Z0-9_-]+/g, '_')
      const a = document.createElement('a')
      a.href = objectUrl
      a.download = `MilesIQ_${safeName}_${dateRange.start}_${dateRange.end}.pdf`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(() => URL.revokeObjectURL(objectUrl), 2000)
    } catch (err: any) {
      showToast(err?.message || t('miles.error_connection'), 'error')
    } finally {
      setDownloadingPdfId(null)
    }
  }

  // Filtered trips list (sorted strictly trip_date DESC, then start_time DESC business-day minutes)
  const filteredTrips = useMemo(() => {
    return trips
      .filter((trip) => {
        if (!isAdmin && !isOwnTrip(trip)) return false
        if (supervisorFilter !== 'all') {
          const selectedSup = supervisorsList.find(
            (s) => String(s.id) === String(supervisorFilter) || s.name === supervisorFilter
          )
          const matchId =
            String(trip.supervisor_id) === String(supervisorFilter) ||
            (selectedSup && String(trip.supervisor_id) === String(selectedSup.id))
          const matchName =
            trip.supervisor_name === supervisorFilter ||
            (selectedSup && trip.supervisor_name?.toLowerCase() === selectedSup.name.toLowerCase())
          if (!matchId && !matchName) return false
        }
        if (statusFilter !== 'all' && trip.status !== statusFilter) return false
        if (dateRange.start && trip.trip_date < dateRange.start) return false
        if (dateRange.end && trip.trip_date > dateRange.end) return false
        if (searchTerm) {
          const term = searchTerm.toLowerCase()
          const matchName = (trip.supervisor_name || '').toLowerCase().includes(term)
          const matchOrig = (trip.origin_name || '').toLowerCase().includes(term)
          const matchDest = (trip.destination_name || '').toLowerCase().includes(term)
          const matchNotes = (trip.purpose_notes || '').toLowerCase().includes(term)
          if (!matchName && !matchOrig && !matchDest && !matchNotes) return false
        }
        return true
      })
      .sort((a, b) => {
        if (a.trip_date !== b.trip_date) {
          return b.trip_date.localeCompare(a.trip_date)
        }
        const minA = parseTimeToMinutes(a.start_time, a.created_at)
        const minB = parseTimeToMinutes(b.start_time, b.created_at)
        if (minA !== minB) {
          return minB - minA
        }
        return (b.created_at || '').localeCompare(a.created_at || '')
      })
  }, [trips, statusFilter, supervisorFilter, dateRange, searchTerm, isAdmin, isOwnTrip, supervisorsList])

  // Dynamic Summary Metrics (recalculated live from filteredTrips — matches desktop tfoot & mobile subtotal!)
  const metrics = useMemo(() => {
    const reimbursableTrips = filteredTrips.filter(isReimbursableTrip)
    const totalMiles = reimbursableTrips.reduce((s, item) => s + (Number(item.distance_miles) || 0), 0)
    const totalReimbursement = reimbursableTrips.reduce(
      (s, item) => s + computeTripTotal(item, currentRate),
      0
    )
    const totalExpenses = reimbursableTrips.reduce(
      (s, item) => s + (Number(item.parking_amount) || 0) + (Number(item.tolls_amount) || 0),
      0
    )
    const pendingCount = filteredTrips.filter((item) => item.status === 'pending').length
    const hrCount = filteredTrips.filter(
      (item) => item.status === 'submitted_hr' || item.status === 'paid'
    ).length

    return {
      totalTrips: filteredTrips.length,
      reimbursableCount: reimbursableTrips.length,
      totalMiles,
      totalReimbursement,
      totalExpenses,
      pendingCount,
      hrCount,
    }
  }, [filteredTrips, currentRate])

  // "Ruta de Hoy" Field Strip metrics & current location
  const todayFieldSummary = useMemo(() => {
    const pool = todayTripsFallback.length > 0 ? todayTripsFallback : trips
    const todaysTrips = pool
      .filter((item) => {
        if (item.trip_date !== todayBiz) return false
        if (item.status === 'rejected') return false
        if (!isAdmin) return isOwnTrip(item)
        if (supervisorFilter !== 'all') {
          const selectedSup = supervisorsList.find(
            (s) => String(s.id) === String(supervisorFilter) || s.name === supervisorFilter
          )
          return (
            String(item.supervisor_id) === String(supervisorFilter) ||
            (selectedSup && String(item.supervisor_id) === String(selectedSup.id))
          )
        }
        return true
      })
      .sort((a, b) => {
        const minA = parseTimeToMinutes(a.start_time, a.created_at)
        const minB = parseTimeToMinutes(b.start_time, b.created_at)
        return minA - minB
      })

    const latestTrip = todaysTrips[todaysTrips.length - 1]
    const latestTripEnd = latestTrip
      ? normalizeStoreName(latestTrip.is_round_trip ? latestTrip.origin_name : latestTrip.destination_name)
      : ''
    const resolvedLocation = activeStoreToday || latestTripEnd || ''
    const inspectableStoreId = resolveInspectableStoreId(resolvedLocation)

    const miles = todaysTrips
      .filter(isReimbursableTrip)
      .reduce((s, item) => s + (Number(item.distance_miles) || 0), 0)
    const amount = todaysTrips
      .filter(isReimbursableTrip)
      .reduce((s, item) => s + computeTripTotal(item, currentRate), 0)

    const uniqueStops = new Set<string>()
    todaysTrips.forEach((item) => {
      if (item.origin_name) uniqueStops.add(normalizeStoreName(item.origin_name))
      if (item.destination_name) uniqueStops.add(normalizeStoreName(item.destination_name))
    })
    if (resolvedLocation) uniqueStops.add(resolvedLocation)

    return {
      tripsCount: todaysTrips.length,
      stopsCount: uniqueStops.size,
      miles,
      amount,
      currentLocation: resolvedLocation,
      inspectableStoreId,
    }
  }, [
    todayTripsFallback,
    trips,
    todayBiz,
    isAdmin,
    isOwnTrip,
    supervisorFilter,
    supervisorsList,
    activeStoreToday,
    currentRate,
  ])

  // Summaries per supervisor for HR dispatch tab (matches POST /api/miles/send-hr: Business + pending/approved)
  const supervisorSummaries = useMemo(() => {
    const map: Record<
      string,
      {
        id: string
        name: string
        email: string
        tripsCount: number
        totalMiles: number
        totalParking: number
        totalTolls: number
        totalAmount: number
      }
    > = {}

    const targetTrips = trips.filter((item) => {
      if (item.purpose !== 'Business') return false
      if (item.status !== 'pending' && item.status !== 'approved') return false
      if (dateRange.start && item.trip_date < dateRange.start) return false
      if (dateRange.end && item.trip_date > dateRange.end) return false
      return true
    })

    targetTrips.forEach((item) => {
      const key = item.supervisor_id || item.supervisor_name
      if (!map[key]) {
        map[key] = {
          id: key,
          name: item.supervisor_name,
          email: resolveMilesEmail(item.supervisor_email),
          tripsCount: 0,
          totalMiles: 0,
          totalParking: 0,
          totalTolls: 0,
          totalAmount: 0,
        }
      }

      const m = Number(item.distance_miles) || 0
      const p = Number(item.parking_amount) || 0
      const to = Number(item.tolls_amount) || 0
      const tot = computeTripTotal(item, currentRate)

      map[key].tripsCount += 1
      map[key].totalMiles += m
      map[key].totalParking += p
      map[key].totalTolls += to
      map[key].totalAmount += tot
    })

    return Object.values(map)
  }, [trips, dateRange, currentRate])

  // Route Gap Detector aligned with lib/miles-sync-engine.ts (Business non-rejected/non-draft, normalized names, 4.5 mi fallback)
  const detectedRouteGapsGrouped = useMemo(() => {
    const getExactDistance = (orig: string, dest: string): number => {
      const normOrig = normalizeStoreName(orig)
      const normDest = normalizeStoreName(dest)
      const normOrigLow = normOrig.toLowerCase()
      const normDestLow = normDest.toLowerCase()
      const match = distances.find((d) => {
        const dOrig = normalizeStoreName(d.origin_name).toLowerCase()
        const dDest = normalizeStoreName(d.destination_name).toLowerCase()
        return (
          (dOrig === normOrigLow && dDest === normDestLow) ||
          (dOrig === normDestLow && dDest === normOrigLow)
        )
      })
      if (match && Number(match.distance_miles) > 0) {
        return Number(match.distance_miles)
      }
      const c1 = CANONICAL_STORE_COORDINATES[normOrig] || CANONICAL_STORE_COORDINATES[orig]
      const c2 = CANONICAL_STORE_COORDINATES[normDest] || CANONICAL_STORE_COORDINATES[dest]
      if (c1 && c2 && c1.lat && c2.lat) {
        return parseFloat((haversineDistanceMiles(c1.lat, c1.lng, c2.lat, c2.lng) * 1.1).toFixed(2))
      }
      return FALLBACK_DEFAULT_MILES
    }

    const bySupAndDate: Record<
      string,
      {
        supId: string
        supName: string
        supEmail: string
        date: string
        trips: TripRecord[]
      }
    > = {}

    trips.forEach((item) => {
      if (!isReimbursableTrip(item) || item.status === 'draft') return
      if (!isAdmin && !isOwnTrip(item)) return
      if (supervisorFilter !== 'all') {
        const selectedSup = supervisorsList.find(
          (s) => String(s.id) === String(supervisorFilter) || s.name === supervisorFilter
        )
        const matchId =
          String(item.supervisor_id) === String(supervisorFilter) ||
          (selectedSup && String(item.supervisor_id) === String(selectedSup.id))
        const matchName =
          item.supervisor_name === supervisorFilter ||
          (selectedSup && item.supervisor_name?.toLowerCase() === selectedSup.name.toLowerCase())
        if (!matchId && !matchName) return
      }
      if (dateRange.start && item.trip_date < dateRange.start) return
      if (dateRange.end && item.trip_date > dateRange.end) return

      const supKey = item.supervisor_id || item.supervisor_name || 'Unknown'
      const key = `${supKey}__${item.trip_date}`
      if (!bySupAndDate[key]) {
        bySupAndDate[key] = {
          supId: item.supervisor_id,
          supName: item.supervisor_name,
          supEmail: resolveMilesEmail(item.supervisor_email),
          date: item.trip_date,
          trips: [],
        }
      }
      bySupAndDate[key].trips.push(item)
    })

    const groups: {
      supervisorId: string
      supervisorName: string
      supervisorEmail: string
      date: string
      gaps: {
        origin: string
        dest: string
        supId: string
        supName: string
        supEmail: string
        date: string
        startTime?: string
        distance: number
        amount: number
      }[]
    }[] = []

    Object.values(bySupAndDate).forEach((item) => {
      const sorted = [...item.trips].sort((a, b) => {
        const minA = parseTimeToMinutes(a.start_time, a.created_at)
        const minB = parseTimeToMinutes(b.start_time, b.created_at)
        return minA - minB
      })

      const dayGaps: (typeof groups)[number]['gaps'] = []

      for (let i = 0; i < sorted.length - 1; i++) {
        const current = sorted[i]
        const next = sorted[i + 1]

        const rawOrig = current.is_round_trip ? current.origin_name : current.destination_name
        const rawDest = next.origin_name
        if (!rawOrig || !rawDest) continue

        const normOrig = normalizeStoreName(rawOrig)
        const normDest = normalizeStoreName(rawDest)
        if (!normOrig || !normDest || normOrig.toLowerCase() === normDest.toLowerCase()) continue

        const minCurrent = parseTimeToMinutes(current.start_time, current.created_at)
        const minNext = parseTimeToMinutes(next.start_time, next.created_at)

        // Check if leg already exists in the surrounding time window (supports multi-visit A->B->A->B)
        const alreadyLogged = sorted.some((tr) => {
          const tOrig = normalizeStoreName(tr.origin_name).toLowerCase()
          const tDest = normalizeStoreName(tr.destination_name).toLowerCase()
          const pairMatches =
            (tOrig === normOrig.toLowerCase() && tDest === normDest.toLowerCase()) ||
            (tr.is_round_trip && tOrig === normDest.toLowerCase() && tDest === normOrig.toLowerCase())
          if (!pairMatches) return false
          const trMin = parseTimeToMinutes(tr.start_time, tr.created_at)
          if (minCurrent >= 0 && minNext >= minCurrent && trMin >= 0) {
            return trMin >= minCurrent - 15 && trMin <= minNext + 15
          }
          return true
        })

        if (!alreadyLogged) {
          const dist = getExactDistance(normOrig, normDest)
          const amt = parseFloat((dist * currentRate).toFixed(2))

          let estimatedStartTime = ''
          if (minCurrent >= 0 && minNext > minCurrent) {
            estimatedStartTime = formatMinutesToTime(Math.round((minCurrent + minNext) / 2))
          } else if (minCurrent >= 0) {
            estimatedStartTime = formatMinutesToTime(minCurrent + 25)
          } else if (minNext >= 25) {
            estimatedStartTime = formatMinutesToTime(minNext - 25)
          }

          if (
            !dayGaps.some(
              (g) =>
                normalizeStoreName(g.origin).toLowerCase() === normOrig.toLowerCase() &&
                normalizeStoreName(g.dest).toLowerCase() === normDest.toLowerCase()
            )
          ) {
            dayGaps.push({
              origin: normOrig,
              dest: normDest,
              supId: item.supId,
              supName: item.supName,
              supEmail: item.supEmail,
              date: item.date,
              startTime: estimatedStartTime,
              distance: dist,
              amount: amt,
            })
          }
        }
      }

      if (dayGaps.length > 0) {
        groups.push({
          supervisorId: item.supId,
          supervisorName: item.supName,
          supervisorEmail: item.supEmail,
          date: item.date,
          gaps: dayGaps,
        })
      }
    })

    return groups.sort((a, b) => b.date.localeCompare(a.date))
  }, [trips, isAdmin, isOwnTrip, supervisorFilter, supervisorsList, dateRange, distances, currentRate])

  const totalPendingGapsCount = useMemo(
    () => detectedRouteGapsGrouped.reduce((acc, g) => acc + g.gaps.length, 0),
    [detectedRouteGapsGrouped]
  )

  // Filtered Settings Distance Matrix
  const filteredDistances = useMemo(() => {
    const q = matrixSearch.trim().toLowerCase()
    if (!q) return distances
    return distances.filter(
      (d) =>
        formatMilesLocationLabel(d.origin_name).toLowerCase().includes(q) ||
        formatMilesLocationLabel(d.destination_name).toLowerCase().includes(q) ||
        formatStoreDisplayName(d.origin_name).toLowerCase().includes(q) ||
        formatStoreDisplayName(d.destination_name).toLowerCase().includes(q) ||
        d.origin_name.toLowerCase().includes(q) ||
        d.destination_name.toLowerCase().includes(q)
    )
  }, [distances, matrixSearch])

  const renderPurposeLabel = (purpose?: string) => {
    if (purpose === 'Personal') return t('miles.purpose_personal')
    if (purpose === 'Commute') return t('miles.purpose_commute')
    return t('miles.purpose_business')
  }

  const renderStatusBadge = (status: TripRecord['status']) => {
    switch (status) {
      case 'submitted_hr':
        return (
          <span className="inline-flex px-2.5 py-1 rounded-md text-[10px] font-bold bg-purple-100 text-purple-700 dark:bg-purple-950/60 dark:text-purple-300 border border-purple-200 dark:border-purple-800">
            {t('miles.badge_submitted_hr')}
          </span>
        )
      case 'pending':
        return (
          <span className="inline-flex px-2.5 py-1 rounded-md text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
            {t('miles.badge_pending')}
          </span>
        )
      case 'approved':
        return (
          <span className="inline-flex px-2.5 py-1 rounded-md text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
            {t('miles.badge_approved')}
          </span>
        )
      case 'paid':
        return (
          <span className="inline-flex px-2.5 py-1 rounded-md text-[10px] font-bold bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
            {t('miles.badge_paid')}
          </span>
        )
      case 'rejected':
        return (
          <span className="inline-flex px-2.5 py-1 rounded-md text-[10px] font-bold bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300 border border-red-200 dark:border-red-800">
            {t('miles.badge_rejected')}
          </span>
        )
      case 'draft':
      default:
        return (
          <span className="inline-flex px-2.5 py-1 rounded-md text-[10px] font-bold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
            {t('miles.badge_draft')}
          </span>
        )
    }
  }

  const renderSourcePill = (trip: TripRecord, source: TripSourceType) => {
    const base = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border'
    if (source === 'inspection') {
      const cls = `${base} bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800`
      if (trip.inspection_id) {
        return (
          <button
            type="button"
            onClick={() => router.push(`/inspecciones?openId=${trip.inspection_id}`)}
            className={`${cls} hover:bg-emerald-100 dark:hover:bg-emerald-900/60 cursor-pointer transition-colors`}
            title={t('miles.open_inspections')}
          >
            <ClipboardCheck size={10} />
            <span>{t('miles.source_inspection')}</span>
          </button>
        )
      }
      return (
        <span className={cls}>
          <ClipboardCheck size={10} />
          <span>{t('miles.source_inspection')}</span>
        </span>
      )
    }
    if (source === 'quick_drive') {
      return (
        <span
          className={`${base} bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300 border-blue-200 dark:border-blue-800`}
        >
          <Navigation size={10} />
          <span>{t('miles.source_quick_drive')}</span>
        </span>
      )
    }
    if (source === 'gps') {
      return (
        <span
          className={`${base} bg-sky-50 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300 border-sky-200 dark:border-sky-800`}
        >
          <MapPin size={10} />
          <span>{t('miles.source_gps')}</span>
        </span>
      )
    }
    if (source === 'gap') {
      return (
        <span
          className={`${base} bg-amber-50 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300 border-amber-200 dark:border-amber-800`}
        >
          <AlertCircle size={10} />
          <span>{t('miles.source_gap')}</span>
        </span>
      )
    }
    return (
      <span
        className={`${base} bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 border-slate-200 dark:border-slate-700`}
      >
        {t('miles.source_manual')}
      </span>
    )
  }

  // Initial fullscreen loader ONLY before first response arrives
  if (!hasLoadedOnce && loadingTrips) {
    return <SurpriseLoader />
  }

  const localeTag = language === 'en' ? 'en-US' : 'es-MX'

  return (
    <div className="w-full min-w-0 text-slate-900 dark:text-slate-100 overflow-x-clip">
      {/* Toast Notification (preserved at top-20 right-6 z-[9999] with responsive max-width) */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: -16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -16 }}
            className={`fixed top-20 right-4 sm:right-6 z-[9999] max-w-[calc(100vw-2rem)] px-4 py-3 rounded-xl shadow-xl flex items-center gap-2.5 text-xs sm:text-sm font-semibold border backdrop-blur-md ${
              toast.type === 'success'
                ? 'bg-emerald-600/95 text-white border-emerald-500'
                : toast.type === 'warning'
                  ? 'bg-amber-600/95 text-white border-amber-500'
                  : 'bg-red-600/95 text-white border-red-500'
            }`}
          >
            {toast.type === 'success' ? (
              <CheckCircle2 size={17} className="shrink-0" />
            ) : (
              <AlertTriangle size={17} className="shrink-0" />
            )}
            <span className="break-words">{toast.message}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Container (aligned with ClientLayout isModernFullBleedMobile: zero double padding, zero dead bottom space, clears lg+ floating toolbar) */}
      <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-0 pt-4 sm:pt-5 lg:pt-12 pb-8 lg:pb-10 space-y-4 sm:space-y-5">
        {/* 1. CABECERA LIMPIA SM TEG (Patrón app/inspecciones/page.tsx) */}
        <header className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3.5 sm:gap-4 border-b border-slate-200 dark:border-slate-800 pb-4 sm:pb-5">
          <div className="flex items-start gap-3 sm:gap-3.5 min-w-0">
            <span className="p-2 sm:p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-900/60 shadow-2xs shrink-0 mt-0.5">
              <Car className="w-5 h-5" />
            </span>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl md:text-2xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight">
                {t('miles.title')}
              </h1>
              <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5 leading-snug">
                {t('miles.subtitle')}
              </p>
            </div>
          </div>

          {/* Sober SM TEG Button Hierarchy: 2 compact mobile rows matching /inspecciones, wrapping row on sm+ */}
          <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 w-full xl:w-auto min-w-0">
            <div className="grid grid-cols-2 sm:contents gap-2">
              <button
                type="button"
                onClick={handleOpenNewTripModal}
                className="min-h-[44px] min-w-0 inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs sm:text-sm font-bold shadow-sm transition-colors cursor-pointer"
              >
                <Plus className="w-4 h-4 shrink-0" />
                <span className="truncate">{t('miles.log_trip')}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setQuickDriveTargetStoreId(null)
                  setQuickDriveTargetStoreName(null)
                  setIsQuickDriveOpen(true)
                }}
                className="min-h-[44px] min-w-0 inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 text-xs sm:text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <Navigation className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                <span className="truncate">{stripLeadingEmoji(t('miles.quick_drive'))}</span>
              </button>
            </div>

            <div className="flex items-center gap-2 sm:contents min-w-0">
              <button
                type="button"
                onClick={handleSyncInspections}
                disabled={syncingInspections}
                title={t('miles.sync_inspections_desc')}
                aria-label={t('miles.sync_inspections')}
                className="flex-1 sm:flex-none min-w-0 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-2 sm:px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 text-xs sm:text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <ShieldCheck
                  className={`w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 ${syncingInspections ? 'animate-spin' : ''}`}
                />
                <span className="sm:hidden truncate">
                  {syncingInspections
                    ? syncProgress
                      ? `${t('miles.syncing_inspections')} (${syncProgress})`
                      : t('miles.syncing_inspections')
                    : language === 'en'
                      ? 'Sync'
                      : 'Sincronizar'}
                </span>
                <span className="hidden sm:inline whitespace-nowrap">
                  {syncingInspections
                    ? syncProgress
                      ? `${t('miles.syncing_inspections')} (${syncProgress})`
                      : t('miles.syncing_inspections')
                    : t('miles.sync_inspections')}
                </span>
              </button>

              <button
                type="button"
                onClick={() => router.push('/inspecciones')}
                title={t('miles.open_inspections')}
                aria-label={t('miles.open_inspections')}
                className="flex-1 sm:flex-none min-w-0 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-2 sm:px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs sm:text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <ClipboardCheck className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                <span className="sm:hidden truncate">
                  {language === 'en' ? 'Inspections' : 'Inspecciones'}
                </span>
                <span className="hidden sm:inline whitespace-nowrap">{t('miles.open_inspections')}</span>
              </button>

              <button
                type="button"
                onClick={handleExportCsv}
                disabled={exportingCsv}
                title={t('miles.export_csv')}
                aria-label={t('miles.export_csv')}
                className="w-[44px] sm:w-auto shrink-0 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-0 sm:px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 text-xs sm:text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <Download
                  className={`w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0 ${exportingCsv ? 'animate-bounce' : ''}`}
                />
                <span className="hidden sm:inline whitespace-nowrap">{t('miles.export_csv')}</span>
              </button>

              <button
                type="button"
                onClick={handleManualRefresh}
                disabled={loadingTrips}
                title={t('miles.retry_load')}
                aria-label={t('miles.retry_load')}
                className="w-[44px] h-[44px] shrink-0 inline-flex items-center justify-center rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
              >
                <RefreshCw
                  className={`w-4 h-4 text-slate-500 dark:text-slate-400 ${loadingTrips ? 'animate-spin' : ''}`}
                />
              </button>
            </div>
          </div>
        </header>

        {/* Inline Error Banner with Retry (never show silent empty state on network failure) */}
        {loadError && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 px-4 py-3 rounded-xl text-sm font-semibold">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{loadError}</span>
            </div>
            <button
              type="button"
              onClick={handleManualRefresh}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 text-xs font-bold hover:bg-red-50 dark:hover:bg-red-950/60 transition-colors cursor-pointer self-start sm:self-auto"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{t('miles.retry_load')}</span>
            </button>
          </div>
        )}

        {/* 2. EXECUTIVE KPI CARDS (Clickable, border-l-4 SM TEG standard, tabular-nums, zero truncation) */}
        <section className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
          <button
            type="button"
            onClick={() => {
              setStatusFilter('all')
              setActiveTab('trips')
            }}
            className={`text-left bg-white dark:bg-slate-900 p-3 sm:p-4 min-w-0 rounded-xl border shadow-2xs transition-all cursor-pointer border-l-4 flex flex-col justify-between ${
              statusFilter === 'all' && activeTab === 'trips'
                ? 'border-red-300 dark:border-red-700 border-l-red-600 ring-1 ring-red-500/20'
                : 'border-slate-200 dark:border-slate-800 border-l-slate-400 dark:border-l-slate-600 hover:border-slate-300 dark:hover:border-slate-700'
            }`}
          >
            <span className="text-[10px] sm:text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wide sm:tracking-wider leading-snug block">
              {t('miles.total_drives')}
            </span>
            <div className="text-lg sm:text-2xl font-bold text-slate-900 dark:text-white leading-tight mt-1 tabular-nums">
              {metrics.totalTrips}
            </div>
            <span className="text-[11px] leading-snug text-slate-500 dark:text-slate-400 block mt-1 break-words">
              {isAdmin
                ? supervisorFilter !== 'all'
                  ? supervisorsList.find(
                      (s) => String(s.id) === String(supervisorFilter) || s.name === supervisorFilter
                    )?.name || supervisorFilter
                  : t('miles.all_supervisors')
                : user?.name || currentUser.name}
            </span>
          </button>

          <div className="bg-white dark:bg-slate-900 p-3 sm:p-4 min-w-0 rounded-xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-blue-600 shadow-2xs flex flex-col justify-between">
            <span className="text-[10px] sm:text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wide sm:tracking-wider leading-snug block">
              {t('miles.total_miles')}
            </span>
            <div className="text-lg sm:text-2xl font-bold text-blue-700 dark:text-blue-400 leading-tight mt-1 tabular-nums flex items-baseline flex-wrap gap-x-1">
              <span>{metrics.totalMiles.toFixed(2)}</span>
              <span className="text-[11px] sm:text-sm font-semibold">mi</span>
            </div>
            <span className="text-[11px] leading-snug text-slate-500 dark:text-slate-400 block mt-1 tabular-nums">
              ${currentRate.toFixed(3)}/mi {t('miles.irs_rate_label')}
            </span>
          </div>

          <div className="bg-white dark:bg-slate-900 p-3 sm:p-4 min-w-0 rounded-xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-emerald-600 shadow-2xs flex flex-col justify-between">
            <span className="text-[10px] sm:text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wide sm:tracking-wider leading-snug block">
              {t('miles.reimbursement')}
            </span>
            <div className="text-lg sm:text-2xl font-bold text-emerald-700 dark:text-emerald-400 leading-tight mt-1 tabular-nums flex items-baseline flex-wrap gap-x-1">
              <span>${metrics.totalReimbursement.toFixed(2)}</span>
              <span className="text-[11px] sm:text-sm font-semibold">USD</span>
            </div>
            <span className="text-[11px] leading-snug text-slate-500 dark:text-slate-400 block mt-1">
              {t('miles.includes_tolls_parking')}
            </span>
          </div>

          <button
            type="button"
            onClick={() => {
              setStatusFilter((prev) => (prev === 'pending' ? 'submitted_hr' : prev === 'submitted_hr' ? 'all' : 'pending'))
              setActiveTab('trips')
            }}
            className={`text-left bg-white dark:bg-slate-900 p-3 sm:p-4 min-w-0 rounded-xl border shadow-2xs transition-all cursor-pointer border-l-4 flex flex-col justify-between ${
              statusFilter === 'submitted_hr' || statusFilter === 'pending'
                ? 'border-amber-400 dark:border-amber-700 border-l-amber-500 ring-1 ring-amber-500/20'
                : 'border-slate-200 dark:border-slate-800 border-l-purple-600 hover:border-slate-300 dark:hover:border-slate-700'
            }`}
          >
            <span className="text-[10px] sm:text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wide sm:tracking-wider leading-snug block">
              {t('miles.sent_to_hr')}
            </span>
            <div className="text-lg sm:text-2xl font-bold text-purple-700 dark:text-purple-400 leading-tight mt-1 tabular-nums flex items-baseline flex-wrap gap-x-1">
              <span>{metrics.hrCount}</span>
              <span className="text-[11px] sm:text-sm font-semibold">{t('miles.trips_unit')}</span>
            </div>
            <span className="text-[11px] leading-snug text-slate-500 dark:text-slate-400 block mt-1 tabular-nums">
              {metrics.pendingCount} {t('miles.pending_dispatch')}
            </span>
          </button>
        </section>

        {/* 3. TAB NAVIGATION (Admin only — 2x2 segmented grid on <sm, Red-600 underline on sm+) */}
        {isAdmin && (
          <div>
            {/* Mobile 2x2 Segmented Grid: all 4 tabs visible & tappable with zero mid-word clipping */}
            <nav
              className="grid grid-cols-2 gap-1.5 sm:hidden bg-slate-100/90 dark:bg-slate-900/90 p-1.5 rounded-2xl border border-slate-200 dark:border-slate-800"
              aria-label="MilesIQ Tabs Mobile"
            >
              <button
                type="button"
                onClick={() => setActiveTab('trips')}
                className={`min-h-[42px] px-2.5 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer leading-tight min-w-0 ${
                  activeTab === 'trips'
                    ? 'bg-white dark:bg-slate-800 text-red-600 dark:text-red-400 shadow-2xs ring-1 ring-red-200 dark:ring-red-900/60'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Car size={15} className="shrink-0" />
                <span className="truncate">{t('miles.tab_drive_log')}</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('hr_dispatch')}
                className={`min-h-[42px] px-2.5 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer leading-tight min-w-0 ${
                  activeTab === 'hr_dispatch'
                    ? 'bg-white dark:bg-slate-800 text-red-600 dark:text-red-400 shadow-2xs ring-1 ring-red-200 dark:ring-red-900/60'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Mail size={15} className="shrink-0" />
                <span className="truncate">{language === 'en' ? 'HR Dispatch' : 'Despacho RRHH'}</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('history')}
                className={`min-h-[42px] px-2.5 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer leading-tight min-w-0 ${
                  activeTab === 'history'
                    ? 'bg-white dark:bg-slate-800 text-red-600 dark:text-red-400 shadow-2xs ring-1 ring-red-200 dark:ring-red-900/60'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <FileSpreadsheet size={15} className="shrink-0" />
                <span className="truncate">{language === 'en' ? 'History' : 'Historial'}</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('settings')}
                className={`min-h-[42px] px-2.5 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer leading-tight min-w-0 ${
                  activeTab === 'settings'
                    ? 'bg-white dark:bg-slate-800 text-red-600 dark:text-red-400 shadow-2xs ring-1 ring-red-200 dark:ring-red-900/60'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Settings size={15} className="shrink-0" />
                <span className="truncate">{language === 'en' ? 'Matrix & Rate' : 'Matriz y Tarifa'}</span>
              </button>
            </nav>

            {/* Tablet / Desktop Red-600 Underline Tabs */}
            <div className="hidden sm:block border-b border-slate-200 dark:border-slate-800">
              <nav
                className="flex gap-1 overflow-x-auto no-scrollbar -mb-px"
                aria-label="MilesIQ Tabs"
              >
                <button
                  type="button"
                  onClick={() => setActiveTab('trips')}
                  className={`px-3 sm:px-4 py-2.5 sm:py-3 text-xs sm:text-sm font-bold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    activeTab === 'trips'
                      ? 'border-red-600 text-red-600 dark:text-red-400'
                      : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                  }`}
                >
                  <Car size={16} className="shrink-0" />
                  <span>{t('miles.tab_drive_log')}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveTab('hr_dispatch')}
                  className={`px-3 sm:px-4 py-2.5 sm:py-3 text-xs sm:text-sm font-bold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    activeTab === 'hr_dispatch'
                      ? 'border-red-600 text-red-600 dark:text-red-400'
                      : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                  }`}
                >
                  <Mail size={16} className="shrink-0" />
                  <span>{t('miles.tab_hr_dispatch')}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveTab('history')}
                  className={`px-3 sm:px-4 py-2.5 sm:py-3 text-xs sm:text-sm font-bold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    activeTab === 'history'
                      ? 'border-red-600 text-red-600 dark:text-red-400'
                      : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                  }`}
                >
                  <FileSpreadsheet size={16} className="shrink-0" />
                  <span>{t('miles.tab_history')}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveTab('settings')}
                  className={`px-3 sm:px-4 py-2.5 sm:py-3 text-xs sm:text-sm font-bold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    activeTab === 'settings'
                      ? 'border-red-600 text-red-600 dark:text-red-400'
                      : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                  }`}
                >
                  <Settings size={16} className="shrink-0" />
                  <span>{t('miles.tab_settings')}</span>
                </button>
              </nav>
            </div>
          </div>
        )}

        {/* TAB 1: DRIVE LOG */}
        {activeTab === 'trips' && (
          <div className={`space-y-4 transition-opacity ${loadingTrips ? 'opacity-65' : ''}`}>
            {/* "Ruta de Hoy" Field Strip — Supervisor ↔ MilesIQ Bridge */}
            <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 p-3.5 sm:p-4 shadow-2xs flex flex-col lg:flex-row lg:items-center justify-between gap-3 min-w-0">
              <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-3 sm:gap-5 min-w-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="p-2 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-600 dark:text-red-400 shrink-0">
                    <MapPin className="w-4 h-4" />
                  </span>
                  <div className="min-w-0">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                      {t('miles.today_route_title')} • {todayBiz}
                    </span>
                    <div className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap leading-snug">
                      <span className="break-words">
                        {t('miles.today_current_location')}:{' '}
                        <span className="text-red-600 dark:text-red-400">
                          {todayFieldSummary.currentLocation
                            ? formatMilesLocationLabel(todayFieldSummary.currentLocation)
                            : t('miles.today_no_location')}
                        </span>
                      </span>
                    </div>
                  </div>
                </div>

                <div className="w-full sm:w-auto flex flex-wrap items-center justify-between sm:justify-start gap-x-2.5 gap-y-1 text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/60 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 tabular-nums">
                  <span className="font-bold">
                    {todayFieldSummary.stopsCount} {t('miles.today_stops')}
                  </span>
                  <span className="text-slate-300 dark:text-slate-600">•</span>
                  <span className="font-bold text-blue-700 dark:text-blue-400">
                    {todayFieldSummary.miles.toFixed(2)} mi
                  </span>
                  <span className="text-slate-300 dark:text-slate-600">•</span>
                  <span className="font-bold text-emerald-700 dark:text-emerald-400">
                    ${todayFieldSummary.amount.toFixed(2)} USD
                  </span>
                </div>
              </div>

              <div
                className={`${
                  todayFieldSummary.inspectableStoreId ? 'grid grid-cols-2' : 'grid grid-cols-1'
                } sm:flex gap-2 w-full lg:w-auto shrink-0`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setQuickDriveTargetStoreId(null)
                    setQuickDriveTargetStoreName(null)
                    setIsQuickDriveOpen(true)
                  }}
                  className="min-h-[44px] min-w-0 inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold shadow-2xs transition-colors cursor-pointer"
                >
                  <Navigation className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{stripLeadingEmoji(t('miles.quick_drive'))}</span>
                </button>

                {todayFieldSummary.inspectableStoreId && (
                  <button
                    type="button"
                    onClick={() =>
                      router.push(`/inspecciones/nueva?storeId=${todayFieldSummary.inspectableStoreId}`)
                    }
                    className="min-h-[44px] min-w-0 inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 text-xs font-bold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
                  >
                    <ClipboardCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span className="truncate">{t('miles.start_inspection_here')}</span>
                  </button>
                )}
              </div>
            </section>

            {/* SM TEG White Filter Bar (Full-width mobile grid matching /inspecciones, text-base sm:text-sm for iOS) */}
            <div className="bg-white dark:bg-slate-900 p-3.5 sm:p-4 rounded-2xl border border-slate-200 dark:border-slate-800 flex flex-col lg:flex-row gap-3 items-stretch lg:items-center justify-between shadow-2xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 w-full min-w-0 flex-1">
                {/* Search Input */}
                <div
                  className={`relative w-full min-w-0 ${
                    isAdmin && supervisorsList.length > 0 ? 'lg:col-span-3' : 'lg:col-span-4'
                  }`}
                >
                  <Search
                    size={15}
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                  />
                  <input
                    type="text"
                    placeholder={t('miles.search_placeholder')}
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="w-full min-h-[44px] sm:min-h-[40px] pl-9 pr-10 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                  {searchTerm && (
                    <button
                      type="button"
                      onClick={() => setSearchTerm('')}
                      aria-label={t('common.close')}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>

                {/* DateRangeFilter (align="left" preserved per #9, fullWidthMobile + fullWidth) */}
                <div
                  className={`relative w-full min-w-0 ${
                    isAdmin && supervisorsList.length > 0 ? 'lg:col-span-3' : 'lg:col-span-4'
                  }`}
                >
                  <DateRangeFilter
                    period={period}
                    startDate={dateRange.start}
                    endDate={dateRange.end}
                    align="left"
                    fullWidthMobile
                    fullWidth
                    className="w-full"
                    onChange={(p, s, e) => {
                      setPeriod(p as string)
                      setDateRange({ start: s, end: e })
                    }}
                  />
                </div>

                {/* Status Filter (includes rejected & draft!) */}
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className={`w-full min-w-0 max-w-full min-h-[44px] sm:min-h-[40px] px-3 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer ${
                    isAdmin && supervisorsList.length > 0 ? 'lg:col-span-3' : 'sm:col-span-2 lg:col-span-4'
                  }`}
                >
                  <option value="all">{t('miles.all_statuses')}</option>
                  <option value="pending">{t('miles.status_pending')}</option>
                  <option value="submitted_hr">{t('miles.status_submitted_hr')}</option>
                  <option value="approved">{t('miles.status_approved')}</option>
                  <option value="paid">{t('miles.status_paid')}</option>
                  <option value="rejected">{t('miles.filter_rejected')}</option>
                  <option value="draft">{t('miles.filter_draft')}</option>
                </select>

                {/* Supervisor Filter Dropdown (Admins only) */}
                {isAdmin && supervisorsList.length > 0 && (
                  <select
                    value={supervisorFilter}
                    onChange={(e) => setSupervisorFilter(e.target.value)}
                    className="w-full min-w-0 max-w-full min-h-[44px] sm:min-h-[40px] lg:col-span-3 px-3 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                  >
                    <option value="all">{t('miles.all_supervisors')}</option>
                    {supervisorsList.map((sup) => (
                      <option key={sup.id} value={sup.id}>
                        {sup.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="flex items-center justify-between lg:justify-end gap-2 text-xs text-slate-500 dark:text-slate-400 pt-2 lg:pt-0 border-t lg:border-t-0 border-slate-100 dark:border-slate-800 shrink-0 tabular-nums">
                <span className="font-semibold text-slate-700 dark:text-slate-300">
                  {filteredTrips.length} {t('miles.trips_found')}
                </span>
              </div>
            </div>

            {/* Route Gap Detector Banner (Clean SM TEG Light Card — ZERO Sparkles) */}
            {detectedRouteGapsGrouped.length > 0 && (
              <div className="bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800/60 border-l-4 border-l-amber-500 rounded-2xl p-4 sm:p-5 shadow-2xs space-y-3.5">
                <div className="flex items-start gap-3">
                  <div className="p-2.5 bg-amber-100 dark:bg-amber-900/50 border border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-300 rounded-xl shrink-0">
                    <AlertCircle size={19} />
                  </div>
                  <div className="min-w-0">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-amber-900 dark:text-amber-200 flex items-center gap-2 flex-wrap">
                      <span>{t('miles.gap_detector_title')}</span>
                      <span className="px-2 py-0.5 bg-amber-200/80 dark:bg-amber-900/60 text-amber-950 dark:text-amber-100 rounded-full text-[11px] font-bold tabular-nums">
                        {totalPendingGapsCount} {t('miles.status_pending')}
                      </span>
                    </h4>
                    <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5">
                      {t('miles.gap_detector_desc')}
                    </p>
                  </div>
                </div>

                {/* Supervisor & Date Breakdown Cards */}
                <div className="grid grid-cols-1 gap-2.5">
                  {detectedRouteGapsGrouped.map((group, gIdx) => (
                    <div
                      key={`${group.supervisorId}_${group.date}_${gIdx}`}
                      className="bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800/60 rounded-xl p-3 shadow-2xs flex flex-col md:flex-row md:items-center justify-between gap-3 min-w-0"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-9 h-9 rounded-xl bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 flex items-center justify-center font-bold text-xs shrink-0 border border-amber-200 dark:border-amber-800">
                          {group.supervisorName
                            .split(' ')
                            .map((n) => n[0])
                            .join('')
                            .slice(0, 2)
                            .toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-bold text-slate-900 dark:text-white">
                              {group.supervisorName}
                            </span>
                            <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 tabular-nums">
                              {group.date}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                            {group.gaps.length}{' '}
                            {group.gaps.length === 1
                              ? t('miles.trip_singular')
                              : t('miles.trips_plural')}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 flex-wrap w-full md:w-auto min-w-0">
                        {group.gaps.map((gap, idx) => {
                          const gapKey = `${group.supervisorId}_${group.date}_${gap.origin}_${gap.dest}_${idx}`
                          const isBusy = creatingGapKey === gapKey
                          return (
                            <button
                              key={gapKey}
                              type="button"
                              disabled={creatingGapKey !== null}
                              onClick={() => void handleCreateGapTrip(gapKey, gap)}
                              className="w-full sm:w-auto max-w-full text-left min-h-[44px] sm:min-h-[40px] px-3.5 py-2 bg-red-600 hover:bg-red-700 disabled:opacity-60 active:scale-[0.98] text-white text-xs font-bold rounded-xl shadow-2xs flex items-center gap-2 transition-all cursor-pointer tabular-nums"
                              title={t('miles.add_gap_trip')}
                            >
                              {isBusy ? (
                                <RotateCw size={14} className="animate-spin shrink-0" />
                              ) : (
                                <Plus size={14} className="shrink-0" />
                              )}
                              <span className="min-w-0 break-words leading-snug">
                                {formatMilesLocationLabel(gap.origin)} → {formatMilesLocationLabel(gap.dest)}
                                <span className="opacity-90 font-semibold ml-1.5 text-[11px] whitespace-nowrap">
                                  ({gap.distance.toFixed(2)} mi • ${gap.amount.toFixed(2)})
                                </span>
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Trips Table — Desktop (lg+ to avoid horizontal scroll on portrait iPad 768px) */}
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs hidden lg:block">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 font-bold uppercase tracking-wider border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-3.5 px-4">{t('miles.th_when')}</th>
                      <th className="py-3.5 px-4">{t('miles.th_supervisor')}</th>
                      <th className="py-3.5 px-4">{t('miles.th_why')}</th>
                      <th className="py-3.5 px-4">{t('miles.th_route')}</th>
                      <th className="py-3.5 px-4 text-right">{t('miles.th_distance')}</th>
                      <th className="py-3.5 px-4 text-right">{t('miles.th_rate')}</th>
                      <th className="py-3.5 px-4 text-right">{t('miles.th_reimbursement')}</th>
                      <th className="py-3.5 px-4 text-center">{t('miles.th_status')}</th>
                      <th className="py-3.5 px-4 text-right">{t('miles.th_actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {filteredTrips.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-12 text-center text-slate-500 dark:text-slate-400">
                          {t('miles.empty_table')}
                        </td>
                      </tr>
                    ) : (
                      filteredTrips.map((trip) => {
                        const m = Number(trip.distance_miles) || 0
                        const r = Number(trip.rate_per_mile) || currentRate
                        const tot = computeTripTotal(trip, currentRate)
                        const reimbursable = isReimbursableTrip(trip)
                        const perms = canModifyTrip(trip)
                        const { source, cleanNotes } = parseTripSourceAndNotes(trip)
                        const isConfirmingDel = confirmDeleteTripId === trip.id

                        return (
                          <tr
                            key={trip.id}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors"
                          >
                            {/* Time stacked directly below Date (Rule #7) */}
                            <td className="py-3.5 px-4 whitespace-nowrap tabular-nums">
                              <div className="font-bold text-slate-900 dark:text-white text-xs">
                                {trip.trip_date}
                              </div>
                              {trip.start_time && (
                                <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium mt-0.5">
                                  {trip.start_time}
                                </div>
                              )}
                            </td>
                            <td className="py-3.5 px-4 font-semibold text-slate-800 dark:text-slate-200">
                              {trip.supervisor_name}
                            </td>
                            <td className="py-3.5 px-4">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                    trip.purpose === 'Business' || !trip.purpose
                                      ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                                      : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
                                  }`}
                                >
                                  {renderPurposeLabel(trip.purpose)}
                                </span>
                                {renderSourcePill(trip, source)}
                              </div>
                              {cleanNotes && (
                                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 truncate max-w-xs">
                                  {cleanNotes}
                                </p>
                              )}
                            </td>
                            <td className="py-3.5 px-4">
                              <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
                                <span>{formatMilesLocationLabel(trip.origin_name) || trip.origin_name}</span>
                                <span className="text-slate-400">→</span>
                                <span>
                                  {formatMilesLocationLabel(trip.destination_name) || trip.destination_name}
                                </span>
                                {trip.is_round_trip && (
                                  <span className="text-[10px] bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200 dark:border-blue-800 px-1.5 py-0.5 rounded font-bold">
                                    {t('miles.badge_round_trip')}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-3.5 px-4 text-right font-bold text-blue-700 dark:text-blue-400 tabular-nums whitespace-nowrap">
                              {m.toFixed(2)} mi
                            </td>
                            <td className="py-3.5 px-4 text-right text-slate-500 dark:text-slate-400 font-medium tabular-nums">
                              ${r.toFixed(3)}
                            </td>
                            <td
                              className={`py-3.5 px-4 text-right font-bold text-sm tabular-nums whitespace-nowrap ${
                                reimbursable
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-slate-400 dark:text-slate-500 line-through'
                              }`}
                            >
                              ${tot.toFixed(2)}
                            </td>
                            <td className="py-3.5 px-4 text-center">{renderStatusBadge(trip.status)}</td>
                            {/* STRICTLY 2 ROW ACTIONS ONLY: Edit & Delete (Rule #1) */}
                            <td className="py-3.5 px-4 text-right whitespace-nowrap">
                              {isConfirmingDel ? (
                                <div className="inline-flex items-center gap-1.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 px-2 py-1 rounded-xl">
                                  <span className="text-[11px] font-bold text-red-700 dark:text-red-300">
                                    {t('miles.confirm_delete_inline')}
                                  </span>
                                  <button
                                    type="button"
                                    disabled={deletingTripId === trip.id}
                                    onClick={() => void handleExecuteDeleteTrip(trip.id)}
                                    className="px-2 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[11px] font-bold cursor-pointer disabled:opacity-60"
                                  >
                                    {t('miles.confirm_yes')}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteTripId(null)}
                                    className="px-2 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-semibold cursor-pointer"
                                  >
                                    {t('miles.confirm_cancel')}
                                  </button>
                                </div>
                              ) : perms.allowed ? (
                                <div className="flex items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => handleOpenEditModal(trip)}
                                    title={t('miles.edit_trip')}
                                    aria-label={t('miles.edit_trip')}
                                    className="p-2 text-slate-600 dark:text-slate-300 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                                  >
                                    <Edit3 size={16} />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteTripId(trip.id)}
                                    title={t('miles.delete_trip')}
                                    aria-label={t('miles.delete_trip')}
                                    className="p-2 text-slate-600 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg transition-colors cursor-pointer"
                                  >
                                    <Trash2 size={16} />
                                  </button>
                                </div>
                              ) : (
                                <span
                                  className="inline-flex items-center justify-center p-2 text-slate-400 dark:text-slate-500"
                                  title={t('miles.locked_trip_tooltip')}
                                >
                                  <Lock size={15} />
                                </span>
                              )}
                            </td>
                          </tr>
                        )
                      })
                    )}
                  </tbody>
                  {filteredTrips.length > 0 && (
                    <tfoot className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white font-bold border-t-2 border-slate-300 dark:border-slate-700">
                      <tr>
                        <td
                          colSpan={4}
                          className="py-3.5 px-4 text-slate-800 dark:text-slate-100 uppercase tracking-wider text-xs font-bold"
                        >
                          <div>
                            {t('miles.table_subtotal')} ({metrics.reimbursableCount}{' '}
                            {metrics.reimbursableCount === 1
                              ? t('miles.trip_singular')
                              : t('miles.trips_plural')}
                            )
                          </div>
                          <div className="text-[10px] font-normal normal-case tracking-normal text-slate-500 dark:text-slate-400 mt-0.5">
                            {t('miles.subtotal_reimbursable_note')}
                          </div>
                        </td>
                        <td className="py-3.5 px-4 text-right text-blue-700 dark:text-blue-400 font-bold text-sm tabular-nums whitespace-nowrap">
                          {metrics.totalMiles.toFixed(2)} mi
                        </td>
                        <td className="py-3.5 px-4 text-right text-slate-400 text-[11px]">—</td>
                        <td className="py-3.5 px-4 text-right font-bold text-emerald-700 dark:text-emerald-400 text-sm tabular-nums whitespace-nowrap">
                          ${metrics.totalReimbursement.toFixed(2)} USD
                        </td>
                        <td
                          colSpan={2}
                          className="py-3.5 px-4 text-slate-500 dark:text-slate-400 text-center text-[11px] tabular-nums"
                        >
                          {metrics.totalExpenses > 0 && (
                            <span>
                              {t('miles.includes_expenses')} ${metrics.totalExpenses.toFixed(2)}{' '}
                              {t('miles.expenses_label')}
                            </span>
                          )}
                        </td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </div>

            {/* Trips Cards — Mobile & Portrait Tablet (< lg) */}
            <div className="lg:hidden space-y-3">
              {filteredTrips.length === 0 ? (
                <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-8 text-center text-slate-500 dark:text-slate-400 text-xs">
                  {t('miles.empty_table')}
                </div>
              ) : (
                filteredTrips.map((trip) => {
                  const m = Number(trip.distance_miles) || 0
                  const r = Number(trip.rate_per_mile) || currentRate
                  const tot = computeTripTotal(trip, currentRate)
                  const reimbursable = isReimbursableTrip(trip)
                  const perms = canModifyTrip(trip)
                  const { source, cleanNotes } = parseTripSourceAndNotes(trip)
                  const isConfirmingDel = confirmDeleteTripId === trip.id

                  return (
                    <div
                      key={trip.id}
                      className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs space-y-3"
                    >
                      {/* Top Row: Time stacked directly below Date + Round Trip & Status Badges */}
                      <div className="flex items-start justify-between gap-2 min-w-0">
                        <div className="tabular-nums min-w-0">
                          <div className="text-xs font-bold text-slate-900 dark:text-white">
                            {trip.trip_date}
                          </div>
                          {trip.start_time && (
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium mt-0.5">
                              {trip.start_time}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap justify-end shrink-0">
                          {trip.is_round_trip && (
                            <span className="text-[10px] bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200 dark:border-blue-800 px-1.5 py-0.5 rounded-md font-bold shrink-0">
                              {t('miles.badge_round_trip')}
                            </span>
                          )}
                          {renderStatusBadge(trip.status)}
                        </div>
                      </div>

                      {/* Route Box — Clean 2-Line Origin (Green) / Destination (Red) */}
                      <div className="bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-xl border border-slate-200/80 dark:border-slate-700/80 space-y-1.5 min-w-0">
                        <div className="flex items-start gap-2 min-w-0 text-xs font-bold text-slate-800 dark:text-slate-100 leading-snug">
                          <span
                            className="mt-1 w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-emerald-500/20 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 break-words">
                            {formatMilesLocationLabel(trip.origin_name) || trip.origin_name}
                          </span>
                        </div>
                        <div className="flex items-start gap-2 min-w-0 text-xs font-bold text-slate-800 dark:text-slate-100 leading-snug">
                          <span
                            className="mt-1 w-2 h-2 rounded-full bg-red-600 ring-2 ring-red-600/20 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 break-words">
                            {formatMilesLocationLabel(trip.destination_name) || trip.destination_name}
                          </span>
                        </div>
                      </div>

                      {/* Supervisor + Purpose + Source Pill */}
                      <div className="flex items-center justify-between text-xs gap-2 flex-wrap min-w-0">
                        <span className="text-slate-700 dark:text-slate-300 font-semibold truncate min-w-0">
                          {trip.supervisor_name}
                        </span>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                            {renderPurposeLabel(trip.purpose)}
                          </span>
                          {renderSourcePill(trip, source)}
                        </div>
                      </div>

                      {cleanNotes && (
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-2 leading-snug">
                          {cleanNotes}
                        </p>
                      )}

                      {/* Bottom Row: Money & >=44px Touch Action Buttons (STRICTLY Edit & Delete ONLY) */}
                      <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-slate-100 dark:border-slate-800">
                        <div className="tabular-nums min-w-0">
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                            <span className="font-bold text-blue-700 dark:text-blue-400">
                              {m.toFixed(2)} mi
                            </span>{' '}
                            × ${r.toFixed(3)}
                          </div>
                          <div
                            className={`text-base font-bold ${
                              reimbursable
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-slate-400 dark:text-slate-500 line-through'
                            }`}
                          >
                            ${tot.toFixed(2)}{' '}
                            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                              USD
                            </span>
                          </div>
                        </div>

                        {perms.allowed ? (
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => handleOpenEditModal(trip)}
                              title={t('miles.edit_trip')}
                              aria-label={t('miles.edit_trip')}
                              className="min-w-[44px] min-h-[44px] flex items-center justify-center text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl transition-colors border border-slate-300 dark:border-slate-700 cursor-pointer"
                            >
                              <Edit3 size={17} />
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setConfirmDeleteTripId(isConfirmingDel ? null : trip.id)
                              }
                              title={t('miles.delete_trip')}
                              aria-label={t('miles.delete_trip')}
                              className="min-w-[44px] min-h-[44px] flex items-center justify-center text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 hover:bg-red-100 dark:hover:bg-red-900/50 rounded-xl transition-colors border border-red-200 dark:border-red-800 cursor-pointer"
                            >
                              <Trash2 size={17} />
                            </button>
                          </div>
                        ) : (
                          <span
                            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center text-slate-400 dark:text-slate-500 shrink-0"
                            title={t('miles.locked_trip_tooltip')}
                          >
                            <Lock size={16} />
                          </span>
                        )}
                      </div>

                      {/* Full-width Inline Delete Confirmation Banner BELOW footer (matching /inspecciones) */}
                      {isConfirmingDel && (
                        <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 space-y-2">
                          <p className="text-xs font-semibold text-red-800 dark:text-red-200">
                            {t('miles.confirm_delete_inline')}
                          </p>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={deletingTripId === trip.id}
                              onClick={() => void handleExecuteDeleteTrip(trip.id)}
                              className="flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                            >
                              {t('miles.confirm_yes')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteTripId(null)}
                              className="flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                            >
                              {t('miles.confirm_cancel')}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })
              )}

              {/* SM TEG Clean Light Mobile Subtotal Card (ZERO bg-slate-900!) */}
              {filteredTrips.length > 0 && (
                <div className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white p-4 rounded-xl border border-slate-300 dark:border-slate-700 border-t-2 shadow-2xs flex flex-col min-[380px]:flex-row min-[380px]:items-center justify-between gap-2.5 sm:gap-3">
                  <div className="min-w-0 flex-1">
                    <span className="text-[11px] uppercase tracking-wider font-bold text-slate-600 dark:text-slate-300 block">
                      {t('miles.table_subtotal')} ({metrics.reimbursableCount}{' '}
                      {metrics.reimbursableCount === 1
                        ? t('miles.trip_singular')
                        : t('miles.trips_plural')}
                      )
                    </span>
                    <div className="text-xs font-bold text-blue-700 dark:text-blue-400 mt-0.5 tabular-nums">
                      {metrics.totalMiles.toFixed(2)} {t('miles.total_miles_label')}
                    </div>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400 block mt-0.5 leading-snug">
                      {t('miles.subtotal_reimbursable_note')}
                    </span>
                  </div>
                  <div className="min-[380px]:text-right tabular-nums shrink-0">
                    <div className="text-base font-bold text-emerald-700 dark:text-emerald-400">
                      ${metrics.totalReimbursement.toFixed(2)} USD
                    </div>
                    {metrics.totalExpenses > 0 && (
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                        {t('miles.includes_expenses')} ${metrics.totalExpenses.toFixed(2)}{' '}
                        {t('miles.expenses_label')}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: HR PAYROLL DISPATCH */}
        {activeTab === 'hr_dispatch' && isAdmin && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Left: Email Dispatch Card */}
            <div className="lg:col-span-1 min-w-0 bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-5">
              <div className="flex items-center gap-3 min-w-0">
                <div className="p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 rounded-xl shrink-0">
                  <Mail size={20} />
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-slate-900 dark:text-white">
                    {t('miles.hr_dispatch_title')}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-snug">
                    {t('miles.hr_dispatch_subtitle')}
                  </p>
                </div>
              </div>

              {/* Sender Account Display */}
              <div className="bg-slate-50 dark:bg-slate-800/60 p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 min-w-0">
                <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                  {t('miles.sender_label')}
                </span>
                <div className="font-bold text-sm text-slate-900 dark:text-white mt-0.5 truncate">
                  {currentUser.name}
                </div>
                <div className="text-xs text-red-600 dark:text-red-400 font-mono mt-0.5 break-all">
                  {currentUser.testRecipientEmail}
                </div>
              </div>

              {/* Date Period Filters */}
              <div className="space-y-2 min-w-0">
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-400 uppercase tracking-wider">
                  {t('miles.payroll_period')}
                </label>
                <DateRangeFilter
                  period={period}
                  startDate={dateRange.start}
                  endDate={dateRange.end}
                  align="left"
                  fullWidthMobile
                  fullWidth
                  onChange={(p, s, e) => {
                    setPeriod(p as string)
                    setDateRange({ start: s, end: e })
                  }}
                  className="w-full"
                />
              </div>

              {/* Recurrent Recipient Email Selector */}
              <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-400 uppercase tracking-wider">
                  {t('miles.recipient_label')}
                </label>

                {recurrentEmails.length > 0 && (
                  <div className="space-y-1.5">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      {t('miles.recurrent_emails')}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {recurrentEmails.map((rec) => (
                        <button
                          key={rec.id}
                          type="button"
                          onClick={() => {
                            setSelectedRecipientEmail(rec.email)
                            setCustomEmailInput('')
                          }}
                          className={`min-h-[36px] max-w-full truncate px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors border cursor-pointer ${
                            selectedRecipientEmail === rec.email && !customEmailInput
                              ? 'bg-red-600 text-white border-red-600 shadow-2xs'
                              : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                          }`}
                        >
                          {rec.email}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400 block mb-1">
                    {t('miles.custom_email')}
                  </span>
                  <input
                    type="email"
                    placeholder="email@tacosgavilan.com"
                    value={customEmailInput}
                    onChange={(e) => setCustomEmailInput(e.target.value)}
                    className="w-full px-3 py-2.5 sm:py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                </div>
              </div>

              {/* Submit Button (Red Corporate Primary CTA) */}
              <button
                type="button"
                onClick={handleSendToHr}
                disabled={sendingHr}
                className="w-full min-h-[46px] py-3 bg-red-600 hover:bg-red-700 text-white font-bold rounded-xl text-sm flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-50 cursor-pointer"
              >
                {sendingHr ? <RotateCw size={17} className="animate-spin" /> : <Send size={17} />}
                <span>{t('miles.send_report')}</span>
              </button>

              {/* Test Send to Me Button (Clean White Secondary) */}
              <button
                type="button"
                onClick={handleSendTestToMe}
                disabled={sendingHr}
                className="w-full min-h-[44px] py-2.5 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold rounded-xl text-xs flex items-center justify-center gap-2 border border-slate-300 dark:border-slate-700 transition-colors disabled:opacity-50 shadow-2xs cursor-pointer"
              >
                <FileText size={15} className="text-red-600 dark:text-red-400" />
                <span>{t('miles.send_test_btn')}</span>
              </button>
            </div>

            {/* Right: Consolidated Summary (Desktop Table + Mobile Cards) */}
            <div className="lg:col-span-2 min-w-0 bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                <div className="min-w-0">
                  <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white">
                    {t('miles.summary_title')}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-snug">
                    {t('miles.summary_subtitle')}
                  </p>
                </div>
                <span className="text-xs font-bold px-3 py-1 bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200 rounded-full border border-slate-200 dark:border-slate-700 tabular-nums shrink-0">
                  {supervisorSummaries.length} {t('miles.supervisors_unit')}
                </span>
              </div>

              {supervisorSummaries.length === 0 ? (
                <div className="py-12 text-center text-slate-500 dark:text-slate-400 text-xs">
                  {t('miles.no_data_period')}
                </div>
              ) : (
                <>
                  {/* Desktop Table */}
                  <div className="hidden lg:block overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 text-[10px] font-bold uppercase tracking-wide border-b border-slate-200 dark:border-slate-800">
                        <tr>
                          <th className="py-2.5 px-2">{t('miles.th_supervisor')}</th>
                          <th className="py-2.5 px-2 text-center whitespace-nowrap">{t('miles.th_trips')}</th>
                          <th className="py-2.5 px-2 text-right whitespace-nowrap">{t('miles.th_total_miles')}</th>
                          <th className="py-2.5 px-2 text-right whitespace-nowrap">{t('miles.th_parking')}</th>
                          <th className="py-2.5 px-2 text-right whitespace-nowrap">{t('miles.th_tolls')}</th>
                          <th className="py-2.5 px-2 text-right whitespace-nowrap">{t('miles.th_total_reimbursement')}</th>
                          <th className="py-2.5 px-2 text-center whitespace-nowrap">{t('miles.th_pdf_report')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                        {supervisorSummaries.map((s) => (
                          <tr
                            key={s.id}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors"
                          >
                            <td className="py-3 px-2 font-bold text-slate-900 dark:text-white max-w-[165px]">
                              <div className="truncate" title={s.name}>{s.name}</div>
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-normal truncate" title={s.email}>
                                {s.email}
                              </p>
                            </td>
                            <td className="py-3 px-2 text-center font-semibold text-slate-700 dark:text-slate-300 tabular-nums whitespace-nowrap">
                              {s.tripsCount}
                            </td>
                            <td className="py-3 px-2 text-right font-bold text-blue-700 dark:text-blue-400 tabular-nums whitespace-nowrap">
                              {s.totalMiles.toFixed(2)} mi
                            </td>
                            <td className="py-3 px-2 text-right text-slate-600 dark:text-slate-400 tabular-nums whitespace-nowrap">
                              ${s.totalParking.toFixed(2)}
                            </td>
                            <td className="py-3 px-2 text-right text-slate-600 dark:text-slate-400 tabular-nums whitespace-nowrap">
                              ${s.totalTolls.toFixed(2)}
                            </td>
                            <td className="py-3 px-2 text-right font-bold text-emerald-700 dark:text-emerald-400 text-xs tabular-nums whitespace-nowrap">
                              ${s.totalAmount.toFixed(2)} USD
                            </td>
                            <td className="py-3 px-2 text-center whitespace-nowrap">
                              <button
                                type="button"
                                disabled={downloadingPdfId !== null}
                                onClick={() => void handleDownloadPdf(s.id, s.name)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 rounded-lg font-bold text-xs border border-slate-300 dark:border-slate-700 transition-colors shadow-2xs disabled:opacity-50 cursor-pointer"
                                title={t('miles.download_pdf')}
                              >
                                {downloadingPdfId === s.id ? (
                                  <RotateCw size={13} className="animate-spin text-red-600 shrink-0" />
                                ) : (
                                  <FileText size={13} className="text-red-600 dark:text-red-400 shrink-0" />
                                )}
                                <span>PDF</span>
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Mobile Cards for HR Dispatch Summary */}
                  <div className="lg:hidden space-y-3">
                    {supervisorSummaries.map((s) => (
                      <div
                        key={s.id}
                        className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-sm font-bold text-slate-900 dark:text-white truncate">
                              {s.name}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                              {s.email}
                            </div>
                          </div>
                          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 tabular-nums shrink-0">
                            {s.tripsCount} {t('miles.trips_unit')}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs tabular-nums">
                          <div className="col-span-2 sm:col-span-1 min-w-0 bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800">
                            <span className="text-[10px] text-slate-500 dark:text-slate-400 block truncate">
                              {t('miles.th_total_miles')}
                            </span>
                            <span className="font-bold text-blue-700 dark:text-blue-400 block truncate">
                              {s.totalMiles.toFixed(2)} mi
                            </span>
                          </div>
                          <div className="min-w-0 bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800">
                            <span className="text-[10px] text-slate-500 dark:text-slate-400 block truncate">
                              {t('miles.th_parking')}
                            </span>
                            <span className="font-semibold text-slate-700 dark:text-slate-200 block truncate">
                              ${s.totalParking.toFixed(2)}
                            </span>
                          </div>
                          <div className="min-w-0 bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800">
                            <span className="text-[10px] text-slate-500 dark:text-slate-400 block truncate">
                              {t('miles.th_tolls')}
                            </span>
                            <span className="font-semibold text-slate-700 dark:text-slate-200 block truncate">
                              ${s.totalTolls.toFixed(2)}
                            </span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-700">
                          <span className="text-base font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                            ${s.totalAmount.toFixed(2)} USD
                          </span>
                          <button
                            type="button"
                            disabled={downloadingPdfId !== null}
                            onClick={() => void handleDownloadPdf(s.id, s.name)}
                            className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 rounded-xl font-bold text-xs border border-slate-300 dark:border-slate-700 shadow-2xs disabled:opacity-50 cursor-pointer"
                          >
                            {downloadingPdfId === s.id ? (
                              <RotateCw size={14} className="animate-spin text-red-600" />
                            ) : (
                              <FileText size={14} className="text-red-600 dark:text-red-400" />
                            )}
                            <span>{t('miles.download_pdf')}</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* TAB 3: SUBMISSIONS LOG */}
        {activeTab === 'history' && isAdmin && (
          <div className="space-y-4">
            <div className="bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white">
                    {t('miles.history_title')}
                  </h3>
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200 tabular-nums">
                    {submissions.length}
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {t('miles.history_subtitle')}
                </p>
              </div>
            </div>

            {submissions.length === 0 ? (
              <div className="bg-white dark:bg-slate-900 p-12 text-center text-slate-500 dark:text-slate-400 text-xs border border-dashed border-slate-300 dark:border-slate-800 rounded-2xl">
                <FileSpreadsheet size={36} className="mx-auto mb-3 text-slate-400" />
                <p className="max-w-md mx-auto leading-relaxed">{t('miles.history_empty')}</p>
              </div>
            ) : (
              <>
                {/* Desktop Table */}
                <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs hidden lg:block">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 font-bold uppercase tracking-wider border-b border-slate-200 dark:border-slate-800">
                        <tr>
                          <th className="py-3.5 px-4">{t('miles.th_sent_at')}</th>
                          <th className="py-3.5 px-4">{t('miles.th_period_covered')}</th>
                          <th className="py-3.5 px-4">{t('miles.th_sender')}</th>
                          <th className="py-3.5 px-4">{t('miles.th_recipient')}</th>
                          <th className="py-3.5 px-4 text-center">{t('miles.th_supervisors_count')}</th>
                          <th className="py-3.5 px-4 text-right">{t('miles.th_total_miles')}</th>
                          <th className="py-3.5 px-4 text-right">{t('miles.th_total_reimbursed')}</th>
                          <th className="py-3.5 px-4 text-center">{t('miles.th_delivery_status')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                        {submissions.map((sub: any) => {
                          const isSent = sub.email_status === 'sent'
                          const isTestSent = sub.email_status === 'test_sent'
                          const dateFormatted = sub.created_at
                            ? new Date(sub.created_at).toLocaleString(localeTag, {
                                dateStyle: 'medium',
                                timeStyle: 'short',
                                timeZone: 'America/Los_Angeles',
                              })
                            : '—'

                          return (
                            <tr
                              key={sub.id}
                              className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors"
                            >
                              <td className="py-3.5 px-4 font-semibold text-slate-900 dark:text-white whitespace-nowrap tabular-nums">
                                <div className="flex items-center gap-1.5">
                                  <Clock size={13} className="text-slate-400" />
                                  <span>{dateFormatted}</span>
                                </div>
                              </td>
                              <td className="py-3.5 px-4 tabular-nums">
                                <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                                  {sub.period_start} → {sub.period_end}
                                </span>
                              </td>
                              <td className="py-3.5 px-4">
                                <div className="font-medium text-slate-800 dark:text-slate-200">
                                  {sub.sender_name}
                                </div>
                                <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-xs">
                                  {resolveMilesEmail(sub.sender_email)}
                                </div>
                              </td>
                              <td className="py-3.5 px-4">
                                <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
                                  <Mail size={12} className="text-red-600 dark:text-red-400 shrink-0" />
                                  <span className="font-semibold truncate max-w-xs">
                                    {resolveMilesEmail(sub.recipient_email)}
                                  </span>
                                </div>
                              </td>
                              <td className="py-3.5 px-4 text-center tabular-nums">
                                <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                                  {sub.total_supervisors}
                                </span>
                              </td>
                              <td className="py-3.5 px-4 text-right font-bold text-blue-700 dark:text-blue-400 tabular-nums">
                                {Number(sub.total_miles || 0).toFixed(2)} mi
                              </td>
                              <td className="py-3.5 px-4 text-right font-bold text-emerald-700 dark:text-emerald-400 text-sm tabular-nums">
                                ${Number(sub.total_reimbursement || 0).toFixed(2)} USD
                              </td>
                              <td className="py-3.5 px-4 text-center">
                                {isSent ? (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                                    <CheckCircle2 size={11} />
                                    {t('miles.status_sent')}
                                  </span>
                                ) : isTestSent ? (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-bold bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
                                    <Mail size={11} />
                                    {t('miles.status_test_sent')}
                                  </span>
                                ) : (
                                  <span
                                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-bold bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300 border border-red-200 dark:border-red-800"
                                    title={sub.email_status}
                                  >
                                    <AlertCircle size={11} />
                                    {t('miles.status_failed')}
                                  </span>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Mobile Cards (localized + America/Los_Angeles timezone!) */}
                <div className="lg:hidden space-y-3">
                  {submissions.map((sub: any) => {
                    const isSent = sub.email_status === 'sent'
                    const isTestSent = sub.email_status === 'test_sent'
                    const dateFormatted = sub.created_at
                      ? new Date(sub.created_at).toLocaleString(localeTag, {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                          timeZone: 'America/Los_Angeles',
                        })
                      : '—'

                    return (
                      <div
                        key={sub.id}
                        className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs space-y-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                          <span className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5 tabular-nums min-w-0">
                            <Clock size={12} className="text-slate-400 shrink-0" />
                            <span className="truncate">{dateFormatted}</span>
                          </span>
                          {isSent ? (
                            <span className="shrink-0 px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                              {t('miles.status_sent')}
                            </span>
                          ) : isTestSent ? (
                            <span className="shrink-0 px-2 py-0.5 rounded-md text-[10px] font-bold bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                              {t('miles.status_test_sent')}
                            </span>
                          ) : (
                            <span className="shrink-0 px-2 py-0.5 rounded-md text-[10px] font-bold bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300">
                              {t('miles.status_failed')}
                            </span>
                          )}
                        </div>

                        <div className="text-xs text-slate-600 dark:text-slate-300">
                          <div className="font-semibold text-[11px] text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-0.5">
                            {t('miles.th_period_covered')}
                          </div>
                          <div className="font-medium bg-slate-50 dark:bg-slate-800 p-2 rounded-lg tabular-nums">
                            {sub.period_start} → {sub.period_end}
                          </div>
                        </div>

                        <div className="flex items-center justify-between text-xs pt-1 gap-2 min-w-0">
                          <div className="min-w-0 flex-1 flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
                            <Mail size={12} className="text-red-600 dark:text-red-400 shrink-0" />
                            <span className="truncate">{resolveMilesEmail(sub.recipient_email)}</span>
                          </div>
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200 tabular-nums shrink-0">
                            {sub.total_supervisors} {t('miles.supervisors_unit')}
                          </span>
                        </div>

                        <div className="flex items-center justify-between pt-2 border-t border-slate-100 dark:border-slate-800 text-xs tabular-nums">
                          <span className="font-bold text-blue-700 dark:text-blue-400">
                            {Number(sub.total_miles || 0).toFixed(2)} mi
                          </span>
                          <span className="font-bold text-emerald-700 dark:text-emerald-400 text-sm">
                            ${Number(sub.total_reimbursement || 0).toFixed(2)} USD
                          </span>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {/* TAB 4: SETTINGS & DISTANCE MATRIX */}
        {activeTab === 'settings' && isAdmin && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-6">
            {/* Rate Settings Card */}
            <div className="lg:col-span-5 min-w-0 bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4 h-fit">
              <div className="flex items-center gap-3 min-w-0">
                <div className="p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 rounded-xl shrink-0">
                  <DollarSign size={20} />
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-slate-900 dark:text-white">
                    {t('miles.rate_title')}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-snug">
                    {t('miles.rate_subtitle')}
                  </p>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-3 pt-1">
                <div className="flex items-center gap-2.5">
                  <input
                    type="number"
                    step="0.005"
                    min="0.01"
                    value={editingRate}
                    onChange={(e) => setEditingRate(e.target.value)}
                    className="flex-1 sm:flex-none sm:w-36 min-h-[44px] px-4 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-base sm:text-lg font-bold text-emerald-700 dark:text-emerald-400 tabular-nums focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                  <span className="text-sm font-semibold text-slate-600 dark:text-slate-300 shrink-0">
                    {t('miles.rate_unit')}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={handleSaveRate}
                  className="w-full sm:w-auto min-h-[44px] px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl text-xs sm:text-sm font-bold transition-colors shadow-2xs cursor-pointer"
                >
                  {t('miles.save_rate')}
                </button>
              </div>

              {/* Dynamic plain JSX note — ZERO dangerouslySetInnerHTML, ZERO hardcoded $0.760 */}
              <p className="text-xs text-slate-600 dark:text-slate-400 tabular-nums leading-relaxed">
                {t('miles.rate_note_prefix')}{' '}
                <strong className="text-slate-900 dark:text-white">${currentRate.toFixed(3)}</strong>{' '}
                {t('miles.rate_note_suffix')}
              </p>
            </div>

            {/* Distance Matrix Card (Canonical 16-Location Dropdowns + Search + Desktop Table + Mobile List) */}
            <div className="lg:col-span-7 min-w-0 bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 rounded-xl shrink-0">
                    <MapPin size={20} />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-base font-bold text-slate-900 dark:text-white">
                      {t('miles.matrix_title')}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 leading-snug">
                      {t('miles.matrix_subtitle')}
                    </p>
                  </div>
                </div>

                {confirmGenerateMatrix ? (
                  <div className="flex flex-wrap items-center gap-2 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 px-3 py-2.5 rounded-xl w-full sm:w-auto">
                    <span className="text-xs font-semibold text-amber-900 dark:text-amber-200 w-full sm:w-auto">
                      {t('miles.confirm_generate_matrix_inline')}
                    </span>
                    <div className="flex items-center gap-2 w-full sm:w-auto">
                      <button
                        type="button"
                        disabled={isPopulatingMatrix}
                        onClick={() => void handleAutoPopulateMatrix()}
                        className="flex-1 sm:flex-none min-h-[40px] px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer"
                      >
                        {t('miles.confirm_yes')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmGenerateMatrix(false)}
                        className="flex-1 sm:flex-none min-h-[40px] px-3.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                      >
                        {t('miles.confirm_cancel')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmGenerateMatrix(true)}
                    disabled={isPopulatingMatrix}
                    className="w-full sm:w-auto min-h-[44px] sm:min-h-[42px] px-3.5 py-2 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-bold transition-colors shadow-2xs flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer shrink-0"
                  >
                    <RefreshCw
                      size={14}
                      className={`text-red-600 dark:text-red-400 shrink-0 ${isPopulatingMatrix ? 'animate-spin' : ''}`}
                    />
                    <span>{t('miles.generate_matrix')}</span>
                  </button>
                )}
              </div>

              {/* Add / Edit Canonical Store Pair Form */}
              <form onSubmit={handleSaveDistancePair} className="space-y-2.5 pt-1">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <select
                    value={newOrigin}
                    onChange={(e) => setNewOrigin(e.target.value)}
                    className="w-full min-w-0 max-w-full min-h-[44px] sm:min-h-[40px] px-3 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-base sm:text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                    required
                  >
                    <option value="">{t('miles.th_origin')}</option>
                    {storesList.map((s) => (
                      <option key={`mat-orig-${s.id}`} value={s.name}>
                        {formatMilesLocationLabel(s.name)}
                      </option>
                    ))}
                  </select>

                  <select
                    value={newDest}
                    onChange={(e) => setNewDest(e.target.value)}
                    className="w-full min-w-0 max-w-full min-h-[44px] sm:min-h-[40px] px-3 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-base sm:text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                    required
                  >
                    <option value="">{t('miles.th_dest')}</option>
                    {storesList
                      .filter((s) => s.name !== newOrigin)
                      .map((s) => (
                        <option key={`mat-dest-${s.id}`} value={s.name}>
                          {formatMilesLocationLabel(s.name)}
                        </option>
                      ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    placeholder={t('miles.miles_placeholder')}
                    value={newDistMiles}
                    onChange={(e) => setNewDistMiles(e.target.value)}
                    className="w-full min-w-0 min-h-[44px] sm:min-h-[40px] px-3 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-base sm:text-xs font-bold text-blue-700 dark:text-blue-400 tabular-nums focus:outline-none focus:ring-2 focus:ring-red-500"
                    required
                  />
                  <div className="sm:col-span-2 flex items-center gap-2 min-w-0">
                    <button
                      type="submit"
                      className="flex-1 sm:flex-none w-full sm:w-auto min-h-[44px] sm:min-h-[40px] px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl text-xs font-bold transition-colors cursor-pointer"
                    >
                      {t('miles.add_route')}
                    </button>
                    {(newOrigin || newDest || newDistMiles) && (
                      <button
                        type="button"
                        onClick={() => {
                          setNewOrigin('')
                          setNewDest('')
                          setNewDistMiles('')
                        }}
                        className="min-h-[44px] sm:min-h-[40px] px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 rounded-xl text-xs font-semibold cursor-pointer shrink-0"
                      >
                        {t('miles.confirm_cancel')}
                      </button>
                    )}
                  </div>
                </div>
              </form>

              {/* Matrix Search Filter */}
              <div className="relative">
                <Search
                  size={15}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                />
                <input
                  type="text"
                  value={matrixSearch}
                  onChange={(e) => setMatrixSearch(e.target.value)}
                  placeholder={t('miles.search_matrix_placeholder')}
                  className="w-full min-h-[44px] sm:min-h-[38px] pl-9 pr-10 py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-base sm:text-xs font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                />
                {matrixSearch && (
                  <button
                    type="button"
                    onClick={() => setMatrixSearch('')}
                    aria-label={t('common.close')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>

              {/* Distance Pairs Table — Tablet / Desktop (sm+, overflow-auto) */}
              <div className="hidden sm:block max-h-[420px] overflow-auto border border-slate-200 dark:border-slate-800 rounded-xl">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-bold uppercase border-b border-slate-200 dark:border-slate-700">
                    <tr>
                      <th className="py-2.5 px-3">{t('miles.th_origin')}</th>
                      <th className="py-2.5 px-3">{t('miles.th_dest')}</th>
                      <th className="py-2.5 px-3 text-right">{t('miles.th_miles')}</th>
                      <th className="py-2.5 px-3 text-right">{t('miles.th_actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {filteredDistances.map((d) => {
                      const isConfirmDelDist = confirmDeleteDistId === d.id
                      return (
                        <tr
                          key={d.id || `${d.origin_name}-${d.destination_name}`}
                          className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                        >
                          <td className="py-2.5 px-3 font-semibold text-slate-800 dark:text-slate-200">
                            {formatMilesLocationLabel(d.origin_name) || d.origin_name}
                          </td>
                          <td className="py-2.5 px-3 font-semibold text-slate-800 dark:text-slate-200">
                            {formatMilesLocationLabel(d.destination_name) || d.destination_name}
                          </td>
                          <td className="py-2.5 px-3 text-right font-bold text-blue-700 dark:text-blue-400 tabular-nums whitespace-nowrap">
                            {Number(d.distance_miles).toFixed(2)} mi
                          </td>
                          <td className="py-2.5 px-3 text-right whitespace-nowrap">
                            {isConfirmDelDist ? (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={deletingDistId === d.id}
                                  onClick={() => void handleDeleteDistancePair(d.id)}
                                  className="min-h-[34px] px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[11px] font-bold cursor-pointer"
                                >
                                  {t('miles.confirm_yes')}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteDistId(null)}
                                  className="min-h-[34px] px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-semibold cursor-pointer"
                                >
                                  {t('miles.confirm_cancel')}
                                </button>
                              </div>
                            ) : (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setNewOrigin(normalizeStoreName(d.origin_name))
                                    setNewDest(normalizeStoreName(d.destination_name))
                                    setNewDistMiles(String(d.distance_miles))
                                  }}
                                  title={t('miles.edit_trip')}
                                  aria-label={t('miles.edit_trip')}
                                  className="min-w-[36px] min-h-[36px] inline-flex items-center justify-center text-slate-500 hover:text-blue-600 dark:text-slate-400 dark:hover:text-blue-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                                >
                                  <Edit3 size={14} />
                                </button>
                                {d.id && (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteDistId(d.id)}
                                    title={t('miles.delete_route')}
                                    aria-label={t('miles.delete_route')}
                                    className="min-w-[36px] min-h-[36px] inline-flex items-center justify-center text-slate-500 hover:text-red-600 dark:text-slate-400 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg cursor-pointer"
                                  >
                                    <Trash2 size={14} />
                                  </button>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {/* Clean Mobile Distance List (< sm): zero horizontal clipping, compact Bodega label, 44x44 touch targets */}
              <div className="sm:hidden max-h-[420px] overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-200 dark:divide-slate-800">
                {filteredDistances.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
                    {t('miles.empty_table')}
                  </div>
                ) : (
                  filteredDistances.map((d) => {
                    const isConfirmDelDist = Boolean(d.id && confirmDeleteDistId === d.id)
                    return (
                      <div
                        key={`m-${d.id || `${d.origin_name}-${d.destination_name}`}`}
                        className="p-3 bg-white dark:bg-slate-900 space-y-2.5 min-w-0"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-start gap-2 min-w-0 text-xs font-bold text-slate-800 dark:text-slate-100 leading-snug">
                            <span
                              className="mt-1 w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-emerald-500/20 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 break-words">
                              {formatMilesLocationLabel(d.origin_name) || d.origin_name}
                            </span>
                          </div>
                          <div className="flex items-start gap-2 min-w-0 text-xs font-bold text-slate-800 dark:text-slate-100 leading-snug">
                            <span
                              className="mt-1 w-2 h-2 rounded-full bg-red-600 ring-2 ring-red-600/20 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 break-words">
                              {formatMilesLocationLabel(d.destination_name) || d.destination_name}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-100 dark:border-slate-800">
                          <span className="inline-flex items-center px-2.5 py-1 rounded-lg bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 text-xs font-bold text-blue-700 dark:text-blue-400 tabular-nums whitespace-nowrap">
                            {Number(d.distance_miles).toFixed(2)} mi
                          </span>

                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                setNewOrigin(normalizeStoreName(d.origin_name))
                                setNewDest(normalizeStoreName(d.destination_name))
                                setNewDistMiles(String(d.distance_miles))
                              }}
                              title={t('miles.edit_trip')}
                              aria-label={t('miles.edit_trip')}
                              className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl transition-colors cursor-pointer"
                            >
                              <Edit3 size={16} />
                            </button>
                            {d.id && (
                              <button
                                type="button"
                                onClick={() =>
                                  setConfirmDeleteDistId(isConfirmDelDist ? null : d.id)
                                }
                                title={t('miles.delete_route')}
                                aria-label={t('miles.delete_route')}
                                className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 hover:bg-red-100 dark:hover:bg-red-900/50 border border-red-200 dark:border-red-800 rounded-xl transition-colors cursor-pointer"
                              >
                                <Trash2 size={16} />
                              </button>
                            )}
                          </div>
                        </div>

                        {isConfirmDelDist && (
                          <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 space-y-2">
                            <p className="text-xs font-semibold text-red-800 dark:text-red-200">
                              {t('miles.delete_route')}?
                            </p>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                disabled={deletingDistId === d.id}
                                onClick={() => void handleDeleteDistancePair(d.id)}
                                className="flex-1 min-h-[44px] px-3 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                              >
                                {t('miles.confirm_yes')}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteDistId(null)}
                                className="flex-1 min-h-[44px] px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                              >
                                {t('miles.confirm_cancel')}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Modal for Logging / Editing Trip */}
      <TripModal
        isOpen={isModalOpen}
        onClose={() => {
          setIsModalOpen(false)
          setEditingTrip(null)
        }}
        onSave={handleSaveTrip}
        stores={storesList}
        distances={distances}
        supervisors={supervisorsList}
        currentRate={currentRate}
        currentUser={currentUser}
        isAdmin={isAdmin}
        editingTrip={editingTrip}
      />

      {/* Quick 1-Tap Drive & Live Navigation Modal (with dynamic currentRate & distances matrix) */}
      <QuickDriveModal
        isOpen={isQuickDriveOpen}
        onClose={() => {
          setIsQuickDriveOpen(false)
          setQuickDriveTargetStoreId(null)
          setQuickDriveTargetStoreName(null)
        }}
        currentUser={currentUser}
        currentRate={currentRate}
        distances={distances}
        initialDestinationStoreId={quickDriveTargetStoreId}
        initialDestinationName={quickDriveTargetStoreName}
        onTripLogged={() => void fetchTrips(dateRange)}
      />
    </div>
  )
}
